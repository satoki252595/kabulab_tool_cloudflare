/**
 * 006 ir-catalog — TDnet 適時開示の日次キャッチアップ (ADR-0001: D1 + Worker 実行)。
 *
 * D1 はバインディング経由でのみ触れるため Worker 上で動く。現状の起動経路は
 * 認証付き HTTP ルート POST /ir-catalog/admin/catchup
 * (services/ir-catalog/src/routes/admin.ts) で、D1 を createDb(c.env.DB) で渡して
 * 呼ぶ。TDnet は 1 リクエストで範囲全件を返せるためシャード分散は不要
 * (shard 指定時は part 0 のみ実行)。Workers Cron Trigger 配線は Phase 3。
 * 失敗は握り潰さず結果に載せる (ルール2)。
 *
 * 動作:
 *   - 公開から TDNET_PDF_RETAIN_DAYS 日の一覧を 1 日ずつ全件取得
 *     (yanoshin は page 無効のため)
 *   - 取込の母集団 (src/shared/db/active-equity.ts の `loadIngestCodeToId`。core_stocks から
 *     非普通株と、区分が NULL の active 行を除いたもの) の開示を ir_disclosures へ冪等 upsert。
 *     is_active=0 の銘柄 (上場廃止・地域取引所にだけ上場する会社) の開示は取り込む。
 *     母集団外のコードは取り込まず、Notion にも記録しない。除外した件数と tdnetId はログに残す
 *   - 直近 WINDOW_DAYS 日は全件を upsert する（表題訂正に追従する）。
 *     それより前で保持日数以内、母集団に入っていて D1 に行が無い開示だけを挿入する。
 *     銘柄の core_stocks 追加が開示から 7 日より遅れても、原本が残るあいだは日次で入る。
 *     既存行を 40 日ぶん毎日書き直さない（D1 書込を欠測分に限る）。
 *   - ルール6: 当日バッチの確定 JSON を Notion 一次データへ実体記録
 *     (key=tdnet-daily-YYYY-MM-DD-全文SHA 冪等)。日内更新も旧原本を保持する。
 *     高シグナルは人間可読 DB へ冪等記録。
 *   - 取りこぼしは、公開から TDNET_PDF_RETAIN_DAYS 日以内の未保存
 *     (notion_page_id が空) を古い順に次回以降が回収する。
 *     page id がある行は Notion 照会をしない。
 */
import type { Database } from "../../services/ir-catalog/src/db/client.js";
import { loadIngestCodeToId } from "../shared/db/active-equity.js";
import { listRange } from "../../services/ir-catalog/src/services/tdnet/client.js";
import {
  formatYanoshinUpstreamLog,
  judgeYanoshinUpstream,
  newestPubdateOfItems,
} from "../shared/yanoshin-upstream.js";
import {
  catchupListingRange,
  formatUniverseGapLog,
  ingestBatch,
  loadTdnetIdsSince,
  selectDisclosuresForCatchup,
} from "../../services/ir-catalog/src/services/ingest.js";

const WINDOW_DAYS = 7;
/**
 * 未保存 IR を D1 から拾い直す日数。
 *
 * 2026-10-08 02:38 JST の実測: 公開後 37 日の原本は 206、41 日は 404。
 * 40 日は「まだ TDnet にありうる」上限（確定で消えていた 41 日の手前）。
 * 一覧取得もこの日数まで広げる。D1 へ書くのは直近 WINDOW_DAYS の全件と、
 * それより前で D1 に行が無い母集団内の開示だけ。40 日を超えては取らない。
 * 40 日を過ぎた未保存の PDF・本文は JPX に残る原本から scripts/sync/ir-pdf-backfill.ts
 * （`ir-pdf-backfill.yml`、毎日 00:10 JST）が埋める。
 */
