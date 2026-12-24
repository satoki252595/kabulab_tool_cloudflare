/**
 * 適時開示の PDF と本文のうち、まだ揃っていないものを過去へさかのぼって埋める。
 *
 * 日次の catchup が拾うのは公開から 40 日以内の未保存だけで、1 回 25 分の予算を使い切ると
 * 残りは翌日へ回る。決算が集中した時期にあふれた分と、一覧だけ先に入れた過去分は、そのまま
 * 40 日を過ぎて二度と拾われない。ここでは銘柄ごとに、時間の上限まで進める。
 *
 * - 対象は D1 `ir_disclosures` に行があり、PDF か本文が揃っていない開示。一覧は取り直さない。
 * - 取得元 (TDnet、無ければ JPX「上場会社情報サービス」)・Notion への保管・読戻しの検査は
 *   日次と同じ共有 writer (`upsertDisclosuresByStock`) を使う。
 * - 両方の取得元に原本が無いことを 3 日以上かけて確かめた開示は対象から外す
 *   (`ir_pdf_source_absence`。ops_check の終端と同じ条件)。値は作らない (ルール1/2)。
 * - 1 件の失敗はその開示だけを飛ばし、同じ銘柄の次の行から続ける。飛ばした開示は D1 の状態が
 *   変わらないので、次回の対象に残る。続けて失敗するときは障害とみなして止める。
 * - 銘柄 ID で分担する。並べた job が同じ銘柄の Notion 表を同時に触ることはない。
 */
import { and, asc, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import { compareDisclosuresForArchive } from "../../../../src/shared/notion-archive/ir-pdf-incident.js";
import type { ByStockRow } from "../../../../src/shared/notion-archive/index.js";
import { loadIngestCodeToId } from "../../../../src/shared/db/active-equity.js";
import type { Database } from "../db/client.js";
import { disclosures } from "../db/schema.js";
import { archiveDisclosuresByStock, storedToByStockRow, unsavedDisclosureCondition } from "./ingest.js";
import { companyCodeToTicker } from "./tdnet/types.js";

/** 1 銘柄の中で、これだけ失敗したら残りは次回へ回す。 */
const MAX_FAILURES_PER_STOCK = 3;
/** 1 件も進まない銘柄がこれだけ続いたら、個別の問題ではなく障害とみなす。 */
const MAX_STALLED_STOCKS = 3;

export interface DisclosureBackfillInput {
  /** 開示日時の範囲 (from を含み toExclusive を含まない) */
  from: Date;
  toExclusive: Date;
  /** 銘柄 ID での分担。part は 0 始まり */
  shard: { part: number; of: number };
  /** これ以降は新しい開示へ進まない (epoch ms) */
  deadlineMs: number;
  /** 処理する開示の目安。銘柄の途中では切らない */
  limit?: number;
}

export interface DisclosureBackfillResult {
  /** この分担の対象 (開始時) */
  targets: { stocks: number; disclosures: number };
  processed: { stocks: number; disclosures: number };
  /** 新しく PDF を保管した件数 / 保管済みの行から本文などを補った件数 */
  created: number;
  completed: number;
  /** どちらの取得元からも PDF を得られなかった件数 (次回も試す) */
  noFile: number;
  failures: Array<{ tdnetId: string; message: string }>;
  reachedDeadline: boolean;
}

/** 両方の取得元に無いことを、別の 3 日・48 時間以上かけて確かめた開示。 */
function notConfirmedAbsent() {
  return sql`not exists (select 1 from ir_pdf_source_absence absent where absent.tdnet_id = ${disclosures.tdnetId}
    and absent.resolved_at is null and absent.observed_days >= 3
    and (julianday(absent.last_seen_at) - julianday(absent.first_seen_at)) * 86400 >= 172800)`;
}

/** 期間・分担・締切・件数の指定を確かめ、期間内の開示に絞る条件を返す。 */
export function disclosurePeriod({ from, toExclusive, shard, deadlineMs, limit }: DisclosureBackfillInput) {
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(toExclusive.getTime()) || from >= toExclusive) {
    throw new Error("適時開示の補完期間が不正です");
  }
  if (!Number.isInteger(shard.of) || shard.of < 1 || !Number.isInteger(shard.part) || shard.part < 0 || shard.part >= shard.of) {
    throw new Error("適時開示の補完の分担が不正です");
  }
  if (!Number.isFinite(deadlineMs)) throw new Error("適時開示の補完の締切が不正です");
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new Error("適時開示の補完の件数が不正です");
  return and(gte(disclosures.pubdate, from), lt(disclosures.pubdate, toExclusive));
}

