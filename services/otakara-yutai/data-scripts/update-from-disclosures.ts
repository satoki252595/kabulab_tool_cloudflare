/**
 * 会社の適時開示と有価証券報告書から株主優待を直近化する CLI。検証の規則は
 * `disclosure-update.ts`、読み手への仕様は `docs/disclosure-update-task.md`。
 *
 *   pnpm yutai:disclosure tasks --dir <非公開の作業場所> [--codes 1111,2222 [--since 2026-08-01]]
 *   pnpm yutai:disclosure tasks --dir <非公開の作業場所> --reports <reports.jsonl> [--codes 1111,2222]
 *   pnpm yutai:disclosure check --dir <同じ場所> [--codes ...]     # 通信しない
 *   pnpm yutai:disclosure apply --dir <同じ場所> [--codes ...] [--execute]
 *
 * - `tasks`  まだ読んでいない開示と、確認し直す日が来た開示を 1 社 1 行で書き出す (D1 は読むだけ)。
 *            本文が未保存の開示がある会社は、読み落としを防ぐため書き出さず一覧にする。
 *            `--since` は、起点 (`DISCLOSURE_BASELINE_DATE`) より前に発表され、後から始まる変更を
 *            読むためのもの。掲載一覧には「株式分割の後に変わる」という予告だけが載り、始まった後の
 *            内容が無いことがある。
 *            `--reports` は、適時開示の代わりに有価証券報告書の「株主に対する特典」を読むためのもの
 *            (`pipeline/scripts/export_yutai_annual_reports.py` が書き出す)。適時開示に出ない
 *            小さな変更を拾う。まだ読んでいない適時開示がある会社は、そちらが先なので書き出さない。
 * - `check`  結果 `results/<コード>.json` を検証する。
 * - `apply`  書き込みの計画を出す。`--execute` で、原本と更新前を Notion に保管してから 1 社ずつ
 *            原子的に反映する。反映後は `pnpm sync:monthly:core` で利回り・権利月・分野を作り直す。
 *
 * 作業場所には掲載サイトの文が入るので、コミットされ得る場所は拒む (`private-path.ts`)。
 */
import "dotenv/config";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { and, eq, gte, inArray, isNotNull, isNull, like, lte, not, or, sql, type SQL } from "drizzle-orm";
import { activeEquityCondition } from "../../../src/shared/db/active-equity.js";
import { createD1HttpDb, toD1BatchStatements, type D1BatchStatement } from "../../../src/shared/db/d1-http-client.js";
import { disclosures, disclosureTexts } from "../../ir-catalog/src/db/schema.js";
import { jpxPdfUrl } from "../../ir-catalog/src/services/official-pdf.js";
import * as schema from "../src/db/schema.js";
import { stocks, yutaiBenefits, yutaiDisclosureReviews } from "../src/db/schema.js";
import { disclosureBaseline, japanDate } from "../src/disclosure-review.js";
import { edinetDocumentUrl } from "../src/public-facts.js";
import { isRecordDate } from "../src/record-date.js";
import { parseAnnualReports, selectAnnualReports, type AnnualReport } from "./annual-reports.js";
import { buildStockPreflightStatement, type StockPreimage } from "./atomic-apply.js";
import { chunks, loadBenefits, publishBenefitChanges, sha256, type BenefitRecord } from "./benefit-publishing.js";
import { benefitPassages, isReferenceTitle, reportsBenefitChange } from "./disclosure-body.js";
import { DISCLOSURE_CONTRACT_VERSION, DisclosureResult, DisclosureTask, disclosureTaskId, isAnnualReportId, planDisclosureUpdate, type DisclosurePlan } from "./disclosure-update.js";
import { genreIdOf, loadGenreIds } from "./genres.js";
import { assertNotCommittable } from "./private-path.js";
import type { YutaiFullImportDb } from "./yutai-full-import.js";

/** 優待以外で、適用の時期や条件に関わる開示。 */
const RELATED_TITLES = ["公開買付", "上場廃止", "株式併合", "株式分割", "株式の分割", "株式交換", "株式移転", "合併", "決算期"];

/** 日付 (YYYY-MM-DD) の日本時間 0 時。 */
const startOfJapanDate = (date: string) => new Date(`${date}T00:00:00+09:00`);

