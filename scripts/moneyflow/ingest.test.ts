/**
 * scripts/moneyflow/ingest.ts の純関数と DRY_RUN 契約のテスト。
 *
 * トップレベル実行は `process.argv[1] === fileURLToPath(import.meta.url)` で
 * ガードされているため (import だけでは main() が走らない)、このテストは
 * 安全にモジュールを import できる。DRY_RUN/ONLY はモジュール読込時に
 * `process.argv` から一度だけ計算される設計のため、既定値と異なる argv で
 * 検証したいテストは `vi.resetModules()` + 動的 import で argv を差し替える
 * (src/shared/notion-archive/moneyflow.test.ts の env 差し替えパターンと同じ)。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JPX_33_SECTORS } from "../../services/moneyflow/lib/sector-names.js";
import { SOURCES, classifyRunStatus, parseAsOfArg, parseOnlyArg, pastSectorTurnoverRanges, sectorMarketCapSkipDetail, sectorTurnoverRange, verifySectorTurnoverResult } from "./ingest.js";

describe("parseOnlyArg", () => {
  it("--only 未指定なら全取得元を返す", () => {
    expect(parseOnlyArg([], SOURCES)).toEqual([...SOURCES]);
  });

  it("--only=a,b を指定した取得元だけの配列に解析する", () => {
    expect(parseOnlyArg(["node", "ingest.js", "--only=jpx-sector-marketcap,sector-turnover"], SOURCES)).toEqual([
      "jpx-sector-marketcap",
      "sector-turnover",
    ]);
  });

  it("独立更新は価格依存のsector-turnoverだけを除き、全取得元を重複なく分割する", () => {
    const independent = parseOnlyArg(["--only=independent"], SOURCES);
    expect(independent).toHaveLength(28);
    expect(independent).not.toContain("sector-turnover");
    expect([...independent, "sector-turnover"].sort()).toEqual([...SOURCES].sort());
    expect(() => parseOnlyArg(["--only=independent,sector-turnover"], SOURCES)).toThrow(/不明な取得元/);
  });

  it("使えない取得元名を指定すると throw する (推測でその場をしのがない)", () => {
    expect(() => parseOnlyArg(["--only=not-a-real-source"], SOURCES)).toThrow(/不明な取得元です: not-a-real-source/);
  });
  it("重複指定・重複sourceを取得前に拒否する", () => {
    expect(() => parseOnlyArg(["--only=global-indices,global-indices"], SOURCES)).toThrow("重複");
    expect(() => parseOnlyArg(["--only=global-indices", "--only=coingecko-global"], SOURCES)).toThrow("重複");
  });
});

describe("normal mainのlane分離とqueue後の実期限", () => {
  const originalArgv = [...process.argv];
  const dir = mkdtempSync(join(tmpdir(), "moneyflow-lane-"));
  afterEach(() => {
    process.argv = [...originalArgv]; process.exitCode = undefined;
    vi.doUnmock("../../src/shared/notion-archive/index.js"); vi.doUnmock("./lib/run-spec.js");
    vi.doUnmock("./lib/archived-files.js");
    vi.unstubAllEnvs(); vi.useRealTimers(); vi.restoreAllMocks(); vi.resetModules();
  });
  it("非Yahoo mainは同じrunSpecで選択sourceだけを処理し、実summaryを残す", async () => {
    vi.resetModules(); vi.stubEnv("GITHUB_RUN_ID", "38879272134"); vi.stubEnv("GITHUB_RUN_ATTEMPT", "1");
    const path = join(dir, "non-yahoo.json");
    process.argv = [...originalArgv, "--only=global-indices,coingecko-global", "--lane=non-yahoo", `--summary=${path}`];
    const runSpec = vi.fn().mockResolvedValue("保存原本を全行確認");
    vi.doMock("./lib/run-spec.js", () => ({ runSpec }));
    vi.doMock("../../src/shared/notion-archive/index.js", async original => ({
      ...await original<typeof import("../../src/shared/notion-archive/index.js")>(),
      ensureIndicatorDefsDb: vi.fn(async () => ({ dbId: "defs" })),
      upsertIndicatorDef: vi.fn(async () => ({ pageId: "def" })),
      ensureRunLogDb: vi.fn(async () => ({ dbId: "logs" })), recordRunLog: vi.fn(async () => ({ pageId: "log" })),
    }));
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { main } = await import("./ingest.js"); await main();
    expect(runSpec).toHaveBeenCalledTimes(1);
    expect(runSpec.mock.calls[0][0].name).toBe("coingecko-global");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ runId: "38879272134.1", lane: "non-yahoo",
      requestedSources: ["global-indices", "coingecko-global"], only: ["coingecko-global"], notion: { requests: 0 } });
    rmSync(path);
  });
  it("Yahoo jobのqueue待ちで23:40超ならcatalog/source/summaryを開始しない", async () => {
    vi.resetModules(); vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-16T14:40:00.001Z"));
    vi.stubEnv("GITHUB_RUN_ID", "38879272134"); vi.stubEnv("GITHUB_RUN_ATTEMPT", "1");
    const path = join(dir, "late.json");
    process.argv = [...originalArgv, "--only=independent", "--lane=yahoo", `--summary=${path}`, "--scheduled-date=2026-10-16", "--scheduled-at=2026-10-16T09:15:00.000Z"];
    const runSpec = vi.fn(), catalog = vi.fn();
    vi.doMock("./lib/run-spec.js", () => ({ runSpec }));
    vi.doMock("../../src/shared/notion-archive/index.js", async original => ({
      ...await original<typeof import("../../src/shared/notion-archive/index.js")>(), ensureIndicatorDefsDb: catalog,
    }));
    const { main } = await import("./ingest.js");
    await expect(main()).rejects.toThrow("23:40");
    expect(catalog).not.toHaveBeenCalled(); expect(runSpec).not.toHaveBeenCalled(); expect(existsSync(path)).toBe(false);
  });
  it.each(["quality", "unknown"])("非Yahooの%s終了を保存summaryで区別し、unknownを後続資格にしない", async mode => {
    vi.resetModules(); vi.stubEnv("GITHUB_RUN_ID","38879272134"); vi.stubEnv("GITHUB_RUN_ATTEMPT","1");
    const path=join(dir,`${mode}.json`),output=join(dir,`${mode}-output`);writeFileSync(output,"");vi.stubEnv("GITHUB_OUTPUT",output);
    process.argv=[...originalArgv,"--only=global-indices,coingecko-global","--lane=non-yahoo",`--summary=${path}`];
    const {NotionUnknownResultError}=await import("../../src/shared/notion-archive/client.js");
    const failure=mode==="unknown"?new NotionUnknownResultError("declared mutation unknown"):new Error("declared source503");
    vi.doMock("./lib/run-spec.js",()=>({runSpec:vi.fn().mockRejectedValue(failure)}));
    vi.doMock("../../src/shared/notion-archive/index.js",async original=>({...await original<typeof import("../../src/shared/notion-archive/index.js")>(),
      ensureIndicatorDefsDb:vi.fn(async()=>({dbId:"defs"})),upsertIndicatorDef:vi.fn(async()=>({pageId:"def"})),
      ensureRunLogDb:vi.fn(async()=>({dbId:"logs"})),recordRunLog:vi.fn(async()=>({pageId:"log"}))}));
    vi.spyOn(console,"info").mockImplementation(()=>undefined);vi.spyOn(console,"error").mockImplementation(()=>undefined);
    const {main}=await import("./ingest.js");
    if(mode==="unknown") {await expect(main()).rejects.toBe(failure);expect(existsSync(path)).toBe(false);expect(readFileSync(output,"utf8")).toBe("");}
    else {await main();expect(process.exitCode).toBe(1);expect(JSON.parse(readFileSync(path,"utf8")).outcomes).toMatchObject([{source:"coingecko-global",ok:false}]);
      expect(console.info).toHaveBeenCalledWith(expect.stringContaining('"failedSources": 1'));
      expect(console.info).toHaveBeenCalledWith(expect.stringContaining('"notYetPublishedSources": 0'));
      expect(readFileSync(output,"utf8")).toBe("summary_closed=true\n");rmSync(path);}
    rmSync(output);
  });
  it.each(["not-yet-published", "custody-unknown"])("実CFTC未公表の%sを通常mainから保管・summaryへ渡し、観測成功にはしない", async mode => {
    vi.resetModules(); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime("2026-10-03T00:00:00Z");
    vi.stubEnv("GITHUB_RUN_ID", "38879272134"); vi.stubEnv("GITHUB_RUN_ATTEMPT", "1");
    const path = join(dir, `${mode}.json`), output = join(dir, `${mode}-output`);
    writeFileSync(output, ""); vi.stubEnv("GITHUB_OUTPUT", output);
    process.argv = [...originalArgv, "--only=cftc-cot-jpy", "--lane=non-yahoo", `--summary=${path}`];
    vi.doUnmock("./lib/run-spec.js");
    const { NotionUnknownResultError } = await import("../../src/shared/notion-archive/client.js");
    const unknown = new NotionUnknownResultError("CFTC custody result unknown");
    const recordPrimaryData = vi.fn(async () => ({ pageId: "primary-cftc", outcome: "recorded", fileTooLarge: false }));
    if (mode === "custody-unknown") recordPrimaryData.mockRejectedValueOnce(unknown);
    const recordRunLog = vi.fn(), upsertObservationBatch = vi.fn();
    vi.doMock("../../src/shared/notion-archive/index.js", async original => ({
      ...await original<typeof import("../../src/shared/notion-archive/index.js")>(),
      ensureIndicatorDefsDb: vi.fn(async () => ({ dbId: "defs" })), upsertIndicatorDef: vi.fn(async () => ({ pageId: "def" })),
      ensureRunLogDb: vi.fn(async () => ({ dbId: "logs" })), recordRunLog, recordPrimaryData, upsertObservationBatch,
    }));
    const verifyArchivedAttachments = vi.fn();
    vi.doMock("./lib/archived-files.js", async original => ({ ...await original<object>(), verifyArchivedAttachments }));
    const bytes = readFileSync(new URL("../../services/moneyflow/lib/sources/fixtures/public/cftc-cot-jpy/cftc-cot-jpy-legacy-futures-only.json", import.meta.url));
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(bytes));
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { main } = await import("./ingest.js");
    if (mode === "custody-unknown") {
      await expect(main()).rejects.toBe(unknown);
      expect(existsSync(path)).toBe(false); expect(readFileSync(output, "utf8")).toBe(""); expect(recordRunLog).not.toHaveBeenCalled();
    } else {
      await main();
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(readFileSync(path, "utf8")).outcomes).toMatchObject([{ source: "cftc-cot-jpy", ok: false,
        reason: { code: "not_yet_published", period: "2026-W40", expectedAsOfDate: "2026-09-29", expectedReleaseDate: "2026-10-02", latestPublishedAsOfDate: "2026-09-22" } }]);
      expect(recordRunLog).toHaveBeenCalledWith("logs", expect.objectContaining({ status: "失敗", successCount: 0, failedCount: 1 }));
      expect(info).toHaveBeenCalledWith(expect.stringContaining('"notYetPublishedSources": 1'));
      expect(info).toHaveBeenCalledWith(expect.stringContaining('"failedSources": 0'));
      expect(info).toHaveBeenCalledWith(expect.stringContaining('"complete": false'));
      expect(readFileSync(output, "utf8")).toBe("summary_closed=true\n");
      expect(verifyArchivedAttachments).toHaveBeenCalledTimes(1); rmSync(path);
    }
    expect(fetch).toHaveBeenCalledTimes(1); expect(upsertObservationBatch).not.toHaveBeenCalled();
    expect(recordPrimaryData).toHaveBeenCalledTimes(1); rmSync(output);
  });
  /** 応答は要求した範囲をそのまま返す Worker。ends は観測ログの「期間の頭 → 区分ごとの期間終了」。 */
  async function runSectorTurnover(asOf: string, ends: Record<string, Record<string, string>>) {
    vi.resetModules();
    process.argv = [...originalArgv, "--only=sector-turnover", `--as-of=${asOf}`];
    vi.stubEnv("WORKER_BASE_URL", "https://worker.invalid"); vi.stubEnv("CRON_SECRET", "test-secret");
    const batch = vi.fn().mockResolvedValue([]);
    vi.doMock("../../src/shared/notion-archive/index.js", async original => ({
      ...await original<typeof import("../../src/shared/notion-archive/index.js")>(),
      ensureIndicatorDefsDb: vi.fn(async () => ({ dbId: "defs" })),
      upsertIndicatorDef: vi.fn(async (_db, input) => ({ pageId: `def-${input.key}` })),
      ensureObservationsDb: vi.fn(async () => ({ dbId: "obs" })), upsertObservationBatch: batch,
      observationPeriodEnds: vi.fn(async (_db: string, prefix: string) => new Map(Object.entries(ends[prefix.split("|")[0]!] ?? {}))),
      ensureRunLogDb: vi.fn(async () => ({ dbId: "logs" })), recordRunLog: vi.fn(async () => ({ pageId: "log" })),
    }));
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const { from, to } = Object.fromEntries(new URL(String(url)).searchParams);
      return new Response(JSON.stringify({ from, to, coverage: { date: to, universe: 3700, covered: 3700, asOfDayCovered: 3650 }, sectors: [
        { sector: "電気機器", turnover: 100, turnoverShare: 0.5, upTurnover: 60, downTurnover: 40, stockCount: 10 },
        { sector: "鉱業", turnover: 100, turnoverShare: 0.5, upTurnover: 60, downTurnover: 40, stockCount: 1 },
      ] }));
    });
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { main } = await import("./ingest.js"); await main();
    return batch.mock.calls.map(([, rows]) => rows as Array<Record<string, unknown>>);
  }

  it("sector-turnoverは書き終わった週を触らず、無い週と途中で切れた週だけを最終営業日までで埋める", async () => {
    const done = (to: string) => ({ 電気機器: to, 鉱業: to });
    const weeks = await runSectorTurnover("2026-12-24", {
      "2026-W51": done("2026-12-18"),
      "2026-W50": done("2026-12-10"), // 金曜の回が動かず、木曜までの集計のまま
      "2026-W49": { 電気機器: "2026-12-04" }, // 業種の途中で切れた
      // W48 は 1 行も無い
    });
    expect(weeks.map((rows) => [rows[0]!.period, rows[0]!.periodStart, rows[0]!.periodEnd, rows.length])).toEqual([
      ["2026-W52", "2026-12-21", "2026-12-24", 8],
      ["2026-W50", "2026-12-07", "2026-12-11", 8],
      ["2026-W49", "2026-11-30", "2026-12-04", 8],
      ["2026-W48", "2026-11-23", "2026-11-27", 8],
    ]);
  });

  it("stock後sector-turnoverは固定as-of/4指標順/原本relation NULLを変えず共通batchへ渡す", async () => {
    const past = Object.fromEntries(pastSectorTurnoverRanges("2026-09-28").map(({ period, to }) => [period, { 電気機器: to, 鉱業: to }]));
    const weeks = await runSectorTurnover("2026-09-28", past);
    expect(weeks).toHaveLength(1);
    const rows = weeks[0]!.slice(0, 4) as unknown as Array<{ indicatorKey: string; value: number }>;
    expect(rows.map((r: { indicatorKey: string }) => r.indicatorKey))
      .toEqual(["sector_turnover", "sector_turnover_share", "sector_up_turnover", "sector_down_turnover"]);
    expect(rows.map((r: { value: number }) => r.value)).toEqual([100, 0.5, 60, 40]);
    for (const row of rows) expect(row).toMatchObject({ period: "2026-W40", periodStart: "2026-09-28", periodEnd: "2026-09-28",
      category: "電気機器", changeFromPrev: null, primaryDataPageId: null, measureKind: "実測" });
  });
});

