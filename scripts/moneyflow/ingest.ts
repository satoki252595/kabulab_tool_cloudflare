import "dotenv/config";
/**
 * moneyflow (008・計画 notion-velvet-goose.md) の日次取込 CLI。
 *
 * 実行: npx tsx scripts/moneyflow/ingest.ts [--dry-run] [--only=jpx-sector-marketcap,jpx-short-selling,sector-turnover] [--as-of=YYYY-MM-DD]
 *
 * 必要 env (.env):
 *   NOTION_TOKEN / NOTION_STOCK_INFO_PAGE_ID (3 DB の親「株式情報」) /
 *   NOTION_ARCHIVE_PAGE_ID (一次データの親「一次データ保管」) (--dry-run 以外)
 *   WORKER_BASE_URL / CRON_SECRET (sector-turnover が Worker の内部読取
 *   エンドポイントを叩くため。D1 は Node から直接読めない — ADR-0001)
 *
 * 取得元 (今回実装分。信用残の日次化は TODO — docs/moneyflow.md 参照):
 *   - jpx-sector-marketcap: JPX 業種別時価総額 (月次PDF・プライムのみ)
 *   - jpx-short-selling: JPX 空売り業種別集計 (日次PDF取込 + 当月分の月次集計)
 *   - sector-turnover: 既存 D1 (swing_daily_ohlcv×core_stocks.sector) の
 *     週次売買代金・シェア・上昇/下落日売買代金 (Worker 内部エンドポイント経由)
 *
 * --dry-run: 取得・解析はするが Notion には一切書かず、JSON を標準出力へ出す。
 * --only=<source,...>: 指定した取得元だけ実行する。
 *
 * 月次資料 (jpx-sector-marketcap) の再取得方針: 平日 cron (週5回) に対し月次PDFは
 * 月1回しか更新されないため、毎回 JPX へ実体PDFを取りに行くと過剰アクセスになる。
 * 一覧ページの軽量GETで対象年月を先に特定し、`isArchived()` で当月分が既に
 * アーカイブ済みなら PDF 本体の GET はスキップする。ただし「アーカイブ済み」と
 * 「観測ログへの書込済み」は別概念として扱う (観測ログ書込がその後失敗しても
 * 次回以降ずっと欠落させない) — 既にアーカイブ済みの場合も Notion 側に保管済みの
 * PDF を再取得・再パースして観測ログの upsert を毎回試みる (JPX への再取得は
 * しない。upsertObservation は「期間|指標キー|区分」で冪等なので再実行しても安全)。
 */
import { fileURLToPath } from "node:url";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseScheduledAt, scheduledExecutionWindow } from "../../src/shared/scheduled-admission.js";
import { assertMoneyflowScheduledAt, installMoneyflowDeadline, moneyflowLaneSources, moneyflowScheduledWindow, qualifyMoneyflowPredecessor, type MoneyflowLane, type MoneyflowSummary } from "./lib/source-summary.js";
import { notionStats } from "../../src/shared/notion-archive/client.js";
import {
  ensureIndicatorDefsDb,
  ensureObservationsDb,
  ensureRunLogDb,
  isArchived,
  observationPeriodEnds,
  recordPrimaryData,
  recordRunLog,
  upsertIndicatorDef,
  upsertObservationBatch,
  type ObservationInput,
  type MoneyflowRunStatus,
} from "../../src/shared/notion-archive/index.js";
import { sharedEnv } from "../../src/shared/env.js";
import { lastJpxSessionOnOrBefore, marketClosure } from "../../src/shared/market-calendar.js";
import { rootCauseMessage } from "../../src/shared/errors.js";
import { NotionUnknownResultError } from "../../src/shared/notion-archive/client.js";
import { NotionConfigError } from "../../src/shared/notion-archive/env.js";
import { MONEYFLOW_INDICATORS } from "../../services/moneyflow/lib/indicators.js";
import {
  fetchSectorMarketCap,
  sectorMarketCapArchiveInput,
  sectorMarketCapKey,
  sectorMarketCapPeriodFromYearMonth,
  latestSectorMarketCapPdfUrl,
  parseSectorMarketCapText,
  type SectorMarketCapData,
} from "../../services/moneyflow/lib/jpx-sector-marketcap.js";
import {
  aggregateMonthlyShortSellingRatio,
  parseShortSellingSectorText,
  fetchShortSellingSector,
  missingShortSellingBusinessDays,
  shortSellingArchiveInput,
  shortSellingDateFromArchiveKey,
  type ShortSellingData,
} from "../../services/moneyflow/lib/jpx-short-selling.js";
import { isoWeekLabelOf, mostRecentMondayOf } from "../../services/moneyflow/lib/iso-week.js";
import type { IndicatorDefInput } from "../../src/shared/notion-archive/index.js";
import { extractPdfText } from "../../services/moneyflow/lib/pdf-text.js";
import {
  downloadArchivedFile,
  findArchivedRecordByKey,
  listArchivedRecordsByPrefix,
  requirePrimaryDataDbId,
  verifyArchivedAttachments,
  type ArchivedRecord,
} from "./lib/archived-files.js";
import { runSpec } from "./lib/run-spec.js";
import { MoneyflowNotYetPublishedError } from "../../services/moneyflow/lib/source-spec.js";
import { SPEC_SOURCES } from "./sources.js";

