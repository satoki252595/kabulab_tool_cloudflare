/**
 * 会社の適時開示と有価証券報告書から株主優待の行を直すときの、検証と計画 (純関数だけ。D1・
 * Notion・ファイルに触らない)。
 *
 * 背景: 掲載一覧サイトは 2026-11 から自動取得を拒む (HTTP 405)。それ以後の新設・変更・廃止は、
 * 毎日保存している適時開示の本文 (`ir_disclosure_texts`) を読んで反映する。適時開示に出ない
 * 小さな変更は、有価証券報告書の「株主に対する特典」(`annual-reports.ts`) で拾う。
 *
 * 役割の分け方:
 * - 読む: 外部の読み手 (LLM) が、開示ごとに「何を・何株で・いつから」を JSON に書く。
 *   仕様は `docs/disclosure-update-task.md`。
 * - 確かめる: ここ。引用・株数・月・金額・日付が開示の本文に無ければはじく。まだ始まって
 *   いない変更や条件つきの廃止は行に入れず、次に読む日だけを記録する。
 * - 書く: `update-from-disclosures.ts`。
 *
 * **規則を変えたら `DISCLOSURE_CONTRACT_VERSION` を上げ、作業仕様書も同時に直すこと。**
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { isRecordDate } from "../src/record-date.js";
import type { DisclosureOutcome } from "../src/disclosure-review.js";
import { EDINET_DOC_ID, type DisclosureBenefitFacts, type DisclosureBenefitSource } from "../src/public-facts.js";
import { disclosureGenre } from "./benefit-genre.js";
import { headedDescription } from "./estimated-value-guard.js";
import { YUTAI_GENRES, type GenreSlug } from "./genres.js";
import { buildDisclosureBenefitFacts, evaluateCompanyValue } from "./public-facts.js";
import { checkSummary, formatViolations, isSummaryNumbersGrounded, isSummaryPercentGrounded, isVerbatimCopy, missingSummaryConditions, normalizeSummary } from "./summary-contract.js";
import { summaryItemIssues } from "./summary-items.js";

/** 読み方の仕様と検証の版。結果ファイルの版が違えばはじく。 */
export const DISCLOSURE_CONTRACT_VERSION = "2026-12-26.7";

/** 1 行の中で離れた箇所を並べるときの区切り。 */
export const FRAGMENT_SEPARATOR = "｜";

const CalendarDate = z.string().refine((v) => isRecordDate(v), "YYYY-MM-DD の実在する日付が必要です");
const Text = z.string().trim().min(1).max(600);

/** 読み手へ渡す 1 社分。 */
export const DisclosureTask = z.strictObject({
  taskId: z.string().regex(/^[0-9a-f]{16}$/),
  contractVersion: z.literal(DISCLOSURE_CONTRACT_VERSION),
  asOf: CalendarDate,
  /** 開示を探した起点。適時開示の作業では、反映の直前に同じ範囲で読み直すために使う。 */
  since: z.iso.datetime(),
  stockId: z.number().int().positive(),
  stockCode: z.string(),
  stockName: z.string(),
  /** 読む資料。適時開示は会社の全件、有価証券報告書は 1 通だけ (混ぜない)。 */
  disclosures: z.array(z.strictObject({
    /** 適時開示の番号。有価証券報告書は EDINET の書類管理番号。 */
    tdnetId: z.string().regex(/^\d+$/).or(z.string().regex(EDINET_DOC_ID)),
    title: z.string(),
    publishedAt: z.string(),
    documentUrl: z.string(),
    textSha256: z.string().regex(/^[0-9a-f]{64}$/),
    text: z.string().min(1),
  })).min(1),
  /** 1 期前の有価証券報告書の同じ欄。何が変わったかを見るためだけで、引用には使えない。 */
  previousText: z.string().nullable(),
  rows: z.array(z.strictObject({
    id: z.number().int().positive(),
    genre: z.string(),
    minShares: z.number().int(),
    recordMonth: z.number().int(),
    recordDate: z.string().nullable(),
    description: z.string(),
    shortSummary: z.string().nullable(),
    estimatedValue: z.number().nullable(),
  })),
  /** 優待以外で、適用の時期や条件に関わる同じ会社の開示の題名。 */
  related: z.array(z.strictObject({ publishedAt: z.string(), title: z.string() })),
});
export type DisclosureTask = z.infer<typeof DisclosureTask>;

