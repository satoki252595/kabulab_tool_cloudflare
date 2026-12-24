/**
 * 日次 sync オーケストレータ (Node / GitHub Actions 実行)。
 *
 * 3 サービス (001 RSI / 002 otakara / 003 swing) が必要とする日次データを 1 本の
 * 統一フローで取得・計算・書き込む。
 *
 * 実行形態（計算は Node、proxy / D1 は Workers Paid アカウントを利用）:
 *   - **Node で実行**（GitHub Actions / ローカル CLI）。D1 へは `createD1HttpDb`
 *     (sqlite-proxy → D1 REST) で直接書き込む。
 *   - Yahoo は通常 `YAHOO_PROXY_BASE` 経由。Actions株式の明示directは同じD1
 *     停止行を確認してNodeから取得する。どちらもYahooの429は発生し得る。
 *     proxy / D1 は Paid の包含枠と超過分の従量課金が適用される。
 *   - 起動: `pnpm sync:daily:core`（scripts/sync/daily.ts）/ GitHub Actions。
 *
 * フロー（母集団同期 Phase 0 は除外）:
 *   Phase 1. ブートストラップ: core_stocks の active かつ equity の銘柄を取得 +
 *            swing_stock_indicators.latest_date を LEFT JOIN (増分判定用)
 *   Phase 2. マクロコンテキスト (^N225 / ^VIX / ^GSPC / NIY=F + 日経VI)
 *   Phase 3. worker pool で各銘柄: Chart(5y)+QuoteSummary 取得 → 全指標を計算 →
 *            core_financials / rsi_percentile / swing_* を **増分** upsert +
 *            p_momentum へ 1 文 upsert（L-47。Phase 6 の読み直しはしない）
 *   Phase 4. swing_daily_ohlcv の保持期間 prune（月曜 UTC の run のみ。
 *            全銘柄を一括。書き込み経路から独立させてあるので、同期が止まった
 *            銘柄でも保持本数が効く）
 *   Phase 5. セクター集計（当日更新済 indicators から集計・90% カバレッジ guard）
 *   Phase 6. p_momentum の仕上げ: source_max_date の backfill + 掃除 DELETE
 *
 * 母集団 (core_stocks) の JPX 同期は xlsx パーサが Node 専用のため
 * `pnpm sync:universe`（src/cron/universe.ts）で別途同期する。
 *
 * D1 書込コスト対策: OHLCV は「既存 MAX(date) より新しい bar のみ」を増分 upsert
 * する。初回(空)は全 6mo backfill、以降は当日分 1〜2 行のみ。
 * 実際の rows-written を減らし、Paid の包含枠と超過課金を管理する。
 *
 * CLAUDE.md のフォールバック禁止ルールに従い:
 *   - Yahoo の取得失敗は failure として明示し、上場状態は変更しない
 *   - is_active の所有者は JPX 公式一覧を読む universe sync に限定する
 *   - 日経VI 取得失敗は judgeMacro() が HOLD を返すので B/C 判定に変えない
 *   - マクロ 4 指数のどれかが取れない場合も null で通す
 */

import { sql, eq, and, or, gte, lte, lt, asc, isNull, inArray, getTableColumns, getTableName } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { parseStockCode } from "../shared/jpx/stock-code.js";
import { createD1HttpBatchSender, createD1HttpDb, toD1BatchStatements, type D1BatchStatement } from "../shared/db/d1-http-client.js";
import { publicSectorColumn } from "../shared/db/public-columns.js";
import { activeEquityCondition } from "../shared/db/active-equity.js";
import {
  jssFinancials,
  pickAnnualSeries,
  PUBLISHABLE_LICENSE_TAG,
  type JssAnnualRow,
} from "../shared/db/jss-financials.js";
import { sharedEnv } from "../shared/env.js";
import { installScheduledDeadline, nativeJobExecutionWindow, scheduledAtForDate, scheduledMacroWindow, ScheduledSourceDeadlineError } from "../shared/scheduled-admission.js";
import { assertStockSyncDeadline, assertStockSyncStart, stockSyncExecutionWindow, stockSyncRunDate } from "../shared/stock-sync-window.js";
import {
  ensurePriceSyncDb,
  recordPriceSyncLog,
  recordPrimaryData,
  verifyArchivedAttachments,
  type PriceSyncStatus,
} from "../shared/notion-archive/index.js";
import { sha256HexBytes } from "../shared/sha256.js";
import type { StockCorporateDiagnostics } from "../shared/yahoo/stock-corporate-events.js";
import { collectOfficialRightsCustody, type OfficialRightsCustody } from "./rights-official-custody.js";
import { confirmedCloseOnDate, diagnoseConfirmedCloses, selectConfirmedCloses } from "./macro-session.js";
import { marketClosure } from "../shared/market-calendar.js";
import { captureMacroJpLeg, loadMacroJpLeg, macroJpCacheKey, recoverMacroJpLeg, type MacroJpLeg, type MacroJpLegStore } from "./macro-jp-leg.js";
import { INC_FINANCIALS_STALE_TAG, formatConfirmedHoldDiag, formatMacroGateHoldLines, formatMissingJpLegHoldLine, formatNullBandHoldLog, formatStockSessionDiag, type MacroGateHoldLogInput } from "./inc-financials-stale-diag.js";
import { finishNullBarsSummaryLine, logFreshCloseNullBars, startNullBarsRun } from "./inc-stock-sync-null-bars-diag.js";

// core スキーマ (共有。日次 sync が更新)
import * as coreSchema from "../shared/db/core-schema.js";
// rsi スキーマ
import * as rsiSchema from "../../services/rsi-screening/src/db/schema.js";
// swing スキーマ
import * as swingSchema from "../../services/swing-trading/src/db/schema.js";
// L2 投影 (p_*)。writer はこの cron だけ。
import * as projectionSchema from "../shared/db/projection-schema.js";
import { encodeCloses, isUsableClose } from "../shared/indicators/momentum-series.js";

import {
  fetchChart,
  fetchStockRawData,
  YahooRateLimitError,
  YahooRawTooLargeError,
  type YahooRawCapture,
  type RsiHistoryHold,
  type YahooTransport,
} from "../shared/yahoo/client.js";
import { YahooSharedCooldownError } from "../shared/yahoo/shared-cooldown.js";
import { archiveYahooRawBatch, type YahooRawAttempt, type YahooRawMissing } from "../shared/yahoo/raw-custody.js";
import { checkFreshClose, requiredAdjustedClose } from "../shared/yahoo/bar-sanity.js";
import { fetchNikkeiVi } from "../shared/yahoo/nikkei-vi.js";
import { calculateAllRsiSeries } from "../shared/indicators/rsi.js";
import { computeRsiPercentileSnapshot } from "../shared/indicators/percentile.js";
import { evaluateBlueChip } from "../shared/indicators/blue-chip.js";
import {
  sma,
  atr14,
  rsi14,
  macd as calcMacd,
  rangeAndFib,
  avgTurnover,
  avgVolume,
  volumeRatio,
  pctChange1d,
} from "../shared/indicators/technical.js";
import { screenStock } from "../shared/screener.js";
import { STOCK_SPLIT_WINDOW_HOLD } from "../shared/yahoo/stock-corporate-events.js";
import { detectAllPatterns, type IndicatorSnapshot } from "../shared/patterns.js";
import { judgeMacro } from "../shared/macro.js";
import {
  aggregateSectors,
  type StockChangeInput,
} from "../shared/sector-aggregate.js";
import type { DailyOhlcv } from "../shared/types.js";
import { rootCauseMessage } from "../shared/errors.js";
import { collectUniverseOfficialEvents } from "./universe-official-events.js";
import { recordStockSyncFailures } from "./stock-sync-failures.js";
import {
  ensureUniverseOverlay,
  withBasicEvidence,
  type OverlayBatchSender,
  type OverlayCollectFn,
} from "./universe-overlay.js";

// -----------------------------------------------------------------------------
// 型定義
// -----------------------------------------------------------------------------

// createD1HttpDb は core_* を自動登録するので rsi/swing/p_* スキーマのみ渡す。
const SCHEMAS = { ...rsiSchema, ...swingSchema, ...projectionSchema };
type Db = ReturnType<typeof createDailyDb>;

/** 日次 sync の結果サマリ */
export interface DailySyncResult {
  /** 処理対象の件数 = `core_stocks` の active かつ equity (`loadDailyTargets`)。 */
  totalStocks: number;
  successStocks: number;
  failedStocks: number;
  /** 当日金融・短期指標の更新数。長期RSI HOLDの部分更新を含む。 */
  currentUpdatedStocks?: number;
  historyHeldStocks?: number;
  /** null = 株式専用の実行でマクロは対象外。 */
  marketContextOk: boolean | null;
  elapsedSec: number;
  failures: { code: string; error: string }[];
  /**
   * 取引日 (この run が実際に書き込んだ最新バーの日付。
   * `swing_daily_ohlcv` の MAX(date) から導出。§Phase 6)。
   * 導出できなかった (Phase 3 が実質全滅) 場合は `null`
   * (「株価の日次同期」記録は推測せず状態=失敗にする — ルール2)。
   */
  tradingDate: string | null;
  /**
   * 失敗バッチの一次保管キー (`price-sync-batch-{runId}`)。
   * 結果が返る = 保管済み (保管失敗は結果を返さず throw する)。
   * CLI の 20 グループ表示は要約。このキーの JSON が切詰なし正本。
   */
  batchKey: string;
}

/** 銘柄ごとの処理結果 (in-memory) */
interface StockSnapshot {
  corporateDiagnostics?: StockCorporateDiagnostics;
  stockId: number;
  code: string;
  sector: string | null;

  // 生データ
  latestClose: number | null;
  latestOpen: number | null;
  latestHigh: number | null;
  latestLow: number | null;
  latestVolume: number | null;
  latestDate: string;
  previousClose: number | null;

  // ファンダ (QuoteSummary)
  price: number | null;
  per: number | null;
  pbr: number | null;
  dividendYield: number | null;
  eps: number | null;
  bps: number | null;
  roe: number | null;
  roa: number | null;
  marketCap: number | null;
  operatingMarginTtm: number | null;
  dataDate: string;
  annualFinancials: { fiscalYear: number; revenue: number | null }[];

  // RSI (rsi-screening 用)
  rsiHistoryHold?: RsiHistoryHold;
  rsiPercentile: {
    rsi10: number | null;
    rsi10Percentile: number | null;
    rsi40: number | null;
    rsi40Percentile: number | null;
    rsi120: number | null;
    rsi120Percentile: number | null;
    rsiMinPercentile: number | null;
    /** パーセンタイル母集団に使った終値の本数 (UI の「母数 N」) */
    sampleBars: number;
  } | null;
  blueChip: {
    isBlueChip: boolean;
    operatingMarginTtm: number | null;
    revenueTrend: number | null;
  };

  // テクニカル (swing-trading / otakara-yutai 用)
  sma5: number | null;
  sma20: number | null;
  sma25: number | null;
  sma60: number | null;
  sma75: number | null;
  atr14: number | null;
  atrPct: number | null; // %
  rsi14: number | null;
  macd: number | null;
  macdSignal: number | null;
  macdHist: number | null;
  range20dHigh: number | null;
  range20dLow: number | null;
  rangeWidth: number | null;
  fib382: number | null;
  fib500: number | null;
  fib618: number | null;
  avgTurnover20d: number | null;
  volume20d: number | null;
  volumeRatio: number | null;
  pctChange1d: number | null;
  trendLong: boolean;
  trendShort: boolean;
  perfectOrderLong: boolean;
  perfectOrderShort: boolean;

  // 6mo スライス (entry signal 用)
  ohlcv6mo: DailyOhlcv[];
}

// -----------------------------------------------------------------------------
// 定数
// -----------------------------------------------------------------------------

/** ワーカー並列度 (Yahoo はエッジプロキシ経由でも upstream 制限に配慮) */
const CONCURRENCY = 1;
/** ワーカー間隔 (ms) */
const DELAY_MS = 150;
/** 銘柄開始の間隔。実HTTPの間隔は共有Yahooクライアントが制御する。 */
const STOCK_START_INTERVAL_MS = DELAY_MS / CONCURRENCY;
/**
 * 一過性失敗の回収に使える時間予算 (ms)。run 開始からの経過で見る。
 *
 * 通常producerは retry:false で同一runの再取得を停止する。
 * 明示的に回収する呼出しだけがこの予算を使用する。
 */
const RECOVERY_TIME_BUDGET_MS = 3_600_000;
/** 失敗率がこの以下なら run 成功扱いにする (L-57。Issue にはコメントする)。 */
const TOLERATED_FAILURE_RATE = 0.01;

/**
 * 月曜 (UTC) だけ真。週1ジョブ (prune・年次) の同 run 内分岐用。
 *
 * 株式cronは平日09:00 UTC（18:00 JST）なのでUTC曜日で見る。JSTでも月〜金曜の当日。
 * UTC月曜が週の最初の株式run。
 */
export function isMondayUtc(now: Date = new Date()): boolean {
  return now.getUTCDay() === 1;
}

/**
 * run 開始 instant から週1ゲートと日付キーを決める (純関数)。
 *
 * 週1ジョブ (prune・年次) の月曜判定と market/sector 表の日付キーは
 * run 開始時刻に固定する。Phase 実行時刻 (`new Date()`) で評価すると、
 * UTC 日跨ぎの run で月曜判定が外れて prune が飢餓する (F-05)。
 * 旧 21:00 UTC 日程では開始遅延 2〜3h で Phase 4 が火曜に落ち、
 * 3,689 銘柄が 90 本超過まで積み上がった。
 */
export function runDateKeys(startedAt: number): {
  runDate: string;
  runMonday: boolean;
} {
  const at = new Date(startedAt);
  return {
    runDate: stockSyncRunDate(startedAt),
    runMonday: isMondayUtc(at),
  };
}

const SCHEDULED_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * CF scheduler からの予定 UTC 日を検証する (検証のみ)。
 *
 * target=scheduled-stocks / scheduled-context のとき SCHEDULED_DATE は必須 (欠落・空・空白は
 * fetch 前に落とす。workflow input の required だけでは target 別の必須を
 * 表せないため Node 入口で見る)。設定値は YYYY-MM-DD 形式・実在日・
 * 今回の対象日 (run 開始 UTC 日) との一致を要求する。手動 stocks 等の
 * 未設定は現契約どおり素通りする。
 * 検証に使うだけで、targetDate の上書き・時刻のバックデート・
 * 原本日付の書き換えは一切しない。
 */
export function assertScheduledDate(targetDate: string): void {
  const v = sharedEnv.SCHEDULED_DATE();
  if (v === undefined) {
    const target = sharedEnv.STOCK_SYNC_TARGET();
    if (target === "scheduled-stocks" || target === "scheduled-context") {
      throw new Error(
        `target=${target} には SCHEDULED_DATE が必須です`
      );
    }
    return;
  }
  const m = SCHEDULED_DATE_RE.exec(v);
  if (!m) {
    throw new Error(`SCHEDULED_DATE の形式が不正です: ${v} (YYYY-MM-DD)`);
  }
  const roundTrip = new Date(
    Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  )
    .toISOString()
    .slice(0, 10);
  if (roundTrip !== v) {
    throw new Error(`SCHEDULED_DATE が実在日ではありません: ${v}`);
  }
  if (v !== targetDate) {
    throw new Error(
      `SCHEDULED_DATE(${v}) が今回の対象日(${targetDate})と一致しません`
    );
  }
}
/** source期限が30秒の待機予算を超える回収は未試行で残す。 */
const MAX_RECOVERY_BACKOFF_MS = 30_000;
const MARKET_CONTEXT_CHART_SYMBOLS = [
  "^N225",
  "^VIX",
  "^GSPC",
  "NIY=F",
] as const;
const NIKKEI_VI_TARGET = "NIKKEI_VI" as const;
type MarketContextChartSymbol = (typeof MARKET_CONTEXT_CHART_SYMBOLS)[number];
type MarketContextTarget =
  | MarketContextChartSymbol
  | typeof NIKKEI_VI_TARGET;
interface MarketContextChartValue {
  /** 最新 confirmed bar の実終値 (形成中バー・snapshot は入れない)。 */
  price: number | null;
  /** 確定日より前の最新バーの実終値。無ければ null (pct は null)。 */
  prevClose: number | null;
  /** price バーの日付 ('YYYY-MM-DD')。GSPC の確定日が行キーになる。 */
  date: string | null;
}
interface MarketContextDraft {
  charts: Record<MarketContextChartSymbol, MarketContextChartValue>;
  nikkeiVi: number | null;
  /** VI の ZXD (データ日付)。行キーとの照合に使う。 */
  nikkeiViDate: string | null;
}
/** 定時 run が既に取得した 1mo chart。欠け日はここから日付 d の bar だけを使う。 */
interface MacroChartCapture {
  raw: Uint8Array;
  ohlcv: DailyOhlcv[];
}
/** マクロ一次原本の run-local collector (1 target × attempt ごとに 1 件)。 */
interface MacroRawAttempt {
  target: MarketContextTarget;
  attempt: number;
  /** 実要求開始・完了時刻 (ISO8601)。run startedAt とは別に attempt 毎。 */
  requestedAt: string;
  completedAt: string;
  status: number | null;
  bytes: Uint8Array | null;
  sha256: string | null;
  /** 通信失敗などで body が無い理由 (body があるとき null)。 */
  noBodyReason: string | null;
  /**
   * chart capture の受信時刻 (ISO)。ログ専用。
   * 一次原本 manifest には書かない。VI HTML capture には時刻が無いので null。
   */
  receivedAt: string | null;
}
type MacroGateHoldSources = Omit<MacroGateHoldLogInput, "reason">;
/**
 * swing_daily_ohlcv の保持本数 (営業日相当)。増分 upsert と併せて書込/容量を抑える。
 * 適用は Phase 4 の一括 sweep (pruneOhlcvRetention) — 書き込み経路では行わない。
 */
const OHLCV_RETENTION_DAYS = 90;
/**
 * 表ごとの multi-row upsert の行数/文 (L-56)。D1 の bind 上限 (100/文) 対策。
 * 行数×列数 ≤ 100。列を足したらここも直すこと (universe.ts の UPSERT_CHUNK と
 * 同じ規約。flush-snapshot.test.ts が bind 数を実測で固定)。
 */
const FLUSH_ROWS_PER_STATEMENT = {
  /** 年次: 3 列 × 33 = 99 */
  annual: 33,
  /** ②断面: 12 列 × 8 = 96 */
  financials: 8,
  /** rsi: 12 列 × 8 = 96 */
  rsi: 8,
  /** OHLCV: 8 列 × 12 = 96 (旧 OHLCV_CHUNK) */
  ohlcv: 12,
  /** 指標 (同一snapshotのadjcloseを含む38列): 38 × 2 = 76。3行は114で上限超え */
  indicators: 2,
  /** シグナル (run 刻み込みで 11 列): 11 × 9 = 99 */
  signals: 9,
  /** モメンタム投影: 6 列 × 16 = 96 */
  momentum: 16,
} as const;
/** sector_daily insert は明示 5 列 × 16 行 = 80 bind。既存 16 行チャンクを維持。 */
const SECTOR_CHUNK = 16;
/** prune の DELETE 1 文に載せる stock_id 数 (bind 上限 100: ids + retention で余裕を取る) */
const OHLCV_PRUNE_ID_CHUNK = 50;
// -----------------------------------------------------------------------------
// エントリポイント
// -----------------------------------------------------------------------------

/**
 * Node から D1 へ書き込む Drizzle クライアントを作成する (取込専用 HTTP)。
 * createD1HttpDb が CLOUDFLARE_* env (型付きアクセサ) を内部で解決する。
 */
export function createDailyDb() {
  return createD1HttpDb(SCHEMAS);
}

/**
 * 監視上の失敗か。失敗率 ≤1% は成功扱い (L-57)。
 *
 * 以前は 1 件でも失敗で run 失敗にし、52% の run が失敗扱いになっていた。
 * 上場廃止・Yahoo 欠損などの恒久失敗が毎日数件は出るため、≤1% は成功扱いにし、
 * 代わりに Issue へコメントして trace を残す (scripts/sync/daily.ts が出す)。
 * 空母集団・件数不一致・マクロ失敗は従来どおり失敗。
 */
export function isDailySyncIncomplete(
  result: Pick<
    DailySyncResult,
    "totalStocks" | "successStocks" | "failedStocks" | "marketContextOk"
  >
): boolean {
  if (
    result.totalStocks === 0 ||
    result.successStocks + result.failedStocks !== result.totalStocks ||
    result.marketContextOk === false
  ) {
    return true;
  }
  return result.failedStocks / result.totalStocks > TOLERATED_FAILURE_RATE;
}

export interface DailyRecoveryFailure<T> {
  target: T;
  error: string;
}

export interface DailyRecoveryResult<T> {
  attempted: number;
  recovered: number;
  skippedDueToLimit: number;
  failures: DailyRecoveryFailure<T>[];
}

export type PrioritizedDailyRecoveryTarget<MacroTarget, StockTarget> =
  | { kind: "macro"; target: MacroTarget }
  | { kind: "stock"; target: StockTarget };