/** `--since` の日本時間 0 時。全社の古い開示を読み直さないよう、会社を指定したときだけ使える。 */
export function parseSince(since: string | undefined, codes: readonly string[] | undefined): Date {
  if (since === undefined) return disclosureBaseline();
  if (codes === undefined) throw new Error("--since は --codes と一緒に使ってください");
  if (!isRecordDate(since)) throw new Error("--since は YYYY-MM-DD の実在する日付にしてください");
  return startOfJapanDate(since);
}

/** 書き出したときと同じ範囲で読み直すための起点。1 回の `tasks` が書く作業はどれも同じ。 */
export function tasksSince(tasks: readonly DisclosureTask[]): Date {
  const since = [...new Set(tasks.map((t) => t.since))];
  if (since.length !== 1) throw new Error("起点の違う作業が混ざっています。tasks からやり直してください");
  return new Date(since[0]);
}

/** 作業に載せる、いまの優待の行。 */
function taskRows(benefits: readonly BenefitRecord[], stockId: number): DisclosureTask["rows"] {
  return benefits.filter((b) => b.stockId === stockId).map((b) => ({ id: b.id, genre: b.genre, minShares: b.minShares, recordMonth: b.recordMonth,
    recordDate: b.recordDate, description: b.description, shortSummary: b.shortSummary, estimatedValue: b.estimatedValue }));
}

/** `since` 以後の、題名が `titles` に合う開示の題名 (公表の古い順)。 */
async function loadTitles(db: YutaiFullImportDb, stockIds: readonly number[], since: Date, titles: SQL | undefined) {
  const found = [];
  for (const ids of chunks(stockIds)) {
    found.push(...await db.select({ stockId: disclosures.stockId, title: disclosures.title, pubdate: disclosures.pubdate }).from(disclosures)
      .where(and(inArray(disclosures.stockId, ids), gte(disclosures.pubdate, since), titles)));
  }
  return found.sort((a, b) => a.pubdate.getTime() - b.pubdate.getTime());
}
const isRelatedTitle = () => or(...RELATED_TITLES.map((word) => like(disclosures.title, `%${word}%`)));

/** 題名に「優待」がある開示。 */
const isBenefitTitle = () => like(disclosures.title, "%優待%");
const mentionsBenefit = (title: string): boolean => title.includes("優待");

/** 上場中の普通株の開示を、本文と一緒に読む。 */
const loadDisclosures = (db: YutaiFullImportDb, where: SQL | undefined) => db.select({
  stockId: stocks.id, stockCode: stocks.code, stockName: stocks.name, tdnetId: disclosures.tdnetId, companyCode: disclosures.companyCode,
  title: disclosures.title, pubdate: disclosures.pubdate, documentUrl: disclosures.documentUrl, text: disclosureTexts.text,
}).from(disclosures)
  .innerJoin(stocks, eq(stocks.id, disclosures.stockId))
  .leftJoin(disclosureTexts, eq(disclosureTexts.disclosureId, disclosures.id))
  .leftJoin(yutaiDisclosureReviews, eq(yutaiDisclosureReviews.tdnetId, disclosures.tdnetId))
  .where(and(activeEquityCondition(), where));

/**
 * 題名に「優待」が無く、本文で優待の変更を知らせている、まだ読んでいない開示 (`since` 以後)。
 * 同じ会社が同じ日に題名に「優待」のある開示を出していれば、変更はそちらに書かれているので選ばない。
 * 本文は大きいので、先に言葉があるかだけを D1 で調べ、残った開示の本文だけを取り寄せる。
 */
async function loadUntitledDisclosures(db: YutaiFullImportDb, stockIds: readonly number[], since: Date) {
  const candidates = [];
  for (const ids of chunks(stockIds)) {
    candidates.push(...await db.select({ id: disclosures.id, stockId: disclosures.stockId, title: disclosures.title, pubdate: disclosures.pubdate }).from(disclosures)
      .innerJoin(disclosureTexts, eq(disclosureTexts.disclosureId, disclosures.id))
      .leftJoin(yutaiDisclosureReviews, eq(yutaiDisclosureReviews.tdnetId, disclosures.tdnetId))
      .where(and(inArray(disclosures.stockId, ids), gte(disclosures.pubdate, since), not(isBenefitTitle()),
        isNull(yutaiDisclosureReviews.tdnetId), sql`instr(${disclosureTexts.text}, '優待') > 0`)));
  }
  const dayOf = (d: { stockId: number; pubdate: Date }) => `${d.stockId} ${japanDate(d.pubdate)}`;
  const titled = new Set((await loadTitles(db, [...new Set(candidates.map((c) => c.stockId))], since, isBenefitTitle())).map(dayOf));
  const found = [];
  for (const ids of chunks(candidates.filter((c) => !isReferenceTitle(c.title) && !titled.has(dayOf(c))).map((c) => c.id))) {
    found.push(...(await loadDisclosures(db, inArray(disclosures.id, ids))).filter((d) => d.text !== null && reportsBenefitChange(d.text)));
  }
  return found;
}

