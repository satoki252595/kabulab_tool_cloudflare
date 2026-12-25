/**
 * 会社の適時開示から株主優待を直近化する CLI。検証の規則は `disclosure-update.ts`、
 * 読み手への仕様は `docs/disclosure-update-task.md`。
 *
 *   pnpm yutai:disclosure tasks --dir <非公開の作業場所> [--codes 1111,2222]
 *   pnpm yutai:disclosure check --dir <同じ場所> [--codes ...]     # 通信しない
 *   pnpm yutai:disclosure apply --dir <同じ場所> [--codes ...] [--execute]
 *
 * - `tasks`  まだ読んでいない開示と、確認し直す日が来た開示を 1 社 1 行で書き出す (D1 は読むだけ)。
 *            本文が未保存の開示がある会社は、読み落としを防ぐため書き出さず一覧にする。
 * - `check`  結果 `results/<コード>.json` を検証する。
 * - `apply`  書き込みの計画を出す。`--execute` で、原本と更新前を Notion に保管してから 1 社ずつ
 *            原子的に反映する。反映後は `pnpm sync:monthly:core` で利回り・権利月・分野を作り直す。
 *
 * 作業場所には掲載サイトの文が入るので、コミットされ得る場所は拒む (`private-path.ts`)。
 */
import "dotenv/config";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { and, eq, gte, inArray, isNull, like, lte, notLike, or, sql } from "drizzle-orm";
import { activeEquityCondition } from "../../../src/shared/db/active-equity.js";
import { createD1HttpBatchSender, createD1HttpDb, toD1BatchStatements, type D1BatchStatement } from "../../../src/shared/db/d1-http-client.js";
import { recordPrimaryData, verifyArchivedAttachments } from "../../../src/shared/notion-archive/index.js";
import { currentPublishingWriter, publishingReadOnly, withSharedPublishingWriter } from "../../../scripts/mechanical-publishing/shared-writer.js";
import { disclosures, disclosureTexts } from "../../ir-catalog/src/db/schema.js";
import { jpxPdfUrl } from "../../ir-catalog/src/services/official-pdf.js";
import * as schema from "../src/db/schema.js";
import { stocks, yutaiBenefits, yutaiDisclosureReviews, yutaiGenres } from "../src/db/schema.js";
import { disclosureBaseline, japanDate } from "../src/disclosure-review.js";
import { applyAtomicBatches, buildStockPreflightStatement, snapshotStockPreimages, type StockPreimage } from "./atomic-apply.js";
import { DISCLOSURE_CONTRACT_VERSION, DisclosureResult, DisclosureTask, disclosureTaskId, planDisclosureUpdate, type DisclosurePlan } from "./disclosure-update.js";
import { assertNotCommittable } from "./private-path.js";
import { fetchYieldInputs } from "./recompute-yields.js";
import type { YutaiFullImportDb } from "./yutai-full-import.js";

/** D1 の bind 上限 (100/文) に収める IN リストの長さ。 */
const ID_CHUNK = 80;

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const chunks = <T>(values: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(values.length / ID_CHUNK) }, (_, i) => values.slice(i * ID_CHUNK, (i + 1) * ID_CHUNK));

/** 優待以外で、適用の時期や条件に関わる開示。 */
const RELATED_TITLES = ["公開買付", "上場廃止", "株式併合", "株式分割", "株式の分割", "株式交換", "株式移転", "合併", "決算期"];

/** 対象の銘柄の、今の優待行 (全列)。反映の前後の比較にも使う。 */
export async function loadBenefits(db: YutaiFullImportDb, stockIds: readonly number[]) {
  const rows = [];
  for (const ids of chunks(stockIds)) {
    rows.push(...await db.select({ row: yutaiBenefits, genre: yutaiGenres.slug }).from(yutaiBenefits)
      .innerJoin(yutaiGenres, eq(yutaiGenres.id, yutaiBenefits.genreId)).where(inArray(yutaiBenefits.stockId, ids)));
  }
  return rows.map(({ row, genre }) => ({ ...row, genre })).sort((a, b) => a.id - b.id);
}

