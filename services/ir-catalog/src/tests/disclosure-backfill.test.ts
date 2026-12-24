/** 過去分の PDF・本文の補完。Notion への書込だけを模し、D1 の読み書きは実 SQL で確かめる。 */
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as irSchema from "../db/schema.js";

vi.mock("../../../../src/shared/notion-archive/index.js", () => ({
  recordPrimaryData: vi.fn(), verifyArchivedAttachments: vi.fn(), upsertDisclosuresByStock: vi.fn(),
}));
vi.mock("../../../../src/shared/db/active-equity.js", () => ({
  loadIngestCodeToId: vi.fn(async () => new Map([["1001", 1], ["1002", 2], ["1003", 3], ["1004", 4]])),
}));
import { upsertDisclosuresByStock } from "../../../../src/shared/notion-archive/index.js";
import { backfillUnsavedDisclosures, type DisclosureBackfillInput } from "../services/disclosure-backfill.js";

const DDL = `
CREATE TABLE ir_disclosures (
  id integer PRIMARY KEY AUTOINCREMENT, stock_id integer NOT NULL, tdnet_id text NOT NULL UNIQUE, company_code text NOT NULL,
  company_name text NOT NULL, title text NOT NULL, pubdate integer NOT NULL, document_url text NOT NULL, xbrl_url text,
  markets_string text, tags text NOT NULL, primary_tag text, notion_page_id text, pdf_sentiment text, pdf_sentiment_method text,
  pdf_sentiment_score real, pdf_sentiment_at integer, pdf_text_status text, ingested_at integer NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE ir_disclosure_texts (
  id integer PRIMARY KEY AUTOINCREMENT, disclosure_id integer NOT NULL UNIQUE, tdnet_id text NOT NULL, text text NOT NULL, char_count integer NOT NULL
);
CREATE TABLE ir_pdf_source_absence (
  tdnet_id text PRIMARY KEY, first_seen_at text NOT NULL, last_seen_at text NOT NULL, last_seen_date text NOT NULL,
  observed_days integer NOT NULL, resolved_at text
);`;

let sqlite: DatabaseSync, failing: Set<string>;
const db = () => {
  const prepare = (query: string) => {
    const make = (params: unknown[]) => ({
      all: async () => ({ results: sqlite.prepare(query).all(...(params as never[])), success: true, meta: {} }),
      run: async () => ({ results: [], success: true, meta: sqlite.prepare(query).run(...(params as never[])) }),
      raw: async () => { const statement = sqlite.prepare(query); statement.setReturnArrays(true); return statement.all(...(params as never[])); },
      bind: (...next: unknown[]) => make(next),
    });
    return make([]);
  };
  return drizzle({ prepare } as never, { schema: { ...irSchema } }) as never;
};
const epoch = (day: string) => Date.parse(`${day}T15:00:00+09:00`) / 1000;
function add(tdnetId: string, stockId: number, day: string, state: { page?: string; status?: string; text?: string } = {}) {
  const { lastInsertRowid } = sqlite.prepare(`INSERT INTO ir_disclosures (stock_id,tdnet_id,company_code,company_name,title,pubdate,document_url,tags,notion_page_id,pdf_text_status)
    VALUES (?,?,?,?,?,?,?,'[]',?,?)`).run(stockId, tdnetId, `100${stockId}0`, `テスト100${stockId}`, `テスト開示${tdnetId}`, epoch(day), `https://example.test/${tdnetId}.pdf`, state.page ?? null, state.status ?? null);
  if (state.text !== undefined) sqlite.prepare("INSERT INTO ir_disclosure_texts (disclosure_id,tdnet_id,text,char_count) VALUES (?,?,?,?)").run(lastInsertRowid, tdnetId, state.text, state.text.length);
}
const absent = (tdnetId: string, days: number, first: string, last: string, resolved: string | null = null) =>
  sqlite.prepare("INSERT INTO ir_pdf_source_absence VALUES (?,?,?,?,?,?)").run(tdnetId, first, last, last.slice(0, 10), days, resolved);