/**
 * まだ読んでいない優待の開示 (`since` 以後) と、確認し直す日が来た開示 (公表日を問わない) を、
 * 会社ごとの作業にする。
 */
export async function loadDisclosureTasks(
  db: YutaiFullImportDb,
  asOf: string,
  codes?: readonly string[],
  since: Date = disclosureBaseline(),
): Promise<{ tasks: DisclosureTask[]; missingText: { stockCode: string; tdnetId: string; title: string }[] }> {
  const targets = (await db.select({ id: stocks.id, code: stocks.code }).from(stocks).where(activeEquityCondition()))
    .filter((s) => codes === undefined || codes.includes(s.code)).map((s) => s.id);
  // 確認し直す日がある開示は、題名に「優待」が無くても戻す。
  const watched = db.select({ id: yutaiDisclosureReviews.tdnetId }).from(yutaiDisclosureReviews).where(isNotNull(yutaiDisclosureReviews.recheckOn));
  const found = [
    ...await loadDisclosures(db, and(or(isBenefitTitle(), inArray(disclosures.tdnetId, watched)),
      or(and(gte(disclosures.pubdate, since), isNull(yutaiDisclosureReviews.tdnetId)), lte(yutaiDisclosureReviews.recheckOn, asOf)))),
    ...await loadUntitledDisclosures(db, targets, since),
  ];
  const byStock = new Map<number, typeof found>();
  for (const row of found) {
    if (codes !== undefined && !codes.includes(row.stockCode)) continue;
    byStock.set(row.stockId, [...(byStock.get(row.stockId) ?? []), row]);
  }
  const stockIds = [...byStock.keys()];
  const benefits = await loadBenefits(db, stockIds);
  const related = await loadTitles(db, stockIds, since, and(not(isBenefitTitle()), isRelatedTitle()));
  const tasks: DisclosureTask[] = [], missingText: { stockCode: string; tdnetId: string; title: string }[] = [];
  for (const [stockId, own] of [...byStock].sort((a, b) => a[1][0].stockCode.localeCompare(b[1][0].stockCode))) {
    own.sort((a, b) => a.pubdate.getTime() - b.pubdate.getTime() || a.tdnetId.localeCompare(b.tdnetId));
    const withoutText = own.filter((d) => d.text === null || d.text.trim() === "");
    if (withoutText.length > 0) {
      missingText.push(...withoutText.map((d) => ({ stockCode: d.stockCode, tdnetId: d.tdnetId, title: d.title })));
      continue;
    }
    const body = {
      stockCode: own[0].stockCode,
      disclosures: own.map((d) => {
        const documentUrl = jpxPdfUrl(d.companyCode, d.documentUrl);
        if (documentUrl === null) throw new Error(`開示 ${d.tdnetId} の原本 PDF の場所が確定しません`);
        const text = d.text!;
        return { tdnetId: d.tdnetId, title: d.title, publishedAt: d.pubdate.toISOString(), documentUrl, textSha256: sha256(text), text };
      }),
      rows: taskRows(benefits, stockId),
    };
    tasks.push(DisclosureTask.parse({ taskId: disclosureTaskId(body), contractVersion: DISCLOSURE_CONTRACT_VERSION, asOf, since: since.toISOString(), stockId, stockName: own[0].stockName, ...body,
      previousText: null, related: related.filter((r) => r.stockId === stockId).map((r) => ({ publishedAt: r.pubdate.toISOString(), title: r.title })) }));
  }
  return { tasks, missingText };
}

/**
 * 有価証券報告書の「株主に対する特典」を、会社ごとの作業にする。決算期末より後の優待の発表は、
 * 報告書より新しいことがあるので題名を添える。まだ読んでいない適時開示がある会社は、そちらを
 * 先に読むため書き出さず、`unread` に並べる。
 */
