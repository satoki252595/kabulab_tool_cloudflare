/** 単発優待の実基準日。NULL は通常月または随時、不明な値を NULL に補わない。 */
export function isRecordDate(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  if (Number(value.slice(0, 4)) === 0) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** 欠落・不正暦日は停止する。月末や現在年への推測変換は行わない。 */
export function assertRecordDate(value: unknown): asserts value is string | null {
  if (!isRecordDate(value)) throw new Error("優待の単発基準日が不明または不正です (YYYY-MM-DD / NULL が必要)");
}

/** 0 は公式の「随時」専用。未取得の月を 0 で補わない。 */
export const ANYTIME_RECORD_MONTH = 0;
export type RecordMonth = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12;

/** 保存する権利時期は「随時」または実月 1〜12。 */
export function assertRecordMonth(value: unknown): asserts value is RecordMonth {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 12) {
    throw new Error("優待の権利時期が不正です (公式随時=0 / 実月1〜12が必要)");
  }
}

/** 内部 enum の 0 を「0月」として公開しない。 */
export function formatRecordMonth(value: number): string {
  assertRecordMonth(value);
  return value === ANYTIME_RECORD_MONTH ? "随時" : `${value}月`;
}

/** 随時と単発実日を混ぜた未確定条件を保存・表示しない。 */
export function assertBenefitSchedule(row: { recordMonth: unknown; recordDate: unknown }): asserts row is { recordMonth: RecordMonth; recordDate: string | null } {
  assertRecordMonth(row.recordMonth);
  assertRecordDate(row.recordDate);
  if (row.recordMonth === ANYTIME_RECORD_MONTH && row.recordDate !== null) {
    throw new Error("公式随時と単発基準日が混在しているため停止します");
  }
}

/** 定常の月表示・年間利回りへ含めてよい優待か。随時の回数を推定しない。 */
export function isRecurringBenefit(row: { recordMonth: number; recordDate: string | null }): boolean {
  assertBenefitSchedule(row);
  return row.recordDate === null && row.recordMonth !== ANYTIME_RECORD_MONTH;
}

/** 単発の基準日が過ぎて、もう受け取れない優待か。`asOf` は日本時間の今日 (YYYY-MM-DD)。 */
export function hasBenefitEnded(row: { recordDate: string | null }, asOf: string): boolean {
  return row.recordDate !== null && row.recordDate < asOf;
}

/** 決算の締め日 (例: 6月20日締めなら month=6, day=20)。月末締めの会社では作らない。 */
export interface ClosingDay {
  month: number;
  day: number;
}

/**
 * 締め日が月末ではない会社の、締めの月と日。月末締めの会社と、判断できない会社は null。
 *
 * 渡すのは本決算の期末 (有価証券報告書の値。順不同)。直近2期が同じ月日のときだけ採る。
 * 会社更生などで1回だけ途中の日に締めた期 (例: 4月30日の次が5月8日) や、締め日を変えた直後の
 * 期を、毎年の締め日と取り違えないため。1期しか無い会社も null にする。
 */
export function closingDayOf(periodEnds: readonly string[]): ClosingDay | null {
  const [latest, previous] = [...new Set(periodEnds)].sort().reverse();
  if (latest === undefined || previous === undefined || latest.slice(5) !== previous.slice(5)) return null;
  if (!isRecordDate(latest)) throw new Error(`決算期末の日付が不正です: ${latest}`);
  const next = new Date(`${latest}T00:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.getUTCDate() === 1 ? null : { month: Number(latest.slice(5, 7)), day: Number(latest.slice(8)) };
}

/**
 * 権利月に、月末ではないと分かっている基準日の「日」を添える (「12月」→「12月20日」)。
 *
 * 日を出すのは、決算の月とその半年後だけ。株主名簿の基準日は決算日と中間決算日に置かれるので、
 * それ以外の月の日は決算日からは分からない。分からない月は「N月」のまま出す。
 */
export function recordMonthLabel(month: number, closing: ClosingDay | null): string {
  const label = formatRecordMonth(month);
  if (closing === null || (month !== closing.month && month !== (closing.month + 5) % 12 + 1)) return label;
  return `${label}${closing.day}日`;
}