/**
 * 銘柄開始を平準化し、観測した429/503の Retry-After 中は未実行銘柄を止める。
 * run 内の数値だけを共有し、外部callやretryは増やさない。source期限を短縮しない。
 */
export function createDailyStockStartGate(startIntervalMs: number, deadlineMs?: number) {
  let nextStartAt = 0;
  let backoffUntil = 0;

  return {
    async wait(waitDeadlineMs?: number): Promise<boolean> {
      while (true) {
        const now = Date.now();
        const startAt = Math.max(now, nextStartAt, backoffUntil);
        if ((deadlineMs !== undefined && startAt >= deadlineMs) ||
          (waitDeadlineMs !== undefined && startAt >= waitDeadlineMs)) return false;
        nextStartAt = startAt + startIntervalMs;
        if (startAt <= now) return true;
        await sleep(startAt - now);
        if ((deadlineMs !== undefined && Date.now() >= deadlineMs) ||
          (waitDeadlineMs !== undefined && Date.now() >= waitDeadlineMs)) return false;
        if (backoffUntil <= startAt) return true;
      }
    },
    observeFailure(message: string): void {
      if (
        !/^(?:Chart|QuoteSummary) API HTTP エラー \[[^\]]+\]: (?:429|503)\b/.test(
          message
        )
      ) {
        return;
      }
      const requested = Number(/\bretry-at-ms=(\d+)\b/.exec(message)?.[1]);
      if (!Number.isFinite(requested)) return;
      backoffUntil = Math.max(backoffUntil, requested);
    },
  };
}

/** macro を先頭にして、両系統を同じ時間予算へ流す。 */
export function prioritizeDailyRecoveryFailures<MacroTarget, StockTarget>(
  macroFailures: readonly DailyRecoveryFailure<MacroTarget>[],
  stockFailures: readonly DailyRecoveryFailure<StockTarget>[]
): DailyRecoveryFailure<
  PrioritizedDailyRecoveryTarget<MacroTarget, StockTarget>
>[] {
  return [
    ...macroFailures.map(({ target, error }) => ({
      target: { kind: "macro" as const, target },
      error,
    })),
    ...stockFailures.map(({ target, error }) => ({
      target: { kind: "stock" as const, target },
      error,
    })),
  ];
}

/** 取得元の429/5xx、D1の5xx、ネットワーク障害だけを回収対象にする。 */
export function isTransientDailySyncFailure(message: string): boolean {
  return (
    /^(?:(?:Chart|QuoteSummary) API HTTP エラー \[[^\]]+\]|Yahoo crumb HTTP エラー): (?:429|5\d{2})\b/.test(message) ||
    /^Nikkei smartchart HTTP エラー: (?:429|5\d{2})\b/.test(message) ||
    /^D1 HTTP 5\d{2}\b/.test(message) ||
    /D1 HTTP error:.*"message":"internal error; reference =/i.test(message) ||
    /\b(?:fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_SOCKET|socket hang up|other side closed|terminated)\b/i.test(
      message
    )
  );
}

/**
 * 初回バッチ完走後、一過性失敗だけを逐次 1 回再処理する。
 * 永続エラーは再試行せず、再処理にも失敗した対象は最新原因を返す。
 *
 * 回収量は件数ではなく時間予算 (`deadlineMs`) で区切る (L-57)。
 * 予算切れまたはretry:falseで手を付けなかった対象は `skippedDueToLimit` に数える。
 * 通常のstock/macro producerはretry:falseで失敗をそのまま残す。
 * 2パス目もsource期限を尊重する。30秒の待機予算外なら取得を省略し期限を短縮しない。
 * `deadlineMs` 未指定時もsource期限と30秒の待機予算は守る。
 */
export async function recoverTransientDailyFailures<T>(
  failures: readonly DailyRecoveryFailure<T>[],
  processTarget: (target: T) => Promise<void>,
  options: { deadlineMs?: number; beforeAttempt?: () => void; retry?: boolean } = {}
): Promise<DailyRecoveryResult<T>> {
  if (options.retry === false) return {
    attempted: 0, recovered: 0,
    skippedDueToLimit: failures.filter(({ error }) => isTransientDailySyncFailure(error)).length,
    failures: [...failures],
  };
  const unresolved: DailyRecoveryFailure<T>[] = [];
  let attempted = 0;
  let recovered = 0;
  let skippedDueToLimit = 0;
  let requestedRetryAt = Math.max(
    0,
    ...failures
      .filter(({ error }) => isTransientDailySyncFailure(error))
      .map(
        ({ error }) => Number(/\bretry-at-ms=(\d+)\b/.exec(error)?.[1]) || 0
      )
  );
  const cannotWait = () => requestedRetryAt > Date.now() + MAX_RECOVERY_BACKOFF_MS ||
    (options.deadlineMs !== undefined && Math.max(Date.now(), requestedRetryAt) >= options.deadlineMs);

  for (const failure of failures) {
    // 原本保管STOPなどrun全体の条件は対象単位のcatchへ丸めない。
    options.beforeAttempt?.();
    if (!isTransientDailySyncFailure(failure.error)) {
      unresolved.push(failure);
      continue;
    }
    if (cannotWait()) {
      unresolved.push(failure);
      skippedDueToLimit++;
      continue;
    }
    if (requestedRetryAt > Date.now()) await sleep(requestedRetryAt - Date.now());
    options.beforeAttempt?.();
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      unresolved.push(failure);
      skippedDueToLimit++;
      continue;
    }
    attempted++;
    try {
      await processTarget(failure.target);
      recovered++;
    } catch (error) {
      const message = rootCauseMessage(error);
      if (isTransientDailySyncFailure(message)) {
        requestedRetryAt = Math.max(requestedRetryAt,
          Number(/\bretry-at-ms=(\d+)\b/.exec(message)?.[1]) || 0);
      }
      unresolved.push({
        target: failure.target,
        error: message,
      });
    }
    if (!cannotWait()) await sleep(DELAY_MS);
  }

  return {
    attempted,
    recovered,
    skippedDueToLimit,
    failures: unresolved,
  };
}

/**
 * コードが要求する D1 スキーマを、数千銘柄の取得を始める前に検証する。
 *
 * 2026-06-29〜07-27 は `adj` 追加 migration が本番未適用のままコードだけ先行し、
 * 毎回ほぼ全銘柄が15分後に失敗した。存在列を SELECT することで同種の適用漏れを
 * 即時かつ具体的に検出する。
 *
 * ここで検証する価格/投影列は全て
 * `WriteStockSnapshotOptions` のフラグとは無関係に毎回書かれる。②断面
 * (`core_stock_financials`) を止めてもこの検証の前提は変わらない。逆に、
 * フラグで止まりうる列をここへ足すと「書かないのに検証だけ落ちる」になるので、
 * 足すときは無条件に書かれる列かを先に確かめること。
 */
export async function assertDailySchema(db: Db): Promise<void> {
  try {
    await db
      .select({ adj: swingSchema.dailyOhlcv.adj, latestAdjustedClose: swingSchema.stockIndicators.latestAdjustedClose })
      .from(swingSchema.dailyOhlcv)
      .leftJoin(swingSchema.stockIndicators, eq(swingSchema.stockIndicators.stockId, swingSchema.dailyOhlcv.stockId))
      .limit(1);
  } catch (error) {
    throw new Error(
      "D1 スキーマ不整合: swing_daily_ohlcv.adj または swing_stock_indicators.latest_adjclose を確認できません。" +
        " drizzle/d1/0008_young_ben_urich.sql と0031_stock_adjusted_point.sqlの本番適用状態を確認してください。",
      { cause: error }
    );
  }
  // percentile_sample_bars は全銘柄の rsi_percentile upsert が値を載せる列。
  // 0009 が未適用のままコードだけ先行すると、adj のとき (2026-06-29〜07-27) と
  // 同じ「3,700 銘柄を取得し終えた頃に全件が書込で落ちる」状態になるので、
  // 取得を始める前に 1 SELECT で確かめる。
  try {
    await db
      .select({ bars: rsiSchema.stockRsiPercentile.percentileSampleBars })
      .from(rsiSchema.stockRsiPercentile)
      .limit(1);
  } catch (error) {
    throw new Error(
      "D1 スキーマ不整合: rsi_percentile.percentile_sample_bars を確認できません。" +
        " drizzle/d1/0009_natural_loners.sql の本番適用状態を確認してください。",
      { cause: error }
    );
  }
  // p_momentum は Phase 6 が**無条件に**全銘柄ぶん書き直す投影表。
  // フラグで止まる経路には無いので、この検証の前提 (「書かないのに検証だけ落ちる」
  // にならない) を満たす。未適用のまま走ると 3,700 銘柄を取り終えた後の
  // Phase 6 で全件が書込で落ちる — adj (2026-06-29〜07-27) と同じ失敗の形になる。
  try {
    await db
      .select({ closes: projectionSchema.momentumProjection.closes })
      .from(projectionSchema.momentumProjection)
      .limit(1);
  } catch (error) {
    throw new Error(
      "D1 スキーマ不整合: p_momentum.closes を確認できません。" +
        " drizzle/d1/0011_clean_iron_fist.sql の本番適用状態を確認してください。",
      { cause: error }
    );
  }
}

/**
 * 日次取込の処理対象 = `core_stocks` の **active かつ equity (内国普通株)**。
 *
 * 2026-09-13 のユーザー決定で `is_active` 単独から絞った。移行 P4b が非普通株
 * (+725 行: ETF/ETN・PRO Market・REIT 等・外国株) を INSERT しても、日次の対象件数・
 * Actions の所要時間・D1 の書込が増えないようにするため。述語の定義とライセンス判断は
 * src/shared/db/active-equity.ts。業種集計 (Phase 5) と投影 (Phase 6) も同じ述語を使う。
 *
 * このコードは対象から外れた銘柄の派生行を消さない。更新が止まって凍結し、公開面の
 * 一覧は同じ述語で隠す。2026-09-13 に外れた非普通株 9 銘柄 (reit_fund 8 /
 * investment_certificate 1) は、同日のユーザー決定で core_stocks の行ごと元データから
 * 削除する (一度きりの手作業で、このコードの仕事ではない)。
 * 対象が 0 件なら run を失敗にする判定 (`isDailySyncIncomplete`) は従来どおり効く。
 */
export async function loadDailyTargets(db: Db) {
  return db
    .select({
      id: coreSchema.stocks.id,
      code: coreSchema.stocks.code,
      // この `sector` (JPX 33 業種) は `buildSnapshot` 経由で
      // `StockSnapshot.sector` に入るが、**どこにも保存されず公開面にも出ない**:
      // `writeStockSnapshot` はこのフィールドを参照しない (2026-09-13 に確認)。
      // 公開面に出る業種ランキングの集約キーは Phase 5 (`aggregateSectorDaily`)
      // が別のクエリで引いている。ここを `publicSectorColumn` に揃える案は
      // 採らなかった: 値がどこにも流れない以上、切り替えても挙動が変わらず、
      // 差分だけが増える。保存や表示に使い始めるときは公開面と同じ列へ移すこと。
      sector: coreSchema.stocks.sector,
      // 増分判定用。OHLCV の MAX(date) GROUP BY (336k 行走査) の代わりに
      // indicators の latest_date を LEFT JOIN で引く (L-47)。NULL の銘柄は
      // 初回 backfill (6mo 全 upsert)。latest_date は成功時に必ず書かれるので、
      // 古い値を見ても再 upsert になるだけで欠損にはならない (安全側に倒れる)。
      latestDate: swingSchema.stockIndicators.latestDate,
    })
    .from(coreSchema.stocks)
    .leftJoin(
      swingSchema.stockIndicators,
      eq(swingSchema.stockIndicators.stockId, coreSchema.stocks.id)
    )
    .where(activeEquityCondition());
}

/**
 * 優良株選定の入力にする正本の年次実績を一括で読む。
 *
 * `jss_financials` の本決算 × 公開可 (commercial-ok) だけを 1 文で引き、
 * 銘柄コードごとに束ねる (数百行。全銘柄 × 毎日の per-stock SELECT にしない)。
 * 系列への整形 (最新期の区分単一化・未来期の除外。短期決算の推測除外は
 * しない) は共有 gate (`pickAnnualSeries`) が銘柄ごとに行う。年次比較の
 * 可否は `evaluateBlueChip` が判定不能に倒す。TTM 営業利益率は Yahoo のまま
 * (単年 jss 値への置換は定義を変えるのでしない)。
 */
export async function loadJssAnnualMap(
  db: Db,
  codes?: readonly string[]
): Promise<Map<string, JssAnnualRow[]>> {
  if (codes !== undefined) {
    for (const code of codes) {
      if (parseStockCode(code) !== code) throw new Error("年次入力の銘柄コードscopeが正準形ではありません");
    }
    if (codes.length === 0) return new Map();
  }
  const rows = await db
    .select({
      code: jssFinancials.code,
      fiscalPeriodEnd: jssFinancials.fiscalPeriodEnd,
      consolidated: jssFinancials.consolidated,
      revenue: jssFinancials.netSales,
    })
    .from(jssFinancials)
    .where(
      and(
        eq(jssFinancials.disclosureType, "本決算"),
        eq(jssFinancials.licenseTag, PUBLISHABLE_LICENSE_TAG),
        codes === undefined ? undefined : inArray(jssFinancials.code,
          sql`(select value from json_each(${JSON.stringify([...new Set(codes)])}))`)
      )
    )
    .orderBy(asc(jssFinancials.code), asc(jssFinancials.fiscalPeriodEnd));
  const byCode = new Map<string, JssAnnualRow[]>();
  for (const r of rows) {
    const list = byCode.get(r.code);
    const row: JssAnnualRow = {
      fiscalPeriodEnd: r.fiscalPeriodEnd,
      consolidated: r.consolidated,
      revenue: r.revenue,
    };
    if (list === undefined) {
      byCode.set(r.code, [row]);
    } else {
      list.push(row);
    }
  }
  return byCode;
}

/**
 * `swing_daily_ohlcv` の close-NULL 日を銘柄ごとに集める (F-04 修復の対象抽出)。
 *
 * 増分フィルタ (`date > existingMaxDate`) は保存済み NULL 日を再送しないため、
 * 対象日をここで明示する。再送されるのは fresh スライス内に実終値がある日だけ
 * (`buildOhlcvRows`)。保存済みの有効値は遡及訂正でも自動では書き換えない。
 * 1 文で全件引く (rows_read は Paid の包含枠・超過課金の対象)。
 */
export async function loadNullCloseDates(
  db: Db
): Promise<Map<number, Set<string>>> {
  const rows = await db
    .select({
      stockId: swingSchema.dailyOhlcv.stockId,
      date: swingSchema.dailyOhlcv.date,
    })
    .from(swingSchema.dailyOhlcv)
    .where(isNull(swingSchema.dailyOhlcv.close));
  const byStock = new Map<number, Set<string>>();
  for (const r of rows) {
    const set = byStock.get(r.stockId);
    if (set === undefined) {
      byStock.set(r.stockId, new Set([r.date]));
    } else {
      set.add(r.date);
    }
  }
  return byStock;
}

/** 過去行不存在の存在確認プローブ (F-09 #163)。 */
export interface OhlcvGapProbe {
  stockId: number;
  date: string;
}

/**
 * fresh スライスから gap 候補日を抜く (純粋関数)。
 * 保持 90 本窓内の watermark 以前日で、新規 (a)・NULL 訂正 (b) のどちらにも
 * 該当しない日。呼び出し側が `loadSavedOhlcvDates` で存在確認し、
 * 未保存の日だけ規則 (c) で回収する。
 */
export function collectOhlcvGapCandidates(
  ohlcv6mo: readonly DailyOhlcv[],
  existingMaxDate: string | undefined,
  correctionDates: ReadonlySet<string> | undefined
): string[] {
  if (existingMaxDate === undefined) return [];
  const window = ohlcv6mo.slice(-OHLCV_RETENTION_DAYS);
  return window
    .map((r) => r.date)
    .filter(
      (d) =>
        d <= existingMaxDate &&
        !(correctionDates?.has(d) ?? false)
    );
}

/**
 * プローブ集合を D1 bind 100/文に収まる chunk へ分ける (純粋関数)。
 * 1 文の bind 数 = 銘柄数 + 日付和集合サイズ。1 銘柄ぶん (1 + 90 以下)
 * は必ず 1 文に収まる (collectOhlcvGapCandidates は窓 90 本以下)。
 */
export interface OhlcvGapChunk {
  stockIds: number[];
  dates: string[];
  wanted: ReadonlySet<string>;
}

export function packOhlcvGapChunks(probes: readonly OhlcvGapProbe[]): OhlcvGapChunk[] {
  const byStock = new Map<number, Set<string>>();
  for (const p of probes) {
    const set = byStock.get(p.stockId);
    if (set === undefined) {
      byStock.set(p.stockId, new Set([p.date]));
    } else {
      set.add(p.date);
    }
  }
  const unionSize = (stocks: ReadonlyMap<number, ReadonlySet<string>>): number => {
    const u = new Set<string>();
    for (const dates of stocks.values()) {
      for (const d of dates) u.add(d);
    }
    return u.size;
  };
  const freeze = (stocks: ReadonlyMap<number, ReadonlySet<string>>): OhlcvGapChunk => {
    const dates = [...new Set([...stocks.values()].flatMap((s) => [...s]))];
    const wanted = new Set<string>();
    for (const [stockId, ds] of stocks) {
      for (const d of ds) wanted.add(`${stockId}|${d}`);
    }
    return { stockIds: [...stocks.keys()], dates, wanted };
  };
  const chunks: OhlcvGapChunk[] = [];
  let cur = new Map<number, ReadonlySet<string>>();
  for (const [stockId, dates] of byStock) {
    const test = new Map(cur);
    test.set(stockId, dates);
    if (test.size + unionSize(test) > 100 && cur.size > 0) {
      chunks.push(freeze(cur));
      cur = new Map();
    }
    cur.set(stockId, dates);
  }
  if (cur.size > 0) chunks.push(freeze(cur));
  return chunks;
}

/**
 * プローブした (stockId, date) のうち保存済みの集合を返す。
 * 日付 IN × 銘柄 IN の直積で引き (100 bind/文の chunk 分割)、JS 側で
 * プローブ集合に絞る (複合 ON の JOIN を持ち込まない。空なら問合せなし)。
 * 既知 empty と未知を区別する: プローブ対象 stock は空 Set を先に作り、
 * 行 0 件でも entry を残す (規則 (c) が発火できる)。プローブなし stock は
 * entry を作らない (savedDates 未指定 = 未知のまま)。
 */
export async function loadSavedOhlcvDates(
  db: Db,
  probes: readonly OhlcvGapProbe[]
): Promise<Map<number, Set<string>>> {
  const out = new Map<number, Set<string>>();
  if (probes.length === 0) return out;
  for (const p of probes) {
    if (!out.has(p.stockId)) out.set(p.stockId, new Set());
  }
  for (const chunk of packOhlcvGapChunks(probes)) {
    const rows = await db
      .select({
        stockId: swingSchema.dailyOhlcv.stockId,
        date: swingSchema.dailyOhlcv.date,
      })
      .from(swingSchema.dailyOhlcv)
      .where(
        and(
          inArray(swingSchema.dailyOhlcv.date, chunk.dates),
          inArray(swingSchema.dailyOhlcv.stockId, chunk.stockIds)
        )
      );
    for (const r of rows) {
      if (!chunk.wanted.has(`${r.stockId}|${r.date}`)) continue;
      out.get(r.stockId)?.add(r.date);
    }
  }
  return out;
}

/**
 * 日次 sync が「株価の日次同期」記録 (Notion) に使う状態を決める (純粋関数)。
 * 取引日を導出できない = 実質全滅なので、失敗件数に関わらず必ず「失敗」にする
 * (取引日不明を「完了」「一部失敗」の顔で見せない — ルール2)。
 */
export function priceSyncStatusOf(args: {
  tradingDate: string | null;
  failedStocks: number;
}): PriceSyncStatus {
  if (args.tradingDate === null) return "失敗";
  return args.failedStocks > 0 ? "一部失敗" : "完了";
}

/**
 * 「株価の日次同期」DB へ今回の実行結果を記録する (docs/005-yuho-quant-business-tags-contract.md
 * 「株価の日次同期」節)。取引日で冪等 upsert。Notion 書込自体の失敗はここでは
 * 握りつぶさない (呼び出し側 = `runDailySync` が成功パス/失敗パスそれぞれで
 * ハンドリングする)。
 */
async function recordPriceSyncCompletion(args: {
  tradingDate: string | null;
  targetStocks: number | null;
  updatedStocks: number | null;
  failedStocks: number | null;
  reason: string | null;
}): Promise<void> {
  const status = priceSyncStatusOf({
    tradingDate: args.tradingDate,
    failedStocks: args.failedStocks ?? 0,
  });
  const { dbId } = await ensurePriceSyncDb();
  await recordPriceSyncLog(dbId, {
    tradingDate: args.tradingDate,
    status,
    completedAt: new Date().toISOString(),
    targetStocks: args.targetStocks,
    updatedStocks: args.updatedStocks,
    failedStocks: args.failedStocks,
    runUrl: sharedEnv.GITHUB_RUN_URL() ?? null,
    reason: args.reason,
  });
}

