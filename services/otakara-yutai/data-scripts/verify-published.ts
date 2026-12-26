/**
 * 反映のあとに、公開している銘柄ページと内部API (jss-api) が、保存した優待の行と同じ内容を返すかを
 * 全社確かめる CLI。読むだけで、何も書かない。
 *
 *   pnpm yutai:verify --site <002 の公開URL> [--codes 1111,2222]
 *   pnpm yutai:verify --site <002 の公開URL> --api <内部APIの優待のURL> --api-key-file <鍵だけを書いたファイル>
 *
 * 内部API は別の Worker で、マージしても配備されない。`src/public-facts.ts` の形を変えたまま配備を忘れると、
 * 新しい形で書いた会社の応答だけが HTTP 500 になり、公開面を見ても気づけない。
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { and, eq, exists, inArray } from "drizzle-orm";
import { z } from "zod";
import { createD1HttpDb } from "../../../src/shared/db/d1-http-client.js";
import { publicSummary, summaryHtml } from "../app.js";
import * as schema from "../src/db/schema.js";
import { stocks, yutaiBenefits } from "../src/db/schema.js";
import { loadBenefits, type BenefitRecord } from "./benefit-publishing.js";

/** 同時に確かめる会社の数。 */
const CONCURRENCY = 5;
const TIMEOUT_MS = 30_000;

/** 受け取った応答。通信そのものが失敗したときは `status` を null にして、理由を `body` に入れる。 */
export type Fetched = { status: number | null; body: string };
/** 1社ぶんの、保存した行と応答。`api` は内部API を確かめないとき null。 */
export type PublishedStock = { code: string; rows: readonly Pick<BenefitRecord, "id" | "shortSummary">[]; page: Fetched; api: Fetched | null };

const ApiBenefits = z.object({ data: z.array(z.unknown()) });

const failure = (where: string, { status, body }: Fetched): string => (status === null ? `${where}を読めません: ${body}` : `${where}が HTTP ${status}`);

/** 応答の JSON から優待の件数を読む。形が違えば null。 */
function countApiBenefits(body: string): number | null {
  let json: unknown;
  try { json = JSON.parse(body); } catch { return null; }
  const parsed = ApiBenefits.safeParse(json);
  return parsed.success ? parsed.data.data.length : null;
}

/** 銘柄ページと内部API が保存した行どおりかを比べ、違いを1件ずつ返す。 */
export function findProblems({ code, rows, page, api }: PublishedStock): string[] {
  const problems: string[] = [];
  if (page.status !== 200) problems.push(failure("銘柄ページ", page));
  else for (const row of rows) {
    const summary = publicSummary(row);
    if (summary !== "" && !page.body.includes(summaryHtml(summary))) problems.push(`銘柄ページに説明文がありません (行 ${row.id})`);
  }
  if (api !== null) {
    const count = api.status === 200 ? countApiBenefits(api.body) : undefined;
    if (count === undefined) problems.push(failure("内部API", api));
    else if (count === null) problems.push("内部API の応答の形が違います");
    else if (count !== rows.length) problems.push(`内部API の優待が ${count}行 (保存は ${rows.length}行)`);
  }
  return problems.map((problem) => `${code} ${problem}`);
}

/** コマンドの引数。内部API の URL と鍵は、片方だけでは使えない。 */
export function parseOptions(argv: readonly string[]): { site: string; codes: string[] | undefined; api: { url: string; keyFile: string } | null } {
  const { values } = parseArgs({ args: [...argv], strict: true,
    options: { site: { type: "string" }, api: { type: "string" }, "api-key-file": { type: "string" }, codes: { type: "string" } } });
  const { site, api, "api-key-file": keyFile } = values;
  if (site === undefined || (api === undefined) !== (keyFile === undefined)) {
    throw new Error("使い方: yutai:verify --site <002 の公開URL> [--api <内部APIの優待のURL> --api-key-file <鍵のファイル>] [--codes 1111,2222]");
  }
  const trimmed = (url: string) => url.replace(/\/+$/, "");
  return { site: trimmed(site), codes: values.codes?.split(","), api: api === undefined || keyFile === undefined ? null : { url: trimmed(api), keyFile } };
}

/** 1つの URL を読む。失敗も、確かめた結果の1つとして返す。 */
async function read(url: string, headers: Record<string, string> = {}): Promise<Fetched> {
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { status: response.status, body: await response.text() };
  } catch (error) {
    return { status: null, body: error instanceof Error ? error.message : String(error) };
  }
}

async function main(argv: readonly string[]): Promise<void> {
  const { site, codes, api } = parseOptions(argv), db = createD1HttpDb(schema);
  const key = api === null ? null : readFileSync(resolve(api.keyFile), "utf8").trim();
  const targets = await db.select({ id: stocks.id, code: stocks.code }).from(stocks)
    .where(and(exists(db.select({ id: yutaiBenefits.id }).from(yutaiBenefits).where(eq(yutaiBenefits.stockId, stocks.id))),
      codes === undefined ? undefined : inArray(stocks.code, codes)));
  const missing = codes?.filter((code) => !targets.some((t) => t.code === code)) ?? [];
  if (missing.length > 0) throw new Error(`優待の行がある銘柄ではありません: ${missing.join(", ")}`);
  const benefits = await loadBenefits(db, targets.map((t) => t.id));
  const queue = [...targets], problems: string[] = [];
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (let stock = queue.shift(); stock !== undefined; stock = queue.shift()) {
      const { id, code } = stock, rows = benefits.filter((row) => row.stockId === id);
      const page = await read(`${site}/stocks/${code}`);
      problems.push(...findProblems({ code, rows, page, api: api === null || key === null ? null : await read(`${api.url}/${code}`, { "X-API-Key": key }) }));
    }
  }));
  for (const problem of problems.sort()) console.info(problem);
  console.info(`確かめた会社 ${targets.length}社 / 銘柄ページ${api === null ? "だけ (内部API は確かめていません)" : "と内部API"} / 違い ${problems.length}件`);
  if (problems.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