export async function loadAnnualReportTasks(
  db: YutaiFullImportDb,
  reports: readonly AnnualReport[],
  asOf: string,
  codes?: readonly string[],
): Promise<{ tasks: DisclosureTask[]; unread: string[] }> {
  const read = new Set((await db.select({ id: yutaiDisclosureReviews.tdnetId }).from(yutaiDisclosureReviews)).map((r) => r.id));
  const selected = selectAnnualReports(reports, read, codes);
  const pending = await loadDisclosureTasks(db, asOf, selected.map((r) => r.stockCode));
  const unreadCodes = new Set([...pending.tasks, ...pending.missingText].map((t) => t.stockCode));
  const known = [];
  for (const own of chunks(selected.map((r) => r.stockCode))) {
    known.push(...await db.select({ id: stocks.id, code: stocks.code, name: stocks.name }).from(stocks).where(and(activeEquityCondition(), inArray(stocks.code, own))));
  }
  const stockIds = known.map((s) => s.id), benefits = await loadBenefits(db, stockIds);
  const oldest = selected.map((r) => r.periodEnd).sort()[0];
  const titles = oldest === undefined ? [] : await loadTitles(db, stockIds, startOfJapanDate(oldest), or(isBenefitTitle(), isRelatedTitle()));
  const tasks: DisclosureTask[] = [];
  for (const report of [...selected].sort((a, b) => a.stockCode.localeCompare(b.stockCode))) {
    if (unreadCodes.has(report.stockCode)) continue;
    const stock = known.find((s) => s.code === report.stockCode);
    if (stock === undefined) throw new Error(`${report.stockCode}: 上場中の普通株ではありません。有価証券報告書の書き出しからやり直してください`);
    const since = startOfJapanDate(report.periodEnd);
    const body = {
      stockCode: report.stockCode,
      disclosures: [{ tdnetId: report.docId, title: `有価証券報告書（${report.periodEnd} 期）の「株主に対する特典」`, publishedAt: report.submittedAt,
        documentUrl: edinetDocumentUrl(report.docId), textSha256: sha256(report.text), text: report.text }],
      rows: taskRows(benefits, stock.id),
    };
    tasks.push(DisclosureTask.parse({ taskId: disclosureTaskId(body), contractVersion: DISCLOSURE_CONTRACT_VERSION, asOf, since: since.toISOString(), stockId: stock.id, stockName: stock.name, ...body,
      previousText: report.previousText, related: titles.filter((r) => r.stockId === stock.id && r.pubdate >= since).map((r) => ({ publishedAt: r.pubdate.toISOString(), title: r.title })) }));
  }
  return { tasks, unread: [...unreadCodes].sort() };
}

/** 読み手が開く 1 社分の文書。 */
export function renderTaskForReading(task: DisclosureTask): string {
  const rows = task.rows.length === 0 ? "(いまは優待の行がありません)" : task.rows.map((r) =>
    `- id ${r.id} | ${r.genre} | ${r.minShares}株 | ${r.recordMonth}月${r.recordDate === null ? "" : ` (${r.recordDate} の1回限り)`} | 額 ${r.estimatedValue ?? "未確定"} | 要約: ${r.shortSummary ?? "なし"}\n  掲載文: ${r.description.replace(/\s*\n\s*/g, " / ")}`).join("\n");
  const related = task.related.length === 0 ? "(なし)" : task.related.map((r) => `- ${japanDate(new Date(r.publishedAt))} ${r.title}`).join("\n");
  const texts = task.disclosures.map((d) => {
    const annual = isAnnualReportId(d.tdnetId), untitled = !annual && !mentionsBenefit(d.title), text = untitled ? benefitPassages(d.text) : d.text;
    return `## ${annual ? "有価証券報告書" : "開示"} ${d.tdnetId} (${japanDate(new Date(d.publishedAt))} ${annual ? "提出" : "公表"})\n${d.title}\n`
      + (untitled ? `(題名に「優待」が無い開示。${text === d.text ? "全文" : "優待に触れている箇所とその前後だけ"})\n` : "") + `\n${text.replace(/\n{3,}/g, "\n\n")}`;
  }).concat(task.previousText === null ? [] : [`## 1 期前の有価証券報告書の同じ欄 (比べるためだけ。引用しない)\n\n${task.previousText}`]).join("\n\n");
  return `# ${task.stockCode} ${task.stockName}\n\ntaskId: ${task.taskId}\ncontractVersion: ${task.contractVersion}\n作業日: ${task.asOf}\n\n## いまの優待の行\n${rows}\n\n## 時期や条件に関わる、ほかの開示の題名\n${related}\n\n${texts}\n`;
}