/** まだ読んでいない優待の開示を、会社ごとの作業にする。 */
export async function loadDisclosureTasks(
  db: YutaiFullImportDb,
  asOf: string,
  codes?: readonly string[],
): Promise<{ tasks: DisclosureTask[]; missingText: { stockCode: string; tdnetId: string; title: string }[] }> {
  const found = await db.select({
    stockId: stocks.id, stockCode: stocks.code, stockName: stocks.name, tdnetId: disclosures.tdnetId, companyCode: disclosures.companyCode,
    title: disclosures.title, pubdate: disclosures.pubdate, documentUrl: disclosures.documentUrl, text: disclosureTexts.text,
  }).from(disclosures)
    .innerJoin(stocks, eq(stocks.id, disclosures.stockId))
    .leftJoin(disclosureTexts, eq(disclosureTexts.disclosureId, disclosures.id))
    .leftJoin(yutaiDisclosureReviews, eq(yutaiDisclosureReviews.tdnetId, disclosures.tdnetId))
    .where(and(activeEquityCondition(), gte(disclosures.pubdate, disclosureBaseline()), like(disclosures.title, "%優待%"),
      or(isNull(yutaiDisclosureReviews.tdnetId), lte(yutaiDisclosureReviews.recheckOn, asOf))));
  const byStock = new Map<number, typeof found>();
  for (const row of found) {
    if (codes !== undefined && !codes.includes(row.stockCode)) continue;
    byStock.set(row.stockId, [...(byStock.get(row.stockId) ?? []), row]);
  }
  const stockIds = [...byStock.keys()];
  const benefits = await loadBenefits(db, stockIds);
  const related = [];
  for (const ids of chunks(stockIds)) {
    related.push(...await db.select({ stockId: disclosures.stockId, title: disclosures.title, pubdate: disclosures.pubdate }).from(disclosures)
      .where(and(inArray(disclosures.stockId, ids), gte(disclosures.pubdate, disclosureBaseline()), notLike(disclosures.title, "%優待%"),
        or(...RELATED_TITLES.map((word) => like(disclosures.title, `%${word}%`))))));
  }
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
      rows: benefits.filter((b) => b.stockId === stockId).map((b) => ({ id: b.id, genre: b.genre, minShares: b.minShares, recordMonth: b.recordMonth,
        recordDate: b.recordDate, description: b.description, shortSummary: b.shortSummary, estimatedValue: b.estimatedValue })),
    };
    tasks.push(DisclosureTask.parse({ taskId: disclosureTaskId(body), contractVersion: DISCLOSURE_CONTRACT_VERSION, asOf, stockId, stockName: own[0].stockName, ...body,
      related: related.filter((r) => r.stockId === stockId).sort((a, b) => a.pubdate.getTime() - b.pubdate.getTime())
        .map((r) => ({ publishedAt: r.pubdate.toISOString(), title: r.title })) }));
  }
  return { tasks, missingText };
}

