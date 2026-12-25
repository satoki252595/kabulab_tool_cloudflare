/**
 * 保存済みの優待の額を、いまの規則で読み直す経路 (`recheck-values.ts`) の検証。
 *
 * 固定したい契約:
 *   1. 直すのは額・額の出典・一回限りの基準日・公開条件だけ。掲載文と要約には触らない。
 *   2. 出典 (掲載サイト / 会社の資料 / 適時開示) と取得日時は、保存済みのものを変えない。
 *   3. 計画の後で行が変わっていれば、その会社には何も書かない。
 *   4. 反映した後にもう一度読み直すと、変わる行は 0 件になる。
 *
 * 会社と優待はすべて架空。1300 未満のコードは JPX に割り当てが無い。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { ROOT } from "../../../../src/shared/db/tests/source-scan.js";
import type { D1BatchStatement } from "../../../../src/shared/db/d1-http-client.js";
import { snapshotStockPreimages } from "../../data-scripts/atomic-apply.js";
import { loadBenefits } from "../../data-scripts/benefit-publishing.js";
import { headedDescription } from "../../data-scripts/estimated-value-guard.js";
import { buildDisclosureBenefitFacts, buildPublicBenefitFacts } from "../../data-scripts/public-facts.js";
import { assertValueRecheckPost, buildValueRecheckBatch, formatValueRecheck, loadBenefitStocks, planValueRecheck } from "../../data-scripts/recheck-values.js";
import { fetchYieldInputs } from "../../data-scripts/recompute-yields.js";
import { YUTAI_GENRES, type YutaiFullImportDb } from "../../data-scripts/yutai-full-import.js";
import type { PublicBenefitFacts } from "../public-facts.js";

const FETCHED = { fetchedAt: "2026-10-21T01:00:00.000Z", batchFetchedAt: "2026-10-21T00:00:00.000Z" };
const OFFICIAL = { url: "https://example.com/ir/yutai", verifiedAt: "2026-11-01T00:00:00.000Z" };
const DISCLOSURE = { tdnetId: "9000001", publishedAt: "2026-12-07T06:00:00.000Z", documentUrl: "https://www2.jpx.co.jp/disc/12980/140120261207000001.pdf", textSha256: "a".repeat(64) };
const UNIT = headedDescription("株主優待券", "20枚\n※1枚当たり500円相当");
const TICKET = "施設利用券(1,000円相当)3枚";
const LIMITED = "架空ギフト 1,000円相当\n※2026年9月末日・2027年3月末日限定";

let sqlite: DatabaseSync;
let db: YutaiFullImportDb;

/** 規則を変える前に保存した公開条件。額と理由だけが古い。 */
const outdated = (facts: PublicBenefitFacts, value: number | null, reason: string): PublicBenefitFacts =>
  ({ ...facts, valueStatus: value === null ? "unresolved" : "source_amount_qualified", qualifiedAmount: value, valueReasons: [reason] }) as PublicBenefitFacts;
const listing = (code: string, description: string, recordMonths: readonly number[], official = false) =>
  buildPublicBenefitFacts({ code, description, context: { minShares: recordMonths.map(() => 100), recordMonths }, ...FETCHED, ...(official ? { official: OFFICIAL } : {}) });

function insert(id: number, stockId: number, month: number, description: string, value: number | null, facts: PublicBenefitFacts): void {
  sqlite.prepare("INSERT INTO yutai_benefits (id, stock_id, genre_id, description, short_summary, public_facts, min_shares, record_month, estimated_value, estimate_value_source, created_at, updated_at) VALUES (?, ?, 1, ?, '架空の要約', ?, 100, ?, ?, ?, 1700000000, 1700000000)")
    .run(id, stockId, description, JSON.stringify(facts), month, value, value === null ? null : "company");
}

/** D1 REST の batch と同じく、1 文でも失敗したら全体を取り消す。 */
function sendAtomically(statements: readonly D1BatchStatement[]): void {
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    for (const s of statements) sqlite.prepare(s.sql).run(...(s.params as (null | number | string)[]));
    sqlite.exec("COMMIT");
  } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
}

