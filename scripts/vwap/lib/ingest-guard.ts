import { isIntraSourceStatus, type IntraSourceStatus } from "../../../src/shared/vwap/proof.js";
/**
 * VWAP 取込の保存前妥当性 + run 粒度バッチ保管の入力 builder (純関数)。
 *
 * - findInvalidBars: R2 PUT 前の invalid-price STOP 判定。壊れた実値
 *   (非有限・非正・出来高負・高安逆転) を欠落と混ぜず数える。呼び出し側は
 *   invalid 行ありの銘柄を書かず invalid 計数へ回す (黙って落とさない)。
 * - buildIngestSummary: run 粒度のバッチ保管入力。per-stock 鏡像は作らない
 *   (CLAUDE 高頻度ポーリング則)。summary JSON 自体を 1 ファイル添付する。
 */
import { createHash } from "node:crypto";
import { NotionUnknownResultError } from "../../../src/shared/notion-archive/client.js";
import { NotionConfigError } from "../../../src/shared/notion-archive/env.js";
import { appendFileSync, chmodSync, closeSync, fsyncSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { Bar5m, DailyFetchProof, DailyResult, YahooRawCapture } from "../../../src/shared/yahoo/client.js";
import { isDailyFetchProof, isRetainedHistory, isStrictIsoUtc, jstDateSec, type RetainedHistory } from "../../../src/shared/vwap/proof.js";
import { assertCorporateEventsShape, assertEventSourceProof, corporateEventPins, corporateSplitProjection, priceSnapshotJson,
  type CorporateEvents } from "../../../src/shared/yahoo/corporate-events.js";
import type { DailyBar } from "../../../src/shared/yahoo/client.js";
import type { IntraRecoveryProof, IntraRecoveryWindow } from "./intra-recovery.js";
import type { PricePutReadback } from "./r2.js";

export type PricedBar = {
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  /** 日足のみ。使用/保存する adj の実値も検査する (5m には無い)。 */
  adj?: number | null;
};

export type InvalidBar = { index: number; reasons: string[] };

export function findInvalidBars(bars: readonly PricedBar[]): InvalidBar[] {
  const out: InvalidBar[] = [];
  bars.forEach((b, index) => {
    const reasons: string[] = [];
    for (const k of ["o", "h", "l", "c"] as const) {
      const v = b[k];
      if (!Number.isFinite(v)) reasons.push(`${k}:non-finite`);
      else if (v <= 0) reasons.push(`${k}:non-positive`);
    }
    if (!Number.isFinite(b.v)) reasons.push("v:non-finite");
    else if (b.v < 0) reasons.push("v:negative");
    // 高安逆転のみ見る。終値の高安レンジ外は checkBarSelf と同じく正当
    // (Yahoo の丸め・取引時間差。7112 の high 700/low 698/close 697 例)。
    if (Number.isFinite(b.h) && Number.isFinite(b.l) && b.h < b.l) {
      reasons.push("range:inverted");
    }
    // adj: 実在値の非有限・非正を検査する。欠落 null は c 代用の対象で
    // あり異常ではないが、保存直前の整形済みバーに null が残るのは異常。
    if (b.adj !== undefined) {
      if (b.adj === null) reasons.push("adj:missing");
      else if (!Number.isFinite(b.adj)) reasons.push("adj:non-finite");
      else if (b.adj <= 0) reasons.push("adj:non-positive");
    }
    if (reasons.length > 0) out.push({ index, reasons });
  });
  return out;
}

/**
 * 銘柄ごとの取得失敗 (errors) を成功扱いにする上限の割合。stock-sync の L-57 と同じ 1%。
 * 上場廃止・取得元の欠損・新規上場直後の保留などで、全銘柄の run では毎晩数十件の
 * 失敗が出る。それで run 全体を失敗にすると、保存できた残り 99% まで「失敗」と通知され、
 * 本当に止まった夜と見分けがつかない。失敗した銘柄は summary の outcomes と保留台帳に
 * 残し、workflow が件数を Issue へコメントする (成功扱いでも失敗の trace は消さない)。
 */
export const TOLERATED_ERROR_RATE = 0.01;

type ExitCounts = {
  aborted: boolean;
  fatalUnknown: boolean;
  errors: number;
  invalid: number;
  rateLimited: number;
  /** この run の対象銘柄数。割合の分母。 */
  totalCodes: number;
};

/**
 * 成功扱いにした取得失敗の件数。許容しない run (中断・R2 fault・不正 bar・rate-limit・
 * 1% 超) と失敗 0 件は 0。
 */
export function toleratedErrorCount(counts: ExitCounts): number {
  if (!Number.isInteger(counts.totalCodes) || counts.totalCodes < 0) {
    throw new Error(`totalCodes が不正です: ${counts.totalCodes}`);
  }
  if (counts.aborted || counts.fatalUnknown) return 0;
  if (counts.invalid > 0 || counts.rateLimited > 0) return 0;
  if (counts.errors <= 0) return 0;
  return counts.errors / counts.totalCodes <= TOLERATED_ERROR_RATE ? counts.errors : 0;
}

/**
 * 取込 run の終了コード。aborted / fatalUnknown (R2 PUT unknown/rejected・R2 GET
 * fault) は 2。ワークフローは exit 2 で後続 intra を走らせない。
 * invalid (不正 bar) と rateLimited (単発でも) は 1。
 * errors は対象銘柄数の 1% 以下なら 0 (成功扱い、件数は toleratedErrorCount で別に出す)、
 * 超えれば 1。対象が少ない手動の取り直し (例: 2 銘柄中 1 件) は 1% に届かないので 1 のまま。
 */
export function resolveExitCode(counts: ExitCounts): 0 | 1 | 2 {
  if (counts.aborted || counts.fatalUnknown) return 2;
  if (counts.invalid > 0 || counts.rateLimited > 0) return 1;
  if (counts.errors > 0 && toleratedErrorCount(counts) === 0) return 1;
  return 0;
}

/**
 * 成功扱いにした取得失敗があれば、件数をログと GITHUB_OUTPUT (`tolerated_<kind>`) へ出す。
 * workflow はこの出力を見て Issue へコメントする。
 */
export function reportToleratedErrors(
  kind: "daily" | "intra",
  tolerated: number,
  totalCodes: number,
  githubOutput: () => string | undefined,
): void {
  if (tolerated === 0) return;
  console.info(JSON.stringify({ toleratedErrors: { kind, count: tolerated, totalCodes, rate: TOLERATED_ERROR_RATE } }));
  // 環境変数は件数があるときだけ読む (許容内失敗の無い run は GITHUB_OUTPUT に触れない)。
  const out = githubOutput();
  if (out !== undefined) appendFileSync(out, `tolerated_${kind}=${tolerated}\n`);
}

/** ログ文面の sanitizer。URL・secret 代入値を落とす。 */
export function sanitizeLogText(s: string): string {
  return s
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/secret\s*=\s*\S+/gi, "secret=<redacted>");
}