/**
 * run 全体が例外で落ちたときの失敗記録。件数 (対象/更新/失敗銘柄数) は
 * 例外がどの段階で起きたか次第で分からないため `null` (0 件だったと偽らない)。
 * 記録そのもの (Notion 書込) が失敗しても、元の例外を握りつぶさずログに残すだけに
 * とどめる (呼び出し側は必ず元の例外を rethrow する)。
 */
async function recordPriceSyncFailureSafely(
  cause: unknown,
  mode: PriceSyncBatchMode,
  startedAtMs: number,
  corporateDiagnostics: NonNullable<PriceSyncBatchInput["corporateDiagnostics"]>,
  officialRightsCustody: OfficialRightsCustody[],
): Promise<void> {
  try {
    await recordPriceSyncCompletion({
      tradingDate: null,
      targetStocks: null,
      updatedStocks: null,
      failedStocks: null,
      reason: `日次 sync が例外で中断しました: ${rootCauseMessage(cause)}`,
    });
  } catch (recordError) {
    console.error(
      "[sync-daily] 「株価の日次同期」への失敗記録 (Notion) 自体にも失敗しました:",
      recordError
    );
  }
  // 例外時も同一バッチ helper で有限保管する (件数/日付は unknown のまま
  // null。0 件だったと偽らない)。保管自体の失敗はログに残し、元の例外を
  // 握りつぶさない (呼び出し側が必ず元の例外を rethrow する)。
  try {
    const key = await archivePriceSyncBatch({
      mode,
      runId: priceSyncBatchRunId(startedAtMs),
      startedAt: new Date(startedAtMs).toISOString(),
      finishedAt: new Date().toISOString(),
      tradingDate: null,
      totalStocks: null,
      successStocks: null,
      failedStocks: null,
      failures: [],
      failureCollection: "aborted",
      originalError: rootCauseMessage(cause),
      corporateDiagnostics,
      ...(officialRightsCustody.length === 0 ? {} : { officialRightsCustody }),
    });
    console.info(`[sync-daily] 失敗バッチ保管 (例外時): ${key}`);
  } catch (archiveError) {
    console.error(
      "[sync-daily] 失敗バッチ保管 (例外時) 自体にも失敗しました:",
      archiveError
    );
  }
}

/**
 * 失敗バッチ保管の失敗分類。実 reason 文字列からのみ導出する
 * (原因不明を一律 genuine にしない — ルール2)。
 */
export type PriceSyncFailureCategory =
  | "history_hold"
  | "source_unavailable"
  | "priceguard"
  | "networkparse"
  | "savefailure"
  | "unknown";

export function categorizeSyncFailure(error: string): PriceSyncFailureCategory {
  if (error.startsWith("RSI 5y履歴HOLD:")) return "history_hold";
  if (error.includes("10倍超乖離")) return "priceguard";
  // Yahoo未提供だけでは無約定・配信欠測のどちらかを確定できない。
  if (error.includes("実日足が未取得")) return "source_unavailable";
  if (isTransientDailySyncFailure(error)) return "networkparse";
  if (
    /^D1 HTTP|D1 .*error|constraint|UNIQUE|SQLITE|database .*error/i.test(
      error
    )
  ) {
    return "savefailure";
  }
  return "unknown";
}

export type PriceSyncBatchMode = "stocks" | "daily";

export interface PriceSyncBatchInput {
  mode: PriceSyncBatchMode;
  runId: string;
  startedAt: string;
  finishedAt: string;
  tradingDate: string | null;
  totalStocks: number | null;
  successStocks: number | null;
  failedStocks: number | null;
  /** 全件・切詰なし。例外中断時は空 + `failureCollection: "aborted"`。 */
  failures: { code: string; error: string }[];
  failureCollection: "complete" | "aborted";
  originalError: string | null;
  currentUpdatedStocks?: number;
  rsiHistoryHolds?: ({ code: string } & RsiHistoryHold)[];
  /** 同一Chartの用途窓診断。fresh HOLDも含む取得成功attemptのみ。原イベント全文はraw保管を参照。 */
  corporateDiagnostics?: { code: string; attempt: number; expectedDate: string; diagnostic: StockCorporateDiagnostics }[];
  /** 公式資料の物理保持診断。イベント・係数・価格の資格とは別。 */
  officialRightsCustody?: OfficialRightsCustody[];
}

/** バッチ冪等キー。run 一意 (同一 invocation の success/failure 二重を防ぐ)。 */
export function priceSyncBatchKey(runId: string): string {
  return `price-sync-batch-${runId}`;
}

let cachedBatchRunId: string | null = null;
/**
 * 同一 invocation で安定した run 識別子 (バッチ冪等キーの核)。
 * Actions では runID(.attempt)、ローカルでは run 開始時刻。
 */
export function priceSyncBatchRunId(startedAtMs: number): string {
  if (cachedBatchRunId === null) {
    const id = sharedEnv.GITHUB_RUN_ID();
    if (id === undefined) {
      cachedBatchRunId = `local-${startedAtMs}`;
    } else {
      const attempt = sharedEnv.GITHUB_RUN_ATTEMPT();
      cachedBatchRunId =
        attempt === undefined ? id : `${id}.${attempt}`;
    }
  }
  return cachedBatchRunId;
}
/** テスト用 seam (同一プロセスのテスト間で分離)。 */
export function _resetBatchRunIdForTests(): void {
  cachedBatchRunId = null;
}

/** バッチ JSON の純 builder (切詰なし)。 */
export function buildPriceSyncBatch(input: PriceSyncBatchInput): {
  key: string;
  source: string;
  fetchedAt: string;
  metadata: Record<string, unknown>;
  file: { filename: string; bytes: Uint8Array; contentType: string };
} {
  const categories: Record<PriceSyncFailureCategory, number> = {
    history_hold: 0,
    source_unavailable: 0,
    priceguard: 0,
    networkparse: 0,
    savefailure: 0,
    unknown: 0,
  };
  for (const f of input.failures) {
    categories[categorizeSyncFailure(f.error)]++;
  }
  const key = priceSyncBatchKey(input.runId);
  const body = {
    service: "stock-sync",
    kind: "price-sync-batch",
    key,
    runId: input.runId,
    mode: input.mode,
    tradingDate: input.tradingDate,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    stats: {
      totalStocks: input.totalStocks,
      successStocks: input.successStocks,
      failedStocks: input.failedStocks,
    },
    failureCollection: input.failureCollection,
    categories,
    sourceUnavailableMeaning: "対象日の実価格は未提供。売買不成立か配信欠測かは未確定で、取得成功・出来高0には変換しない。",
    failures: input.failures,
    originalError: input.originalError,
    ...(input.corporateDiagnostics === undefined ? {} : { corporateDiagnostics: input.corporateDiagnostics }),
    ...(input.officialRightsCustody === undefined ? {} : { officialRightsCustody: input.officialRightsCustody }),
    ...(input.rsiHistoryHolds === undefined ? {} : {
      currentUpdatedStocks: input.currentUpdatedStocks, rsiHistoryHolds: input.rsiHistoryHolds,
    }),
    provenance: {
      producer: "runDailySync (Yahoo Chart/QuoteSummary→D1 REST)",
      universe: "core_stocks active+equity (loadDailyTargets)",
      note: "CLI の 20 グループ表示は人間可読の要約。この JSON が切詰なし正本。",
    },
  };
  return {
    key,
    source: "stock-sync runDailySync (Yahoo→D1)",
    fetchedAt: input.finishedAt,
    metadata: {
      mode: input.mode,
      runId: input.runId,
      tradingDate: input.tradingDate,
      totalStocks: input.totalStocks,
      successStocks: input.successStocks,
      failedStocks: input.failedStocks,
      failureCollection: input.failureCollection,
      categories,
    },
    file: {
      filename: `${key}.json`,
      bytes: new TextEncoder().encode(JSON.stringify(body)),
      contentType: "application/json",
    },
  };
}

/**
 * 失敗バッチ 1 件を一次保管する。`recorder` はテスト用 seam。
 *
 * - 成功は `recorded` + `fileTooLarge: false` のときだけ。
 *   `skipped_existing` は先行記録が metadata-only (fileTooLarge 頁) の
 *   可能性があり物理証拠にならないため受け入れず throw する
 *   (完了 fileTooLarge → 例外同キー skip を保管成功と偽らない)。
 *   キーは run 一意のまま (二重記録自体は `force: false` で防ぐ)。
 * - recorder の throw も握りつぶさず throw (fail-closed)。
 *   完了パスでは結果を返さず CLI が非0終了する。例外パスでは呼び出し側が
 *   元の例外を rethrow する (非0は維持・保管完了も主張しない)。
 */
export async function archivePriceSyncBatch(
  input: PriceSyncBatchInput,
  recorder: typeof recordPrimaryData = recordPrimaryData
): Promise<string> {
  const batch = buildPriceSyncBatch(input);
  const res = await recorder({
    service: "stock-sync",
    key: batch.key,
    source: batch.source,
    fetchedAt: batch.fetchedAt,
    metadata: batch.metadata,
    files: [batch.file],
    force: false,
  });
  if (res.fileTooLarge) {
    throw new Error(`失敗バッチ保管が不完全 (fileTooLarge): ${batch.key}`);
  }
  if (res.outcome !== "recorded") {
    throw new Error(
      `失敗バッチ保管が不完全 (outcome=${res.outcome}): ${batch.key}`
    );
  }
  return batch.key;
}

/**
 * 日次 sync 本体
 *
 * @param db createDailyDb() の戻り (Node→D1 HTTP)
 */
export async function runDailySync(
  db: Db,
  options: {
    stocksOnly?: boolean;
    collectOverlay?: OverlayCollectFn;
    sendOverlayBatch?: OverlayBatchSender;
    jpLegStore?: MacroJpLegStore;
    yahooTransport?: YahooTransport;
  } = {},
): Promise<DailySyncResult> {
  const startedAtMs = Date.now();
  const mode: PriceSyncBatchMode = options.stocksOnly === true ? "stocks" : "daily";
  const corporateDiagnostics: NonNullable<PriceSyncBatchInput["corporateDiagnostics"]> = [];
  const officialRightsCustody: OfficialRightsCustody[] = [];
  startNullBarsRun();
  try {
    return await runDailySyncAndRecord(
      db,
      options.stocksOnly === true,
      corporateDiagnostics,
      officialRightsCustody,
      options.collectOverlay,
      options.sendOverlayBatch,
      options.jpLegStore,
      options.yahooTransport,
    );
  } catch (e) {
    await recordPriceSyncFailureSafely(e, mode, startedAtMs, corporateDiagnostics, officialRightsCustody);
    throw e;
  } finally {
    try {
      console.info(finishNullBarsSummaryLine());
    } catch {
      // 集計ログの失敗で同期の戻り値・例外を置き換えない
    }
  }
}