/** Phase 1 (R1 東証33業種) の取得元。個別の runner 関数で実装している。 */
export const PHASE1_SOURCES = ["jpx-sector-marketcap", "jpx-short-selling", "sector-turnover"] as const;
type Phase1Source = (typeof PHASE1_SOURCES)[number];

/** Phase 1 の各取得元が書く指標キー (指標定義の同期範囲を実行対象に絞るため)。 */
const PHASE1_INDICATOR_KEYS: Record<Phase1Source, readonly string[]> = {
  "jpx-sector-marketcap": ["sector_market_cap"],
  "jpx-short-selling": ["sector_short_selling_ratio"],
  "sector-turnover": ["sector_turnover", "sector_turnover_share", "sector_up_turnover", "sector_down_turnover"],
};

/** `--only=` に使える全取得元名 (Phase 1 + Phase 2〜5 の spec)。 */
export const SOURCES: readonly string[] = [...PHASE1_SOURCES, ...SPEC_SOURCES.map((s) => s.name)];

function isPhase1Source(name: string): name is Phase1Source {
  return (PHASE1_SOURCES as readonly string[]).includes(name);
}

/**
 * `--only=a,b` を解析する純関数。`sources` に含まれない値があれば throw する
 * (推測でその場をしのがない — ルール2)。未指定なら `sources` 全件を返す。
 * `--only=independent` はsector-turnoverを除いた既存取得元の予約グループ。
 */
export function parseOnlyArg(argv: readonly string[], sources: readonly string[]): string[] {
  const prefix = "--only=";
  if (argv.filter(x => x.startsWith(prefix)).length > 1) throw new Error("--onlyを重複指定できません");
  const a = argv.find((x) => x.startsWith(prefix));
  if (!a) return [...sources];
  const requested = a.slice(prefix.length).split(",").map((s) => s.trim());
  // 株式producerの成否に依存しない既存取得元だけを、同じ正本一覧から選ぶ。
  if (requested.length === 1 && requested[0] === "independent") {
    return sources.filter((source) => source !== "sector-turnover");
  }
  for (const r of requested) {
    if (!sources.includes(r)) {
      throw new Error(`--only: 不明な取得元です: ${r} (使える値: ${sources.join(", ")})`);
    }
  }
  if (new Set(requested).size !== requested.length) throw new Error("--onlyに重複取得元があります");
  return requested;
}

/**
 * 実行対象の取得元が使う指標定義を集める純関数 (Phase 1 + spec)。
 * 同じ指標キーが別定義で重複していたら throw する (観測ログの relation 先が
 * どちらの定義か曖昧になるため)。
 */
export function indicatorsForSources(selected: readonly string[]): IndicatorDefInput[] {
  const byKey = new Map<string, IndicatorDefInput>();
  const add = (ind: IndicatorDefInput, owner: string) => {
    const prev = byKey.get(ind.key);
    if (prev && JSON.stringify(prev) !== JSON.stringify(ind)) {
      throw new Error(`指標キー「${ind.key}」が複数の取得元で異なる定義になっています (${owner})`);
    }
    byKey.set(ind.key, ind);
  };
  for (const name of selected) {
    if (isPhase1Source(name)) {
      for (const k of PHASE1_INDICATOR_KEYS[name]) {
        const ind = MONEYFLOW_INDICATORS.find((i) => i.key === k);
        if (!ind) throw new Error(`Phase 1 の指標キー「${k}」が MONEYFLOW_INDICATORS にありません`);
        add(ind, name);
      }
      continue;
    }
    const spec = SPEC_SOURCES.find((s) => s.name === name);
    if (!spec) throw new Error(`取得元「${name}」の定義が見つかりません`);
    for (const ind of spec.indicators) add(ind, name);
  }
  return [...byKey.values()];
}

/** 成功/失敗件数から実行ステータスを分類する純関数。 */
export function classifyRunStatus(successCount: number, failedCount: number): MoneyflowRunStatus {
  if (failedCount === 0) return "完了";
  return successCount > 0 ? "一部失敗" : "失敗";
}

/**
 * `--as-of=YYYY-MM-DD` を解析する純関数。未指定なら null (呼出側が当日 UTC を使う)。
 * producer (stock-sync) の実 tradingDate を固定入力するための窓口 (#160)。
 * 形式・実在しない日付は throw する (推測でその場をしのがない — ルール2)。
 */
