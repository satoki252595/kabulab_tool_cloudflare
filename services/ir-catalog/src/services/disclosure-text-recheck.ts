/**
 * 保存済みの本文と判定を、いまの抽出器で読み直したものと比べ、抜けていた分を補う。
 *
 * 抽出器を直しても、保存済みの本文はそのまま残る。全件を Notion の保管原本から読み直すと
 * 1 日では終わらないので、比べるところまでは公式の公開先から取り直した PDF で済ませ、
 * 違いがあった開示だけを、保管原本からの再判定 (共有 writer の rejudge) で書き替える。
 * 公開先に無い開示 (地方取引所だけの銘柄など) は、保管原本を読んで比べる。
 *
 * - 対象は、本文の保存を終え (ok / no_text)、最後の判定が judgedBefore より前の開示。
 *   同じと確かめた開示は判定時刻だけを進めるので、途中で止まっても続きから始まる。
 * - 書き替えるのは、前の本文の文字が同じ順ですべて残るときだけ。減る・変わるときは触らずに
 *   「要確認」として知らせる。公開先にも保管にも無い開示は触らず、件数を知らせる (ルール1/2)。
 */
import { setTimeout as sleep } from "node:timers/promises";
import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import { fetchArchivedIrPdf } from "../../../../src/shared/notion-archive/index.js";
import type { Database } from "../db/client.js";
import { disclosures, disclosureTexts } from "../db/schema.js";
import { disclosurePeriod, stocksInShard, type DisclosureBackfillInput } from "./disclosure-backfill.js";
import { archiveDisclosuresByStock, storedToByStockRow } from "./ingest.js";
import { downloadPdf, fetchOfficialPdf, jpxPdfUrl } from "./official-pdf.js";
import { classifyPdfSentimentWithText } from "./pdf-sentiment/index.js";
import { assertCMapsReadable } from "./pdf-sentiment/extract-text.js";

const SOURCE_TIMEOUT_MS = 60_000;
/** 公開先へは、1 つの分担につき 1 秒に 1 件まで。 */
const SOURCE_INTERVAL_MS = 1_000;
/** これだけ続けて失敗したら、個別の問題ではなく障害とみなす。 */
const MAX_CONSECUTIVE_FAILURES = 5;

export interface DisclosureTextRecheckResult {
  /** この分担の対象 (開始時) */
  targets: { stocks: number; disclosures: number };
  /** 本文も判定も同じだった件数 / 書き替えた件数 */
  same: number;
  repaired: number;
  /** 公開先にも保管にも無く、確かめられなかった件数 */
  noSource: number;
  /** 前の本文の文字が残らないため触らなかった開示 */
  conflicts: string[];
  failures: Array<{ tdnetId: string; message: string }>;
  reachedDeadline: boolean;
}

/** 空白を除いた前の本文が、同じ順ですべて残っているか。 */
export function keepsEveryCharacter(before: string, after: string): boolean {
  const now = after.replace(/\s/g, "");
  let at = 0;
  for (const c of before.replace(/\s/g, "")) {
    at = now.indexOf(c, at);
    if (at < 0) return false;
    at += c.length;
  }
  return true;
}

/** 日が経った PDF は JPX だけに残るので先に見る。無ければ日次と同じ順で探す。 */
async function fetchPublishedPdf(row: typeof disclosures.$inferSelect) {
  const jpx = jpxPdfUrl(row.companyCode, row.documentUrl);
  if (jpx !== null) {
    const pdf = await downloadPdf(jpx, SOURCE_TIMEOUT_MS, true);
    if (pdf.status === "available") return pdf;
  }
  return fetchOfficialPdf(row.documentUrl, row.companyCode, SOURCE_TIMEOUT_MS);
}

/** 比べる相手の PDF。公開先に無ければ保管原本、どちらにも無ければ null。 */
async function fetchPdfToCompare(row: typeof disclosures.$inferSelect): Promise<Uint8Array | null> {
  const published = await fetchPublishedPdf(row);
  if (published.status === "available") return published.bytes;
  if (published.status === "transient") throw new Error("PDF を取得できません");
  return row.notionPageId === null ? null : fetchArchivedIrPdf(row.notionPageId);
}