async function runDailySyncAndRecord(
  db: Db,
  stocksOnly: boolean,
  corporateDiagnostics: NonNullable<PriceSyncBatchInput["corporateDiagnostics"]>,
  officialRightsCustody: OfficialRightsCustody[],
  collectOverlay?: OverlayCollectFn,
  sendOverlayBatch?: OverlayBatchSender,
  jpLegStore?: MacroJpLegStore,
  yahooTransport?: YahooTransport,
): Promise<DailySyncResult> {
  const startedAt = Date.now();
  // 日付キーと週1ゲートは run 開始時刻に固定する (F-05。Phase 実行時刻で
  // 評価し直すと日跨ぎで prune/年次が飢餓し、表の日付がずれる)。
  const { runDate: targetDate, runMonday } = runDateKeys(startedAt);
  // CF scheduler 経由の run は予定日と対象日の一致を fetch 前に検証する。
  assertScheduledDate(targetDate);
  const scheduledStocks = sharedEnv.STOCK_SYNC_TARGET() === "scheduled-stocks";
  if (sharedEnv.STOCK_SYNC_TARGET() === "scheduled-stocks" && jpLegStore === undefined) {
    throw new Error("定時株式同期にはJP leg保存接続が必須です");
  }
  const rawRunId = priceSyncBatchRunId(startedAt);
  const stockWindow = stockSyncExecutionWindow(targetDate, scheduledStocks, startedAt, sharedEnv.BATCH_JOB_STARTED_AT());
  const assertStockDeadline = () => {
    assertStockSyncDeadline(targetDate, Date.now(), scheduledStocks);
    if (Date.now() >= stockWindow.deadline) throw new Error("株式jobの原本閉鎖期限です（未完・再送なし）");
  };
  const assertStockSource = () => {
    if (Date.now() >= stockWindow.sourceDeadline) {
      throw new ScheduledSourceDeadlineError("株式の新規取得期限です。取得済み原本の閉鎖を優先し未取得は未完にします");
    }
  };
  // 定時の開始窓はscheduled_at。23:30の新規IOは実時計。
  if (scheduledStocks) {
    assertStockSyncStart(scheduledAtForDate(sharedEnv.SCHEDULED_AT(), targetDate, startedAt), targetDate);
  } else {
    assertStockSyncStart(startedAt);
  }
  assertStockDeadline();
  assertStockSource();
  // 母集団は価格取得とは独立して更新する。N225 の欠測で上場廃止の適用を止めない。
  // HOLD 残があれば不完全失敗を throw し、株価 fetch へ進まない。
  const overlay = await ensureUniverseOverlay(db, {
    eligibilityAsOf: targetDate,
    beforeSourceRequest: assertStockSource,
    collect:
      collectOverlay ??
      withBasicEvidence((input) => collectUniverseOfficialEvents(input)),
    sendBatch: (statements) => {
      assertStockDeadline();
      return (sendOverlayBatch ?? createD1HttpBatchSender())(statements);
    },
  });
  if (overlay.applied) {
    console.info(
      `[sync-daily]   overlay 適用: delist=${overlay.result?.deactivated} ` +
        `transfer=${overlay.result?.marketUpdated} held=${overlay.result?.heldListingCodes.length}`
    );
  }
  // N225 guard は株式価格の書込みにだけ適用する (stocks/default 共通)。
  {
    // 日本祝日カレンダーを推測しない。対象日の実日足 (日付 + 実終値) が
    // なければ全書込を止める。日付だけの gate では対象日の fresh null bar が
    // 通過し、古い終値で計算した指標を対象日付で保存してしまう (F-01)。
    const captures: YahooRawAttempt[] = [];
    const missing: YahooRawMissing[] = [];
    let session;
    let sessionArchivePages: string[];
    try {
      session = await fetchChart("^N225", "1mo", { beforeRequest: assertStockSource, transport: yahooTransport,
        onRaw: (capture) => { captures.push({ api: "chart", attempt: 0, capture }); } });
      if (captures.length !== 1 || captures[0]?.capture.symbol !== "^N225") {
        throw new Error("日経225の応答原本captureが一致しないためSTOP");
      }
      assertStockDeadline();
    } catch (error) {
      if (captures.length === 0) missing.push({ api: "chart", symbol: "^N225", attempt: 0,
        error: rootCauseMessage(error), failedAt: new Date(Date.now()).toISOString() });
      throw error;
    } finally {
      const archived = await archiveYahooRawBatch({ service: "stock-sync", runId: rawRunId, stage: "stocks-session",
        expectedDate: targetDate, captures, missing });
      sessionArchivePages = archived.pages;
    }
    assertStockDeadline();
    const sessionLatest = session.ohlcv.at(-1);
    try {
      // 計測のみ (INC-20261008-kabulab_tool_cloudflare-financials-stale)。判定には使わない。
      console.info(formatStockSessionDiag(session.ohlcv, captures[0]?.capture.receivedAt, targetDate));
    } catch {
      // 計測ログの失敗は無視する (挙動不変)
    }
    const sessionFresh = checkFreshClose(sessionLatest, targetDate);
    if (!sessionFresh.ok) {
      try {
        // 理由の切り分けだけ (INC-20261008)。判定・例外文は変えない。
        console.warn(formatNullBandHoldLog({
          stage: "stocks-session",
          symbol: "^N225",
          receivedAt: captures[0]?.capture.receivedAt,
          raw: captures[0]?.capture.bytes,
          bars: session.ohlcv,
          targetDate,
        }));
      } catch {
        // 理由ログの失敗は無視する (挙動不変)
      }
      const sessionUsedClose = sessionLatest?.adj ?? sessionLatest?.close ?? null;
      throw new Error(
        `株式同期の対象 ${targetDate} の日足を確認できません ` +
        `(日経225実日足=${sessionLatest?.date ?? "未取得"}・実終値=${sessionUsedClose ?? "未取得"})。休場または取得遅延のため書込みを止めます。`
      );
    }
    if (jpLegStore !== undefined) {
      const capture = captures[0]?.capture;
      if (capture === undefined) throw new Error("JP legのN225同一原本がありません");
      assertStockSource();
      const jp = await captureMacroJpLeg({ date: targetDate, runId: rawRunId, n225: capture,
        n225ArchivePages: sessionArchivePages, store: jpLegStore, beforeSourceRequest: assertStockSource });
      console.info(`[sync-daily] JP leg ${jp.ok ? "保存照合済み" : "HOLD"}: ${jp.reason}`);
      assertStockDeadline();
    }
  }

  // -----------------------------------------------------------------
  // Phase 1: スキーマ検証 + 処理対象 (active かつ equity) の取得 + 既存 OHLCV の MAX(date)
  // -----------------------------------------------------------------
  console.info("[sync-daily] Phase 1: ブートストラップ");
  await assertDailySchema(db);
  const targets = await loadDailyTargets(db);
  console.info(`[sync-daily]   対象: ${targets.length} 銘柄 (active かつ equity)`);
  // 優良株選定の入力にする正本の年次実績を 1 文で先読みする。
  // jss_financials が無い DB ではここで落ちる (無いまま走ると全銘柄の
  // is_blue_chip が偽で上書きされるので、黙って空扱いにしない)。
  const jssAnnualByCode = await loadJssAnnualMap(db);
  console.info(`[sync-daily]   正本年次: ${jssAnnualByCode.size} 銘柄ぶんを読込`);

  // 増分判定の既存日付は Phase 1 の targets に載っている (latest_date JOIN)。
  // NULL/未登録は初回 backfill (6mo 全 upsert)。
  const latestDateByStock = new Map<number, string>(
    targets.flatMap((t) =>
      t.latestDate === null ? [] : [[t.id, t.latestDate] as const]
    )
  );
  // 保存済み close-NULL 日の訂正再送対象 (F-04)。増分フィルタは保存済み
  // NULL 日を再送しないので明示する。fresh に実終値がある日だけ再送され、
  // 保存済みの有効値は書き換えない。件数は修復が進むほど減る。
  const nullCloseDatesByStock = await loadNullCloseDates(db);
  console.info(
    `[sync-daily]   NULL 訂正対象: ${nullCloseDatesByStock.size} 銘柄`
  );

  // -----------------------------------------------------------------
  // Phase 2: マクロコンテキスト
  // -----------------------------------------------------------------
  console.info(`[sync-daily] Phase 2: マクロコンテキスト${stocksOnly ? "対象外" : "取得"}`);
  const marketContext = stocksOnly ? null : await fetchMarketContextDraft();
  if (marketContext?.sourceStop) {
    await archiveAndPersistMarketContext(db, startedAt, marketContext.draft, marketContext.collector,
      undefined, () => { throw marketContext.sourceStop; });
    throw marketContext.sourceStop;
  }
  let marketContextOk: boolean | null | undefined = stocksOnly ? null : undefined;
  // Phase 2 では persist しない。取得済draftを下流で1回だけ保管+保存する。

  // -----------------------------------------------------------------
  // Phase 3: 銘柄ごとのフェッチ + 計算 + DB 書き込み (worker pool)
  // -----------------------------------------------------------------
  console.info("[sync-daily] Phase 3: 銘柄フェッチ + 計算 + 書き込み");
  const queue = [...targets];
  const firstPassFailures: DailyRecoveryFailure<(typeof targets)[number]>[] =
    [];
  const stockStartGate = createDailyStockStartGate(STOCK_START_INTERVAL_MS, stockWindow.sourceDeadline);
  let succeeded = 0; // 当日金融・短期指標の更新数。全機能成功数は履歴HOLDを後で差し引く。

  // 年次は月曜 UTC の run でのみ書く (L-49)。年 1 回変わるものに毎日
  // 15,900 行 upsert していた。曜日の判定は run 開始時刻に固定した
  // runMonday を使う (Phase 実行時刻だと日跨ぎで外れる。F-05)。
  const writeAnnual = runMonday;
  // run 開始秒で固定。entry_signals の INSERT 刻みと Phase 3.5 の sweep 境界
  // (L-52)、および Phase 6 の投影掃除の境界に使う。Phase 3 の upsert より
  // 前の時刻でないと、掃除が今回の行まで消す。
  const runStartedSec = Math.floor(startedAt / 1000);

  // Phase 3a: 取込プール。fetch だけ集め、書込は 3b で表ごとに畳む (L-56)。
  // 取れた snapshot を全部メモリに置く (~3,755 件で数十 MB。runner には十分)。
  const pending: FlushItem<(typeof targets)[number]>[] = [];
  const firstCaptures: YahooRawAttempt[] = [];
  const firstMissing: YahooRawMissing[] = [];
  let custodyStop: Error | null = null;
  let sourceStop: Error | null = null;
  async function capturedSnapshot(target: (typeof targets)[number], attempt: number,
    captures: YahooRawAttempt[], missing: YahooRawMissing[]): Promise<StockSnapshot> {
    const symbol = target.code;
    const add = (api: string) => (capture: YahooRawCapture) => { captures.push({ api, attempt, capture }); };
    const assertCaptured = () => {
      if (!["chart", "quote-summary"].every((api) =>
        captures.filter((c) => c.api === api && c.capture.symbol === symbol && c.attempt === attempt).length === 1)) {
        custodyStop = new Error(`${target.code}: Chart/QuoteSummary応答原本captureが一致しないためSTOP`);
        throw custodyStop;
      }
    };
    try {
      return await buildSnapshot(target.id, target.code, target.sector, targetDate,
        jssAnnualByCode.get(target.code) ?? [], { onChartRaw: add("chart"), onSummaryRaw: add("quote-summary"), assertCaptured,
          beforeRequest: assertStockSource, transport: yahooTransport,
          onCorporateDiagnostics: diagnostic => { corporateDiagnostics.push({ code: symbol, attempt, expectedDate: targetDate, diagnostic }); } });
    } catch (error) {
      if (error instanceof YahooRawTooLargeError) custodyStop = error;
      for (const api of ["chart", "quote-summary"]) {
        if (!captures.some((c) => c.api === api && c.capture.symbol === symbol && c.attempt === attempt)) {
          missing.push({ api, symbol, attempt, error: `${api}の原本captureなし。stock取得/計算エラー=${rootCauseMessage(error)}`,
            failedAt: new Date(Date.now()).toISOString() });
        }
      }
      throw error;
    }
  }
  async function worker(): Promise<void> {
    while (queue.length > 0 && custodyStop === null && sourceStop === null) {
      const target = queue.shift();
      if (!target) break;
      try {
        if (!await stockStartGate.wait()) {
          sourceStop = new Error("Yahooの新規取得期限です。保管済み正常分を閉鎖して未完にします");
          break;
        }
        if (custodyStop !== null || sourceStop !== null) break;
        assertStockDeadline();
        assertStockSource();
        const snap = await capturedSnapshot(target, 0, firstCaptures, firstMissing);
        assertStockDeadline();
        pending.push({
          target,
          snap,
          existingMaxDate: latestDateByStock.get(target.id),
          correctionDates: nullCloseDatesByStock.get(target.id),
        });
      } catch (e) {
        if (isYahooSourceStop(e)) sourceStop = e instanceof Error ? e : new Error(String(e));
        if (Date.now() >= stockWindow.sourceDeadline) sourceStop = e instanceof Error ? e : new Error(String(e));
        if (Date.now() >= stockWindow.deadline) custodyStop = e instanceof Error ? e : new Error(String(e));
        const msg = rootCauseMessage(e);
        stockStartGate.observeFailure(msg);
        firstPassFailures.push({ target, error: msg });
      }
      await sleep(DELAY_MS);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  // 相方APIと全inflight workerのcaptureを待ち、HTTP/parse失敗の原文も保管する。
  // 保管・物理readbackが一つでも失敗したら初回D1 flushへ進まない。
  if (firstCaptures.length > 0 || firstMissing.length > 0) {
    await archiveYahooRawBatch({ service: "stock-sync", runId: rawRunId, stage: "stocks-first",
      expectedDate: targetDate, captures: firstCaptures, missing: firstMissing });
  }
  if (custodyStop !== null) throw custodyStop;
  assertStockDeadline();

  // Phase 3a.5: 過去行不存在の存在確認 (F-09 #163)。各 snap の保持 90 本窓内
  // の watermark 以前日を 1 文で問い合わせ、FlushItem へ載せる。
  // 通常日も保持 90 本内の既存確認対象を問い合わせる。空時だけ問い合わせ 0、100 bind チャンク。
  {
    const probes: OhlcvGapProbe[] = pending.flatMap((p) =>
      collectOhlcvGapCandidates(p.snap.ohlcv6mo, p.existingMaxDate, p.correctionDates).map(
        (date) => ({ stockId: p.snap.stockId, date })
      )
    );
    const saved = await loadSavedOhlcvDates(db, probes);
    for (const p of pending) {
      const set = saved.get(p.snap.stockId);
      if (set !== undefined) p.savedDates = set;
    }
    if (probes.length > 0) {
      console.info(`[sync-daily]   過去行の存在確認: 候補 ${probes.length} (stock,日)`);
    }
  }

  // Phase 3b: 表ごとの multi-row flush。失敗は初回失敗として残し、同run再取得しない。
  assertStockDeadline();
  const flushFailures = await flushSnapshots(db, pending, {
    writeAnnual,
    runStartedSec,
    beforeWrite: assertStockDeadline,
  });
  for (const f of flushFailures) {
    if (f.target !== undefined) {
      stockStartGate.observeFailure(f.error);
      firstPassFailures.push({ target: f.target, error: f.error });
    }
  }
  succeeded += pending.length - flushFailures.length;
  const historyHolds = pending.filter((item) => item.snap.rsiHistoryHold !== undefined)
    .map((item) => ({ code: item.snap.code, ...item.snap.rsiHistoryHold! }));
  const currentHistoryHolds = new Set(historyHolds.filter((hold) =>
    !flushFailures.some((failure) => failure.target?.code === hold.code)).map((hold) => hold.code));
  console.info(
    `[sync-daily]   初回当日更新: ${succeeded} / 初回失敗: ${firstPassFailures.length} / RSI履歴HOLD: ${historyHolds.length}`
  );
  // 429/503は新GETを止める。保管・物理照合済みの正常原本は既存flushで保存し、
  // 元の取得停止を再throwする。全量完了の集計・掃除・後続jobへは進まない。
  // 唯一の例外は当日90%以上更新済みの場合のセクター集計だけ (guard内蔵)。
  if (sourceStop !== null) {
    console.info(`[sync-daily] 取得停止前の保管済み当日更新: ${succeeded} / 未着手: ${queue.length}`);
    try {
      await runPhase5SectorAggregate(db, assertStockDeadline, targetDate);
    } catch (sectorError) {
      console.warn(`[sync-daily] source停止時のセクター集計に失敗: ${String(sectorError)}`);
    }
    throw sourceStop;
  }

  const recoveryTargets = prioritizeDailyRecoveryFailures(
    marketContext === null ? [] : marketContext.failures,
    firstPassFailures
  );
  let recoveredStocks = 0;
  const recoveryAttempts = new Map<string, number>();
  const recoveryDeadlineMs = Math.min(startedAt + RECOVERY_TIME_BUDGET_MS,
    stockWindow.sourceDeadline);
  const recovery = await recoverTransientDailyFailures(
    recoveryTargets,
    async (recoveryTarget) => {
      try {
        if (custodyStop !== null) throw custodyStop;
        assertStockDeadline();
        if (recoveryTarget.kind === "macro") {
          if (marketContext === null) throw new Error("株式専用同期でマクロ回収を要求しました");
          await fetchMarketContextTarget(
            marketContext.draft,
            recoveryTarget.target,
            marketContext.collector
          );
          return;
        }
        // 回収は件数が少ないので 1 行 flush のまま (初回パスと行 builder は共有)。
        const target = recoveryTarget.target;
        if (!await stockStartGate.wait(Math.min(recoveryDeadlineMs, Date.now() + MAX_RECOVERY_BACKOFF_MS))) {
          custodyStop = new Error("Yahooの取得開始期限が株式回収の待機予算またはrun期限以後のためSTOPします");
          throw custodyStop;
        }
        assertStockDeadline();
        const attempt = (recoveryAttempts.get(target.code) ?? 0) + 1;
        recoveryAttempts.set(target.code, attempt);
        const captures: YahooRawAttempt[] = [];
        const missing: YahooRawMissing[] = [];
        let source: { ok: true; snap: StockSnapshot } | { ok: false; error: unknown };
        try {
          const snap = await capturedSnapshot(target, attempt, captures, missing);
          assertStockDeadline();
          source = { ok: true, snap };
        } catch (error) {
          source = { ok: false, error };
        }
        try {
          await archiveYahooRawBatch({ service: "stock-sync", runId: rawRunId,
            stage: `stocks-recovery-${target.code}-${attempt}`, expectedDate: targetDate, captures, missing });
        } catch (error) {
          custodyStop = error instanceof Error ? error : new Error(String(error));
          throw custodyStop;
        }
        if (!source.ok) throw source.error;
        const { snap } = source;
        assertStockDeadline();
        const gapDates = collectOhlcvGapCandidates(
          snap.ohlcv6mo,
          latestDateByStock.get(target.id),
          nullCloseDatesByStock.get(target.id)
        );
        const gapSaved = await loadSavedOhlcvDates(
          db,
          gapDates.map((date) => ({ stockId: target.id, date }))
        );
        assertStockDeadline();
        await writeStockSnapshot(db, snap, latestDateByStock.get(target.id), {
          writeAnnual,
          runStartedSec,
          beforeWrite: assertStockDeadline,
          correctionDates: nullCloseDatesByStock.get(target.id),
          savedDates: gapSaved.get(target.id),
        });
        if (snap.rsiHistoryHold !== undefined) {
          historyHolds.push({ code: snap.code, ...snap.rsiHistoryHold });
          currentHistoryHolds.add(snap.code);
        }
        recoveredStocks++;
      } catch (error) {
        if (Date.now() >= stockWindow.deadline) custodyStop = error instanceof Error ? error : new Error(String(error));
        // 2 パス目も 429 を尊重する (L-57)。初回と同じゲートへ観測を流す。
        stockStartGate.observeFailure(rootCauseMessage(error));
        throw error;
      }
    },
    { retry: false, deadlineMs: recoveryDeadlineMs, beforeAttempt: () => {
      if (custodyStop !== null) throw custodyStop;
      assertStockDeadline();
    } }
  );
  if (custodyStop !== null) throw custodyStop;
  assertStockDeadline();
  succeeded += recoveredStocks;
  const recoveredMacros = recovery.recovered - recoveredStocks;
  if (recovery.attempted > 0 || recovery.skippedDueToLimit > 0) {
    console.info(
      `[sync-daily]   一過性失敗の回収: 実行=${recovery.attempted} ` +
        `回復=${recovery.recovered} (macro=${recoveredMacros}, stock=${recoveredStocks}) ` +
        `未回復=${recovery.attempted - recovery.recovered + recovery.skippedDueToLimit} ` +
        `同一run再取得停止=${recovery.skippedDueToLimit}`
    );
  }
  const failures: DailySyncResult["failures"] = [];
  for (const failure of recovery.failures) {
    if (failure.target.kind === "macro") {
      console.warn(
        `[sync-daily]   マクロ未回復 ${failure.target.target}:`,
        failure.error
      );
    } else {
      failures.push({
        code: failure.target.target.code,
        error: failure.error,
      });
    }
  }
  // 当日更新を長期RSIの成功と混同しない。同じ原本は再取得しない。
  for (const hold of historyHolds) {
    const error = `RSI 5y履歴HOLD: ${hold.reasonCode}; invalidBars=${hold.invalidBars}; ` +
      `dates=${hold.firstDate}..${hold.lastDate}; sourceSha256=${hold.sourceSha256}; ` +
      `${currentHistoryHolds.has(hold.code) ? "当日データのみ更新" : "当日書込未完"}・旧RSI保持`;
    const failed = failures.find((failure) => failure.code === hold.code);
    if (failed === undefined) failures.push({ code: hold.code, error });
    else failed.error += `; ${error}`;
    console.warn(`[sync-daily] ${hold.code}: ${error}`);
  }
  const fullySucceeded = succeeded - currentHistoryHolds.size;

  // 最終 draft の保管+保存はここで 1 回だけ (daily/context-only 共通)。
  // HOLD でも実取得の原本は保管する。保管失敗は throw (丸めない)。
  if (marketContext !== null) {
    marketContextOk = await archiveAndPersistMarketContext(
      db,
      startedAt,
      marketContext.draft,
      marketContext.collector,
      undefined,
      assertStockDeadline
    );
  }

  // -----------------------------------------------------------------
  // Phase 3.5: 前 run 以前の entry_signals を 1 文で掃除 (L-52)。
  // 回収 (recovery) の後。銘柄ごとの DELETE 3,755 文の代替。
  // -----------------------------------------------------------------
  const sweptSignals = await sweepStaleEntrySignals(db, runStartedSec, assertStockDeadline);
  console.info(
    `[sync-daily] Phase 3.5: entry_signals sweep: ${sweptSignals} 行を削除`
  );

  // -----------------------------------------------------------------
  // Phase 4: OHLCV 保持期間の一括 prune (同期が止まった銘柄も対象)。
  // 月曜 UTC の run のみ (L-47)。1 日で増えるのは 1 本/銘柄なので週1で足りる。
  // -----------------------------------------------------------------
  console.info("[sync-daily] Phase 4: OHLCV 保持期間の prune");
  // run 開始時刻の曜日で判定する (Phase 実行時刻だと日跨ぎで skip され飢餓する。F-05)。
  if (runMonday) {
    const pruned = await pruneOhlcvRetention(db, OHLCV_RETENTION_DAYS, assertStockDeadline);
    if (pruned.prunedStocks > 0) {
      console.info(
        `[sync-daily]   保持本数超過: ${pruned.prunedStocks} 銘柄 / ` +
          `削除 ${pruned.deletedRows} 行 (保持 ${OHLCV_RETENTION_DAYS} 本)`
      );
    } else {
      console.info(
        `[sync-daily]   保持本数超過なし (保持 ${OHLCV_RETENTION_DAYS} 本)`
      );
    }
  } else {
    console.info("[sync-daily]   月曜のみ (今日はスキップ)");
  }

  // -----------------------------------------------------------------
  // Phase 5: セクター集計 (当日更新済 indicators から・90% カバレッジ guard)
  // -----------------------------------------------------------------
  await runPhase5SectorAggregate(db, assertStockDeadline);

  // -----------------------------------------------------------------
  // Phase 6: L2 投影 (p_momentum) の仕上げ
  //
  // 投影行自体は Phase 3 で銘柄ごとに upsert 済み (L-47)。ここでは
  // source_max_date の backfill と掃除 DELETE だけを行う。
  // ここで失敗したら run 全体を失敗にする。掃除が走っていないまま緑にすると、
  // /emh は前日の as_of を表示し続けるのに監視上は成功に見える。
  // -----------------------------------------------------------------
  console.info("[sync-daily] Phase 6: モメンタム投影の仕上げ");
  const projected = await rebuildMomentumProjection(db, runStartedSec, assertStockDeadline);
  console.info(
    `[sync-daily]   投影 ${projected.projectedStocks} 行 (` +
      `as_of 上限 ${projected.sourceMaxDate ?? "—"} / 掃除 ${projected.removedStocks} 行)`
  );

  const elapsedSec = (Date.now() - startedAt) / 1000;
  if (marketContextOk === undefined) throw new Error("マクロ同期結果を確認できません");
  assertStockDeadline();
  console.info(
    `[sync-daily] 完了: 成功=${fullySucceeded} 失敗=${failures.length} 当日更新=${succeeded} RSI履歴HOLD=${historyHolds.length} 所要=${elapsedSec.toFixed(1)}s`
  );
  console.info(`[sync-daily] 報告権利診断: ${corporateDiagnostics.length}取得attempt・ATR窓内split報告=` +
    `${corporateDiagnostics.filter(v => v.diagnostic.windows.atr130.reportedEventReferences.some(r => r.includes(".splits."))).length}` +
    "。OHLC/volume基準=unknown、増資等を含む全権利の網羅性は未確認。");

  const tradingDate = projected.sourceMaxDate;
  await recordPriceSyncCompletion({
    tradingDate,
    targetStocks: targets.length,
    updatedStocks: fullySucceeded,
    failedStocks: failures.length,
    reason:
      tradingDate === null
        ? `取引日 (swing_daily_ohlcv の MAX(date)) を導出できませんでした ` +
          `(対象 ${targets.length} 銘柄中 成功 ${succeeded} 件・投影仕上げが 0 行でした)`
        : null,
  });

  // 失敗分類の台帳は運用メタデータ。正本は後段のバッチ JSON で、記録失敗で
  // 同期結果は変えずログに残す (翌 run の再試行で再び観測される)。
  // custody 待機の後に D1 write を増やさないため、完了記録の直後に書く。
  try {
    const recordedFailures = await recordStockSyncFailures(db, {
      tradingDate,
      runId: priceSyncBatchRunId(startedAt),
      failures: failures.map((f) => ({
        code: f.code,
        category: categorizeSyncFailure(f.error),
        error: f.error,
      })),
      nowIso: new Date().toISOString(),
    });
    if (recordedFailures > 0) {
      console.info(JSON.stringify({ stockSyncFailures: recordedFailures }));
    }
  } catch (ledgerError) {
    console.error("[sync-daily] 失敗分類台帳の記録に失敗しました:", ledgerError);
  }

  // 主要金融write・Phase6・期限確認・完了記録の後。custody待機でquote書込窓を消費しない。
  if (sharedEnv.STOCK_SYNC_TARGET() === "scheduled-stocks") {
    const custody = await collectOfficialRightsCustody(new Date(startedAt + 9 * 3600_000).toISOString().slice(0, 10), assertStockSource);
    officialRightsCustody.push(custody);
    console.info(`[sync-daily] 公式権利原本: ${JSON.stringify(custody)}`);
    if (custody.status === "incomplete") console.warn("[sync-daily] JPX source incomplete。権利資格は未確認のまま、既存株価の資格・値は変更しません。");
  }

  // 失敗バッチの物理保管。結果 return の前 = CLI の 1% throw の前に完了させる。
  // 保管失敗は結果を返さず throw (例外パスへ。非0・fallback なし)。
  const batchKey = await archivePriceSyncBatch({
    mode: stocksOnly ? "stocks" : "daily",
    runId: priceSyncBatchRunId(startedAt),
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    tradingDate,
    totalStocks: targets.length,
    successStocks: fullySucceeded,
    failedStocks: failures.length,
    failures,
    failureCollection: "complete",
    originalError: null,
    currentUpdatedStocks: succeeded,
    rsiHistoryHolds: historyHolds,
    corporateDiagnostics,
    ...(officialRightsCustody.length === 0 ? {} : { officialRightsCustody }),
  });
  console.info(
    `[sync-daily] 失敗バッチ保管: ${batchKey} (全${failures.length}件・切詰なし)`
  );

  return {
    totalStocks: targets.length,
    successStocks: fullySucceeded,
    failedStocks: failures.length,
    currentUpdatedStocks: succeeded,
    historyHeldStocks: historyHolds.length,
    marketContextOk,
    elapsedSec,
    failures,
    tradingDate,
    batchKey,
  };
}

/**
 * 定時マクロが欠け日を探す暦日数（終端日を含む）。
 *
 * chart range は 1mo のまま。欠けた日 d の bar は、その取得済み応答に
 * 日付 d が残っているときだけ証明できる。30 暦日はその応答に収まる範囲で、
 * 2026-11-02 の定時から 2026-10-30 をまだ窓に含む。これより長い窓は、
 * 1mo から落ちた日を別取得や別日の値で埋めることになる。
 * ops_check の MACRO_CONTEXT_GAP_LOOKBACK_DAYS と同じ値。
 */
export const MACRO_CONTEXT_GAP_LOOKBACK_DAYS = 30;

/** 終端日を含む直近 N 暦日のうち、JPX と NYSE が両方開いている日。昇順。 */
export function macroContextGapDates(
  endDate: string,
  lookbackDays = MACRO_CONTEXT_GAP_LOOKBACK_DAYS
): string[] {
  if (!Number.isInteger(lookbackDays) || lookbackDays < 1) {
    throw new Error(`マクロ欠け日の窓が不正です: ${lookbackDays}`);
  }
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate) || !Number.isFinite(endMs) ||
      new Date(endMs).toISOString().slice(0, 10) !== endDate) {
    throw new Error(`マクロ欠け日の終端日が不正です: ${endDate}`);
  }
  const dates: string[] = [];
  for (let i = lookbackDays - 1; i >= 0; i--) {
    const date = new Date(endMs - i * 86_400_000).toISOString().slice(0, 10);
    if (marketClosure("JPX", date) === null && marketClosure("NYSE", date) === null) {
      dates.push(date);
    }
  }
  return dates;
}

