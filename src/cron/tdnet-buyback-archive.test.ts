import { describe, expect, it } from "vitest";
import {
  NOTION_PDF_FILES_PER_PAGE,
  buildBuybackManifest,
  buybackR2Key,
  chunkNotionDayRows,
  defaultBuybackWindow,
  jstDayOf,
  selectBuybackCandidates,
} from "./tdnet-buyback-archive.js";

function row(partial: {
  tdnetId: string;
  title: string;
  pubdate: string;
}) {
  return {
    id: Number(partial.tdnetId),
    stockId: 42,
    tdnetId: partial.tdnetId,
    companyCode: "72030",
    companyName: "トヨタ自動車",
    title: partial.title,
    pubdate: new Date(partial.pubdate),
    documentUrl: "https://webapi.yanoshin.jp/rd.php?https://www.release.tdnet.info/inbs/140120261127587702.pdf",
  };
}

describe("selectBuybackCandidates", () => {
  it("取得関連だけを古い順に残し、既存・処分・応募を落とす", () => {
    const rows = [
      row({ tdnetId: "3", title: "自己株式の取得状況に関するお知らせ", pubdate: "2026-11-20T06:30:00Z" }),
      row({ tdnetId: "1", title: "自己株式取得に係る事項の決定に関するお知らせ", pubdate: "2026-11-10T06:30:00Z" }),
      row({ tdnetId: "2", title: "自己株式取得に係る事項の決定に関するお知らせ", pubdate: "2026-11-10T06:30:00Z" }),
      row({ tdnetId: "4", title: "譲渡制限付株式報酬としての自己株式の処分に関するお知らせ", pubdate: "2026-11-01T06:30:00Z" }),
      row({ tdnetId: "5", title: "他社による自己株式の公開買付けへの応募に関するお知らせ", pubdate: "2026-11-05T06:30:00Z" }),
    ];
    const cands = selectBuybackCandidates(rows, new Set(["2"]));
    expect(cands.map((c) => c.tdnetId)).toEqual(["1", "3"]);
    expect(cands[0]?.classification.kind).toBe("resolution");
    expect(cands[1]?.classification.kind).toBe("status");
  });
});

describe("buybackR2Key / jstDayOf", () => {
  it("キーは kabulab-cf 接頭辞 + JST の年/月 + ティッカー + tdnetId-sha", () => {
    // 2026-11-30 16:30 UTC = 2026-12-01 01:30 JST
    const pubdate = new Date("2026-11-30T16:30:00Z");
    expect(jstDayOf(pubdate)).toBe("2026-12-01");
    expect(
      buybackR2Key({ pubdate, ticker: "7203", tdnetId: "1298463", sha256: "ab12" })
    ).toBe("kabulab-cf/tdnet-buyback-pdf/2026/12/7203/1298463-ab12.pdf");
  });

  it("既定窓は保持日数ぶん遡る", () => {
    const now = Date.parse("2026-11-29T00:00:00Z");
    const w = defaultBuybackWindow(now);
    expect(w.toExclusive.getTime() - w.from.getTime()).toBe(
      40 * 86_400_000 + 60_000
    );
  });
});