describe("main() の結果不明時の保全停止", () => {
  const originalArgv = [...process.argv];
  afterEach(() => {
    process.argv = [...originalArgv];
    process.exitCode = undefined;
    vi.doUnmock("../../src/shared/notion-archive/index.js");
    vi.doUnmock("./lib/run-spec.js");
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function prepare(failure: "catalog_unknown" | "source_unknown" | "catalog_config" | "source_config" | "source_quality") {
    vi.resetModules();
    process.argv = [...originalArgv, "--only=coingecko-global,global-indices", "--as-of=2026-10-01"];
    const { NotionUnknownResultError } = await import("../../src/shared/notion-archive/client.js");
    const { NotionConfigError } = await import("../../src/shared/notion-archive/env.js");
    const error = failure === "source_quality" ? new Error("掲載原本のcoverage不足") :
      failure.endsWith("_config") ? new NotionConfigError("Notion設定不備") : new NotionUnknownResultError("送信結果不明");
    const upsertIndicatorDef = vi.fn().mockResolvedValue({ pageId: "def-1" });
    const runSpec = vi.fn().mockResolvedValue("保管済み原本を確認");
    if (failure.startsWith("catalog_")) upsertIndicatorDef.mockRejectedValueOnce(error);
    else runSpec.mockRejectedValueOnce(error);
    const ensureRunLogDb = vi.fn().mockResolvedValue({ dbId: "run-db" });
    const recordRunLog = vi.fn().mockResolvedValue({ pageId: "run-1" });
    vi.doMock("../../src/shared/notion-archive/index.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../src/shared/notion-archive/index.js")>()),
      ensureIndicatorDefsDb: vi.fn(async () => ({ dbId: "defs-db" })),
      upsertIndicatorDef, ensureRunLogDb, recordRunLog,
    }));
    vi.doMock("./lib/run-spec.js", () => ({ runSpec }));
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { main } = await import("./ingest.js");
    return { main, error, runSpec, ensureRunLogDb, recordRunLog };
  }

  it.each(["catalog_unknown", "source_unknown", "catalog_config", "source_config"] as const)("%s なら同型で停止し、後続sourceとrun-logを送信しない", async failure => {
    const { main, error, runSpec, ensureRunLogDb, recordRunLog } = await prepare(failure);
    await expect(main()).rejects.toBe(error);
    expect(runSpec).toHaveBeenCalledTimes(failure.startsWith("catalog_") ? 0 : 1);
    expect(ensureRunLogDb).not.toHaveBeenCalled();
    expect(recordRunLog).not.toHaveBeenCalled();
  });

  it("既知の原本品質不足は後続sourceを処理し、一部失敗を正直に記録する", async () => {
    const { main, runSpec, recordRunLog } = await prepare("source_quality");
    await main();
    expect(runSpec).toHaveBeenCalledTimes(2);
    expect(recordRunLog.mock.calls[0]?.[1]).toMatchObject({ status: "一部失敗", successCount: 1, failedCount: 1 });
    expect(recordRunLog.mock.calls[0]?.[1].reason).toContain("coverage不足");
    expect(process.exitCode).toBe(1);
  });
});