/** 米国市場の取引終了後にマクロだけ同期。銘柄全量・株価同期完了記録は触らない。 */
export async function runMarketContextSync(db: Db, jpLegStore?: MacroJpLegStore): Promise<boolean> {
  const startedAt = Date.now();
  const scheduled = sharedEnv.STOCK_SYNC_TARGET() === "scheduled-context";
  const targetDate = runDateKeys(startedAt).runDate;
  assertScheduledDate(targetDate);
  let deadline: number | undefined;
  let sourceDeadline: number | undefined;
  if (scheduled) {
    const scheduledMs = scheduledAtForDate(sharedEnv.SCHEDULED_AT(), targetDate, startedAt);
    const window = scheduledMacroWindow(targetDate);
    if (scheduledMs < window.start || scheduledMs > window.latestStart) {
      throw new Error(`定時マクロの開始は予定日 ${new Date(window.start).toISOString()}〜${new Date(window.latestStart).toISOString()} に限定します`);
    }
    if (Date.now() > window.deadline) {
      throw new Error(`定時マクロの保存期限 ${new Date(window.deadline).toISOString()} を超過しました`);
    }
    // 不正なフラグは Yahoo を叩く前に止める。未設定は検出のみで、ここでは throw しない。
    sharedEnv.MACRO_CONTEXT_GAP_FILL();
    deadline = window.deadline;
    sourceDeadline = window.sourceDeadline;
  }
  const nativeWindow = nativeJobExecutionWindow(startedAt, sharedEnv.BATCH_JOB_STARTED_AT(), 360, 10);
  if (nativeWindow !== undefined) {
    deadline = deadline === undefined ? nativeWindow.deadline : Math.min(deadline, nativeWindow.deadline);
    sourceDeadline = sourceDeadline === undefined ? nativeWindow.sourceDeadline : Math.min(sourceDeadline, nativeWindow.sourceDeadline);
  }
  const assertSource = () => {
    if (sourceDeadline !== undefined && Date.now() >= sourceDeadline) {
      throw new ScheduledSourceDeadlineError("マクロの新規取得期限です（未完）");
    }
  };
  const assertActive = () => {
    if (deadline !== undefined && Date.now() >= deadline) throw new Error("マクロの原本閉鎖期限です（未完）");
  };
  assertSource();
  const restore = deadline === undefined ? undefined : installScheduledDeadline(deadline);
  try {
  const ny = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", weekday: "short", hour: "numeric", minute: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(startedAt)).map((part) => [part.type, part.value]));
  const nyMinutes = Number(ny.hour) * 60 + Number(ny.minute);
  if (["Mon", "Tue", "Wed", "Thu", "Fri"].includes(ny.weekday) &&
      nyMinutes >= 570 && nyMinutes < 960) {
    throw new Error("米国市場の取引中です。マクロ専用同期は通常市場終了後に実行してください");
  }
  if (scheduled && jpLegStore === undefined) throw new Error("定時マクロにはJP leg読取接続が必須です");
  const jpLeg = jpLegStore === undefined ? undefined : await loadMacroJpLeg(jpLegStore, targetDate);
  if (jpLeg === null) {
    console.warn(`[sync-context] JP leg HOLD: 予定日 ${targetDate} の保存済み日本市場原本がありません。上流取得を開始しません。`);
    console.warn(formatMissingJpLegHoldLine(targetDate));
    await archiveMacroSourceBatch({ startedAt, draft: createMarketContextDraft(), attempts: [], expectedDate: targetDate,
      jpLeg: { kind: "missing-jp-leg", expectedDate: targetDate, cacheKey: macroJpCacheKey(targetDate) } });
    return false;
  }
  const context = await fetchMarketContextDraft(jpLeg, assertSource);
  const recovery = await recoverTransientDailyFailures(
    context.failures,
    (target) => fetchMarketContextTarget(context.draft, target, context.collector, assertSource, context.captured),
    { retry: false, deadlineMs: startedAt + RECOVERY_TIME_BUDGET_MS },
  );
  for (const failure of recovery.failures) {
    console.warn(`[sync-context] マクロ未回復 ${failure.target}:`, failure.error);
  }
  const saved = await archiveAndPersistMarketContext(db, startedAt, context.draft, context.collector,
    scheduled ? targetDate : undefined,
    () => { if (nativeWindow !== undefined) assertActive(); if (context.sourceStop) throw context.sourceStop; }, jpLeg?.reference);
  if (context.sourceStop) throw context.sourceStop;
  if (scheduled && saved && jpLegStore !== undefined) {
    await reconcileMissingMarketContext(db, jpLegStore, targetDate, context.captured);
  }
  return saved;
  } finally { restore?.(); }
}

/**
 * indicators の MAX(latest_date) を 1 文で引く (Phase 5 の行キー用)。
 *
 * 集計対象の実データ日付そのもの。休場日・再実行でも実データの取引日に
 * 揃うため、実行日キーで起きる重複 snapshot (F-06) にならない。
 * Phase 3 が全滅なら前回値の日付が返り、カバレッジ guard が skip する。
 * indicators が空なら null (呼び出し側が skip する)。
 */
export async function loadIndicatorsMaxLatestDate(db: Db): Promise<string | null> {
  const rows = await db
    .select({ maxDate: sql<string | null>`MAX(${swingSchema.stockIndicators.latestDate})` })
    .from(swingSchema.stockIndicators);
  return rows[0]?.maxDate ?? null;
}

/**
 * Phase 5 の入口。通常完了時と source 停止時の両方から使う。
 * `requiredTradingDate` がある場合は、その取引日に一致したときだけ書く
 * (当日更新ゼロで MAX が前営業日を指すときに前回 snapshot を書き直さない)。
 */
async function runPhase5SectorAggregate(
  db: Db,
  assertStockDeadline: () => void,
  requiredTradingDate?: string
): Promise<void> {
  console.info("[sync-daily] Phase 5: セクター集計");
  const sectorTradingDate = await loadIndicatorsMaxLatestDate(db);
  if (sectorTradingDate === null) {
    console.warn(
      "[sync-daily]   セクター集計スキップ: indicators が空です。" +
        "sector_daily は前回値を保持します。"
    );
    return;
  }
  if (requiredTradingDate !== undefined && sectorTradingDate !== requiredTradingDate) {
    console.warn(
      `[sync-daily]   セクター集計スキップ: 実データ最新日 ${sectorTradingDate} が対象日 ${requiredTradingDate} と一致しません。`
    );
    return;
  }
  await aggregateSectorDaily(db, sectorTradingDate, createD1HttpBatchSender(), assertStockDeadline);
}

/**
 * Phase 5: 業種騰落ランキング (`swing_sector_daily`) を `today` の日付で書き直す。
 *
 * `today` には実データの取引日 (MAX(latest_date)) を渡す。実行日を渡すと
 * 再実行・休場日に重複 snapshot が増える (F-06)。
 * 当日更新済みの indicators だけを集計し、カバレッジが 90% 未満なら書かない
 * (大量失敗の日に一部銘柄だけの平均で前日分を上書きしないため)。
 *
 * ### 集約キーは `publicSectorColumn` (2026-09-13 に `core_stocks.sector` から移した)
 *
 * この表は公開面 `GET /swing-trading/` がそのまま業種名として表示する
 * **保存済みの派生コピー**で、core_stocks を読み直さないため
 * src/shared/db/public-columns.ts のフラグが読み側では届かない。
 * 旧コードは JPX の 33 業種 (`core_stocks.sector`, personal-only) をキーに
 * していたので、公開面ではフラグで表示ごと閉じていた (PR #24)。
 * 書く側で公開面と同じ列を選べば、保存される値の出所がフラグと一致する。
 *
 * - フラグ (`PUBLISH_JPX_DERIVED_COLUMNS`) が false → `core_stocks.sector33`
 *   (EDINET 提出者業種 / commercial-ok)。戻すときもフラグ 1 箇所。
 * - `sector33` が NULL の銘柄は `aggregateSectors` が `未分類` にまとめる。
 *   EDINET の提出者業種を持たない REIT・インフラファンド等は、下の母集団の述語で
 *   先に外れる (本番 2026-09-24: active かつ equity で `sector33` が NULL は 0 銘柄)。
 *   **JPX の `sector` へフォールバックしない** —— フォールバックすると
 *   `sector33` に値が無い銘柄の分だけ JPX の業種名が表に保存され、公開面に出る。
 *
 * rows_read は変わらない: 同じ join で select する列が 1 本入れ替わるだけ
 * (本番の実測で `sector` / `sector33` どちらも 7,430 rows_read、同じ実行計画)。
 *
 * 切り替え前の JPX キー行は P5 で DELETE 済み (L-64)。
 *
 * **分母と分子は同じ述語を使う** (`activeEquityCondition` = active かつ equity。
 * 日次の処理対象 `loadDailyTargets` と同じ集合)。分母は「当日更新されるはずの
 * 銘柄数」なので、日次が更新しない銘柄を数えるとカバレッジが構造的に下がる。
 * P4b (+725 行) の後に分母を is_active のままにすると、3,700/4,434=83.4% で
 * 毎日スキップされる。分子も同じ述語にしておかないと、分母に居ない銘柄を分子が
 * 数えうる (カバレッジが 100% を超える / 業種や `未分類` に非普通株が混ざる)。
 *
 * @returns 書いた業種数。カバレッジ不足でスキップしたら `null`。
 */
export async function aggregateSectorDaily(
  db: Db,
  today: string,
  sendBatch: ReturnType<typeof createD1HttpBatchSender>,
  beforeWrite?: () => void
): Promise<number | null> {
  const jpxClosure = marketClosure("JPX", today);
  if (jpxClosure !== null) {
    console.warn(
      `[sync-daily]   セクター集計スキップ: ${today} は JPX 休場日 (${jpxClosure.reason})。` +
        `sector_daily は前回値を保持します。`
    );
    return null;
  }

  const [{ activeCount }] = await db
    .select({ activeCount: sql<number>`count(*)` })
    .from(coreSchema.stocks)
    .where(activeEquityCondition());

  const indicatorRows = await db
    .select({
      sector: publicSectorColumn,
      pct1d: swingSchema.stockIndicators.pctChange1d,
    })
    .from(coreSchema.stocks)
    .innerJoin(
      swingSchema.stockIndicators,
      eq(swingSchema.stockIndicators.stockId, coreSchema.stocks.id)
    )
    .where(
      and(
        activeEquityCondition(),
        // latest_date がある行は実取引日 today と厳密一致。UTC 日跨ぎや回収後でも
        // 当該取引日の指標だけを集計し、前日以前の残存行を混ぜない。
        // latest_date が NULL の旧テスト fixture は当日(UTC)0 時以降の computed_at で判定。
        or(
          eq(swingSchema.stockIndicators.latestDate, today),
          and(
            isNull(swingSchema.stockIndicators.latestDate),
            gte(
              swingSchema.stockIndicators.computedAt,
              sql`unixepoch('now','start of day')`
            )
          )
        )
      )
    );

  const coverage = activeCount > 0 ? indicatorRows.length / activeCount : 0;
  if (coverage < 0.9) {
    console.warn(
      `[sync-daily]   セクター集計スキップ: 本日更新 ${indicatorRows.length}/${activeCount} ` +
        `(${(coverage * 100).toFixed(1)}%) が閾値 90% 未満 (大量失敗の可能性)。` +
        `sector_daily は前回値を保持します。`
    );
    return null;
  }

  const sectorAggs = aggregateSectors(
    indicatorRows.map(
      (r): StockChangeInput => ({
        sector: r.sector,
        pct1d: r.pct1d,
      })
    )
  );
  // 当日分の書き直し + 30 日より古い行の破棄 (L-53。公開 reader は macro.date を読む)。
  // 基準は引数の today (Date.now ではない。テストで固定できる)。
  const retentionCutoff = new Date(
    new Date(`${today}T00:00:00Z`).getTime() - 30 * 24 * 60 * 60 * 1000
  )
    .toISOString()
    .split("T")[0];
  const builders: Parameters<typeof toD1BatchStatements>[0] = [db.delete(swingSchema.sectorDaily).where(
    or(
      eq(swingSchema.sectorDaily.date, today),
      lt(swingSchema.sectorDaily.date, retentionCutoff)
    )
  )];
  for (let i = 0; i < sectorAggs.length; i += SECTOR_CHUNK) {
    builders.push(db.insert(swingSchema.sectorDaily).values(
      sectorAggs.slice(i, i + SECTOR_CHUNK).map((a) => ({
        date: today,
        sector: a.sector,
        pct1d: a.pct1d,
        stockCount: a.stockCount,
        rank1d: a.rank1d,
      }))
    ));
  }
  // 全文を先に資格化して単一 batch。削除 ACK 後の期限/INSERT 失敗で部分公開しない。
  // unknown は sender が throw し、個別文へのフォールバックや再送は行わない。
  const statements = toD1BatchStatements(builders);
  if (statements.length > 1000 || statements.some((statement) => statement.params.length > 100)) {
    throw new Error("セクター集計 batch が D1 の文数/束縛値上限を超えています。書込みは行いません。");
  }
  beforeWrite?.();
  await sendBatch(statements);
  return sectorAggs.length;
}

// -----------------------------------------------------------------------------
// 銘柄ごとの snapshot 構築 (純計算)
// -----------------------------------------------------------------------------

async function buildSnapshot(
  stockId: number,
  code: string,
  sector: string | null,
  expectedDate: string,
  jssAnnualRows: JssAnnualRow[] = [],
  rawOptions?: NonNullable<Parameters<typeof fetchStockRawData>[2]> & {
    assertCaptured: () => void; onCorporateDiagnostics?: (diagnostic: StockCorporateDiagnostics) => void;
  },
): Promise<StockSnapshot> {
  // 1 回の Chart(5y) + QuoteSummary で全指標を賄う
  let chartRaw: YahooRawCapture | undefined;
  const raw = await fetchStockRawData(code, "5y", rawOptions === undefined ? undefined : {
    stockDailyScopes: true,
    onChartRaw: (capture) => {
      chartRaw = capture;
      return rawOptions.onChartRaw?.(capture);
    },
    onSummaryRaw: rawOptions.onSummaryRaw,
    beforeRequest: rawOptions.beforeRequest,
    transport: rawOptions.transport,
  });
  rawOptions?.assertCaptured();
  if (raw.corporateDiagnostics !== undefined) rawOptions?.onCorporateDiagnostics?.(raw.corporateDiagnostics);
  return buildStockSnapshot(stockId, code, sector, expectedDate, raw, jssAnnualRows, chartRaw);
}

/** 通常日次・保存原本補完が共有する純計算。取得・書込・clock生成は含まない。 */
export function buildStockSnapshot(
  stockId: number,
  code: string,
  sector: string | null,
  expectedDate: string,
  raw: Awaited<ReturnType<typeof fetchStockRawData>>,
  jssAnnualRows: JssAnnualRow[] = [],
  chartRaw?: YahooRawCapture,
): StockSnapshot {
  // -- 6mo スライス (swing 用指標の入力。fresh gate の対象もここ) --
  const ohlcv6mo = raw.ohlcv.slice(-130);
  // 日付一致だけでなく対象日の実終値 (adj ?? close) も要求する。
  // 対象日の fresh null bar を日付だけで合格にすると、古い終値で計算した
  // 指標を対象日付で保存してしまう (F-01)。正当な欠損は未取得扱いにし、
  // 値の補完はしない (ルール2)。RSI を含む全 technical 計算の前に落とす。
  // expectedDate は必須 (全 stock パス共通)。dataDate への黙殺代替なし。
  const fresh = checkFreshClose(ohlcv6mo.at(-1), expectedDate);
  if (!fresh.ok) {
    try {
      // 理由の切り分けだけ (INC-20261008)。判定・例外文は変えない。追加取得はしない。
      console.warn(formatNullBandHoldLog({
        stage: "stocks-snapshot",
        symbol: code,
        receivedAt: chartRaw?.receivedAt,
        raw: chartRaw?.bytes,
        bars: ohlcv6mo,
        targetDate: expectedDate,
      }));
    } catch {
      // 理由ログの失敗は無視する (挙動不変)
    }
    try {
      // 取得済み原文の欠測内訳 (INC-20261014)。判定・例外文は変えない。追加取得はしない。
      logFreshCloseNullBars({
        code,
        expectedDate,
        bytes: chartRaw?.bytes,
        headers: chartRaw?.headers,
        bars: raw.ohlcv,
      });
    } catch {
      // 診断ログの失敗は無視する (挙動不変)。実日足未取得の例外は変えない。
    }
    throw new Error(`${code}: 対象 ${expectedDate} の実日足が未取得です。古い日の指標を書き直しません。`);
  }

  // -- RSI 時系列 (5y 全量) → percentile —— adjclose ベースで分割歪みを除去 --
  //
  // ここで null を落とすのは、RSI が「欠損なしの終値列」を要求するため
  // (calculateRsiSeries の前提)。ただし落とした分は日付の穴として残らず
  // **欠損日を無言で詰めて母集団を縮める**ので、何本で算出したのかを
  // rsiPercentile.sampleBars として持ち UI (母数 N) まで運ぶ。
  // 「5 年」は名前であって保証ではない: 実測で最短 461 本 (≒1.9 年) の銘柄がある。
  const rsiPercentile = raw.rsiHistoryHold === undefined
    ? computeRsiPercentileSnapshot(calculateAllRsiSeries(raw.ohlcv
      .map(requiredAdjustedClose).filter((c): c is number => c !== null)))
    : null;
  // 優良株選定の年度売上は正本の年次系列 (001 銘柄詳細と共用の gate で整形)。
  // Yahoo 年次 (raw.annualFinancials) は旧表の writer にだけ残す。
  // TTM 営業利益率は Yahoo のまま (単年 jss 値に置き換えると定義が変わる)。
  const annualSeries = pickAnnualSeries(jssAnnualRows, expectedDate);
  const blueChip = evaluateBlueChip(annualSeries, raw.operatingMarginTtm);

  // -- 6mo スライス → swing 用指標 —— adjclose ベースで分割歪みを除去 --
  // (ohlcv6mo と fresh gate は fetch 直後へ移動済み。全 technical 計算の前)
  const closes6mo = ohlcv6mo.map(requiredAdjustedClose);

  const sma5Val = sma(closes6mo, 5);
  const sma20Val = sma(closes6mo, 20);
  const sma25Val = sma(closes6mo, 25);
  const sma60Val = sma(closes6mo, 60);
  const sma75Val = sma(closes6mo, 75);
  // 同じ原本の実使用窓を報告splitが跨ぐ場合だけ保留。原OHLCV/adjや係数は変更しない。
  const basisHolds = new Set(raw.corporateDiagnostics?.unknownReasons);
  const atr = basisHolds.has(STOCK_SPLIT_WINDOW_HOLD.atr130) ? null : atr14(ohlcv6mo);
  const latestRow = ohlcv6mo[ohlcv6mo.length - 1];
  const latestClose = latestRow?.close ?? null;
  // SMAと同じ受領adjclose系列で比較する。約定用のlatestCloseは変更しない。
  const latestAdjustedClose = closes6mo.at(-1);
  const atrPctRatio =
    atr !== null && latestClose !== null && latestClose > 0
      ? atr / latestClose
      : null;
  const atrPct = atrPctRatio !== null ? atrPctRatio * 100 : null;
  const rsiVal = rsi14(closes6mo);
  const macdResult = calcMacd(closes6mo);
  const range = basisHolds.has(STOCK_SPLIT_WINDOW_HOLD.range20)
    ? { high: null, low: null, width: null, fib382: null, fib500: null, fib618: null }
    : rangeAndFib(ohlcv6mo, 20);
  const turnover = basisHolds.has(STOCK_SPLIT_WINDOW_HOLD.turnover20) ? null : avgTurnover(ohlcv6mo, 20);
  const vol20 = basisHolds.has(STOCK_SPLIT_WINDOW_HOLD.volume20) ? null : avgVolume(ohlcv6mo, 20);
  const volRatio = basisHolds.has(STOCK_SPLIT_WINDOW_HOLD.volume21) ? null : volumeRatio(ohlcv6mo, 20);
  const pct1d = basisHolds.has(STOCK_SPLIT_WINDOW_HOLD.close2) ? null : pctChange1d(ohlcv6mo);

  const trendLong =
    sma5Val !== null &&
    sma20Val !== null &&
    latestAdjustedClose !== undefined && latestAdjustedClose !== null &&
    sma5Val > sma20Val &&
    latestAdjustedClose > sma5Val;
  const trendShort =
    sma5Val !== null &&
    sma20Val !== null &&
    latestAdjustedClose !== undefined && latestAdjustedClose !== null &&
    sma5Val < sma20Val &&
    latestAdjustedClose < sma5Val;
  const perfectOrderLong =
    sma5Val !== null &&
    sma20Val !== null &&
    sma60Val !== null &&
    sma5Val > sma20Val &&
    sma20Val > sma60Val;
  const perfectOrderShort =
    sma5Val !== null &&
    sma20Val !== null &&
    sma60Val !== null &&
    sma5Val < sma20Val &&
    sma20Val < sma60Val;

  return {
    ...(raw.corporateDiagnostics === undefined ? {} : { corporateDiagnostics: raw.corporateDiagnostics }),
    ...(raw.rsiHistoryHold === undefined ? {} : { rsiHistoryHold: raw.rsiHistoryHold }),
    stockId,
    code,
    sector,
    latestClose,
    latestOpen: latestRow?.open ?? null,
    latestHigh: latestRow?.high ?? null,
    latestLow: latestRow?.low ?? null,
    latestVolume: latestRow?.volume ?? null,
    // fresh gate が latest 行・日付 = expectedDate を証明済み。
    // dataDate への代替は置かない (dataDate は quote metadata として別保持)。
    latestDate: expectedDate,
    previousClose:
      ohlcv6mo.length >= 2
        ? (ohlcv6mo[ohlcv6mo.length - 2].close ?? null)
        : null,
    price: raw.price,
    per: raw.per,
    pbr: raw.pbr,
    dividendYield: raw.dividendYield,
    eps: raw.eps,
    bps: raw.bps,
    roe: raw.roe,
    roa: raw.roa,
    marketCap: raw.marketCap,
    operatingMarginTtm: raw.operatingMarginTtm,
    dataDate: raw.dataDate,
    // 旧表 (core_stock_annual_financials) の writer 用に Yahoo 年次を残す。
    // 優良株選定は上の annualSeries (正本) を使う。旧表は外部 consumer
    // (YouTube/新高値検証) が残るので書き続け、DROP は宣言しない。
    annualFinancials: raw.annualFinancials,
    rsiPercentile,
    blueChip,
    sma5: sma5Val,
    sma20: sma20Val,
    sma25: sma25Val,
    sma60: sma60Val,
    sma75: sma75Val,
    atr14: atr,
    atrPct,
    rsi14: rsiVal,
    macd: macdResult.macd,
    macdSignal: macdResult.signal,
    macdHist: macdResult.hist,
    range20dHigh: range.high,
    range20dLow: range.low,
    rangeWidth: range.width,
    fib382: range.fib382,
    fib500: range.fib500,
    fib618: range.fib618,
    avgTurnover20d: turnover,
    volume20d: vol20,
    volumeRatio: volRatio,
    pctChange1d: pct1d,
    trendLong,
    trendShort,
    perfectOrderLong,
    perfectOrderShort,
    ohlcv6mo,
  };
}

