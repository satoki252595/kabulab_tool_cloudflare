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
import { minimumHoldingMonths, trustedCompanyYieldValue } from "./amount-reading.js";
import { splitHeadedDescription } from "./estimated-value-guard.js";

const DATE = String.raw`(?:([0-9]{4})\s*年\s*)?([0-9]{1,2})\s*月\s*(末日?|([0-9]{1,2})\s*日)`;
const DATES = String.raw`(${DATE}(?:\s*[・、]\s*${DATE})*)`;
/** 「※2026年9月末日・2027年3月末日限定」「※2026年12月末限り」「※2026年10月末のみの特別優待」。 */
const LIMITED = new RegExp(String.raw`※\s*${DATES}\s*(?:限定|限り|のみの特別優待)`);
/** 「※対象となる基準日（2026年3月末、2026年9月末、2027年3月末）」。並んだ基準日で終わる優待。 */
const SERIES = new RegExp(String.raw`対象となる基準日\s*[(（]\s*${DATES}\s*[)）]`);
/**
 * 見出しの終わりに書かれた、行われた回の日付。「※2026年9月末実施」「※2026年3月末」「(※2025年3月実績)」。
 * 「より実施」(始まりの日付) とは違い、次の回があるとは限らない。
 */
const HELD = new RegExp(String.raw`※\s*(?:${DATES}\s*(?:実施)?|(?<month>[0-9]{4}\s*年\s*[0-9]{1,2}\s*月)実績)\s*[)）]?\s*$`);
/**
 * 受け取れる株主を、年つきの1つの日付だけで書いた行。「※2026年8月末現在、株主名簿に1,000株以上の保有がある株主。」
 * 「・対象:2026年3月31日現在、1単元(100株)以上を所有の株主様本人」。毎年の優待なら「毎年8月末」のように年を付けずに書く。
 */
const HOLDERS = new RegExp(String.raw`^\s*[※・■]\s*(?:対象\s*[:：]\s*)?(${DATE})\s*現在、[^。\n]*株主(?:様|さま)?(?:本人)?。?\s*$`, "m");
/** 次の回が決まっていない。「※2027年以降は、…実施を検討」「次回以降の…は内容や時期が未定」「今後の実施は未定」。 */
const UNDECIDED = /年以降は[^。\n]*検討|次回以降[^。\n]*未定|今後の実施は未定/;

/** 一回限りの基準日が並ぶ部分。`last` は、同じ月が2回並ぶときに後の日付を採るか。 */
function limitedDates(description: string): { listed: string; last: boolean } | null {
  const { heading, body } = splitHeadedDescription(description), title = normalizeNumeric(heading ?? ""), text = normalizeNumeric(body);
  const limited = LIMITED.exec(title) ?? LIMITED.exec(text);
  if (limited !== null) return { listed: limited[1], last: false };
  const series = SERIES.exec(text);
  if (series !== null) return { listed: series[1], last: true };
  const holders = HOLDERS.exec(text);
  if (holders !== null) return { listed: holders[1], last: false };
  // 抽選は回ごとに行う日と賞品が決まるので、書かれた回だけの優待として扱う。
  const held = UNDECIDED.test(text) || title.includes("抽選") ? HELD.exec(title) : null;
  if (held === null) return null;
  // 「2025年3月実績」には日が無い。月末の基準日として読む。
  const month = held.groups?.month;
  return { listed: month === undefined ? held[1] : `${month}末`, last: false };
}

/**
 * 一回限りと書かれた優待の実基準日 (YYYY-MM-DD)。書かれていなければ null。
 *
 * 日付が、その優待のすべての権利月に1つずつ書かれているときだけ採る。「2027年8月末限りで
 * 終了」のような、それまで毎回続く優待 (権利月が2月と8月) を一回限りにしない。
 * 対象の基準日が全部並べて書かれた期間限定の優待は、その月の最後の日付を採る。
 */