describe("main() の Phase1 原本保管失敗", () => {
  const originalArgv = [...process.argv];
  afterEach(() => {
    vi.useRealTimers();
    process.argv = [...originalArgv];
    process.exitCode = undefined;
    for (const path of [
      "../../services/moneyflow/lib/jpx-sector-marketcap.js",
      "../../services/moneyflow/lib/jpx-short-selling.js",
      "../../src/shared/notion-archive/index.js",
      "./lib/archived-files.js",
    ]) vi.doUnmock(path);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it.each([
    ["jpx-sector-marketcap", "too_large"],
    ["jpx-short-selling", "too_large"],
    ["jpx-sector-marketcap", "attachment_mismatch"],
    ["jpx-short-selling", "attachment_mismatch"],
  ])("%s の %s は観測値を書かず取込失敗を記録する", async (source, failure) => {
    vi.resetModules();
    // 空売りは休場日なら取得せずに終わる。実行した日の曜日で結果が変わらないよう、営業日に固定する。
    vi.useFakeTimers({ now: new Date("2026-09-25T09:15:00Z"), toFake: ["Date"] });
    process.argv = [...originalArgv, `--only=${source}`];
    const ensureObservationsDb = vi.fn(async () => ({ dbId: "obs-db" }));
    const upsertObservationBatch = vi.fn(async () => []);
    const recordRunLog = vi.fn().mockResolvedValue({ pageId: "run-1" });
    vi.doMock("../../src/shared/notion-archive/index.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../src/shared/notion-archive/index.js")>()),
      ensureIndicatorDefsDb: vi.fn(async () => ({ dbId: "defs-db" })),
      upsertIndicatorDef: vi.fn(async () => ({ pageId: "def-1" })),
      ensureRunLogDb: vi.fn(async () => ({ dbId: "run-db" })), recordRunLog,
      isArchived: vi.fn(async () => false),
      recordPrimaryData: vi.fn(async () => ({ pageId: "primary-1", fileTooLarge: failure === "too_large" })),
      ensureObservationsDb, upsertObservationBatch,
    }));
    vi.doMock("./lib/archived-files.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./lib/archived-files.js")>()),
      requirePrimaryDataDbId: vi.fn(async () => "primary-db"),
      listArchivedRecordsByPrefix: vi.fn(async () => []),
      verifyArchivedAttachments: vi.fn(async () => { throw new Error("attachment_mismatch"); }),
    }));
    vi.doMock("../../services/moneyflow/lib/jpx-sector-marketcap.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../services/moneyflow/lib/jpx-sector-marketcap.js")>()),
      latestSectorMarketCapPdfUrl: vi.fn(async () => ({ yearMonth: "202608" })),
      fetchSectorMarketCap: vi.fn(async () => ({ asOfDate: "2026-08-31", sectors: [
        { sector: "電気機器", companies: 123, marketCapMillionYen: 279_083_685 },
      ], segments: {}, pdfBytes: new Uint8Array(), pdfUrl: "https://www.jpx.co.jp/markets/statistics-equities/misc/202608.pdf" })),
    }));
    vi.doMock("../../services/moneyflow/lib/jpx-short-selling.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../services/moneyflow/lib/jpx-short-selling.js")>()),
      fetchShortSellingSector: vi.fn(async () => ({ date: "2026-09-25", sectors: [], other: {},
        pdfBytes: new Uint8Array(), pdfUrl: "https://www.jpx.co.jp/markets/statistics-equities/short-selling/260925-g.pdf" })),
      aggregateMonthlyShortSellingRatio: vi.fn(() => ({ month: "2026-09", sectors: [
        { sector: "電気機器", shortRatio: (902_200 + 416_524) / 3_290_330, totalTurnover: 3_290_330, tradingDays: 1 },
      ] })),
    }));
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const mod = await import("./ingest.js");
    await mod.main();
    expect(ensureObservationsDb).not.toHaveBeenCalled();
    expect(upsertObservationBatch).not.toHaveBeenCalled();
    expect(recordRunLog.mock.calls[0]?.[1]).toMatchObject({ status: "失敗", successCount: 0, failedCount: 1 });
    expect(recordRunLog.mock.calls[0]?.[1].reason).toContain(failure === "too_large" ? "file_too_large" : "attachment_mismatch");
    expect(process.exitCode).toBe(1);
  });
});