// -----------------------------------------------------------------------------
// 銘柄ごとの DB 書き込み (Node→D1 HTTP・逐次・増分 OHLCV)
//
// createD1HttpDb (sqlite-proxy) は db.batch/トランザクション非対応のため逐次 await。
// 各 upsert は冪等なので途中失敗しても次回実行が回収する。
// -----------------------------------------------------------------------------

/**
 * `writeStockSnapshot` の書き込み範囲スイッチ。将来 ②断面の writer が移る場合に
 * 呼び出し側で止められる形 (両者が同じ 1 行を upsert すると実行順で値が決まる)。
 */
export interface WriteStockSnapshotOptions {
  /** 日次producerの実期限。各D1文の開始前に検査し、失敗はrunへthrowする。 */
  beforeWrite?: () => void;
  /**
   * ②断面 (`core_stock_financials`) を書くか。既定 true。
   * 年次は対象外 (別出所のため一緒に止めると売上推移が止まる)。
   */
  writeCoreFinancials?: boolean;
  /**
   * 年次 (`core_stock_annual_financials`) を書くか。既定 true。
   *
   * 年 1 回変わるものに毎日 15,900 行 upsert していたので、月曜 UTC の run
   * でのみ真にする (L-49)。呼び出し側 (Phase 3) が曜日で決める。
   */
  writeAnnual?: boolean;
  /**
   * run 開始時刻 (unix 秒)。`swing_entry_signals` の INSERT に刻む。
   *
   * 銘柄ごとの無条件 DELETE (3,755 文/日) の代わりに、Phase 3 末尾で
   * `computed_at < runStartedSec` を 1 文で掃除する (L-52)。既定は呼び出し
   * 時の現在秒 (テスト用。本番は Phase 3 が run 開始秒を渡す)。
   */
  runStartedSec?: number;
  /**
   * 保存済み close-NULL 日の訂正再送対象 (F-04)。1 行 flush (回収パス) 用。
   * 複数行 flush は `FlushItem.correctionDates` を使う。省略時は新規日のみ。
   */
  correctionDates?: ReadonlySet<string>;
  /**
   * 存在確認済みの保存済み日付 (F-09 #163)。1 行 flush (回収パス) 用。
   * 複数行 flush は `FlushItem.savedDates` を使う。省略時は規則 (c)
   * (過去行不存在の回収) を発火させない (旧動作)。
   */
  savedDates?: ReadonlySet<string>;
}

// -----------------------------------------------------------------------------
// 表ごとの multi-row upsert (L-56)。
//
// 銘柄ごと 7〜8 文 (27.9k 往復/日) を、表ごとに VALUES 複数行へ畳む (~3.7k 往復)。
// 行 builder は writeStockSnapshot と flushSnapshots の共有 (1 行 flush が
// 旧 writeStockSnapshot と同じ文になるので、既存テストがそのまま通る)。
// -----------------------------------------------------------------------------

export interface FlushItem<T = unknown> {
  /** 失敗の帰属先 (回収がこの単位でリトライする)。1 行 flush では省略。 */
  target?: T;
  snap: StockSnapshot;
  existingMaxDate: string | undefined;
  /**
   * 保存済み close-NULL 日の訂正再送対象 (F-04。`loadNullCloseDates`)。
   * fresh スライス内に実終値がある日だけ再送する。省略時は新規日のみ。
   */
  correctionDates?: ReadonlySet<string>;
  /**
   * 存在確認済みの保存済み日付 (F-09 #163。`loadSavedOhlcvDates`)。
   * watermark 以前の穴のうち保持 90 本窓内かつ未保存の日を回収する。
   * 省略時は回収しない (旧動作。未知を未保存とみなさない)。
   */
  savedDates?: ReadonlySet<string>;
}

export interface FlushFailure<T = unknown> {
  target: T | undefined;
  error: string;
}

type BuiltRow<R> = { item: FlushItem<never>; row: R };

function buildAnnualRows(
  item: FlushItem<never>,
  writeAnnual: boolean
): BuiltRow<{ stockId: number; fiscalYear: number; revenue: number | null }>[] {
  if (!writeAnnual || item.snap.annualFinancials.length === 0) return [];
  return item.snap.annualFinancials.map((f) => ({
    item,
    row: { stockId: item.snap.stockId, fiscalYear: f.fiscalYear, revenue: f.revenue },
  }));
}

function buildFinancialsRows(
  item: FlushItem<never>,
  writeCoreFinancials: boolean
): BuiltRow<Record<string, unknown>>[] {
  if (!writeCoreFinancials) return [];
  const snap = item.snap;
  return [
    {
      item,
      row: {
        stockId: snap.stockId,
        price: snap.price,
        per: snap.per,
        pbr: snap.pbr,
        dividendYield: snap.dividendYield,
        eps: snap.eps,
        bps: snap.bps,
        roe: snap.roe,
        roa: snap.roa,
        marketCap: snap.marketCap,
        operatingMargin: snap.operatingMarginTtm,
        dataDate: snap.dataDate,
      },
    },
  ];
}

function buildRsiRows(item: FlushItem<never>): BuiltRow<Record<string, unknown>>[] {
  const snap = item.snap;
  if (snap.rsiPercentile === null) {
    if (snap.rsiHistoryHold === undefined) throw new Error(`${snap.code}: RSI欠測の資格理由がありません`);
    return [];
  }
  return [
    {
      item,
      row: {
        stockId: snap.stockId,
        rsi10: snap.rsiPercentile.rsi10,
        rsi10Percentile: snap.rsiPercentile.rsi10Percentile,
        rsi40: snap.rsiPercentile.rsi40,
        rsi40Percentile: snap.rsiPercentile.rsi40Percentile,
        rsi120: snap.rsiPercentile.rsi120,
        rsi120Percentile: snap.rsiPercentile.rsi120Percentile,
        rsiMinPercentile: snap.rsiPercentile.rsiMinPercentile,
        percentileSampleBars: snap.rsiPercentile.sampleBars,
        isBlueChip: snap.blueChip.isBlueChip,
        revenueTrend: snap.blueChip.revenueTrend,
      },
    },
  ];
}

function buildOhlcvRows(
  item: FlushItem<never>
): BuiltRow<Record<string, unknown>>[] {
  const { snap, existingMaxDate, correctionDates, savedDates } = item;
  // 保持 90 本窓の下端 (prune が残す範囲。窓外の不存在は復活させない)。
  const keepFrom =
    snap.ohlcv6mo.length > OHLCV_RETENTION_DAYS
      ? snap.ohlcv6mo[snap.ohlcv6mo.length - OHLCV_RETENTION_DAYS].date
      : null;
  const newOhlcv = existingMaxDate
    ? snap.ohlcv6mo.filter(
        (r) =>
          r.date > existingMaxDate ||
          // 保存済み NULL 日の訂正再送 (F-04)。fresh に実終値がある日だけ
          // (fresh も null の日は NULL のまま正直に残す)。保存済みの有効値は
          // 遡及訂正でも自動では書き換えない (別途 raw 証跡つき修復)。
          (r.close !== null && (correctionDates?.has(r.date) ?? false)) ||
          // 過去行不存在の回収 (F-09 #163)。watermark 以前の穴のうち、
          // 保持 90 本窓内かつ存在確認で未保存の日だけ送る (存在確認済みの
          // ため保存済み有効値の書換えは起きない)。savedDates 未指定 (未知)
          // は未保存とみなさず発火させない。窓外は prune 済みのため送らない。
          // 訂正対象日は除外する (F-04 の管轄。fresh null の日に規則 (c) が
          // 発火すると既存 NULL 行を fresh NULL で上書きしてしまう)。
          (r.date <= existingMaxDate &&
            (keepFrom === null || r.date >= keepFrom) &&
            !(correctionDates?.has(r.date) ?? false) &&
            savedDates !== undefined &&
            !savedDates.has(r.date))
      )
    : snap.ohlcv6mo;
  return newOhlcv.map((r) => ({
    item,
    row: {
      stockId: snap.stockId,
      date: r.date,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      adj: r.adj,
    },
  }));
}

function buildIndicatorRows(
  item: FlushItem<never>
): BuiltRow<Record<string, unknown>>[] {
  const snap = item.snap;
  const latestBar = snap.ohlcv6mo.at(-1);
  // screenStock() は indicators 6 値の純関数。旧 swing_stock_screening 表と
  // 同じ値を同じ run で書くので、表示される数値は変わらない。
  const screen = screenStock({
    avgTurnover20d: snap.avgTurnover20d,
    volumeRatio: snap.volumeRatio,
    atrPct: snap.atrPct,
    sma5: snap.sma5,
    sma20: snap.sma20,
    latestClose: latestBar === undefined ? null : requiredAdjustedClose(latestBar),
  });
  return [
    {
      item,
      row: {
        stockId: snap.stockId,
        avgTurnover20d: snap.avgTurnover20d,
        volume20d: snap.volume20d,
        volumeRatio: snap.volumeRatio,
        atr14: snap.atr14,
        atrPct: snap.atrPct,
        sma5: snap.sma5,
        sma20: snap.sma20,
        sma25: snap.sma25,
        sma60: snap.sma60,
        sma75: snap.sma75,
        trendLong: snap.trendLong,
        trendShort: snap.trendShort,
        perfectOrderLong: snap.perfectOrderLong,
        perfectOrderShort: snap.perfectOrderShort,
        rsi14: snap.rsi14,
        macd: snap.macd,
        macdSignal: snap.macdSignal,
        macdHist: snap.macdHist,
        range20dHigh: snap.range20dHigh,
        range20dLow: snap.range20dLow,
        rangeWidth: snap.rangeWidth,
        fibHigh: snap.range20dHigh,
        fibLow: snap.range20dLow,
        fib382: snap.fib382,
        fib500: snap.fib500,
        fib618: snap.fib618,
        latestClose: snap.latestClose,
        latestAdjustedClose: latestBar === undefined ? null : requiredAdjustedClose(latestBar),
        latestVolume: snap.latestVolume,
        latestDate: snap.latestDate,
        pctChange1d: snap.pctChange1d,
        liquidityOk: screen.liquidityOk,
        volatilityOk: screen.volatilityOk,
        trendOkLong: screen.trendOkLong,
        trendOkShort: screen.trendOkShort,
        allPassedLong: screen.allPassedLong,
        allPassedShort: screen.allPassedShort,
      },
    },
  ];
}

function buildSignalRows(
  item: FlushItem<never>,
  runStartedSec: number
): BuiltRow<Record<string, unknown>>[] {
  const snap = item.snap;
  if (snap.latestClose === null) return [];
  const prevOhlcv =
    snap.ohlcv6mo.length >= 2 ? snap.ohlcv6mo[snap.ohlcv6mo.length - 2] : null;
  const signalSnap: IndicatorSnapshot = {
    latestClose: snap.latestClose,
    prevClose: snap.previousClose,
    latestOpen: snap.latestOpen,
    latestHigh: snap.latestHigh,
    latestLow: snap.latestLow,
    atr14: snap.atr14,
    atrPct: snap.atrPct,
    sma5: snap.sma5,
    sma20: snap.sma20,
    sma60: snap.sma60,
    rsi14: snap.rsi14,
    macd: snap.macd,
    macdSignal: snap.macdSignal,
    range20dHigh: snap.range20dHigh,
    range20dLow: snap.range20dLow,
    rangeWidth: snap.rangeWidth,
    fib382: snap.fib382,
    fib618: snap.fib618,
    volumeRatio: snap.volumeRatio,
    avgTurnover20d: snap.avgTurnover20d,
    perfectOrderLong: snap.perfectOrderLong,
    perfectOrderShort: snap.perfectOrderShort,
    pctChange1d: snap.pctChange1d,
  };
  const signals = detectAllPatterns(signalSnap, prevOhlcv ? [prevOhlcv] : []);
  return signals.map((s) => ({
    item,
    row: {
      stockId: snap.stockId,
      pattern: s.pattern,
      direction: s.direction,
      entryPrice: s.entryPrice,
      stopLoss: s.stopLoss,
      target1: s.target1,
      target2: s.target2,
      riskRewardRatio: s.riskRewardRatio,
      signalStrength: s.signalStrength,
      note: s.note,
      // sweep が「この run の行」と判定する刻み。秒の一致は「残す」側。
      computedAt: new Date(runStartedSec * 1000),
    },
  }));
}

function buildMomentumRows(
  item: FlushItem<never>
): BuiltRow<Record<string, unknown>>[] {
  // Phase 6 の D1 読み直しの代わりに、メモリ上の 6mo スライスから upsert。
  // 同一Chart応答の調整済み終値からリターンを組む。受領closeはOHLCVへ別保存。
  // source_max_date は暫定で自銘柄の最新日、Phase 6 で全体 MAX に直す。
  const row = buildMomentumRow(item.snap.ohlcv6mo);
  if (row === null) return [];
  return [
    {
      item,
      row: {
        stockId: item.snap.stockId,
        asOf: row.asOf,
        bars: row.bars,
        closes: row.closes,
        sourceMaxDate: item.snap.latestDate,
        computedAt: new Date(),
      },
    },
  ];
}

/**
 * 表ごとの multi-row upsert 1 仕様。行の組み立て (build) と書込 (upsert) を分ける。
 */
interface TableFlushSpec {
  table: SQLiteTable;
  rowsPerStatement: number;
  build: (item: FlushItem<never>) => BuiltRow<Record<string, unknown>>[];
  upsert: (db: Db, rows: Record<string, unknown>[]) => PromiseLike<unknown> & { toSQL(): { sql: string; params: unknown[] } };
}

function snapshotFlushSpecs(options: WriteStockSnapshotOptions): TableFlushSpec[] {
  const { writeCoreFinancials = true, writeAnnual = true } = options;
  const runStartedSec = options.runStartedSec ?? Math.floor(Date.now() / 1000);
  return [
    {
      table: coreSchema.stockAnnualFinancials,
      rowsPerStatement: FLUSH_ROWS_PER_STATEMENT.annual,
      build: (item) =>
        buildAnnualRows(
          item as FlushItem<never>,
          writeAnnual
        ) as BuiltRow<Record<string, unknown>>[],
      upsert: (db, rows) =>
        db
          .insert(coreSchema.stockAnnualFinancials)
          .values(
            rows as {
              stockId: number;
              fiscalYear: number;
              revenue: number | null;
            }[]
          )
          .onConflictDoUpdate({
            target: [
              coreSchema.stockAnnualFinancials.stockId,
              coreSchema.stockAnnualFinancials.fiscalYear,
            ],
            set: { revenue: sql`excluded.revenue` },
          }),
    },
    {
      table: coreSchema.stockFinancials,
      rowsPerStatement: FLUSH_ROWS_PER_STATEMENT.financials,
      build: (item) =>
        buildFinancialsRows(item as FlushItem<never>, writeCoreFinancials),
      upsert: (db, rows) =>
        db
          .insert(coreSchema.stockFinancials)
          .values(rows as never[])
          .onConflictDoUpdate({
            target: coreSchema.stockFinancials.stockId,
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
              operatingMargin: sql`excluded.operating_margin`,
              dataDate: sql`excluded.data_date`,
              fetchedAt: sql`(unixepoch())`,
            },
          }),
    },
    {
      table: rsiSchema.stockRsiPercentile,
      rowsPerStatement: FLUSH_ROWS_PER_STATEMENT.rsi,
      build: (item) => buildRsiRows(item as FlushItem<never>),
      upsert: (db, rows) =>
        db
          .insert(rsiSchema.stockRsiPercentile)
          .values(rows as never[])
          .onConflictDoUpdate({
            target: rsiSchema.stockRsiPercentile.stockId,
            set: {
              rsi10: sql`excluded.rsi_10`,
              rsi10Percentile: sql`excluded.rsi_10_percentile`,
              rsi40: sql`excluded.rsi_40`,
              rsi40Percentile: sql`excluded.rsi_40_percentile`,
              rsi120: sql`excluded.rsi_120`,
              rsi120Percentile: sql`excluded.rsi_120_percentile`,
              rsiMinPercentile: sql`excluded.rsi_min_percentile`,
              percentileSampleBars: sql`excluded.percentile_sample_bars`,
              isBlueChip: sql`excluded.is_blue_chip`,
              revenueTrend: sql`excluded.revenue_trend`,
              computedAt: sql`(unixepoch())`,
            },
          }),
    },
    {
      table: swingSchema.dailyOhlcv,
      rowsPerStatement: FLUSH_ROWS_PER_STATEMENT.ohlcv,
      build: (item) => buildOhlcvRows(item as FlushItem<never>),
      upsert: (db, rows) =>
        db
          .insert(swingSchema.dailyOhlcv)
          .values(rows as never[])
          .onConflictDoUpdate({
            target: [swingSchema.dailyOhlcv.stockId, swingSchema.dailyOhlcv.date],
            set: {
              open: sql`excluded.open`,
              high: sql`excluded.high`,
              low: sql`excluded.low`,
              close: sql`excluded.close`,
              volume: sql`excluded.volume`,
              adj: sql`excluded.adj`,
            },
          }),
    },
    {
      table: swingSchema.stockIndicators,
      rowsPerStatement: FLUSH_ROWS_PER_STATEMENT.indicators,
      build: (item) => buildIndicatorRows(item as FlushItem<never>),
      upsert: (db, rows) =>
        db
          .insert(swingSchema.stockIndicators)
          .values(rows as never[])
          .onConflictDoUpdate({
            target: swingSchema.stockIndicators.stockId,
            set: {
              avgTurnover20d: sql`excluded.avg_turnover_20d`,
              volume20d: sql`excluded.volume_20d`,
              volumeRatio: sql`excluded.volume_ratio`,
              atr14: sql`excluded.atr_14`,
              atrPct: sql`excluded.atr_pct`,
              sma5: sql`excluded.sma_5`,
              sma20: sql`excluded.sma_20`,
              sma25: sql`excluded.sma_25`,
              sma60: sql`excluded.sma_60`,
              sma75: sql`excluded.sma_75`,
              trendLong: sql`excluded.trend_long`,
              trendShort: sql`excluded.trend_short`,
              perfectOrderLong: sql`excluded.perfect_order_long`,
              perfectOrderShort: sql`excluded.perfect_order_short`,
              rsi14: sql`excluded.rsi_14`,
              macd: sql`excluded.macd`,
              macdSignal: sql`excluded.macd_signal`,
              macdHist: sql`excluded.macd_hist`,
              range20dHigh: sql`excluded.range_20d_high`,
              range20dLow: sql`excluded.range_20d_low`,
              rangeWidth: sql`excluded.range_width`,
              fibHigh: sql`excluded.fib_high`,
              fibLow: sql`excluded.fib_low`,
              fib382: sql`excluded.fib_382`,
              fib500: sql`excluded.fib_500`,
              fib618: sql`excluded.fib_618`,
              latestClose: sql`excluded.latest_close`,
              latestAdjustedClose: sql`excluded.latest_adjclose`,
              latestVolume: sql`excluded.latest_volume`,
              latestDate: sql`excluded.latest_date`,
              pctChange1d: sql`excluded.pct_change_1d`,
              liquidityOk: sql`excluded.liquidity_ok`,
              volatilityOk: sql`excluded.volatility_ok`,
              trendOkLong: sql`excluded.trend_ok_long`,
              trendOkShort: sql`excluded.trend_ok_short`,
              allPassedLong: sql`excluded.all_passed_long`,
              allPassedShort: sql`excluded.all_passed_short`,
              computedAt: sql`(unixepoch())`,
            },
          }),
    },
    {
      table: swingSchema.entrySignals,
      rowsPerStatement: FLUSH_ROWS_PER_STATEMENT.signals,
      build: (item) =>
        buildSignalRows(item as FlushItem<never>, runStartedSec),
      upsert: (db, rows) =>
        db
          .insert(swingSchema.entrySignals)
          .values(rows as never[]),
    },
    {
      table: projectionSchema.momentumProjection,
      rowsPerStatement: FLUSH_ROWS_PER_STATEMENT.momentum,
      build: (item) => buildMomentumRows(item as FlushItem<never>),
      upsert: (db, rows) =>
        db
          .insert(projectionSchema.momentumProjection)
          .values(rows as never[])
          .onConflictDoUpdate({
            target: projectionSchema.momentumProjection.stockId,
            set: {
              asOf: sql`excluded.as_of`,
              bars: sql`excluded.bars`,
              closes: sql`excluded.closes`,
              sourceMaxDate: sql`excluded.source_max_date`,
              computedAt: sql`excluded.computed_at`,
            },
          }),
    },
  ];
}

