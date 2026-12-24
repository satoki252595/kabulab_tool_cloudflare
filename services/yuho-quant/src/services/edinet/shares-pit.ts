/**
 * 時点発行済株式数 (point-in-time shares) の XBRL 抽出。
 *
 * 有価証券報告書 (120/130)・四半期報告書 (140/150)・半期報告書 (160/170) の
 * type=1 ZIP から、【発行済株式】表の発行済株式総数 (期末現在・提出日現在) と
 * 【自己株式等】表の自己株式等合計 (期末現在) を原文実数のまま取り出す。
 * 対象要素は3つだけに限定する:
 *   - NumberOfIssuedSharesAsOfFiscalYearEndIssuedSharesTotalNumberOfSharesEtc
 *     (列名は FiscalYearEnd だが四半期・半期では四半期末/中間期末現在を指す。
 *      基準日は stem と期末 instant で確定し、要素名からは決めない)
 *   - NumberOfIssuedSharesAsOfFilingDateIssuedSharesTotalNumberOfSharesEtc
 *   - TotalNumberOfSharesHeldTreasurySharesEtc (次元なし合計のみ。holder 行は内訳)
 * 主要経営指標の TotalNumberOfIssuedSharesSummaryOfBusinessResults は
 * decimals="-2" 等の丸めがあり得るため保存対象にしない。
 *
 * 資格を確定できない文書は held、対象要素が無い文書は not-observed として
 * 返し、値を推測で埋めない (CLAUDE.md ルール1/2)。既存の issued-shares.ts
 * (保有明細向け診断) とは独立で、そちらの挙動は変えない。
 */
import { createHash } from "node:crypto";
import { unzip, type ZipEntries } from "./zip.js";
import { isUnassignedEdinetSecCode, secCodeToTicker } from "./types.js";

const INSTANCE_NS = "http://www.xbrl.org/2003/instance";
const DIMENSION_NS = "http://xbrl.org/2006/xbrldi";
const JPCRP_NS_RE = /^http:\/\/disclosure\.edinet-fsa\.go\.jp\/taxonomy\/jpcrp\/\d{4}-\d{2}-\d{2}\/jpcrp_cor$/;
const JPDEI_NS_RE = /^http:\/\/disclosure\.edinet-fsa\.go\.jp\/taxonomy\/jpdei\/\d{4}-\d{2}-\d{2}\/jpdei_cor$/;

const EL_ISSUED_PERIOD_END = "NumberOfIssuedSharesAsOfFiscalYearEndIssuedSharesTotalNumberOfSharesEtc";
const EL_ISSUED_FILING_DATE = "NumberOfIssuedSharesAsOfFilingDateIssuedSharesTotalNumberOfSharesEtc";
const EL_TREASURY_TOTAL = "TotalNumberOfSharesHeldTreasurySharesEtc";
/** 議決権表の発行済株式数。【自己株式等】数値が無い文書で自己株式0の証明にだけ使う。 */
const EL_VOTING_ISSUED = "NumberOfSharesIssuedSharesVotingRights";
const TARGET_ELEMENTS = [EL_ISSUED_PERIOD_END, EL_ISSUED_FILING_DATE, EL_TREASURY_TOTAL, EL_VOTING_ISSUED] as const;

export interface SharesPitIdentity {
  docId: string;
  /** 銘柄コード4文字 */
  code: string;
  edinetCode: string;
  /** 120/130/140/150/160/170 */
  docTypeCode: string;
  /** EDINET 一覧の原文 'YYYY-MM-DD HH:MM' (JST) */
  submitDateTime: string;
}

export interface SharesPitFact {
  metric: "issued" | "treasury";
  basisKind: "period-end" | "filing-date" | "record-date";
  basisDate: string;
  shareScope: "ordinary" | "all-classes" | "other-class";
  /** 次元メンバー QName。次元なしは空文字列 */
  classKey: string;
  shares: number;
  element: string;
  contextRef: string;
  /** 同一値の重複 fact を畳んだ件数 (通常1) */
  occurrences: number;
}

