// JPX「銘柄別信用取引週末残高」週次PDFを取得・解析（全銘柄・無料）。
import { createHash } from "node:crypto";
import { extractText, getDocumentProxy } from "unpdf";
import { marginCodeToKey } from "../../../src/shared/jpx/stock-code.js";
import type { MarginDailySnapshot } from "./margin-daily.js";
import { parseDailyMarginText } from "./margin-daily.js";
import { assertDistinctMarginCodes } from "./margin-select.js";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const BASE = "https://www.jpx.co.jp";
/**
 * 銘柄別信用取引週末残高の一覧ページ。
 * 2026-09-28 実測で週末残高 PDF (syumatsu*.pdf) は 05.html から 01.html
 * (銘柄別信用取引残高) へ移転した。05.html は信用取引現在高表のみになり
 * syumatsu リンクが 0 件のため、05.html のままでは発見できない。
 */
const PAGE = `${BASE}/markets/statistics-equities/margin/01.html`;

export interface MarginRow { code: string; sell: number; buy: number; sell_chg: number; buy_chg: number; }
export interface MarginData {
  week: string;
  rows: MarginRow[];
  /** 取得した PDF の実体 (ルール6: Notion 一次データへの実体アップロード用) */
  pdfBytes: Uint8Array;
  /** 取得元 PDF の URL (来歴用) */
  pdfUrl: string;
}

/**
 * 保存前の検証 (純関数)。週・行・物理原本のいずれかが空なら throw する。
 * 全 PUT (R2) より前に呼ぶこと — 保管失敗時の部分保存を防ぐため。
 */
export function validateMarginData(data: MarginData): void {
  if (!data.week) throw new Error("margin parse empty: 申込週が読めません");
  if (data.rows.length === 0) throw new Error("margin parse empty: 行が 0 件です");
  if (data.pdfBytes.byteLength === 0) {
    throw new Error("margin pdf empty: 原本バイト列が空です (保管できない)");
  }
  // 種類株崩壊の取込 (同一コードの複数行) は保存しない。崩壊週を R2 に書くと
  // 利用側が普通株・種類株を区別できなくなる (JSON に ISIN が無いため)。
  assertDistinctMarginCodes(data.rows);
}

