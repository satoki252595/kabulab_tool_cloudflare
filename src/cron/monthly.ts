/**
 * 月次 rebuild オーケストレータ (Node。GitHub Actions の月次 cron が起動)。
 *
 * core_* / swing_* / yutai_benefits を読んで otakara の派生テーブル
 * (otakara_stock_financials / otakara_stock_scores) を再構築する。
 *
 * 特徴:
 *   - Yahoo を 1 回も叩かない (日次 sync が取得済みのデータを DB 経由で再利用)
 *   - D1 HTTP 書込 (createD1HttpDb)。multi-row upsert で投入する
 *   - 起動: stock-sync.yml の月次 cron → `pnpm sync:monthly:core`
 *
 * 母集団 (core_stocks) の JPX 同期は `pnpm sync:universe` で別途同期してから
 * 本 rebuild を走らせる (月次ワークフローが順に実行する)。
 *
 * CLAUDE.md のフォールバック禁止ルールに従い:
 *   - core_stock_financials が未作成の銘柄はスコア計算をスキップ (silent 0 にはしない)
 */

import { ANYTIME_RECORD_MONTH, assertBenefitSchedule, isRecurringBenefit } from "../../services/otakara-yutai/src/record-date.js";
import { japanDate } from "../../services/otakara-yutai/src/disclosure-review.js";
import { sql, eq, and, isNotNull, isNull } from "drizzle-orm";
import { createD1HttpBatchSender, createD1HttpDb } from "../shared/db/d1-http-client.js";
import { activeEquityCondition } from "../shared/db/active-equity.js";

import * as coreSchema from "../shared/db/core-schema.js";
import * as swingSchema from "../../services/swing-trading/src/db/schema.js";
import * as otakaraSchema from "../../services/otakara-yutai/src/db/schema.js";

import { scoreStock, type ScoringInput } from "../shared/scoring.js";
import { yieldBenefit, type YieldBenefit } from "../../services/otakara-yutai/data-scripts/yield-scope.js";
import { runDateKeys } from "./daily.js";
import { isCalendarDateString } from "../shared/vwap/proof.js";
import { collectUniverseOfficialEvents } from "./universe-official-events.js";
import {
  ensureUniverseOverlay,
  withBasicEvidence,
  type OverlayBatchSender,
  type OverlayCollectFn,
} from "./universe-overlay.js";

const SCHEMAS = { ...swingSchema, ...otakaraSchema };
type Db = ReturnType<typeof createMonthlyRebuildDb>;

export interface MonthlyRebuildResult {
  scoredStocks: number;
  elapsedSec: number;
  maDeviationHolds: { code: string; reason: MonthlyMaHoldReason }[];
}

type MonthlyMaHoldReason = "missing_indicator" | "missing_date" | "date_mismatch" |
  "missing_adjusted_close" | "invalid_adjusted_close" | "missing_ma25" | "invalid_ma25";

/** 同一indicator upsertのSMAと調整値だけをMA乖離率へ渡す。日足表から係数を推定しない。 */
export function monthlyMaComparison(
  financialDate: string,
  swing: Pick<typeof swingSchema.stockIndicators.$inferSelect, "latestDate" | "latestAdjustedClose" | "sma25"> | undefined,
): { price: number | null; holdReason: MonthlyMaHoldReason | null } {
  if (swing === undefined) return { price: null, holdReason: "missing_indicator" };
  if (!isCalendarDateString(financialDate) || !isCalendarDateString(swing.latestDate)) {
    return { price: null, holdReason: "missing_date" };
  }
  if (financialDate !== swing.latestDate) return { price: null, holdReason: "date_mismatch" };
  if (swing.latestAdjustedClose === null) return { price: null, holdReason: "missing_adjusted_close" };
  if (!Number.isFinite(swing.latestAdjustedClose) || swing.latestAdjustedClose <= 0) {
    return { price: null, holdReason: "invalid_adjusted_close" };
  }
  if (swing.sma25 === null) return { price: null, holdReason: "missing_ma25" };
  if (!Number.isFinite(swing.sma25) || swing.sma25 <= 0) return { price: null, holdReason: "invalid_ma25" };
  return { price: swing.latestAdjustedClose, holdReason: null };
}