describe("classifyRunStatus", () => {
  it("失敗0件なら「完了」", () => {
    expect(classifyRunStatus(3, 0)).toBe("完了");
  });

  it("成功と失敗が混在すれば「一部失敗」", () => {
    expect(classifyRunStatus(2, 1)).toBe("一部失敗");
  });

  it("成功0件・失敗のみなら「失敗」", () => {
    expect(classifyRunStatus(0, 3)).toBe("失敗");
  });
});

describe("parseAsOfArg", () => {
  it("--as-of 未指定なら null", () => {
    expect(parseAsOfArg([])).toBeNull();
    expect(parseAsOfArg(["node", "ingest.js", "--dry-run"])).toBeNull();
  });

  it("--as-of=YYYY-MM-DD をそのまま返す", () => {
    expect(parseAsOfArg(["--as-of=2026-09-28"])).toBe("2026-09-28");
  });

  it("形式違い・実在しない日付は throw する", () => {
    expect(() => parseAsOfArg(["--as-of=2026-9-28"])).toThrow(/YYYY-MM-DD/);
    expect(() => parseAsOfArg(["--as-of=2026-13-01"])).toThrow(/実在しない日付/);
    expect(() => parseAsOfArg(["--as-of=2026-02-30"])).toThrow(/実在しない日付/);
  });
});

describe("sectorTurnoverRange", () => {
  it("as-of 週の月曜〜as-of・ISO 週ラベルを返す", () => {
    // 2026-09-28 は月曜。to=as-of・from=同日・period=W40。
    expect(sectorTurnoverRange("2026-09-28")).toEqual({ from: "2026-09-28", to: "2026-09-28", period: "2026-W40" });
    // 2026-09-30 は水曜。from=週の月曜。
    expect(sectorTurnoverRange("2026-09-30")).toEqual({ from: "2026-09-28", to: "2026-09-30", period: "2026-W40" });
  });
});

