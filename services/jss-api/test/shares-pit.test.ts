/**
 * 時点発行済株式数 PIT 読み取り (/v1/shares/:code, jp_shares_pit) のテスト。
 *
 * D1 スタブは「選択済みの行」を返し、選択規則 (asOf の JST 終端カットオフ・
 * 開示日時の降順) は発行 SQL と bind 値の形で固定する (g1.test.ts と同方針)。
 * 行の値は形状確認用の配管フィクスチャで、実在企業の実測値ではない。
 */
import { describe, expect, it } from "vitest";

import privateApp from "../src/private";
import publicApp from "../src/public";
import { fetchSharesPit, jstDayStartEpoch } from "../src/shared/g1";
import { TOOLS, handleMcp } from "../src/shared/mcp";
import type { PrivateEnv, PublicEnv } from "../src/shared/types";
import { stubD1, stubR2 } from "./helpers";

const AUTH = { headers: { "X-API-Key": "secret-key" } };

function fact(over: Record<string, unknown>): Record<string, unknown> {
  return {
    doc_id: "S100TEST1", doc_type_code: "120", period_end: "2026-03-31",
    disclosed_at: 1_795_000_000, submit_date_time: "2026-06-25 15:30",
    metric: "issued", basis_kind: "period-end", basis_date: "2026-03-31",
    share_scope: "ordinary", class_key: "jpcrp_cor:OrdinaryShareMember",
    shares: 1_000_000, license_tag: "commercial-ok", name: "テスト自動車",
    ...over,
  };
}

const SINGLE_ROWS = [
  fact({}),
  fact({ share_scope: "all-classes", class_key: "", shares: 1_000_000 }),
  fact({ basis_kind: "filing-date", basis_date: "2026-06-25", shares: 1_010_000 }),
  fact({ basis_kind: "filing-date", basis_date: "2026-06-25", share_scope: "all-classes", class_key: "", shares: 1_010_000 }),
  fact({ metric: "treasury", share_scope: "all-classes", class_key: "", shares: 50_000 }),
];

function d1With(rows: Record<string, unknown>[], opts: { known?: boolean; hasAny?: boolean } = {}) {
  const seen: { sql: string; params: unknown[] }[] = [];
  const db = stubD1((sql, params) => {
    seen.push({ sql, params });
    if (sql.includes("FROM yuho_issued_shares s")) return rows;
    if (sql.includes("SELECT 1 AS one FROM yuho_issued_shares")) {
      return opts.hasAny ? [{ one: 1 }] : [];
    }
    if (sql.includes("SELECT code FROM core_stocks")) {
      return opts.known === false ? [] : [{ code: String(params[0]) }];
    }
    return [];
  });
  return { db, seen };
}

function privateEnv(db: D1Database): PrivateEnv {
  return { DB: db, RAW: stubR2({}), SUPPLY: stubR2({}), VWAP: stubR2({}),
    SURFACE: "private", JSS_API_KEYS: "secret-key" } as PrivateEnv;
}