/** Node→D1 HTTP クライアント (取込専用)。CLOUDFLARE_* env を内部で解決する。 */
export function createMonthlyRebuildDb() {
  return createD1HttpDb(SCHEMAS);
}

export async function runMonthlyRebuild(
  db: Db,
  deps: { collectOverlay?: OverlayCollectFn; sendOverlayBatch?: OverlayBatchSender; beforeSourceRequest?: () => void } = {}
): Promise<MonthlyRebuildResult> {
  const startedAt = Date.now();

  // 母集団 overlay: target-load 前に公式イベントを適用する (Issue #196)。
  // HOLD 残があれば不完全失敗を throw し、再構築へ進まない。
  const overlay = await ensureUniverseOverlay(db, {
    eligibilityAsOf: runDateKeys(startedAt).runDate,
    beforeSourceRequest: deps.beforeSourceRequest,
    collect:
      deps.collectOverlay ??
      withBasicEvidence((input) => collectUniverseOfficialEvents(input)),
    sendBatch: deps.sendOverlayBatch ?? createD1HttpBatchSender(),
  });
  if (overlay.applied) {
    console.info(
      `[sync-monthly] overlay 適用: delist=${overlay.result?.deactivated} ` +
        `transfer=${overlay.result?.marketUpdated} held=${overlay.result?.heldListingCodes.length}`
    );
  }

  // -----------------------------------------------------------------
  // Phase 1: is_yutai を yutai_benefits から導出 (自己修復)
  //
  // is_yutai は「優待がある銘柄か」= yutai_benefits に行が存在するか、と一意に
  // 定まる。母集団 seed (sync:universe) は is_yutai を触らないため、ここで毎月
  // yutai_benefits を真実として再導出する。
  // -----------------------------------------------------------------
  console.info("[sync-monthly] Phase 1: is_yutai 導出 (yutai_benefits 基準)");
  const yutaiExists = sql`EXISTS (SELECT 1 FROM ${otakaraSchema.yutaiBenefits} WHERE ${otakaraSchema.yutaiBenefits.stockId} = ${coreSchema.stocks.id})`;
  await db
    .update(coreSchema.stocks)
    .set({ isYutai: yutaiExists, updatedAt: sql`(unixepoch())` })
    .where(sql`${coreSchema.stocks.isYutai} <> (${yutaiExists})`);

  // -----------------------------------------------------------------
  // Phase 2: otakara public 再構築
  //
  // core_stock_financials + swing_stock_indicators + yutai_benefits を読んで、
  // otakara_stock_financials と otakara_stock_scores に書き戻す。
  // D1 bind 上限のため inArray は使わず全件 SELECT + in-memory Map で引く。
  // -----------------------------------------------------------------
  console.info("[sync-monthly] Phase 2: otakara public 再構築");

  // 母集団は日次 (src/cron/daily.ts の loadDailyTargets) と同じ active かつ equity。
  // 母集団から外れた行 (上場廃止した銘柄など) の断面 (core_stock_financials /
  // swing_stock_indicators) は日次で更新されず凍結するので、ここでも作り直さない
  // (作り直すと、止まった値に毎月その日の data_date が付き、新しい値に見える)。
  // このコードは既に書かれた otakara 行を消さない。一覧・件数は同じ述語で隠し、
  // 詳細 (/stocks/:code) は data_date を「財務指標の更新日」として出す。
  // 2026-09-13 に日次の対象から外れた非普通株 9 銘柄 (reit_fund 8 /
  // investment_certificate 1) は、同日のユーザー決定で core_stocks の行ごと元データから
  // 削除する (一回限りの手作業で、このコードの仕事ではない)。削除後、その詳細は 404 になる。
  //
  // 株価/財務値の日付は元core行を保持する。月次の実行日で鮮度を進めない。
  const activeStocks = await db
    .select({ id: coreSchema.stocks.id, code: coreSchema.stocks.code })
    .from(coreSchema.stocks)
    .where(and(activeEquityCondition(), eq(coreSchema.stocks.isYutai, true)));

  const coreFinancials = await db.select().from(coreSchema.stockFinancials);
  const coreFinMap = new Map(coreFinancials.map((f) => [f.stockId, f]));

  const swingIndicators = await db.select().from(swingSchema.stockIndicators);
  const swingIndMap = new Map(swingIndicators.map((i) => [i.stockId, i]));

  // 利回りは「**価値が算定できる最小の保有段階**での利回り」と定義する。
  // NULL 行も含めて最低単元を決めると、最小段階の優待が金額換算不能な銘柄で
  // 分子が 0 になり、本来 0.3% などの妥当な利回りが出ていた 95 銘柄が一斉に
  // 算定不能になる（本番データで実測）。
  // 由来つき (company) で金額がある行だけ読み、`yieldBenefit` の通過分だけを
  // 分子に入れる。裸の company スタンプ (legacy の未認定値) や source NULL 値、
  // 一回限り・数年に1回・もらえない権利月の行は入れない。
  const benefitRows = await db
    .select({
      stockId: otakaraSchema.yutaiBenefits.stockId,
      minShares: otakaraSchema.yutaiBenefits.minShares,
      recordMonth: otakaraSchema.yutaiBenefits.recordMonth,
      recordDate: otakaraSchema.yutaiBenefits.recordDate,
      description: otakaraSchema.yutaiBenefits.description,
      estimatedValue: otakaraSchema.yutaiBenefits.estimatedValue,
      estimateValueSource: otakaraSchema.yutaiBenefits.estimateValueSource,
    })
    .from(otakaraSchema.yutaiBenefits)
    .where(
      and(
        isNull(otakaraSchema.yutaiBenefits.recordDate),
        isNotNull(otakaraSchema.yutaiBenefits.estimatedValue),
        eq(otakaraSchema.yutaiBenefits.estimateValueSource, "company"),
      ),
    );
  // 権利月・ジャンルの集計 (L-51)。利回り用とは別に**全優待行**から引く。
  // 月/ジャンルの絞り込みは金額換算の可否と無関係なので、estimatedValue の
  // NULL 行を落とすと絞り込みの母集団が欠ける (旧 IN 副問合せに条件は無い)。
  // description/minShares も一緒に引き、利回りの recipient context
  // (同一文言の群。NULL/他出典の兄弟行も数える) に共用する。2 度引きしない。
  const monthGenreRows = await db
    .select({
      stockId: otakaraSchema.yutaiBenefits.stockId,
      recordMonth: otakaraSchema.yutaiBenefits.recordMonth,
      recordDate: otakaraSchema.yutaiBenefits.recordDate,
      genreId: otakaraSchema.yutaiBenefits.genreId,
      minShares: otakaraSchema.yutaiBenefits.minShares,
      description: otakaraSchema.yutaiBenefits.description,
    })
    .from(otakaraSchema.yutaiBenefits);
  const displaySets = groupBenefitDisplaySets(monthGenreRows, japanDate(new Date(startedAt)));
  // recipient context は全優待行から。SQL 述語で絞った分子候補に適用する。
  const groupCtx = new Map<string, { minShares: number[]; recordMonths: number[] }>();
  for (const b of monthGenreRows) {
    if (!isRecurringBenefit(b)) continue;
    const key = `${b.stockId}\0${b.description}`;
    const g = groupCtx.get(key);
    if (g) {
      g.minShares.push(b.minShares);
      g.recordMonths.push(b.recordMonth);
    } else {
      groupCtx.set(key, { minShares: [b.minShares], recordMonths: [b.recordMonth] });
    }
  }
  const benefitMap = new Map<number, YieldBenefit[]>();
  for (const b of benefitRows) {
    if (!isRecurringBenefit(b)) continue;
    const row = yieldBenefit(
      b,
      groupCtx.get(`${b.stockId}\0${b.description}`) ?? { minShares: [b.minShares], recordMonths: [b.recordMonth] }
    );
    if (row === null) continue;
    const list = benefitMap.get(b.stockId);
    if (list) list.push(row);
    else benefitMap.set(b.stockId, [row]);
  }

  let scoredCount = 0;
  const maDeviationHolds: MonthlyRebuildResult["maDeviationHolds"] = [];

  // 行を貯めて表ごとに multi-row upsert (L-56)。1 銘柄=2 upsert 逐次だと
  // 3,230 往復/670 秒かかる。D1 bind 上限 (100/文): financials 18 列×5 行=90、
  // scores 6 列×16 行=96。列を足したらチャンクも直すこと。
  const FIN_ROWS_PER_STATEMENT = 5;
  const SCORES_ROWS_PER_STATEMENT = 16;
  const finRows: (typeof otakaraSchema.stockFinancials.$inferInsert)[] = [];
  const scoreRows: (typeof otakaraSchema.stockScores.$inferInsert)[] = [];

  for (const s of activeStocks) {
    const core = coreFinMap.get(s.id);
    if (!core) continue; // 未取得銘柄はスキップ (silent 0 は禁止)

    const swing = swingIndMap.get(s.id);
    const benefits = benefitMap.get(s.id) ?? [];
    const yutaiYield = calcYutaiYield(core.price, benefits);
    const maComparison = monthlyMaComparison(core.dataDate, swing);
    if (maComparison.holdReason !== null) maDeviationHolds.push({ code: s.code, reason: maComparison.holdReason });

    const input: ScoringInput = {
      price: maComparison.price,
      per: core.per,
      pbr: core.pbr,
      dividendYield: core.dividendYield,
      roe: core.roe,
      ma25: swing?.sma25 ?? null,
      rsi14: swing?.rsi14 ?? null,
      macd: swing?.macd ?? null,
      macdSignal: swing?.macdSignal ?? null,
      yutaiYield,
    };
    const score = scoreStock(input);

    finRows.push({
      stockId: s.id,
      price: core.price,
      per: core.per,
      pbr: core.pbr,
      dividendYield: core.dividendYield,
      eps: core.eps,
      bps: core.bps,
      roe: core.roe,
      roa: core.roa,
      marketCap: core.marketCap,
      ma5: swing?.sma5 ?? null,
      ma25: swing?.sma25 ?? null,
      ma75: swing?.sma75 ?? null,
      rsi14: swing?.rsi14 ?? null,
      macd: swing?.macd ?? null,
      macdSignal: swing?.macdSignal ?? null,
      yutaiYield,
      dataDate: core.dataDate,
    });
    scoreRows.push({
      stockId: s.id,
      fundamentalScore: score.fundamentalScore,
      technicalScore: score.technicalScore,
      totalScore: score.totalScore,
      yutaiMonths: displaySets.get(s.id)?.yutaiMonths ?? null,
      yutaiGenreIds: displaySets.get(s.id)?.yutaiGenreIds ?? null,
    });

    scoredCount++;
  }

  // 失敗したら throw して run 全体を止める (従来の逐次 upsert と同じ。月次は
  // 全再構築で冪等なので、次 run が書き直す)。
  for (let i = 0; i < finRows.length; i += FIN_ROWS_PER_STATEMENT) {
    await db
      .insert(otakaraSchema.stockFinancials)
      .values(finRows.slice(i, i + FIN_ROWS_PER_STATEMENT))
      .onConflictDoUpdate({
        target: otakaraSchema.stockFinancials.stockId,
        set: {
          price: sql`excluded.price`,
          per: sql`excluded.per`,
          pbr: sql`excluded.pbr`,
          dividendYield: sql`excluded.dividend_yield`,
          eps: sql`excluded.eps`,
          bps: sql`excluded.bps`,
          roe: sql`excluded.roe`,
          roa: sql`excluded.roa`,
          marketCap: sql`excluded.market_cap`,
          ma5: sql`excluded.ma_5`,
          ma25: sql`excluded.ma_25`,
          ma75: sql`excluded.ma_75`,
          rsi14: sql`excluded.rsi_14`,
          macd: sql`excluded.macd`,
          macdSignal: sql`excluded.macd_signal`,
          yutaiYield: sql`excluded.yutai_yield`,
          dataDate: sql`excluded.data_date`,
          fetchedAt: sql`(unixepoch())`,
        },
      });
  }
  for (let i = 0; i < scoreRows.length; i += SCORES_ROWS_PER_STATEMENT) {
    await db
      .insert(otakaraSchema.stockScores)
      .values(scoreRows.slice(i, i + SCORES_ROWS_PER_STATEMENT))
      .onConflictDoUpdate({
        target: otakaraSchema.stockScores.stockId,
        set: {
          fundamentalScore: sql`excluded.fundamental_score`,
          technicalScore: sql`excluded.technical_score`,
          totalScore: sql`excluded.total_score`,
          yutaiMonths: sql`excluded.yutai_months`,
          yutaiGenreIds: sql`excluded.yutai_genre_ids`,
          scoredAt: sql`(unixepoch())`,
        },
      });
  }

  const elapsedSec = (Date.now() - startedAt) / 1000;
  console.info(
    `[sync-monthly] 完了: 優待スコア=${scoredCount} 所要=${elapsedSec.toFixed(1)}s`
  );

  if (maDeviationHolds.length > 0) console.warn(`[sync-monthly] MA25成分HOLD: ${JSON.stringify(maDeviationHolds)}`);
  return { scoredStocks: scoredCount, elapsedSec, maDeviationHolds };
}