describe("pastSectorTurnoverRanges", () => {
  it("前の4週を新しい順に、その週の最後の営業日までで返す", () => {
    // 2026-03-20 (金) は春分の日なので、その週は木曜まで。
    expect(pastSectorTurnoverRanges("2026-03-24")).toEqual([
      { from: "2026-03-16", to: "2026-03-19", period: "2026-W12" },
      { from: "2026-03-09", to: "2026-03-13", period: "2026-W11" },
      { from: "2026-03-02", to: "2026-03-06", period: "2026-W10" },
      { from: "2026-02-23", to: "2026-02-27", period: "2026-W09" },
    ]);
    // 年末年始: 12-31 と 1-1 は休場。週の番号は ISO の年に従う。
    expect(pastSectorTurnoverRanges("2027-01-08")[0]).toEqual({ from: "2026-12-28", to: "2026-12-30", period: "2026-W53" });
  });
});

describe("verifySectorTurnoverResult", () => {
  const row = (overrides: Record<string, unknown> = {}) => ({
    sector: "電気機器",
    turnover: 100,
    turnoverShare: 0.5,
    upTurnover: 60,
    downTurnover: 40,
    stockCount: 10,
    ...overrides,
  });
  const coverage = (overrides: Record<string, unknown> = {}) => ({
    date: "2026-09-28",
    universe: 3700,
    covered: 3700,
    asOfDayCovered: 3650,
    ...overrides,
  });
  const res = (sectors: ReturnType<typeof row>[], cov: ReturnType<typeof coverage>) => ({
    from: "2026-09-28",
    to: "2026-09-28",
    sectors,
    coverage: cov,
  });

  it("正常な結果は行を返す", () => {
    const out = verifySectorTurnoverResult({ from: "2026-09-28", to: "2026-09-28" }, res([row()], coverage()));
    expect(out).toHaveLength(1);
    expect(out[0].turnoverShare).toBe(0.5);
  });

  it("範囲 echo 不一致・空・share 未定義は throw する", () => {
    expect(() =>
      verifySectorTurnoverResult(
        { from: "2026-09-28", to: "2026-09-28" },
        { ...res([row()], coverage()), to: "2026-09-29" }
      )
    ).toThrow(/応答範囲が不一致/);
    expect(() =>
      verifySectorTurnoverResult({ from: "2026-09-28", to: "2026-09-28" }, res([], coverage()))
    ).toThrow(/売買代金合計が 0/);
    expect(() =>
      verifySectorTurnoverResult(
        { from: "2026-09-28", to: "2026-09-28" },
        res([row({ turnoverShare: null })], coverage())
      )
    ).toThrow(/売買代金合計が 0/);
  });

  it("週被覆が下限以上なら as-of 日の欠けがあっても通る (無出来銘柄の実態)", () => {
    // 3699/3700 = 99.97% (下限99%以上)。旧「全数一致」では開始以来0件だった形。
    const out = verifySectorTurnoverResult(
      { from: "2026-09-28", to: "2026-09-28" },
      res([row()], coverage({ covered: 3699, asOfDayCovered: 3637 }))
    );
    expect(out).toHaveLength(1);
  });

  it("coverage の不一致・母集団空・週被覆不足は throw する", () => {
    expect(() =>
      verifySectorTurnoverResult(
        { from: "2026-09-28", to: "2026-09-28" },
        res([row()], coverage({ date: "2026-09-27" }))
      )
    ).toThrow(/coverage がありません/);
    expect(() =>
      verifySectorTurnoverResult(
        { from: "2026-09-28", to: "2026-09-28" },
        res([row()], coverage({ universe: 0, covered: 0 }))
      )
    ).toThrow(/母集団が空/);
    expect(() =>
      verifySectorTurnoverResult(
        { from: "2026-09-28", to: "2026-09-28" },
        res([row()], coverage({ covered: 3600 }))
      )
    ).toThrow(/日足カバレッジ不足/);
  });
});

describe("sectorMarketCapSkipDetail", () => {
  it("月次未更新でPDF再取得をスキップした旨と対象期間を含む", () => {
    const detail = sectorMarketCapSkipDetail("2026-08");
    expect(detail).toContain("2026-08");
    expect(detail).toMatch(/PDF再取得なし/);
  });
});

