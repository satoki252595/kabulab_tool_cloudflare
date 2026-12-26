/**
 * 有価証券報告書の「株主に対する特典」を、優待の直近化に使うための読み取りと、読む会社の選び方
 * (純関数だけ。D1・Notion・ファイルに触らない)。
 *
 * 背景: 品物の値上げや、配る月の違いのような小さな変更は適時開示に出ないことがあり、そのときは
 * 年 1 回の有価証券報告書にだけ載る。本文は `pipeline/scripts/export_yutai_annual_reports.py` が、
 * 保管済みの原本から会社ごとに 1 行の JSON で書き出す。
 */
import { z } from "zod";
import { EDINET_DOC_ID } from "../src/public-facts.js";
import { isRecordDate } from "../src/record-date.js";
import { foldText } from "./disclosure-update.js";

/**
 * これより前に提出された有価証券報告書は、2026-12-26 に全社 (優待のある 1,725 社と、無い
 * 1,992 社) を今の行と突き合わせた。ここから後に提出されたものを読む。
 */
export const ANNUAL_REPORT_BASELINE = new Date("2026-12-26T00:00:00+09:00");

/** 会社ごとの、最新の有価証券報告書。 */
export const AnnualReport = z.strictObject({
  stockCode: z.string().regex(/^[0-9]{3}[0-9A-Z]$/),
  docId: z.string().regex(EDINET_DOC_ID),
  /** 決算期末。 */
  periodEnd: z.string().refine((v) => isRecordDate(v), "YYYY-MM-DD の実在する日付が必要です"),
  submittedAt: z.iso.datetime(),
  /** 保管した原本 (ZIP) の SHA-256。 */
  sourceSha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** 「株主に対する特典」から後ろの文。 */
  text: z.string().startsWith("株主に対する特典"),
  /** 1 期前の同じ欄。1 期前の報告書か欄が無ければ null。 */
  previousText: z.string().nullable(),
});
export type AnnualReport = z.infer<typeof AnnualReport>;

/** 書き出した JSONL を読む。同じ会社が 2 回あれば止める。 */
export function parseAnnualReports(jsonl: string): AnnualReport[] {
  const reports = jsonl.split("\n").filter((line) => line !== "").map((line) => AnnualReport.parse(JSON.parse(line)));
  if (new Set(reports.map((r) => r.stockCode)).size !== reports.length) throw new Error("同じ会社の有価証券報告書が 2 回あります");
  return reports;
}

/** 毎年変わる年だけを除いて比べる (「2026年3月31日現在」と「2027年3月31日現在」を同じと見る)。 */
const withoutYears = (text: string) => foldText(text).replace(/(?:20\d{2}|令和\d{1,2})年/g, "年");

/**
 * 読む会社を選ぶ。`codes` があればその会社だけを、提出日や変更の有無を問わずに選ぶ。無ければ、
 * 起点より後に提出され、1 期前から文が変わり、まだ読んでいない (`read` に無い) ものを選ぶ。
 */
export function selectAnnualReports(reports: readonly AnnualReport[], read: ReadonlySet<string>, codes?: readonly string[]): AnnualReport[] {
  if (codes === undefined) {
    return reports.filter((r) => new Date(r.submittedAt) >= ANNUAL_REPORT_BASELINE && !read.has(r.docId)
      && (r.previousText === null || withoutYears(r.previousText) !== withoutYears(r.text)));
  }
  const missing = codes.filter((code) => !reports.some((r) => r.stockCode === code));
  if (missing.length > 0) throw new Error(`有価証券報告書の欄が書き出されていない会社です: ${missing.join(", ")}`);
  return reports.filter((r) => codes.includes(r.stockCode));
}
