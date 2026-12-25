/**
 * 保存済みの優待の額と分野を、いまの規則で読み直して揃える CLI。通信するのは D1 と Notion だけで、
 * 掲載サイトや会社の資料は取りに行かない。額の規則 (`grant-amount.ts` / `estimated-value-guard.ts` /
 * `amount-reading.ts` / `yield-scope.ts`) か分野の規則 (`benefit-genre.ts`) を変えたら実行する。
 *
 *   pnpm yutai:values --dir <非公開の作業場所> [--codes 1111,2222]            # 変わる行を出すだけ
 *   pnpm yutai:values --dir <同じ場所> [--codes ...] --execute                # 保管してから反映
 *
 * 直すのは額・額の出典・一回限りの基準日・公開条件 (`public_facts`)・分野だけ。掲載文・要約・株数・
 * 権利月には触らない。反映後は `pnpm sync:monthly:core` で利回りと分野の絞り込みを作り直す。
 */
import "dotenv/config";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { and, eq, exists, inArray, sql } from "drizzle-orm";
import { activeEquityCondition } from "../../../src/shared/db/active-equity.js";
import { createD1HttpDb, toD1BatchStatements, type D1BatchStatement } from "../../../src/shared/db/d1-http-client.js";
import * as schema from "../src/db/schema.js";
import { stocks, yutaiBenefits } from "../src/db/schema.js";
import { japanDate } from "../src/disclosure-review.js";
import { parsePublicBenefitFacts, VALUE_REASON_LABELS, type PublicBenefitFacts } from "../src/public-facts.js";
import { buildStockPreflightStatement, type StockPreimage } from "./atomic-apply.js";
import { benefitGenre, disclosureGenre } from "./benefit-genre.js";
import { loadBenefits, publishBenefitChanges, type BenefitRecord } from "./benefit-publishing.js";
import { genreIdOf, loadGenreIds } from "./genres.js";
import { assertNotCommittable } from "./private-path.js";
import { buildDisclosureBenefitFacts, buildPublicBenefitFacts } from "./public-facts.js";
import { writtenRecordDate } from "./yield-scope.js";
import type { YutaiFullImportDb } from "./yutai-full-import.js";

/** 判定規則の版。保管した記録から、どの規則で直したかを後で辿る。 */
export const VALUE_RULE_VERSION = "2026-12-26.10";

/** 読み直す銘柄。業種 (EDINET の区分) は、何の製品か書かれていない自社製品の分野に使う。 */
export type RecheckStock = { code: string; industry: string | null };
type StoredValue = { estimatedValue: number | null; estimateValueSource: string | null; recordDate: string | null; publicFacts: PublicBenefitFacts; genre: string };
/** 1行の読み直し。`before` は書き込みの直前にもう一度照合する。 */
export type ValueChange = { id: number; code: string; minShares: number; recordMonth: number; before: StoredValue; after: StoredValue };
/** 1社分の読み直し。 */
export type ValuePlan = { stockId: number; stockCode: string; changes: ValueChange[] };

/** 保存済みの出典を保ったまま、公開条件をいまの規則で作り直す。 */
function rebuildFacts(code: string, description: string, stored: PublicBenefitFacts, context: { minShares: readonly number[]; recordMonths: readonly number[] }): PublicBenefitFacts {
  if (stored.version === 8) {
    const { kind: _kind, ...disclosure } = stored.source;
    return buildDisclosureBenefitFacts({ code, description, context, disclosure });
  }
  const { fetchedAt, batchFetchedAt, officialUrl, verifiedAt } = stored.source;
  if ((officialUrl === null) !== (verifiedAt === null)) throw new Error(`${code}: 会社の資料を確かめた日時と場所が揃っていません`);
  return buildPublicBenefitFacts({ code, description, context, fetchedAt, batchFetchedAt,
    ...(officialUrl === null || verifiedAt === null ? {} : { official: { url: officialUrl, verifiedAt } }) });
}

/**
 * いまの規則で読み直し、保存値と違う行だけを会社ごとにまとめる。同じ文の全行の株数と権利月を一緒に見る。
 * `today` (日本の日付) は、書かれた最後の月がもう過ぎたかを決めるのに使う。
 */