export function limitedRecordDate(description: string, recordMonth: number, recordMonths: readonly number[]): string | null {
  const found = limitedDates(description);
  if (found === null) return null;
  const dates = new Map<number, string>();
  for (const m of found.listed.matchAll(new RegExp(DATE, "g"))) {
    if (m[1] === undefined) return null;
    const year = Number(m[1]), month = Number(m[2]), earlier = dates.get(month);
    if (month < 1 || month > 12 || (earlier !== undefined && !found.last)) return null;
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const day = m[4] === undefined ? last : Number(m[4]);
    if (day < 1 || day > last) return null;
    const date = `${m[1]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (earlier === undefined || date > earlier) dates.set(month, date);
  }
  if (recordMonths.some((month) => !dates.has(month))) return null;
  const date = dates.get(recordMonth);
  return date === undefined ? null : date;
}

/** 見出しの「※2026年9月まで」。内容が変わる優待で、新しい内容と並べて掲載される、前の内容の最後の月。 */
const UNTIL = /※\s*([0-9]{4})\s*年\s*([0-9]{1,2})\s*月末?まで\s*$/;

/**
 * 「※2026年9月まで」と書かれ、その月が `today` より前に終わった優待の、最後の基準日 (YYYY-MM-DD)。
 *
 * 終わった後も掲載文には残るので、日付を付けないと、もう受け取れない内容が毎年の優待として並ぶ。
 * まだ続いている間は、毎回の優待なので null。日は書かれていないため、権利月の末日とする。
 */
export function endedRecordDate(description: string, recordMonth: number, today: string): string | null {
  const { heading } = splitHeadedDescription(description);
  const until = heading === null ? null : UNTIL.exec(normalizeNumeric(heading));
  if (until === null) return null;
  const year = Number(until[1]), month = Number(until[2]);
  if (month < 1 || month > 12) return null;
  const endOf = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  if (endOf(year, month) >= today) return null;
  return endOf(recordMonth > month ? year - 1 : year, recordMonth);
}

/** 掲載文に書かれた、その行の最後の基準日。一回限りの優待の日付か、`today` より前に終わった優待の最後の日付。 */
export function writtenRecordDate(description: string, recordMonth: number, recordMonths: readonly number[], today: string): string | null {
  const limited = limitedRecordDate(description, recordMonth, recordMonths);
  return limited === null ? endedRecordDate(description, recordMonth, today) : limited;
}

/** 数年に1回だけ受け取れる優待か (「5年ごと」「5年経過毎」「保有年数が5年を迎えた年」)。 */
export function isMultiYearGrant(description: string): boolean {
  const { heading, body } = splitHeadedDescription(description);
  const labels = [heading ?? "", ...(normalizeNumeric(body).match(/^【[^】\n]*】/gm) ?? [])].map(normalizeNumeric);
  return labels.some((label) => /[0-9]\s*年(?:経過|継続保有)?\s*(?:ごと|毎)|[0-9]\s*年目?を迎え/.test(label));
}

/** 額の行とその前後だけを読む。長い注記にある、別の特典の月の限定を拾わない。 */
function linesAroundAmount(text: string): string[] {
  const lines = text.split("\n"), amount = lines.map((line) => /円\s*(?:相当|分|券)|[0-9]\s*(?:ポイント|pt|マイル)/i.test(line));
  return lines.filter((_line, i) => amount[i - 1] || amount[i] || amount[i + 1]);
}

/**
 * 書かれた額を受け取れる権利月。月を限る記載が無ければ、その優待の権利月すべて。
 * 「2,000円相当(3月末のみ)」「※12月20日のみ配布」「5,000pt(年1回 9月末)」「※2月末・8月末に贈呈」「3月末：1,000円相当」。
 */
export function grantedMonths(description: string, recordMonths: readonly number[]): number[] {
  const text = normalizeNumeric(splitHeadedDescription(description).body), found = new Set<number>();
  for (const line of linesAroundAmount(text)) {
    for (const m of line.matchAll(/(?<![0-9、・])([0-9]{1,2})\s*月\s*(?:末日?|[0-9]{1,2}\s*日)?\s*のみ|年\s*1\s*回[\s、,(（]*([0-9]{1,2})\s*月/g)) found.add(Number(m[1] === undefined ? m[2] : m[1]));
    const labelled = /^[\s・■]*([0-9]{1,2})\s*月末日?\s*[:：][^\n]*[0-9]\s*(?:円|ポイント|pt)/i.exec(line);
    if (labelled !== null) found.add(Number(labelled[1]));
    const listed = /^\s*※\s*((?:[0-9]{1,2}\s*月末[・、]?)+)に(?:贈呈|進呈|配布)/.exec(line);
    if (listed !== null) for (const m of listed[1].matchAll(/([0-9]{1,2})\s*月/g)) found.add(Number(m[1]));
  }
  // 「保有期間は3月31日から翌年3月31日までの間とし」。判定に9月の名簿も使うが、贈呈は年1回。
  const yearly = /保有期間は\s*([0-9]{1,2})\s*月\s*[0-9]{1,2}\s*日から翌年\s*([0-9]{1,2})\s*月/.exec(text);
  if (yearly !== null && yearly[1] === yearly[2]) found.add(Number(yearly[1]));
  const all = [...new Set(recordMonths)], limited = all.filter((month) => found.has(month));
  return limited.length === 0 ? all : limited;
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