// 一覧ページから syumatsu*.pdf のリンクを抜き出す純関数。
// stamp は `syumatsu2026091800.pdf` の `2026091800` 部分 (日付 YYYYMMDD + `00`)。
export function extractMarginPdfLinks(html: string): Array<{ url: string; stamp: string }> {
  const m = [...html.matchAll(/\/markets\/statistics-equities\/margin\/[^"']*?syumatsu(\d+)\.pdf/g)];
  return m.map((x) => ({ url: x[0], stamp: x[1] }));
}

/** 一覧 HTML から最新の syumatsu*.pdf の URL を得る純関数。無ければ throw する。 */
export function latestMarginPdfUrlFromHtml(html: string): string {
  const links = extractMarginPdfLinks(html);
  if (!links.length) throw new Error("margin pdf link not found");
  links.sort((a, b) => a.stamp.localeCompare(b.stamp));
  return BASE + links[links.length - 1]!.url;
}

/**
 * 一覧 HTML から指定週 (YYYYMMDD) の syumatsu*.pdf の URL を得る純関数。
 * 欠落週の手動補修 (`--week`) 用。該当が無ければ throw し、最新週で
 * 代用しない (ルール2: 別週の値を黙って使わない)。
 */
export function marginPdfUrlForWeekFromHtml(html: string, yyyymmdd: string): string {
  if (!/^\d{8}$/.test(yyyymmdd)) {
    throw new Error(`margin week の形式が不正です (YYYYMMDD): ${yyyymmdd}`);
  }
  const links = extractMarginPdfLinks(html).filter((l) => l.stamp.startsWith(yyyymmdd));
  if (!links.length) {
    throw new Error(`margin pdf link not found for week=${yyyymmdd} (一覧に該当週がありません)`);
  }
  links.sort((a, b) => a.stamp.localeCompare(b.stamp));
  return BASE + links[links.length - 1]!.url;
}

// 一覧ページから最新の syumatsu*.pdf の URL を得る。
export async function latestMarginPdfUrl(): Promise<string> {
  const html = await (await fetch(PAGE, { headers: { "User-Agent": UA } })).text();
  return latestMarginPdfUrlFromHtml(html);
}

/** 一覧ページから指定週 (YYYYMMDD) の syumatsu*.pdf の URL を得る。 */
export async function marginPdfUrlForWeek(yyyymmdd: string): Promise<string> {
  const html = await (await fetch(PAGE, { headers: { "User-Agent": UA } })).text();
  return marginPdfUrlForWeekFromHtml(html, yyyymmdd);
}

/**
 * 保存済み週 (R2 `margin/weeks.json` の内容) と今回の週から、欠落週を列挙する純関数。
 * 週ラベルは申込金曜 (YYYY-MM-DD)。保存済みと今回週の両端を結ぶ 7 日刻みの
 * 期待週のうち、保存済みになく今回でもない週を返す。末尾の欠落だけでなく
 * 区間内部の欠落 (7/3・7/10 の実例) も検出する。
 * 7/3・7/10 のように土曜 job を落とした週は後続の最新のみ取得で永久に飛ばされる
 * ため、欠落の検出だけでも明示する (推測補完はしない)。
 */
export function weeksMissing(savedWeeks: readonly string[], currentWeek: string): string[] {
  const fmt = /^\d{4}-\d{2}-\d{2}$/;
  if (!fmt.test(currentWeek)) {
    throw new Error(`margin week の形式が不正です (YYYY-MM-DD): ${currentWeek}`);
  }
  for (const w of savedWeeks) {
    if (!fmt.test(w)) throw new Error(`margin weeks.json の週形式が不正です (YYYY-MM-DD): ${w}`);
  }
  if (savedWeeks.length === 0) return [];
  const saved = new Set(savedWeeks);
  const lo = [...saved].reduce((a, b) => (a < b ? a : b));
  const hi = [...saved, currentWeek].reduce((a, b) => (a > b ? a : b));
  const out: string[] = [];
  const d = new Date(`${lo}T00:00:00Z`);
  for (;;) {
    const w = d.toISOString().slice(0, 10);
    if (w >= hi) break;
    if (w !== lo && !saved.has(w) && w !== currentWeek) out.push(w);
    d.setUTCDate(d.getUTCDate() + 7);
  }
  return out;
}

const toInt = (s: string) => parseInt(s.replace(/,/g, "").replace(/▲/g, "-").replace(/\s/g, ""), 10) || 0;

export function parseMarginText(
  text: string
): Pick<MarginData, "week" | "rows"> {
  const wk = text.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})\s*申込/);
  const week = wk ? `${wk[1]}-${wk[2].padStart(2, "0")}-${wk[3].padStart(2, "0")}` : "";
  const num = "(?:▲\\s*)?[\\d,]+";
  // 5桁コード(末尾照合) + JP始まりISIN + 売残/前週比/買残/前週比
  const re = new RegExp(`(\\d{3}[0-9A-Z]\\d)\\s+(JP\\w{10})\\s+(${num})\\s+(${num})\\s+(${num})\\s+(${num})`, "g");
  const rows: MarginRow[] = [];
  for (const mm of text.matchAll(re)) {
    // 末尾 "0" は 4 文字ティッカー、末尾 "1"-"9" (種類株) は 5 文字のまま。
    // 以前は無条件に slice(0, 4) しており、実 PDF で毎週 7 行の種類株を同社普通株の
    // コードへ潰していた (stockStock docs/CONTRACTS.md 銘柄コード契約)。
    // sourceCodeToTicker だとこの 7 行を落とすので使わない。
    const code = marginCodeToKey(mm[1]);
    // 正規表現が 5 文字目を数字に限るので null は起こり得ない。起きたら別銘柄として
    // 書くより、その回を失敗させる (ルール2: 不正値を黙って別の値にしない)。
    if (code === null) throw new Error(`margin code not interpretable: ${mm[1]}`);
    rows.push({
      code,
      sell: toInt(mm[3]), sell_chg: toInt(mm[4]),
      buy: toInt(mm[5]), buy_chg: toInt(mm[6]),
    });
  }
  return { week, rows };
}

/**
 * PDF バイト列から週・全銘柄行を抽出する。引数のバイト列は変更しない。
 *
 * unpdf の `getDocumentProxy()` は渡した Uint8Array の ArrayBuffer を worker へ
 * transfer して detach する (呼び出し後に byteLength が 0 になる。unpdf 1.6.2 /
 * Node 22 で実 PDF 873,311 bytes → 0 を実測)。原本を直接渡すと後段の Notion
 * 実体アップロードが「空ファイルはアップロードできません」で落ちる (#117) ため、
 * コピーを渡す (moneyflow の pdf-text.ts / run-spec.ts と同じ方式)。
 */
export async function parseMarginPdf(
  bytes: Uint8Array
): Promise<Pick<MarginData, "week" | "rows">> {
  const pdf = await getDocumentProxy(bytes.slice());
  const { text } = await extractText(pdf, { mergePages: true });
  return parseMarginText(text);
}

