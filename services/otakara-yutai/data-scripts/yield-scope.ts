/**
 * 優待の1行を、年間の優待利回りにどう数えるかを掲載文だけから決める純関数群。
 *
 * 利回りは「最少の株数を買った人が、1年に受け取る額」を示す。次の行をそのまま足すと、
 * 誰も1年では受け取れない額になる:
 *   - 一回限りの優待 (「※2026年10月末限定」)
 *   - 数年に1回の優待 (「5年ごと」)
 *   - もらえない権利月の行 (権利月は3月と9月だが「3月末のみ」)
 *   - 長く持つ人だけの上乗せ (「長期保有者向け」「【3年以上保有】」)
 *
 * 月次の再構築 (`src/cron/monthly.ts`) と個別の再計算 (`recompute-yields.ts`) は、
 * どちらも `yieldBenefit` で行を選び、`calcYutaiYield` で割る。
 */
import { normalizeNumeric } from "./grant-amount.js";
import { splitHeadedDescription, trustedCompanyYieldValue } from "./estimated-value-guard.js";

const DATE = String.raw`(?:([0-9]{4})\s*年\s*)?([0-9]{1,2})\s*月\s*(末日?|([0-9]{1,2})\s*日)`;
/** 「※2026年9月末日・2027年3月末日限定」「※2026年12月末限り」「※2026年10月末のみの特別優待」。 */
const LIMITED = new RegExp(String.raw`※\s*(${DATE}(?:\s*[・、]\s*${DATE})*)\s*(?:限定|限り|のみの特別優待)`);

/**
 * 一回限りと書かれた優待の実基準日 (YYYY-MM-DD)。書かれていなければ null。
 *
 * 日付が、その優待のすべての権利月に1つずつ書かれているときだけ採る。「2027年8月末限りで
 * 終了」のような、それまで毎回続く優待 (権利月が2月と8月) を一回限りにしない。
 */