export type ArchiveResult = { code: 0 | 2; reason: string | null };

/**
 * run 粒度バッチ保管の実行 + 終了コード解決。recorded 以外・fileTooLarge・
 * 例外はすべて 2 (fatal)。呼び出し側は exit 2 で後続を止める。
 * ワークフローは daily の exit 2 で intra を走らせない。
 * 失敗理由は sanitized で reason に載せ、呼び出し側が receipt ログへ出す。
 * source archive の証拠を握り潰さない。
 */
export async function archiveSummaryOrFatal(
  record: () => Promise<{ outcome: string; fileTooLarge: boolean }>,
  previousError?: unknown
): Promise<ArchiveResult> {
  // 原本書込が未確定、またはNotion設定/読取形状が不正なら、新summaryを送らない。
  // callerのlocal原文を保持し、既知市場品質エラー/R2unknownの正常保管は維持する。
  if (previousError instanceof NotionUnknownResultError || previousError instanceof NotionConfigError) {
    const name = previousError instanceof NotionUnknownResultError ? "NotionUnknownResultError" : "NotionConfigError";
    return { code: 2, reason: `previous:${name} (local summary retained; no new Notion write)` };
  }
  let r: { outcome: string; fileTooLarge: boolean };
  try {
    r = await record();
  } catch (e) {
    const name = e instanceof Error ? e.name : typeof e;
    const msg = e instanceof Error ? e.message : String(e);
    return { code: 2, reason: `exception:${name}: ${sanitizeLogText(msg).slice(0, 200)}` };
  }
  if (r.fileTooLarge) return { code: 2, reason: `fileTooLarge outcome=${r.outcome}` };
  if (r.outcome !== "recorded") return { code: 2, reason: `outcome=${r.outcome}` };
  return { code: 0, reason: null };
}

/**
 * 実行母集団の pin。sorted 結合の SHA256 + 件数。summary が「何を回したか」
 * を証明する (financial 値なし)。
 */
export function universePin(codes: readonly string[]): { size: number; sha256: string } {
  const sorted = [...codes].sort();
  return {
    size: sorted.length,
    sha256: createHash("sha256").update(sorted.join("\n"), "utf8").digest("hex"),
  };
}

