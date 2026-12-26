/**
 * 有価証券報告書の「株主に対する特典」を読む会社の選び方。会社・番号・文はすべて架空。
 */
import { describe, expect, it } from "vitest";
import { parseAnnualReports, selectAnnualReports, type AnnualReport } from "../../data-scripts/annual-reports.js";

const makeReport = (over: Partial<AnnualReport> = {}): AnnualReport => ({
  stockCode: "1299", docId: "S1000001", periodEnd: "2026-12-31", submittedAt: "2027-03-26T06:00:00.000Z", sourceSha256: "a".repeat(64),
  text: "株主に対する特典 毎年12月31日現在、100株以上の株主にQUOカード2,000円分を贈呈する。",
  previousText: "株主に対する特典 毎年12月31日現在、100株以上の株主にQUOカード1,000円分を贈呈する。", ...over,
});
const toJsonl = (...reports: readonly unknown[]) => reports.map((r) => `${JSON.stringify(r)}\n`).join("");

describe("書き出した有価証券報告書の読み取り", () => {
  it("会社ごとに1行を読む", () => {
    const reports = [makeReport(), makeReport({ stockCode: "129A", docId: "S1000002", previousText: null })];
    expect(parseAnnualReports(toJsonl(...reports))).toEqual(reports);
    expect(parseAnnualReports("")).toEqual([]);
  });

  it("形の違う行や、同じ会社が2回ある書き出しは使わない", () => {
    expect(() => parseAnnualReports(toJsonl(makeReport(), makeReport({ docId: "S1000002" })))).toThrow("2 回あります");
    for (const over of [{ docId: "9000001" }, { text: "公告掲載方法" }, { periodEnd: "2026-02-30" }, { sourceSha256: "x" }, { extra: 1 }]) {
      expect(() => parseAnnualReports(toJsonl({ ...makeReport(), ...over }))).toThrow();
    }
  });
});

describe("読む会社の選び方", () => {
  const NONE: ReadonlySet<string> = new Set();

  it("起点より後に提出され、1期前から内容が変わり、まだ読んでいないものだけを選ぶ", () => {
    const changed = makeReport();
    expect(selectAnnualReports([changed], NONE)).toEqual([changed]);
    expect(selectAnnualReports([changed], new Set(["S1000001"]))).toEqual([]);
    expect(selectAnnualReports([makeReport({ submittedAt: "2026-12-25T14:59:59.000Z" })], NONE)).toEqual([]);
    expect(selectAnnualReports([makeReport({ submittedAt: "2026-12-25T15:00:00.000Z" })], NONE)).toHaveLength(1);
    expect(selectAnnualReports([makeReport({ previousText: null })], NONE)).toHaveLength(1);
  });

  it("年と書き方だけの違いは、変わっていないと見る", () => {
    const of = (previousText: string, text: string) => selectAnnualReports([makeReport({ previousText, text })], NONE).length;
    expect(of("株主に対する特典 2025年12月31日現在、１００株以上", "株主に対する特典\n2026年12月31日現在、100株以上")).toBe(0);
    expect(of("株主に対する特典 令和7年12月31日現在", "株主に対する特典 令和8年12月31日現在")).toBe(0);
    expect(of("株主に対する特典 2025年12月31日現在", "株主に対する特典 2026年6月30日現在")).toBe(1);
  });

  it("会社を指定したときは、提出日や変更の有無を問わず、その会社だけを選ぶ", () => {
    const old = makeReport({ submittedAt: "2026-03-26T06:00:00.000Z", previousText: makeReport().text });
    const other = makeReport({ stockCode: "1298", docId: "S1000002" });
    expect(selectAnnualReports([old, other], new Set(["S1000001"]), ["1299"])).toEqual([old]);
    expect(() => selectAnnualReports([old], NONE, ["1299", "1298"])).toThrow("1298");
  });
});