export type SharesPitResult =
  | {
      status: "ok";
      periodEnd: string;
      /** 原文 FilingDateInstant の日付 (訂正文書では原本の提出日) */
      filingDate: string;
      /** DEI の事業年度末 */
      fiscalYearEnd: string;
      facts: SharesPitFact[];
      zipSha256: string;
      instanceFile: string;
    }
  | { status: "not-observed"; reason: string; periodEnd: string | null; zipSha256: string }
  | { status: "held"; reason: string; periodEnd: string | null; zipSha256: string };

const sha256 = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
const esc = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isDate = (v: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00Z`)) &&
  new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

/** submitDateTime 原文 (JST 'YYYY-MM-DD HH:MM') を真の UTC epoch 秒へ。形式不正は throw。 */
export function submitDateTimeToEpoch(raw: string): number {
  const m = /^(\d{4}-\d{2}-\d{2}) ([01]\d|2[0-3]):([0-5]\d)$/.exec(raw);
  if (m === null || !isDate(m[1])) throw new Error(`submitDateTime 形式が不正: ${raw}`);
  const ms = Date.parse(`${m[1]}T${m[2]}:${m[3]}:00+09:00`);
  if (!Number.isFinite(ms)) throw new Error(`submitDateTime を変換できません: ${raw}`);
  return Math.floor(ms / 1000);
}

function attributes(raw: string): Record<string, string> | null {
  const out: Record<string, string> = {};
  const re = /([A-Za-z_][\w.:-]*)\s*=\s*(["'])([^"'<>]*)\2/g;
  let end = 0;
  for (const m of raw.matchAll(re)) {
    if (raw.slice(end, m.index).trim() !== "" || m[1] in out) return null;
    out[m[1]] = m[3];
    end = m.index + m[0].length;
  }
  return raw.slice(end).trim() === "" ? out : null;
}

interface Native {
  filename: string;
  masked: string;
  resolve(qname: string): { namespace: string; name: string } | null;
  prefixFor(namespaceRe: RegExp): string | null;
}

/** コメント/CDATA を原文位置のままマスクし、root の xmlns だけで解決する。 */
function nativeSource(filename: string, bytes: Buffer): Native {
  const raw = bytes.toString("utf8");
  const masked = raw.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, (m) => " ".repeat(m.length));
  const root = /^\uFEFF?\s*(?:<\?xml[^>]*>\s*)?<([\w.-]+:xbrl|html)\b([^>]*)>/.exec(masked);
  const rootAttrs = root === null ? null : attributes(root[2]);
  const enclosed = root !== null && masked.trimEnd().endsWith(`</${root[1]}>`) && !/<!DOCTYPE|<!ENTITY/i.test(masked);
  const boundOnce = (prefix: string) =>
    [...masked.matchAll(new RegExp(`\\bxmlns:${esc(prefix)}\\s*=`, "g"))].length === 1;
  return {
    filename,
    masked,
    resolve(qname) {
      const parts = /^([A-Za-z_][\w.-]*):([A-Za-z_][\w.-]*)$/.exec(qname);
      if (!enclosed || rootAttrs === null || parts === null) return null;
      const ns = rootAttrs[`xmlns:${parts[1]}`];
      if (ns === undefined || !boundOnce(parts[1])) return null;
      return { namespace: ns, name: parts[2] };
    },
    prefixFor(namespaceRe) {
      if (rootAttrs === null) return null;
      const hits = Object.entries(rootAttrs).filter(
        ([k, v]) => k.startsWith("xmlns:") && namespaceRe.test(v)
      );
      if (hits.length !== 1) return null;
      const prefix = hits[0][0].slice("xmlns:".length);
      return boundOnce(prefix) ? prefix : null;
    },
  };
}

interface ContextDef {
  entity: string;
  instant: string;
  /** 次元が無い文脈は空配列 */
  dimensions: Array<{ axisNs: string; axisName: string; memberNs: string; memberName: string; memberQName: string }>;
}

/** instance と同 stem header の全定義を集め、一致する文脈だけを確定する。 */
function lookupContext(natives: readonly Native[], id: string): ContextDef | "missing" | "conflict" {
  const found: ContextDef[] = [];
  for (const native of natives) {
    const re = /<([A-Za-z_][\w.-]*):context\b([^>]*)>([\s\S]*?)<\/\1:context\s*>/g;
    for (const m of native.masked.matchAll(re)) {
      const a = attributes(m[2]);
      if (a?.id !== id) continue;
      if (native.resolve(`${m[1]}:context`)?.namespace !== INSTANCE_NS || Object.keys(a).join() !== "id") return "conflict";
      const p = esc(m[1]);
      const shape = new RegExp(
        `^\\s*<${p}:entity>\\s*<${p}:identifier\\s+scheme=(["'])http:\\/\\/disclosure\\.edinet-fsa\\.go\\.jp\\1\\s*>\\s*(E\\d{5}-\\d{3})\\s*<\\/${p}:identifier>\\s*<\\/${p}:entity>\\s*<${p}:period>\\s*<${p}:instant>\\s*(\\d{4}-\\d{2}-\\d{2})\\s*<\\/${p}:instant>\\s*<\\/${p}:period>\\s*(?:<${p}:scenario>([\\s\\S]*?)<\\/${p}:scenario>\\s*)?$`
      ).exec(m[3]);
      if (shape === null || !isDate(shape[3])) return "conflict";
      const def: ContextDef = { entity: shape[2], instant: shape[3], dimensions: [] };
      if (shape[4] !== undefined) {
        const dims = [...shape[4].matchAll(/<([\w.-]+):explicitMember\s+dimension=(["'])([\w.:-]+)\2\s*>\s*([\w.:-]+)\s*<\/\1:explicitMember>/g)];
        const rest = shape[4].replace(/<[\w.-]+:explicitMember\s+dimension=(["'])[\w.:-]+\1\s*>\s*[\w.:-]+\s*<\/[\w.-]+:explicitMember>/g, "");
        if (dims.length === 0 || rest.trim() !== "") return "conflict";
        for (const d of dims) {
          const axis = native.resolve(d[3]);
          const member = native.resolve(d[4]);
          if (native.resolve(`${d[1]}:explicitMember`)?.namespace !== DIMENSION_NS || axis === null || member === null) return "conflict";
          def.dimensions.push({ axisNs: axis.namespace, axisName: axis.name, memberNs: member.namespace, memberName: member.name, memberQName: d[4] });
        }
      }
      found.push(def);
    }
  }
  if (found.length === 0) return "missing";
  const first = JSON.stringify(found[0]);
  return found.every((f) => JSON.stringify(f) === first) ? found[0] : "conflict";
}

function lookupUnitIsShares(natives: readonly Native[], id: string): boolean {
  let seen = false;
  for (const native of natives) {
    const re = /<([A-Za-z_][\w.-]*):unit\b([^>]*)>([\s\S]*?)<\/\1:unit\s*>/g;
    for (const m of native.masked.matchAll(re)) {
      const a = attributes(m[2]);
      if (a?.id !== id) continue;
      seen = true;
      if (Object.keys(a).join() !== "id" || native.resolve(`${m[1]}:unit`)?.namespace !== INSTANCE_NS) return false;
      const p = esc(m[1]);
      const meas = new RegExp(`^\\s*<${p}:measure>\\s*([\\w.:-]+)\\s*<\\/${p}:measure>\\s*$`).exec(m[3]);
      const resolved = meas === null ? null : native.resolve(meas[1]);
      if (resolved?.namespace !== INSTANCE_NS || resolved.name !== "shares") return false;
    }
  }
  return seen;
}

function deiValue(native: Native, prefix: string, name: string): string | null {
  const re = new RegExp(`<${esc(prefix)}:${name}\\b([^>]*)>([^<]*)<\\/${esc(prefix)}:${name}\\s*>`, "g");
  const hits = [...native.masked.matchAll(re)];
  if (hits.length !== 1) return null;
  const a = attributes(hits[0][1]);
  if (a?.contextRef !== "FilingDateInstant") return null;
  return hits[0][2].trim();
}

const STEM_RE = /^XBRL\/PublicDoc\/(jpcrp030000-asr|jpcrp040000-asr|jpcrp040300-q1r|jpcrp040300-q2r|jpcrp040300-q3r|jpcrp040300-ssr)-\d{3}_(E\d{5}-\d{3})_(\d{4}-\d{2}-\d{2})_(\d{2})_(\d{4}-\d{2}-\d{2})\.xbrl$/;
/** 表紙の提出日と EDINET の提出日時のずれを、同じ書類の予定日とみなす上限。 */
const MAX_COVER_DATE_GAP_DAYS = 7;
const STEM_DOC_TYPES: Record<string, readonly string[]> = {
  "jpcrp030000-asr": ["120", "130"],
  // 第四号様式 (法24条3項に基づく有価証券報告書。上場直前の提出など)
  "jpcrp040000-asr": ["120", "130"],
  "jpcrp040300-q1r": ["140", "150"],
  // 半期報告書 (160/170) を第2四半期の様式名のまま提出する会社がある
  "jpcrp040300-q2r": ["140", "150", "160", "170"],
  "jpcrp040300-q3r": ["140", "150"],
  "jpcrp040300-ssr": ["160", "170"],
};

export function parseSharesPit(
  zip: Buffer,
  identity: SharesPitIdentity,
  existingEntries?: ZipEntries
): SharesPitResult {
  const zipSha256 = sha256(zip);
  const held = (reason: string, periodEnd: string | null = null): SharesPitResult =>
    ({ status: "held", reason, periodEnd, zipSha256 });
  const submit = /^(\d{4}-\d{2}-\d{2}) ([01]\d|2[0-3]):([0-5]\d)$/.exec(identity.submitDateTime);
  if (submit === null || !isDate(submit[1])) return held("submitDateTime 形式が不正です");
  let entries: ZipEntries;
  try {
    entries = existingEntries ?? unzip(zip, { maxEntries: 5000, maxExpandedBytes: 64 * 1024 * 1024 });
  } catch (e) {
    return held(`ZIP を展開できません: ${e instanceof Error ? e.message : String(e)}`);
  }
  const publics = [...entries.keys()].filter((n) => /\/PublicDoc\/[^/]+\.xbrl$/.test(n));
  if (publics.length !== 1) return held("PublicDoc XBRL を一意に特定できません");
  const instanceFile = publics[0];
  const stem = STEM_RE.exec(instanceFile);
  if (stem === null) return held("対象様式の stem ではありません", null);
  const [, stemKind, stemEntity, periodEnd, revision, stemSubmitDate] = stem;
  if (!STEM_DOC_TYPES[stemKind].includes(identity.docTypeCode)) {
    return held(`stem ${stemKind} と docTypeCode ${identity.docTypeCode} が不一致です`, periodEnd);
  }
  if (stemEntity !== `${identity.edinetCode}-000`) return held("stem の提出者が不一致です", periodEnd);
  if (!isDate(periodEnd) || !isDate(stemSubmitDate)) return held("stem の期間末/提出日が日付ではありません", periodEnd);
  if (stemSubmitDate !== submit[1]) {
    // 表紙の提出日は予定日のまま書かれ、実際の提出と数日ずれることがある。書類は docID で取得し、
    // 提出者・期間末・証券コードも照合するので、原報/訂正の版数が合い、ずれが小さければ同じ書類として扱う。
    const original = ["120", "140", "160"].includes(identity.docTypeCode);
    const days = Math.abs(Date.parse(stemSubmitDate) - Date.parse(submit[1])) / 86_400_000;
    if ((revision === "01") !== original || days > MAX_COVER_DATE_GAP_DAYS) {
      return held("stem の期間末/提出日が一覧メタと不一致です", periodEnd);
    }
  }
  const instanceBytes = entries.get(instanceFile);
  if (instanceBytes === undefined) return held("instance が欠測です", periodEnd);
  const instance = nativeSource(instanceFile, instanceBytes);
  const stemBase = instanceFile.replace(/^XBRL\/PublicDoc\//, "").replace(/\.xbrl$/, "");
  const headers = [...entries.keys()].filter(
    (n) => /^XBRL\/PublicDoc\/\d+_header_/.test(n) && (n.endsWith(`_${stemBase}_ixbrl.htm`) || n.endsWith(`_${stemBase}_ixbrl.html`))
  );
  const natives: Native[] = [instance, ...headers.map((n) => nativeSource(n, entries.get(n)!))];

  const jpcrpPrefix = instance.prefixFor(JPCRP_NS_RE);
  const deiPrefix = instance.prefixFor(JPDEI_NS_RE);
  if (jpcrpPrefix === null || deiPrefix === null) return held("公式 jpcrp/jpdei namespace を確定できません", periodEnd);
  const deiEdinet = deiValue(instance, deiPrefix, "EDINETCodeDEI");
  const deiSec = deiValue(instance, deiPrefix, "SecurityCodeDEI");
  const fiscalYearEnd = deiValue(instance, deiPrefix, "CurrentFiscalYearEndDateDEI");
  if (deiEdinet !== identity.edinetCode) return held("DEI の EDINET コードが不一致です", periodEnd);
  if (deiSec === null || isUnassignedEdinetSecCode(deiSec) || secCodeToTicker(deiSec) !== identity.code) {
    return held("DEI の証券コードが不一致または未割当です", periodEnd);
  }
  if (fiscalYearEnd === null || !isDate(fiscalYearEnd)) return held("DEI の事業年度末を確定できません", periodEnd);
  if (stemKind.endsWith("-asr") && fiscalYearEnd !== periodEnd) {
    return held("有報の事業年度末と stem 期間末が不一致です", periodEnd);
  }
  const filingCtx = lookupContext(natives, "FilingDateInstant");
  if (filingCtx === "missing" || filingCtx === "conflict") return held("FilingDateInstant 文脈を確定できません", periodEnd);
  if (filingCtx.entity !== stemEntity || filingCtx.dimensions.length !== 0) {
    return held("FilingDateInstant 文脈の主体/次元が不正です", periodEnd);
  }
  const filingDate = filingCtx.instant;

  const factRe = new RegExp(
    `<${esc(jpcrpPrefix)}:(${TARGET_ELEMENTS.join("|")})\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/${esc(jpcrpPrefix)}:\\1\\s*>)`,
    "g"
  );
  const openings = [...instance.masked.matchAll(new RegExp(`<${esc(jpcrpPrefix)}:(${TARGET_ELEMENTS.join("|")})\\b`, "g"))];
  const matches = [...instance.masked.matchAll(factRe)];
  if (openings.length !== matches.length) return held("対象要素の開始/終端が未完です", periodEnd);
  if (matches.length === 0) {
    return { status: "not-observed", reason: "対象の株式数要素がありません", periodEnd, zipSha256 };
  }
  if (matches.length > 64) return held("対象要素の件数が上限を超えています", periodEnd);

  interface Candidate extends SharesPitFact { unitRef: string }
  const candidates: Candidate[] = [];
  const votingFacts: Array<{ shares: number; ctx: ContextDef; contextRef: string }> = [];
  const treasuryRowFacts: Array<{ shares: number; memberQName: string; contextRef: string; instant: string }> = [];
  let nilFacts = 0;
  for (const m of matches) {
    const element = m[1];
    const a = attributes(m[2]);
    if (a === null) return held(`対象要素の属性が不正です: ${element}`, periodEnd);
    if (a["xsi:nil"] === "true") { nilFacts++; continue; }
    if (Object.keys(a).some((k) => !["contextRef", "unitRef", "decimals", "id"].includes(k))) {
      return held(`対象要素に想定外の属性があります: ${element}`, periodEnd);
    }
    const contextRef = a.contextRef, unitRef = a.unitRef;
    if (contextRef === undefined || unitRef === undefined) return held(`対象要素の文脈/単位参照が欠測です: ${element}`, periodEnd);
    if (!["0", "INF"].includes(a.decimals ?? "")) return held(`対象要素の decimals が実数精度ではありません: ${element}`, periodEnd);
    const raw = (m[3] ?? "").trim();
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) return held(`対象要素の値が非負整数ではありません: ${element}`, periodEnd);
    if (!lookupUnitIsShares(natives, unitRef)) return held(`対象要素の単位が shares ではありません: ${element}`, periodEnd);
    const ctx = lookupContext(natives, contextRef);
    if (ctx === "missing" || ctx === "conflict") return held(`対象要素の文脈を確定できません: ${element}`, periodEnd);
    if (ctx.entity !== stemEntity) return held(`対象要素の文脈主体が不一致です: ${element}`, periodEnd);
    const shares = Number(raw);
    if (element === EL_VOTING_ISSUED) {
      votingFacts.push({ shares, ctx, contextRef });
      continue;
    }
    if (element === EL_TREASURY_TOTAL) {
      const isBreakdown = ctx.dimensions.length === 1 &&
        JPCRP_NS_RE.test(ctx.dimensions[0].axisNs) && ctx.dimensions[0].axisName === "SequentialNumbersAxis";
      if (isBreakdown) {
        treasuryRowFacts.push({ shares, memberQName: ctx.dimensions[0].memberQName, contextRef, instant: ctx.instant });
        continue; // holder 行の内訳。合計がある間は内訳自体は保存しない
      }
      if (ctx.dimensions.length !== 0) {
        return held("自己株式等合計の文脈が次元なしではありません", periodEnd);
      }
      // 基準日 (株主名簿の基準日等) が期末と違う会社は record-date として分ける。
      if (ctx.instant > filingDate) return held("自己株式等の基準日が提出日より後です", periodEnd);
      candidates.push({ metric: "treasury",
        basisKind: ctx.instant === periodEnd ? "period-end" : "record-date",
        basisDate: ctx.instant,
        shareScope: "all-classes", classKey: "", shares, element, contextRef, occurrences: 1, unitRef });
      continue;
    }
    if (ctx.instant !== filingDate) return held(`発行済株式の文脈時点が提出日文脈ではありません: ${element}`, periodEnd);
    let shareScope: SharesPitFact["shareScope"];
    let classKey: string;
    if (ctx.dimensions.length === 0) {
      shareScope = "all-classes"; classKey = "";
    } else if (ctx.dimensions.length === 1 && JPCRP_NS_RE.test(ctx.dimensions[0].axisNs) &&
      ctx.dimensions[0].axisName === "ClassesOfSharesAxis") {
      const d = ctx.dimensions[0];
      classKey = d.memberQName;
      shareScope = JPCRP_NS_RE.test(d.memberNs) && d.memberName === "OrdinaryShareMember" ? "ordinary" : "other-class";
    } else {
      return held(`発行済株式の文脈次元が想定外です: ${element}`, periodEnd);
    }
    // 「提出日現在」が実際の提出より後の日付なら、その時点の実績ではないので保存しない。期末現在だけを使う。
    if (element === EL_ISSUED_FILING_DATE && filingDate > submit[1]) continue;
    candidates.push({
      metric: "issued",
      basisKind: element === EL_ISSUED_PERIOD_END ? "period-end" : "filing-date",
      basisDate: element === EL_ISSUED_PERIOD_END ? periodEnd : filingDate,
      shareScope, classKey, shares, element, contextRef, occurrences: 1, unitRef,
    });
  }
  if (candidates.length === 0) {
    return { status: "not-observed", reason: nilFacts > 0 ? "対象要素が全て nil です" : "資格化できた株式数要素がありません", periodEnd, zipSha256 };
  }

  // 【自己株式等】の次元なし合計が無い文書の自己株式は、同じ原本の別の表から
  // 来歴つきで資格化する (classKey で由来を区別する):
  //  (a) holder 内訳行の合計 = 表の合計行そのもの (classKey "holder-rows-sum")
  //  (b) 議決権表の普通株自己株式区分 (classKey はそのメンバー QName)
  //  (c) 議決権表の区分合計が総数に一致し自己株式区分が現れない場合は 0
  //      (classKey "voting-table-exhaustion")
  if (!candidates.some((c) => c.metric === "treasury" && c.basisKind === "period-end")) {
    const votingAtPeriodEnd = votingFacts.filter((v) => v.ctx.instant === periodEnd);
    const categoryFacts = votingAtPeriodEnd.filter((v) =>
      v.ctx.dimensions.length === 1 && JPCRP_NS_RE.test(v.ctx.dimensions[0].axisNs) &&
      v.ctx.dimensions[0].axisName === "CategoriesIssuedSharesAxis");
    const treasuryish = categoryFacts.filter((v) => v.ctx.dimensions[0].memberName.includes("TreasuryShares"));
    const ordinaryTreasury = treasuryish.find((v) =>
      v.ctx.dimensions[0].memberName === "OrdinarySharesTreasurySharesSharesWithFullVotingRightsTreasurySharesEtcMember");
    if (treasuryRowFacts.length > 0) {
      const totalInstants = new Set(
        candidates.filter((c) => c.metric === "treasury").map((c) => c.basisDate));
      const byInstant = new Map<string, typeof treasuryRowFacts>();
      for (const r of treasuryRowFacts) byInstant.set(r.instant, [...(byInstant.get(r.instant) ?? []), r]);
      for (const [instant, rowsAt] of byInstant) {
        if (totalInstants.has(instant)) continue;
        if (instant > filingDate) return held("自己株式等の内訳行の基準日が提出日より後です", periodEnd);
        const members = new Set(rowsAt.map((r) => r.memberQName));
        if (members.size !== rowsAt.length) return held("自己株式等の内訳行が重複しています", periodEnd);
        candidates.push({
          metric: "treasury",
          basisKind: instant === periodEnd ? "period-end" : "record-date",
          basisDate: instant,
          shareScope: "all-classes", classKey: "holder-rows-sum",
          shares: rowsAt.reduce((s, r) => s + r.shares, 0),
          element: EL_TREASURY_TOTAL, contextRef: rowsAt[0].contextRef,
          occurrences: rowsAt.length, unitRef: "shares",
        });
      }
    }
    if (ordinaryTreasury !== undefined) {
      candidates.push({
        metric: "treasury", basisKind: "period-end", basisDate: periodEnd,
        shareScope: "ordinary", classKey: ordinaryTreasury.ctx.dimensions[0].memberQName,
        shares: ordinaryTreasury.shares, element: EL_VOTING_ISSUED,
        contextRef: ordinaryTreasury.contextRef, occurrences: 1, unitRef: "shares",
      });
    } else if (!treasuryRowFacts.some((r) => r.instant === periodEnd) && treasuryish.length === 0) {
      const totals = votingAtPeriodEnd.filter((v) => v.ctx.dimensions.length === 0);
      const categorySum = categoryFacts.reduce((s, v) => s + v.shares, 0);
      if (totals.length === 1 && categoryFacts.length > 0 && categorySum === totals[0].shares) {
        candidates.push({
          metric: "treasury", basisKind: "period-end", basisDate: periodEnd,
          shareScope: "ordinary", classKey: "voting-table-exhaustion",
          shares: 0, element: EL_VOTING_ISSUED, contextRef: totals[0].contextRef,
          occurrences: 1, unitRef: "shares",
        });
      }
    }
  }

  // 同一スロット (metric×basis×class) は同値だけ畳み、異値は保留する。
  const bySlot = new Map<string, Candidate>();
  for (const c of candidates) {
    const key = `${c.metric}\0${c.basisKind}\0${c.classKey}`;
    const prev = bySlot.get(key);
    if (prev === undefined) { bySlot.set(key, c); continue; }
    if (prev.shares !== c.shares) return held(`同一スロットに異なる値があります: ${key.replaceAll("\0", "/")}`, periodEnd);
    prev.occurrences++;
  }
  const facts: SharesPitFact[] = [...bySlot.values()].map(({ unitRef: _u, ...f }) => f);

  // 総数 = 種類別合計 (両方ある場合) と自己株式 <= 発行済総数を原典内で照合する。
  for (const basisKind of ["period-end", "filing-date"] as const) {
    const issues = facts.filter((f) => f.metric === "issued" && f.basisKind === basisKind);
    const total = issues.find((f) => f.shareScope === "all-classes");
    const classes = issues.filter((f) => f.shareScope !== "all-classes");
    if (total !== undefined && classes.length > 0) {
      const sum = classes.reduce((s, f) => s + f.shares, 0);
      if (classes.some((f) => f.shares > total.shares)) return held("種類別株数が総数を上回ります", periodEnd);
      if (classes.length > 1 && sum !== total.shares) return held("種類別株数の合計が総数と不一致です", periodEnd);
      if (classes.length === 1 && classes[0].shareScope === "other-class" && sum === total.shares) {
        return held("普通株が無くその他種類だけが総数と一致します", periodEnd);
      }
    }
  }
  const issuedTotalPe = facts.find((f) => f.metric === "issued" && f.basisKind === "period-end" && f.shareScope === "all-classes");
  const treasury = facts.find((f) => f.metric === "treasury");
  if (issuedTotalPe !== undefined && treasury !== undefined && treasury.shares > issuedTotalPe.shares) {
    return held("自己株式等合計が発行済株式総数を上回ります", periodEnd);
  }
  facts.sort((x, y) => `${x.metric}${x.basisKind}${x.classKey}`.localeCompare(`${y.metric}${y.basisKind}${y.classKey}`));
  return { status: "ok", periodEnd, filingDate, fiscalYearEnd, facts, zipSha256, instanceFile };
}