/** 1 社分の書き込み。先頭で更新前と 1 列でも違えば全体を取り消す。 */
export function buildDisclosureBatch(
  db: YutaiFullImportDb,
  plan: DisclosurePlan,
  preimage: StockPreimage,
  genreIds: ReadonlyMap<string, number>,
): D1BatchStatement[] {
  const now = sql`(unixepoch())`;
  const builders: Parameters<typeof toD1BatchStatements>[0] = chunks(plan.removeIds).map((ids) =>
    db.delete(yutaiBenefits).where(and(eq(yutaiBenefits.stockId, plan.stockId), inArray(yutaiBenefits.id, ids))));
  for (const f of plan.finish) {
    builders.push(db.update(yutaiBenefits).set({ recordDate: f.recordDate, updatedAt: now })
      .where(and(eq(yutaiBenefits.stockId, plan.stockId), eq(yutaiBenefits.id, f.id))));
  }
  for (const { id, minShares } of plan.rescale) {
    builders.push(db.update(yutaiBenefits).set({ minShares, updatedAt: now }).where(and(eq(yutaiBenefits.stockId, plan.stockId), eq(yutaiBenefits.id, id))));
  }
  for (const row of plan.inserts) {
    builders.push(db.insert(yutaiBenefits).values({ stockId: plan.stockId, genreId: genreIdOf(genreIds, row.genre), description: row.description, shortSummary: row.shortSummary,
      publicFacts: row.publicFacts, minShares: row.minShares, recordMonth: row.recordMonth, recordDate: row.recordDate,
      estimatedValue: row.estimatedValue, estimateValueSource: row.estimatedValue === null ? null : "company" }));
  }
  const hasRows = sql`EXISTS (SELECT 1 FROM ${yutaiBenefits} WHERE ${yutaiBenefits.stockId} = ${plan.stockId})`;
  builders.push(db.update(stocks).set({ isYutai: hasRows, updatedAt: now }).where(and(eq(stocks.id, plan.stockId), sql`${stocks.isYutai} <> (${hasRows})`)));
  for (const review of plan.reviews) {
    const { tdnetId, ...values } = review;
    const row = { ...values, stockId: plan.stockId, contractVersion: DISCLOSURE_CONTRACT_VERSION };
    builders.push(db.insert(yutaiDisclosureReviews).values({ tdnetId, ...row })
      .onConflictDoUpdate({ target: yutaiDisclosureReviews.tdnetId, set: { ...row, reviewedAt: now } }));
  }
  return [buildStockPreflightStatement(preimage), ...toD1BatchStatements(builders)];
}

/** 反映後の行が計画どおりか。残した行は 1 列も変わらず、足した行以外は増えていないことを確かめる。 */
export function assertDisclosurePost(plans: readonly DisclosurePlan[], before: readonly BenefitRecord[], after: readonly BenefitRecord[]): void {
  for (const plan of plans) {
    const removed = new Set(plan.removeIds);
    const changed = new Map<number, Partial<BenefitRecord>>([...plan.finish.map((f) => [f.id, { recordDate: f.recordDate }] as const), ...plan.rescale.map((r) => [r.id, { minShares: r.minShares }] as const)]);
    const kept = before.filter((r) => r.stockId === plan.stockId && !removed.has(r.id));
    const current = after.filter((r) => r.stockId === plan.stockId);
    for (const row of kept) {
      const now = current.find((r) => r.id === row.id);
      const expected = changed.has(row.id) ? { ...row, ...changed.get(row.id), updatedAt: now?.updatedAt } : row;
      if (now === undefined || !isDeepStrictEqual(now, expected)) throw new Error(`${plan.stockCode}: 残すはずの行 ${row.id} が変わっています`);
    }
    const keptIds = new Set(kept.map((r) => r.id));
    const shape = (r: Pick<BenefitRecord, "genre" | "minShares" | "recordMonth" | "recordDate" | "description" | "shortSummary" | "estimatedValue" | "publicFacts">) =>
      JSON.stringify([r.genre, r.minShares, r.recordMonth, r.recordDate, r.description, r.shortSummary, r.estimatedValue, r.publicFacts]);
    const added = current.filter((r) => !keptIds.has(r.id)).map(shape).sort();
    if (!isDeepStrictEqual(added, plan.inserts.map(shape).sort())) throw new Error(`${plan.stockCode}: 足した行が計画と一致しません`);
  }
}