const stored = (tdnetId: string) => sqlite.prepare("SELECT d.notion_page_id page, d.pdf_text_status status, t.text FROM ir_disclosures d LEFT JOIN ir_disclosure_texts t ON t.disclosure_id=d.id WHERE d.tdnet_id=?").get(tdnetId);
const sent = () => vi.mocked(upsertDisclosuresByStock).mock.calls.map(([input]) => input.rows.map((row) => row.key));
const run = (change: Partial<DisclosureBackfillInput> = {}) => backfillUnsavedDisclosures(db(), {
  from: new Date("2026-05-01T00:00:00+09:00"), toExclusive: new Date("2026-09-01T00:00:00+09:00"),
  shard: { part: 0, of: 1 }, deadlineMs: Date.now() + 60_000, ...change });

beforeEach(() => {
  vi.clearAllMocks(); sqlite = new DatabaseSync(":memory:"); sqlite.exec(DDL); failing = new Set();
  vi.mocked(upsertDisclosuresByStock).mockImplementation(async (input) => {
    const result = { parentDbId: "db", stocksTouched: 1, created: 0, updated: 0, skippedExisting: 0, skippedNoFile: 0, rejudged: 0,
      rowErrors: 0, reachedDeadline: false, deadlineRemainderKeys: [], skippedNoFileKeys: [], unavailableKeys: [] as string[] };
    for (const row of input.rows) {
      input.onRowStart?.(row.key);
      if (failing.has(row.key)) throw new Error(`書込失敗 ${row.key}`);
      if (row.key.startsWith("none")) { result.skippedNoFile++; result.unavailableKeys.push(row.key); continue; }
      const page = input.recoverPdfTextPages?.get(row.key);
      if (page === undefined) result.created++; else result.skippedExisting++;
      input.onPagePersisted?.(row.key, page ?? `page-${row.key}`);
      input.onPdfClassified?.(row.key, { sentiment: "skipped", method: null, score: null, text: `本文${row.key}` });
    }
    return result;
  });
});