export function parseAsOfArg(argv: readonly string[]): string | null {
  const prefix = "--as-of=";
  const a = argv.find((x) => x.startsWith(prefix));
  if (!a) return null;
  const v = a.slice(prefix.length);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    throw new Error(`--as-of は YYYY-MM-DD 形式で指定してください: ${v}`);
  }
  const d = new Date(`${v}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    throw new Error(`--as-of に実在しない日付は指定できません: ${v}`);
  }
  return v;
}

/**
 * sector-turnover の要求範囲を as-of 日から決める純関数。
 * from=as-of 週の月曜・to=as-of・period=ISO 週ラベル (N225 session guard と
 * 同じ UTC 日付契約。midnight の today 再計算はしない)。
 */
export function sectorTurnoverRange(asOfYmd: string): { from: string; to: string; period: string } {
  const asOf = new Date(`${asOfYmd}T00:00:00.000Z`);
  return { from: mostRecentMondayOf(asOf), to: asOfYmd, period: isoWeekLabelOf(asOf) };
}

/** 書き漏れを見直す、as-of 週より前の週数。 */
const SECTOR_TURNOVER_RECHECK_WEEKS = 4;

/**
 * 見直す週の範囲を新しい順に返す純関数。to はその週の最後の JPX 営業日
 * (週を通して休場なら集計する日が無いので除く)。
 */
export function pastSectorTurnoverRanges(asOfYmd: string): Array<{ from: string; to: string; period: string }> {
  const day = (ymd: string, days: number) => new Date(Date.parse(`${ymd}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const { from: monday } = sectorTurnoverRange(asOfYmd);
  return Array.from({ length: SECTOR_TURNOVER_RECHECK_WEEKS }, (_, i) => day(monday, -7 * (i + 1))).flatMap((from) => {
    const session = lastJpxSessionOnOrBefore(day(from, 6));
    if (session === undefined) throw new Error(`sector-turnover: ${from} の週の JPX 営業日を確定できません`);
    return session.date < from ? [] : [sectorTurnoverRange(session.date)];
  });
}

const DRY_RUN = process.argv.includes("--dry-run");
const REQUESTED: readonly string[] = parseOnlyArg(process.argv, SOURCES);
function laneArg(): MoneyflowLane | undefined {
  const args = process.argv.filter(x => x.startsWith("--lane="));
  if (args.length === 0) return undefined;
  if (args.length !== 1 || (args[0] !== "--lane=non-yahoo" && args[0] !== "--lane=yahoo")) throw new Error("moneyflow laneが不正です");
  return args[0].slice(7) as MoneyflowLane;
}
const LANE = laneArg();
const ONLY: readonly string[] = LANE === undefined ? REQUESTED : moneyflowLaneSources(REQUESTED, SOURCES, LANE);
/** producer の実 tradingDate の固定入力 (--as-of)。未指定は当日 UTC (手動実行の既存挙動)。 */
const AS_OF: string | null = parseAsOfArg(process.argv);

type RunOutcome = MoneyflowSummary["outcomes"][number];

/** 指標キー→Notion ページ ID のキャッシュ (1 実行内で使い回す)。 */
const indicatorPageIds = new Map<string, string>();

/** 実行対象の取得元が使う指標だけを「資金フロー｜指標定義」へ同期する。 */
async function syncIndicatorCatalog(selected: readonly string[]): Promise<void> {
  const { dbId } = await ensureIndicatorDefsDb();
  for (const ind of indicatorsForSources(selected)) {
    const { pageId } = await upsertIndicatorDef(dbId, ind);
    indicatorPageIds.set(ind.key, pageId);
  }
}

function requireIndicatorPageId(key: string): string {
  const id = indicatorPageIds.get(key);
  if (!id) {
    throw new Error(`指標キー「${key}」の Notion ページ ID が見つかりません (syncIndicatorCatalog 未実行?)`);
  }
  return id;
}

function firstDayOfMonth(yyyyMm: string): string {
  return `${yyyyMm}-01`;
}

/** Notion に実体アップロード済みの PDF (1 ファイル) を取り直し、テキスト抽出する (JPX への再取得はしない)。 */
async function fetchArchivedPdfText(ref: ArchivedRecord, context: string): Promise<string> {
  const file = ref.files[0];
  if (!file || ref.files.length !== 1) {
    throw new Error(`${context}: ${ref.key} の保管ファイルが ${ref.files.length} 件です (PDF 1 件であるべき)`);
  }
  const bytes = await downloadArchivedFile(file, `${context} (${ref.key})`);
  return extractPdfText(bytes);
}

// ---------------------------------------------------------------------------
// jpx-sector-marketcap (月次)
// ---------------------------------------------------------------------------

/**
 * 月次PDFの本体取得をスキップした場合の実行ログ用メッセージ (純関数)。
 * 「アーカイブ済み」であって「観測ログ書込済み」ではない点に注意 — 呼び出し元は
 * この分岐でも Notion 保管済みファイルから観測ログの upsert を毎回試みる。
 */
export function sectorMarketCapSkipDetail(period: string): string {
  return `月次未更新のためPDF再取得なし (${period} は取得済み・Notion保管ファイルから観測ログを再送)`;
}

async function reparseArchivedSectorMarketCap(
  ref: ArchivedRecord
): Promise<Pick<SectorMarketCapData, "asOfDate" | "sectors" | "segments">> {
  const text = await fetchArchivedPdfText(ref, "reparseArchivedSectorMarketCap");
  return parseSectorMarketCapText(text);
}

