/**
 * 優待の1行を年間の利回りにどう数えるか (`yield-scope.ts`) と、利回りの式 (`calcYutaiYield`) のテスト。
 * 掲載文はすべて架空。
 */
import { describe, expect, it } from "vitest";
import { calcYutaiYield } from "../../../../src/cron/monthly.js";
import { minimumHoldingMonths } from "../../data-scripts/amount-reading.js";
import { headedDescription } from "../../data-scripts/estimated-value-guard.js";
import { endedRecordDate, grantedMonths, isMultiYearGrant, limitedRecordDate, writtenRecordDate, yieldBenefit, type YieldBenefit } from "../../data-scripts/yield-scope.js";

describe("limitedRecordDate (一回限りと書かれた基準日)", () => {
  it.each([
    ["限定", "ギフト 1,000円相当\n※2026年12月末日限定", 12, [12], "2026-12-31"],
    ["限り", "※2027年2月末限り", 2, [2], "2027-02-28"],
    ["日付つき", "※２０２６年１０月２０日限定", 10, [10], "2026-10-20"],
    ["のみの特別優待", "※2026年10月末のみの特別優待", 10, [10], "2026-10-31"],
    ["見出し", headedDescription("記念優待 ※2027年3月末日限定", "ギフト 1,000円相当"), 3, [3], "2027-03-31"],
    ["2回分 (3月)", "※2026年9月末日・2027年3月末日限定", 3, [3, 9], "2027-03-31"],
    ["2回分 (9月)", "※2026年9月末日・2027年3月末日限定", 9, [3, 9], "2026-09-30"],
    ["対象の基準日が並ぶ (終わった月)", "2,000円相当\n※対象となる基準日（2026年3月末、2026年9月末、2027年3月末）", 9, [3, 9], "2026-09-30"],
    ["対象の基準日が並ぶ (残りがある月)", "2,000円相当\n※対象となる基準日（2026年3月末、2026年9月末、2027年3月末）", 3, [3, 9], "2027-03-31"],
    ["実施した後は検討", headedDescription("架空ギフト※2026年9月末実施", "2,000円相当\n※2027年以降は、優待制度の実施を検討。"), 9, [9], "2026-09-30"],
    ["次回以降は未定", headedDescription("見学会※2026年3月末", "参加応募権\n※次回以降の株主優待については内容が未定です。"), 3, [3], "2026-03-31"],
    ["前の回の実績だけで、今後は未定", headedDescription("架空カード（※2025年3月実績）", "2,000円相当\n※2026年3月末は実施しません。\n※今後の実施は未定。"), 3, [3], "2025-03-31"],
    ["回ごとに行う抽選", headedDescription("架空ポイント（抽選）※2026年2月末実施", "10,000円相当：50名"), 2, [2], "2026-02-28"],
    ["対象の株主を1つの日付で書く", headedDescription("架空カード", "20,000円相当\n※2026年8月末現在、株主名簿に1,000株以上の保有が記録されている株主。\n■贈呈時期\n2026年11月末"), 8, [8], "2026-08-31"],
    ["対象の株主を1つの日付で書く (対象: の後)", headedDescription("架空大会の出場権", "抽選（60名）\n・対象：2026年3月31日現在、1単元（100株）以上を所有の株主様本人"), 3, [3], "2026-03-31"],
  ])("%s", (_name, text, month, months, expected) => {
    expect(limitedRecordDate(text, month, months)).toBe(expected);
  });

  it.each([
    ["書かれていない", "ギフト 1,000円相当", 3, [3]],
    ["年が無い", "※3月末日限定", 3, [3]],
    ["毎回続いて最後だけ書かれている", "※2027年8月末日限りで終了", 8, [2, 8]],
    ["無い日", "※2027年2月30日限定", 2, [2]],
    ["無い月", "※2027年13月末日限定", 1, [1]],
    ["同じ月が2つ", "※2026年3月末日・2027年3月末日限定", 3, [3]],
    ["店舗の限定", "※一部店舗限定", 3, [3]],
    ["対象の基準日に無い権利月", "※対象となる基準日（2026年3月末、2027年3月末）", 9, [3, 9]],
    ["これから始まる", headedDescription("架空ギフト※2027年9月末より実施", "2,000円相当\n※2028年以降は、内容の変更を検討。"), 9, [9]],
    ["実施の日付だけで、次の回の記載が無い", headedDescription("架空ギフト※2026年9月末実施", "2,000円相当"), 9, [9]],
    ["見出しに抽選とあるが、これから毎回続く", headedDescription("架空ポイント（抽選）※2027年9月末より実施", "10,000円相当：50名"), 9, [9]],
    ["見出しに抽選とあるが、日付が無い", headedDescription("架空ポイント（抽選）", "10,000円相当：50名"), 9, [9]],
    ["対象の株主を、年を付けずに書く", "2,000円相当\n※8月末現在、株主名簿に1,000株以上の保有が記録されている株主。", 8, [8]],
    ["日付の後に、保有の数え方が続く", "2,000円相当\n※2027年3月末日現在において、名簿に2回以上続けて記録されている株主様。", 3, [3]],
    ["日付のある文が、株主で終わらない", "2,000円相当\n※2026年3月31日現在、対象の店舗は50店です。", 3, [3]],
    ["書かれた日付に無い権利月がある", "2,000円相当\n※2026年3月末日現在、100株以上を所有の株主様", 9, [3, 9]],
    ["今後は未定だが、いつの回か書かれていない", headedDescription("架空ギフト", "2,000円相当\n※今後の実施は未定。"), 9, [9]],
  ])("%s ときは null", (_name, text, month, months) => {
    expect(limitedRecordDate(text, month, months)).toBeNull();
  });
});