/** 作業と結果を読み、全社を検証する。結果が無い会社は未処理のまま残す。 */
export function planAll(dir: string, asOf: string, codes?: readonly string[]) {
  const tasks = readFileSync(join(dir, "tasks.jsonl"), "utf8").split("\n").filter((line) => line !== "").map((line) => DisclosureTask.parse(JSON.parse(line)))
    .filter((task) => codes === undefined || codes.includes(task.stockCode));
  const plans: { task: DisclosureTask; plan: DisclosurePlan }[] = [], rejected: { stockCode: string; errors: string[] }[] = [], unanswered: string[] = [];
  for (const task of tasks) {
    const path = join(dir, "results", `${task.stockCode}.json`);
    if (!existsSync(path)) { unanswered.push(task.stockCode); continue; }
    let parsed;
    try { parsed = DisclosureResult.safeParse(JSON.parse(readFileSync(path, "utf8"))); }
    catch (error) { rejected.push({ stockCode: task.stockCode, errors: [`JSON として読めません: ${error instanceof Error ? error.message : String(error)}`] }); continue; }
    if (!parsed.success) { rejected.push({ stockCode: task.stockCode, errors: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }); continue; }
    const outcome = planDisclosureUpdate(task, parsed.data, asOf);
    if (outcome.ok) plans.push({ task, plan: outcome.plan });
    else rejected.push({ stockCode: task.stockCode, errors: outcome.errors });
  }
  return { tasks, plans, rejected, unanswered };
}

/** 検証の結果を表示する。 */
function report({ plans, rejected, unanswered }: ReturnType<typeof planAll>): void {
  for (const { plan } of plans) {
    const outcomes = plan.reviews.map((r) => `${r.outcome}${r.recheckOn === null ? "" : `(${r.recheckOn}に再確認)`}`).join(", ");
    console.info(`OK ${plan.stockCode} 追加${plan.inserts.length} 終了${plan.finish.length} 削除${plan.removeIds.length} 株数の読み替え${plan.rescale.length} [${outcomes}]`);
    for (const note of plan.notes) console.info(`   要確認: ${note}`);
  }
  for (const r of rejected) console.info(`NG ${r.stockCode}\n${r.errors.map((e) => `   ${e}`).join("\n")}`);
  const sum = (pick: (plan: DisclosurePlan) => number) => plans.reduce((n, { plan }) => n + pick(plan), 0);
  console.info(`合格 ${plans.length}社 / 不合格 ${rejected.length}社 / 結果なし ${unanswered.length}社 | 追加 ${sum((p) => p.inserts.length)}行 終了 ${sum((p) => p.finish.length)}行 削除 ${sum((p) => p.removeIds.length)}行 株数の読み替え ${sum((p) => p.rescale.length)}行`);
}

/** 作業場所に写しておく有価証券報告書。反映の直前に、同じ資料から作業を作り直して比べる。 */
const reportsIn = (dir: string) => join(dir, "reports.jsonl");

/** 書き出したときと同じ範囲で、いまの作業を作り直す。 */
export async function reloadTasks(db: YutaiFullImportDb, dir: string, tasks: readonly DisclosureTask[], asOf: string): Promise<DisclosureTask[]> {
  const codes = tasks.map((t) => t.stockCode), path = reportsIn(dir);
  if (existsSync(path)) return (await loadAnnualReportTasks(db, parseAnnualReports(readFileSync(path, "utf8")), asOf, codes)).tasks;
  return (await loadDisclosureTasks(db, asOf, codes, tasksSince(tasks))).tasks;
}