async function runSectorMarketCap(): Promise<RunOutcome> {
  if (DRY_RUN) {
    const data = await fetchSectorMarketCap();
    console.info(JSON.stringify({ source: "jpx-sector-marketcap", dryRun: true, data }, null, 2));
    return { source: "jpx-sector-marketcap", ok: true, detail: `dry-run asOfDate=${data.asOfDate}` };
  }

  const { yearMonth } = await latestSectorMarketCapPdfUrl();
  const period = sectorMarketCapPeriodFromYearMonth(yearMonth);
  const key = sectorMarketCapKey(period);
  const alreadyArchived = await isArchived("moneyflow", key);

  let asOfDate: string;
  let sectors: SectorMarketCapData["sectors"];
  let primaryDataPageId: string;
  let detail: string;

  if (alreadyArchived) {
    // 月次未更新: JPX への PDF 本体の再取得はせず、Notion に実体保管済みの
    // PDF を取り直して観測ログを再送する (アーカイブ済み ≠ 観測ログ書込済み)。
    const primaryDbId = await requirePrimaryDataDbId("runSectorMarketCap");
    const ref = await findArchivedRecordByKey(primaryDbId, key);
    if (!ref) {
      throw new Error(
        `runSectorMarketCap: isArchived("${key}")=true なのにアーカイブ済みページが見つかりません (整合性エラー)`
      );
    }
    const parsed = await reparseArchivedSectorMarketCap(ref);
    asOfDate = parsed.asOfDate;
    sectors = parsed.sectors;
    primaryDataPageId = ref.pageId;
    detail = sectorMarketCapSkipDetail(period);
  } else {
    const data = await fetchSectorMarketCap();
    const input = sectorMarketCapArchiveInput(data);
    const archive = await recordPrimaryData(input);
    if (archive.fileTooLarge) {
      throw new Error(`[jpx-sector-marketcap] ${input.key} は file_too_large のため観測ログを書きません`);
    }
    await verifyArchivedAttachments(archive.pageId, "[jpx-sector-marketcap]", input.key, input.files);
    asOfDate = data.asOfDate;
    sectors = data.sectors;
    primaryDataPageId = archive.pageId;
    detail = `${data.sectors.length}業種を記録 (${period})`;
  }

  // アーカイブの成否とは無関係に、観測ログへは常に upsert を試みる
  // (upsertObservation は「期間|指標キー|区分」で冪等なので再実行しても安全・安価。
  // ここを archive の outcome で条件分岐すると、途中で失敗した月が Notion 側の
  // アーカイブ済み判定により以後ずっと欠落する — レビュー指摘の再発防止)。
  const { dbId: obsDbId } = await ensureObservationsDb();
  const indicatorPageId = requireIndicatorPageId("sector_market_cap");
  await upsertObservationBatch(obsDbId, sectors.map((row): ObservationInput => ({
    period,
    periodStart: firstDayOfMonth(period),
    periodEnd: asOfDate,
    indicatorKey: "sector_market_cap",
    indicatorPageId,
    category: row.sector,
    categoryKind: "業種",
    value: row.marketCapMillionYen * 1_000_000,
    unit: "円",
    changeFromPrev: null,
    approximate: true,
    measureKind: "実測",
    primaryDataPageId,
  })));
  return { source: "jpx-sector-marketcap", ok: true, detail };
}

// ---------------------------------------------------------------------------
// jpx-short-selling (日次archive + 当月の月次集計)
// ---------------------------------------------------------------------------

async function reparseArchivedShortSelling(
  ref: ArchivedRecord
): Promise<Omit<ShortSellingData, "pdfBytes" | "pdfUrl">> {
  const text = await fetchArchivedPdfText(ref, "reparseArchivedShortSelling");
  return parseShortSellingSectorText(text);
}

