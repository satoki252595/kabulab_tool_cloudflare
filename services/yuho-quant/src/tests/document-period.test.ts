/**
 * 会計期末の決め方のテスト。一覧で決まる書類は通信せず、一覧で決まらない訂正有報だけ
 * 書類自身の記載 (DEI) を読む。提出者・親書類が一覧と違う書類の期間は使わない。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { periodEndFromCsv, resolvePeriodEnd } from "../services/edinet/document-period.js";
import { parseEdinetCsvZip, type EdinetCsvRow } from "../services/edinet/csv.js";
import type { recordEdinetZip } from "../services/edinet/archive.js";
import type { downloadDocument } from "../services/edinet/client.js";
import type { EdinetDoc } from "../services/edinet/types.js";

vi.mock("../services/edinet/csv.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../services/edinet/csv.js")>();
  return { ...mod, parseEdinetCsvZip: vi.fn() };
});

/** 書類名に対象期間が無い訂正有報 (合成)。 */
const amended: EdinetDoc = {
  seqNumber: 1,
  docID: "S100AMND",
  edinetCode: "E00001",
  secCode: "10010",
  JCN: null,
  filerName: "テスト提出者",
  ordinanceCode: "010",
  formCode: "030001",
  docTypeCode: "130",
  periodStart: null,
  periodEnd: null,
  submitDateTime: "2026-06-18 11:38",
  docDescription: "訂正有価証券報告書",
  xbrlFlag: "1",
  csvFlag: "1",
  withdrawalStatus: "0",
  parentDocID: "S100ORIG",
};

const dei = {
  CurrentPeriodEndDateDEI: "2026-03-31",
  CurrentFiscalYearEndDateDEI: "2026-03-31",
  TypeOfCurrentPeriodDEI: "FY",
  AmendmentFlagDEI: "true",
  EDINETCodeDEI: "E00001",
  IdentificationOfDocumentSubjectToAmendmentDEI: "S100ORIG",
};

function row(elementId: string, value: string): EdinetCsvRow {
  return {
    elementId,
    itemName: "",
    contextId: "FilingDateInstant",
    relativeYear: "提出日時点",
    consolidatedOrNonConsolidated: "その他",
    periodOrInstant: "時点",
    unitId: "－",
    unit: "－",
    value,
  };
}

const rows = (values: Partial<typeof dei> = dei): EdinetCsvRow[] =>
  Object.entries(values).map(([name, value]) => row(`jpdei_cor:${name}`, value));

function setupIo(): { downloadDocument: Mock<typeof downloadDocument>; recordEdinetZip: Mock<typeof recordEdinetZip> } {
  return {
    downloadDocument: vi.fn<typeof downloadDocument>(async () => Buffer.from("csv-zip")),
    recordEdinetZip: vi.fn<typeof recordEdinetZip>(async () => ({
      pageId: "page-x",
      outcome: "recorded",
      fileTooLarge: false,
      manifestMatch: "written",
    })),
  };
}