/** PUT body の pin。何を書いたかの証跡 (financial 値なし)。 */
export function bodyPin(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

export type SavedDaily = {
  code: string;
  bars: Array<Record<string, unknown>>;
  splits: Array<Record<string, unknown>>;
  /** この fetch の provenance (legacy object には無い。ある場合は形状 strict)。 */
  proof?: DailyFetchProof;
  corporateEvents?: CorporateEvents;
  /** 配信元が返さなくなった古い日足を引き継いだときだけ持つ。 */
  retainedHistory?: RetainedHistory;
  /** 同じ明示range/対象日の再開専用。session確定と全raw行の分類を証明。 */
  completedFetch?: CompletedDailyFetch;
};

export type CompletedDailyFetch = {
  from: string; to: string;
  regularStart: number; regularEnd: number; regularMarketTime: number;
  bars: number; rawSha: string; priceSnapshotSha256: string;
  /** 価格を作らず、内側の過去OHLCV全欄NULLを原timestampのまま区別する。 */
  rawRows?: { version: "historical-null-ohlcv-v1"; count: number; nullTimestamps: number[] };
  /** 照合済み独立benchmark。最終約定時刻を閉場時刻と混同しない。 */
  sessionReference?: DailySessionReference;
  /** 実原本の無約定末尾。価格/quote日のbar timestampも推測せず保持する。 */
  noTrade?: { regularMarketPrice: number; quoteBarTimestamp: number };
};
/** observedAtは実原本の観測完了clock。HTTP受領精度の読み替えはしない。 */
export type DailySessionReference = { date: string; observedAt: string; rawSha: string };

/**
 * 当日未開始の period と、実観測日より前の源日を区別する。過去の閉場時刻は作らない。
 *
 * 前提「D+1 の寄り付き前なら D は確定済み」（date < observationDay かつ observed < start）は
 * INC-20261008 の実測と合わない。^N225 の D バー close は D 23:30 JST では値があり、
 * D+1 00:15・02:15・06:15・09:45 JST でも null のままだった（D=2026-10-08 の原文）。
 * 寄り前であることを確定の証明にはしない。この関数の戻り条件は緩めない。
 */
export function isBeforeOpenHistoricalSession(
  start: number, end: number, marketTime: number, date: string, observedAt: string
): boolean {
  if (!isStrictIsoUtc(observedAt) || !isCalendarDate(date) ||
      ![start, end, marketTime].every((t) => Number.isSafeInteger(t) && t > 0) || start >= end) return false;
  const observed = Date.parse(observedAt) / 1000, observationDay = jstDateSec(observed);
  return jstDateSec(start) === observationDay && jstDateSec(end) === observationDay &&
    date < observationDay && jstDateSec(marketTime) === date && marketTime <= observed && observed < start;
}

/** 最新約定日の実barと、その後の全v0/flat実barが同じ価格を持つ場合だけ。 */
function noTradeTailMatches(
  bars: readonly DailyBar[], marketTime: number, to: string, evidence: CompletedDailyFetch["noTrade"]
): boolean {
  if (evidence === undefined || evidence === null || typeof evidence !== "object" ||
      !Number.isFinite(evidence.regularMarketPrice) || evidence.regularMarketPrice <= 0 ||
      !Number.isSafeInteger(evidence.quoteBarTimestamp) || evidence.quoteBarTimestamp <= 0 ||
      evidence.quoteBarTimestamp > marketTime) return false;
  const quoteDay = jstDateSec(marketTime), price = evidence.regularMarketPrice;
  if (quoteDay >= to || jstDateSec(evidence.quoteBarTimestamp) !== quoteDay) return false;
  const quoted = bars.filter((b) => b.date === quoteDay);
  const tail = bars.filter((b) => b.date > quoteDay);
  return quoted.length === 1 && quoted[0].v > 0 && quoted[0].c === price &&
    tail.length > 0 && tail[tail.length - 1].date === to &&
    tail.every((b) => b.v === 0 && b.o === price && b.h === price && b.l === price && b.c === price);
}

/** 原本を再取得せず、取得済み同一応答からだけ再開証跡を作る。歴史全体の完全性は主張しない。 */
export function completedDailyFetch(
  fresh: DailyResult, capture: YahooRawCapture | undefined, range: { from: string; to: string },
  sessionReference?: DailySessionReference
): CompletedDailyFetch | null {
  if (fresh.corporateEvents === undefined) return null; // legacy callerは証跡不足。
  if (capture === undefined || capture.status !== 200 || capture.symbol !== fresh.proof.symbol ||
      capture.receivedAt !== fresh.proof.observedAt ||
      createHash("sha256").update(capture.bytes).digest("hex") !== fresh.proof.rawSha) {
    throw new Error("daily completion: 同一取得原本の証跡不一致");
  }
  const raw = JSON.parse(new TextDecoder().decode(capture.bytes)) as {
    chart?: { result?: Array<{ meta?: { symbol?: unknown; range?: unknown; dataGranularity?: unknown;
      exchangeTimezoneName?: unknown; regularMarketTime?: unknown;
      regularMarketPrice?: unknown; currentTradingPeriod?: { regular?: { start?: unknown; end?: unknown } } };
      timestamp?: unknown; indicators?: { quote?: Array<{ open?: number[]; high?: number[]; low?: number[];
        close?: number[]; volume?: number[] }> } }> };
  };
  const result = raw.chart?.result?.[0], meta = result?.meta;
  const start = meta?.currentTradingPeriod?.regular?.start;
  const end = meta?.currentTradingPeriod?.regular?.end, marketTime = meta?.regularMarketTime;
  const ts = result?.timestamp;
  if (meta?.symbol !== fresh.proof.symbol || meta?.range !== "10y" || meta?.dataGranularity !== "1d" ||
      meta?.exchangeTimezoneName !== "Asia/Tokyo" || !Array.isArray(ts) ||
      ![start, end, marketTime].every((v) => typeof v === "number" && Number.isSafeInteger(v) && v > 0)) return null;
  if (ts.some((t, i) => typeof t !== "number" || !Number.isSafeInteger(t) || t <= 0 ||
      (i > 0 && ts[i - 1] >= t)) ||
      ts[0] !== fresh.proof.firstTs || ts[ts.length - 1] !== fresh.proof.lastTs) return null;
  let rawRows: CompletedDailyFetch["rawRows"];
  if (ts.length === fresh.bars.length) {
    // legacyの全行採用証跡は従来条件のまま。
    if (ts.some((t, i) => jstDateSec(t) !== fresh.bars[i].date)) return null;
  } else {
    const quote = result?.indicators?.quote?.[0];
    const keys = ["open", "high", "low", "close", "volume"] as const;
    if (quote === undefined || keys.some(k => !Array.isArray(quote[k]) || quote[k]!.length !== ts.length)) return null;
    const nullTimestamps: number[] = [];
    let adopted = 0;
    for (let i = 0; i < ts.length; i++) {
      const values = keys.map(k => quote[k]![i]), timestamp = ts[i] as number, date = jstDateSec(timestamp);
      if (values.every(v => v === null)) {
        // 部分NULL/当日NULL/端点NULLは救済しない。無約定や価格へ読み替えない。
        if (i === 0 || i === ts.length - 1 || date >= range.to) return null;
        nullTimestamps.push(timestamp);
      } else {
        const bar = fresh.bars[adopted++];
        if (values.some(v => typeof v !== "number" || !Number.isFinite(v)) || bar?.date !== date ||
            [bar.o, bar.h, bar.l, bar.c, bar.v].some((v, n) => v !== (n === 4 ? values[n] : +values[n]!.toFixed(2)))) return null;
      }
    }
    if (adopted !== fresh.bars.length || nullTimestamps.length === 0) return null;
    rawRows = { version: "historical-null-ohlcv-v1", count: ts.length, nullTimestamps };
  }
  const proof: CompletedDailyFetch = { ...range, regularStart: start as number, regularEnd: end as number,
    regularMarketTime: marketTime as number, bars: fresh.bars.length, rawSha: fresh.proof.rawSha,
    priceSnapshotSha256: bodyPin(priceSnapshotJson(fresh.bars)),
    ...(rawRows === undefined ? {} : { rawRows }),
    ...(sessionReference === undefined ? {} : { sessionReference: { ...sessionReference } }) };
  // 元rawで検査する。丸め後にflatに見えた行を証明へ昇格しない。
  if (sessionReference !== undefined && typeof meta.regularMarketPrice === "number") {
    const quote = result?.indicators?.quote?.[0];
    const quoteIndex = ts.findIndex((t) => typeof t === "number" && jstDateSec(t) === jstDateSec(marketTime as number));
    if (quote !== undefined && quoteIndex >= 0 && Number.isSafeInteger(ts[quoteIndex])) {
      const noTrade = { regularMarketPrice: meta.regularMarketPrice, quoteBarTimestamp: ts[quoteIndex] as number };
      const rawBars = ts.map((t, i) => ({ date: jstDateSec(t), o: quote.open?.[i], h: quote.high?.[i],
        l: quote.low?.[i], c: quote.close?.[i], v: quote.volume?.[i] })) as DailyBar[];
      if (noTradeTailMatches(rawBars, marketTime as number, range.to, noTrade)) proof.noTrade = noTrade;
    }
  }
  const saved: SavedDaily = { code: fresh.proof.symbol.replace(/\.T$/, ""), ...fresh,
    bars: fresh.bars.map((b) => ({ ...b })), completedFetch: proof };
  if (!hasCompletedDailyFetch(saved, range)) return null;
  return proof;
}

/** wall clock/mtimeだけではskipしない。同じ明示対象日と確定session/採用bars/NULL会計/SHAを検査する。 */
export function hasCompletedDailyFetch(saved: SavedDaily, range: { from: string; to: string }): boolean {
  const c = saved.completedFetch, p = saved.proof;
  if (c === undefined || !isDailyFetchProof(p) || saved.corporateEvents === undefined) return false;
  if (c.from !== range.from || c.to !== range.to || !isCalendarDate(c.from) || !isCalendarDate(c.to) ||
      p.requestedRange !== "10y" || p.symbol !== `${saved.code}.T` || c.rawSha !== p.rawSha ||
      !Number.isSafeInteger(c.bars) || c.bars <= 0 || c.bars !== saved.bars.length ||
      ![c.regularStart, c.regularEnd, c.regularMarketTime].every((t) => Number.isSafeInteger(t) && t > 0) ||
      c.regularStart >= c.regularEnd ||
      Date.parse(p.observedAt) / 1000 < c.regularMarketTime || p.firstTs === null || p.lastTs === null ||
      c.priceSnapshotSha256 !== bodyPin(priceSnapshotJson(saved.bars as unknown as DailyBar[])) ||
      c.priceSnapshotSha256 !== saved.corporateEvents.source.priceSnapshotSha256) return false;
  const noTrade = c.noTrade !== undefined;
  if (noTrade ? !noTradeTailMatches(saved.bars as unknown as DailyBar[], c.regularMarketTime, range.to, c.noTrade) ||
      c.noTrade!.quoteBarTimestamp < p.firstTs || c.noTrade!.quoteBarTimestamp > p.lastTs :
      jstDateSec(c.regularMarketTime) !== range.to || c.regularMarketTime < p.lastTs) return false;
  const samePeriod = jstDateSec(c.regularStart) === range.to && jstDateSec(c.regularEnd) === range.to;
  const sameSession = samePeriod &&
    c.regularMarketTime >= c.regularStart;
  const reference = c.sessionReference;
  if (reference === undefined) {
    if (noTrade || !sameSession || c.regularMarketTime < c.regularEnd) return false; // legacy証拠だけでは従来条件を維持。
  } else if (reference === null || reference.date !== range.to || !isStrictIsoUtc(reference.observedAt) ||
      typeof reference.rawSha !== "string" || !/^[0-9a-f]{64}$/.test(reference.rawSha) ||
      Date.parse(reference.observedAt) > Date.parse(p.observedAt) ||
      jstDateSec(Date.parse(reference.observedAt) / 1000) !== jstDateSec(Date.parse(p.observedAt) / 1000)) {
    return false;
  } else {
    if (noTrade) {
      if (samePeriod) {
        if (Date.parse(reference.observedAt) / 1000 < c.regularEnd || Date.parse(p.observedAt) / 1000 < c.regularEnd) return false;
      } else {
        const quoteDay = jstDateSec(c.regularMarketTime);
        if (!isBeforeOpenHistoricalSession(c.regularStart, c.regularEnd, c.regularMarketTime, quoteDay, reference.observedAt) ||
            !isBeforeOpenHistoricalSession(c.regularStart, c.regularEnd, c.regularMarketTime, quoteDay, p.observedAt) ||
            range.to >= jstDateSec(Date.parse(p.observedAt) / 1000)) return false;
      }
    } else if (sameSession ? Date.parse(reference.observedAt) / 1000 < c.regularEnd :
        !isBeforeOpenHistoricalSession(c.regularStart, c.regularEnd, c.regularMarketTime, range.to, reference.observedAt) ||
        !isBeforeOpenHistoricalSession(c.regularStart, c.regularEnd, c.regularMarketTime, range.to, p.observedAt)) {
      return false;
    }
  }
  const dates = saved.bars.map((b) => b.date as string);
  if (c.rawRows !== undefined) {
    const rows = c.rawRows;
    if (rows === null || typeof rows !== "object" || rows.version !== "historical-null-ohlcv-v1" ||
        Object.keys(rows).sort().join(",") !== "count,nullTimestamps,version" ||
        !Number.isSafeInteger(rows.count) || !Array.isArray(rows.nullTimestamps) || rows.nullTimestamps.length === 0 ||
        rows.count !== saved.bars.length + rows.nullTimestamps.length) return false;
    const adoptedDates = new Set(dates), missingDates = new Set<string>();
    for (let i = 0; i < rows.nullTimestamps.length; i++) {
      const t = rows.nullTimestamps[i];
      if (!Number.isSafeInteger(t) || t <= p.firstTs || t >= p.lastTs ||
          (i > 0 && rows.nullTimestamps[i - 1] >= t)) return false;
      const d = jstDateSec(t);
      if (d < range.from || d >= range.to || d <= dates[0] || d >= dates[dates.length - 1] ||
          adoptedDates.has(d) || missingDates.has(d)) return false;
      missingDates.add(d);
    }
  }
  return dates[0] === jstDateSec(p.firstTs) && dates[dates.length - 1] === jstDateSec(p.lastTs) &&
    dates[dates.length - 1] === range.to && dates.every((d, i) => d >= range.from && d <= range.to && (i === 0 || dates[i - 1] < d));
}

export type SavedIntra = {
  sourceStatus?: IntraSourceStatus;
  code: string;
  bars: Array<Record<string, unknown>>;
};

/** 同じバーと取得状況なら既存の証拠時計・SHAを保持し、無変更PUTを増やさない。 */
export function retainIntraSourceStatus(old: SavedIntra | null, bars: SavedIntra["bars"], fresh: IntraSourceStatus): IntraSourceStatus {
  const saved = old?.sourceStatus;
  return old !== null && saved !== undefined && isDeepStrictEqual(old.bars, bars) && saved.status === fresh.status &&
    saved.lastSourceDate === fresh.lastSourceDate && saved.lastValidSourceDate === fresh.lastValidSourceDate ? saved : fresh;
}

/** 通常取得と保存原文の修復で、同じts上書き・保持期間剪定を使う。 */
export function mergeIntraBars(
  old: SavedIntra | null, fresh: readonly Bar5m[], cutoffTs: number
): SavedIntra["bars"] {
  const map = new Map<number, Record<string, unknown>>();
  if (old !== null) for (const b of old.bars) map.set(b.ts as number, b);
  for (const b of fresh) map.set(b.ts, { ...b });
  return [...map].filter(([ts]) => ts >= cutoffTs).sort(([a], [b]) => a - b).map(([, bar]) => bar);
}

/** YYYY-MM-DD の暦妥当性 (存在する日付のみ)。 */
export function isCalendarDate(d: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const ms = Date.parse(`${d}T00:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().slice(0, 10) === d;
}

/**
 * 保存済み R2 daily object の strict 検証。以下は throw する:
 * parse 不能・非 object・code 不一致 (cross-code 混入防止)・
 * bars/splits 非配列・bar の日付不正・重複日付・価格異常 (既存
 * findInvalidBars を OHLCV のみで reuse。adj は金融 schema 外のため
 * 欠落要求・検証ともしない)・splits 要素の日付不正・ratio 非正有限。
 * `old.bars || []` の黙示補完は禁止 (新 valid が壊 old を温存して PUT
 * する根因になる)。呼び出し側は当該銘柄 PUT0・errors 計数へ。
 */
export function assertSavedDailyShape(raw: string, key: string, expectedCode: string): SavedDaily {
  let old: unknown;
  try {
    old = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`保存済み形状が不正です (parse 不能): ${key}`);
  }
  if (old === null || typeof old !== "object" || Array.isArray(old)) {
    throw new Error(`保存済み形状が不正です (object でない): ${key}`);
  }
  const o = old as Record<string, unknown>;
  if (typeof o.code !== "string" || o.code !== expectedCode) {
    throw new Error(`保存済み形状が不正です (code 不一致): ${key}`);
  }
  if (!Array.isArray(o.bars) || !Array.isArray(o.splits)) {
    throw new Error(`保存済み形状が不正です (bars/splits 非配列): ${key}`);
  }
  const seenDates = new Set<string>();
  for (const b of o.bars) {
    const r = b as Record<string, unknown> | null;
    if (r === null || typeof r !== "object") {
      throw new Error(`保存済み形状が不正です (bars 要素非 object): ${key}`);
    }
    if (typeof r.date !== "string" || !isCalendarDate(r.date)) {
      throw new Error(`保存済み形状が不正です (bars 日付不正): ${key}`);
    }
    if (seenDates.has(r.date)) {
      throw new Error(`保存済み形状が不正です (bars 日付重複): ${key}`);
    }
    seenDates.add(r.date);
    // adj は金融 schema 外 (VWAP demotion)。legacy bytes の adj (正負問わず)
    // は原文保管として温存し、欠落要求も検証もしない。
  }
  const bad = findInvalidBars(
    (o.bars as unknown as PricedBar[]).map((b) => ({ o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }))
  );
  if (bad.length > 0) {
    throw new Error(`保存済み形状が不正です (bars 価格異常 ${bad.length} 件): ${key}`);
  }
  for (const s of o.splits) {
    const r = s as Record<string, unknown> | null;
    if (
      r === null ||
      typeof r !== "object" ||
      typeof r.date !== "string" ||
      !isCalendarDate(r.date) ||
      typeof r.ratio !== "number" ||
      !Number.isFinite(r.ratio) ||
      r.ratio <= 0
    ) {
      throw new Error(`保存済み形状が不正です (splits 要素): ${key}`);
    }
  }
  // proof は legacy 欠落を許すが、ある場合は形状 strict (ONE contract)。
  if (o.proof !== undefined && !isDailyFetchProof(o.proof)) {
    throw new Error(`保存済み形状が不正です (proof 不正): ${key}`);
  }
  if (o.retainedHistory !== undefined && (o.proof === undefined || !isRetainedHistory(o.retainedHistory,
    (o.bars as Array<{ date: string }>).map((b) => b.date), o.proof as DailyFetchProof))) {
    throw new Error(`保存済み形状が不正です (retainedHistory 不正): ${key}`);
  }
  if (o.corporateEvents !== undefined) {
    assertCorporateEventsShape(o.corporateEvents, `${expectedCode}.T`);
    if (o.proof === undefined) throw new Error(`保存済みeventsにproofがありません: ${key}`);
    assertEventSourceProof(o.corporateEvents, o.proof as DailyFetchProof);
    if (bodyPin(priceSnapshotJson(o.bars as unknown as DailyBar[])) !== o.corporateEvents.source.priceSnapshotSha256 ||
      corporateEventPins(o.corporateEvents).some((pin) => bodyPin(pin.json) !== pin.sha256) ||
      JSON.stringify(corporateSplitProjection(o.corporateEvents)) !== JSON.stringify(o.splits)) {
      throw new Error(`保存済みeventsのSHA不一致: ${key}`);
    }
  }
  if (o.completedFetch !== undefined) {
    const c = o.completedFetch;
    if (c === null || typeof c !== "object" || Array.isArray(c) ||
        !hasCompletedDailyFetch(o as unknown as SavedDaily, c as CompletedDailyFetch)) {
      throw new Error(`保存済み形状が不正です (completedFetch 不正): ${key}`);
    }
  }
  return o as unknown as SavedDaily;
}

/**
 * 保存済み R2 intra object の strict 検証。daily と同一方針。
 * bars 要素は ts (有限正数値)・重複なし・価格妥当 (findInvalidBars reuse)。
 * adj は intra に無い (undefined のまま検査し、欠落扱いしない)。
 */
export function assertSavedIntraShape(raw: string, key: string, expectedCode: string): SavedIntra {
  let old: unknown;
  try {
    old = JSON.parse(raw) as unknown;
  } catch {
    throw new Error(`保存済み形状が不正です (parse 不能): ${key}`);
  }
  if (old === null || typeof old !== "object" || Array.isArray(old)) {
    throw new Error(`保存済み形状が不正です (object でない): ${key}`);
  }
  const o = old as Record<string, unknown>;
  if (typeof o.code !== "string" || o.code !== expectedCode) {
    throw new Error(`保存済み形状が不正です (code 不一致): ${key}`);
  }
  if (!Array.isArray(o.bars)) {
    throw new Error(`保存済み形状が不正です (bars 非配列): ${key}`);
  }
  const seenTs = new Set<number>();
  for (const b of o.bars) {
    const r = b as Record<string, unknown> | null;
    if (r === null || typeof r !== "object") {
      throw new Error(`保存済み形状が不正です (bars 要素非 object): ${key}`);
    }
    if (typeof r.ts !== "number" || !Number.isFinite(r.ts) || r.ts <= 0) {
      throw new Error(`保存済み形状が不正です (bars ts 不正): ${key}`);
    }
    if (seenTs.has(r.ts)) {
      throw new Error(`保存済み形状が不正です (bars ts 重複): ${key}`);
    }
    seenTs.add(r.ts);
  }
  const bad = findInvalidBars(o.bars as unknown as PricedBar[]);
  if (bad.length > 0) {
    throw new Error(`保存済み形状が不正です (bars 価格異常 ${bad.length} 件): ${key}`);
  }
  if (o.sourceStatus !== undefined && !isIntraSourceStatus(o.sourceStatus)) {
    throw new Error(`保存済み形状が不正です (sourceStatus 不正): ${key}`);
  }
  return o as unknown as SavedIntra;
}

/**
 * same-cached-input 2回目の R2 PUT0 判定。揮発値 `updated` だけを除いた
 * 保存 object 全体が fresh object と同値なら true (PUT skip)。
 *
 * - 比較は stdlib `isDeepStrictEqual` (object のキー順は無視されるため、
 *   JSON key 順だけの差で不必要 PUT しない。配列順は bar/split の時系列
 *   正準なので順序差は PUT する)。
 * - 余分/欠落 field・形状不正 (不正 splits 等) は同値にしない。default []
 *   補完は禁止 — 壊れた既存を「等しい」と見なして schema 修復を skip
 *   する根因になるため、欠落・型違いは必ず PUT して正準形で上書きする。
 * - 既存なし・parse 不能・object 以外 → false (PUT する)。
 * - intra の range/keep 剪定で集合が変われば内容が変わるため PUT する
 *   (剪定変更を skip しない)。
 */
export function shouldSkipPut(
  existingRaw: string | null,
  fresh: Record<string, unknown>
): boolean {
  if (existingRaw == null) return false;
  let old: unknown;
  try {
    old = JSON.parse(existingRaw) as unknown;
  } catch {
    return false;
  }
  if (old === null || typeof old !== "object" || Array.isArray(old)) {
    return false;
  }
  const oldRest = { ...(old as Record<string, unknown>) };
  delete oldRest.updated;
  const freshRest = { ...fresh };
  delete freshRest.updated;
  // proof の観測 clock のみ等価対象外 (canonical standing proof 保持)。
  // 同一 cached (rawSha・range・span・splits 一致) の再観測は PUT0 し、
  // standing の初回 observedAt を restamp しない。rawSha・coverage・
  // splits の差異は PUT する (body 欄の一般 drop はしない)。
  for (const rest of [oldRest, freshRest]) {
    const p = (rest as Record<string, unknown>).proof;
    if (p !== undefined && p !== null && typeof p === "object" && !Array.isArray(p)) {
      const cp = { ...(p as Record<string, unknown>) };
      delete cp.observedAt;
      (rest as Record<string, unknown>).proof = cp;
    }
  }
  return isDeepStrictEqual(oldRest, freshRest);
}

/**
 * run 識別子。同日再 run の key 衝突 (skipped_existing) を避ける。
 * Actions では GITHUB_RUN_ID(.attempt)、手元では random 8hex。
 */
export function resolveRunId(env: NodeJS.ProcessEnv = process.env): string {
  const id = env.GITHUB_RUN_ID;
  if (id && /^\d+$/.test(id)) {
    const attempt = env.GITHUB_RUN_ATTEMPT;
    return attempt && /^\d+$/.test(attempt) ? `${id}.${attempt}` : id;
  }
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return `local-${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * 銘柄単位の確定 outcome。実行 codes 全件がちょうど 1 件ずつ載る
 * (notStarted 含め全件 accounting)。
 * - written/skipped/empty/error/unknown/notStarted の 6 値。
 * - latestSourceBar: 実応答の最新 source bar。daily は Yahoo timestamp
 *   由来の JST 日付 (YYYY-MM-DD)、intra は実 ts 秒。未 fetch は null。
 *   run day (UTC) は archive key 専用で、完了取引日の推定はしない。
 * - bodySha: written は送信 body、skipped は standing の既存 bytes、
 *   unknown/rejected は試行 body の SHA256。出力なしは null。
 *   financial 値は載せない。
 */
export type IngestOutcomeStatus =
  | "written"
  | "skipped"
  | "empty"
  | "error"
  | "unknown"
  | "notStarted";
/** range 外旧の明示破棄 (件数+端。価格なし)。0 件時はキー自体を持たない。 */
export type DiscardedOutOfRange = { count: number; first: string | null; last: string | null };
export type IngestCodeOutcome = {
  status: IngestOutcomeStatus;
  latestSourceBar: string | number | null;
  bodySha: string | null;
  /** ACK不明後、送信済み価格の全POST状態を1回の完全GETで確認した場合だけ。 */
  putReadback?: PricePutReadback;
  /** dailyの失敗理由。URL/secretを除去し300文字以下。旧summary/intraでは省略。 */
  reason?: string;
  discardedOutOfRange?: DiscardedOutOfRange;
  /** 確定済み保存物でsource前skipした時のみfalse。今回のsource観測とは数えない。 */
  sourceFetched?: false;
  /** 明示期間回復だけ。同一captureの全raw timestampと実要求を証明する。 */
  sourceWindowProof?: IntraRecoveryProof;
  sourceStatus?: IntraSourceStatus;
  lastValidDate?: string | null;
};

export type IngestRunStats = {
  /** daily-held = 同じrunの後半に、保留中の銘柄だけ取り直した日足。 */
  kind: "daily" | "daily-held" | "intra";
  range: string;
  sourceWindow?: IntraRecoveryWindow;
  runId: string;
  skipped?: number;
  codes: number;
  written: number;
  empty: number;
  errors: number;
  invalid: number;
  rateLimited: number;
  backfilled?: number;
  keepDays?: number;
  aborted: boolean;
  startedAt: string;
  finishedAt: string;
  /** R2 結果不明の銘柄 (sorted)。適用有無は断定しない。 */
  unknown: string[];
  /** R2 明示拒否の銘柄 (sorted)。適用なし確定。 */
  rejected: string[];
  /** 実行母集団の pin (sorted SHA + 件数)。financial 値なし。 */
  universe: { size: number; sha256: string };
  /** 銘柄単位の確定 outcome (code → outcome)。全件 accounting。 */
  outcomes: Record<string, IngestCodeOutcome>;
};

/**
 * source 観測の集約。latestSourceBar 非 null の件数 + 日付/ts の最大。
 * summary は kind 単一のため daily は maxDate、intra は maxTs の片方のみ
 * 埋まる。empty/notStarted (null) は数えない。
 */
export function sourceObservedAggregate(
  outcomes: Record<string, IngestCodeOutcome>
): { count: number; maxDate: string | null; maxTs: number | null } {
  let count = 0;
  let maxDate: string | null = null;
  let maxTs: number | null = null;
  for (const code of Object.keys(outcomes)) {
    if (outcomes[code].sourceFetched === false) continue;
    const v = outcomes[code].latestSourceBar;
    if (v === null || v === undefined) continue;
    count++;
    if (typeof v === "string") {
      if (maxDate === null || v > maxDate) maxDate = v;
    } else if (typeof v === "number") {
      if (maxTs === null || v > maxTs) maxTs = v;
    }
  }
  return { count, maxDate, maxTs };
}

/**
 * summary 本文 bytes の archive 前 durable 保持 (trust boundary)。
 * run 36698387232 の 413 UNKNOWN で原本 bytes が memory 内消失した再発防止。
 * dir 0700・file wx 0600 + fsync・既存衝突は拒否 (上書きなし)。
 * 書込失敗は呼び出し側が archive 前に fatal exit 2 (record 0。daily 2 で
 * intra 0)。「保存失敗でも archive 継続」の fallback は禁止。
 * dir 既定は `.vwap-summaries` (cwd 相対。テストは tmp へ chdir する)。
 */
export const SUMMARY_LOCAL_DIR = ".vwap-summaries";

export function writeSummaryLocal(
  summary: {
    key: string;
    files: Array<{ bytes: Uint8Array; filename: string; contentType: string }>;
  },
  dir: string = SUMMARY_LOCAL_DIR
): { ok: true; path: string } | { ok: false; reason: string } {
  try {
    if (summary.files.length !== 1) return { ok: false, reason: "files!=1" };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const path = `${dir}/${summary.files[0].filename}`;
    // writeSync は short count を返しうる。writeFileSync(fd) の full-write
    // で exact bytes を保証してから fsync する。
    const fd = openSync(path, "wx", 0o600);
    try {
      writeFileSync(fd, summary.files[0].bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return { ok: true, path };
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "EEXIST") return { ok: false, reason: "exists" };
    return {
      ok: false,
      reason: sanitizeLogText(e instanceof Error ? `${e.name}: ${e.message}` : String(e)).slice(0, 120),
    };
  }
}

export function buildIngestSummary(stats: IngestRunStats): {
  service: string;
  key: string;
  source: string;
  fetchedAt: string;
  metadata: Record<string, unknown>;
  files: Array<{ bytes: Uint8Array; filename: string; contentType: string }>;
} {
  for (const outcome of Object.values(stats.outcomes)) {
    if (outcome.sourceFetched === false && outcome.latestSourceBar !== null) {
      throw new Error("source未取得のlatestSourceBarはnullでなければなりません");
    }
  }
  const day = stats.finishedAt.slice(0, 10).replaceAll("-", "");
  if (!/^\d{8}$/.test(day)) {
    throw new Error(`finishedAt から日付キー不能: ${stats.finishedAt}`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/.test(stats.runId)) {
    throw new Error(`runId 形状不正: ${stats.runId}`);
  }
  const body = JSON.stringify({ ...stats, day });
  return {
    service: "vwap-analysis",
    key: `vwap-ingest-${stats.kind}-${day}-${stats.runId}`,
    source: `vwap-ingest ${stats.kind} run summary (${stats.range})`,
    fetchedAt: stats.finishedAt,
    metadata: {
      kind: stats.kind,
      range: stats.range,
      ...(stats.sourceWindow === undefined ? {} : { sourceWindow: stats.sourceWindow }),
      runId: stats.runId,
      skipped: stats.skipped ?? 0,
      codes: stats.codes,
      written: stats.written,
      empty: stats.empty,
      errors: stats.errors,
      invalid: stats.invalid,
      rateLimited: stats.rateLimited,
      backfilled: stats.backfilled ?? 0,
      aborted: stats.aborted,
      // per-code outcomes (3695 件級) と unknown/rejected 一覧は物理 JSON
      // 本文のみ。metadata に載せると Notion 上限 (rich_text 配列 ≤100・
      // text ≤2000・blocks ≤1000、超過 400) を超える。full JSON の SHA は
      // 共有 _fileManifest が運ぶ (archive 側の変更なし)。
      unknownCount: stats.unknown.length,
      rejectedCount: stats.rejected.length,
      universe: stats.universe,
      sourceObserved: sourceObservedAggregate(stats.outcomes),
    },
    files: [
      {
        bytes: new TextEncoder().encode(body),
        filename: `vwap-ingest-${stats.kind}-${day}-${stats.runId}.json`,
        contentType: "application/json",
      },
    ],
  };
}