export function planValueRecheck(rows: readonly BenefitRecord[], targets: ReadonlyMap<number, RecheckStock>, today: string): ValuePlan[] {
  const groups = new Map<string, BenefitRecord[]>();
  for (const row of rows) {
    const key = `${row.stockId}\0${row.description}`, group = groups.get(key);
    if (group === undefined) groups.set(key, [row]); else group.push(row);
  }
  const plans = new Map<number, ValuePlan>();
  for (const group of groups.values()) {
    const { stockId, description } = group[0], target = targets.get(stockId);
    if (target === undefined) throw new Error(`優待行 ${group[0].id} の銘柄が対象に含まれていません`);
    const { code } = target;
    const context = { minShares: group.map((r) => r.minShares), recordMonths: group.map((r) => r.recordMonth) };
    for (const row of group) {
      const stored = parsePublicBenefitFacts(row.publicFacts, code);
      if (stored === null) throw new Error(`${code}: 優待行 ${row.id} に公開条件がありません。要約の取込からやり直してください`);
      const before = { estimatedValue: row.estimatedValue, estimateValueSource: row.estimateValueSource, recordDate: row.recordDate, publicFacts: stored, genre: row.genre };
      const publicFacts = rebuildFacts(code, description, stored, context), estimatedValue = publicFacts.qualifiedAmount;
      const source = { code, description, summary: row.shortSummary };
      const after = { estimatedValue, estimateValueSource: estimatedValue === null ? null : "company",
        recordDate: row.recordDate === null ? writtenRecordDate(description, row.recordMonth, context.recordMonths, today) : row.recordDate, publicFacts,
        genre: stored.version === 8 ? disclosureGenre(source, row.genre) : benefitGenre({ ...source, industry: target.industry }).slug };
      if (isDeepStrictEqual(before, after)) continue;
      const plan = plans.get(stockId) ?? { stockId, stockCode: code, changes: [] };
      plan.changes.push({ id: row.id, code, minShares: row.minShares, recordMonth: row.recordMonth, before, after });
      plans.set(stockId, plan);
    }
  }
  return [...plans.values()].sort((a, b) => a.stockCode.localeCompare(b.stockCode));
}

/** 1社分の書き込み。更新前と1列でも違えば、または1行でも当たらなければ全体を取り消す。 */
export function buildValueRecheckBatch(db: YutaiFullImportDb, plan: ValuePlan, preimage: StockPreimage, genreIds: ReadonlyMap<string, number>): D1BatchStatement[] {
  const statements: D1BatchStatement[] = [buildStockPreflightStatement(preimage)];
  for (const { id, before, after: { genre, ...values } } of plan.changes) {
    // 銘柄の照合 (preflight) は公開条件と分野の列を見ないので、更新する行の条件に入れる。
    statements.push(...toD1BatchStatements([db.update(yutaiBenefits).set({ ...values, genreId: genreIdOf(genreIds, genre), updatedAt: sql`(unixepoch())` })
      .where(and(eq(yutaiBenefits.id, id), eq(yutaiBenefits.stockId, plan.stockId), eq(yutaiBenefits.genreId, genreIdOf(genreIds, before.genre)),
        sql`${yutaiBenefits.publicFacts} = ${JSON.stringify(before.publicFacts)}`))]),
    { sql: "SELECT json(CASE WHEN changes() = 1 THEN 'null' ELSE '' END)", params: [] });
  }
  return statements;
}

/** 反映後の行が計画どおりか。計画に無い行は1列も変わっていないことを確かめる。 */
export function assertValueRecheckPost(plans: readonly ValuePlan[], before: readonly BenefitRecord[], after: readonly BenefitRecord[]): void {
  const changes = new Map(plans.flatMap((p) => p.changes.map((c) => [c.id, c.after] as const))), current = new Map(after.map((r) => [r.id, r]));
  if (before.length !== after.length) throw new Error("反映の前後で優待の行数が変わっています");
  for (const row of before) {
    const now = current.get(row.id), change = changes.get(row.id);
    // `genre` は分野の id から引いた記号なので、記号が計画どおりなら id も計画どおり。
    const expected = change === undefined ? row : { ...row, ...change, genreId: now?.genreId, updatedAt: now?.updatedAt };
    if (now === undefined || !isDeepStrictEqual(now, expected)) throw new Error(`優待行 ${row.id} が計画どおりになっていません`);
  }
}

const yen = (value: number | null) => value === null ? "なし" : `${value.toLocaleString("ja-JP")}円`;