beforeEach(() => {
  vi.mocked(parseEdinetCsvZip).mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("periodEndFromCsv", () => {
  it("提出者・親書類・訂正の印が一覧と合うときだけ、書類の会計期末を返す", () => {
    expect(periodEndFromCsv(amended, rows())).toBe("2026-03-31");
  });

  it("同じ値が2回書かれていても読み、違う値が並ぶ項目は読まない", () => {
    expect(periodEndFromCsv(amended, [...rows(), row("jpdei_cor:CurrentPeriodEndDateDEI", "2026-03-31")])).toBe("2026-03-31");
    expect(periodEndFromCsv(amended, [...rows(), row("jpdei_cor:CurrentPeriodEndDateDEI", "2025-03-31")])).toBeNull();
  });

  it.each([
    ["期末が日付でない", { CurrentPeriodEndDateDEI: "－", CurrentFiscalYearEndDateDEI: "－" }],
    ["期末と事業年度末が違う", { CurrentFiscalYearEndDateDEI: "2027-03-31" }],
    ["通期でない", { TypeOfCurrentPeriodDEI: "HY" }],
    ["訂正の印が無い", { AmendmentFlagDEI: "false" }],
    ["提出者が違う", { EDINETCodeDEI: "E00002" }],
    ["訂正の対象が親書類と違う", { IdentificationOfDocumentSubjectToAmendmentDEI: "S100XXXX" }],
  ])("%s書類の期間は使わない", (_name, changed) => {
    expect(periodEndFromCsv(amended, rows({ ...dei, ...changed }))).toBeNull();
  });

  it("書類情報が1つでも欠けていれば使わない", () => {
    for (const name of Object.keys(dei)) {
      const rest = rows().filter((r) => r.elementId !== `jpdei_cor:${name}`);
      expect(periodEndFromCsv(amended, rest), name).toBeNull();
    }
  });
});

describe("resolvePeriodEnd", () => {
  it("一覧か書類名で決まる書類は、通信しない", async () => {
    const io = setupIo();
    expect(await resolvePeriodEnd({ ...amended, docTypeCode: "120", periodEnd: "2025-03-31" }, io))
      .toEqual({ periodEnd: "2025-03-31", csv: null });
    expect(await resolvePeriodEnd(
      { ...amended, docDescription: "訂正有価証券報告書－第31期(2025/03/01－2026/02/28)" }, io
    )).toEqual({ periodEnd: "2026-02-28", csv: null });
    expect(io.downloadDocument).not.toHaveBeenCalled();
    expect(io.recordEdinetZip).not.toHaveBeenCalled();
  });

  it("書類名に期間の無い訂正有報は、CSV を1回取って期間を読み、そのまま渡す", async () => {
    const io = setupIo();
    vi.mocked(parseEdinetCsvZip).mockReturnValue(rows());
    const resolved = await resolvePeriodEnd(amended, io);
    expect(resolved?.periodEnd).toBe("2026-03-31");
    expect(resolved?.csv?.zip.toString()).toBe("csv-zip");
    expect(resolved?.csv?.fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(io.downloadDocument.mock.calls).toEqual([["S100AMND", 5]]);
    // 保管は、期間が決まった後の通常の経路が行う。
    expect(io.recordEdinetZip).not.toHaveBeenCalled();
  });

  it.each([
    ["訂正でない有報", { docTypeCode: "120" }],
    ["CSV の無い書類", { csvFlag: "0" }],
    ["提出者の無い書類", { edinetCode: null }],
    ["親書類の無い書類", { parentDocID: null }],
  ])("%sは、通信せず「決まらない」とする", async (_name, changed) => {
    const io = setupIo();
    expect(await resolvePeriodEnd({ ...amended, ...changed }, io)).toBeNull();
    expect(io.downloadDocument).not.toHaveBeenCalled();
  });

  it("読んでも決まらなければ、取った CSV を保管してから「決まらない」とする", async () => {
    const io = setupIo();
    vi.mocked(parseEdinetCsvZip).mockReturnValue(rows({ ...dei, EDINETCodeDEI: "E00002" }));
    expect(await resolvePeriodEnd(amended, io)).toBeNull();
    expect(io.recordEdinetZip.mock.calls).toMatchObject([[{
      service: "yuho-quant",
      docID: "S100AMND",
      type: 5,
      metadata: { docID: "S100AMND", parentDocID: "S100ORIG", ingestPhase: "period-unresolved" },
    }]]);
    expect(io.recordEdinetZip.mock.calls[0][0].zip.toString()).toBe("csv-zip");
  });

  it("CSV を解析できないときも保管し、保管の失敗は握りつぶさない", async () => {
    const io = setupIo();
    vi.mocked(parseEdinetCsvZip).mockImplementation(() => {
      throw new Error("壊れた ZIP");
    });
    expect(await resolvePeriodEnd(amended, io)).toBeNull();
    expect(io.recordEdinetZip).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("壊れた ZIP"));
    io.recordEdinetZip.mockRejectedValueOnce(new Error("notion down"));
    await expect(resolvePeriodEnd(amended, io)).rejects.toThrow("notion down");
  });
});