/**
 * 優待利回りを算出する
 *
 * 優待利回り(%) = (優待の推定価値合計 / (株価 × 最低必要株数)) × 100
 *
 * 「保有しているだけで確実に受け取れる価値」だけを分子に入れる。
 * 抽選や、大きな買い物を条件にするキャッシュバックを合算すると、
 * 実在しない利回りが出る（本番実測）:
 *
 *   7578  65円 ×100株=6,500円 に対し「50万円相当の商品券贈呈(抽選)」を
 *         3月・9月の2回ぶん確定価値として合算 → 16,676.9%
 *   3477  「新築分譲住宅のキャッシュバック20万円」を年2回合算 → 455.3%
 *   5618  「定額カルモくん申込みで100,000円キャッシュバック」 → 694.2%
 *
 * いずれもスクリーニングの上位に出ていた。
 */

/**
 * 条件付き優待を**文言では判定しない**（判定器を作らない）。
 *
 * 検討して捨てた案を記録しておく。本番データで実際に試した結果である。
 *
 * - 「キャッシュバック」「申込み」「入会時」「購入時」等で弾く
 *   → 「買物金額の5%キャッシュバック」のような正当な優待も同じ語を使うため、
 *      利回り 0.3% の銘柄まで含め **93 銘柄が誤って算定不能**になった
 * - 「抽選」だけで弾く
 *   → 「抽選**に当選されなかった場合は**3,000円相当」(2751 = 必ずもらえる)、
 *      「特製QUOカード1,000円相当…フジテレビ番組観覧(抽選)」(4676 = QUOカードは確実)、
 *      「…日本酒のセット、抽選で塩数の子は上限1000個」(2683 = 本体は確実)
 *      のように、**優待の一部だけが抽選**のケースを丸ごと落としてしまう
 *
 * 「優待全体が抽選か、一部だけか」をテキストから見分けるのは推定であり、
 * §3-1 に反する。桁外れの値は下の上限側で拾えば足りる。
 */

