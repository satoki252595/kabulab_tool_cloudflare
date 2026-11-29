import { describe, expect, it } from "vitest";
import { recordStockSyncFailures } from "./stock-sync-failures.js";

function fakeDb() {
  const calls: string[] = [];
  return {
    calls,
    db: {
      run: async (query: unknown) => {
        calls.push(JSON.stringify(query));
        return {};
      },
    },
  };
}

describe("recordStockSyncFailures", () => {
  it("失敗を行ごとに記録する", async () => {
    const { db, calls } = fakeDb();
    const recorded = await recordStockSyncFailures(db, {
      tradingDate: "2026-11-27",
      runId: "123.1",
      failures: [
        { code: "9969", category: "source_unavailable", error: "実日足が未取得" },
        { code: "228A", category: "networkparse", error: "fetch failed" },
      ],
      nowIso: "2026-11-29T00:00:00.000Z",
    });
    expect(recorded).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls.join(" ")).toContain("stock_sync_failures");
    expect(calls.join(" ")).toContain("source_unavailable");
    expect(calls.join(" ")).toContain("2026-11-27");
  });

  it("取引日が不明な例外中断時は書かない", async () => {
    const { db, calls } = fakeDb();
    const recorded = await recordStockSyncFailures(db, {
      tradingDate: null,
      runId: "123.1",
      failures: [{ code: "7203", category: "unknown", error: "boom" }],
      nowIso: "2026-11-29T00:00:00.000Z",
    });
    expect(recorded).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("長い理由は300文字で切る", async () => {
    const { db, calls } = fakeDb();
    await recordStockSyncFailures(db, {
      tradingDate: "2026-11-27",
      runId: "123.1",
      failures: [{ code: "7203", category: "unknown", error: "x".repeat(400) }],
      nowIso: "2026-11-29T00:00:00.000Z",
    });
    expect(calls[0]).toContain("x".repeat(300));
    expect(calls[0]).not.toContain("x".repeat(301));
  });
});