/** 計画を本番へ反映する。手順は `benefit-publishing.ts` のとおり。 */
async function execute(dir: string, planned: ReturnType<typeof planAll>, asOf: string): Promise<void> {
  const db = createD1HttpDb(schema), tasks = planned.plans.map((p) => p.task), stockIds = tasks.map((t) => t.stockId);
  const plans = planned.plans.map((p) => p.plan), before = await loadBenefits(db, stockIds);
  await publishBenefitChanges(db, {
    kind: "disclosure-update-v1", archiveKey: "yutai-disclosure",
    source: existsSync(reportsIn(dir)) ? "有価証券報告書の「株主に対する特典」を読んだ優待の更新" : "TDnet 適時開示の本文を読んだ優待の更新",
    contractVersion: DISCLOSURE_CONTRACT_VERSION, dir, asOf, stockIds, input: { asOf, tasks, plans, before },
    assertUnchanged: async () => {
      const ids = new Map((await reloadTasks(db, dir, tasks, asOf)).map((t) => [t.stockCode, t.taskId]));
      const changed = tasks.filter((t) => ids.get(t.stockCode) !== t.taskId).map((t) => t.stockCode);
      if (changed.length > 0) throw new Error(`読んだ後に開示か今の行が変わりました。tasks からやり直してください: ${changed.join(", ")}`);
    },
    buildBatches: async (preimages) => {
      const genreIds = await loadGenreIds(db);
      return plans.map((plan) => ({ stockId: plan.stockId, statements: buildDisclosureBatch(db, plan, preimages.get(plan.stockId)!, genreIds) }));
    },
    assertPost: (after) => assertDisclosurePost(plans, before, after),
    counts: { inserted: plans.reduce((n, p) => n + p.inserts.length, 0), removed: plans.reduce((n, p) => n + p.removeIds.length, 0), rescaled: plans.reduce((n, p) => n + p.rescale.length, 0) },
  });
}

async function main(argv: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, strict: true,
    options: { dir: { type: "string" }, codes: { type: "string" }, since: { type: "string" }, reports: { type: "string" }, execute: { type: "boolean", default: false } } });
  const [command] = positionals;
  if (positionals.length !== 1 || !["tasks", "check", "apply"].includes(command) || values.dir === undefined
    || (values.execute && command !== "apply") || ((values.since !== undefined || values.reports !== undefined) && command !== "tasks")
    || (values.since !== undefined && values.reports !== undefined)) {
    throw new Error("使い方: yutai:disclosure <tasks|check|apply> --dir <非公開の作業場所> [--codes 1111,2222] [--since 2026-08-01 か --reports <reports.jsonl> (tasks だけ)] [--execute (apply だけ)]");
  }
  const dir = resolve(values.dir), codes = values.codes === undefined ? undefined : values.codes.split(",");
  assertNotCommittable(join(dir, "tasks.jsonl"));
  const today = japanDate(new Date());
  if (command === "tasks") {
    if (existsSync(join(dir, "tasks.jsonl"))) throw new Error("この場所には作業があります。別の場所を指定してください");
    const db = createD1HttpDb(schema), reports = values.reports === undefined ? undefined : parseAnnualReports(readFileSync(resolve(values.reports), "utf8"));
    const { tasks, blocked, blockedLabel } = reports === undefined
      ? await loadDisclosureTasks(db, today, codes, parseSince(values.since, codes)).then((r) => ({ tasks: r.tasks, blockedLabel: "本文がまだ無い開示",
        blocked: r.missingText.map((m) => `${m.stockCode} ${m.tdnetId} ${m.title}`) }))
      : await loadAnnualReportTasks(db, reports, today, codes).then((r) => ({ tasks: r.tasks, blockedLabel: "先に適時開示を読む会社", blocked: r.unread }));
    mkdirSync(join(dir, "read"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "results"), { recursive: true, mode: 0o700 });
    for (const task of tasks) writeFileSync(join(dir, "read", `${task.stockCode}.md`), renderTaskForReading(task), { mode: 0o600 });
    const toJsonl = (values: readonly unknown[]) => values.map((v) => `${JSON.stringify(v)}\n`).join("");
    writeFileSync(join(dir, "tasks.jsonl"), toJsonl(tasks), { mode: 0o600 });
    if (reports !== undefined) writeFileSync(reportsIn(dir), toJsonl(reports.filter((r) => tasks.some((t) => t.stockCode === r.stockCode))), { mode: 0o600 });
    console.info(`読む会社 ${tasks.length}社 / 資料 ${tasks.reduce((n, t) => n + t.disclosures.length, 0)}件 / ${blockedLabel} ${blocked.length}件`);
    for (const line of blocked) console.info(`  ${blockedLabel}: ${line}`);
    return;
  }
  const planned = planAll(dir, today, codes);
  report(planned);
  if (planned.rejected.length > 0) { process.exitCode = 1; return; }
  if (command === "apply" && values.execute) await execute(dir, planned, today);
  else if (command === "apply") console.info("計画だけを表示しました。反映するには --execute を付けてください。");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
