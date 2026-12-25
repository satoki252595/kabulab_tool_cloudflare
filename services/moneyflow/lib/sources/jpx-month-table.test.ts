/**
 * JPX 月次一覧の年の替わり目のテスト。ページは JPX の表の作り
 * (見出し行 + 見出し付き/無しの行、年を選ぶ欄) を真似た合成 HTML で、実データは含まない。
 */
import { describe, expect, it } from "vitest";
import { jpxPreviousYearPageIfEmpty } from "./jpx-month-table.js";

const DIR = "/markets/statistics-equities/investor-type";
const JANUARY = new Date("2027-01-08T07:00:00Z");

const header = (year: number): string =>
  `<tr><th class="w-space">${year}年</th>${Array.from({ length: 12 }, (_, i) => `<th class="w-space">${i + 1}月</th>`).join("")}</tr>`;
const row = (label: string | null, cells: readonly string[]): string =>
  `<tr>${label === null ? "" : `<td class="a-left" rowspan="2">${label}</td>`}${cells.map((c) => `<td class="a-center"> ${c} </td>`).join("")}</tr>`;
const dashes = (n = 12): string[] => Array.from({ length: n }, () => "-");
const yearSelect = (options: ReadonlyArray<readonly [string, string]>): string =>
  `<select class="backnumber" size="1">${options.map(([path, label]) => `<option value="${path}">${label}</option>`).join("")}</select>`;
const YEARS = yearSelect([
  [`${DIR}/02.html`, "2027年"],
  [`${DIR}/02-00-archives-01.html`, "2026年"],
  [`${DIR}/02-00-archives-02.html`, "2025年"],
]);
const page = (rows: string, select = YEARS): string => `<div>${select}</div><table class="fixedhead">${header(2027)}${rows}</table>`;
const EMPTY_TWO_ROWS = row("ETF売買状況", dashes()) + row(null, dashes());

describe("jpxPreviousYearPageIfEmpty", () => {
  it("12か月とも未公表なら、年を選ぶ欄に載っている前年のページを返す (2行の表・4行の表)", () => {
    const expected = { emptyYear: 2027, url: `https://www.jpx.co.jp${DIR}/02-00-archives-01.html` };
    expect(jpxPreviousYearPageIfEmpty(page(EMPTY_TWO_ROWS), JANUARY, "試験")).toEqual(expected);
    expect(
      jpxPreviousYearPageIfEmpty(
        page(row("株数", dashes()) + row(null, dashes()) + row("金額", dashes()) + row(null, dashes())),
        JANUARY,
        "試験"
      )
    ).toEqual(expected);
  });

  it("年末のうちに翌年の表へ替わっていても、2月末 (日本時間) までは前年のページを返す", () => {
    for (const now of ["2026-12-30T07:00:00Z", "2027-02-28T14:59:59Z"]) {
      expect(jpxPreviousYearPageIfEmpty(page(EMPTY_TWO_ROWS), new Date(now), "試験")).toMatchObject({ emptyYear: 2027 });
    }
  });

  it("1件でも載っていれば null (従来の解析に任せる)", () => {
    const published = ['<a href="/x/etf_m202701.xlsx">Excel</a>', ...dashes(11)];
    expect(jpxPreviousYearPageIfEmpty(page(row("ETF売買状況", dashes()) + row(null, published)), JANUARY, "試験")).toBeNull();
  });

  it("表を読み切れなければ null (空とみなさない)", () => {
    const unreadable = [
      "<html><body>表なし</body></html>",
      page(""), // 見出しだけ
      page(row("ETF売買状況", dashes(11))), // 列が足りない
      page(row("ETF売買状況", ["準備中", ...dashes(11)])), // "-" 以外の語
      page(EMPTY_TWO_ROWS).replace("<th class=\"w-space\">12月</th>", ""), // 見出しが12か月でない
      page(EMPTY_TWO_ROWS) + `<table>${header(2027)}${EMPTY_TWO_ROWS}</table>`, // 年の表が2つ
    ];
    for (const html of unreadable) expect(jpxPreviousYearPageIfEmpty(html, JANUARY, "試験")).toBeNull();
  });

  it("3月 (日本時間) になっても空なら様式変更を疑って throw する", () => {
    expect(() => jpxPreviousYearPageIfEmpty(page(EMPTY_TWO_ROWS), new Date("2027-02-28T15:00:00Z"), "試験")).toThrow(
      /2027年の一覧に1件も載っていません/
    );
  });

  it("前年のページが年を選ぶ欄に無い・1つに決められないなら throw する (URL を推測しない)", () => {
    const missing = ["", yearSelect([[`${DIR}/02.html`, "2027年"]])];
    for (const select of missing) {
      expect(() => jpxPreviousYearPageIfEmpty(page(EMPTY_TWO_ROWS, select), JANUARY, "試験")).toThrow(
        /年を選ぶ欄に2026年のページがありません/
      );
    }
    const ambiguous = yearSelect([[`${DIR}/02-00-archives-01.html`, "2026年"], [`${DIR}/02-00-archives-02.html`, "2026年"]]);
    expect(() => jpxPreviousYearPageIfEmpty(page(EMPTY_TWO_ROWS, ambiguous), JANUARY, "試験")).toThrow(/1つに決められません/);
  });
});