export async function recheckDisclosureTexts(
  db: Database,
  input: DisclosureBackfillInput & { judgedBefore: Date }
): Promise<DisclosureTextRecheckResult> {
  const { shard, deadlineMs, limit, judgedBefore } = input;
  if (!(judgedBefore.getTime() <= Date.now())) throw new Error("適時開示の本文の再点検の基準時刻が不正です");
  const target = and(disclosurePeriod(input), inArray(disclosures.pdfTextStatus, ["ok", "no_text"]),
    lt(disclosures.pdfSentimentAt, judgedBefore));
  await assertCMapsReadable();
  const mine = await stocksInShard(db, target, shard);
  const result: DisclosureTextRecheckResult = {
    targets: { stocks: mine.length, disclosures: mine.reduce((sum, { n }) => sum + n, 0) },
    same: 0, repaired: 0, noSource: 0, conflicts: [], failures: [], reachedDeadline: false,
  };
  console.info(`[ir-text-recheck] 対象 ${result.targets.disclosures}件 (${mine.length}銘柄) 分担=${shard.part + 1}/${shard.of}`);

  let checked = 0, consecutiveFailures = 0, nextFetchAt = 0;
  const fail = (tdnetId: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[ir-text-recheck] 失敗 ${tdnetId}: ${message}`);
    result.failures.push({ tdnetId, message });
    if (++consecutiveFailures === MAX_CONSECUTIVE_FAILURES) {
      throw new Error(`${MAX_CONSECUTIVE_FAILURES}件続けて失敗したため停止しました: ${message}`);
    }
  };
  for (const [index, { stockId, ticker }] of mine.entries()) {
    if (Date.now() >= deadlineMs) { result.reachedDeadline = true; break; }
    if (limit !== undefined && checked >= limit) break;
    const stored = await db.select({ row: disclosures, text: disclosureTexts.text }).from(disclosures)
      .leftJoin(disclosureTexts, eq(disclosureTexts.disclosureId, disclosures.id))
      .where(and(eq(disclosures.stockId, stockId), target)).orderBy(asc(disclosures.pubdate), asc(disclosures.id));
    const same: number[] = [];
    const repair = new Map<string, { row: typeof disclosures.$inferSelect; text: string }>();
    for (const { row, text: before } of stored) {
      checked++;
      await sleep(Math.max(0, nextFetchAt - Date.now()));
      nextFetchAt = Date.now() + SOURCE_INTERVAL_MS;
      let pdf: Uint8Array | null;
      try {
        pdf = await fetchPdfToCompare(row);
      } catch (error) {
        fail(row.tdnetId, error);
        continue;
      }
      if (pdf === null) { result.noSource++; continue; }
      consecutiveFailures = 0;
      const { result: judged, text } = await classifyPdfSentimentWithText(pdf, row.primaryTag);
      if (text === before && judged.sentiment === row.pdfSentiment && judged.method === row.pdfSentimentMethod
          && judged.score === row.pdfSentimentScore) same.push(row.id);
      else if (text !== null && (before === null || keepsEveryCharacter(before, text))) repair.set(row.tdnetId, { row, text });
      else { console.warn(`[ir-text-recheck] 要確認 ${row.tdnetId}: 前の本文の文字が残りません`); result.conflicts.push(row.tdnetId); }
    }
    if (same.length > 0) {
      await db.update(disclosures).set({ pdfSentimentAt: new Date() })
        .where(sql`${disclosures.id} IN (SELECT value FROM json_each(${JSON.stringify(same)}))`);
      result.same += same.length;
    }
    if (repair.size > 0) {
      let failure: unknown = "書き替えた後の本文が、読み直した PDF の本文と一致しません";
      try {
        await archiveDisclosuresByStock(db, [...repair.values()].map(({ row }) => storedToByStockRow(row, ticker)),
          { notionByStock: true, rejudgePdfSentiment: true });
      } catch (error) {
        failure = error;
      }
      // 途中で止まっても、書けた分は書けている。1 件ずつ D1 を読み戻して数える。
      const saved = new Map((await db.select({ tdnetId: disclosureTexts.tdnetId, text: disclosureTexts.text }).from(disclosureTexts)
        .where(sql`${disclosureTexts.tdnetId} IN (SELECT value FROM json_each(${JSON.stringify([...repair.keys()])}))`))
        .map(({ tdnetId, text }) => [tdnetId, text]));
      for (const [tdnetId, { text }] of repair) {
        if (saved.get(tdnetId) === text) { result.repaired++; consecutiveFailures = 0; } else fail(tdnetId, failure);
      }
    }
    if ((index + 1) % 50 === 0) {
      console.info(`[ir-text-recheck] 進捗 ${checked}/${result.targets.disclosures}件 同じ=${result.same} 書替=${result.repaired} 原本なし=${result.noSource} 要確認=${result.conflicts.length} 失敗=${result.failures.length}`);
    }
  }
  return result;
}