/** 変わる行の一覧。掲載文は出さない。 */
export function formatValueRecheck(plans: readonly ValuePlan[]): string[] {
  const changes = plans.flatMap((p) => p.changes), codes = (list: readonly ValueChange[]) => new Set(list.map((c) => c.code)).size;
  const kind = (c: ValueChange) => c.before.estimatedValue === c.after.estimatedValue ? "same" : c.before.estimatedValue === null ? "add" : c.after.estimatedValue === null ? "remove" : "fix";
  const of = (name: string) => changes.filter((c) => kind(c) === name);
  const lines = changes.filter((c) => kind(c) !== "same" || c.before.recordDate !== c.after.recordDate).map((c) =>
    `${c.code} ${c.minShares}株 ${c.recordMonth}月 ${yen(c.before.estimatedValue)} → ${yen(c.after.estimatedValue)}`
    + `${c.before.recordDate === c.after.recordDate ? "" : ` / 一回限り ${c.after.recordDate}`} (${c.after.publicFacts.valueReasons.map((r) => VALUE_REASON_LABELS[r]).join("・")})`);
  const dated = changes.filter((c) => c.before.recordDate !== c.after.recordDate), moved = changes.filter((c) => c.before.genre !== c.after.genre);
  const moves = new Map<string, number>();
  for (const c of moved) {
    const move = `${c.code} 分野 ${c.before.genre} → ${c.after.genre}`;
    moves.set(move, (moves.get(move) ?? 0) + 1);
  }
  return [...lines, ...[...moves].map(([move, rows]) => `${move} ${rows}行`),
    `額を入れる ${of("add").length}行 ${codes(of("add"))}社 / 消す ${of("remove").length}行 ${codes(of("remove"))}社 / 直す ${of("fix").length}行 ${codes(of("fix"))}社`
    + ` / 一回限りの日付 ${dated.length}行 ${codes(dated)}社 / 分野 ${moved.length}行 ${codes(moved)}社`
    + ` / 理由だけ ${of("same").filter((c) => c.before.recordDate === c.after.recordDate && c.before.genre === c.after.genre).length}行`];
}

/** 優待の行がある、いま上場している銘柄。 */
export async function loadBenefitStocks(db: YutaiFullImportDb, codes?: readonly string[]): Promise<Map<number, RecheckStock>> {
  const rows = await db.select({ id: stocks.id, code: stocks.code, industry: stocks.sector33 }).from(stocks)
    .where(and(activeEquityCondition(), exists(db.select({ id: yutaiBenefits.id }).from(yutaiBenefits).where(eq(yutaiBenefits.stockId, stocks.id))),
      codes === undefined ? undefined : inArray(stocks.code, [...codes])));
  const missing = codes?.filter((code) => !rows.some((r) => r.code === code)) ?? [];
  if (missing.length > 0) throw new Error(`優待の行がある上場銘柄ではありません: ${missing.join(", ")}`);
  return new Map(rows.map(({ id, code, industry }) => [id, { code, industry }]));
}

async function main(argv: readonly string[]): Promise<void> {
  const { values } = parseArgs({ args: [...argv], strict: true, options: { dir: { type: "string" }, codes: { type: "string" }, execute: { type: "boolean", default: false } } });
  if (values.dir === undefined) throw new Error("使い方: yutai:values --dir <非公開の作業場所> [--codes 1111,2222] [--execute]");
  const dir = resolve(values.dir), db = createD1HttpDb(schema);
  assertNotCommittable(join(dir, "applied"));
  const targets = await loadBenefitStocks(db, values.codes?.split(",")), today = japanDate(new Date());
  const plans = planValueRecheck(await loadBenefits(db, [...targets.keys()]), targets, today);
  for (const line of formatValueRecheck(plans)) console.info(line);
  if (plans.length === 0 || !values.execute) return;
  const stockIds = plans.map((p) => p.stockId), before = await loadBenefits(db, stockIds);
  await publishBenefitChanges(db, {
    kind: "value-recheck-v1", archiveKey: "yutai-values", source: "保存済みの掲載文と開示を読み直した優待の額と分野", contractVersion: VALUE_RULE_VERSION,
    dir, asOf: today, stockIds, input: { plans, before },
    assertUnchanged: async () => {
      if (!isDeepStrictEqual(planValueRecheck(before, targets, today), plans)) throw new Error("計画を作った後に優待の行が変わりました。もう一度実行してください");
    },
    buildBatches: async (preimages) => {
      const genreIds = await loadGenreIds(db);
      return plans.map((plan) => ({ stockId: plan.stockId, statements: buildValueRecheckBatch(db, plan, preimages.get(plan.stockId)!, genreIds) }));
    },
    assertPost: (after) => assertValueRecheckPost(plans, before, after),
    counts: { rows: plans.reduce((n, p) => n + p.changes.length, 0) },
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