/**
 * 指定週 (YYYYMMDD) を取得する。省略時は最新週。
 * 指定週の場合は URL の stamp と PDF 本文の申込週が一致しなければ throw する
 * (JPX 側の取り違えを別週の値として保存しない)。
 */
export async function fetchMargin(requestedWeek?: string): Promise<MarginData> {
  const url = requestedWeek === undefined ? await latestMarginPdfUrl() : await marginPdfUrlForWeek(requestedWeek);
  const buf = await (await fetch(url, { headers: { "User-Agent": UA } })).arrayBuffer();
  const bytes = new Uint8Array(buf);
  const parsed = await parseMarginPdf(bytes);
  if (requestedWeek !== undefined && parsed.week.replaceAll("-", "") !== requestedWeek) {
    throw new Error(
      `margin week 不一致: 要求=${requestedWeek} に対して PDF 本文の申込週=${parsed.week} (URL=${url})`
    );
  }
  return { ...parsed, pdfBytes: bytes, pdfUrl: url };
}

/**
 * 日次 PDF (`YYYYMMDD_mtall.pdf`) 用の取得・解析。週次版とは別契約で、
 * 通常の取込・API・UI はこちらだけを使う (週次 PDF の公表は廃止)。
 */
export interface MarginDailyData {
  snapshot: MarginDailySnapshot;
  /** 取得した PDF の実体 (ルール6: Notion 一次データへの実体アップロード用) */
  pdfBytes: Uint8Array;
  /** 取得元 PDF の URL (来歴用) */
  pdfUrl: string;
}

/**
 * 一覧ページから日次 PDF のリンクを、基準日と版の古い順に抜き出す純関数。
 * JPX は訂正版を同じ基準日のファイル名に `_01` を付けて差し替える
 * (2026-10-22 に 10-19・10-20 分で実測)。
 */