describe("endedRecordDate (もう終わった内容の最後の基準日)", () => {
  const old = headedDescription("架空割引券※2026年9月まで", "1枚");
  it("書かれた月が過ぎていれば、その権利月の最後の回の日付を返す", () => {
    expect(endedRecordDate(old, 9, "2026-10-01")).toBe("2026-09-30");
    expect(endedRecordDate(old, 3, "2026-12-26")).toBe("2026-03-31");
    expect(endedRecordDate(old, 12, "2026-12-26")).toBe("2025-12-31");
    expect(endedRecordDate(headedDescription("架空割引券 ※２０２６年９月末まで", "1枚"), 9, "2026-12-26")).toBe("2026-09-30");
  });
  it("まだ続いている間は、毎回の優待として扱う", () => {
    expect(endedRecordDate(old, 9, "2026-09-30")).toBeNull();
    expect(endedRecordDate(old, 3, "2026-01-15")).toBeNull();
  });
  it.each([
    ["始まりの日付", headedDescription("架空割引券※2026年3月より実施", "1枚")],
    ["期間の途中に「まで」がある見出し", headedDescription("記念品（2025年～2026年3月まで期間限定）", "1個")],
    ["本文にだけある", headedDescription("架空割引券", "1枚\n※2026年9月まで")],
    ["見出しが無い", "1枚\n※2026年9月まで"],
    ["無い月", headedDescription("架空割引券※2026年13月まで", "1枚")],
  ])("%s ときは null", (_name, text) => {
    expect(endedRecordDate(text, 9, "2026-12-26")).toBeNull();
  });
  it("一回限りと書かれた日付を先に使う", () => {
    expect(writtenRecordDate(headedDescription("架空ギフト※2026年10月末限定", "1個"), 10, [10], "2026-10-01")).toBe("2026-10-31");
    expect(writtenRecordDate(old, 9, [9], "2026-12-26")).toBe("2026-09-30");
    expect(writtenRecordDate("1個", 9, [9], "2026-12-26")).toBeNull();
  });
});

describe("isMultiYearGrant (数年に1回)", () => {
  it("見出しか区分の行にある「5年ごと」「5年を迎えた」だけを見る", () => {
    expect(isMultiYearGrant(headedDescription("長期保有優待（5年ごと）", "3,000円相当"))).toBe(true);
    expect(isMultiYearGrant("【保有期間が5年経過毎】\n3,000円相当")).toBe(true);
    expect(isMultiYearGrant("【継続保有5年目を迎えた株主】\n3,000円相当")).toBe(true);
    expect(isMultiYearGrant("【5年以上保有】\n3,000円相当")).toBe(false);
    expect(isMultiYearGrant("1,000円相当\n※制度は5年ごとに見直します")).toBe(false);
  });
});

describe("grantedMonths (額を受け取れる権利月)", () => {
  it.each([
    ["限定が無い", "1,000円相当", [3, 9], [3, 9]],
    ["3月末のみ", "2,000円相当(3月末のみ)", [3, 9], [3]],
    ["日付のみ配布", "2,000円相当\n※12月20日のみ配布", [6, 12], [12]],
    ["年1回", "1,000円分 (年1回 9月末)", [3, 9], [9]],
    ["ポイントの年1回", "5,000pt（年1回 9月末）\n1pt＝1円", [3, 9], [9]],
    ["贈呈する月の列挙", "1,500円相当\n※2月末・8月末に贈呈", [2, 5, 8, 11], [2, 8]],
    ["保有期間が1年", "3,000円相当\n注記\n注記\n保有期間は3月31日から翌年3月31日までの間とします", [3, 9], [3]],
    ["離れた注記の別の特典", "1,000円相当\n\n注記\n※抽選は9月末のみ", [3, 9], [3, 9]],
    ["行に無い月だけの限定", "1,000円相当 (4月のみ)", [3, 9], [3, 9]],
    ["月の見出しが付いた額", "【6カ月以上保有】\n3月末：1,000円相当", [3, 9], [3]],
    ["どの月にも見出しが付いた額", "3月末：1,000円相当\n9月末：1,000円相当", [3, 9], [3, 9]],
    ["額の無い月の見出し", "1,000円相当\n確定日3月末：6月下旬", [3, 9], [3, 9]],
  ])("%s", (_name, text, months, expected) => {
    expect(grantedMonths(text, months)).toEqual(expected);
  });
});