describe("main() の --dry-run 契約", () => {
  const ORIGINAL_ARGV = [...process.argv];

  afterEach(() => {
    process.argv = [...ORIGINAL_ARGV];
    process.exitCode = undefined;
    vi.doUnmock("../../services/moneyflow/lib/jpx-sector-marketcap.js");
    vi.doUnmock("../../src/shared/notion-archive/index.js");
    vi.resetModules();
  });

  it("--dry-run では Notion 書込系関数を一切呼ばない (JPX からの取得・解析はするが永続化しない)", async () => {
    // ファイル先頭の静的 import で ingest.js は DRY_RUN=false のまま評価・キャッシュ
    // 済み。ここでキャッシュを捨てないと動的 import が同じインスタンスを返し、
    // argv 差し替えも doMock も効かない (dry-run なのに Notion を叩きに行く)。
    vi.resetModules();
    process.argv = [...ORIGINAL_ARGV, "--dry-run", "--only=jpx-sector-marketcap"];

    const fixture = {
      asOfDate: "2026-08-31",
      sectors: [{ sector: "電気機器", companies: 1, marketCapMillionYen: 100 }],
      segments: {
        prime: { companies: 1, marketCapMillionYen: 100 },
        standard: { companies: 0, marketCapMillionYen: 0 },
        growth: { companies: 0, marketCapMillionYen: 0 },
        tokyoProMarket: { companies: 0, marketCapMillionYen: 0 },
        total: { companies: 1, marketCapMillionYen: 100 },
      },
      pdfBytes: new Uint8Array(),
      pdfUrl: "https://www.jpx.co.jp/markets/statistics-equities/misc/202608.pdf",
    };
    vi.doMock("../../services/moneyflow/lib/jpx-sector-marketcap.js", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("../../services/moneyflow/lib/jpx-sector-marketcap.js")>();
      return { ...actual, fetchSectorMarketCap: vi.fn().mockResolvedValue(fixture) };
    });

    const spies: Record<string, ReturnType<typeof vi.fn>> = {};
    vi.doMock("../../src/shared/notion-archive/index.js", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("../../src/shared/notion-archive/index.js")>();
      for (const name of [
        "recordPrimaryData",
        "ensureObservationsDb",
        "upsertObservationBatch",
        "ensureIndicatorDefsDb",
        "upsertIndicatorDef",
        "ensureRunLogDb",
        "recordRunLog",
        "isArchived",
      ] as const) {
        spies[name] = vi.fn((actual as Record<string, unknown>)[name] as (...args: unknown[]) => unknown);
      }
      return { ...actual, ...spies };
    });

    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const mod = await import("./ingest.js");
    await mod.main();
    consoleInfo.mockRestore();

    for (const name of Object.keys(spies)) {
      expect(spies[name], `${name} が呼ばれていないこと`).not.toHaveBeenCalled();
    }
    expect(process.exitCode).toBeUndefined();
  });

  it("指標カタログの同期に失敗したら取込ログへ「失敗」を記録して exit 1 (無痕跡にしない)", async () => {
    vi.resetModules();
    process.argv = [...ORIGINAL_ARGV, "--only=jpx-sector-marketcap"];

    const fetchSectorMarketCap = vi.fn();
    vi.doMock("../../services/moneyflow/lib/jpx-sector-marketcap.js", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("../../services/moneyflow/lib/jpx-sector-marketcap.js")>();
      return { ...actual, fetchSectorMarketCap };
    });

    const recordRunLog = vi.fn().mockResolvedValue({ pageId: "runlog-1" });
    const upsertIndicatorDef = vi.fn();
    vi.doMock("../../src/shared/notion-archive/index.js", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("../../src/shared/notion-archive/index.js")>();
      return {
        ...actual,
        ensureIndicatorDefsDb: vi.fn().mockRejectedValue(new Error("DB down")),
        upsertIndicatorDef,
        ensureRunLogDb: vi.fn().mockResolvedValue({ dbId: "runlog-db" }),
        recordRunLog,
      };
    });

    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const mod = await import("./ingest.js");
    await mod.main();
    consoleInfo.mockRestore();
    consoleError.mockRestore();

    expect(fetchSectorMarketCap).not.toHaveBeenCalled();
    expect(upsertIndicatorDef).not.toHaveBeenCalled();
    expect(recordRunLog).toHaveBeenCalledTimes(1);
    expect(recordRunLog.mock.calls[0]![1]).toMatchObject({
      status: "失敗",
      sources: "jpx-sector-marketcap",
      successCount: 0,
      failedCount: 1,
    });
    expect(String(recordRunLog.mock.calls[0]![1].reason)).toContain("indicator-catalog");
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it("dry-run でも検証を先に通し、不合格は ok:false・exit 1 にする", async () => {
    vi.resetModules();
    process.argv = [...ORIGINAL_ARGV, "--dry-run", "--only=sector-turnover"];

    const prevWorkerBase = process.env.WORKER_BASE_URL;
    const prevCron = process.env.CRON_SECRET;
    const prevFetch = globalThis.fetch;
    process.env.WORKER_BASE_URL = "https://worker.invalid";
    process.env.CRON_SECRET = "test-secret";
    // coverage 不足の応答 (from/to は要求に合わせるのですり抜けない)。
    globalThis.fetch = (async (url: unknown) => {
      const u = new URL(String(url));
      const body = {
        from: u.searchParams.get("from"),
        to: u.searchParams.get("to"),
        sectors: [],
        coverage: { date: u.searchParams.get("to"), universe: 3700, covered: 3000, asOfDayCovered: 2900 },
      };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) } as Response;
    }) as typeof fetch;

    const ensureObservationsDb = vi.fn();
    vi.doMock("../../src/shared/notion-archive/index.js", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("../../src/shared/notion-archive/index.js")>();
      return { ...actual, ensureObservationsDb };
    });

    try {
      const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const mod = await import("./ingest.js");
      await mod.main();
      const outcomes = consoleInfo.mock.calls
        .map((c) => {
          try {
            return JSON.parse(String(c[0])) as { outcomes?: Array<{ source: string; ok: boolean; detail: string }> };
          } catch {
            return {};
          }
        })
        .find((o) => Array.isArray(o.outcomes))?.outcomes;
      consoleInfo.mockRestore();
      consoleError.mockRestore();

      expect(outcomes).toHaveLength(1);
      expect(outcomes?.[0]?.source).toBe("sector-turnover");
      expect(outcomes?.[0]?.ok).toBe(false);
      expect(outcomes?.[0]?.detail).toMatch(/日足カバレッジ不足/);
      expect(ensureObservationsDb).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    } finally {
      if (prevWorkerBase === undefined) delete process.env.WORKER_BASE_URL;
      else process.env.WORKER_BASE_URL = prevWorkerBase;
      if (prevCron === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = prevCron;
      globalThis.fetch = prevFetch;
    }
  });
});