/** 通常writerと同じ行・SQLを実行せず組み立てる。期待値はDB列名/driver値で返す。 */
export function buildStockSnapshotStatements(
  db: Db,
  snap: StockSnapshot,
  existingMaxDate: string | undefined,
  options: WriteStockSnapshotOptions = {}
): { statements: D1BatchStatement[]; expectedRows: Array<{ table: string; rows: Record<string, unknown>[] }> } {
  const item: FlushItem<never> = { snap, existingMaxDate, correctionDates: options.correctionDates, savedDates: options.savedDates };
  const statements: D1BatchStatement[] = [], expectedRows: Array<{ table: string; rows: Record<string, unknown>[] }> = [];
  for (const spec of snapshotFlushSpecs(options)) {
    const rows = spec.build(item).map(value => value.row);
    if (rows.length === 0) continue;
    const columns = getTableColumns(spec.table);
    expectedRows.push({ table: getTableName(spec.table), rows: rows.map(row => Object.fromEntries(
      Object.entries(row).filter(([, value]) => value !== undefined).map(([key, value]) => {
        const column = columns[key];
        if (column === undefined) throw new Error(`通常snapshotの未知の列: ${key}`);
        return [column.name, value === null ? null : column.mapToDriverValue(value)];
      })
    )) });
    for (let i = 0; i < rows.length; i += spec.rowsPerStatement) {
      statements.push(...toD1BatchStatements([spec.upsert(db, rows.slice(i, i + spec.rowsPerStatement))]));
    }
  }
  return { statements, expectedRows };
}

/**
 * 複数銘柄の snapshot を表ごとにまとめて書く (L-56)。
 *
 * 失敗の扱いは旧 writeStockSnapshot と同じ粒度にする: チャンク単位で
 * try/catch し、落ちたチャンクの銘柄だけを失敗として返して続行する。
 * upsert は冪等なので、回収がその銘柄を全表で書き直しても壊れない。
 * 1 行 flush は旧 writeStockSnapshot と同じ文になる。
 *
 * @returns 失敗した銘柄 (target 付き)。空なら全件成功。
 */
export async function flushSnapshots<T>(
  db: Db,
  items: FlushItem<T>[],
  options: WriteStockSnapshotOptions = {}
): Promise<FlushFailure<T>[]> {
  if (items.length === 0) return [];
  const specs = snapshotFlushSpecs(options);

  const failed = new Map<FlushItem<T>, FlushFailure<T>>();
  const failItems = (chunk: BuiltRow<Record<string, unknown>>[], error: unknown) => {
    const message = rootCauseMessage(error);
    for (const { item } of chunk) {
      if (!failed.has(item as FlushItem<T>)) {
        failed.set(item as FlushItem<T>, {
          target: (item as FlushItem<T>).target,
          error: message,
        });
      }
    }
  };

  for (const spec of specs) {
    // 行の組み立ては銘柄ごとに隔離する (旧 writeStockSnapshot は銘柄単位で
    // throw していた。1 銘柄の変な値で 3,755 件道連れは出さない)。
    const built: BuiltRow<Record<string, unknown>>[] = [];
    for (const item of items) {
      if (failed.has(item)) continue;
      try {
        built.push(...spec.build(item as FlushItem<never>));
      } catch (error) {
        failItems([{ item: item as FlushItem<never>, row: {} }], error);
      }
    }
    for (let i = 0; i < built.length; i += spec.rowsPerStatement) {
      const chunk = built.slice(i, i + spec.rowsPerStatement);
      // run全体の期限は銘柄単位save failureへ丸めない。
      options.beforeWrite?.();
      try {
        await spec.upsert(
          db,
          chunk.map((b) => b.row)
        );
      } catch (error) {
        failItems(chunk, error);
      }
    }
  }
  return [...failed.values()];
}

// export しているのは回収パスとテストから 1 行 flush として使うため。
// 初回パスは flushSnapshots を直接叩く (L-56)。
export async function writeStockSnapshot(
  db: Db,
  snap: StockSnapshot,
  existingMaxDate: string | undefined,
  options: WriteStockSnapshotOptions = {}
): Promise<void> {
  // 1 行 flush。回収パスとテストが使う。失敗したら throw (旧動作と同じ)。
  const failed = await flushSnapshots(
    db,
    [
      {
        snap,
        existingMaxDate,
        correctionDates: options.correctionDates,
        savedDates: options.savedDates,
      },
    ],
    options
  );
  if (failed.length > 0) throw new Error(failed[0].error);
}

/**
 * 前 run 以前の `swing_entry_signals` 行を 1 文で掃除する (L-52)。
 *
 * 銘柄ごとの無条件 DELETE (3,755 文/日) の代替。`writeStockSnapshot` は
 * INSERT のみで run 開始秒を刻むので、ここではそれより古い行だけ消す。
 * 境界 (`computed_at == runStartedSec`) は残す。取得失敗で INSERT が無かった
 * 銘柄の前日シグナルも消える (鮮度のない値を出さない。J3)。
 * `idx_swing_signals_computed` を使う。run が途中で落ちて sweep まで届かなくても、
 * 次 run の sweep が古い行をまとめて消す (自己修復)。
 *
 * @returns 削除行数 (事前 COUNT。pruneOhlcvRetention と同じ方式)
 */
export async function sweepStaleEntrySignals(
  db: Db,
  runStartedSec: number,
  beforeWrite?: () => void
): Promise<number> {
  const cutoff = new Date(runStartedSec * 1000);
  const [{ stale }] = await db
    .select({ stale: sql<number>`count(*)` })
    .from(swingSchema.entrySignals)
    .where(lt(swingSchema.entrySignals.computedAt, cutoff));
  if (stale > 0) {
    beforeWrite?.();
    await db
      .delete(swingSchema.entrySignals)
      .where(lt(swingSchema.entrySignals.computedAt, cutoff));
  }
  return stale;
}

// -----------------------------------------------------------------------------
// OHLCV 保持期間の一括 prune (書き込み経路から独立)
//
// 判定は「銘柄ごとに新しい方から OHLCV_RETENTION_DAYS 本だけ残す」。
// **is_active や「MAX(date) が N 日以上遅れている」条件は採らない**:
//   - is_active の所有者は JPX 一覧を読む universe sync で、同期が止まっただけの
//     銘柄は is_active=true のまま残る (実測 4 銘柄が is_active かどうかは
//     このレーンからは D1 を読めず未確認)。is_active 条件では取り残される。
//   - 遅れ日数 N を導入すると「N をいくつにするか」の根拠が別途必要になり、
//     しかも N 日以内の銘柄の余剰行は放置される。
// 「新しい方から N 本」なら同期が止まっていても本数が収束し、閾値を 1 つ
// (保持本数) しか持たなくて済む。
// -----------------------------------------------------------------------------

/**
 * 保持本数を超えている銘柄と超過本数を選ぶ (純関数)
 *
 * @param counts - 銘柄ごとの OHLCV 行数
 * @param retentionDays - 残す本数 (営業日ベースの行数)
 */
export function selectOverRetentionStocks(
  counts: { stockId: number; bars: number }[],
  retentionDays: number
): { stockId: number; excessBars: number }[] {
  return counts
    .filter((r) => r.bars > retentionDays)
    .map((r) => ({ stockId: r.stockId, excessBars: r.bars - retentionDays }));
}

/**
 * swing_daily_ohlcv を「銘柄ごとに新しい方から retentionDays 本」へ揃える。
 *
 * 全銘柄を 1 度の GROUP BY で走査するので、同期が止まって Phase 3 に現れない
 * 銘柄も対象になる (これが書き込み経路内 prune との違い)。
 *
 * @returns prune 対象になった銘柄数と削除行数 (D1 REST は changes を返さないので
 *          超過本数の合計から算出した期待値)
 */
export async function pruneOhlcvRetention(
  db: Db,
  retentionDays: number = OHLCV_RETENTION_DAYS,
  beforeWrite?: () => void
): Promise<{ prunedStocks: number; deletedRows: number }> {
  const counts = await db
    .select({
      stockId: swingSchema.dailyOhlcv.stockId,
      bars: sql<number>`count(*)`,
    })
    .from(swingSchema.dailyOhlcv)
    .groupBy(swingSchema.dailyOhlcv.stockId)
    .having(sql`count(*) > ${retentionDays}`);

  const over = selectOverRetentionStocks(counts, retentionDays);
  if (over.length === 0) return { prunedStocks: 0, deletedRows: 0 };

  for (let i = 0; i < over.length; i += OHLCV_PRUNE_ID_CHUNK) {
    const ids = over.slice(i, i + OHLCV_PRUNE_ID_CHUNK).map((r) => r.stockId);
    // ROW_NUMBER で「新しい日付から数えて retentionDays 本目より古い行」を消す。
    // date 文字列から cutoff を引き算する方式は、欠損日 (取引所休場・取得欠け) で
    // 残る本数がぶれるので採らない。
    beforeWrite?.();
    await db.run(sql`
      DELETE FROM swing_daily_ohlcv
      WHERE rowid IN (
        SELECT rowid FROM (
          SELECT rowid,
                 ROW_NUMBER() OVER (
                   PARTITION BY stock_id ORDER BY date DESC
                 ) AS rn
          FROM swing_daily_ohlcv
          WHERE stock_id IN (${sql.join(
            ids.map((id) => sql`${id}`),
            sql`, `
          )})
        )
        WHERE rn > ${retentionDays}
      )
    `);
  }

  return {
    prunedStocks: over.length,
    deletedRows: over.reduce((acc, r) => acc + r.excessBars, 0),
  };
}

// -----------------------------------------------------------------------------
// L2 投影 (p_momentum) の生成。画面の全走査を「1 日 1 回」の cron 生成へ移し、
// 画面は 1 銘柄 1 行の投影だけを読む。新しい cron は足さず日次 sync に相乗り。
//
// 生成は 2 段:
//   1. `writeStockSnapshot` が `snap.ohlcv6mo` の末尾 90 本から 1 文 upsert。
//      `source_max_date` は暫定で自銘柄の最新日、Phase 6 で全体 MAX に直す。
//   2. Phase 6 (`rebuildMomentumProjection`) は MAX(date) 1 文 +
//      source_max_date の backfill + 掃除 DELETE だけを行う。
//
// 同じ原本応答のadjcloseを使う。異なる取得日の調整系列をD1から混ぜない。
// 末尾90本の窓・ソート・usable判定・encodeは通常取得と保存原本replayで共通。
// 失敗した銘柄の行は掃除 DELETE で消える (/emh は欠けた分だけ件数が減る)。
// -----------------------------------------------------------------------------

/** 投影 1 行に入れる終値の本数。prune の保持本数と一致させる。 */
const PROJECTION_BARS = 90;

/** 投影仕上げの結果 (コスト実測をログへ出すために行数を返す) */
export interface MomentumProjectionResult {
  /** 今 run に upsert された投影行数 (computed_at で数える) */
  projectedStocks: number;
  /** 読み出した swing_daily_ohlcv の返却行数。L-47 以降は常に 0 (読み直さない)。 */
  scannedBars: number;
  /** OHLCV 全体の MAX(date)。1 行も無ければ null */
  sourceMaxDate: string | null;
  /** 母集団から落ちて掃除した投影行数 */
  removedStocks: number;
}

/**
 * メモリ上の OHLCV から投影 1 行分を作る (純関数)。
 *
 * 末尾90本を日付順にし、同一応答の調整済み終値を使用する。調整値の欠測・不正は
 * 通常終値で補完せずSTOP。両値ともない日は欠測とし、全日欠測なら投影しない。
 */
export function buildMomentumRow(
  ohlcv: ReadonlyArray<Pick<DailyOhlcv, "date" | "close" | "adj">>
): { asOf: string; bars: number; closes: string } | null {
  const tail = ohlcv.slice(-PROJECTION_BARS);
  const sorted = [...tail].sort((a, b) => (a.date < b.date ? -1 : 1));
  const usable = sorted.map((bar) => ({ date: bar.date, close: requiredAdjustedClose(bar) }))
    .filter((b) => isUsableClose(b.close));
  if (usable.length === 0) return null;
  const last = usable[usable.length - 1] as { date: string; close: number };
  return {
    asOf: last.date,
    bars: usable.length,
    closes: encodeCloses(usable.map((b) => b.close)),
  };
}

/**
 * `p_momentum` の仕上げ: source_max_date の backfill + 掃除 DELETE。
 *
 * 投影行自体は Phase 3 で銘柄ごとに upsert 済み。ここでは全体の MAX(date) を
 * 1 文で引いて全行へ backfill し、「今回の run で触られなかった行」を 1 文の
 * DELETE で落とす。
 *
 * @param runStartedSec run 開始時刻 (unix 秒)。Phase 3 の upsert より前で
 *   ないと掃除が今回の行まで消すので、呼び出し側が run 開始時に取る。
 *
 * 全消し → 全挿入は採らなかった (書込 2 倍)。upsert + 掃除 DELETE で
 * 観測できる結果 (孤児行が残らない) は同じ。
 *
 * 途中で例外が出た場合、掃除 DELETE は走らないので古い行が残る。その行は
 * `as_of` が進まないので画面側で古さとして見える (黙って新しいふりをしない)。
 */
export async function rebuildMomentumProjection(
  db: Db,
  runStartedSec: number,
  beforeWrite?: () => void
): Promise<MomentumProjectionResult> {
  const projection = projectionSchema.momentumProjection;

  // 母集団 = /emh が分母に使っているのと同じ active かつ equity の集合
  // (src/shared/db/active-equity.ts)。
  const activeIds = new Set(
    (
      await db
        .select({ id: coreSchema.stocks.id })
        .from(coreSchema.stocks)
        .where(activeEquityCondition())
    ).map((r) => r.id)
  );

  if (activeIds.size === 0) {
    // active かつ equity の銘柄が 1 件も返らないのは「母集団が空になった」ではなく
    // core_stocks 側の異常である (is_active の一括対象外化、instrument_type の
    // 充填が消えた等)。このまま進むと下の掃除 DELETE が**投影を全消し**する。
    // /emh は理由を出せないまま「該当 0 件」になる (maxBars=0 なので window 超過の
    // notice も出ない)。静かに返さず run を失敗させる。
    throw new Error(
      "投影の母集団が空です: core_stocks に is_active=1 かつ instrument_type='equity' の行が 1 件もありません。" +
        " 投影を全消しすると /emh が理由なしの 0 件になるので中断します。"
    );
  }

  // 今 run に触られた行数。0 = Phase 3 が全滅か新冠で、掃除すると全消しに
  // なるので何もせず返す (旧「OHLCV 空」ガードと同じ役割)。
  const runStarted = new Date(runStartedSec * 1000);
  const [{ freshCount }] = await db
    .select({ freshCount: sql<number>`count(*)` })
    .from(projection)
    .where(gte(projection.computedAt, runStarted));
  if (freshCount === 0) {
    return {
      projectedStocks: 0,
      scannedBars: 0,
      sourceMaxDate: null,
      removedStocks: 0,
    };
  }

  // 全体の MAX(date) を 1 文で引く (covering index の seek)。
  const maxRows = await db
    .select({ maxDate: sql<string | null>`MAX(${swingSchema.dailyOhlcv.date})` })
    .from(swingSchema.dailyOhlcv);
  const sourceMaxDate = maxRows[0]?.maxDate ?? null;
  if (sourceMaxDate === null) {
    // OHLCV が 1 行も無い (= 初回 backfill 前)。何も触らずに返す。
    return {
      projectedStocks: 0,
      scannedBars: 0,
      sourceMaxDate: null,
      removedStocks: 0,
    };
  }

  // 今 run の行へ全体 MAX を backfill する。
  beforeWrite?.();
  await db
    .update(projection)
    .set({ sourceMaxDate })
    .where(gte(projection.computedAt, runStarted));

  // 掃除: 今回の run で触られなかった行 (母集団落ち + 今回失敗) を落とす。
  // 時刻の直接比較で十分 (computed_at は run ごとに進む単調時計)。
  const staleBefore = new Date((runStartedSec - 1) * 1000);
  const [{ staleCount }] = await db
    .select({ staleCount: sql<number>`count(*)` })
    .from(projection)
    .where(lte(projection.computedAt, staleBefore));
  if (staleCount > 0) {
    beforeWrite?.();
    await db.delete(projection).where(lte(projection.computedAt, staleBefore));
  }

  return {
    projectedStocks: freshCount,
    scannedBars: 0,
    sourceMaxDate,
    removedStocks: staleCount,
  };
}

// -----------------------------------------------------------------------------
// マクロコンテキスト同期 (^N225 / ^VIX / ^GSPC / NIY=F + 日経VI)
// -----------------------------------------------------------------------------

function createMarketContextDraft(): MarketContextDraft {
  return {
    charts: {
      "^N225": { price: null, prevClose: null, date: null },
      "^VIX": { price: null, prevClose: null, date: null },
      "^GSPC": { price: null, prevClose: null, date: null },
      "NIY=F": { price: null, prevClose: null, date: null },
    },
    nikkeiVi: null,
    nikkeiViDate: null,
  };
}

/**
 * 原本 collector へ 1 attempt を追記する。回収 attempt は別番号で保持し、
 * 初回原本を上書きしない。body が無い通信失敗も理由つきで記録する。
 */
async function collectMacroRawAttempt(
  collector: MacroRawAttempt[],
  target: MarketContextTarget,
  requestedAt: string,
  capture: { status: number; bytes: Uint8Array; receivedAt?: string } | null,
  noBodyReason: string | null
): Promise<void> {
  const attempt = collector.filter((a) => a.target === target).length;
  collector.push({
    target,
    attempt,
    requestedAt,
    completedAt: new Date().toISOString(),
    status: capture?.status ?? null,
    bytes: capture ? new Uint8Array(capture.bytes) : null,
    sha256: capture ? await sha256HexBytes(Uint8Array.from(capture.bytes)) : null,
    noBodyReason: capture ? null : (noBodyReason ?? "body なし (onRaw 未発火)"),
    receivedAt: capture !== null && typeof capture.receivedAt === "string" ? capture.receivedAt : null,
  });
}

async function fetchMarketContextTarget(
  draft: MarketContextDraft,
  target: MarketContextTarget,
  collector: MacroRawAttempt[],
  beforeSource?: () => void,
  captured?: Map<MarketContextChartSymbol, MacroChartCapture>
): Promise<void> {
  const requestedAt = new Date().toISOString();
  if (target === NIKKEI_VI_TARGET) {
    let capture: { status: number; bytes: Uint8Array } | null = null;
    try {
      const snapshot = await fetchNikkeiVi({
        beforeRequest: beforeSource,
        onRaw: (cap) => {
          capture = cap;
        },
      });
      await collectMacroRawAttempt(collector, target, requestedAt, capture, null);
      if (capture === null) {
        console.warn(
          `[sync-daily]   マクロ対象 ${target}: 原文 capture が無いため採用しません。保存時に HOLD します。`
        );
        return;
      }
      draft.nikkeiVi = snapshot.price;
      draft.nikkeiViDate = snapshot.date;
    } catch (error) {
      await collectMacroRawAttempt(
        collector,
        target,
        requestedAt,
        capture,
        `取得失敗 (body ${capture ? "あり" : "なし"}): ${rootCauseMessage(error)}`
      );
      throw error;
    }
    return;
  }

  // holder 経由で受け取る (closure 代入の変数を直接 narrow しない)。
  const capture: { current: { status: number; bytes: Uint8Array; receivedAt?: string } | null } = {
    current: null,
  };
  try {
    const chart = await fetchChart(target, "1mo", {
      beforeRequest: beforeSource,
      onRaw: (cap) => {
        capture.current = cap;
      },
    });
    await collectMacroRawAttempt(collector, target, requestedAt, capture.current, null);
    const raw = capture.current;
    if (raw === null) {
      // 原本 capture 必須 (NIY snapshot も含む全 target)。hook 未発火の
      // 契約後退があっても原本なしの値を採用しない。保存時に HOLD する。
      console.warn(
        `[sync-daily]   マクロ対象 ${target}: 原文 capture が無いため採用しません。保存時に HOLD します。`
      );
      return;
    }
    captured?.set(target, { raw: raw.bytes, ohlcv: chart.ohlcv });
    if (target === "NIY=F") {
      // NIY は confirmed helper の対象外。snapshot をそのまま使う
      // (確定日足扱いしない。日付は最新バー日で照合には使わない)。
      draft.charts[target] = {
        price: chart.price,
        prevClose: chart.previousClose,
        date: chart.ohlcv.at(-1)?.date ?? null,
      };
      return;
    }
    try {
      const confirmed = selectConfirmedCloses(raw.bytes, chart.ohlcv, target);
      draft.charts[target] = {
        price: confirmed.value,
        prevClose: confirmed.prev,
        date: confirmed.date,
      };
    } catch (error) {
      // session 不足・形成中のみ・確定バー欠落は fetch 失敗ではない。
      // 回収対象にせず、保存時の日付 gate で HOLD する。
      console.warn(`[sync-daily]   マクロ対象 ${target}:`, rootCauseMessage(error));
      try {
        // 計測のみ (INC-20261008-kabulab_tool_cloudflare-financials-stale)。判定には使わない。
        console.warn(formatConfirmedHoldDiag("macro", target, raw.receivedAt,
          diagnoseConfirmedCloses(raw.bytes, chart.ohlcv, target)));
      } catch {
        // 計測ログの失敗は無視する (挙動不変)
      }
    }
  } catch (error) {
    await collectMacroRawAttempt(
      collector,
      target,
      requestedAt,
      capture.current,
      `取得失敗 (body ${capture.current ? "あり" : "なし"}): ${rootCauseMessage(error)}`
    );
    throw error;
  }
}