/** 条件に合う開示を持つ銘柄のうち、この分担が受け持つもの。 */
export async function stocksInShard(db: Database, target: SQL | undefined, shard: DisclosureBackfillInput["shard"]) {
  const tickerById = new Map([...(await loadIngestCodeToId(db))].map(([ticker, id]) => [id, ticker]));
  const counts = await db.select({ stockId: disclosures.stockId, n: sql<number>`count(*)` })
    .from(disclosures).where(target).groupBy(disclosures.stockId).orderBy(asc(disclosures.stockId));
  return counts.flatMap(({ stockId, n }) => {
    const ticker = tickerById.get(stockId);
    return ticker === undefined || stockId % shard.of !== shard.part ? [] : [{ stockId, ticker, n }];
  });
}

export async function backfillUnsavedDisclosures(
  db: Database,
  input: DisclosureBackfillInput
): Promise<DisclosureBackfillResult> {
  const { shard, deadlineMs, limit } = input;
  const target = and(disclosurePeriod(input), unsavedDisclosureCondition(), notConfirmedAbsent());
  const mine = await stocksInShard(db, target, shard);
  const result: DisclosureBackfillResult = {
    targets: { stocks: mine.length, disclosures: mine.reduce((sum, { n }) => sum + n, 0) },
    processed: { stocks: 0, disclosures: 0 }, created: 0, completed: 0, noFile: 0, failures: [], reachedDeadline: false,
  };
  console.info(`[ir-pdf-backfill] 対象 ${result.targets.disclosures}件 (${result.targets.stocks}銘柄) 分担=${shard.part + 1}/${shard.of}`);

  let stalledStocks = 0;
  for (const { stockId, ticker } of mine) {
    if (Date.now() >= deadlineMs) { result.reachedDeadline = true; break; }
    if (limit !== undefined && result.processed.disclosures >= limit) break;
    const stored = await db.select().from(disclosures).where(and(eq(disclosures.stockId, stockId), target));
    let rows: ByStockRow[] = stored.map((row) => {
      if (companyCodeToTicker(row.companyCode) !== ticker) throw new Error(`未保存IRの銘柄対応が不一致: ${row.tdnetId}`);
      return storedToByStockRow(row, ticker);
    }).sort(compareDisclosuresForArchive);
    const count = rows.length;
    let failures = 0;
    while (rows.length > 0) {
      let current = rows[0].key;
      try {
        const saved = await archiveDisclosuresByStock(db, rows, { notionByStock: true, notionByStockDeadlineMs: deadlineMs,
          onRowStart: (key) => { current = key; } });
        if (saved === null || "error" in saved) throw new Error("適時開示の二次保管の結果がありません");
        result.created += saved.created;
        result.completed += saved.updated + saved.skippedExisting;
        result.noFile += saved.skippedNoFile;
        result.reachedDeadline ||= saved.reachedDeadline;
        break;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[ir-pdf-backfill] 失敗 ${ticker} ${current}: ${message}`);
        result.failures.push({ tdnetId: current, message });
        if (++failures === MAX_FAILURES_PER_STOCK) break;
        // 失敗した行は送信結果が分からないこともある。同じ回では触らず、その次の行から続ける。
        rows = rows.slice(rows.findIndex((row) => row.key === current) + 1);
      }
    }
    result.processed.stocks++;
    result.processed.disclosures += count;
    stalledStocks = failures > 0 && failures >= Math.min(count, MAX_FAILURES_PER_STOCK) ? stalledStocks + 1 : 0;
    if (stalledStocks === MAX_STALLED_STOCKS) {
      throw new Error(`${MAX_STALLED_STOCKS}銘柄続けて1件も進まないため停止しました: ${result.failures.at(-1)!.message}`);
    }
    if (result.processed.stocks % 25 === 0) {
      console.info(`[ir-pdf-backfill] 進捗 ${result.processed.disclosures}/${result.targets.disclosures}件 新規保管=${result.created} 補完=${result.completed} 原本なし=${result.noFile} 失敗=${result.failures.length}`);
    }
    if (result.reachedDeadline) break;
  }
  return result;
}
