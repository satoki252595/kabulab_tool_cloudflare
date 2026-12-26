import { describe, expect, it } from "vitest";
import { assertRecordDate, assertRecordMonth, closingDayOf, formatRecordMonth, isRecurringBenefit, recordMonthLabel } from "../record-date.js";

describe("単発基準日", () => {
  it("公式8508の実基準日と従来月を区別する", () => {
    expect(() => assertRecordDate("2026-09-02")).not.toThrow();
    expect(isRecurringBenefit({ recordMonth: 9, recordDate: "2026-09-02" })).toBe(false);
    expect(isRecurringBenefit({ recordMonth: 6, recordDate: null })).toBe(true);
  });

  it("公式随時は0月へ変換せず、年間・月カレンダー対象から除く", () => {
    expect(formatRecordMonth(0)).toBe("随時");
    expect(formatRecordMonth(6)).toBe("6月");
    expect(isRecurringBenefit({ recordMonth: 0, recordDate: null })).toBe(false);
    expect(() => isRecurringBenefit({ recordMonth: 0, recordDate: "2026-09-02" })).toThrow(/混在/);
    for (const value of [undefined, null, "0", -1, 13, 0.5, NaN]) {
      expect(() => assertRecordMonth(value)).toThrow();
    }
  });

  it.each([undefined, "", "9月2日", "2026-9-2", "2026-02-30", "0000-01-01"])(
    "不明・不正な日付を月末やNULLへ変換せず停止する: %s",
    value => expect(() => assertRecordDate(value)).toThrow(),
  );
});

describe("月末ではない締め日", () => {
  it("直近2期が同じ月日で、月末でなければ締め日とする (順不同・同じ期の重複可)", () => {
    expect(closingDayOf(["2025-06-20", "2026-06-20"])).toEqual({ month: 6, day: 20 });
    expect(closingDayOf(["2026-03-15", "2024-03-15", "2025-03-15", "2026-03-15"])).toEqual({ month: 3, day: 15 });
  });

  it("月末締めは、うるう年の2月をはさんでも締め日を作らない", () => {
    expect(closingDayOf(["2025-03-31", "2026-03-31"])).toBeNull();
    expect(closingDayOf(["2024-02-29", "2023-02-28"])).toBeNull();
    expect(closingDayOf(["2026-02-28", "2025-02-28"])).toBeNull();
  });

  it("毎年の締め日と言い切れないときは作らない", () => {
    // 1回だけ途中の日に締めた期 (会社更生など)。
    expect(closingDayOf(["2025-04-30", "2026-04-30", "2026-05-08"])).toBeNull();
    // 締め日を20日から月末へ変えた直後と、その逆。
    expect(closingDayOf(["2025-03-20", "2026-03-31"])).toBeNull();
    expect(closingDayOf(["2025-03-31", "2026-03-20"])).toBeNull();
    // 1期しか無い・何も無い会社。
    expect(closingDayOf(["2026-06-20"])).toBeNull();
    expect(closingDayOf([])).toBeNull();
  });

  it("日付の形が壊れていたら、日を作らずに止まる", () => {
    expect(() => closingDayOf(["2026-06-99", "2025-06-99"])).toThrow(/不正/);
  });

  it("日を添えるのは決算の月と半年後だけ。随時・それ以外の月・月末締めは月だけ", () => {
    const june = { month: 6, day: 20 };
    expect(recordMonthLabel(6, june)).toBe("6月20日");
    expect(recordMonthLabel(12, june)).toBe("12月20日");
    expect(recordMonthLabel(9, june)).toBe("9月");
    expect(recordMonthLabel(0, june)).toBe("随時");
    expect(recordMonthLabel(6, null)).toBe("6月");
    // 年をまたぐ組 (12月締めの中間は6月、1月締めの中間は7月)。
    expect(recordMonthLabel(6, { month: 12, day: 20 })).toBe("6月20日");
    expect(recordMonthLabel(7, { month: 1, day: 20 })).toBe("7月20日");
  });
});