export function extractDailyMarginPdfLinks(html: string): Array<{ url: string; stamp: string; revision: number }> {
  const m = [...html.matchAll(/\/markets\/statistics-equities\/margin\/[^"']*?(\d{8})_mtall(?:_(\d{2}))?\.pdf/g)];
  return m.map((x) => ({ url: x[0], stamp: x[1], revision: x[2] === undefined ? 0 : Number(x[2]) }))
    .sort((a, b) => a.stamp.localeCompare(b.stamp) || a.revision - b.revision);
}

/** 日次 PDF 1 日分の取得先。 */
export interface DailyMarginSource {
  /** 基準日 (YYYY-MM-DD)。PDF 本文の基準日と一致しなければ保存しない。 */
  basisDate: string;
  /** JPX の公式 URL */
  url: string;
  /** JPX から消えた後に写しを使うときの、保存したファイルと写しの URL */
  capture?: { file: string; url: string };
}

const dailyMarginSource = ({ url, stamp }: { url: string; stamp: string }): DailyMarginSource =>
  ({ basisDate: `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6)}`, url: BASE + url });

/** 一覧 HTML に載っている基準日ごとの最新版 (古い順)。無ければ throw する。 */
export function dailyMarginSourcesFromHtml(html: string): DailyMarginSource[] {
  const latest = new Map(extractDailyMarginPdfLinks(html).map((link) => [link.stamp, link]));
  if (latest.size === 0) throw new Error("margin daily pdf link not found");
  return [...latest.values()].map(dailyMarginSource);
}

/**
 * `<保存したファイル>,<写しの URL>` を取得先にする。写しは Internet Archive が JPX から保存した
 * 日次 PDF の無加工版 (`id_`) に限る。JPX の一覧には 5 営業日分しか残らない。
 * Internet Archive は自動取得を断る (2026-12-24 に 429) ため、ここから取りには行かない。
 * 写しの正しさは、取込側が前後の営業日との前日比の照合で確かめる。
 */
export function archivedDailyMarginSource(capture: string): DailyMarginSource {
  const m = /^(.+),(https:\/\/web\.archive\.org\/web\/\d{14}id_\/https:\/\/www\.jpx\.co\.jp(\/markets\/statistics-equities\/margin\/[\w-]+\/\d{8}_mtall(?:_\d{2})?\.pdf))$/.exec(capture);
  if (m === null) throw new Error(`margin --capture は <保存したファイル>,<JPX の日次 PDF の写しの URL> で指定します: ${capture}`);
  return { ...dailyMarginSource(extractDailyMarginPdfLinks(m[3])[0]!), capture: { file: m[1], url: m[2] } };
}

/** 一覧ページに載っている基準日ごとの最新版 (古い順。5 営業日分)。 */
export async function listDailyMarginSources(): Promise<DailyMarginSource[]> {
  return dailyMarginSourcesFromHtml(await (await fetch(PAGE, { headers: { "User-Agent": UA } })).text());
}

/**
 * PDF バイト列から日次スナップショットを抽出する。引数のバイト列は変更しない
 * (parseMarginPdf と同じくコピーを unpdf へ渡す — ArrayBuffer detach 対策)。
 * ページ結合はしない (行単位の正規表現のため。ページ跨ぎの行割れは
 * parseDailyMarginText が行スキャン+突合で吸収する)。
 */
export async function parseDailyMarginPdf(
  bytes: Uint8Array,
  provenance: { sourceUrl: string; rawSha256: string; rawPageId?: string | null }
): Promise<MarginDailySnapshot> {
  const pdf = await getDocumentProxy(bytes.slice());
  const { text } = await extractText(pdf);
  return parseDailyMarginText(text.join("\n"), provenance);
}

/** 日次 PDF を公式 URL から取得して解析する。 */
export async function fetchDailyMargin(source: DailyMarginSource, beforeSource?: () => void): Promise<MarginDailyData> {
  beforeSource?.();
  const response = await fetch(source.url, { headers: { "User-Agent": UA } });
  if (!response.ok) throw new Error(`margin 日次 PDF を取得できません: HTTP ${response.status} (URL=${source.url})`);
  return dailyMarginFromBytes(source, new Uint8Array(await response.arrayBuffer()));
}

/**
 * 日次 PDF のバイト列を解析する。PDF 本文の基準日が取得先と一致しなければ throw する
 * (JPX 側の取り違えを別日の値として保存しない)。
 */
export async function dailyMarginFromBytes({ basisDate, url, capture }: DailyMarginSource, bytes: Uint8Array): Promise<MarginDailyData> {
  const rawSha256 = createHash("sha256").update(bytes).digest("hex");
  const snapshot = await parseDailyMarginPdf(bytes, { sourceUrl: url, rawSha256, rawPageId: null });
  if (snapshot.basisDate !== basisDate) {
    throw new Error(`margin date 不一致: 要求=${basisDate} に対して PDF 本文の基準日=${snapshot.basisDate} (URL=${url})`);
  }
  return { snapshot: capture === undefined ? snapshot : { ...snapshot, retrievedFrom: capture.url }, pdfBytes: bytes, pdfUrl: url };
}

/**
 * ルール6: Notion 一次データ記録の入力を組み立てる純関数。
 * キーは基準日で冪等 (`jpx-margin-daily-YYYY-MM-DD`)。ファイルは PDF 実体。
 * 訂正版は別の原本なので `-r1` を付けて並べ、最初の版も残す。
 */
export function dailyMarginArchiveInput(data: MarginDailyData): {
  service: string;
  key: string;
  source: string;
  metadata: Record<string, unknown>;
  files: Array<{ bytes: Uint8Array; filename: string; contentType: string }>;
} {
  const link = extractDailyMarginPdfLinks(data.pdfUrl)[0];
  if (link === undefined) throw new Error(`margin 日次 PDF の URL が不正です: ${data.pdfUrl}`);
  const id = `${data.snapshot.basisDate}${link.revision === 0 ? "" : `-r${link.revision}`}`;
  return {
    service: "vwap-analysis",
    key: `jpx-margin-daily-${id}`,
    source: data.pdfUrl,
    metadata: {
      basisDate: data.snapshot.basisDate,
      publicationDate: data.snapshot.publicationDate,
      format: data.snapshot.format,
      rowCount: data.snapshot.rows.length,
      bytes: data.pdfBytes.byteLength,
      sha256: data.snapshot.rawSha256,
      ...(data.snapshot.retrievedFrom === undefined ? {} : { retrievedFrom: data.snapshot.retrievedFrom }),
    },
    files: [
      {
        bytes: data.pdfBytes,
        filename: `margin-daily-${id}.pdf`,
        contentType: "application/pdf",
      },
    ],
  };
}

/**
 * ルール6: Notion 一次データ記録の入力を組み立てる純関数。
 * キーは週次で冪等 (`jpx-margin-YYYY-MM-DD`)。ファイルは PDF 実体。
 */
export function marginArchiveInput(data: MarginData): {
  service: string;
  key: string;
  source: string;
  metadata: Record<string, unknown>;
  files: Array<{ bytes: Uint8Array; filename: string; contentType: string }>;
} {
  return {
    service: "vwap-analysis",
    key: `jpx-margin-${data.week}`,
    source: data.pdfUrl,
    metadata: {
      week: data.week,
      rowCount: data.rows.length,
      bytes: data.pdfBytes.byteLength,
    },
    files: [
      {
        bytes: data.pdfBytes,
        filename: `margin-${data.week}.pdf`,
        contentType: "application/pdf",
      },
    ],
  };
}