describe("minimumHoldingMonths (受け取るのに要る保有月数)", () => {
  it.each([
    ["条件なし", "1,000円相当", 0],
    ["買ったばかりの区分がある", "【1年未満保有】\n1,000円相当\n【1年以上保有】\n1,000円相当", 0],
    ["半年以上", "【半年以上保有】\n1,000円相当", 6],
    ["6か月以上", "【6か月以上保有】\n1,000円相当", 6],
    ["短い方の区分", "【3年以上保有】\n1,000円相当\n【1年以上3年未満保有】\n1,000円相当", 12],
    ["短い区分は対象外", "【3年未満保有】\n優待品はありません\n【3年以上保有】\n1,000円相当", 36],
    ["見出しが長期で本文に期間", headedDescription("長期保有者向け", "1,000円相当\n※1年以上継続して保有"), 12],
    ["見出しが長期で期間が半年", headedDescription("長期保有優待", "1,000円相当\n※半年以上保有"), 6],
    ["長期優遇がある通常の優待", headedDescription("株主優待（長期保有制度あり）", "1,000円相当"), 0],
    ["見出しが長期で期間が無い", headedDescription("長期保有者向け", "1,000円相当"), null],
    ["全区分が対象外", "【3年未満保有】\n対象外", null],
  ])("%s", (_name, text, expected) => {
    expect(minimumHoldingMonths(text)).toBe(expected);
  });
});

describe("yieldBenefit (利回りに数える行)", () => {
  const row = (description: string, over: Partial<{ minShares: number; recordMonth: number; estimatedValue: number | null; estimateValueSource: string | null }> = {}) =>
    ({ description, minShares: 100, recordMonth: 3, estimatedValue: 1000, estimateValueSource: "company", ...over });
  const group = { minShares: [100, 100], recordMonths: [3, 9] };

  it("額と、受け取るのに要る保有月数を返す", () => {
    expect(yieldBenefit(row("1,000円相当"), group)).toEqual({ minShares: 100, estimatedValue: 1000, holdingMonths: 0 });
    expect(yieldBenefit(row("【1年以上保有】\n1,000円相当"), group)).toMatchObject({ holdingMonths: 12 });
    expect(yieldBenefit(row(headedDescription("長期保有者向け", "1,000円相当")), group)).toMatchObject({ holdingMonths: Infinity });
  });

  it.each([
    ["額が無い", row("カレンダー", { estimatedValue: null, estimateValueSource: null })],
    ["会社の額ではない", row("1,000円相当", { estimateValueSource: null })],
    ["掲載文と合わない額", row("2,000円相当")],
    ["一回限り", row("1,000円相当\n※2026年9月末日・2027年3月末日限定")],
    ["数年に1回", row(headedDescription("5年ごとの優待", "1,000円相当"))],
    ["もらえない権利月", row("1,000円相当(3月末のみ)", { recordMonth: 9 })],
  ])("%s 行は数えない", (_name, target) => {
    expect(yieldBenefit(target, group)).toBeNull();
  });
});

describe("calcYutaiYield", () => {
  const of = (minShares: number, estimatedValue: number, holdingMonths = 0): YieldBenefit => ({ minShares, estimatedValue, holdingMonths });

  it("最少の株数の行を1年分足し、投資額で割る", () => {
    expect(calcYutaiYield(1000, [of(100, 500), of(100, 1000), of(500, 9000)])).toBe(1.5);
  });

  it("長く持つ人だけの行は、誰でも受け取れる行があれば足さない", () => {
    expect(calcYutaiYield(1000, [of(100, 1000), of(100, 2000, 12)])).toBe(1);
    expect(calcYutaiYield(1000, [of(100, 1000, 12), of(100, 1000, 12), of(100, 2000, 36), of(100, 5000, Infinity)])).toBe(2);
  });

  it("株価が無い・行が無い・上限を超えるときは値を出さない", () => {
    expect(calcYutaiYield(null, [of(100, 1000)])).toBeNull();
    expect(calcYutaiYield(0, [of(100, 1000)])).toBeNull();
    expect(calcYutaiYield(1000, [])).toBeNull();
    expect(calcYutaiYield(10, [of(100, 1000)])).toBeNull();
  });
});