/** 読み手が返す 1 社分。 */
export const DisclosureResult = z.strictObject({
  taskId: z.string(),
  contractVersion: z.string(),
  stockCode: z.string(),
  reviews: z.array(z.strictObject({
    tdnetId: z.string(),
    /** already = 今の行がすでにこの開示の内容と一致している。 */
    outcome: z.enum(["reflected", "already", "no_change", "held"]),
    reason: Text,
    recheckOn: CalendarDate.nullable(),
  })),
  keep: z.array(z.number().int()),
  finish: z.array(z.strictObject({ id: z.number().int(), lastRecordDate: CalendarDate, tdnetId: z.string(), quote: Text })),
  remove: z.array(z.strictObject({ id: z.number().int(), tdnetId: z.string(), quote: Text })),
  /** 株式分割で株数だけが変わる行。何倍にするかと効力発生日は、引用から機械が読む。 */
  rescale: z.array(z.strictObject({ ids: z.array(z.number().int()).min(1), tdnetId: z.string(), splitQuote: Text, sameQuote: Text })),
  add: z.array(z.strictObject({
    tdnetId: z.string(),
    /** `tdnetId` の開示が書き直していない条件を読んだ、同じ会社の別の開示。 */
    alsoTdnetIds: z.array(z.string()).max(3),
    genre: z.enum(YUTAI_GENRES.map((g) => g.slug) as [GenreSlug, ...GenreSlug[]]),
    heading: z.string().trim().min(1).max(60),
    minShares: z.number().int().positive(),
    /** 最初に適用される基準日。once はその日だけの優待。 */
    schedule: z.array(z.strictObject({ from: CalendarDate, once: z.boolean() })).min(1).max(12),
    lines: z.array(Text).min(1).max(20),
    tierQuote: Text,
    fromQuote: Text,
    /** 株式分割・併合の後の株数で書かれているとき、その効力発生日。 */
    sharesValidFrom: CalendarDate.nullable(),
    shortSummary: z.string().min(1),
  })),
});
export type DisclosureResult = z.infer<typeof DisclosureResult>;

/** 追加する 1 行。 */
export type PlannedInsert = {
  tdnetId: string;
  genre: GenreSlug;
  minShares: number;
  recordMonth: number;
  recordDate: string | null;
  description: string;
  shortSummary: string;
  estimatedValue: number | null;
  publicFacts: DisclosureBenefitFacts;
};

/** 1 社分の書き込み計画。 */
export type DisclosurePlan = {
  stockId: number;
  stockCode: string;
  finish: { id: number; recordDate: string }[];
  removeIds: number[];
  /** 株式分割で株数だけを書き換える行と、分割後の株数。 */
  rescale: { id: number; minShares: number }[];
  inserts: PlannedInsert[];
  reviews: { tdnetId: string; textSha256: string; outcome: DisclosureOutcome; reason: string; recheckOn: string | null }[];
  /** はじくほどではないが、人が原文を見て確かめる点。 */
  notes: string[];
};

/** 内容から決まる照合キー。開示・本文・今の行のどれかが変われば別の作業になる。 */
export function disclosureTaskId(task: Pick<DisclosureTask, "stockCode" | "disclosures" | "rows">): string {
  return createHash("sha256").update(JSON.stringify([DISCLOSURE_CONTRACT_VERSION, task.stockCode,
    task.disclosures.map((d) => [d.tdnetId, d.textSha256]),
    task.rows.map((r) => [r.id, r.minShares, r.recordMonth, r.recordDate, r.description, r.shortSummary, r.estimatedValue])]))
    .digest("hex").slice(0, 16);
}