export const TDNET_PDF_RETAIN_DAYS = 40;
/**
 * 二次データ Notion 投入の実時間上限。**二次フェーズ開始から測る**
 * (D1 upsert 所要に食われない。開始起点の 50s では 2026-06 以降ほぼ
 * 0 件投入だった)。予算は notion_page_id が空の行だけに使う。
 * 定常時は 1 日分 (120〜260 行、1 行 2〜5 秒) で収まるが、決算期は
 * 1 日 400〜800 件の開示が流入し、12 分 (実測 168〜183 件/run) では
 * 滞留が増え続けた (2026-10-30〜11-06 に未保管 2,557 件。#674 の D1
 * 精査で確認)。25 分へ広げても定時の絶対締切 (19:53 JST、source
 * 締切はその 10 分前) が上限として効き、後続 yuho の開始予算は
 * 残時間から計算される。流入の少ない時期は予算を使い切らずに終わる。
 * 収まり切らない日は古い未保存を優先し、残りは tdnetId をログに
 * 残して翌回の遡及が拾う。常態的に reachedDeadline=true なら
 * backfill (ir-tdnet --resume-from/--resume-to) を回す合図。
 * catchup.yml の timeout (定時 54 分、yuho と共有) 内に収まること。
 */
const NOTION_BUDGET_MS = 25 * 60_000;