beforeEach(() => {
  sqlite = new DatabaseSync(":memory:");
  const dir = join(ROOT, "drizzle", "d1");
  for (const file of readdirSync(dir).filter((n) => /^\d{4}_.*\.sql$/.test(n)).sort()) {
    for (const stmt of readFileSync(join(dir, file), "utf-8").split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt);
  }
  const stock = sqlite.prepare("INSERT INTO core_stocks (id, code, name, market, is_active, is_yutai, instrument_type) VALUES (?, ?, ?, '架空市場', ?, 1, ?)");
  stock.run(1, "1299", "架空商事", 1, "equity");
  stock.run(2, "1298", "架空工業", 1, "equity");
  stock.run(3, "1297", "架空物産", 0, "equity");
  stock.run(4, "1296", "架空ファンド", 1, "reit_fund");
  stock.run(5, "1295", "架空電機", 1, "equity");
  const genre = sqlite.prepare("INSERT INTO yutai_genres (id, name, slug, description) VALUES (?, ?, ?, ?)");
  YUTAI_GENRES.forEach((g, i) => genre.run(i + 1, g.name, g.slug, g.description));
  // 1299: 額を入れる行 (会社の資料で確認済み)・消す行・一回限りの2行・変わらない行
  insert(11, 1, 3, UNIT, null, outdated(listing("1299", UNIT, [3], true), null, "no_per_grant_face"));
  insert(12, 1, 3, TICKET, 1000, outdated(listing("1299", TICKET, [3]), 1000, "qualified_company_per_grant"));
  insert(13, 1, 3, LIMITED, 1000, listing("1299", LIMITED, [3, 9]));
  insert(14, 1, 9, LIMITED, 1000, listing("1299", LIMITED, [3, 9]));
  insert(15, 1, 3, "カレンダー", null, listing("1299", "カレンダー", [3]));
  // 1298: 適時開示から入れた行。額だけが古い
  insert(21, 2, 3, "お買物券 500円×4枚", 500, outdated(buildDisclosureBenefitFacts({ code: "1298", description: "お買物券 500円×4枚",
    context: { minShares: [100], recordMonths: [3] }, disclosure: DISCLOSURE }), 500, "qualified_company_per_grant"));
  insert(31, 3, 3, UNIT, null, outdated(listing("1297", UNIT, [3]), null, "no_per_grant_face"));
  db = drizzle(async (sql, params, method) => {
    const stmt = sqlite.prepare(sql), bind = params as (null | number | string)[];
    if (method === "run") { stmt.run(...bind); return { rows: [] }; }
    const rows = (stmt.all(...bind) as Record<string, unknown>[]).map((o) => Object.values(o));
    return { rows: method === "get" ? (rows[0] ?? []) : rows };
  }) as unknown as YutaiFullImportDb;
});
afterEach(() => sqlite.close());

/** 計画と、会社ごとの書き込みの束を作る。 */
async function prepare() {
  const codes = await loadBenefitStocks(db), before = await loadBenefits(db, [...codes.keys()]), plans = planValueRecheck(before, codes, "2026-12-26");
  const ids = plans.map((p) => p.stockId), preimages = snapshotStockPreimages(await fetchYieldInputs(db, ids), ids);
  return { codes, before, plans, batches: plans.map((p) => buildValueRecheckBatch(db, p, preimages.get(p.stockId)!)) };
}

describe("対象の銘柄", () => {
  it("優待の行がある上場中の株式だけを読み、指定した銘柄が無ければ止める", async () => {
    expect(await loadBenefitStocks(db)).toEqual(new Map([[1, "1299"], [2, "1298"]]));
    expect(await loadBenefitStocks(db, ["1298"])).toEqual(new Map([[2, "1298"]]));
    await expect(loadBenefitStocks(db, ["1298", "1297", "1295"])).rejects.toThrow("優待の行がある上場銘柄ではありません: 1297, 1295");
  });
});