/** 表の隣り合う欄の数字どうしの境目。数字の並びを 1 つの数として読まないための目印。 */
const NUMBER_GAP = "\u2423";

/**
 * 照合用に表記の揺れだけを揃える (全角・半角、空白と改行、桁区切り、波線と横線)。
 * PDF から取り出した本文は文の途中で改行や空白が入るため、空白の違いは意味を持たない。
 * `gap` を渡すと、数字と数字の間の空白だけをその目印に替える。
 */
export function foldText(text: string, gap = ""): string {
  return text.normalize("NFKC").replace(/(?<=\d)\s+(?=\d)/g, gap).replace(/\s/g, "").replace(/(?<=\d),(?=\d{3})/g, "")
    .replace(/[\u301c\u223c]/g, "~").replace(/[\u2010-\u2015\u2212]/g, "-");
}

/**
 * 開示の本文を照合できる形にする。1 つ目は空白をすべて詰めた形 (「1 0 0 株」を「100株」と読む)、
 * 2 つ目は数字どうしの間だけ目印を残した形 (「5,000 600 株」を「5000600株」とつなげない)。
 */
export type FoldedText = readonly [tight: string, gapped: string];
export const foldDocument = (text: string): FoldedText => [foldText(text), foldText(text, NUMBER_GAP)];

/** 数字の途中から始まる一致を認めない (「1,000円」を「11,000円」で裏づけない)。 */
function includesWhole(folded: string, part: string): boolean {
  if (part === "") return false;
  for (let at = folded.indexOf(part); at >= 0; at = folded.indexOf(part, at + 1)) {
    const before = at === 0 ? "" : folded[at - 1];
    const after = at + part.length >= folded.length ? "" : folded[at + part.length];
    const cutsHead = /^\d/.test(part) && /[\d.]/.test(before);
    const cutsTail = /\d$/.test(part) && /\d/.test(after);
    if (!cutsHead && !cutsTail) return true;
  }
  return false;
}

/** 引用が本文に実在するか。離れた箇所は区切りで並べ、それぞれを確かめる。 */
export function isQuoted([tight, gapped]: FoldedText, quote: string): boolean {
  return quote.split(FRAGMENT_SEPARATOR).every((part) =>
    foldText(part).length >= 2 && (includesWhole(tight, foldText(part)) || includesWhole(gapped, foldText(part, NUMBER_GAP))));
}

/** 株数の書き方 (100株 / 1万株 / 1千株 / 100～199株 の下の数) のどれかが本文にあるか。 */
function mentionsShares(folded: FoldedText, shares: number): boolean {
  const forms = [`${shares}株`];
  if (shares % 10_000 === 0) forms.push(`${shares / 10_000}万株`);
  if (shares % 1_000 === 0) forms.push(`${shares / 1_000}千株`);
  const range = new RegExp(`(?<![\\d.])${shares}[~-]\\d+株`);
  return folded.some((text) => forms.some((form) => includesWhole(text, form)) || range.test(text));
}

/** 保存する文では、ポイントの単位を画面の要約と同じ「ポイント」に揃える (1,000pt → 1,000ポイント)。 */
const withPointUnit = (text: string) => text.replace(/(?<=[0-9０-９])\s*(?:pt|ＰＴ|ｐｔ)(?![a-zA-Z])/gi, "ポイント");

/**
 * 表の見出しにだけ単位や意味が書かれた数字の書き方。照合のときは括弧を外す。
 * - `2,000［ポイント］`: 見出しに「単位：ポイント」とある数字。単位が本文にあること。
 * - `贈呈額｜5,000円［分］`: 見出しが金額・贈呈額の欄か、`2枚（1,000円［分］）` の形だけ。
 *   1 回にもらえる額面だと分かる欄なので、掲載サイトの行と同じ「円分」に揃える。
 */
