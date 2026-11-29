/**
 * 自社株買い開示 PDF 本文から取得上限 (株数・金額・期間) を決定論的に
 * 抽出する (ルール1/2: 抽出できなければ捏造せず null)。
 *
 * 決議開示の定型表だけを狙う:
 * - 「取得し得る株式の総数 / 取得する株式の総数 N株」
 * - 「株式の取得価額の総額 / 取得価格の総額 N円」 (億・万の単位表記も可)
 * - 「取得期間 YYYY年M月D日～YYYY年M月D日」
 *
 * 状況・終了開示の「(ご参考) 決議内容」再掲も同じ定型で書かれるため、
 * 種別を問わず同じ抽出を試みる。本文中に異なる値が複数現れる場合は
 * どれが上限か決められないので、その項目は null にする (推測しない)。
 * 期間は実在日で開始≦終了のものだけを採用する。
 */

export type ExtractionStatus = "ok" | "partial" | "not_found";

export interface BuybackLimits {
  status: ExtractionStatus;
  /** 取得する株式の総数 (上限、株) */
  maxShares: number | null;
  /** 株式の取得価額の総額 (上限、円) */
  maxAmountYen: number | null;
  /** 取得期間の開始日 YYYY-MM-DD */
  periodFrom: string | null;
  /** 取得期間の終了日 YYYY-MM-DD */
  periodTo: string | null;
}

/** PDF テキスト抽出の文字間スペース・全角表記を潰して定型照合できる形にする。 */
export function normalizePdfTextForLimits(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, "");
}

function parseGroupedInt(raw: string): number | null {
  const digits = raw.replace(/,/g, "");
  if (!/^\d+$/.test(digits)) return null;
  const n = Number(digits);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** 「20億円」「2.5億円」「5,000万円」「2,000,000,000円」を円の整数にする。 */
function parseYenAmount(numRaw: string, unit: string | undefined): number | null {
  const cleaned = numRaw.replace(/,/g, "");
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const base = Number(cleaned);
  if (!Number.isFinite(base) || base <= 0) return null;
  const multiplier = unit === "億" ? 100_000_000 : unit === "万" ? 10_000 : 1;
  // 単位なし表記に小数は来ない。来たら金額として扱わない。
  if (multiplier === 1 && cleaned.includes(".")) return null;
  const yen = base * multiplier;
  return Number.isSafeInteger(yen) && yen > 0 ? yen : null;
}

function uniqueValue<T>(values: T[]): T | null {
  const distinct = [...new Set(values)];
  return distinct.length === 1 ? distinct[0]! : null;
}

const SHARES_RE =
  /(?:取得し得る株式の総数|取得する株式の総数|取得予定株式数)([\d,]+)(万)?株/g;
/**
 * 金額は「(上限)」併記のときだけ拾う。実測 (2026-11-29) では結果・終了
 * 開示の実績欄も「株式の取得価額の総額 N円」を使うため、「株式の」の
 * 有無では上限と実績を分けられない。決議表・再掲表は「(上限)」を
 * 併記するのが定型なので、それを必須にする (拾い漏れは not_found で正直に残す)。
 */
const AMOUNT_RES = [
  /(?:株式の)?取得(?:価額|価格)の総額([\d,]+(?:\.\d+)?)(億|万)?円\(上限\)/g,
] as const;
const PERIOD_RE =
  /取得期間(\d{4})年(\d{1,2})月(\d{1,2})日(?:から|[~\-〜])?(\d{4})年(\d{1,2})月(\d{1,2})日/g;

function toIsoDate(y: string, m: string, d: string): string | null {
  const iso = `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  const ms = Date.parse(`${iso}T00:00:00Z`);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10) === iso ? iso : null;
}

/**
 * 本文テキストから取得上限を抽出する。`text` は抽出済み本文
 * (呼び出し側が 0 文字を `no_text` として区別する)。
 */
export function extractBuybackLimits(text: string): BuybackLimits {
  const t = normalizePdfTextForLimits(text);

  const shareValues: number[] = [];
  for (const m of t.matchAll(SHARES_RE)) {
    const n = parseGroupedInt(m[1]!);
    if (n === null) continue;
    shareValues.push(m[2] === "万" ? n * 10_000 : n);
  }
  const maxShares = uniqueValue(shareValues);

  const amountValues: number[] = [];
  for (const re of AMOUNT_RES) {
    for (const m of t.matchAll(re)) {
      const yen = parseYenAmount(m[1]!, m[2]);
      if (yen !== null) amountValues.push(yen);
    }
  }
  const maxAmountYen = uniqueValue(amountValues);

  const periods: string[] = [];
  for (const m of t.matchAll(PERIOD_RE)) {
    const from = toIsoDate(m[1]!, m[2]!, m[3]!);
    const to = toIsoDate(m[4]!, m[5]!, m[6]!);
    if (from === null || to === null || from > to) continue;
    periods.push(`${from}/${to}`);
  }
  const period = uniqueValue(periods);
  const periodFrom = period === null ? null : period.slice(0, 10);
  const periodTo = period === null ? null : period.slice(11);

  const found =
    (maxShares !== null ? 1 : 0) +
    (maxAmountYen !== null ? 1 : 0) +
    (period !== null ? 1 : 0);
  return {
    status: found === 3 ? "ok" : found > 0 ? "partial" : "not_found",
    maxShares,
    maxAmountYen,
    periodFrom,
    periodTo,
  };
}
