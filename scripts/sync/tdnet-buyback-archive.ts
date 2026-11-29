// 自社株買い関連開示 PDF 原本アーカイブ CLI (Node 実行 + D1 HTTP / R2 S3 書込)。
//
// TDnet 原本が消える約 40 日のうちに、自己株式取得関連開示の PDF を
// R2 (kabulab-cf/tdnet-buyback-pdf/...) へ退避し台帳を D1 に残す。
// 本体は src/cron/tdnet-buyback-archive.ts。ここは引数解釈と事前確認だけ。
//
// 使い方:
//   pnpm ingest:tdnet-buyback                     # 直近40日の未保存を全部
//   pnpm ingest:tdnet-buyback -- --dry-run        # 候補件数だけ (取得・書込なし)
//   pnpm ingest:tdnet-buyback -- --limit=20       # 古い順に20件まで
//   pnpm ingest:tdnet-buyback -- --from=2026-11-01 --to=2026-11-10  # JST 日付範囲
//   pnpm ingest:tdnet-buyback -- --days=45        # 窓を45日に広げる
//
// 必要 env (.env): CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID /
//   D1_DATABASE_ID (D1 書込)、R2_ACCOUNT_ID / R2_ACCESS_KEY_ID /
//   R2_SECRET_ACCESS_KEY / R2_BUCKET_RAW (R2 書込)、
//   NOTION_TOKEN / NOTION_ARCHIVE_PAGE_ID (ルール6)。
import "dotenv/config";
import { fileURLToPath } from "node:url";
import { createD1HttpDb } from "../../src/shared/db/d1-http-client.js";
import { sharedEnv } from "../../src/shared/env.js";
import { notionEnv } from "../../src/shared/notion-archive/env.js";
import * as irSchema from "../../services/ir-catalog/src/db/schema.js";
import type { Database } from "../../services/ir-catalog/src/db/client.js";
import {
  defaultBuybackWindow,
  runBuybackPdfArchive,
  type BuybackArchiveOptions,
} from "../../src/cron/tdnet-buyback-archive.js";
import { TDNET_PDF_RETAIN_DAYS } from "../../src/cron/ir-catalog-tdnet.js";

export interface BuybackArchiveCliOptions {
  from: Date;
  toExclusive: Date;
  limit?: number;
  deadlineMs?: number;
  dryRun: boolean;
}

function parseJstDay(name: string, value: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`${name} は YYYY-MM-DD で指定してください: ${value}`);
  }
  const d = new Date(`${value}T00:00:00+09:00`);
  if (
    !Number.isFinite(d.getTime()) ||
    new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10) !== value
  ) {
    throw new Error(`${name} に存在しない日付が指定されました: ${value}`);
  }
  return d;
}

function parsePositiveInt(name: string, value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} は正の整数で指定してください: ${value}`);
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${name} は正の整数で指定してください: ${value}`);
  }
  return n;
}

export function parseBuybackArchiveArgs(
  args: string[],
  nowMs: number = Date.now()
): BuybackArchiveCliOptions {
  // `pnpm <script> -- --flag` の区切り `--` がそのまま渡る場合に落とす。
  const argv = args[0] === "--" ? args.slice(1) : args;
  const values = new Map<string, string>();
  let dryRun = false;
  for (const arg of argv) {
    if (arg === "--dry-run") {
      if (dryRun) throw new Error("--dry-run が重複しています");
      dryRun = true;
      continue;
    }
    const m = /^--(days|from|to|limit|deadline-minutes)=(.+)$/.exec(arg);
    if (m === null) throw new Error(`不明な引数です: ${arg}`);
    if (values.has(m[1]!)) throw new Error(`--${m[1]} が重複しています`);
    values.set(m[1]!, m[2]!);
  }
  const fromArg = values.get("from");
  const toArg = values.get("to");
  const daysArg = values.get("days");
  if ((fromArg === undefined) !== (toArg === undefined)) {
    throw new Error("--from と --to は両方指定してください");
  }
  if (fromArg !== undefined && daysArg !== undefined) {
    throw new Error("--days と --from/--to は同時に指定できません");
  }

  let from: Date;
  let toExclusive: Date;
  if (fromArg !== undefined && toArg !== undefined) {
    from = parseJstDay("--from", fromArg);
    const to = parseJstDay("--to", toArg);
    if (to.getTime() < from.getTime()) {
      throw new Error("--to が --from より前です");
    }
    toExclusive = new Date(to.getTime() + 86_400_000);
  } else if (daysArg !== undefined) {
    const days = parsePositiveInt("--days", daysArg);
    from = new Date(nowMs - days * 86_400_000);
    toExclusive = new Date(nowMs + 60_000);
  } else {
    const w = defaultBuybackWindow(nowMs);
    from = w.from;
    toExclusive = w.toExclusive;
  }

  const limitArg = values.get("limit");
  const deadlineArg = values.get("deadline-minutes");
  return {
    from,
    toExclusive,
    limit: limitArg === undefined ? undefined : parsePositiveInt("--limit", limitArg),
    deadlineMs:
      deadlineArg === undefined
        ? undefined
        : nowMs + parsePositiveInt("--deadline-minutes", deadlineArg) * 60_000,
    dryRun,
  };
}

/** 取得を始める前に、書込先の設定不足で止める (途中失敗を避ける)。 */
export function assertBuybackArchiveEnv(dryRun: boolean): void {
  sharedEnv.CLOUDFLARE_API_TOKEN();
  sharedEnv.CLOUDFLARE_ACCOUNT_ID();
  sharedEnv.D1_DATABASE_ID();
  if (dryRun) return;
  sharedEnv.R2_ACCOUNT_ID();
  sharedEnv.R2_ACCESS_KEY_ID();
  sharedEnv.R2_SECRET_ACCESS_KEY();
  sharedEnv.R2_BUCKET_RAW();
  notionEnv.NOTION_TOKEN();
  notionEnv.NOTION_ARCHIVE_PAGE_ID();
}

async function main(): Promise<void> {
  const cli = parseBuybackArchiveArgs(process.argv.slice(2));
  assertBuybackArchiveEnv(cli.dryRun);
  const db = createD1HttpDb(irSchema) as unknown as Database;
  const opts: BuybackArchiveOptions = {
    from: cli.from,
    toExclusive: cli.toExclusive,
    limit: cli.limit,
    deadlineMs: cli.deadlineMs,
    dryRun: cli.dryRun,
  };
  console.info(
    `[tdnet-buyback-archive] 開始 from=${cli.from.toISOString()} toExclusive=${cli.toExclusive.toISOString()} retainDays=${TDNET_PDF_RETAIN_DAYS} dryRun=${cli.dryRun}`
  );
  const r = await runBuybackPdfArchive(db, opts);
  console.info("[tdnet-buyback-archive] 結果", JSON.stringify(r));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error("[tdnet-buyback-archive] エラー:", e);
    process.exit(1);
  });
}