async function runShortSelling(): Promise<RunOutcome> {
  // sector-turnover と同じ窓口。未指定は当日 UTC。要求日の PDF が無ければ別日で埋めない。
  const requestedDate = AS_OF ?? new Date().toISOString().slice(0, 10);
  // 定時起動は平日の祝日・年末年始にも来るが、公式の休場日に JPX は日次を掲載しない。
  // 日付を指定した手動実行は、休場日の指定ミスに気づけるよう従来どおり取得して止める。
  const closure = AS_OF === null ? marketClosure("JPX", requestedDate) : null;
  if (closure !== null) {
    return { source: "jpx-short-selling", ok: true, detail: `${requestedDate} は休場 (${closure.reason}) のため日次の掲載なし` };
  }
  const data = await fetchShortSellingSector(requestedDate);
  if (DRY_RUN) {
    console.info(JSON.stringify({ source: "jpx-short-selling", dryRun: true, requestedDate, data }, null, 2));
    return { source: "jpx-short-selling", ok: true, detail: `dry-run date=${data.date}` };
  }

  const input = shortSellingArchiveInput(data);
  const archive = await recordPrimaryData(input);
  if (archive.fileTooLarge) {
    throw new Error(`[jpx-short-selling] ${input.key} は file_too_large のため観測ログを書きません`);
  }
  await verifyArchivedAttachments(archive.pageId, "[jpx-short-selling]", input.key, input.files);
  const archivedNote =
    archive.outcome === "skipped_existing" ? "既取得PDFを再利用" : "新規PDFを記録";

  // 月次は要求日の月の 1 日〜要求日。休場と公式 0 件は欠けにしない。
  // 営業日の保管が欠けていれば upsert せず失敗する（保管済みの日だけでは成功にしない）。
  if (data.officialZeroDates === undefined) {
    throw new Error("jpx-short-selling: 公式一覧の0件判定が無いため月次を書きません");
  }
  const month = data.date.slice(0, 7);
  const primaryDbId = await requirePrimaryDataDbId("runShortSelling");
  const files = await listArchivedRecordsByPrefix(primaryDbId, `jpx-short-selling-sector-${month}`);
  const storedDates = files.map((ref) => shortSellingDateFromArchiveKey(ref.key));
  if (!storedDates.includes(data.date)) storedDates.push(data.date);
  const missing = missingShortSellingBusinessDays({
    through: data.date,
    storedDates,
    officialZeroDates: data.officialZeroDates,
  });
  if (missing.length > 0) {
    throw new Error(
      `jpx-short-selling: ${month} の月次は ${data.date} 時点で営業日が欠けているため観測ログを書きません: ${missing.join(", ")}`
    );
  }
  const seen = new Set<string>();
  const dailyRows: Array<Omit<ShortSellingData, "pdfBytes" | "pdfUrl" | "officialZeroDates">> = [];
  for (const ref of files) {
    const date = shortSellingDateFromArchiveKey(ref.key);
    if (date > data.date) continue;
    if (seen.has(date)) throw new Error(`jpx-short-selling: 保管日 ${date} が重複しています`);
    seen.add(date);
    if (date === data.date) {
      dailyRows.push({ date: data.date, sectors: data.sectors, other: data.other });
      continue;
    }
    const parsed = await reparseArchivedShortSelling(ref);
    if (parsed.date !== date) {
      throw new Error(`jpx-short-selling: 保管キー ${ref.key} とPDF本文の日付 ${parsed.date} が一致しません`);
    }
    dailyRows.push(parsed);
  }
  if (!seen.has(data.date)) {
    dailyRows.push({ date: data.date, sectors: data.sectors, other: data.other });
  }
  const monthly = aggregateMonthlyShortSellingRatio(dailyRows);

  const { dbId: obsDbId } = await ensureObservationsDb();
  const indicatorPageId = requireIndicatorPageId("sector_short_selling_ratio");
  // 当月の売買代金合計が 0 の業種は比率が定義できない (null)。0 で埋めて
  // 書かず、行自体を書かない (取込ログの詳細に業種名を残す — ルール2)。
  const undefinedRatioSectors: string[] = [];
  const inputs: ObservationInput[] = [];
  for (const row of monthly.sectors) {
    if (row.shortRatio === null) {
      undefinedRatioSectors.push(row.sector);
      continue;
    }
    inputs.push({
      period: monthly.month,
      periodStart: firstDayOfMonth(monthly.month),
      periodEnd: data.date,
      indicatorKey: "sector_short_selling_ratio",
      indicatorPageId,
      category: row.sector,
      categoryKind: "業種",
      value: row.shortRatio,
      unit: "比率",
      changeFromPrev: null,
      approximate: true,
      measureKind: "実測",
      // 単一ファイルではなく当月の複数日次 PDF から加重平均した値のため、
      // 一次データへの relation は付けない (捏造して1件だけ選ばない — ルール2)。
      primaryDataPageId: null,
    });
  }
  await upsertObservationBatch(obsDbId, inputs);
  return {
    source: "jpx-short-selling",
    ok: true,
    detail:
      `日次 ${data.date} (${archivedNote})・月次 ${monthly.month} を ${dailyRows.length}日分で集計` +
      (undefinedRatioSectors.length > 0
        ? ` (売買代金0で比率を定義できず未記録: ${undefinedRatioSectors.join("・")})`
        : ""),
  };
}

// ---------------------------------------------------------------------------
// sector-turnover (週次・既存 D1 経由)
// ---------------------------------------------------------------------------

interface MoneyflowSectorApiRow {
  sector: string;
  turnover: number;
  /** 全業種の売買代金合計が 0 なら null (Worker 側 moneyflow-sector.ts)。 */
  turnoverShare: number | null;
  upTurnover: number;
  downTurnover: number;
  stockCount: number;
}
interface MoneyflowSectorApiResponse {
  from: string;
  to: string;
  sectors: MoneyflowSectorApiRow[];
  coverage: { date: string; universe: number; covered: number; asOfDayCovered: number };
}

async function fetchSectorTurnoverFromWorker(from: string, to: string): Promise<MoneyflowSectorApiResponse> {
  const base = sharedEnv.WORKER_BASE_URL();
  const secret = sharedEnv.CRON_SECRET();
  if (!secret) throw new Error("CRON_SECRET が設定されていません (.env)");
  const u = new URL(`${base.replace(/\/$/, "")}/api/ingest/moneyflow-sector`);
  u.searchParams.set("from", from);
  u.searchParams.set("to", to);
  const res = await fetch(u, { headers: { Authorization: `Bearer ${secret}` } });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`sector-turnover: Worker 呼び出し失敗 HTTP ${res.status} ${body}`);
  }
  return JSON.parse(body) as MoneyflowSectorApiResponse;
}

/**
 * 対象週の被覆率の下限 (%)。週内に一度も取引が無い銘柄 (売買停止・上場廃止
 * 直後等) は通常数銘柄規模のため、99% 未満は日次取込自体の不全とみなす。
 */
const MIN_WEEK_COVERAGE_PERCENT = 99;

