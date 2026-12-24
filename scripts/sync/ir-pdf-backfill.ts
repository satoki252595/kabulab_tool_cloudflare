// 適時開示の PDF・本文のうち、まだ揃っていないものを過去へさかのぼって埋める CLI。
//
// 対象の決め方・取得元・止め方は services/ir-catalog/src/services/disclosure-backfill.ts 冒頭。
// 終わらなければ同じ指定で再実行すれば続きから始まる。
//
// 必要env(.env): CLOUDFLARE_API_TOKEN・CLOUDFLARE_ACCOUNT_ID・D1_DATABASE_ID /
//                NOTION_TOKEN・NOTION_ARCHIVE_PAGE_ID (取得元は鍵不要)
import "dotenv/config";
import { fileURLToPath } from "node:url";
import { createD1HttpDb } from "../../src/shared/db/d1-http-client.js";
import * as irSchema from "../../services/ir-catalog/src/db/schema.js";
import { backfillUnsavedDisclosures, type DisclosureBackfillInput } from "../../services/ir-catalog/src/services/disclosure-backfill.js";
import type { Database } from "../../services/ir-catalog/src/db/client.js";

/** 適時開示を毎日取り込んでいる期間の始まり。これより前は一部の月だけの行なので既定では触らない。 */
const COVERAGE_START = "2026-04-01";
const DEFAULT_BUDGET_MIN = 270;
/** GitHub Actions の 1 job は 6 時間まで。準備と後片付けを除いた上限。 */
const MAX_BUDGET_MIN = 330;

/** YYYY-MM-DD を JST のその日 0:00 にする。存在しない日付は受け付けない。 */
function jstMidnight(day: string): Date {
  const at = new Date(`${day}T00:00:00+09:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(at.getTime())
      || new Date(at.getTime() + 9 * 3600_000).toISOString().slice(0, 10) !== day) {
    throw new Error(`日付が不正です: ${day}`);
  }
  return at;
}

function positiveInteger(name: string, value: string, max: number): number {
  const parsed = Number(value);
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(parsed) || parsed > max) throw new Error(`--${name} は 1〜${max} の整数で指定してください`);
  return parsed;
}

export function parseIrPdfBackfillArgs(args: readonly string[], nowMs = Date.now()): DisclosureBackfillInput {
  const values = new Map<string, string>();
  for (const arg of args) {
    const match = /^--(since|until|shard|limit|budget-min)=(.+)$/.exec(arg);
    if (match === null || values.has(match[1])) throw new Error(`引数が不正/重複です: ${arg}`);
    values.set(match[1], match[2]);
  }
  const text = (name: string, unspecified: string) => {
    const value = values.get(name);
    return value === undefined ? unspecified : value;
  };
  // 当日の開示は日次の catchup が拾う。同じ行を同時に触らないよう、既定は前日まで。
  const yesterday = new Date(nowMs + 9 * 3600_000 - 86_400_000).toISOString().slice(0, 10);
  const from = jstMidnight(text("since", COVERAGE_START));
  const toExclusive = new Date(jstMidnight(text("until", yesterday)).getTime() + 86_400_000);
  if (from >= toExclusive) throw new Error("--since が --until より後です");
  const shard = /^([1-9])\/([1-9])$/.exec(text("shard", "1/1"));
  if (shard === null || Number(shard[1]) > Number(shard[2])) throw new Error("--shard は 1/3 の形で指定してください");
  const limit = values.get("limit");
  return {
    from, toExclusive,
    shard: { part: Number(shard[1]) - 1, of: Number(shard[2]) },
    deadlineMs: nowMs + positiveInteger("budget-min", text("budget-min", String(DEFAULT_BUDGET_MIN)), MAX_BUDGET_MIN) * 60_000,
    ...(limit === undefined ? {} : { limit: positiveInteger("limit", limit, 100_000) }),
  };
}

async function main(): Promise<void> {
  const input = parseIrPdfBackfillArgs(process.argv.slice(2));
  const db = createD1HttpDb(irSchema) as unknown as Database;
  const result = await backfillUnsavedDisclosures(db, input);
  const { failures, ...summary } = result;
  console.info("[ir-pdf-backfill]", JSON.stringify({ ...summary, failures: failures.length,
    failedIds: failures.slice(0, 50).map(({ tdnetId }) => tdnetId) }));
  // 時間切れの残りは次回が続ける。書けなかった開示だけを失敗として知らせる。
  if (failures.length > 0) process.exitCode = 1;
}

if (process.argv[1] !== undefined && process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error("[ir-pdf-backfill] エラー:", error);
    process.exit(1);
  });
}
