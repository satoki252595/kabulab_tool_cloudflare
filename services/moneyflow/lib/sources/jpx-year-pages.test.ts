import { describe, expect, it } from "vitest";
import { jpxYearPageUrl } from "./jpx-year-pages.js";

const DIR = "/markets/statistics-derivatives/sector/";
const select = (options: ReadonlyArray<readonly [string, string]>, cls = "backnumber"): string =>
  `<select size="1" class="${cls}">${options.map(([path, label]) => `<option value="${path}">${label}</option>`).join("")}</select>`;

describe("jpxYearPageUrl", () => {
  const html = select([[`${DIR}index.html`, "最新"], [`${DIR}00-archives-00.html`, " 2026年 "], [`${DIR}00-archives-01.html`, "2025年"]]);

  it("年を選ぶ欄に載っている、その年のページの絶対 URL を返す", () => {
    expect(jpxYearPageUrl(html, 2026, DIR)).toBe(`https://www.jpx.co.jp${DIR}00-archives-00.html`);
    expect(jpxYearPageUrl(html, 2025, DIR)).toBe(`https://www.jpx.co.jp${DIR}00-archives-01.html`);
  });

  it("欄に無い年・年を選ぶ欄の無いページは undefined", () => {
    expect(jpxYearPageUrl(html, 2027, DIR)).toBeUndefined();
    expect(jpxYearPageUrl(select([[`${DIR}00-archives-00.html`, "2026年"]], "language"), 2026, DIR)).toBeUndefined();
  });

  it("同じ年が複数ある・一覧の置き場所の外を指すなら throw する", () => {
    for (const options of [
      [[`${DIR}00-archives-00.html`, "2026年"], [`${DIR}00-archives-01.html`, "2026年"]],
      [["https://example.com/00-archives-00.html", "2026年"]],
      [["/markets/statistics-equities/investor-type/00-archives-00.html", "2026年"]],
      [[`${DIR}../margin/01.html`, "2026年"]],
    ] as const) {
      expect(() => jpxYearPageUrl(select(options), 2026, DIR)).toThrow(/2026年のページを1つに決められません/);
    }
  });
});
