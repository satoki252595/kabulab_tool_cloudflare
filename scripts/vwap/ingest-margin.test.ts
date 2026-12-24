/**
 * scripts/vwap/ingest-margin.ts (日次) のテスト。
 *
 * トップレベル実行は `process.argv[1] === fileURLToPath(import.meta.url)` で
 * ガードされているため (import だけでは main() が走らない)、このテストは
 * 安全にモジュールを import できる。main() の順序テストは依存を vi.doMock
 * で差し替える (scripts/moneyflow/ingest.ts と同方式)。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DailyMarginSource } from "../../services/vwap-analysis/lib/margin.js";
import {
  mergeDailyMarginDates,
  parseDateArg,
  planDailyMarginPuts,
  scheduledMarginWindow,
} from "./ingest-margin.js";

describe("parseDateArg", () => {
  it("--date 未指定なら undefined (最新)", () => {
    expect(parseDateArg([])).toBeUndefined();
    expect(parseDateArg(["node", "ingest-margin.js"])).toBeUndefined();
  });

  it("--date=YYYYMMDD をそのまま返す", () => {
    expect(parseDateArg(["--date=20260928"])).toBe("20260928");
  });

  it("形式が違えば throw する (推測でその場をしのがない)", () => {
    expect(() => parseDateArg(["--date=2026-09-28"])).toThrow(/形式が不正/);
    expect(() => parseDateArg(["--date=2026092"])).toThrow(/形式が不正/);
    expect(() => parseDateArg(["--date="])).toThrow(/形式が不正/);
  });
});

describe("mergeDailyMarginDates", () => {
  it("今回分を追加してソート・一意化する", () => {
    expect(mergeDailyMarginDates(["2026-09-25", "2026-09-28"], "2026-09-26")).toEqual([
      "2026-09-25",
      "2026-09-26",
      "2026-09-28",
    ]);
    expect(mergeDailyMarginDates(["2026-09-28"], "2026-09-28")).toEqual(["2026-09-28"]);
    expect(mergeDailyMarginDates([], "2026-09-28")).toEqual(["2026-09-28"]);
  });

  it("形式不正の日付が混ざっていたら throw する", () => {
    expect(() => mergeDailyMarginDates(["2026/09/25"], "2026-09-28")).toThrow(/形式が不正/);
    expect(() => mergeDailyMarginDates([], "20260928")).toThrow(/形式が不正/);
  });
});

describe("planDailyMarginPuts", () => {
  it("同値スナップショット + 同値 index は PUT0", () => {
    expect(planDailyMarginPuts("{}", "{}", ["2026-09-28"], ["2026-09-28"])).toEqual({
      putSnapshot: false,
      putDates: false,
    });
  });

  it("初回 (既存なし) は両方 PUT", () => {
    expect(planDailyMarginPuts(null, "{}", [], ["2026-09-28"])).toEqual({
      putSnapshot: true,
      putDates: true,
    });
  });

  it("部分一致は差分だけ PUT する", () => {
    expect(planDailyMarginPuts("{}", "{}", ["2026-09-25"], ["2026-09-25", "2026-09-28"])).toEqual({
      putSnapshot: false,
      putDates: true,
    });
    expect(planDailyMarginPuts("{}", '{"a":1}', ["2026-09-28"], ["2026-09-28"])).toEqual({
      putSnapshot: true,
      putDates: false,
    });
  });
});

describe("main (検証 → 原本保管 → 実体確認 → R2 PUT の順序)", () => {
  const ORIGINAL_ARGV = [...process.argv];
  const PDF = new Uint8Array([1, 2, 3]);
  const PDF_SHA = createHash("sha256").update(PDF).digest("hex");
  const FILENAME = "margin-daily-2026-09-28.pdf";

  afterEach(() => {
    process.argv = [...ORIGINAL_ARGV];
    vi.doUnmock("../../services/vwap-analysis/lib/margin.js");
    vi.doUnmock("../../services/vwap-analysis/lib/margin-daily.js");
    vi.doUnmock("../../src/shared/notion-archive/index.js");
    vi.doUnmock("./lib/r2.js");
    vi.resetModules();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  interface RunOpts {
    argv?: string[];
    archiveImpl?: () => Promise<unknown>;
    /** r2 の初期内容。 */
    seed?: Record<string, string>;
    /** 保管実体 fullDL が返すバイト列。未指定なら PDF と同一。 */
    custodyBytes?: Uint8Array;
    /** 保管実体の添付名。未指定なら FILENAME。null なら添付なし。 */
    custodyName?: string | null;
    /** 保管 Files の全添付を直接指定 (複数・外部の検査用)。 */
    custodyFiles?: Array<{ name: string; url: string; kind: "file" | "external" }>;
    /** 単一添付の kind。未指定なら file。 */
    custodyKind?: "file" | "external";
    /** true なら snapshot の readback を破損させる。 */
    corruptReadback?: boolean;
    /** true なら dates.json の readback を破損させる。 */
    corruptDatesReadback?: boolean;
    /** JPX の一覧に載っている日。未指定なら 2026-09-28 だけ。 */
    listed?: DailyMarginSource[];
    /** 基準日ごとの PDF の明細。"unreadable" なら解析に失敗させる。 */
    rowsByDate?: Record<string, unknown[] | "unreadable">;
  }

  const listed = (basisDate: string, revision = ""): DailyMarginSource => ({ basisDate,
    url: `https://www.jpx.co.jp/markets/statistics-equities/margin/x-att/${basisDate.replaceAll("-", "")}_mtall${revision}.pdf` });
  /** 売残高だけが動く 1 銘柄の明細 (残高, 前日比)。 */
  const row = (balance: number, change: number | null) => ({ sourceCode: "10010", shares: { sellOutstanding: balance, sellChg: change,
    negSell: balance, negSellChg: change, buyOutstanding: 0, buyChg: 0, stdSell: 0, stdSellChg: 0, negBuy: 0, negBuyChg: 0, stdBuy: 0, stdBuyChg: 0 } });
  /** R2 に保存済みの日。 */
  const savedDays = (days: Record<string, { rows?: unknown[]; revision?: string }>) => ({
    "margin/dates.json": JSON.stringify(Object.keys(days)),
    ...Object.fromEntries(Object.entries(days).map(([date, { rows = [], revision }]) =>
      [`margin/daily/${date}.json`, JSON.stringify({ sourceUrl: listed(date, revision).url, rows })])),
  });

  async function runMain(opts: RunOpts = {}) {
    vi.resetModules();
    process.argv = ["node", "ingest-margin.js", ...(opts.argv ?? [])];
    const order: string[] = [];
    const data = {
      snapshot: {
        format: "jpx-margin-daily-v1",
        basisDate: "2026-09-28",
        publicationDate: "2026-09-29",
        sourceUrl: "https://www.jpx.co.jp/x.pdf",
        rawSha256: PDF_SHA,
        rawPageId: null,
        rows: [],
        totals: [],
      },
      pdfBytes: PDF,
      pdfUrl: "https://www.jpx.co.jp/x.pdf",
    };
    const read = async (source: DailyMarginSource) => {
      const rows = opts.rowsByDate?.[source.basisDate];
      if (rows === "unreadable") throw new Error("合成した解析失敗");
      return { ...data, pdfUrl: source.url, snapshot: { ...data.snapshot, basisDate: source.basisDate, sourceUrl: source.url,
        ...(rows === undefined ? {} : { rows }) } };
    };
    const fetchDailyMargin = vi.fn(read), dailyMarginFromBytes = vi.fn(read);
    vi.doMock("../../services/vwap-analysis/lib/margin.js", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("../../services/vwap-analysis/lib/margin.js")>();
      return {
        ...actual,
        fetchDailyMargin,
        dailyMarginFromBytes,
        listDailyMarginSources: vi.fn(async () => opts.listed ?? [{ basisDate: "2026-09-28", url: data.pdfUrl }]),
        dailyMarginArchiveInput: vi.fn(
          () => ({ key: "k", files: [{ filename: FILENAME }] }) as never
        ),
      };
    });
    const recordPrimaryData = vi.fn(async () => {
      order.push("archive");
      return opts.archiveImpl ? opts.archiveImpl() : { pageId: "p1", fileTooLarge: false };
    });
    const listPageFiles = vi.fn(async () => {
      if (opts.custodyFiles !== undefined) return opts.custodyFiles;
      if (opts.custodyName === null) return [];
      return [{ name: opts.custodyName ?? FILENAME, url: "https://example.invalid/f", kind: opts.custodyKind ?? "file" }];
    });
    vi.doMock("../../src/shared/notion-archive/index.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../src/shared/notion-archive/index.js")>();
      return { ...actual, recordPrimaryData, listPageFiles };
    });
    const store = new Map<string, string>(Object.entries(opts.seed ?? {}));
    const r2Get = vi.fn(async (key: string) => {
      order.push(`get:${key}`);
      if (opts.corruptReadback && key === "margin/daily/2026-09-28.json" && store.has(key)) {
        const gets = order.filter((o) => o === `get:${key}`).length;
        if (gets >= 2) return '{"corrupted":true}';
      }
      if (opts.corruptDatesReadback && key === "margin/dates.json" && store.has(key)) {
        const gets = order.filter((o) => o === `get:${key}`).length;
        if (gets >= 2) return '["1999-01-01"]';
      }
      return store.has(key) ? (store.get(key) as string) : null;
    });
    const r2Put = vi.fn(async (key: string, body: string, _observedVersion: string | null) => {
      order.push(`r2:${key}`);
      store.set(key, body);
    });
    vi.doMock("./lib/r2.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./lib/r2.js")>();
      return { ...actual, r2Get, r2GetVersion: async (key: string) => { const body = await r2Get(key); return body === null ? null : { body, etag: "observed-version" }; }, r2Put };
    });
    // 検証は純粋パーサのテストで担保済み。ここでは順序だけ見る。
    vi.doMock("../../services/vwap-analysis/lib/margin-daily.js", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("../../services/vwap-analysis/lib/margin-daily.js")>();
      return { ...actual, validateDailyMarginSnapshot: vi.fn() };
    });
    const dlBytes = opts.custodyBytes ?? PDF;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ arrayBuffer: async () => new Uint8Array(dlBytes).buffer as ArrayBuffer }))
    );
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    let rejected: unknown = null;
    try {
      const mod = await import("./ingest-margin.js");
      await mod.main();
    } catch (e) {
      rejected = e;
    }
    const infoCalls = info.mock.calls.map((c) => String(c[0]));
    info.mockRestore();
    return { order, r2Put, recordPrimaryData, fetchDailyMargin, dailyMarginFromBytes, infoCalls, data, rejected, store };
  }

  it("CF予定日は平日17〜17:10受付/17:30終了。遅配は原本・保存を始めない", async () => {
    const date="2026-10-22",window=scheduledMarginWindow(date);
    expect(window.latestStart-window.start).toBe(600_000);expect(window.deadline-window.start).toBe(1_800_000);
    for(const date of ["2026-02-30","2026-10-24",""]) expect(()=>scheduledMarginWindow(date)).toThrow();
    vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(window.latestStart+1);
    const result=await runMain({argv:[`--scheduled-date=${date}`]});
    expect(result.rejected).toBeInstanceOf(Error);expect(result.fetchDailyMargin).not.toHaveBeenCalled();
    expect(result.recordPrimaryData).not.toHaveBeenCalled();expect(result.r2Put).not.toHaveBeenCalled();
  });
  it.each(["source", "archive"])("all末尾の手動marginも元jobの%s期限を守る", async phase => {
    vi.useFakeTimers({ toFake: ["Date"] }); const start = Date.parse("2026-10-22T08:00:00.000Z");
    vi.stubEnv("BATCH_JOB_STARTED_AT", new Date(start).toISOString());
    vi.setSystemTime(start + (phase === "source" ? 345 : 344) * 60_000);
    const result = await runMain({ archiveImpl: async () => {
      vi.setSystemTime(start + 355 * 60_000); return { pageId: "p1", fileTooLarge: false };
    } });
    expect(result.rejected).toBeInstanceOf(Error); expect(result.r2Put).not.toHaveBeenCalled();
    if (phase === "source") {
      expect(result.fetchDailyMargin).not.toHaveBeenCalled(); expect(result.recordPrimaryData).not.toHaveBeenCalled();
    } else { expect(result.recordPrimaryData).toHaveBeenCalledTimes(1); expect(fetch).not.toHaveBeenCalled(); }
  });

  it("保管待機中に17:30へ達したら次の添付HTTP/R2 PUTを送らず、既存原本日付を変えない", async () => {
    const date="2026-10-22";vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(`${date}T08:00:00.000Z`);
    const result=await runMain({argv:[`--scheduled-date=${date}`, `--scheduled-at=${date}T08:00:00.000Z`],archiveImpl:async()=>{
      vi.setSystemTime(`${date}T08:30:00.000Z`);return {pageId:"p1",fileTooLarge:false};
    }});
    expect(result.rejected).toMatchObject({message:expect.stringContaining("17:30")});
    expect(result.r2Put).not.toHaveBeenCalled();expect(fetch).not.toHaveBeenCalled();
    expect(result.data.snapshot).toMatchObject({basisDate:"2026-09-28",publicationDate:"2026-09-29"});
  });

  it("原本保管が全 R2 PUT より先、dates.json は全 PUT より先に読む", async () => {
    const { order, rejected, r2Put } = await runMain({ seed: savedDays({ "2026-09-25": {} }) });
    expect(rejected).toBeNull();
    expect(r2Put.mock.calls[0][2]).toBeNull();
    expect(r2Put.mock.calls[1][2]).toBe("observed-version");
    expect(order).toEqual([
      "get:margin/dates.json",
      "get:margin/daily/2026-09-25.json",
      "get:margin/dates.json",
      "archive",
      "get:margin/daily/2026-09-28.json",
      "r2:margin/daily/2026-09-28.json",
      "get:margin/daily/2026-09-28.json",
      "r2:margin/dates.json",
      "get:margin/dates.json",
    ]);
  });

  it("保管に失敗したら R2 へ何も保存しない (部分保存なし)", async () => {
    const { r2Put, rejected } = await runMain({
      archiveImpl: async () => {
        throw new Error("archive down");
      },
    });
    expect(String(rejected)).toMatch(/archive down/);
    expect(r2Put).not.toHaveBeenCalled();
  });

  it("fileTooLarge (metadata-only) は STOP し R2 へ何も保存しない", async () => {
    const { r2Put, rejected } = await runMain({
      archiveImpl: async () => ({ pageId: "p1", fileTooLarge: true }),
    });
    expect(String(rejected)).toMatch(/metadata-only/);
    expect(r2Put).not.toHaveBeenCalled();
  });

  it("同値再入は PUT0 する", async () => {
    const snap = {
      format: "jpx-margin-daily-v1",
      basisDate: "2026-09-28",
      publicationDate: "2026-09-29",
      sourceUrl: "https://www.jpx.co.jp/x.pdf",
      rawSha256: PDF_SHA,
      rawPageId: "p1",
      rows: [],
      totals: [],
    };
    const { r2Put, infoCalls, rejected } = await runMain({
      seed: {
        "margin/daily/2026-09-28.json": JSON.stringify(snap),
        "margin/daily/2026-09-25.json": JSON.stringify({ rows: [] }),
        "margin/dates.json": JSON.stringify(["2026-09-25", "2026-09-28"]),
      },
    });
    expect(rejected).toBeNull();
    expect(r2Put).not.toHaveBeenCalled();
    expect(infoCalls.join("\n")).toMatch(/PUT0/);
  });

  it("保管実体の SHA が合わなければ STOP する", async () => {
    const { r2Put, rejected } = await runMain({ custodyBytes: new Uint8Array([9, 9, 9]) });
    expect(String(rejected)).toMatch(/SHA 不一致/);
    expect(r2Put).not.toHaveBeenCalled();
  });

  it("保管実体の添付がなければ STOP する (過去の metadata-only 再入を含む)", async () => {
    const { r2Put, rejected } = await runMain({ custodyName: null });
    expect(String(rejected)).toMatch(/添付数が異常/);
    expect(r2Put).not.toHaveBeenCalled();
  });

  it("Files が複数添付なら STOP する (先頭だけ見て通さない)", async () => {
    const { r2Put, rejected } = await runMain({
      custodyFiles: [
        { name: FILENAME, url: "https://example.invalid/f", kind: "file" },
        { name: "extra.pdf", url: "https://example.invalid/x", kind: "file" },
      ],
    });
    expect(String(rejected)).toMatch(/添付数が異常/);
    expect(r2Put).not.toHaveBeenCalled();
  });

  it("外部リンク添付は STOP する (hosted 要求)", async () => {
    const { r2Put, rejected } = await runMain({ custodyKind: "external" });
    expect(String(rejected)).toMatch(/外部添付/);
    expect(r2Put).not.toHaveBeenCalled();
  });

  it("dates.json が配列でなければ STOP する", async () => {
    const { r2Put, rejected } = await runMain({
      seed: { "margin/dates.json": '{"a":1}' },
    });
    expect(String(rejected)).toMatch(/形状が不正/);
    expect(r2Put).not.toHaveBeenCalled();
  });

  it("R2 readback が一致しなければ STOP する", async () => {
    const { rejected } = await runMain({
      seed: savedDays({ "2026-09-25": {} }),
      corruptReadback: true,
    });
    expect(String(rejected)).toMatch(/readback 不一致/);
  });

  it("dates.json の readback が一致しなければ STOP する", async () => {
    const { rejected } = await runMain({
      seed: savedDays({ "2026-09-25": {} }),
      corruptDatesReadback: true,
    });
    expect(String(rejected)).toMatch(/dates\.json readback 不一致/);
  });

  const fetchedDates = (run: Awaited<ReturnType<typeof runMain>>) => run.fetchDailyMargin.mock.calls.map(([source]) => source.basisDate);
  const datesOf = (run: Awaited<ReturnType<typeof runMain>>) => JSON.parse(run.store.get("margin/dates.json")!);

  it("一覧に残っている未保存の日を、古い順に全部取り込む", async () => {
    const run = await runMain({
      listed: ["2026-10-12", "2026-10-13", "2026-10-14"].map((date) => listed(date)),
      seed: savedDays({ "2026-10-12": { rows: [row(100, 0)] } }),
      rowsByDate: { "2026-10-13": [row(130, 30)], "2026-10-14": [row(120, -10)] },
    });
    expect(run.rejected).toBeNull();
    expect(fetchedDates(run)).toEqual(["2026-10-13", "2026-10-14"]);
    expect(datesOf(run)).toEqual(["2026-10-12", "2026-10-13", "2026-10-14"]);
  });

  it("保存後に訂正版が出た日は取り直して置き換え、ほかの日は取り直さない", async () => {
    const run = await runMain({
      listed: [listed("2026-10-19"), listed("2026-10-20", "_01"), listed("2026-10-21")],
      seed: savedDays({ "2026-10-19": { rows: [row(100, 0)] }, "2026-10-20": { rows: [row(70, -30)] }, "2026-10-21": { rows: [row(115, 5)] } }),
      rowsByDate: { "2026-10-20": [row(110, 10)] },
    });
    expect(run.rejected).toBeNull();
    expect(fetchedDates(run)).toEqual(["2026-10-20"]);
    expect(JSON.parse(run.store.get("margin/daily/2026-10-20.json")!)).toMatchObject({ sourceUrl: listed("2026-10-20", "_01").url, rows: [row(110, 10)] });
  });

  it("前の営業日と前日比が合わなければ、保存したうえで失敗として知らせる", async () => {
    const run = await runMain({ listed: [listed("2026-10-14")], seed: savedDays({ "2026-10-12": { rows: [row(100, 0)] } }),
      rowsByDate: { "2026-10-14": [row(120, -10)] } });
    expect(String(run.rejected)).toMatch(/保存済み.*2026-10-12→2026-10-14 前日比が1銘柄で合いません \(例 10010\)/);
    expect(datesOf(run)).toEqual(["2026-10-12", "2026-10-14"]);
  });

  it("読めない日があっても、読めた日は保存してから失敗として知らせる", async () => {
    const run = await runMain({ listed: [listed("2026-10-13"), listed("2026-10-14")],
      rowsByDate: { "2026-10-13": "unreadable", "2026-10-14": [row(120, -10)] } });
    expect(String(run.rejected)).toMatch(/保存済み.*2026-10-13 合成した解析失敗/);
    expect(datesOf(run)).toEqual(["2026-10-14"]);
  });

  it("--date は一覧にある 1 日だけを取り、無い日は最新で代用しない", async () => {
    const days = [listed("2026-10-13"), listed("2026-10-14")];
    expect(fetchedDates(await runMain({ argv: ["--date=20261013"], listed: days }))).toEqual(["2026-10-13"]);
    const absent = await runMain({ argv: ["--date=20261012"], listed: days });
    expect(String(absent.rejected)).toMatch(/一覧に該当基準日がありません: 20261012/);
    expect(absent.fetchDailyMargin).not.toHaveBeenCalled();
  });

  describe("--capture (一覧から消えた日の写し)", () => {
    const file = fileURLToPath(import.meta.url), url = `https://web.archive.org/web/20261015060942id_/${listed("2026-10-13").url}`;
    const argv = [`--capture=${file},${url}`];
    const seed = savedDays({ "2026-10-12": { rows: [row(100, 0)] }, "2026-10-14": { rows: [row(120, -10)] } });

    it("前後の営業日と全銘柄で合えば取り込み、取得先を残す", async () => {
      const run = await runMain({ argv, seed, rowsByDate: { "2026-10-13": [row(130, 30)] } });
      expect(run.rejected).toBeNull();
      expect(run.dailyMarginFromBytes).toHaveBeenCalledWith({ ...listed("2026-10-13"), capture: { file, url } }, new Uint8Array(readFileSync(file)));
      expect(run.fetchDailyMargin).not.toHaveBeenCalled();
      expect(datesOf(run)).toEqual(["2026-10-12", "2026-10-13", "2026-10-14"]);
    });

    it.each([["合わない", [row(131, 31)]], ["読めない", "unreadable" as const]])("%s写しは、保管もしない", async (_label, rows) => {
      const run = await runMain({ argv, seed, rowsByDate: { "2026-10-13": rows } });
      expect(String(run.rejected)).toMatch(/写しは保存しません: 2026-10-13/);
      expect(run.recordPrimaryData).not.toHaveBeenCalled();
      expect(run.r2Put).not.toHaveBeenCalled();
    });

    it("--date とは同時に指定できない", async () => {
      const run = await runMain({ argv: ["--date=20261013", ...argv], seed });
      expect(String(run.rejected)).toMatch(/同時に指定できません/);
      expect(run.dailyMarginFromBytes).not.toHaveBeenCalled();
    });
  });
});