describe("過去の適時開示の PDF・本文の補完", () => {
  it("期間内で PDF か本文が揃っていない開示だけを、銘柄ごとに古い順で埋め、次の実行では対象が無くなる", async () => {
    add("b2", 1, "2026-06-10"); add("b1", 1, "2026-05-10");
    add("text-missing", 2, "2026-05-20", { page: "saved-page" }); add("text-error", 2, "2026-05-23", { page: "error-page", status: "error" });
    add("done", 2, "2026-05-21", { page: "p", status: "ok", text: "本文" }); add("no-text", 2, "2026-05-22", { page: "p", status: "no_text" });
    add("before", 1, "2026-04-30"); add("after", 1, "2026-09-01"); add("outside", 9, "2026-06-01");
    const result = await run();
    expect(sent()).toEqual([["b1", "b2"], ["text-missing", "text-error"]]);
    expect(result).toMatchObject({ targets: { stocks: 2, disclosures: 4 }, processed: { stocks: 2, disclosures: 4 }, created: 2, completed: 2, noFile: 0, failures: [], reachedDeadline: false });
    expect(stored("b1")).toEqual({ page: "page-b1", status: "ok", text: "本文b1" });
    expect(stored("text-missing")).toEqual({ page: "saved-page", status: "ok", text: "本文text-missing" });
    expect(stored("text-error")).toEqual({ page: "error-page", status: "ok", text: "本文text-error" });
    for (const id of ["before", "after", "outside"]) expect(stored(id)).toMatchObject({ page: null });
    expect((await run()).targets).toEqual({ stocks: 0, disclosures: 0 });
  });

  it("両方の取得元に無いと別の3日以上で確かめた開示だけを外し、観測が足りないものは試して記録を増やす", async () => {
    for (const id of ["none-3days", "none-1day", "none-short", "back"]) add(id, 1, "2026-05-10");
    absent("none-3days", 3, "2026-12-01T00:00:00.000Z", "2026-12-03T00:00:00.000Z");
    absent("none-1day", 1, "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z");
    absent("none-short", 3, "2026-12-01T14:00:00.000Z", "2026-12-03T01:00:00.000Z");
    absent("back", 5, "2026-12-01T00:00:00.000Z", "2026-12-09T00:00:00.000Z", "2026-12-10T00:00:00.000Z");
    const result = await run();
    expect(sent()).toEqual([["back", "none-1day", "none-short"]]);
    expect(result).toMatchObject({ created: 1, noFile: 2, failures: [] });
    expect(sqlite.prepare("SELECT observed_days n FROM ir_pdf_source_absence WHERE tdnet_id='none-1day'").get()).toEqual({ n: 2 });
    expect(stored("none-1day")).toMatchObject({ page: null, status: null });
  });

  it("失敗した開示は同じ回では送り直さず、その次の行から続け、次回の対象に残す", async () => {
    add("a1", 1, "2026-05-10"); add("a2", 1, "2026-05-11"); add("a3", 1, "2026-05-12"); add("c1", 3, "2026-05-10");
    failing.add("a2");
    const result = await run();
    expect(sent()).toEqual([["a1", "a2", "a3"], ["a3"], ["c1"]]);
    expect(result).toMatchObject({ failures: [{ tdnetId: "a2", message: "書込失敗 a2" }], processed: { stocks: 2, disclosures: 4 } });
    expect(stored("a1")).toMatchObject({ page: "page-a1", status: "ok" }); expect(stored("a2")).toMatchObject({ page: null });
    failing.clear(); vi.mocked(upsertDisclosuresByStock).mockClear();
    expect(await run()).toMatchObject({ targets: { stocks: 1, disclosures: 1 }, created: 1, failures: [] }); expect(sent()).toEqual([["a2"]]);
  });

  it("1件も進まない銘柄が3つ続いたら、残りへ進まず止める", async () => {
    for (const stock of [1, 2, 3, 4]) for (let n = 0; n < 5; n++) { add(`s${stock}-${n}`, stock, `2026-05-1${n}`); if (stock < 4) failing.add(`s${stock}-${n}`); }
    await expect(run()).rejects.toThrow("3銘柄続けて1件も進まないため停止");
    expect(sent()).toHaveLength(9); // 1 銘柄につき 3 回で次の銘柄へ移る
    expect(sent().flat().some((key) => key.startsWith("s4"))).toBe(false);
  });

  it("銘柄IDで分担し、重なりも漏れも無い", async () => {
    for (const stock of [1, 2, 3, 4]) add(`x${stock}`, stock, "2026-05-10");
    const seen: string[] = [];
    for (const part of [0, 1, 2]) { failing = new Set(["x1", "x2", "x3", "x4"]); vi.mocked(upsertDisclosuresByStock).mockClear();
      await run({ shard: { part, of: 3 } }); seen.push(...sent().flat()); }
    expect(seen.sort()).toEqual(["x1", "x2", "x3", "x4"]);
  });

  it("件数の目安と締切は銘柄の切れ目で効き、残りは手つかずのまま残る", async () => {
    for (const stock of [1, 2, 3]) { add(`y${stock}a`, stock, "2026-05-10"); add(`y${stock}b`, stock, "2026-05-11"); }
    expect(await run({ limit: 3 })).toMatchObject({ processed: { stocks: 2, disclosures: 4 }, reachedDeadline: false });
    expect(await run({ deadlineMs: Date.now() - 1 })).toMatchObject({ targets: { stocks: 1, disclosures: 2 }, processed: { stocks: 0, disclosures: 0 }, reachedDeadline: true });
    expect(stored("y3a")).toMatchObject({ page: null });
  });

  it.each([
    { from: new Date("2026-09-01T00:00:00+09:00") }, { shard: { part: 3, of: 3 } }, { shard: { part: 0, of: 0 } }, { limit: 0 }, { deadlineMs: NaN },
  ])("不正な指定は D1 を読む前に止める (%j)", async (change) => {
    await expect(run(change)).rejects.toThrow("不正"); expect(upsertDisclosuresByStock).not.toHaveBeenCalled();
  });
});
