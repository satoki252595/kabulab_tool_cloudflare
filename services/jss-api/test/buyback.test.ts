/**
 * 自社株買い PDF アーカイブの読み取り口 (内部面のみ) のテスト。
 *
 * D1 / R2 はスタブ (実通信なし)。行の値は形状確認用の配管フィクスチャで、
 * 実在企業の実測値ではない。選択規則は発行 SQL の形で固定する
 * (`g1.test.ts` と同方針)。
 */
import { describe, expect, it } from "vitest";

import privateApp from "../src/private";
import publicApp from "../src/public";
import type { PrivateEnv, PublicEnv } from "../src/shared/types";
import { stubD1, stubR2 } from "./helpers";

const AUTH = { headers: { "X-API-Key": "secret-key" } };
const SHA = "a".repeat(64);
const KEY = `kabulab-cf/tdnet-buyback-pdf/2026/11/7203/1298463-${SHA}.pdf`;
const PDF_BYTES = new TextEncoder().encode("%PDF-1.4 fixture");

const ARCHIVED_ROW: Record<string, unknown> = {
  tdnet_id: "1298463", code: "7203", company_code: "72030",
  company_name: "テスト自動車",
  title: "自己株式取得に係る事項の決定に関するお知らせ",
  pubdate: 1_795_770_600, kind: "resolution", is_correction: 0,
  document_url: "https://example.test/doc.pdf", status: "archived",
  source: "catalog", resolved_url: "https://example.test/doc.pdf",
  http_status: null, r2_bucket: "jp-stock-raw", r2_key: KEY,
  sha256: SHA, size_bytes: PDF_BYTES.byteLength,
  extraction_status: "ok", max_shares: 300000, max_amount_yen: 2000000000,
  period_from: "2026-11-30", period_to: "2027-01-29",
  archived_at: 1_795_800_000, _id: 7,
};

const UNAVAILABLE_ROW: Record<string, unknown> = {
  ...ARCHIVED_ROW,
  tdnet_id: "1298000", title: "自己株式の取得状況に関するお知らせ",
  pubdate: 1_794_000_000, kind: "status", status: "unavailable",
  source: null, resolved_url: null, http_status: 404,
  r2_bucket: null, r2_key: null, sha256: null, size_bytes: null,
  extraction_status: "not_attempted", max_shares: null,
  max_amount_yen: null, period_from: null, period_to: null, _id: 3,
};

function buybackD1(rows: Record<string, unknown>[] = [ARCHIVED_ROW, UNAVAILABLE_ROW]) {
  return stubD1((sql, params) => {
    if (!sql.includes("ir_buyback_pdf_archive")) return [];
    if (sql.includes("WHERE a.tdnet_id = ?")) {
      return rows.filter((r) => r.tdnet_id === params[0]);
    }
    return rows;
  });
}

function privateEnv(overrides: Partial<PrivateEnv> = {}): PrivateEnv {
  return {
    DB: buybackD1(),
    RAW: stubR2({ [KEY]: PDF_BYTES }),
    VWAP: stubR2({}),
    SUPPLY: stubR2({}),
    SURFACE: "private",
    JSS_API_KEYS: "secret-key",
    ...overrides,
  };
}

function publicEnv(): PublicEnv {
  return { DB: stubD1(() => []), RAW: stubR2({}), SURFACE: "public" };
}