export function limitedRecordDate(description: string, recordMonth: number, recordMonths: readonly number[]): string | null {
  const { heading, body } = splitHeadedDescription(description);
  const found = LIMITED.exec(normalizeNumeric(heading ?? "")) ?? LIMITED.exec(normalizeNumeric(body));
  if (found === null) return null;
  const dates = new Map<number, string>();
  for (const m of found[1].matchAll(new RegExp(DATE, "g"))) {
    if (m[1] === undefined) return null;
    const year = Number(m[1]), month = Number(m[2]);
    if (month < 1 || month > 12 || dates.has(month)) return null;
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const day = m[4] === undefined ? last : Number(m[4]);
    if (day < 1 || day > last) return null;
    dates.set(month, `${m[1]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
  }
  if (recordMonths.some((month) => !dates.has(month))) return null;
  const date = dates.get(recordMonth);
  return date === undefined ? null : date;
}

/** 数年に1回だけ受け取れる優待か (「5年ごと」「5年経過毎」「保有年数が5年を迎えた年」)。 */
export function isMultiYearGrant(description: string): boolean {
  const { heading, body } = splitHeadedDescription(description);
  const labels = [heading ?? "", ...(normalizeNumeric(body).match(/^【[^】\n]*】/gm) ?? [])].map(normalizeNumeric);
  return labels.some((label) => /[0-9]\s*年(?:経過|継続保有)?\s*(?:ごと|毎)|[0-9]\s*年目?を迎え/.test(label));
}

/** 額の行とその前後だけを読む。長い注記にある、別の特典の月の限定を拾わない。 */
function linesAroundAmount(text: string): string[] {
  const lines = text.split("\n"), amount = lines.map((line) => /円\s*(?:相当|分|券)/.test(line));
  return lines.filter((_line, i) => amount[i - 1] || amount[i] || amount[i + 1]);
}

/**
 * 書かれた額を受け取れる権利月。月を限る記載が無ければ、その優待の権利月すべて。
 * 「2,000円相当(3月末のみ)」「※12月20日のみ配布」「(年1回 9月末)」「※2月末・8月末に贈呈」。
 */
export function grantedMonths(description: string, recordMonths: readonly number[]): number[] {
  const text = normalizeNumeric(splitHeadedDescription(description).body), found = new Set<number>();
  for (const line of linesAroundAmount(text)) {
    for (const m of line.matchAll(/(?<![0-9、・])([0-9]{1,2})\s*月\s*(?:末日?|[0-9]{1,2}\s*日)?\s*のみ|年\s*1\s*回[\s、,(（]*([0-9]{1,2})\s*月/g)) found.add(Number(m[1] === undefined ? m[2] : m[1]));
    const listed = /^\s*※\s*((?:[0-9]{1,2}\s*月末[・、]?)+)に(?:贈呈|進呈|配布)/.exec(line);
    if (listed !== null) for (const m of listed[1].matchAll(/([0-9]{1,2})\s*月/g)) found.add(Number(m[1]));
  }
  // 「保有期間は3月31日から翌年3月31日までの間とし」。判定に9月の名簿も使うが、贈呈は年1回。
  const yearly = /保有期間は\s*([0-9]{1,2})\s*月\s*[0-9]{1,2}\s*日から翌年\s*([0-9]{1,2})\s*月/.exec(text);
  if (yearly !== null && yearly[1] === yearly[2]) found.add(Number(yearly[1]));
  const all = [...new Set(recordMonths)], limited = all.filter((month) => found.has(month));
  return limited.length === 0 ? all : limited;
}

/** 「【1年以上3年未満保有】」の見出し行。 */
const HOLDING_HEAD = /^【[^】\n]*?(?:半年|[0-9]+\s*(?:年|[かカヵケヶ箇]?月))[^】\n]*】/gm;

/** 見出し行が求める最短の保有月数。「3年未満」のように買ったばかりでもよい区分は 0。 */
function requiredMonths(head: string): number {
  const least = /(半年|([0-9]+)\s*(年|[かカヵケヶ箇]?月))[^、,・0-9]{0,6}?(?:以上|超)/.exec(head);
  if (least === null) return 0;
  return least[1] === "半年" ? 6 : Number(least[2]) * (least[3] === "年" ? 12 : 1);
}

/**
 * 額を受け取るのに要る最短の保有月数。条件の記載が無ければ 0。
 * 「長期保有者向け」とだけ書かれ、期間が読めないときは null。
 */
export function minimumHoldingMonths(description: string): number | null {
  const { heading, body } = splitHeadedDescription(description);
  const text = normalizeNumeric(body), title = normalizeNumeric(heading ?? "");
  const heads = [...text.matchAll(HOLDING_HEAD)];
  // 「【3年未満保有】優待品はありません」の区分は、その区分の人が受け取れないので数えない。
  const open = heads.filter((m) => !/ありません|対象外/.test(text.slice(m.index + m[0].length).trimStart().split("\n", 1)[0]));
  if (heads.length > 0 && text.slice(0, heads[0].index).trim() === "") {
    return open.length === 0 ? null : Math.min(...open.map((m) => requiredMonths(m[0])));
  }
  if (/長期/.test(title) && !/長期[^)）】]{0,8}あり/.test(title)) {
    const stated = /(?:(半年)|([0-9]+)\s*(年|[かカヵケヶ箇]月))\s*以上/.exec(text);
    if (stated === null) return null;
    return stated[1] !== undefined ? 6 : Number(stated[2]) * (stated[3] === "年" ? 12 : 1);
  }
  return 0;
}

/** 利回りの分子に数える1行。`holdingMonths` は受け取るのに要る保有月数 (読めなければ Infinity)。 */
export type YieldBenefit = { minShares: number; estimatedValue: number; holdingMonths: number };

/**
 * 優待の1行を利回りの分子に数えるか決める。数えない行 (額が未確定・一回限り・数年に1回・
 * もらえない権利月) は null。`group` は同じ銘柄・同じ文の全行の株数と権利月。
 */
export function yieldBenefit(
  row: { description: string; minShares: number; recordMonth: number; estimatedValue: number | null; estimateValueSource: string | null },
  group: { minShares: readonly number[]; recordMonths: readonly number[] },
): YieldBenefit | null {
  const estimatedValue = trustedCompanyYieldValue(row, group);
  if (estimatedValue === null || isMultiYearGrant(row.description) ||
      limitedRecordDate(row.description, row.recordMonth, group.recordMonths) !== null ||
      !grantedMonths(row.description, group.recordMonths).includes(row.recordMonth)) return null;
  const holdingMonths = minimumHoldingMonths(row.description);
  return { minShares: row.minShares, estimatedValue, holdingMonths: holdingMonths === null ? Infinity : holdingMonths };
}