const HEADER_UNIT = /([0-9０-９]|円)［([^［］\s]{1,8})］/g;
const FACE_AMOUNT_LINE = /金額|贈呈額|枚\s*[（(][0-9０-９,，\s]+円［分］/;

/** 番号の形で、有価証券報告書を適時開示と見分ける。 */
export const isAnnualReportId = (id: string) => EDINET_DOC_ID.test(id);

/** 行に残す出典。 */
function sourceOf({ tdnetId, publishedAt, documentUrl, textSha256 }: DisclosureTask["disclosures"][number]): DisclosureBenefitSource {
  return isAnnualReportId(tdnetId) ? { kind: "edinet_annual_report", docId: tdnetId, publishedAt, documentUrl, textSha256 }
    : { kind: "tdnet_disclosure", tdnetId, publishedAt, documentUrl, textSha256 };
}

/** 本文に、その文字が数字の途中から切れずにあるか。 */
const mentions = (folded: FoldedText, part: string) => folded.some((text) => includesWhole(text, part));

/** 年月の書き方 (2027年3月 / 令和9年3月) のどちらかが本文にあるか。 */
function mentionsYearMonth(folded: FoldedText, date: string): boolean {
  const year = Number(date.slice(0, 4)), month = Number(date.slice(5, 7));
  return mentions(folded, `${year}年${month}月`) || mentions(folded, `令和${year - 2018}年${month}月`);
}

/** 「1株につき3株の割合」「2026年10月1日を効力発生日」を、照合用に揃えた文字から読む。 */
const SPLIT_RATIO = /1株につき(\d+)株の割合/g;
const EFFECTIVE_DATE = /(\d{4})年(\d{1,2})月(\d{1,2})日を?効力発生日|効力発生日[^\d]{0,4}(\d{4})年(\d{1,2})月(\d{1,2})日/g;
/** 分割に合わせて株数を書き直しただけで、もらえる内容は変わらないという文。 */
const NO_REAL_CHANGE = /実質的な(?:内容の)?変更[^。]{0,8}(?:ません|ない|なく)|実質的に変更[^。]{0,8}(?:ません|ない|なく)/;

/** 株式分割の比率と効力発生日。どちらかが 1 つに決まらなければ null。 */
function readSplit(quote: string): { ratio: number; effectiveOn: string } | null {
  const text = foldText(quote);
  const ratios = new Set([...text.matchAll(SPLIT_RATIO)].map((m) => Number(m[1])));
  const dates = new Set([...text.matchAll(EFFECTIVE_DATE)].map((m) => (m[1] === undefined ? m.slice(4, 7) : m.slice(1, 4)).map((v) => v.padStart(2, "0")).join("-")));
  const [ratio] = ratios, [effectiveOn] = dates;
  return ratios.size === 1 && dates.size === 1 && ratio >= 2 && isRecordDate(effectiveOn) ? { ratio, effectiveOn } : null;
}

const lastDayOf = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** `from` と同じ月日の基準日のうち、`asOf` 以後に最初に来る日。月末は毎年の月末に合わせる。 */
export function nextRecordDate(from: string, asOf: string): string {
  const [year, month, day] = from.split("-").map(Number);
  const isMonthEnd = lastDayOf(year, month) === day;
  for (let y = Number(asOf.slice(0, 4)); ; y++) {
    const last = lastDayOf(y, month);
    const candidate = `${y}-${String(month).padStart(2, "0")}-${String(isMonthEnd ? last : Math.min(day, last)).padStart(2, "0")}`;
    if (candidate >= asOf) return candidate;
  }
}

/**
 * 1 社分の結果を検証し、書き込み計画にする。1 つでも合わない点があれば計画を作らず、
 * 理由をすべて返す (部分的な採用はしない)。
 */
export function planDisclosureUpdate(
  task: DisclosureTask,
  result: DisclosureResult,
  asOf: string,
): { ok: true; plan: DisclosurePlan } | { ok: false; errors: string[] } {
  const errors: string[] = [], notes: string[] = [];
  if (result.taskId !== task.taskId || result.stockCode !== task.stockCode) errors.push("作業の番号か銘柄コードが違います");
  if (result.contractVersion !== DISCLOSURE_CONTRACT_VERSION) errors.push(`仕様の版が違います (${result.contractVersion})`);

  const byTdnet = new Map(task.disclosures.map((d) => [d.tdnetId, { ...d, folded: foldDocument(d.text) }]));
  const rows = new Map(task.rows.map((r) => [r.id, r]));
  const actionTdnetIds = new Set([...[...result.finish, ...result.remove, ...result.rescale, ...result.add].map((a) => a.tdnetId), ...result.add.flatMap((a) => a.alsoTdnetIds)]);

  // --- 開示ごとの扱い ---
  const reviewed = result.reviews.map((r) => r.tdnetId);
  if (new Set(reviewed).size !== reviewed.length || reviewed.length !== byTdnet.size || reviewed.some((id) => !byTdnet.has(id))) {
    errors.push(`開示の扱いは ${[...byTdnet.keys()].join(", ")} を 1 回ずつ書いてください`);
  }
  for (const review of result.reviews) {
    const at = `開示 ${review.tdnetId}`;
    const acted = actionTdnetIds.has(review.tdnetId);
    if (review.outcome === "reflected" && !acted) errors.push(`${at}: reflected なのに、この開示を根拠にした finish / remove / rescale / add がありません`);
    if (review.outcome !== "reflected" && acted) errors.push(`${at}: ${review.outcome} なのに、この開示を根拠に行を変えています`);
    if (review.outcome === "held" && review.recheckOn === null) errors.push(`${at}: held には次に確認する日 (recheckOn) が必要です`);
    if (review.outcome === "no_change" && review.recheckOn !== null) errors.push(`${at}: no_change に recheckOn は付けません`);
    if (isAnnualReportId(review.tdnetId) && (review.outcome === "held" || review.recheckOn !== null)) errors.push(`${at}: 有価証券報告書は held にできず、recheckOn も付けません。行を変えないなら no_change にしてください`);
    if (review.recheckOn !== null && review.recheckOn <= asOf) errors.push(`${at}: recheckOn が ${asOf} より後ではありません`);
    if (review.recheckOn !== null && Number(review.recheckOn.slice(0, 4)) > Number(asOf.slice(0, 4)) + 3) errors.push(`${at}: recheckOn が先すぎます`);
  }

  // --- 今の行の扱い ---
  const handled = [...result.keep, ...result.finish.map((f) => f.id), ...result.remove.map((r) => r.id), ...result.rescale.flatMap((r) => r.ids)];
  if (new Set(handled).size !== handled.length || handled.length !== rows.size || handled.some((id) => !rows.has(id))) {
    errors.push(`今の行 ${[...rows.keys()].join(", ") || "(なし)"} を keep / finish / remove / rescale のどれか 1 つに入れてください`);
  }
  for (const f of result.finish) {
    const row = rows.get(f.id), source = byTdnet.get(f.tdnetId), at = `終了する行 ${f.id}`;
    if (row === undefined || source === undefined) { errors.push(`${at}: 行か開示がありません`); continue; }
    if (isAnnualReportId(f.tdnetId)) { errors.push(`${at}: 有価証券報告書だけでは finish にできません。廃止の発表を読んでください`); continue; }
    if (!isQuoted(source.folded, f.quote)) errors.push(`${at}: 引用が開示の本文にありません`);
    if (!mentionsYearMonth(source.folded, f.lastRecordDate)) notes.push(`${at}: 最後の基準日 ${f.lastRecordDate} の年月が本文にそのままの形で見つかりません`);
    if (row.recordDate !== null) errors.push(`${at}: すでに 1 回限りの行です`);
    if (row.recordMonth !== Number(f.lastRecordDate.slice(5, 7))) errors.push(`${at}: 権利月 ${row.recordMonth} 月と最後の基準日が合いません`);
    if (f.lastRecordDate < asOf) errors.push(`${at}: 最後の基準日が過ぎています。remove にしてください`);
    else if (nextRecordDate(f.lastRecordDate, asOf) !== f.lastRecordDate) errors.push(`${at}: 次の基準日ではまだ終わりません。held にしてください`);
    const review = result.reviews.find((r) => r.tdnetId === f.tdnetId);
    if (review !== undefined && (review.recheckOn === null || review.recheckOn <= f.lastRecordDate)) errors.push(`${at}: 開示 ${f.tdnetId} の recheckOn は最後の基準日より後にしてください`);
  }
  for (const r of result.remove) {
    const source = byTdnet.get(r.tdnetId);
    if (source === undefined) errors.push(`消す行 ${r.id}: 根拠の開示がありません`);
    else if (!isQuoted(source.folded, r.quote)) errors.push(`消す行 ${r.id}: 引用が開示の本文にありません`);
    if (isAnnualReportId(r.tdnetId) && result.add.length === 0) notes.push(`消す行 ${r.id}: 有価証券報告書だけを根拠に、代わりの行なしで消します`);
  }

  // --- 株式分割で株数だけが変わる行 ---
  const rescaled: DisclosurePlan["rescale"] = [];
  for (const { ids, tdnetId, splitQuote, sameQuote } of result.rescale) {
    const at = `株数を読み替える行 ${ids.join(", ")}`, source = byTdnet.get(tdnetId), own = ids.flatMap((id) => rows.get(id) ?? []);
    if (source === undefined || own.length !== ids.length) { errors.push(`${at}: 行か開示がありません`); continue; }
    if (!isQuoted(source.folded, splitQuote)) errors.push(`${at}: splitQuote が開示の本文にありません`);
    if (!isQuoted(source.folded, sameQuote) || !NO_REAL_CHANGE.test(foldText(sameQuote))) errors.push(`${at}: 実質的な変更が無いと書いた箇所を sameQuote に引用してください`);
    const split = readSplit(splitQuote);
    if (split === null) { errors.push(`${at}: 「1株につき○株の割合」と効力発生日が、splitQuote から 1 つに決まりません`); continue; }
    if (split.effectiveOn > asOf) errors.push(`${at}: 分割は ${split.effectiveOn} からです。それまでは held にしてください`);
    // すでに分割後の株数の行をもう一度読み替えないよう、いちばん下の段は前後の株数がどちらも本文にあること。
    const lowest = Math.min(...own.map((r) => r.minShares));
    if (![lowest, lowest * split.ratio].every((shares) => mentionsShares(source.folded, shares))) errors.push(`${at}: 分割前の ${lowest}株 と分割後の ${lowest * split.ratio}株 が、どちらも本文にあるときだけ読み替えられます`);
    for (const row of own) {
      const same = own.filter((r) => r.description === row.description), recordMonths = same.map((r) => r.recordMonth);
      const valueAt = (scale: number) => evaluateCompanyValue(row.description, { minShares: same.map((r) => r.minShares * scale), recordMonths }).value;
      if (row.recordDate !== null) errors.push(`${at}: 行 ${row.id} は 1 回限りの優待です`);
      if (/[0-9万千]株/.test(foldText(row.shortSummary ?? ""))) errors.push(`${at}: 行 ${row.id} の要約に分割前の株数があります。remove と add で作り直してください`);
      if (valueAt(1) !== valueAt(split.ratio)) errors.push(`${at}: 行 ${row.id} は株数を変えると金額の読み方が変わります。remove と add で作り直してください`);
      rescaled.push({ id: row.id, minShares: row.minShares * split.ratio });
    }
    notes.push(`${at}: 株数を ${split.ratio} 倍にします (${split.effectiveOn} の分割)`);
  }

  // --- 追加する行 ---
  type Draft = Omit<PlannedInsert, "estimatedValue" | "publicFacts" | "shortSummary"> & { index: number; summary: string };
  const drafts: Draft[] = [];
  for (const [index, add] of result.add.entries()) {
    const at = `追加 ${index + 1} (${add.minShares}株 ${add.heading})`, sources = [add.tdnetId, ...add.alsoTdnetIds].map((id) => byTdnet.get(id)?.folded);
    if (sources.includes(undefined) || new Set(sources).size !== sources.length) { errors.push(`${at}: 根拠の開示が無いか、同じ開示が 2 回あります`); continue; }
    const inAny = (test: (folded: FoldedText) => boolean) => sources.some((folded) => folded !== undefined && test(folded));
    const quoted = (quote: string) => quote.split(FRAGMENT_SEPARATOR).every((part) => inAny((folded) => isQuoted(folded, part)));
    if (!quoted(add.heading)) errors.push(`${at}: 見出しが開示の本文にありません`);
    for (const line of add.lines) {
      if (!quoted(line.replace(HEADER_UNIT, "$1"))) errors.push(`${at}: 本文に無い行です: ${line}`);
      for (const [, before, unit] of line.matchAll(HEADER_UNIT)) {
        const known = before === "円" ? unit === "分" && FACE_AMOUNT_LINE.test(line) : inAny((folded) => mentions(folded, foldText(unit)));
        if (known) notes.push(`${at}: 表の見出しから「${unit}」を添えています`);
        else errors.push(`${at}: 添えた「${unit}」を開示の表で確かめられません`);
      }
    }
    if (!quoted(add.tierQuote)) errors.push(`${at}: tierQuote が開示の本文にありません`);
    if (!quoted(add.fromQuote)) errors.push(`${at}: fromQuote が開示の本文にありません`);
    // 金額だけを変える開示は株数を書き直さないことがある。同じ開示で置き換える行の株数だけは引き継げる。
    const replacedShares = result.remove.filter((r) => r.tdnetId === add.tdnetId).map((r) => rows.get(r.id)?.minShares);
    if (!inAny((folded) => mentionsShares(folded, add.minShares))) {
      if (replacedShares.includes(add.minShares)) notes.push(`${at}: 株数は開示に無く、置き換える行の ${add.minShares}株 を引き継いでいます`);
      else errors.push(`${at}: ${add.minShares}株 が開示の本文にありません`);
    } else if (!mentionsShares(foldDocument(add.tierQuote), add.minShares)) notes.push(`${at}: tierQuote に ${add.minShares}株 がありません`);
    if (add.sharesValidFrom !== null && add.sharesValidFrom > asOf) errors.push(`${at}: 株数が ${add.sharesValidFrom} の分割・併合の後のものです。それまでは held にしてください`);
    const description = headedDescription(add.heading.trim(), add.lines.map((line) => withPointUnit(line.replace(HEADER_UNIT, "$1$2").split(FRAGMENT_SEPARATOR).map((v) => v.trim()).join(" "))).join("\n"));
    if (new Set(add.schedule.map((s) => s.from)).size !== add.schedule.length) errors.push(`${at}: 基準日が重複しています`);
    for (const s of add.schedule) {
      const month = Number(s.from.slice(5, 7));
      if (!inAny((folded) => mentions(folded, `${month}月`))) errors.push(`${at}: ${month}月 が開示の本文にありません`);
      if (!isAnnualReportId(add.tdnetId) && !inAny((folded) => mentionsYearMonth(folded, s.from))) notes.push(`${at}: 最初の基準日 ${s.from} の年月が本文にそのままの形で見つかりません`);
      if (s.once && s.from < asOf) errors.push(`${at}: 基準日 ${s.from} が過ぎた 1 回限りの優待は追加しません`);
      const next = nextRecordDate(s.from, asOf);
      if (!s.once && s.from > next) errors.push(`${at}: 次の基準日 ${next} ではまだ始まっていません。held にしてください`);
      drafts.push({ index, tdnetId: add.tdnetId, genre: add.genre, minShares: add.minShares, recordMonth: month,
        recordDate: s.once ? s.from : null, description, summary: normalizeSummary(add.shortSummary) });
    }
  }

  // 同じ文言の行は、株数や月の違いで金額の判定が変わる。全行をまとめて判定する。
  const keptDescriptions = new Set(result.keep.map((id) => rows.get(id)?.description));
  const inserts: PlannedInsert[] = [];
  const seen = new Set<string>();
  for (const draft of drafts) {
    const at = `追加 ${draft.index + 1} (${draft.minShares}株)`, source = byTdnet.get(draft.tdnetId)!;
    const identity = JSON.stringify([draft.description, draft.minShares, draft.recordMonth, draft.recordDate]);
    if (seen.has(identity)) { errors.push(`${at}: 同じ行が 2 回あります`); continue; }
    seen.add(identity);
    if (keptDescriptions.has(draft.description)) errors.push(`${at}: 残す行と同じ内容です`);
    const group = drafts.filter((d) => d.description === draft.description);
    const context = { minShares: group.map((d) => d.minShares), recordMonths: group.map((d) => d.recordMonth) };
    const violations = checkSummary(draft.summary);
    if (violations.length > 0) errors.push(`${at}: 要約の書き方: ${formatViolations(violations)}`);
    const missing = missingSummaryConditions(draft.description, draft.summary);
    if (missing.length > 0) errors.push(`${at}: 要約の条件 (選択・保有・抽選・申込) が lines と合いません: ${missing.join(", ")}`);
    if (!isSummaryNumbersGrounded(draft.description, draft.summary, { ...context, recordDates: group.map((d) => d.recordDate) })) errors.push(`${at}: 要約の数字か単位が lines にありません`);
    if (!isSummaryPercentGrounded(draft.description, draft.summary)) errors.push(`${at}: 要約の % が lines にありません`);
    if (isVerbatimCopy(draft.summary, draft.description)) errors.push(`${at}: 要約が lines の丸写しです`);
    const estimatedValue = evaluateCompanyValue(draft.description, context).value;
    const items = summaryItemIssues(draft.description, draft.summary, task.stockName, estimatedValue);
    if (items.length > 0) errors.push(`${at}: 要約の品名か量が見出し・lines と合いません: ${items.join(", ")}`);
    const genre = disclosureGenre({ code: task.stockCode, description: draft.description, summary: draft.summary }, draft.genre);
    if (genre !== draft.genre) notes.push(`${at}: 分野は見出しの品名から ${draft.genre} ではなく ${genre} にしています`);
    inserts.push({ tdnetId: draft.tdnetId, genre, minShares: draft.minShares, recordMonth: draft.recordMonth,
      recordDate: draft.recordDate, description: draft.description, shortSummary: draft.summary,
      estimatedValue,
      publicFacts: buildDisclosureBenefitFacts({ code: task.stockCode, description: draft.description, context, source: sourceOf(source) }) });
  }

  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)] };
  return { ok: true, plan: {
    stockId: task.stockId, stockCode: task.stockCode,
    finish: result.finish.map((f) => ({ id: f.id, recordDate: f.lastRecordDate })),
    removeIds: result.remove.map((r) => r.id),
    rescale: rescaled,
    inserts,
    reviews: result.reviews.map((r) => ({ tdnetId: r.tdnetId, textSha256: byTdnet.get(r.tdnetId)!.textSha256,
      outcome: r.outcome === "already" ? "reflected" : r.outcome, reason: r.reason, recheckOn: r.recheckOn })),
    notes: [...new Set(notes)],
  } };
}