/**
 * sector-turnover の結果を厳密検証する純関数 (strict actual source coverage/result gate)。
 * 要求範囲の echo 照合 + endpoint の対象週 coverage の被覆率照合
 * (対象日一致・母集団非空・週被覆率が下限以上) + 全業種の share 定義を要求し、
 * 部分週・未取込を 0 扱いで書かず失敗させる。被覆は週で測る: 無出来の日は
 * 日足行が無く寄与0が実態のため、as-of 日単日の全数一致は現実に成立しない
 * (旧条件では開始以来0件だった)。日次取込が週を通して失敗していれば
 * 週被覆は大きく崩れるため、部分週の検出は保たれる。
 */
export function verifySectorTurnoverResult(
  req: { from: string; to: string },
  result: MoneyflowSectorApiResponse
): Array<MoneyflowSectorApiRow & { turnoverShare: number }> {
  if (result.from !== req.from || result.to !== req.to) {
    throw new Error(
      `sector-turnover: 要求範囲と応答範囲が不一致です req=${req.from}〜${req.to} got=${result.from}〜${result.to}`
    );
  }
  const coverage = result.coverage;
  if (!coverage || coverage.date !== req.to) {
    throw new Error(
      `sector-turnover: as-of 日の coverage がありません req=${req.to} got=${coverage?.date ?? "なし"} (部分週の可能性があるため書きません)`
    );
  }
  if (!(coverage.universe > 0)) {
    throw new Error(
      `sector-turnover: 対象母集団が空です (universe=${coverage.universe}。証明にならないため書きません)`
    );
  }
  if (coverage.covered * 100 < coverage.universe * MIN_WEEK_COVERAGE_PERCENT) {
    const pct = ((coverage.covered / coverage.universe) * 100).toFixed(1);
    throw new Error(
      `sector-turnover: 対象週の日足カバレッジ不足 covered=${coverage.covered}/${coverage.universe} (${pct}% < ${MIN_WEEK_COVERAGE_PERCENT}%。部分週のため書きません)`
    );
  }
  // 全業種の売買代金合計が 0 (= D1 に対象週の日足がまだ無い等) ならシェアが
  // 定義できない。0% として書かず失敗させる (取込ログに残る — ルール2)。
  const zeroTotalError = () =>
    new Error(
      `sector-turnover: ${result.from}〜${result.to} の売買代金合計が 0 のためシェアを計算できません ` +
        `(業種数=${result.sectors.length}。D1 の日足が未取込の可能性)`
    );
  if (result.sectors.length === 0) throw zeroTotalError();
  return result.sectors.map((r) => {
    if (r.turnoverShare === null) throw zeroTotalError();
    return { ...r, turnoverShare: r.turnoverShare };
  });
}

/** 1 週分 (業種 × 4 指標) の観測行。書く順は業種ごとに 4 指標で、sector_down_turnover が最後。 */
function sectorTurnoverInputs(
  range: { from: string; to: string; period: string },
  rows: ReturnType<typeof verifySectorTurnoverResult>
): ObservationInput[] {
  const turnoverPageId = requireIndicatorPageId("sector_turnover");
  const sharePageId = requireIndicatorPageId("sector_turnover_share");
  const upPageId = requireIndicatorPageId("sector_up_turnover");
  const downPageId = requireIndicatorPageId("sector_down_turnover");

  return rows.flatMap((row): ObservationInput[] => {
    const common = {
      period: range.period,
      periodStart: range.from,
      periodEnd: range.to,
      category: row.sector,
      categoryKind: "業種" as const,
      changeFromPrev: null,
      approximate: true,
      measureKind: "実測" as const,
      primaryDataPageId: null,
    };
    return [{
      ...common,
      indicatorKey: "sector_turnover",
      indicatorPageId: turnoverPageId,
      value: row.turnover,
      unit: "円",
    }, {
      ...common,
      indicatorKey: "sector_turnover_share",
      indicatorPageId: sharePageId,
      value: row.turnoverShare,
      unit: "比率",
    }, {
      ...common,
      indicatorKey: "sector_up_turnover",
      indicatorPageId: upPageId,
      value: row.upTurnover,
      unit: "円",
    }, {
      ...common,
      indicatorKey: "sector_down_turnover",
      indicatorPageId: downPageId,
      value: row.downTurnover,
      unit: "円",
    }];
  });
}

/**
 * as-of 週を書き、続けて前の 4 週のうち書き終わっていない週を埋める。週の途中や最終日に
 * 動かなかった回があっても、翌週までの回が拾う。
 *
 * 書き終わった週 (最後に書く指標が全業種とも、その週の最終営業日までの集計になっている)
 * は計算し直さない。母集団は現在上場している銘柄なので、後から計算し直すと、その後に
 * 上場廃止になった銘柄の売買代金が過去の週から消えてしまう。
 */