function isYahooSourceStop(error: unknown): boolean {
  return error instanceof YahooRateLimitError || error instanceof YahooSharedCooldownError || /(?:Yahoo|Chart|QuoteSummary).*\b(?:429|503)\b/.test(rootCauseMessage(error));
}

async function fetchMarketContextDraft(jpLeg?: MacroJpLeg, beforeSource?: () => void): Promise<{
  draft: MarketContextDraft;
  failures: DailyRecoveryFailure<MarketContextTarget>[];
  collector: MacroRawAttempt[];
  sourceStop: Error | null;
  captured: Map<MarketContextChartSymbol, MacroChartCapture>;
}> {
  const draft = createMarketContextDraft();
  const collector: MacroRawAttempt[] = [];
  const captured = new Map<MarketContextChartSymbol, MacroChartCapture>();
  const failures: DailyRecoveryFailure<MarketContextTarget>[] = [];
  if (jpLeg !== undefined) {
    draft.charts["^N225"] = { price: jpLeg.n225.value, prevClose: jpLeg.n225.prev, date: jpLeg.n225.date };
    draft.nikkeiVi = jpLeg.nikkeiVi;
    draft.nikkeiViDate = jpLeg.nikkeiViDate;
  }
  const targets: readonly MarketContextTarget[] = jpLeg === undefined
    ? [...MARKET_CONTEXT_CHART_SYMBOLS, NIKKEI_VI_TARGET]
    : ["^VIX", "^GSPC", "NIY=F"];

  let sourceStop: Error | null = null;
  for (const target of targets) {
    try {
      beforeSource?.();
      await fetchMarketContextTarget(draft, target, collector, beforeSource, captured);
      // 必須N225の確定日・終値・前日終値がHOLDなら、残り4取得元を叩いても保存できない。
      // 同一応答原本の保管・readbackは呼出側で続け、古値で補わず失敗を返す。
      if (target === "^N225" &&
          (draft.charts[target].date === null || draft.charts[target].price === null ||
           draft.charts[target].prevClose === null)) {
        console.warn("[sync-daily]   N225必須確定値HOLDのため後続マクロ取得を停止します");
        break;
      }
    } catch (error) {
      const message = rootCauseMessage(error);
      failures.push({ target, error: message });
      console.warn(`[sync-daily]   マクロ取得失敗 ${target}:`, message);
      if (isYahooSourceStop(error) || error instanceof ScheduledSourceDeadlineError) {
        sourceStop = error instanceof Error ? error : new Error(String(error));
        break;
      }
      // N225の取得自体が失敗した場合も保存できない。欠損レポートを残して後続を止める。
      if (target === "^N225") break;
    }
  }

  return { draft, failures, collector, sourceStop, captured };
}

interface MarketContextGate {
  ok: boolean;
  key: string | null;
  reason: string;
}

/**
 * 正準 gate (純関数)。INSERT の前に必須データの完全性を判定する。
 * 行キーは GSPC の確定バー日。N225/VIX 確定日と VI 日付 (ZXD) が
 * キーと一致し、必須の確定終値・前日終値・snapshot が揃うときだけ
 * 書く。異なる取引日の脚を混ぜた行・null で前回行を潰す部分行を
 * 残さない。NIY は snapshot のため日付照合はしない (価格は必須)。
 * 曜日もカレンダーも見ない。
 */
function decideMarketContextGate(draft: MarketContextDraft, expectedDate?: string): MarketContextGate {
  const key = draft.charts["^GSPC"].date;
  const n225 = draft.charts["^N225"];
  const vix = draft.charts["^VIX"];
  const gspc = draft.charts["^GSPC"];
  const niy = draft.charts["NIY=F"];
  if (n225.date === null) {
    return { ok: false, key, reason: "N225 確定日が無い (取得失敗または session 不足)" };
  }
  if (key === null) {
    return { ok: false, key: null, reason: "GSPC 確定日が無い (取得失敗または session 不足)" };
  }
  if (expectedDate !== undefined && key !== expectedDate) {
    return { ok: false, key, reason: `GSPC 確定日 ${key} ≠ 予定日 ${expectedDate} (過去日を代用しない)` };
  }
  const jpxClosure = marketClosure("JPX", key);
  if (jpxClosure !== null) {
    return { ok: false, key, reason: `JPX 休場日 (${jpxClosure.reason}) は書かない` };
  }
  const dates: Array<[string, string | null]> = [
    ["N225 確定日", n225.date],
    ["VIX 確定日", vix.date],
    ["VI 日付", draft.nikkeiViDate],
  ];
  for (const [name, d] of dates) {
    if (d === null) {
      return { ok: false, key, reason: `${name}が無い (取得失敗または session 不足)` };
    }
    if (d !== key) {
      return { ok: false, key, reason: `${name} ${d} ≠ GSPC ${key} (混ぜない)` };
    }
  }
  const required: Array<[string, number | null]> = [
    ["N225 確定終値", n225.price],
    ["N225 前日終値", n225.prevClose],
    ["GSPC 確定終値", gspc.price],
    ["GSPC 前日終値", gspc.prevClose],
    ["VIX 確定終値", vix.price],
    ["NIY snapshot", niy.price],
    ["VI 価格", draft.nikkeiVi],
  ];
  for (const [name, v] of required) {
    if (v === null) {
      return { ok: false, key, reason: `${name}が無い (部分行を書かない)` };
    }
  }
  return { ok: true, key, reason: "確定日・必須値が一致" };
}

function marketContextValues(draft: MarketContextDraft, today: string) {
  const n225 = draft.charts["^N225"];
  const vix = draft.charts["^VIX"];
  const gspc = draft.charts["^GSPC"];
  const niy = draft.charts["NIY=F"];
  const nikkeiVi = draft.nikkeiVi;
  const nikkeiPct =
    n225.price !== null && n225.prevClose !== null && n225.prevClose > 0
      ? ((n225.price - n225.prevClose) / n225.prevClose) * 100
      : null;
  const sp500Pct =
    gspc.price !== null && gspc.prevClose !== null && gspc.prevClose > 0
      ? ((gspc.price - gspc.prevClose) / gspc.prevClose) * 100
      : null;
  const futuresGap =
    niy.price !== null && n225.price !== null ? niy.price - n225.price : null;
  // TOPIX 売買代金は Yahoo から取れない
  const topixTurnoverRatio = null;
  const result = judgeMacro({
    nikkeiVi,
    topixTurnoverRatio,
    futuresGap,
    vix: vix.price,
    sp500Pct,
  });
  return {
    date: today,
    nikkeiClose: n225.price,
    nikkeiPct,
    nikkeiVi,
    topixTurnoverRatio,
    futuresGap,
    vix: vix.price,
    sp500Pct,
    judgment: result.judgment,
    judgmentReason: result.reason,
  };
}

async function persistMarketContext(
  db: Db,
  draft: MarketContextDraft,
  expectedDate: string | undefined,
  holdLog: MacroGateHoldSources
): Promise<boolean> {
  // 書くのは正準 gate が通るときだけ (F-06 の後継)。不一致・不足は
  // 書かず前回値を残す (HOLD)。実行日・run 日はキーに使わない。
  const gate = decideMarketContextGate(draft, expectedDate);
  if (!gate.ok || gate.key === null) {
    console.warn(
      `[sync-daily]   マクロ保存スキップ (HOLD): ${gate.reason}。前回値を保持します。`
    );
    // 計測のみ (INC-20261008)。gate の戻り値・保存・分岐には使わない。
    for (const line of formatMacroGateHoldLines({
      reason: gate.reason,
      charts: draft.charts,
      nikkeiViDate: draft.nikkeiViDate,
      attempts: holdLog.attempts,
      jpN225ReceivedAt: holdLog.jpN225ReceivedAt,
      jpViReceivedAt: holdLog.jpViReceivedAt,
    })) {
      console.warn(line);
    }
    return false;
  }
  const today = gate.key;
  if (expectedDate !== undefined) {
    const saveDeadline = scheduledMacroWindow(expectedDate).deadline;
    if (Date.now() > saveDeadline) {
      throw new Error(`定時マクロの保存期限 ${new Date(saveDeadline).toISOString()} を超過しました`);
    }
  }

  await db
    .insert(swingSchema.marketContext)
    .values(marketContextValues(draft, today))
    .onConflictDoUpdate({
      target: swingSchema.marketContext.date,
      set: {
        nikkeiClose: sql`excluded.nikkei_close`,
        nikkeiPct: sql`excluded.nikkei_pct`,
        nikkeiVi: sql`excluded.nikkei_vi`,
        topixTurnoverRatio: sql`excluded.topix_turnover_ratio`,
        futuresGap: sql`excluded.futures_gap`,
        vix: sql`excluded.vix`,
        sp500Pct: sql`excluded.sp500_pct`,
        judgment: sql`excluded.judgment`,
        judgmentReason: sql`excluded.judgment_reason`,
        computedAt: sql`(unixepoch())`,
      },
    });

  // ここまで来たら gate が必須値の完全性を保証済み。INSERT 後の
  // 部分行チェックは gate 前へ移動したので true を返す。
  return true;
}

function exactBarClose(bars: readonly DailyOhlcv[], date: string): number | null {
  const hits = bars.filter((bar) => bar.date === date);
  if (hits.length !== 1) return null;
  return isUsableClose(hits[0].close) ? hits[0].close : null;
}

function emptyChartValue(): MarketContextChartValue {
  return { price: null, prevClose: null, date: null };
}

function chartValueFromConfirmed(
  close: { value: number; prev: number | null; date: string } | null
): MarketContextChartValue {
  if (close === null) return emptyChartValue();
  return { price: close.value, prevClose: close.prev, date: close.date };
}

/** 欠けた日 d の draft。chart は取得済み 1mo の日付 d だけ。JP leg も d の値だけ (翌営業日の原本から復元した d を含む)。 */
function draftForGapDay(
  date: string,
  captured: ReadonlyMap<MarketContextChartSymbol, MacroChartCapture>,
  jp: MacroJpLeg | null
): MarketContextDraft {
  const gspc = captured.get("^GSPC");
  const vix = captured.get("^VIX");
  const niy = captured.get("NIY=F");
  if (gspc === undefined || vix === undefined || niy === undefined) {
    throw new Error("マクロ欠け日: 取得済みの ^GSPC・^VIX・NIY=F が揃っていません");
  }
  const gspcClose = confirmedCloseOnDate(gspc.raw, gspc.ohlcv, "^GSPC", date);
  const vixClose = confirmedCloseOnDate(vix.raw, vix.ohlcv, "^VIX", date);
  const niyClose = exactBarClose(niy.ohlcv, date);
  return {
    charts: {
      "^N225": jp === null
        ? emptyChartValue()
        : { price: jp.n225.value, prevClose: jp.n225.prev, date: jp.n225.date },
      "^VIX": chartValueFromConfirmed(vixClose),
      "^GSPC": chartValueFromConfirmed(gspcClose),
      "NIY=F": niyClose === null
        ? emptyChartValue()
        : { price: niyClose, prevClose: null, date },
    },
    nikkeiVi: jp === null ? null : jp.nikkeiVi,
    nikkeiViDate: jp === null ? null : jp.nikkeiViDate,
  };
}

async function loadMarketContextDates(db: Db, start: string, end: string): Promise<Set<string>> {
  const rows = await db
    .select({ date: swingSchema.marketContext.date })
    .from(swingSchema.marketContext)
    .where(and(
      gte(swingSchema.marketContext.date, start),
      lte(swingSchema.marketContext.date, end),
    ));
  const dates = new Set<string>();
  for (const row of rows) {
    if (typeof row.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) {
      throw new Error(`swing_market_context.date を読めません: ${String(row.date)}`);
    }
    dates.add(row.date);
  }
  return dates;
}

/**
 * 予定日の行を書いたあと、窓内の欠け日を検出する。
 * 書くのは MACRO_CONTEXT_GAP_FILL=1 のときだけで、INSERT は既存行を更新しない。
 * 値が 1 つでも d のものでなければ HOLD。別の日の終値では埋めない。
 */
async function reconcileMissingMarketContext(
  db: Db,
  jpLegStore: MacroJpLegStore,
  targetDate: string,
  captured: ReadonlyMap<MarketContextChartSymbol, MacroChartCapture>
): Promise<void> {
  const fill = sharedEnv.MACRO_CONTEXT_GAP_FILL();
  const window = macroContextGapDates(targetDate);
  const start = window[0];
  const end = window[window.length - 1];
  if (start === undefined || end === undefined) {
    throw new Error(`マクロ欠け日の窓が空です: ${targetDate}`);
  }
  const present = await loadMarketContextDates(db, start, end);
  const missing = window.filter((date) => date !== targetDate && !present.has(date));
  for (const date of missing) {
    const note = fill ? "" : "（MACRO_CONTEXT_GAP_FILL は無効。書き込まない）";
    console.warn(`${INC_FINANCIALS_STALE_TAG} マクロ欠け日 検出: ${date}${note}`);
    let jp = await loadMacroJpLeg(jpLegStore, date);
    if (jp === null) {
      jp = await recoverMacroJpLeg(jpLegStore, date);
      if (jp !== null) console.info(`${INC_FINANCIALS_STALE_TAG} マクロ欠け日 復元: ${date} の日本側は翌営業日の保存原本 ${jp.reference.cacheKey} から`);
    }
    const draft = draftForGapDay(date, captured, jp);
    const gate = decideMarketContextGate(draft, date);
    if (!gate.ok || gate.key !== date) {
      console.warn(`${INC_FINANCIALS_STALE_TAG} マクロ欠け日 HOLD: ${date} ${gate.reason}`);
      continue;
    }
    if (!fill) {
      // ゲート通過を積極的に観測できるようにする。有効化の判断を
      // 「HOLD が出なかった」という不在の証拠にしないため。
      console.info(`${INC_FINANCIALS_STALE_TAG} マクロ欠け日 書込可能: ${date}（MACRO_CONTEXT_GAP_FILL 無効のため未書込）`);
      continue;
    }
    await db
      .insert(swingSchema.marketContext)
      .values(marketContextValues(draft, date))
      .onConflictDoNothing({ target: swingSchema.marketContext.date });
    console.info(`${INC_FINANCIALS_STALE_TAG} マクロ欠け日 書込: ${date}`);
  }
}

async function persistMarketContextWithDiagnostics(
  db: Db,
  draft: MarketContextDraft,
  expectedDate: string | undefined,
  beforeWrite: (() => void) | undefined,
  holdLog: MacroGateHoldSources
): Promise<boolean> {
  beforeWrite?.();
  try {
    return await persistMarketContext(db, draft, expectedDate, holdLog);
  } catch (error) {
    console.warn(
      "[sync-daily]   マクロ保存失敗:",
      rootCauseMessage(error)
    );
    return false;
  }
}

/** マクロ一次原本バッチの冪等 key (run 一意。実 startedAt + 既存 runId)。 */
function macroSourceBatchKey(runId: string, startedAt: number): string {
  return `macro-source-batch-${runId}-${startedAt}`;
}

function macroRawFileTag(target: MarketContextTarget): string {
  if (target === NIKKEI_VI_TARGET) return "VI";
  if (target === "NIY=F") return "NIY";
  return target.replace(/^\^/, "");
}

/**
 * 最終 draft + 同一 generation の原本を保管し、strict readback が通って
 * 初めて D1 へ persist する。daily/context-only 両 caller の唯一の経路。
 *
 * 保管失敗 (fileTooLarge・非 recorded・manifest 不一致・readback 不一致) は
 * この catch の外 = 呼び出し側へ throw し、false/success に丸めない。
 * 未回復 target・日付不足の HOLD でも実取得の原本は保管する (save 0)。
 */
async function archiveAndPersistMarketContext(
  db: Db,
  startedAt: number,
  draft: MarketContextDraft,
  attempts: readonly MacroRawAttempt[],
  expectedDate?: string,
  beforeWrite?: () => void,
  jpLeg?: MacroJpLeg["reference"]
): Promise<boolean> {
  await archiveMacroSourceBatch({ startedAt, draft, attempts, expectedDate, jpLeg });
  return persistMarketContextWithDiagnostics(db, draft, expectedDate, beforeWrite, {
    charts: draft.charts,
    nikkeiViDate: draft.nikkeiViDate,
    attempts,
    jpN225ReceivedAt: jpLeg === undefined ? null : jpLeg.n225.receivedAt,
    jpViReceivedAt: jpLeg === undefined ? null : jpLeg.vi.receivedAt,
  });
}

async function archiveMacroSourceBatch(args: {
  startedAt: number;
  draft: MarketContextDraft;
  attempts: readonly MacroRawAttempt[];
  expectedDate?: string;
  jpLeg?: MacroJpLeg["reference"] | { kind: "missing-jp-leg"; expectedDate: string; cacheKey: string };
}): Promise<string> {
  const runId = priceSyncBatchRunId(args.startedAt);
  const key = macroSourceBatchKey(runId, args.startedAt);
  if (args.attempts.length === 0 && args.jpLeg === undefined) {
    throw new Error("マクロ一次原本: attempt 記録が空 (内部不整合のため STOP)");
  }
  // fetchedAt は run 開始ではなく実観測の完了 (全 attempt の最新
  // completedAt)。run startedAt は provenance として別途残す。
  const fetchedAt = args.attempts.length === 0 ? new Date().toISOString() : args.attempts
    .map((a) => a.completedAt).sort().at(-1) as string;
  const gate = decideMarketContextGate(args.draft, args.expectedDate);
  const files: Array<{ filename: string; bytes: Uint8Array; contentType: string }> = [];
  const attemptEntries = args.attempts.map((a) => {
    let filename: string | null = null;
    if (a.bytes !== null) {
      const ext = a.target === NIKKEI_VI_TARGET ? "html" : "json";
      filename = `macro-${macroRawFileTag(a.target)}-attempt${a.attempt}.${ext}`;
      files.push({
        filename,
        bytes: a.bytes,
        contentType: a.target === NIKKEI_VI_TARGET ? "text/html" : "application/json",
      });
    }
    return {
      target: a.target,
      attempt: a.attempt,
      requestedAt: a.requestedAt,
      completedAt: a.completedAt,
      status: a.status,
      byteLength: a.bytes?.length ?? null,
      sha256: a.sha256,
      filename,
      noBodyReason: a.noBodyReason,
    };
  });
  const manifest = {
    service: "stock-sync",
    kind: "macro-source-batch",
    version: args.jpLeg === undefined ? 1 : 2,
    captureContract: args.jpLeg === undefined ? "same-capture" : "JP same-day close archived before US close; same confirmed-date composite",
    jpLeg: args.jpLeg,
    key,
    runId,
    startedAt: new Date(args.startedAt).toISOString(),
    expectedDate: args.expectedDate,
    gate,
    draft: {
      charts: Object.fromEntries(
        MARKET_CONTEXT_CHART_SYMBOLS.map((s) => [s, args.draft.charts[s]])
      ),
      nikkeiVi: args.draft.nikkeiVi,
      nikkeiViDate: args.draft.nikkeiViDate,
    },
    attempts: attemptEntries,
  };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  files.push({
    filename: "macro-manifest.json",
    bytes: manifestBytes,
    contentType: "application/json",
  });

  const res = await recordPrimaryData({
    service: "stock-sync",
    key,
    source: args.jpLeg === undefined
      ? "macro-producer final-draft + same-generation raw (chart onRaw + VI HTML)"
      : "macro-producer split capture: archived same-date JP leg reference + US same-fetch raw",
    fetchedAt,
    metadata: {
      key,
      runId,
      startedAt: new Date(args.startedAt).toISOString(),
      gate,
      keyDates: {
        gspc: args.draft.charts["^GSPC"].date,
        n225: args.draft.charts["^N225"].date,
        vi: args.draft.nikkeiViDate,
      },
      jpLeg: args.jpLeg,
      attemptCount: args.attempts.length,
      fileCount: files.length,
    },
    files,
    force: false,
  });
  if (res.fileTooLarge) {
    throw new Error(`マクロ一次原本の保管が不完全 (fileTooLarge): ${key}`);
  }
  if (res.outcome !== "recorded" || res.manifestMatch !== "written") {
    throw new Error(
      `マクロ一次原本の保管が不完全 (outcome=${res.outcome} manifest=${res.manifestMatch}): ${key}`
    );
  }
  await verifyArchivedAttachments(res.pageId, files, "マクロ一次原本");
  return res.pageId;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