describe("読み直しの計画", () => {
  it("額が変わる行と一回限りの行だけを、会社ごとに出す", async () => {
    const { plans } = await prepare();
    expect(plans.map((p) => [p.stockCode, p.changes.map((c) => [c.id, c.before.estimatedValue, c.after.estimatedValue, c.after.recordDate])])).toEqual([
      ["1298", [[21, 500, 2000, null]]],
      ["1299", [[11, null, 10000, null], [12, 1000, null, null], [13, 1000, 1000, "2027-03-31"], [14, 1000, 1000, "2026-09-30"]]],
    ]);
    expect(plans[1].changes[1].after.publicFacts).toMatchObject({ valueStatus: "unresolved", qualifiedAmount: null, valueReasons: ["unlinked_quantity"] });
  });

  it("保存済みの出典と日時を変えない", async () => {
    const { plans } = await prepare(), facts = plans.flatMap((p) => p.changes.map((c) => [c.before.publicFacts, c.after.publicFacts] as const));
    for (const [before, after] of facts) {
      expect(after.source).toEqual(before.source);
      expect(after.version).toBe(before.version);
    }
    expect(facts[1][1].source).toMatchObject({ officialStatus: "verified", officialUrl: OFFICIAL.url, verifiedAt: OFFICIAL.verifiedAt });
  });

  it("一覧には額・日付・理由と件数だけを出し、掲載文を出さない", async () => {
    const { plans } = await prepare(), lines = formatValueRecheck(plans);
    expect(lines).toEqual([
      "1298 100株 3月 500円 → 2,000円 (掲載額の条件を確認済み)",
      "1299 100株 3月 なし → 10,000円 (掲載額の条件を確認済み)",
      "1299 100株 3月 1,000円 → なし (1枚分の額か全体の額かを確認できない)",
      "1299 100株 3月 1,000円 → 1,000円 / 一回限り 2027-03-31 (掲載額の条件を確認済み)",
      "1299 100株 9月 1,000円 → 1,000円 / 一回限り 2026-09-30 (掲載額の条件を確認済み)",
      "額を入れる 1行 1社 / 消す 1行 1社 / 直す 1行 1社 / 一回限りの日付 2行 1社 / 理由だけ 0行",
    ]);
  });

  it("公開条件の無い行・対象外の銘柄の行・片方だけの確認記録は止める", async () => {
    const { before, codes } = await prepare();
    expect(() => planValueRecheck([{ ...before[0], publicFacts: null }], codes, "2026-12-26")).toThrow("公開条件がありません");
    expect(() => planValueRecheck(before, new Map([[1, "1299"]]), "2026-12-26")).toThrow("対象に含まれていません");
  });
});

describe("反映", () => {
  it("計画した列だけを書き、読み直すと変わる行が無くなる", async () => {
    const { before, plans, batches } = await prepare();
    for (const batch of batches) sendAtomically(batch);
    const after = await loadBenefits(db, [1, 2]);
    expect(() => assertValueRecheckPost(plans, before, after)).not.toThrow();
    expect(after.map((r) => [r.id, r.estimatedValue, r.estimateValueSource, r.recordDate, r.shortSummary])).toEqual([
      [11, 10000, "company", null, "架空の要約"], [12, null, null, null, "架空の要約"], [13, 1000, "company", "2027-03-31", "架空の要約"],
      [14, 1000, "company", "2026-09-30", "架空の要約"], [15, null, null, null, "架空の要約"], [21, 2000, "company", null, "架空の要約"]]);
    expect((await prepare()).plans).toEqual([]);
  });

  it.each([
    ["要約", "UPDATE yutai_benefits SET short_summary = '別の要約' WHERE id = 15"],
    ["公開条件", "UPDATE yutai_benefits SET public_facts = json_set(public_facts, '$.source.fetchedAt', '2026-10-22T01:00:00.000Z') WHERE id = 14"],
    ["行の削除", "DELETE FROM yutai_benefits WHERE id = 12"],
  ])("計画の後に%sが変わっていたら、その会社には何も書かない", async (_name, change) => {
    const { batches } = await prepare();
    sqlite.exec(change);
    const before = await loadBenefits(db, [1]);
    expect(() => sendAtomically(batches[1])).toThrow();
    expect(await loadBenefits(db, [1])).toEqual(before);
  });

  it("計画に無い行が変わる・行数が変わるときは、反映後の確認で止める", async () => {
    const { before, plans, batches } = await prepare();
    for (const batch of batches) sendAtomically(batch);
    const after = await loadBenefits(db, [1, 2]);
    expect(() => assertValueRecheckPost(plans, before, before)).toThrow("優待行 11 が計画どおりになっていません");
    expect(() => assertValueRecheckPost(plans, before, after.map((r) => r.id === 15 ? { ...r, minShares: 200 } : r))).toThrow("優待行 15");
    expect(() => assertValueRecheckPost(plans, before, after.slice(1))).toThrow("行数が変わっています");
  });
});
