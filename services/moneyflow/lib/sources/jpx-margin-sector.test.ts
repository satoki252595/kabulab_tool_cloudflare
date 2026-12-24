/**
 * jpx-margin-sector (33 業種別信用残高) の取得・解析テスト。
 *
 * 合成 snapshot (行の形だけ実 PDF に合わせ、銘柄・数値は架空) +
 * 合成 mapping で純粋集計を検証する。D1 読み (`loadMarginSectorMaps`) は
 * moneyflow-sector.test.ts と同方式の node:sqlite + D1 マイグレーションで
 * 実 SQL (activeEquityCondition) を検証する。R2/JPX への取得はしない。
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as r2 from "../../../../scripts/vwap/lib/r2.js";
import * as d1Http from "../../../../src/shared/db/d1-http-client.js";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as coreSchema from "../../../../src/shared/db/core-schema.js";
import { JPX_33_SECTORS } from "../sector-names.js";
import {
  aggregateMarginSectors,
  buildMarginSectorInput,
  loadMarginSectorMaps,
  parseMarginSectorInput,
  resolveMarginSectorBatches,
} from "./jpx-margin-sector.js";
import {
  synthSectorFixture,
  synthSnapshot,
} from "./margin-sector-fixture.js";

describe("定時snapshot SDK読取の期限", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  it("index読取後に23:40へ達したら次snapshotを開始せず、native guard/signalを伝える", async () => {
    const deadline=Date.parse("2026-10-16T14:40:00.000Z");vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(deadline-1000);
    const get=vi.spyOn(r2,"r2GetVersion").mockImplementation(async(key,options)=>{
      expect(key).toBe("margin/dates.json");expect(options?.singleAttempt).toBe(true);
      expect(options?.abortSignal).toBeInstanceOf(AbortSignal);expect(options?.beforeAttempt).toBeTypeOf("function");
      await options?.beforeAttempt?.();vi.setSystemTime(deadline);return {body:'["2026-09-28"]',etag:"declared-index"};
    });
    await expect(resolveMarginSectorBatches(async()=>false,deadline)).rejects.toThrow("新規IO期限");
    expect(get).toHaveBeenCalledTimes(1);
  });
  it("手動は旧r2Getを保ち、定時SDK制約を混入させない", async () => {
    const old=vi.spyOn(r2,"r2Get").mockResolvedValue(null),bounded=vi.spyOn(r2,"r2GetVersion");
    await expect(resolveMarginSectorBatches(async()=>false)).rejects.toThrow("初回取込");
    expect(old).toHaveBeenCalledWith("margin/dates.json");expect(bounded).not.toHaveBeenCalled();
  });
});

describe("buildMarginSectorInput", () => {
  it("coverage を正しく分類する (matched/除外5種/重複/未分類)", () => {
    const { rows, tickerSector, master } = synthSectorFixture();
    const mapping = buildMarginSectorInput(synthSnapshot(rows) as never, tickerSector, master);
    expect(mapping.coverage.universe).toBe(40);
    // 組込 34 (33 業種 + 未分類)。除外 6 (重複 2 + 非普通 1 + 不能 1 + master 外 1 + active 外 1)。
    expect(mapping.coverage.matched).toBe(34);
    expect(mapping.coverage.excludedNoTicker).toEqual(["14900"]);
    expect(mapping.coverage.excludedNonEligible).toEqual(["20030"]);
    expect(mapping.coverage.excludedNotInMaster).toEqual(["9999"]);
    expect(mapping.coverage.excludedOutsideActiveEquity).toEqual(["8888"]);
    expect(mapping.coverage.duplicateTickers).toEqual([{ ticker: "1001", codes: ["10010", "10011"] }]);
    expect(mapping.coverage.unclassifiedRows).toBe(1);
    expect(mapping.snapshotKey).toBe("margin/daily/2026-09-28.json");
  });
});

describe("aggregateMarginSectors", () => {
  it("33 業種 + 未分類を集計し、合計 + 除外 = 総合計が一致する", () => {
    const { rows, tickerSector, master } = synthSectorFixture();
    const snapshot = synthSnapshot(rows) as never;
    const mapping = buildMarginSectorInput(snapshot, tickerSector, master);
    const { sectors, reconcile } = aggregateMarginSectors(snapshot, mapping);
    expect(sectors).toHaveLength(34);
    expect(sectors.map((s) => s.sector)).toEqual([...JPX_33_SECTORS, "未分類"]);
    // 水産・農林業: 1001 の 2 行は重複除外され、2002 の 1 行だけ組込。
    const fish = sectors[0]!;
    expect(fish.stockCount).toBe(1);
    expect(fish.rowCount).toBe(1);
    expect(fish.shares.sell).toBe(13);
    expect(fish.shares.buy).toBe(14);
    expect(fish.amounts.sell).toBe(13000);
    // 化学 (null 混じり): 前日比は null 伝播、残高は合算。非普通 20030 は除外。
    const chem = sectors.find((s) => s.sector === "化学")!;
    expect(chem.shares.sell).toBe(106);
    expect(chem.sharesChg.sell).toBeNull();
    expect(chem.sharesChg.buy).toBe(2);
    // 未分類。
    const un = sectors.find((s) => s.sector === "未分類")!;
    expect(un.rowCount).toBe(1);
    expect(un.shares.sell).toBe(3);
    // 照合: セクター合計 + 除外 = 総合計。
    const totalSell = rows.reduce((a, r) => a + r.shares.sellOutstanding, 0);
    expect(reconcile.shares.sell + reconcile.excludedShares.sell).toBe(totalSell);
    expect(reconcile.grandShares.sell).toBe(totalSell);
  });

  it("33 業種のいずれかが空なら STOP する", () => {
    const { rows, tickerSector, master } = synthSectorFixture();
    // 海運業 (index 21) の行を落とす。
    const cut = rows.filter((r) => r.sourceCode !== "10220");
    const snapshot = synthSnapshot(cut) as never;
    const mapping = buildMarginSectorInput(snapshot, tickerSector, master);
    expect(() => aggregateMarginSectors(snapshot, mapping)).toThrow(/33 業種と一致しません/);
  });

  it("capture coverage の改竄は replay 不一致で STOP する", () => {
    const { rows, tickerSector, master } = synthSectorFixture();
    const snapshot = synthSnapshot(rows) as never;
    const mapping = buildMarginSectorInput(snapshot, tickerSector, master);
    const tampered = { ...mapping, coverage: { ...mapping.coverage, matched: 33 } };
    expect(() => aggregateMarginSectors(snapshot, tampered)).toThrow(/replay が一致しません/);
  });

  it("parseMarginSectorInput は形状違反を STOP する", () => {
    const { rows, tickerSector, master } = synthSectorFixture();
    const mapping = buildMarginSectorInput(synthSnapshot(rows) as never, tickerSector, master);
    expect(parseMarginSectorInput(JSON.parse(JSON.stringify(mapping)))).toMatchObject({
      basisDate: "2026-09-28",
    });
    expect(() => parseMarginSectorInput({ ...mapping, format: "x" })).toThrow(/形式タグ/);
    expect(() => parseMarginSectorInput({ ...mapping, pdfSha256: "zz" })).toThrow(/pdfSha256/);
  });
});

const ROOT = fileURLToPath(new URL("../../../..", import.meta.url));

function applyD1Migrations(target: DatabaseSync): void {
  const dir = join(ROOT, "drizzle", "d1");
  for (const f of readdirSync(dir).filter((n) => /^\d{4}_.*\.sql$/.test(n)).sort()) {
    for (const stmt of readFileSync(join(dir, f), "utf-8").split("--> statement-breakpoint")) {
      if (stmt.trim()) target.exec(stmt);
    }
  }
}

let sqlite: DatabaseSync;

function makeProxyDb(target: DatabaseSync) {
  return drizzle(
    async (sqlStr, params, method) => {
      const stmt = target.prepare(sqlStr);
      const bind = params as (null | number | bigint | string | Uint8Array)[];
      if (method === "run") {
        stmt.run(...bind);
        return { rows: [] };
      }
      const objs = stmt.all(...bind) as Record<string, unknown>[];
      const rows = objs.map((o) => Object.values(o));
      return { rows: method === "get" ? (rows[0] ?? []) : rows };
    },
    { schema: { ...coreSchema } },
  );
}

describe("loadMarginSectorMaps (実 SQL)", () => {
  beforeEach(() => {
    sqlite = new DatabaseSync(":memory:");
    applyD1Migrations(sqlite);
  });

  afterEach(() => {
    sqlite.close();
  });

  function seedStock(opts: {
    id: number;
    code: string;
    sector: string | null;
    active?: boolean;
    instrumentType?: string | null;
  }): void {
    sqlite
      .prepare(
        "INSERT INTO core_stocks (id, code, name, market, sector, is_active, instrument_type) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        opts.id,
        opts.code,
        `銘柄${opts.id}`,
        "プライム",
        opts.sector,
        opts.active === false ? 0 : 1,
        opts.instrumentType === undefined ? "equity" : opts.instrumentType,
      );
  }

  it("active かつ equity だけ mapping に載り、master は全件", async () => {
    seedStock({ id: 1, code: "1001", sector: "化学" });
    seedStock({ id: 2, code: "1002", sector: null });
    seedStock({ id: 3, code: "1003", sector: "化学", active: false });
    seedStock({ id: 4, code: "1004", sector: "化学", instrumentType: "etf" });
    seedStock({ id: 5, code: "1005", sector: "化学", instrumentType: null });
    const db = makeProxyDb(sqlite);
    const { tickerSector, master } = await loadMarginSectorMaps(db as never);
    expect([...tickerSector.entries()].sort()).toEqual([
      ["1001", "化学"],
      ["1002", null],
    ]);
    expect([...master].sort()).toEqual(["1001", "1002", "1003", "1004", "1005"]);
  });
});

describe("resolveMarginSectorBatches (直近 5 営業日の見直し)", () => {
  const DAYS = ["2026-10-14", "2026-10-15", "2026-10-16", "2026-10-19", "2026-10-20", "2026-10-21"];
  const { rows, tickerSector, master } = synthSectorFixture();
  /** 10-20 だけ、JPX が後から出した訂正版 (`_01`)。 */
  const day = (date: string) => ({ ...synthSnapshot(rows), basisDate: date, publicationDate: "2026-10-22",
    sourceUrl: `https://www.jpx.co.jp/m/${date.replaceAll("-", "")}_mtall${date === "2026-10-20" ? "_01" : ""}.pdf` });
  const key = (date: string) => `jpx-margin-sector-${date}`;

  beforeEach(() => {
    sqlite = new DatabaseSync(":memory:");
    applyD1Migrations(sqlite);
    const insert = sqlite.prepare("INSERT INTO core_stocks (code, name, market, sector, is_active, instrument_type) VALUES (?, ?, 'プライム', ?, ?, 'equity')");
    for (const code of master) insert.run(code, code, tickerSector.get(code) ?? null, tickerSector.has(code) ? 1 : 0);
    vi.spyOn(d1Http, "createD1HttpDb").mockReturnValue(makeProxyDb(sqlite) as never);
    const files = new Map(DAYS.map((date) => [`margin/daily/${date}.json`, JSON.stringify(day(date))]));
    files.set("margin/dates.json", JSON.stringify(DAYS));
    vi.spyOn(r2, "r2Get").mockImplementation(async (name) => files.get(name)!);
    vi.spyOn(r2, "r2GetVersion").mockImplementation(async (name) => ({ body: files.get(name)!, etag: "e" }));
  });
  afterEach(() => { vi.restoreAllMocks(); sqlite.close(); });

  it("未保管の日と、最初の版だけ保管して後から訂正された日を先に、保管済みの日を後に返す", async () => {
    const archived = new Set(["2026-10-16", "2026-10-20", "2026-10-21"].map(key));
    const batches = await resolveMarginSectorBatches(async (name) => archived.has(name));
    // 10-14 は 5 営業日より前なので見ない。10-20 は訂正版だけを対象にし、最初の版は返さない。
    const order = ["2026-10-20", "2026-10-19", "2026-10-15", "2026-10-21", "2026-10-16"];
    expect(batches.map((batch) => batch.key)).toEqual(order.map((date) => `${key(date)}${date === "2026-10-20" ? "-r1" : ""}`));
    expect(batches.map((batch) => batch.snapshot)).toEqual(order.map(day));
    expect(batches[0]!.mapping).toEqual(buildMarginSectorInput(day("2026-10-20") as never, tickerSector, master));
  });

  it("定時は、最新と最も古い未保管の 2 日までにする (範囲から先に外れる日を残さない)", async () => {
    const none = async () => false, later = Date.now() + 60_000;
    expect((await resolveMarginSectorBatches(none)).map((batch) => batch.key)).toHaveLength(5);
    expect((await resolveMarginSectorBatches(none, later)).map((batch) => batch.key)).toEqual([key("2026-10-21"), key("2026-10-15")]);
  });

  it("保管済みの日も毎回返す (書込が途中で切れた日を、翌日以降の回が埋める)", async () => {
    const recent = [key("2026-10-21"), `${key("2026-10-20")}-r1`, ...["2026-10-19", "2026-10-16", "2026-10-15"].map(key)];
    const onlyLatest = async (name: string) => name !== key("2026-10-21");
    for (const archived of [onlyLatest, async () => true]) {
      expect((await resolveMarginSectorBatches(archived, Date.now() + 60_000)).map((batch) => batch.key)).toEqual(recent);
    }
  });
});
