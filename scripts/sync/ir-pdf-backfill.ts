// 適時開示の PDF・本文のうち、まだ揃っていないものを過去へさかのぼって埋める CLI。
//
// 対象の決め方・取得元・止め方は services/ir-catalog/src/services/disclosure-backfill.ts 冒頭。
// 終わらなければ同じ指定で再実行すれば続きから始まる。
//
// --recheck-before=<日時> を付けると、その日時より前に判定した保存済みの本文を、いまの抽出器で
// 読み直して抜けを補う (services/ir-catalog/src/services/disclosure-text-recheck.ts 冒頭)。
// 抽出器を直した後に 1 度実行する。
//
// 必要env(.env): CLOUDFLARE_API_TOKEN・CLOUDFLARE_ACCOUNT_ID・D1_DATABASE_ID /
//                NOTION_TOKEN・NOTION_ARCHIVE_PAGE_ID (取得元は鍵不要)
import "dotenv/config";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sharedEnv } from "../../src/shared/env.js";
import { createD1HttpDb } from "../../src/shared/db/d1-http-client.js";
import * as irSchema from "../../services/ir-catalog/src/db/schema.js";
import { backfillUnsavedDisclosures, type DisclosureBackfillInput } from "../../services/ir-catalog/src/services/disclosure-backfill.js";
import { recheckDisclosureTexts } from "../../services/ir-catalog/src/services/disclosure-text-recheck.js";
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

/** 分までの JST 日時。未来の日時は、これから保存する行まで対象になるので受け付けない。 */
function pastJstMinute(value: string, nowMs: number): Date {
  const at = new Date(`${value}:00+09:00`);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) || !(at.getTime() <= nowMs)
      || new Date(at.getTime() + 9 * 3600_000).toISOString().slice(0, 16) !== value) {
    throw new Error(`--recheck-before は過去の JST 日時 (YYYY-MM-DDTHH:MM) で指定してください: ${value}`);
  }
  return at;
}

export function parseIrPdfBackfillArgs(args: readonly string[], nowMs = Date.now()): DisclosureBackfillInput & { recheckBefore?: Date } {
  const values = new Map<string, string>();
  for (const arg of args) {
    const match = /^--(since|until|shard|limit|budget-min|recheck-before)=(.+)$/.exec(arg);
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
  const recheckBefore = values.get("recheck-before");
  return {
    from, toExclusive,
    shard: { part: Number(shard[1]) - 1, of: Number(shard[2]) },
    deadlineMs: nowMs + positiveInteger("budget-min", text("budget-min", String(DEFAULT_BUDGET_MIN)), MAX_BUDGET_MIN) * 60_000,
    ...(limit === undefined ? {} : { limit: positiveInteger("limit", limit, 100_000) }),
    ...(recheckBefore === undefined ? {} : { recheckBefore: pastJstMinute(recheckBefore, nowMs) }),
  };
}

/**
 * 書けなかった開示を成功扱いにする上限の割合。stock-sync の L-57 と同じ 1%。
 * 1 件の照合不成立 (2026-12-25 の 1/1623 件など) で、残りを保存できた分担まで失敗と通知
 * しないための線。書けなかった開示は D1 の状態が変わらず次回の対象に残り、件数は
 * GITHUB_OUTPUT (tolerated_failures) へ出して workflow が Issue へコメントする。
 */
export const TOLERATED_FAILURE_RATE = 0.01;

/**
 * 補完 run の終了コードと、成功扱いにした失敗件数。分母はこの回に処理した開示数。
 * 処理 0 件で失敗ありは許容しない。
 */
export function resolveBackfillExit(failures: number, processedDisclosures: number): { exitCode: 0 | 1; tolerated: number } {
  if (!Number.isInteger(failures) || failures < 0 || !Number.isInteger(processedDisclosures) || processedDisclosures < 0) {
    throw new Error(`補完の件数が不正です: failures=${failures} processed=${processedDisclosures}`);
  }
  if (failures === 0) return { exitCode: 0, tolerated: 0 };
  if (failures / processedDisclosures <= TOLERATED_FAILURE_RATE) return { exitCode: 0, tolerated: failures };
  return { exitCode: 1, tolerated: 0 };
}

async function main(): Promise<void> {
  const { recheckBefore, ...input } = parseIrPdfBackfillArgs(process.argv.slice(2));
  const db = createD1HttpDb(irSchema) as unknown as Database;
  if (recheckBefore !== undefined) {
    const result = await recheckDisclosureTexts(db, { ...input, judgedBefore: recheckBefore });
    console.info("[ir-text-recheck]", JSON.stringify({ ...result, failures: result.failures.map(({ tdnetId }) => tdnetId) }));
    // 触らなかった「要確認」も、人が見るまで残るので失敗として知らせる。
    if (result.failures.length > 0 || result.conflicts.length > 0) process.exitCode = 1;
    return;
  }
  const result = await backfillUnsavedDisclosures(db, input);
  const { failures, ...summary } = result;
  console.info("[ir-pdf-backfill]", JSON.stringify({ ...summary, failures: failures.length,
    failedIds: failures.slice(0, 50).map(({ tdnetId }) => tdnetId) }));
  // 時間切れの残りは次回が続ける。書けなかった開示が処理数の 1% を超えたら失敗として知らせる。
  // 1% 以下は成功扱いだが、件数を GITHUB_OUTPUT へ出し、workflow が Issue へ残す。
  const exit = resolveBackfillExit(failures.length, result.processed.disclosures);
  if (exit.tolerated > 0) {
    console.info(`[ir-pdf-backfill] 許容内失敗: ${exit.tolerated} 件 / 処理 ${result.processed.disclosures} 件 (1% 以下のため成功扱い。対象は次回に残る)`);
    const out = sharedEnv.GITHUB_OUTPUT();
    if (out !== undefined) appendFileSync(out, `tolerated_failures=${exit.tolerated}\n`);
  }
  process.exitCode = exit.exitCode;
}

if (process.argv[1] !== undefined && process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error("[ir-pdf-backfill] エラー:", error);
    process.exit(1);
  });
}