describe("短売り欠測", () => {
  const originalArgv = [...process.argv];
  const INDEX = "https://www.jpx.co.jp/markets/statistics-equities/short-selling/index.html";
  const DIR = "/markets/statistics-equities/short-selling";

  afterEach(() => {
    process.argv = [...originalArgv];
    process.exitCode = undefined;
    vi.doUnmock("../../services/moneyflow/lib/pdf-text.js");
    vi.doUnmock("../../src/shared/notion-archive/index.js");
    vi.doUnmock("./lib/archived-files.js");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
    vi.useRealTimers();
  });

  function sectorPdfText(iso: string): string {
    const [y, m, d] = iso.split("-");
    const line = (name: string) => `${name} 1,000 50.0% 100 10.0% 100 10.0% 1,200`;
    return `${y}年${Number(m)}月${Number(d)}日 ` + [...JPX_33_SECTORS, "その他（33業種外）"].map(line).join(" ");
  }

  function pdfRow(iso: string): string {
    const [y, m, d] = iso.split("-");
    const yymmdd = `${y.slice(2)}${m}${d}`;
    const cell = (kind: "m" | "g") =>
      `<td class="a-center"><a href="${DIR}/t-att/${yymmdd}-${kind}.pdf"><img alt="PDF"></a></td>`;
    return `<tr><td class="a-center">${y}/${m}/${d}</td>${cell("m")}${cell("g")}</tr>`;
  }

  function zeroRow(iso: string): string {
    const [y, m, d] = iso.split("-");
    return `<tr><td class="a-center">${y}/${m}/${d}</td><td class="a-center">-</td><td class="a-center">-</td></tr>`;
  }

  function listingHtml(selfPath: string, options: Array<[string, string]>, rows: string): string {
    const opts = options.map(([path, label]) =>
      `<option value="${path}"${path === selfPath ? ' selected="selected"' : ""}>${label}</option>`).join("");
    return `<title>日次集計 | 空売り集計 | 日本取引所グループ</title><select class="backnumber">${opts}</select>` +
      `<table><tr><th>日付</th><th>空売り集計</th><th>業種別集計</th></tr>${rows}</table>`;
  }

  async function runShort(opts: {
    argv: string[];
    pages: Record<string, string>;
    records: readonly string[];
  }) {
    vi.resetModules();
    process.exitCode = undefined;
    process.argv = [...originalArgv, "--only=jpx-short-selling", ...opts.argv];
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      const html = opts.pages[url];
      if (html !== undefined) return new Response(html, { status: 200 });
      const fromIso = url.match(/(20\d{2}-\d{2}-\d{2})/)?.[1];
      const fromName = url.match(/(\d{2})(\d{2})(\d{2})-[mg]\.pdf$/);
      const iso = fromIso ?? (fromName ? `20${fromName[1]}-${fromName[2]}-${fromName[3]}` : undefined);
      if (!iso) return new Response("not found", { status: 404 });
      return new Response(new TextEncoder().encode(iso), { status: 200 });
    }));
    vi.doMock("../../services/moneyflow/lib/pdf-text.js", () => ({
      extractPdfText: async (bytes: Uint8Array) => {
        const iso = new TextDecoder().decode(bytes);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw new Error(`pdf mock date: ${iso}`);
        return sectorPdfText(iso);
      },
    }));
    const upsertObservationBatch = vi.fn<(dbId: string, rows: ReadonlyArray<{ periodEnd: string; category: string }>) => Promise<unknown[]>>().mockResolvedValue([]);
    const ensureObservationsDb = vi.fn(async () => ({ dbId: "obs" }));
    const recordRunLog = vi.fn<(dbId: string, row: { status: string; successCount?: number; failedCount?: number }) => Promise<{ pageId: string }>>().mockResolvedValue({ pageId: "run" });
    const recordPrimaryData = vi.fn(async () => ({ pageId: "primary", outcome: "recorded", fileTooLarge: false }));
    vi.doMock("../../src/shared/notion-archive/index.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../../src/shared/notion-archive/index.js")>()),
      ensureIndicatorDefsDb: vi.fn(async () => ({ dbId: "defs" })),
      upsertIndicatorDef: vi.fn(async () => ({ pageId: "def" })),
      ensureRunLogDb: vi.fn(async () => ({ dbId: "logs" })),
      recordRunLog,
      recordPrimaryData,
      ensureObservationsDb,
      upsertObservationBatch,
      isArchived: vi.fn(async () => false),
    }));
    vi.doMock("./lib/archived-files.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./lib/archived-files.js")>()),
      requirePrimaryDataDbId: vi.fn(async () => "primary-db"),
      verifyArchivedAttachments: vi.fn(async () => undefined),
      listArchivedRecordsByPrefix: vi.fn(async () => opts.records.map((date) => ({
        pageId: `page-${date}`,
        key: `jpx-short-selling-sector-${date}`,
        files: [{ name: `jpx-short-selling-sector-${date}.pdf`, url: `https://file.notion.so/${date}` }],
      }))),
    }));
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { main } = await import("./ingest.js");
    await main();
    const logged = info.mock.calls.map((c) => String(c[0])).find((line) => line.includes('"outcomes"'));
    const outcomes = logged
      ? (JSON.parse(logged) as { outcomes: Array<{ source: string; ok: boolean; detail: string }> }).outcomes
      : [];
    return { calls, upsertObservationBatch, ensureObservationsDb, recordRunLog, recordPrimaryData, outcomes };
  }

  it.each(["2026-11-23", "2026-12-31", "2027-01-01"])(
    "定時起動が休場日 (平日の祝日・年末年始) に来たら、取りに行かず失敗にもしない: %s",
    async (date) => {
      vi.useFakeTimers({ now: new Date(`${date}T09:15:00Z`), toFake: ["Date"] });
      const result = await runShort({ argv: [], pages: {}, records: [] });
      expect(result.outcomes).toEqual([
        { source: "jpx-short-selling", ok: true, detail: expect.stringMatching(new RegExp(`^${date} は休場`)) },
      ]);
      expect(result.calls).toEqual([]);
      expect(result.recordPrimaryData).not.toHaveBeenCalled();
      expect(result.upsertObservationBatch).not.toHaveBeenCalled();
      expect(process.exitCode).toBeUndefined();
    },
  );

  it("日付を指定した手動実行では、休場日でも取得して「掲載なし」で止まる", async () => {
    const indexPath = `${DIR}/index.html`;
    const html = listingHtml(indexPath, [[indexPath, "2026年11月"]], pdfRow("2026-11-24") + pdfRow("2026-11-20"));
    const result = await runShort({ argv: ["--as-of=2026-11-23"], pages: { [INDEX]: html }, records: [] });
    expect(result.outcomes[0]).toMatchObject({ ok: false, detail: expect.stringContaining("2026-11-23") });
    expect(process.exitCode).toBe(1);
  });

  it("短売り欠測: as-of=10-01は同ページの10-02を選ばず、その日だけで月次upsertする", async () => {
    const indexPath = `${DIR}/index.html`;
    const html = listingHtml(indexPath, [
      [indexPath, "2026年10月"],
      [`${DIR}/00-archives-01.html`, "2026年9月"],
    ], pdfRow("2026-10-02") + pdfRow("2026-10-01"));
    const result = await runShort({
      argv: ["--as-of=2026-10-01"],
      pages: { [INDEX]: html },
      records: ["2026-10-01"],
    });
    expect(result.calls.filter((url) => url.includes("-g.pdf"))).toEqual([
      `https://www.jpx.co.jp${DIR}/t-att/261001-g.pdf`,
    ]);
    expect(result.upsertObservationBatch).toHaveBeenCalledTimes(1);
    expect(result.outcomes).toMatchObject([{ source: "jpx-short-selling", ok: true }]);
    expect(result.outcomes[0]?.detail).toContain("2026-10-01");
    expect(result.outcomes[0]?.detail).toContain("1日分");
    expect(process.exitCode).toBeUndefined();
  });

  it("短売り欠測: 要求日がindexに無い月はarchivesの該当月だけを解決する", async () => {
    const indexPath = `${DIR}/index.html`;
    const octPath = `${DIR}/00-archives-01.html`;
    const options: Array<[string, string]> = [
      [indexPath, "2026年11月"],
      [octPath, "2026年10月"],
    ];
    const result = await runShort({
      argv: ["--as-of=2026-10-01"],
      pages: {
        [INDEX]: listingHtml(indexPath, options, pdfRow("2026-11-05") + pdfRow("2026-11-04") + pdfRow("2026-11-02")),
        [`https://www.jpx.co.jp${octPath}`]: listingHtml(octPath, options, pdfRow("2026-10-02") + pdfRow("2026-10-01")),
      },
      records: ["2026-10-01"],
    });
    expect(result.calls.some((url) => url.endsWith("/00-archives-01.html"))).toBe(true);
    expect(result.calls.filter((url) => url.includes("-g.pdf"))).toEqual([
      `https://www.jpx.co.jp${DIR}/t-att/261001-g.pdf`,
    ]);
    expect(result.upsertObservationBatch).toHaveBeenCalledTimes(1);
    expect(result.outcomes[0]?.ok).toBe(true);
  });

  it("短売り欠測: 要求日がindex/archivesに無ければ最新日で成功せず月次upsertしない", async () => {
    const indexPath = `${DIR}/index.html`;
    const html = listingHtml(indexPath, [[indexPath, "2026年11月"]], pdfRow("2026-11-05") + pdfRow("2026-11-04") + pdfRow("2026-11-02"));
    const result = await runShort({
      argv: ["--as-of=2026-11-06"],
      pages: { [INDEX]: html },
      records: ["2026-11-05", "2026-11-04", "2026-11-02"],
    });
    expect(result.calls.filter((url) => url.includes("-g.pdf"))).toEqual([]);
    expect(result.recordPrimaryData).not.toHaveBeenCalled();
    expect(result.ensureObservationsDb).not.toHaveBeenCalled();
    expect(result.upsertObservationBatch).not.toHaveBeenCalled();
    expect(result.outcomes).toMatchObject([{ source: "jpx-short-selling", ok: false }]);
    expect(result.outcomes[0]?.detail).toContain("2026-11-06");
    expect(result.recordRunLog.mock.calls[0]?.[1]).toMatchObject({ status: "失敗", successCount: 0, failedCount: 1 });
    expect(process.exitCode).toBe(1);
  });

  it("短売り欠測: as-of未指定の当日PDFが未掲載なら最新の掲載日で月次を成功にしない", async () => {
    // 未指定時の要求日は当日UTC。実時計に依存すると翌日から落ちるため固定する。
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-06T10:00:00.000Z"));
    const indexPath = `${DIR}/index.html`;
    const html = listingHtml(indexPath, [[indexPath, "2026年11月"]], pdfRow("2026-11-05") + pdfRow("2026-11-02"));
    const result = await runShort({
      argv: [],
      pages: { [INDEX]: html },
      records: ["2026-11-05", "2026-11-02"],
    });
    expect(result.calls.filter((url) => url.includes("-g.pdf"))).toEqual([]);
    expect(result.upsertObservationBatch).not.toHaveBeenCalled();
    expect(result.outcomes[0]).toMatchObject({ ok: false });
    expect(result.outcomes[0]?.detail).toContain("2026-11-06");
    expect(process.exitCode).toBe(1);
  });

  it("短売り欠測: 保管2日だけの不完全月次はupsertせずrunを失敗させる", async () => {
    const indexPath = `${DIR}/index.html`;
    const html = listingHtml(indexPath, [[indexPath, "2026年10月"]], [
      "2026-10-06", "2026-10-05", "2026-10-02", "2026-10-01",
    ].map(pdfRow).join(""));
    const result = await runShort({
      argv: ["--as-of=2026-10-06"],
      pages: { [INDEX]: html },
      records: ["2026-10-02", "2026-10-01"],
    });
    expect(result.calls.filter((url) => url.includes("-g.pdf"))).toEqual([
      `https://www.jpx.co.jp${DIR}/t-att/261006-g.pdf`,
    ]);
    expect(result.recordPrimaryData).toHaveBeenCalledTimes(1);
    expect(result.ensureObservationsDb).not.toHaveBeenCalled();
    expect(result.upsertObservationBatch).not.toHaveBeenCalled();
    expect(result.outcomes[0]).toMatchObject({ source: "jpx-short-selling", ok: false });
    expect(result.outcomes[0]?.detail).toContain("2026-10-05");
    expect(result.outcomes[0]?.detail).not.toContain("2026-10-03");
    expect(result.outcomes[0]?.detail).not.toContain("2026-10-04");
    expect(result.recordRunLog.mock.calls[0]?.[1]).toMatchObject({ status: "失敗", failedCount: 1 });
    expect(process.exitCode).toBe(1);
  });

  it("短売り欠測: 休場と公式0件の営業日が無くても月次を欠けとして失敗させない", async () => {
    const indexPath = `${DIR}/index.html`;
    const stored = ["2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-13"];
    const html = listingHtml(indexPath, [[indexPath, "2026年10月"]], [
      ...stored.map(pdfRow),
      zeroRow("2026-10-09"),
    ].join(""));
    const result = await runShort({
      argv: ["--as-of=2026-10-13"],
      pages: { [INDEX]: html },
      records: stored,
    });
    expect(result.upsertObservationBatch).toHaveBeenCalledTimes(1);
    expect(result.outcomes[0]).toMatchObject({ ok: true });
    expect(result.outcomes[0]?.detail).toContain("7日分");
    expect(result.outcomes[0]?.detail).not.toContain("欠け");
    const rows = result.upsertObservationBatch.mock.calls[0]?.[1] ?? [];
    expect(rows).toHaveLength(33);
    expect(new Set(rows.map((row) => row.periodEnd))).toEqual(new Set(["2026-10-13"]));
    expect(process.exitCode).toBeUndefined();
  });
});