describe("buildBuybackManifest", () => {
  it("並びを公開順に固定し、台帳の値をそのまま写す", () => {
    const base = {
      ticker: "7203",
      companyCode: "72030",
      companyName: "トヨタ自動車",
      title: "自己株式取得に係る事項の決定に関するお知らせ",
      kind: "resolution",
      isCorrection: 0,
      source: "catalog",
      resolvedUrl: "https://www.release.tdnet.info/inbs/140120261127587702.pdf",
      httpStatus: null,
      r2Bucket: "jp-stock-raw",
      r2Key: "kabulab-cf/tdnet-buyback-pdf/2026/11/7203/1-aa.pdf",
      sha256: "aa",
      sizeBytes: 123,
      extractionStatus: "ok",
      maxShares: 300000,
      maxAmountYen: 2000000000,
      periodFrom: "2026-11-30",
      periodTo: "2027-01-29",
    };
    const manifest = buildBuybackManifest("2026-11-27", [
      { ...base, tdnetId: "2", pubdate: new Date("2026-11-27T07:00:00Z"), status: "archived" },
      { ...base, tdnetId: "1", pubdate: new Date("2026-11-27T06:00:00Z"), status: "unavailable", source: null, resolvedUrl: null, httpStatus: 404, r2Bucket: null, r2Key: null, sha256: null, sizeBytes: null, extractionStatus: "not_attempted", maxShares: null, maxAmountYen: null, periodFrom: null, periodTo: null },
    ]);
    const parsed = JSON.parse(manifest) as {
      schema: string;
      date: string;
      items: Array<{ tdnetId: string; status: string; extraction: { status: string } }>;
    };
    expect(parsed.schema).toBe("tdnet-buyback-pdf-manifest-v1");
    expect(parsed.items.map((i) => i.tdnetId)).toEqual(["1", "2"]);
    expect(parsed.items[0]?.status).toBe("unavailable");
    expect(parsed.items[0]?.extraction.status).toBe("not_attempted");
    // 同じ入力からは同じ文字列 (冪等キーの前提)
    expect(buildBuybackManifest("2026-11-27", [
      { ...base, tdnetId: "1", pubdate: new Date("2026-11-27T06:00:00Z"), status: "unavailable", source: null, resolvedUrl: null, httpStatus: 404, r2Bucket: null, r2Key: null, sha256: null, sizeBytes: null, extractionStatus: "not_attempted", maxShares: null, maxAmountYen: null, periodFrom: null, periodTo: null },
      { ...base, tdnetId: "2", pubdate: new Date("2026-11-27T07:00:00Z"), status: "archived" },
    ])).toBe(manifest);
  });

  it("分割時は part を含み、単一パートの形は変えない", () => {
    const base = {
      ticker: "7203", companyCode: "72030", companyName: "トヨタ自動車",
      title: "自己株式の取得状況に関するお知らせ", kind: "status",
      isCorrection: 0, source: "catalog", resolvedUrl: null, httpStatus: null,
      r2Bucket: "jp-stock-raw", r2Key: "k", sha256: "aa", sizeBytes: 1,
      extractionStatus: "not_found", maxShares: null, maxAmountYen: null,
      periodFrom: null, periodTo: null,
    };
    const rows = [{ ...base, tdnetId: "1", pubdate: new Date("2026-11-02T00:00:00Z"), status: "archived" }];
    const single = JSON.parse(buildBuybackManifest("2026-11-02", rows)) as Record<string, unknown>;
    expect(single.part).toBeUndefined();
    const parted = JSON.parse(
      buildBuybackManifest("2026-11-02", rows, { index: 2, total: 3 })
    ) as { part?: { index: number; total: number } };
    expect(parted.part).toEqual({ index: 2, total: 3 });
  });
});

describe("chunkNotionDayRows (Notion 100ファイル上限の分割)", () => {
  function pendingRow(tdnetId: string, status: string) {
    return {
      tdnetId, ticker: "7203", companyCode: "72030", companyName: "トヨタ自動車",
      title: "自己株式の取得状況に関するお知らせ",
      pubdate: new Date("2026-11-02T00:00:00Z"), kind: "status",
      isCorrection: 0, status, source: null, resolvedUrl: null, httpStatus: null,
      r2Bucket: null, r2Key: null, sha256: null, sizeBytes: null,
      extractionStatus: "not_attempted", maxShares: null, maxAmountYen: null,
      periodFrom: null, periodTo: null,
    };
  }

  it("上限以下は1パート、上限超は99件ごとに分かれる", () => {
    const few = Array.from({ length: 5 }, (_, i) => pendingRow(String(i + 1), "archived"));
    expect(chunkNotionDayRows(few)).toHaveLength(1);

    // 2026-11-02 の実績 (163件) を模す
    const many = Array.from({ length: 163 }, (_, i) => pendingRow(String(i + 1), "archived"));
    const parts = chunkNotionDayRows(many);
    expect(parts.map((p) => p.length)).toEqual([
      NOTION_PDF_FILES_PER_PAGE,
      163 - NOTION_PDF_FILES_PER_PAGE,
    ]);
    // 欠落・重複・順序崩れなし
    expect(parts.flat().map((r) => r.tdnetId)).toEqual(many.map((r) => r.tdnetId));
  });

  it("unavailable 行はファイル枠を消費せず同梱される", () => {
    const rows = [
      ...Array.from({ length: NOTION_PDF_FILES_PER_PAGE }, (_, i) =>
        pendingRow(String(i + 1), "archived")
      ),
      pendingRow("u1", "unavailable"),
      pendingRow("a-next", "archived"),
    ];
    const parts = chunkNotionDayRows(rows);
    expect(parts).toHaveLength(2);
    expect(parts[0]?.at(-1)?.tdnetId).toBe("u1");
    expect(parts[1]?.map((r) => r.tdnetId)).toEqual(["a-next"]);
  });

  it("空入力でも1パート (空) を返し、呼び出し側の形を崩さない", () => {
    expect(chunkNotionDayRows([])).toEqual([[]]);
  });
});
