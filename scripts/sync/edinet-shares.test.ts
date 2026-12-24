/** 有報の保管原本から株数を取り直す経路の、保管メタの読み方を固定する。 */
import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("dotenv/config", () => ({}));
vi.mock("../../src/shared/db/d1-http-client.js", async (original) => ({
  ...await original<typeof import("../../src/shared/db/d1-http-client.js")>(), createD1HttpDb: vi.fn(),
}));
vi.mock("../../services/yuho-quant/src/services/edinet/archive.js", async (original) => ({
  ...await original<typeof import("../../services/yuho-quant/src/services/edinet/archive.js")>(),
  checkDocsCustody: vi.fn(), readSavedEdinetZip: vi.fn(),
}));
vi.mock("../../services/yuho-quant/src/services/edinet/shares-pit.js", () => ({ parseSharesPit: vi.fn() }));
vi.mock("../../services/yuho-quant/src/services/shares-store.js", () => ({
  loadProcessedDocIds: vi.fn(async () => new Map()), storeSharesPitResult: vi.fn(), deleteSharesDoc: vi.fn(),
}));
import { createD1HttpDb } from "../../src/shared/db/d1-http-client.js";
import { checkDocsCustody, readSavedEdinetZip } from "../../services/yuho-quant/src/services/edinet/archive.js";
import { parseSharesPit } from "../../services/yuho-quant/src/services/edinet/shares-pit.js";
import { storeSharesPitResult } from "../../services/yuho-quant/src/services/shares-store.js";
import { main } from "./edinet-shares.js";

// 既存の実一覧の1件 (3776 の有報)。
const primary = JSON.parse(readFileSync(new URL(
  "../../services/yuho-quant/src/tests/fixtures/information-edit-basis-3776/native-entry.json", import.meta.url), "utf8")).doc;

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of ["NOTION_TOKEN", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "D1_DATABASE_ID"]) vi.stubEnv(key, "test");
  vi.stubEnv("NOTION_ARCHIVE_PAGE_ID", "a".repeat(32));
  const rows = [{ docId: primary.docID, edinetCode: primary.edinetCode, docTypeCode: primary.docTypeCode,
    periodEnd: primary.periodEnd, submittedAt: new Date("2026-01-01T00:00:00Z"), code: "3776" }];
  vi.mocked(createD1HttpDb).mockReturnValue({ select: () => ({ from: () => ({ innerJoin: () => ({ orderBy: async () => rows }) }) }) } as never);
  vi.mocked(checkDocsCustody).mockResolvedValue(new Map([[primary.docID, { t1: "complete", t5: "complete" }]]) as never);
  vi.mocked(parseSharesPit).mockReturnValue({ status: "ok", periodEnd: primary.periodEnd } as never);
});
const saved = (metadata: Record<string, unknown>) => vi.mocked(readSavedEdinetZip)
  .mockResolvedValue({ pageId: "page", bytes: Buffer.from("zip"), sha256: "0".repeat(64), metadata } as never);

it.each([
  ["平らに保管した行", () => ({ ...primary, edinetDocType: 1 })],
  ["一覧の生メタを primary に包んだ行", () => ({ docID: primary.docID, edinetDocType: 1, primary })],
])("%sの提出日時を一覧の値のまま使う", async (_name, metadata) => {
  saved(metadata());
  expect(await main(["backfill-annual"])).toBe(0);
  expect(vi.mocked(storeSharesPitResult).mock.calls[0]?.[1]).toMatchObject({ identity: {
    docId: primary.docID, code: "3776", submitDateTime: primary.submitDateTime } });
});

it("提出日時がどこにも無い行は推測せず失敗に数える", async () => {
  saved({ docID: primary.docID, edinetDocType: 1 });
  expect(await main(["backfill-annual"])).toBe(1);
  expect(storeSharesPitResult).not.toHaveBeenCalled();
});
