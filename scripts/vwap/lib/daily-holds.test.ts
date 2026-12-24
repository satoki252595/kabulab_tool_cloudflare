import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  HOLD_RESOLVE_SQL,
  HOLD_UNRESOLVED_SELECT,
  HOLD_UPSERT_SQL,
  buildHoldLedgerUpdate,
  classifyHoldReason,
  loadHeldCodes,
  recordDailyHolds,
  type HoldLedgerQuery,
} from "./daily-holds.js";
import type { IngestCodeOutcome } from "./ingest-guard.js";

const error = (reason: string, latest: string | null = null): IngestCodeOutcome => ({
  status: "error",
  latestSourceBar: latest,
  bodySha: null,
  reason,
});
const written = (): IngestCodeOutcome => ({
  status: "written",
  latestSourceBar: "2026-11-27",
  bodySha: "sha",
});

describe("classifyHoldReason", () => {
  it("session と repair の HOLD だけを分類する", () => {
    expect(classifyHoldReason("Error: daily session HOLD: 独立benchmark日と一致しません")).toBe("session");
    expect(classifyHoldReason("Error: repair HOLD: in-range 旧 1 件が fresh に欠落")).toBe("repair");
    expect(classifyHoldReason("Error: fetch failed")).toBeNull();
    expect(classifyHoldReason(undefined)).toBeNull();
  });
});

describe("buildHoldLedgerUpdate", () => {
  it("HOLD の error だけを台帳対象にし、written は resolve 候補にする", () => {
    const update = buildHoldLedgerUpdate({
      "446A": error("Error: daily session HOLD: x", "2026-11-24"),
      "657A": error("Error: repair HOLD: y"),
      "7203": error("Error: network timeout"),
      "7204": written(),
      "7205": { status: "skipped", latestSourceBar: null, bodySha: null },
    });
    expect(update.holds).toEqual([
      { code: "446A", reasonCode: "session", sourceLatestBar: "2026-11-24" },
      { code: "657A", reasonCode: "repair", sourceLatestBar: null },
    ]);
    expect(update.resolved).toEqual(["7204"]);
  });
});

describe("recordDailyHolds", () => {
  it("HOLD を upsert し、未解決行にある書込成功銘柄だけ resolve する", async () => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const query: HoldLedgerQuery = async (sql, params) => {
      calls.push({ sql, params: [...params] });
      if (sql === HOLD_UNRESOLVED_SELECT) return [{ code: "7204" }, { code: "9999" }];
      return [];
    };
    const result = await recordDailyHolds(
      {
        "446A": error("Error: daily session HOLD: x", "2026-11-24"),
        "7204": written(),
        "7205": written(),
      },
      "123.45",
      "2026-11-29T00:00:00.000Z",
      query
    );
    expect(result).toEqual({ holds: 1, resolved: 1 });
    expect(calls.map((c) => c.sql)).toEqual([
      HOLD_UPSERT_SQL,
      HOLD_UNRESOLVED_SELECT,
      HOLD_RESOLVE_SQL,
    ]);
    expect(calls[0].params).toEqual([
      "446A", "session", "2026-11-24", "123.45", "123.45",
      "2026-11-29T00:00:00.000Z", "2026-11-29T00:00:00.000Z",
    ]);
    expect(calls[2].params).toEqual(["2026-11-29T00:00:00.000Z", "7204"]);
  });

  it("対象が無ければ D1 へ何も送らない", async () => {
    let called = 0;
    const query: HoldLedgerQuery = async () => {
      called++;
      return [];
    };
    const result = await recordDailyHolds({}, "1.2", "2026-11-29T00:00:00.000Z", query);
    expect(result).toEqual({ holds: 0, resolved: 0 });
    expect(called).toBe(0);
  });
});

describe("保留中の銘柄だけの取り直し", () => {
  it("母集団にある未解決の銘柄だけを返し、外れた銘柄は別に示す", async () => {
    const query: HoldLedgerQuery = async (sql) => {
      expect(sql).toBe(HOLD_UNRESOLVED_SELECT);
      return [{ code: "1003" }, { code: "1001" }, { code: "1999" }];
    };
    expect(await loadHeldCodes(["1001", "1002", "1003"], query)).toEqual({ codes: ["1001", "1003"], outside: ["1999"] });
  });

  it("同じrunの取り直しではattemptsを増やさず、別runでは増やす", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE vwap_daily_holds (code TEXT PRIMARY KEY, reason_code TEXT NOT NULL, source_latest_bar TEXT,
      first_seen_run TEXT NOT NULL, last_seen_run TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      attempts INTEGER NOT NULL, resolved_at TEXT)`);
    const seen = (run: string, at: string) => {
      db.prepare(HOLD_UPSERT_SQL).run("1001", "repair", "2026-12-24", run, run, at, at);
      return db.prepare("SELECT attempts, first_seen_run, last_seen_at FROM vwap_daily_holds").get();
    };
    expect(seen("10.1", "2026-12-24T09:22:00.000Z")).toMatchObject({ attempts: 1 });
    expect(seen("10.1", "2026-12-24T13:40:00.000Z")).toMatchObject({ attempts: 1, last_seen_at: "2026-12-24T13:40:00.000Z" });
    expect(seen("11.1", "2026-12-25T09:22:00.000Z")).toMatchObject({ attempts: 2, first_seen_run: "10.1" });
  });
});