describe("REST /v1/buyback-pdfs", () => {
  it("台帳行 (archived/unavailable 両方) と factual-cite を返す", async () => {
    const res = await privateApp.request("/v1/buyback-pdfs", AUTH, privateEnv());
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Record<string, unknown>[];
      meta: { cursor: string | null; licenses: string[] };
    };
    expect(body.meta.licenses).toEqual(["factual-cite"]);
    expect(body.data).toHaveLength(2);
    const archived = body.data[0]!;
    expect(archived.code).toBe("7203");
    expect(archived.kind).toBe("resolution");
    expect(archived.is_correction).toBe(false);
    expect(archived.max_shares).toBe(300000);
    expect(archived.max_amount_yen).toBe(2000000000);
    expect(archived.period_from).toBe("2026-11-30");
    expect(archived.period_to).toBe("2027-01-29");
    expect(archived._id).toBeUndefined();
    const unavailable = body.data[1]!;
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.sha256).toBeNull();
    expect(unavailable.extraction_status).toBe("not_attempted");
  });

  it("未知の kind / status フィルタは 400", async () => {
    const bad1 = await privateApp.request("/v1/buyback-pdfs?kind=buyback", AUTH, privateEnv());
    expect(bad1.status).toBe(400);
    expect(((await bad1.json()) as { error: { code: string } }).error.code).toBe("invalid_kind");
    const bad2 = await privateApp.request("/v1/buyback-pdfs?status=saved", AUTH, privateEnv());
    expect(bad2.status).toBe(400);
  });

  it("発行 SQL は台帳表を pubdate 降順で引き、絞り込みを束縛する", async () => {
    let seenSql = "";
    let seenParams: unknown[] = [];
    const db = stubD1((sql, params) => {
      seenSql = sql;
      seenParams = params;
      return [];
    });
    const res = await privateApp.request(
      "/v1/buyback-pdfs?code=7203&kind=resolution&status=archived&from=2026-11-01&to=2026-11-30",
      AUTH,
      privateEnv({ DB: db }),
    );
    expect(res.status).toBe(200);
    expect(seenSql).toContain("FROM ir_buyback_pdf_archive a");
    expect(seenSql).toContain("a.ticker = ?");
    expect(seenSql).toContain("a.kind = ?");
    expect(seenSql).toContain("a.status = ?");
    expect(seenSql).toContain("ORDER BY a.pubdate DESC, a.id DESC");
    expect(seenParams).toContain("7203");
    expect(seenParams).toContain("resolution");
    expect(seenParams).toContain("archived");
  });

  it("壊れた保存値 (未知 kind) は 200 にせず throw する", async () => {
    const broken = { ...ARCHIVED_ROW, kind: "謎" };
    const res = await privateApp.request(
      "/v1/buyback-pdfs",
      AUTH,
      privateEnv({ DB: buybackD1([broken]) }),
    );
    expect(res.status).toBe(500);
  });

  it("公開面に存在せず、内部面は fail-closed", async () => {
    expect((await publicApp.request("/v1/buyback-pdfs", {}, publicEnv())).status).toBe(404);
    expect((await publicApp.request("/v1/buyback-pdfs/1298463/pdf", {}, publicEnv())).status).toBe(404);
    expect((await privateApp.request("/v1/buyback-pdfs", {}, privateEnv())).status).toBe(401);
    expect(
      (await privateApp.request("/v1/buyback-pdfs", {}, privateEnv({ JSS_API_KEYS: undefined }))).status,
    ).toBe(503);
  });
});

describe("REST /v1/buyback-pdfs/:tdnetId/pdf", () => {
  it("保存済み原本を application/pdf で返す", async () => {
    const res = await privateApp.request("/v1/buyback-pdfs/1298463/pdf", AUTH, privateEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/pdf");
    expect(res.headers.get("X-Sha256")).toBe(SHA);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(new TextDecoder().decode(bytes)).toBe("%PDF-1.4 fixture");
  });

  it("台帳に無い開示は 404 not_found、原本確定不能は original_unavailable", async () => {
    const missing = await privateApp.request("/v1/buyback-pdfs/9999999/pdf", AUTH, privateEnv());
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("not_found");
    const unavail = await privateApp.request("/v1/buyback-pdfs/1298000/pdf", AUTH, privateEnv());
    expect(unavail.status).toBe(404);
    expect(((await unavail.json()) as { error: { code: string } }).error.code).toBe("original_unavailable");
  });

  it("数字でない tdnetId は 400", async () => {
    const res = await privateApp.request("/v1/buyback-pdfs/abc/pdf", AUTH, privateEnv());
    expect(res.status).toBe(400);
  });

  it("台帳 archived なのに R2 実体が無い場合は 404 にせず throw する", async () => {
    const res = await privateApp.request(
      "/v1/buyback-pdfs/1298463/pdf",
      AUTH,
      privateEnv({ RAW: stubR2({}) }),
    );
    expect(res.status).toBe(500);
  });
});