async function runSectorTurnover(): Promise<RunOutcome> {
  // as-of 固定入力があればそれを使い、無ければ当日 UTC (手動実行の既存挙動)。
  // 連鎖実行では producer の実 tradingDate が入る。midnight の today 再計算はしない。
  const asOf = AS_OF ?? new Date().toISOString().slice(0, 10);
  const range = sectorTurnoverRange(asOf);
  const asOfProvenance = AS_OF === null ? "today(UTC)" : "fixed";
  const result = await fetchSectorTurnoverFromWorker(range.from, range.to);

  // dry-run も保存前と同じ検証を先に通す。不合格は成功にしない。
  const rows = verifySectorTurnoverResult(range, result);

  if (DRY_RUN) {
    console.info(JSON.stringify({ source: "sector-turnover", dryRun: true, asOf, asOfProvenance, result }, null, 2));
    return { source: "sector-turnover", ok: true, detail: `dry-run ${range.from}〜${range.to} (asOf=${asOf} ${asOfProvenance})` };
  }

  const { dbId: obsDbId } = await ensureObservationsDb();
  await upsertObservationBatch(obsDbId, sectorTurnoverInputs(range, rows));

  const filled: string[] = [];
  for (const past of pastSectorTurnoverRanges(asOf)) {
    const pastRows = verifySectorTurnoverResult(past, await fetchSectorTurnoverFromWorker(past.from, past.to));
    const ends = await observationPeriodEnds(obsDbId, `${past.period}|sector_down_turnover|`);
    if (pastRows.every((row) => ends.get(row.sector) === past.to)) continue;
    await upsertObservationBatch(obsDbId, sectorTurnoverInputs(past, pastRows));
    filled.push(past.period);
  }
  return {
    source: "sector-turnover",
    ok: true,
    detail: `${result.sectors.length}業種 × 4指標を記録 (${range.period}, ${result.from}〜${result.to}, asOf=${asOf} ${asOfProvenance}, 週カバレッジ ${result.coverage.covered}/${result.coverage.universe}・asOf日 ${result.coverage.asOfDayCovered})` +
      (filled.length === 0 ? "" : `・埋めた過去の週 ${filled.join(", ")}`),
  };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const RUNNERS: Record<Phase1Source, () => Promise<RunOutcome>> = {
  "jpx-sector-marketcap": runSectorMarketCap,
  "jpx-short-selling": runShortSelling,
  "sector-turnover": runSectorTurnover,
};

async function runSource(source: string, now: Date, deadlineMs?: number): Promise<RunOutcome> {
  if (isPhase1Source(source)) return RUNNERS[source]();
  const spec = SPEC_SOURCES.find((s) => s.name === source);
  if (!spec) throw new Error(`取得元「${source}」の定義が見つかりません`);
  const detail = await runSpec(spec, { dryRun: DRY_RUN, now, indicatorPageId: requireIndicatorPageId,
    ...(deadlineMs === undefined ? {} : { deadlineMs }) });
  return { source, ok: true, detail };
}

/** 実行結果を「資金フロー｜取込ログ」へ 1 行記録し、失敗件数を返す。 */
async function writeRunLog(
  only: readonly string[],
  outcomes: readonly RunOutcome[],
  failures: readonly string[]
): Promise<number> {
  const successCount = outcomes.filter((o) => o.ok).length;
  const failedCount = outcomes.filter((o) => !o.ok).length;
  const status = classifyRunStatus(successCount, failedCount);

  const { dbId: runLogDbId } = await ensureRunLogDb();
  await recordRunLog(runLogDbId, {
    runAt: new Date().toISOString(),
    status,
    sources: only.join(","),
    successCount,
    failedCount,
    runUrl: sharedEnv.GITHUB_RUN_URL() ?? null,
    reason: failures.length > 0 ? failures.join(" / ") : null,
  });
  return failedCount;
}

export async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  const scheduledArgs = process.argv.filter(x => x.startsWith("--scheduled-date="));
  const scheduledDate = scheduledArgs[0]?.slice(17);
  if (scheduledArgs.length > 1 || (scheduledDate !== undefined && (LANE === undefined || DRY_RUN || !process.argv.includes("--only=independent")))) {
    throw new Error("moneyflow予定日は通常independent分割専用です");
  }
  if (scheduledDate !== undefined) {
    const atArgs = process.argv.filter(x => x.startsWith("--scheduled-at="));
    if (atArgs.length !== 1) throw new Error("scheduled_atが無いかUTC時刻として不正です");
    const scheduledMs = parseScheduledAt(atArgs[0].slice("--scheduled-at=".length));
    if (new Date(scheduledMs).toISOString().slice(0, 10) !== scheduledDate) throw new Error("scheduled_atの日付が予定日と一致しません");
    if (scheduledMs > Date.now()) throw new Error("予定時刻が未来です");
    assertMoneyflowScheduledAt(scheduledDate, scheduledMs);
    moneyflowScheduledWindow(scheduledDate, Date.now());
  }
  const summaryArgs = process.argv.filter(x => x.startsWith("--summary="));
  const summaryPath = summaryArgs[0]?.slice(10);
  const runId = `${sharedEnv.GITHUB_RUN_ID()}.${sharedEnv.GITHUB_RUN_ATTEMPT()}`;
  if (summaryArgs.length > 1 || (LANE === undefined) !== (summaryPath === undefined) ||
      (LANE !== undefined && (!summaryPath || !/^[1-9]\d*\.[1-9]\d*$/.test(runId)))) {
    throw new Error("分割moneyflowにはlane/summary/同Actions run IDが必要です");
  }
  const predecessorArgs = process.argv.filter(x => x.startsWith("--predecessor-summary="));
  if (predecessorArgs.length > 1 || (predecessorArgs.length > 0 && LANE !== "yahoo")) throw new Error("moneyflow predecessorはYahoo lane専用です");
  if (scheduledDate !== undefined && LANE === "yahoo" && predecessorArgs.length !== 1) throw new Error("定時Yahoo laneには同runの閉鎖済みpredecessorが必要です");
  if (predecessorArgs.length === 1) qualifyMoneyflowPredecessor({
    summary: JSON.parse(readFileSync(predecessorArgs[0].slice(22), "utf8")), requested: REQUESTED, all: SOURCES,
    runId, plannedDate: scheduledDate, nowMs: Date.now(), dryRun: DRY_RUN,
  });
  const execution = scheduledDate === undefined ? undefined : scheduledExecutionWindow(
    moneyflowScheduledWindow(scheduledDate, Date.now()).cutoff, Date.now(), sharedEnv.BATCH_JOB_STARTED_AT(), 120, 10);
  const restore = scheduledDate === undefined ? undefined : installMoneyflowDeadline(scheduledDate, execution?.deadline);
  try {
  const saveSummary = (outcomes: readonly RunOutcome[]) => {
    if (summaryPath === undefined || LANE === undefined) return;
    if (scheduledDate !== undefined) moneyflowScheduledWindow(scheduledDate, Date.now());
    const summary: MoneyflowSummary = { version: 1, runId, lane: LANE, requestedSources: REQUESTED,
      only: ONLY, dryRun: DRY_RUN, startedAt, finishedAt: new Date().toISOString(), outcomes, notion: notionStats() };
    mkdirSync(dirname(summaryPath), { recursive: true });
    writeFileSync(summaryPath, JSON.stringify(summary), { flag: "wx", mode: 0o600, flush: true });
    const output = sharedEnv.GITHUB_OUTPUT();
    if (LANE === "non-yahoo" && output !== undefined) appendFileSync(output, "summary_closed=true\n");
  };
  if (ONLY.length === 0) { saveSummary([]); return; }
  if (!DRY_RUN) {
    try {
      await syncIndicatorCatalog(ONLY);
    } catch (error) {
      // 結果不明や設定不備は取込ログも追加送信せず、共有のSTOP型を保つ。
      if (error instanceof NotionUnknownResultError || error instanceof NotionConfigError) throw error;
      // 指標カタログの同期失敗は全取得元の失敗として取込ログへ記録する。
      // ここで記録せず落ちると、DB だけ作って 0 行の無痕跡状態になり、
      // 後の調査で「未実行」と「失敗」の区別が付かなくなる。
      const message = rootCauseMessage(error);
      console.error(`[moneyflow:indicator-catalog] エラー: ${message}`);
      const outcomes = [{ source: "indicator-catalog", ok: false, detail: message }];
      await writeRunLog(ONLY, outcomes, [`indicator-catalog: ${message}`]);
      process.exitCode = 1;
      return;
    }
  }

  const now = new Date();
  const outcomes: RunOutcome[] = [];
  const failures: string[] = [];
  for (const source of ONLY) {
    if (scheduledDate !== undefined) moneyflowScheduledWindow(scheduledDate, Date.now());
    if (execution !== undefined && Date.now() >= execution.sourceDeadline) throw new Error("moneyflowの新規source受付期限です（未完・閉鎖済summaryなし）");
    try {
      outcomes.push(await runSource(source, now, execution?.sourceDeadline));
    } catch (error) {
      // 結果不明や設定不備では、後続sourceの取得・書込も止める。
      if (error instanceof NotionUnknownResultError || error instanceof NotionConfigError) throw error;
      const message = rootCauseMessage(error);
      if (error instanceof MoneyflowNotYetPublishedError) {
        console.warn(`[moneyflow:${source}] not_yet_published ${error.reason.period}: ${message}`);
        outcomes.push({ source, ok: false, detail: message, reason: error.reason });
      } else {
        console.error(`[moneyflow:${source}] エラー: ${message}`);
        outcomes.push({ source, ok: false, detail: message });
      }
      failures.push(`${source}: ${message}`);
    }
  }

  console.info(JSON.stringify({ dryRun: DRY_RUN, only: ONLY, outcomes,
    successSources: outcomes.filter(o => o.ok).length,
    notYetPublishedSources: outcomes.filter(o => o.reason?.code === "not_yet_published").length,
    failedSources: outcomes.filter(o => !o.ok && o.reason === undefined).length,
    complete: outcomes.every(o => o.ok),
  }, null, 2));

  if (DRY_RUN) {
    saveSummary(outcomes);
    if (failures.length > 0) process.exitCode = 1;
    return;
  }

  const failedCount = await writeRunLog(ONLY, outcomes, failures);
  saveSummary(outcomes);
  if (failedCount > 0) process.exitCode = 1;
  } finally { restore?.(); }
}

// CLI として直接実行された場合のみ main() を走らせる (import だけでは走らない —
// テストがこのモジュールを安全に import できるようにするためのガード)。
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error("[moneyflow] 致命的エラー:", e);
    process.exit(1);
  });
}