/**
 * これを超える優待利回りは推定が壊れているとみなし、値を出さない。
 *
 * 本番 1,261 銘柄の実測分布: ≤5% が 86.8% / ≤10% が 94.9% / ≤30% が 98.3% /
 * ≤50% が 98.6%。50% 超の 18 件（1.4%）はすべて上記の条件付き優待が
 * 混ざったもので、実在する利回りではない。
 *
 * 推定できない優待を 0 円として扱うのではなく **値を出さない**のは、
 * 既存の「金額換算が難しい優待」表示と同じ方針（§3-1 推定禁止）。
 */
export const YUTAI_YIELD_MAX_PCT = 50;

/** 昇順・重複なし JSON (P4 backfill の json_group_array と同じ形)。空は NULL。 */
function toJsonSet(set: Set<number> | undefined): string | null {
  return set === undefined || set.size === 0
    ? null
    : JSON.stringify([...set].sort((a, b) => a - b));
}

/**
 * 優待行の集合から銘柄ごとの表示用月・ジャンル集合を作る (純関数)。
 * 月次 rebuild と phantom 削除の repair-CAS が同一関数を使う
 * (削除だけだと scores の絞り込みが古い月のまま残るため、post-image の
 * 全優待行から引き直す)。入力は**全優待行** (金額換算の可否で落とさない)。
 * 一回限りの優待は、基準日 `asOf` (日本時間の今日) 以降のものだけ載せる。過ぎたものは
 * もう取れないので、その月の一覧に出さない。
 * 行が無い銘柄は Map に載らない (呼び出し側が null にする)。
 */