describe("GET /v1/shares/:code", () => {
  it("単一種類では期末の普通株−自己株式を outstanding として返す", async () => {
    const { db, seen } = d1With(SINGLE_ROWS);
    const res = await privateApp.request("/v1/shares/7203?asOf=2026-06-30", AUTH, privateEnv(db));
    expect(res.status).toBe(200);
    const body = await res.json() as { data: Record<string, never>; meta: { licenses: string[]; attribution: string[] } };
    expect(body.meta.attribution.join(" ")).toContain("EDINET");
    expect(body.meta.licenses).toEqual(["commercial-ok"]);
    expect(body.data.multi_class).toBe(false);
    expect(body.data.period_end_shares).toMatchObject({
      issued_ordinary: 1_000_000, issued_all_classes: 1_000_000, treasury: 50_000,
      shares_outstanding: 950_000, outstanding_scope: "ordinary", outstanding_note: null,
    });
    expect(body.data.filing_date_issued).toMatchObject({ basis_date: "2026-06-25", issued_ordinary: 1_010_000 });
    const main = seen.find((s) => s.sql.includes("FROM yuho_issued_shares s"))!;
    expect(main.sql).toContain("disclosed_at < ?");
    expect(main.sql).toContain("ORDER BY s.disclosed_at DESC");
    expect(main.params).toEqual(["7203", jstDayStartEpoch("2026-06-30") + 86400]);
  });

  it("asOf 必須・形式不正は 400、コード不正も 400", async () => {
    const { db } = d1With(SINGLE_ROWS);
    const env = privateEnv(db);
    expect((await privateApp.request("/v1/shares/7203", AUTH, env)).status).toBe(400);
    const bad = await privateApp.request("/v1/shares/7203?asOf=2026-02-30", AUTH, env);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("invalid_as_of");
    expect((await privateApp.request("/v1/shares/ABCD?asOf=2026-06-30", AUTH, env)).status).toBe(400);
  });

  it("404 の理由を未知コード/未収録/基準日以前なしで分ける", async () => {
    const unknown = d1With([], { known: false });
    const r1 = await privateApp.request("/v1/shares/9999?asOf=2026-06-30", AUTH, privateEnv(unknown.db));
    expect(r1.status).toBe(404);
    expect(((await r1.json()) as { error: { code: string } }).error.code).toBe("unknown_code");

    const none = d1With([], { known: true, hasAny: false });
    const r2 = await privateApp.request("/v1/shares/7203?asOf=2026-06-30", AUTH, privateEnv(none.db));
    expect(((await r2.json()) as { error: { code: string } }).error.code).toBe("no_shares_in_store");

    const future = d1With([], { known: true, hasAny: true });
    const r3 = await privateApp.request("/v1/shares/7203?asOf=2020-01-01", AUTH, privateEnv(future.db));
    expect(((await r3.json()) as { error: { code: string } }).error.code).toBe("no_disclosure_on_or_before");
  });

  it("複数種類では全種類合計ベースになり注記が付く", async () => {
    const rows = [
      fact({ shares: 800_000 }),
      fact({ share_scope: "other-class", class_key: "ext:ClassOnePreferredShareMember", shares: 200_000 }),
      fact({ share_scope: "all-classes", class_key: "", shares: 1_000_000 }),
      fact({ metric: "treasury", share_scope: "all-classes", class_key: "", shares: 10_000 }),
    ];
    const { db } = d1With(rows);
    const res = await privateApp.request("/v1/shares/7203?asOf=2026-06-30", AUTH, privateEnv(db));
    const body = await res.json() as { data: Record<string, never> };
    expect(body.data.multi_class).toBe(true);
    expect(body.data.period_end_shares).toMatchObject({
      shares_outstanding: 990_000, outstanding_scope: "all-classes",
    });
    expect((body.data.period_end_shares as unknown as { outstanding_note: string }).outstanding_note).toContain("複数種類");
  });

  it("自己株式が無ければ outstanding を算出しない", async () => {
    const { db } = d1With([fact({})]);
    const res = await privateApp.request("/v1/shares/7203?asOf=2026-06-30", AUTH, privateEnv(db));
    const body = await res.json() as { data: Record<string, never> };
    expect(body.data.period_end_shares).toMatchObject({ shares_outstanding: null, outstanding_scope: null });
  });

  it("最新文書の fact だけを使い、旧文書と合成しない", async () => {
    const rows = [
      fact({ shares: 1_100_000 }),
      fact({ metric: "treasury", share_scope: "all-classes", class_key: "", shares: 10_000 }),
      fact({ doc_id: "S100TEST0", disclosed_at: 1_760_000_000, shares: 900_000 }),
      fact({ doc_id: "S100TEST0", disclosed_at: 1_760_000_000, metric: "treasury", share_scope: "all-classes", class_key: "", shares: 99_000 }),
    ];
    const { db } = d1With(rows);
    const result = await fetchSharesPit(db, "7203", "2026-06-30");
    expect(result?.doc_id).toBe("S100TEST1");
    expect(result?.period_end_shares.shares_outstanding).toBe(1_090_000);
    expect(result?.facts).toHaveLength(2);
  });

  it("議決権表由来の自己株式0 (ordinary) でも outstanding を返す", async () => {
    const rows = [
      fact({}),
      fact({ metric: "treasury", share_scope: "ordinary",
        class_key: "jpcrp_cor:OrdinarySharesTreasurySharesSharesWithFullVotingRightsTreasurySharesEtcMember", shares: 0 }),
    ];
    const { db } = d1With(rows);
    const res = await privateApp.request("/v1/shares/7203?asOf=2026-06-30", AUTH, privateEnv(db));
    const body = await res.json() as { data: Record<string, never> };
    expect(body.data.period_end_shares).toMatchObject({
      treasury: 0, treasury_scope: "ordinary", shares_outstanding: 1_000_000, outstanding_scope: "ordinary",
    });
  });

  it("公開面には存在しない", async () => {
    const env = { DB: d1With(SINGLE_ROWS).db, RAW: stubR2({}), SURFACE: "public" } as PublicEnv;
    const res = await publicApp.request("/v1/shares/7203?asOf=2026-06-30", {}, env);
    expect(res.status).toBe(404);
  });
});

describe("MCP jp_shares_pit", () => {
  it("tools/list に並び、封筒で返る", async () => {
    expect(TOOLS.map((t) => t.name)).toContain("jp_shares_pit");
    const { db } = d1With(SINGLE_ROWS);
    const env = privateEnv(db);
    const res = await handleMcp(new Request("https://example.test/mcp", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "jp_shares_pit", arguments: { code: "7203", asOf: "2026-06-30" } } }),
    }), env);
    const body = await res.json() as { result: { content: Array<{ text: string }> } };
    const payload = JSON.parse(body.result.content[0]?.text ?? "") as { data: Record<string, never>; meta: { licenses: string[] } };
    expect(payload.meta.licenses).toEqual(["commercial-ok"]);
    expect(payload.data.period_end_shares).toMatchObject({ shares_outstanding: 950_000 });
  });
});
