/**
 * 有報の会計期末を決める。一覧で決まらない訂正有報だけ、書類自身の記載を読む。
 *
 * EDINET の一覧では、訂正有報の対象期間は書類名に書かれる。ところが書類名が
 * 「訂正有価証券報告書」だけの書類が年に数件あり、一覧からは期間が分からない。
 * 書類の CSV には、提出者が付けた書類情報 (DEI) として、会計期末・提出者・訂正対象の
 * 書類番号がある。一覧の提出者・親書類と一致したときだけ、その会計期末を使う。
 */
import type { recordEdinetZip } from "./archive.js";
import type { downloadDocument } from "./client.js";
import { parseEdinetCsvZip, type EdinetCsvRow } from "./csv.js";
import { resolveReportPeriodEnd, type EdinetDoc } from "./types.js";

/** 取得した CSV の ZIP。会計期末を決めた後、呼び出し側が本文の読み取りに使い回す。 */
export interface FetchedCsv {
  zip: Buffer;
  fetchedAt: string;
}

/** 書類情報の値。書かれていない・食い違う値が複数あるときは null。 */
function deiValue(rows: readonly EdinetCsvRow[], name: string): string | null {
  const values = new Set(
    rows.filter((row) => row.elementId === `jpdei_cor:${name}`).map((row) => row.value.trim())
  );
  return values.size === 1 ? [...values][0] : null;
}

/** 訂正有報の CSV から会計期末を読む。一覧の提出者・親書類と一致しなければ null。 */
export function periodEndFromCsv(doc: EdinetDoc, rows: readonly EdinetCsvRow[]): string | null {
  const periodEnd = deiValue(rows, "CurrentPeriodEndDateDEI");
  const matches =
    periodEnd !== null &&
    /^\d{4}-\d{2}-\d{2}$/.test(periodEnd) &&
    deiValue(rows, "CurrentFiscalYearEndDateDEI") === periodEnd &&
    deiValue(rows, "TypeOfCurrentPeriodDEI") === "FY" &&
    deiValue(rows, "AmendmentFlagDEI") === "true" &&
    deiValue(rows, "EDINETCodeDEI") === doc.edinetCode &&
    deiValue(rows, "IdentificationOfDocumentSubjectToAmendmentDEI") === doc.parentDocID;
  return matches ? periodEnd : null;
}

/**
 * 会計期末を決める。決められなければ null。
 *
 * 書類自身を読んだのに決められなかったときは、取得した CSV を保管してから null を返す
 * (取得したファイルは必ず保管する。ルール6)。
 */
export async function resolvePeriodEnd(
  doc: EdinetDoc,
  io: {
    downloadDocument: typeof downloadDocument;
    recordEdinetZip: typeof recordEdinetZip;
  }
): Promise<{ periodEnd: string; csv: FetchedCsv | null } | null> {
  const listed = resolveReportPeriodEnd(doc);
  if (listed !== null) return { periodEnd: listed, csv: null };
  if (doc.docTypeCode !== "130" || doc.csvFlag !== "1" || !doc.edinetCode || !doc.parentDocID) return null;

  const csv = { zip: await io.downloadDocument(doc.docID, 5), fetchedAt: new Date().toISOString() };
  try {
    const periodEnd = periodEndFromCsv(doc, parseEdinetCsvZip(csv.zip));
    if (periodEnd !== null) return { periodEnd, csv };
  } catch (e) {
    console.warn(`[edinet] 会計期末を読むための CSV を解析できない docID=${doc.docID}: ${(e as Error).message}`);
  }
  await io.recordEdinetZip({
    service: "yuho-quant",
    docID: doc.docID,
    type: 5,
    zip: csv.zip,
    source: `EDINET API v2 /documents/${doc.docID}?type=5`,
    fetchedAt: csv.fetchedAt,
    metadata: {
      docID: doc.docID,
      edinetCode: doc.edinetCode,
      secCode: doc.secCode,
      filerName: doc.filerName,
      docTypeCode: doc.docTypeCode,
      parentDocID: doc.parentDocID,
      submitDateTime: doc.submitDateTime,
      ingestPhase: "period-unresolved",
    },
  });
  return null;
}