export interface IrCatalogResult {
  ran: boolean;
  range?: string;
  fetched?: number;
  inUniverse?: number;
  upserted?: number;
  unclassified?: number;
  byPrimaryTag?: Record<string, number>;
  notionArchive?: unknown;
  notionByStock?: unknown;
  elapsedSec?: number;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export async function runIrCatalogCatchup(
  db: Database,
  shard?: { part: number; of: number },
  nowMs: number = Date.now(),
  deadlineMs?: number
): Promise<IrCatalogResult> {
  // TDnet は範囲一括取得できるのでシャード分散不要。重複実行を避け shard 0 のみ。
  if (shard && shard.part !== 0) return { ran: false };
  if (!Number.isFinite(nowMs)) throw new Error("TDnet catchup の現在時刻が不正です");
  if (deadlineMs !== undefined && (!Number.isSafeInteger(deadlineMs) || Date.now() >= deadlineMs)) throw new Error("TDnet catchupの絶対締切が不正または超過しました");

  const started = Date.now();

  // 取込の母集団。変更前 (core_stocks の全行) から、非普通株と、区分が NULL の active 行
  // だけを除く。P4b で入る非普通株の開示は取り込まず (Notion にも ir-catalog の一覧にも
  // 出さない)、is_active=0 の会社 (上場廃止・地域取引所の単独上場) の開示は取り込み続ける
  // (理由は src/shared/db/active-equity.ts の disclosureIngestCondition)。
  const codeToId = await loadIngestCodeToId(db);

  // TDnet の開示日は JST。日付境界も JST で揃える (UTC だと JST 午前に
  // 走ったとき当日分が翌日まで取れず、Notion 冪等キーも 1 日ずれる)。
  const JST_MS = 9 * 3600 * 1000;
  const to = new Date(nowMs + JST_MS); // 以降 getUTC* = JST 壁時計
  const range = catchupListingRange(nowMs, TDNET_PDF_RETAIN_DAYS);
  const dayKey = `${to.getUTCFullYear()}-${pad(to.getUTCMonth() + 1)}-${pad(
    to.getUTCDate()
  )}`;

  const sourceDeadline = deadlineMs === undefined ? undefined : deadlineMs - 10 * 60_000;
  const beforeSource = sourceDeadline === undefined ? undefined : () => {
    if (Date.now() >= sourceDeadline) throw new Error("TDnet catchupの新規取得期限です（原本閉鎖予算・未完）");
  };
  beforeSource?.();
  const items = beforeSource === undefined ? await listRange(range) : await listRange(range, beforeSource);
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) throw new Error("TDnet catchupの絶対締切です（原文保管を保持・再送なし）");
  // 一覧の最新 pubdate が止まっていると、空も「その窓は本当に 0 件」も言えない。
  // 日次完了ログと D1 取込の前に落とす（listRange がモックされても同じ）。
  const upstream = judgeYanoshinUpstream(newestPubdateOfItems(items), new Date(nowMs));
  const upstreamLine = formatYanoshinUpstreamLog(upstream);
  console.info(upstreamLine);
  if (upstream.judgement === "upstream_stopped") {
    throw new Error(`yanoshin upstream stopped: ${upstreamLine}`);
  }
  const existingTdnetIds = await loadTdnetIdsSince(
    db,
    new Date(nowMs - TDNET_PDF_RETAIN_DAYS * 86_400_000)
  );
  const selected = selectDisclosuresForCatchup({
    items,
    codeToId,
    existingTdnetIds,
    nowMs,
    recentWindowDays: WINDOW_DAYS,
    retainDays: TDNET_PDF_RETAIN_DAYS,
  });
  const missingLine = formatUniverseGapLog(
    "d1-missing",
    "TDnet一覧の母集団内で公開40日以内だがir_disclosuresに行が無い",
    selected.missingTdnetIds
  );
  if (selected.missingTdnetIds.length > 0) console.warn(missingLine);
  else console.info(missingLine);
  if (selected.pastRetainInUniverseIds.length > 0) {
    console.info(
      formatUniverseGapLog(
        "past-retain",
        "公開から40日を超えるため取り込まない",
        selected.pastRetainInUniverseIds
      )
    );
  }
  const r = await ingestBatch(db, selected.items, {
    batchKey: `tdnet-daily-${dayKey}`,
    source: `yanoshin TDnet WebAPI /tdnet/list/{YYYYMMDD}.json 日次キャッチアップ 1日ずつ全件 (範囲 ${range})`,
    archiveToNotion: true,
    dailySnapshot: true,
    notionByStock: true,
    notionByStockBudgetMs: NOTION_BUDGET_MS,
    notionByStockDeadlineMs: sourceDeadline,
    unsavedLookbackDays: TDNET_PDF_RETAIN_DAYS,
    codeToId,
  });
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) throw new Error("TDnet catchupの絶対締切です（既保管結果を保持・再送なし）");

  const elapsedSec = (Date.now() - started) / 1000;
  const bs = r.notionByStock;
  if (bs && "reachedDeadline" in bs && bs.reachedDeadline) {
    console.info(
      `[ir-catalog] 予算未完 range=${range} 銘柄別 created=${bs.created} upd=${bs.updated} skip=${bs.skippedExisting} （保存済みは保持）`
    );
    throw new Error("TDnet catchupの銘柄別Notionが予算内未完です（保存済みは保持、日次完了にしない）");
  }
  const bsInfo =
    bs && "created" in bs
      ? `銘柄別${bs.stocksTouched}社+${bs.created}/upd${bs.updated}/skip${bs.skippedExisting}/skipNF${bs.skippedNoFile}/rej${bs.rejudged}/err${bs.rowErrors}${
          bs.reachedDeadline ? "(打切)" : ""
        }`
      : bs && "error" in bs
        ? `銘柄別ERR`
        : "-";
  console.info(
    `[ir-catalog] 日次完了 range=${range} 一覧=${items.length} 取得=${r.fetched} ユニバース内=${r.inUniverse} 欠測=${selected.missingTdnetIds.length} upsert=${r.upserted} ${bsInfo} ${elapsedSec.toFixed(
      1
    )}s`
  );
  return {
    ran: true,
    range,
    fetched: r.fetched,
    inUniverse: r.inUniverse,
    upserted: r.upserted,
    unclassified: r.unclassified,
    byPrimaryTag: r.byPrimaryTag,
    notionArchive: r.notionArchive,
    notionByStock: r.notionByStock,
    elapsedSec,
  };
}