/** 読み手が開く 1 社分の文書。 */
export function renderTaskForReading(task: DisclosureTask): string {
  const rows = task.rows.length === 0 ? "(いまは優待の行がありません)" : task.rows.map((r) =>
    `- id ${r.id} | ${r.genre} | ${r.minShares}株 | ${r.recordMonth}月${r.recordDate === null ? "" : ` (${r.recordDate} の1回限り)`} | 額 ${r.estimatedValue ?? "未確定"} | 要約: ${r.shortSummary ?? "なし"}\n  掲載文: ${r.description.replace(/\s*\n\s*/g, " / ")}`).join("\n");
  const related = task.related.length === 0 ? "(なし)" : task.related.map((r) => `- ${japanDate(new Date(r.publishedAt))} ${r.title}`).join("\n");
  const texts = task.disclosures.map((d) => `## 開示 ${d.tdnetId} (${japanDate(new Date(d.publishedAt))} 公表)\n${d.title}\n\n${d.text.replace(/\n{3,}/g, "\n\n")}`).join("\n\n");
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
  for (const row of plan.inserts) {
    const genreId = genreIds.get(row.genre);
    if (genreId === undefined) throw new Error(`分野 ${row.genre} が D1 にありません`);
    builders.push(db.insert(yutaiBenefits).values({ stockId: plan.stockId, genreId, description: row.description, shortSummary: row.shortSummary,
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

type BenefitRecord = Awaited<ReturnType<typeof loadBenefits>>[number];

/** 反映後の行が計画どおりか。残した行は 1 列も変わらず、足した行以外は増えていないことを確かめる。 */
export function assertDisclosurePost(plans: readonly DisclosurePlan[], before: readonly BenefitRecord[], after: readonly BenefitRecord[]): void {
  for (const plan of plans) {
    const removed = new Set(plan.removeIds), finish = new Map(plan.finish.map((f) => [f.id, f.recordDate]));
    const kept = before.filter((r) => r.stockId === plan.stockId && !removed.has(r.id));
    const current = after.filter((r) => r.stockId === plan.stockId);
    for (const row of kept) {
      const now = current.find((r) => r.id === row.id);
      const expected = finish.has(row.id) ? { ...row, recordDate: finish.get(row.id)!, updatedAt: now?.updatedAt } : row;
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
    console.info(`OK ${plan.stockCode} 追加${plan.inserts.length} 終了${plan.finish.length} 削除${plan.removeIds.length} [${outcomes}]`);
    for (const note of plan.notes) console.info(`   要確認: ${note}`);
  }
  for (const r of rejected) console.info(`NG ${r.stockCode}\n${r.errors.map((e) => `   ${e}`).join("\n")}`);
  const sum = (pick: (plan: DisclosurePlan) => number) => plans.reduce((n, { plan }) => n + pick(plan), 0);
  console.info(`合格 ${plans.length}社 / 不合格 ${rejected.length}社 / 結果なし ${unanswered.length}社 | 追加 ${sum((p) => p.inserts.length)}行 終了 ${sum((p) => p.finish.length)}行 削除 ${sum((p) => p.removeIds.length)}行`);
}

/** 実体を Notion に保管し、読み戻して一致を確かめる。 */
async function archive(runId: string, phase: "input" | "post", value: unknown): Promise<string> {
  const json = JSON.stringify(value), bytes = Uint8Array.from(gzipSync(json)), key = `yutai-disclosure-${runId}-${phase}`;
  const files = [{ filename: `${key}.json.gz`, bytes, contentType: "application/gzip" }];
  const saved = await recordPrimaryData({ service: "otakara-yutai", key, source: `TDnet 適時開示の本文を読んだ優待の更新 (${phase})`,
    metadata: { runId, phase, contractVersion: DISCLOSURE_CONTRACT_VERSION, jsonSha256: sha256(json) }, files, force: false });
  if (saved.outcome !== "recorded" || saved.fileTooLarge) throw new Error("更新の原本が Notion に新しく保管できなかったため止めます");
  await verifyArchivedAttachments(saved.pageId, files, "適時開示からの優待更新");
  return saved.pageId;
}

/** 計画を本番へ反映する。応答が不明なときは共有 writer を開けたまま止め、自動では再送しない。 */
async function execute(dir: string, planned: ReturnType<typeof planAll>, asOf: string): Promise<void> {
  const db = createD1HttpDb(schema), codes = planned.plans.map((p) => p.task.stockCode), stockIds = planned.plans.map((p) => p.task.stockId);
  const plans = planned.plans.map((p) => p.plan);
  const assertUnchanged = async () => {
    const current = await loadDisclosureTasks(db, asOf, codes);
    const ids = new Map(current.tasks.map((t) => [t.stockCode, t.taskId]));
    const changed = planned.plans.filter((p) => ids.get(p.task.stockCode) !== p.task.taskId).map((p) => p.task.stockCode);
    if (changed.length > 0) throw new Error(`読んだ後に開示か今の行が変わりました。tasks からやり直してください: ${changed.join(", ")}`);
  };
  await assertUnchanged();
  const before = await loadBenefits(db, stockIds);
  const input = { asOf, tasks: planned.plans.map((p) => p.task), plans, before }, runId = `${asOf}-${sha256(JSON.stringify(input)).slice(0, 12)}`;
  const saveLocal = (name: string, value: unknown) => {
    mkdirSync(join(dir, "applied", runId), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "applied", runId, name), `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
  };
  saveLocal("input.json", input);
  const inputPageId = await archive(runId, "input", input);
  console.info(`原本と更新前を保管しました: ${inputPageId}`);
  await withSharedPublishingWriter(async () => {
    const writer = currentPublishingWriter();
    if (writer === undefined) throw new Error("共有 writer がありません");
    const batches = await publishingReadOnly(async () => {
      await assertUnchanged();
      if (!isDeepStrictEqual(await loadBenefits(db, stockIds), before)) throw new Error("保管した更新前と今の行が違います");
      const genreIds = new Map((await db.select({ id: yutaiGenres.id, slug: yutaiGenres.slug }).from(yutaiGenres)).map((g) => [g.slug, g.id]));
      const preimages = snapshotStockPreimages(await fetchYieldInputs(db, stockIds), stockIds);
      return plans.map((plan) => ({ stockId: plan.stockId, statements: buildDisclosureBatch(db, plan, preimages.get(plan.stockId)!, genreIds) }));
    });
    const publication = await writer.reserve("yutai-source-import", { kind: "disclosure-update-v1", runId }, JSON.stringify({ runId, inputPageId, plans }));
    await applyAtomicBatches(createD1HttpBatchSender(), batches);
    const after = await publishingReadOnly(() => loadBenefits(db, stockIds));
    saveLocal("post.json", after);
    assertDisclosurePost(plans, before, after);
    const postPageId = await archive(runId, "post", after);
    await publication.complete({ inputPageId, postPageId, postSha256: sha256(JSON.stringify(after)), stocks: plans.length,
      inserted: plans.reduce((n, p) => n + p.inserts.length, 0), removed: plans.reduce((n, p) => n + p.removeIds.length, 0) });
  });
  console.info("反映しました。続けて pnpm sync:monthly:core で利回り・権利月・分野を作り直してください。");
}

async function main(argv: readonly string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, strict: true,
    options: { dir: { type: "string" }, codes: { type: "string" }, execute: { type: "boolean", default: false } } });
  const [command] = positionals;
  if (positionals.length !== 1 || !["tasks", "check", "apply"].includes(command) || values.dir === undefined || (values.execute && command !== "apply")) {
    throw new Error("使い方: yutai:disclosure <tasks|check|apply> --dir <非公開の作業場所> [--codes 1111,2222] [--execute (apply だけ)]");
  }
  const dir = resolve(values.dir), codes = values.codes === undefined ? undefined : values.codes.split(",");
  assertNotCommittable(join(dir, "tasks.jsonl"));
  const today = japanDate(new Date());
  if (command === "tasks") {
    if (existsSync(join(dir, "tasks.jsonl"))) throw new Error("この場所には作業があります。別の場所を指定してください");
    const { tasks, missingText } = await loadDisclosureTasks(createD1HttpDb(schema), today, codes);
    mkdirSync(join(dir, "read"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, "results"), { recursive: true, mode: 0o700 });
    for (const task of tasks) writeFileSync(join(dir, "read", `${task.stockCode}.md`), renderTaskForReading(task), { mode: 0o600 });
    writeFileSync(join(dir, "tasks.jsonl"), tasks.map((t) => `${JSON.stringify(t)}\n`).join(""), { mode: 0o600 });
    console.info(`読む会社 ${tasks.length}社 / 開示 ${tasks.reduce((n, t) => n + t.disclosures.length, 0)}件 / 本文がまだ無い開示 ${missingText.length}件`);
    for (const m of missingText) console.info(`  本文なし: ${m.stockCode} ${m.tdnetId} ${m.title}`);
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