export function groupBenefitDisplaySets(
  rows: readonly { stockId: number; recordMonth: number; recordDate: string | null; genreId: number }[],
  asOf: string,
): Map<number, { yutaiMonths: string | null; yutaiGenreIds: string | null }> {
  const monthMap = new Map<number, Set<number>>();
  const genreMap = new Map<number, Set<number>>();
  for (const b of rows) {
    assertBenefitSchedule(b);
    if (b.recordDate !== null && b.recordDate < asOf) continue;
    if (b.recordMonth !== ANYTIME_RECORD_MONTH) {
      let months = monthMap.get(b.stockId);
      if (!months) monthMap.set(b.stockId, (months = new Set()));
      months.add(b.recordMonth);
    }
    // 随時は月カレンダーに載せず、優待ジャンルは保持する。
    let genres = genreMap.get(b.stockId);
    if (!genres) genreMap.set(b.stockId, (genres = new Set()));
    genres.add(b.genreId);
  }
  const out = new Map<number, { yutaiMonths: string | null; yutaiGenreIds: string | null }>();
  for (const [stockId] of genreMap) {
    out.set(stockId, {
      yutaiMonths: toJsonSet(monthMap.get(stockId)),
      yutaiGenreIds: toJsonSet(genreMap.get(stockId)),
    });
  }
  return out;
}

/** 最少の株数を買った人が1年に受け取る優待額 ÷ 投資額 (%)。額が無い・上限を超えるときは null。 */
export function calcYutaiYield(price: number | null, benefits: readonly YieldBenefit[]): number | null {
  if (price === null || price <= 0) return null;
  if (benefits.length === 0) return null;

  // 額の決まった行のうち最小の保有段階（呼び出し側が額の無い行を除いている）
  const minRequired = Math.min(...benefits.map((b) => b.minShares));
  const investmentAmount = price * minRequired;
  const tier = benefits.filter((b) => b.minShares === minRequired);
  // 長く持つ人だけの上乗せは、買った人がすぐには受け取れない。必要な保有期間が最も短い行だけを足す。
  const shortest = Math.min(...tier.map((b) => b.holdingMonths));
  const totalValue = tier
    .filter((b) => b.holdingMonths === shortest)
    .reduce((sum, b) => sum + b.estimatedValue, 0);

  if (totalValue <= 0) return null;
  const pct = (totalValue / investmentAmount) * 100;
  // 上限超過は「高利回り」ではなく「推定が壊れている」。値を出さない。
  if (pct > YUTAI_YIELD_MAX_PCT) return null;
  return pct;
}
