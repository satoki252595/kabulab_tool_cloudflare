/**
 * EDINET 時点発行済株式数 (PIT shares) の取込 CLI。既存 yuho-edinet には
 * 触らない別ジョブ (有報の受注/海外/本文取込とは独立)。
 *
 * modes:
 *   inspect        --date=YYYY-MM-DD --doc=S...   1通を取得・保管して要素を出す
 *   inspect-saved  --doc=S...                     保管済み type1 の要素を出す
 *   export-fixture --doc=S... --out=path.zip      保管済み type1 を fixture 化
 *   ingest-doc     --date=YYYY-MM-DD --doc=S...   1通を取得・保管・抽出・保存
 *   backfill-annual [--limit=N] [--code=XXXX] [--docs=S...,S...] [--min-period=YYYY-MM-DD] [--retry-held]
 *                  yuho_documents の有報を保管 ZIP から再解析 (新規源 GET なし)
 *   backfill-filings [--limit=N] [--code=XXXX] [--min-period=YYYY-MM-DD] [--retry-held]
 *                  jss_financials の EDINET 四半期/半期 doc を取得・保管・抽出
 *   catchup        [--days=3] [--limit=60]        直近日の一覧から新規分を取り込む
 *   compare        [--min-period=YYYY-MM-DD]      純利益÷EPS 代用値との誤差分布
 */
import "dotenv/config";
import { createHash } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { createD1HttpDb, assertD1SingleQueryResponse, d1HttpQueryUrl } from "../../src/shared/db/d1-http-client.js";
import { sharedEnv } from "../../src/shared/env.js";
import { notionEnv } from "../../src/shared/notion-archive/env.js";
import { loadIngestCodeToId } from "../../src/shared/db/active-equity.js";
import { stocks } from "../../src/shared/db/core-schema.js";
import * as yuhoSchema from "../../services/yuho-quant/src/db/schema.js";
import { yuhoDocuments } from "../../services/yuho-quant/src/db/schema.js";
import type { Database } from "../../services/yuho-quant/src/db/client.js";
import { yuhoEnv } from "../../services/yuho-quant/src/env.js";
import { captureListSnapshot } from "../../services/yuho-quant/src/services/edinet/list-snapshot.js";
import { downloadDocument, EdinetDocumentFetchError } from "../../services/yuho-quant/src/services/edinet/client.js";
import { recordEdinetZip, readLegacySavedEdinetZip, readSavedEdinetZip, checkDocsCustody, SavedEdinetZipIdentityMissingError, SavedEdinetZipMissingError } from "../../services/yuho-quant/src/services/edinet/archive.js";
import { edinetArchiveMetadata, edinetArchiveNativeMetadata } from "../../services/yuho-quant/src/services/edinet/archive-metadata.js";
import { resolveReportPeriodEnd, secCodeToTicker, type EdinetDoc } from "../../services/yuho-quant/src/services/edinet/types.js";
import { unzip } from "../../services/yuho-quant/src/services/edinet/zip.js";
import { parseSharesPit, type SharesPitIdentity } from "../../services/yuho-quant/src/services/edinet/shares-pit.js";
import { loadProcessedDocIds, storeSharesPitResult, deleteSharesDoc } from "../../services/yuho-quant/src/services/shares-store.js";
import { summarizeErrors, type ComparePair } from "../../services/yuho-quant/src/services/shares-compare.js";

const TARGET_DOC_TYPES = new Set(["120", "130", "140", "150", "160", "170"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function arg(args: readonly string[], key: string): string {
  const hit = args.filter((a) => a.startsWith(`--${key}=`));
  if (hit.length !== 1) throw new Error(`--${key}=... を1個指定してください`);
  return hit[0].slice(key.length + 3);
}
function optArg(args: readonly string[], key: string): string | undefined {
  const hit = args.filter((a) => a.startsWith(`--${key}=`));
  if (hit.length > 1) throw new Error(`--${key}=... は最大1個です`);
  return hit.length === 1 ? hit[0].slice(key.length + 3) : undefined;
}
function intArg(args: readonly string[], key: string, fallback: number): number {
  const raw = optArg(args, key);
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0) {
    throw new Error(`--${key} は正整数で指定してください`);
  }
  return Number(raw);
}

function minPeriodArg(args: readonly string[]): string | undefined {
  const raw = optArg(args, "min-period");
  if (raw !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new Error("--min-period は YYYY-MM-DD で指定してください");
  return raw;
}

function makeDb(): Database {
  return createD1HttpDb(yuhoSchema) as unknown as Database;
}

/** jss_financials 等 drizzle スキーマ外の表を読むための exact-SQL 読み (読取専用)。 */
async function exactRows(sqlText: string): Promise<Record<string, unknown>[]> {
  const res = await fetch(d1HttpQueryUrl(), {
    method: "POST",
    signal: AbortSignal.timeout(120_000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${sharedEnv.CLOUDFLARE_API_TOKEN()}` },
    body: JSON.stringify({ sql: sqlText, params: [] }),
  });
  if (!res.ok) throw new Error(`D1 HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return assertD1SingleQueryResponse(await res.json());
}

function identityFromListDoc(doc: EdinetDoc): { identity: SharesPitIdentity; formCode: string | null } | { skip: string } {
  if (doc.withdrawalStatus === "1") return { skip: "withdrawn" };
  if (!TARGET_DOC_TYPES.has(doc.docTypeCode ?? "")) return { skip: "doc-type" };
  if (doc.xbrlFlag !== "1") return { skip: "no-xbrl" };
  if (doc.edinetCode === null || doc.submitDateTime === null) return { skip: "no-identity" };
  const code = secCodeToTicker(doc.secCode);
  if (code === null) return { skip: "no-ticker" };
  return {
    identity: { docId: doc.docID, code, edinetCode: doc.edinetCode, docTypeCode: doc.docTypeCode!, submitDateTime: doc.submitDateTime },
    formCode: doc.formCode,
  };
}

/** 保管済みの type1 と一覧の提出日時を組で読む。type別行に無ければ、同じ書類の旧形式の行を使う。 */
async function readSavedZipWithSubmission(docId: string): Promise<{ pageId: string; bytes: Buffer; submitDateTime: string }> {
  try {
    const saved = await readSavedEdinetZip(docId, 1);
    // 一覧の生メタを `primary` に包んで保管した行もある (2026-10-03 の type 別保管)。
    const { submitDateTime } = edinetArchiveNativeMetadata(saved.metadata);
    if (typeof submitDateTime === "string") return { pageId: saved.pageId, bytes: saved.bytes, submitDateTime };
  } catch (e) {
    if (!(e instanceof SavedEdinetZipIdentityMissingError)) throw e;
  }
  return readLegacySavedEdinetZip(docId);
}

/** 一覧メタがある1通を取得・保管・抽出・保存する。台帳に ok 済みなら何もしない。 */
async function ingestFromListDoc(
  db: Database,
  doc: EdinetDoc,
  processed: Map<string, string>,
  opts: { retryHeld: boolean }
): Promise<"stored" | "skipped" | "held" | "not-observed" | "fetch-failed"> {
  const resolved = identityFromListDoc(doc);
  if ("skip" in resolved) return "skipped";
  const prev = processed.get(doc.docID);
  if (prev === "ok" || prev === "not-observed" || (prev === "held" && !opts.retryHeld)) return "skipped";
  if (prev !== undefined) await deleteSharesDoc(db, doc.docID);
  let zip: Buffer;
  try {
    zip = await downloadDocument(doc.docID, 1);
  } catch (e) {
    if (e instanceof EdinetDocumentFetchError) {
      console.warn(`[edinet-shares] 取得失敗 doc=${doc.docID}: ${e.message}`);
      return "fetch-failed";
    }
    throw e;
  }
  // stem の期間末が真の基準期間末 (半期は一覧 periodEnd=年度末と異なる)。
  // 先に解析して真値を確定し、DB 保存より前に原本を保管する (raw-before-DB)。
  const result = parseSharesPit(zip, resolved.identity);
  const archivePeriodEnd = result.periodEnd ?? resolveReportPeriodEnd(doc);
  const saved = await recordEdinetZip({
    service: "yuho-quant", docID: doc.docID, type: 1, zip,
    source: "EDINET API v2 /documents type=1 (時点発行済株式数)",
    fetchedAt: new Date().toISOString(),
    metadata: archivePeriodEnd === null
      ? { docID: doc.docID, edinetCode: doc.edinetCode, secCode: doc.secCode, filerName: doc.filerName,
          docTypeCode: doc.docTypeCode, periodStart: doc.periodStart, periodEnd: null, submitDateTime: doc.submitDateTime }
      : edinetArchiveMetadata(doc, archivePeriodEnd),
  });
  if (result.periodEnd === null) {
    console.warn(`[edinet-shares] stem 未確定のため台帳へ保存できません doc=${doc.docID}`);
    return "held";
  }
  await storeSharesPitResult(db, {
    identity: resolved.identity, formCode: resolved.formCode,
    archivePageId: saved.pageId, result, fetchedAtEpoch: Math.floor(Date.now() / 1000),
  });
  processed.set(doc.docID, result.status);
  return result.status === "ok" ? "stored" : result.status;
}

function dumpShares(zip: Buffer): void {
  const entries = unzip(zip, { maxEntries: 5000, maxExpandedBytes: 64 * 1024 * 1024 });
  for (const [name, bytes] of entries) {
    if (!/\/PublicDoc\/[^/]+\.xbrl$/.test(name)) continue;
    const xml = bytes.toString("utf8");
    console.info("[shares-inspect] instance:", name);
    const facts = [...xml.matchAll(/<jpcrp_cor:([A-Za-z0-9_]*Shar[A-Za-z0-9_]*)\b([^>]*)>([^<]*)<\/jpcrp_cor:\1>/g)];
    for (const f of facts.filter((x) => /NumberOf|TotalNumber/.test(x[1]) && !/TextBlock/.test(x[1]))) {
      console.info(" FACT", f[1], f[2].trim(), "=", f[3].trim());
    }
  }
}

async function inspect(args: readonly string[]): Promise<0> {
  yuhoEnv.EDINET_API_KEY(); notionEnv.NOTION_TOKEN(); notionEnv.NOTION_ARCHIVE_PAGE_ID();
  const date = arg(args, "date"), docId = arg(args, "doc");
  const { list } = await captureListSnapshot(date);
  const doc = list.results.find((d) => d.docID === docId);
  if (!doc) throw new Error(`一覧 ${date} に docID=${docId} がありません`);
  console.info("[shares-inspect] doc:", JSON.stringify(doc));
  const zip = await downloadDocument(docId, 1);
  const resolved = identityFromListDoc(doc);
  const result = "skip" in resolved ? null : parseSharesPit(zip, resolved.identity);
  const archivePeriodEnd = result?.periodEnd ?? resolveReportPeriodEnd(doc);
  const saved = await recordEdinetZip({
    service: "yuho-quant", docID: docId, type: 1, zip,
    source: "EDINET API v2 /documents type=1 (時点株式数の様式確認)",
    fetchedAt: new Date().toISOString(),
    metadata: archivePeriodEnd === null
      ? { docID: doc.docID, edinetCode: doc.edinetCode, secCode: doc.secCode, filerName: doc.filerName,
          docTypeCode: doc.docTypeCode, periodStart: doc.periodStart, periodEnd: null, submitDateTime: doc.submitDateTime }
      : edinetArchiveMetadata(doc, archivePeriodEnd),
  });
  console.info("[shares-inspect] archived:", JSON.stringify({ outcome: saved.outcome, pageId: saved.pageId,
    zipSha256: createHash("sha256").update(zip).digest("hex") }));
  console.info("[shares-inspect] parse:", JSON.stringify(result));
  dumpShares(zip);
  return 0;
}

async function inspectSaved(args: readonly string[]): Promise<0> {
  notionEnv.NOTION_TOKEN(); notionEnv.NOTION_ARCHIVE_PAGE_ID();
  const saved = await readSavedEdinetZip(arg(args, "doc"), 1);
  console.info("[shares-inspect-saved] metadata:", JSON.stringify(saved.metadata));
  dumpShares(Buffer.from(saved.bytes));
  return 0;
}

async function exportFixture(args: readonly string[]): Promise<0> {
  notionEnv.NOTION_TOKEN(); notionEnv.NOTION_ARCHIVE_PAGE_ID();
  const docId = arg(args, "doc"), out = arg(args, "out");
  const saved = await readSavedEdinetZip(docId, 1);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(out, saved.bytes);
  console.info("[shares-export-fixture]", JSON.stringify({ docId, out, bytes: saved.bytes.length, sha256: saved.sha256, pageId: saved.pageId }));
  return 0;
}

async function ingestDoc(args: readonly string[]): Promise<0 | 1> {
  yuhoEnv.EDINET_API_KEY(); notionEnv.NOTION_TOKEN(); notionEnv.NOTION_ARCHIVE_PAGE_ID();
  sharedEnv.CLOUDFLARE_API_TOKEN(); sharedEnv.CLOUDFLARE_ACCOUNT_ID(); sharedEnv.D1_DATABASE_ID();
  const date = arg(args, "date"), docId = arg(args, "doc");
  const db = makeDb();
  const { list } = await captureListSnapshot(date);
  const doc = list.results.find((d) => d.docID === docId);
  if (!doc) throw new Error(`一覧 ${date} に docID=${docId} がありません`);
  const processed = await loadProcessedDocIds(db);
  const outcome = await ingestFromListDoc(db, doc, processed, { retryHeld: true });
  console.info("[edinet-shares] ingest-doc", JSON.stringify({ docId, outcome }));
  return outcome === "stored" || outcome === "skipped" ? 0 : 1;
}

interface Tally { stored: number; held: number; notObserved: number; fetchFailed: number; errors: number; skipped: number }
const newTally = (): Tally => ({ stored: 0, held: 0, notObserved: 0, fetchFailed: 0, errors: 0, skipped: 0 });
function addOutcome(t: Tally, outcome: string): void {
  if (outcome === "stored") t.stored++;
  else if (outcome === "held") t.held++;
  else if (outcome === "not-observed") t.notObserved++;
  else if (outcome === "fetch-failed") t.fetchFailed++;
  else t.skipped++;
}

/** 有報の保管 ZIP から再解析する。type1 保管が無い通は --fetch-missing の時だけ再取得する。 */
async function backfillAnnual(args: readonly string[]): Promise<0 | 1> {
  notionEnv.NOTION_TOKEN(); notionEnv.NOTION_ARCHIVE_PAGE_ID();
  sharedEnv.CLOUDFLARE_API_TOKEN(); sharedEnv.CLOUDFLARE_ACCOUNT_ID(); sharedEnv.D1_DATABASE_ID();
  const limit = intArg(args, "limit", 500);
  const codeFilter = optArg(args, "code");
  const minPeriod = minPeriodArg(args);
  const retryHeld = args.includes("--retry-held");
  const fetchMissing = args.includes("--fetch-missing");
  const reprocessMissingTreasury = args.includes("--reprocess-missing-treasury");
  if (fetchMissing) yuhoEnv.EDINET_API_KEY();
  const db = makeDb();
  const processed = await loadProcessedDocIds(db);
  const reprocessIds = reprocessMissingTreasury
    ? new Set((await exactRows(
        "SELECT d.doc_id FROM yuho_issued_shares_docs d WHERE d.status = 'ok'" +
        " AND NOT EXISTS (SELECT 1 FROM yuho_issued_shares s WHERE s.doc_id = d.doc_id AND s.metric = 'treasury')"
      )).map((r) => String(r.doc_id)))
    : null;
  const rows = await db
    .select({ docId: yuhoDocuments.docId, edinetCode: yuhoDocuments.edinetCode,
      docTypeCode: yuhoDocuments.docTypeCode, periodEnd: yuhoDocuments.periodEnd,
      submittedAt: yuhoDocuments.submittedAt, code: stocks.code })
    .from(yuhoDocuments)
    .innerJoin(stocks, eq(stocks.id, yuhoDocuments.stockId))
    .orderBy(desc(yuhoDocuments.periodEnd));
  const docFilter = optArg(args, "docs");
  const docIds = docFilter === undefined ? null : new Set(docFilter.split(",").filter((v) => v !== ""));
  const queued = rows.filter((r) => {
    if (docIds !== null) return docIds.has(r.docId);
    if (reprocessIds !== null) return reprocessIds.has(r.docId);
    if (codeFilter !== undefined && r.code !== codeFilter) return false;
    if (minPeriod !== undefined && r.periodEnd < minPeriod) return false;
    const prev = processed.get(r.docId);
    return prev === undefined || (prev === "held" && retryHeld);
  });
  // 保管確認を20通ずつ先に行い、type1 実体がある通 (と再取得対象) だけを処理する。
  const tally = newTally();
  let noCustody = 0;
  const targets: typeof queued = [];
  for (let i = 0; i < queued.length && targets.length < limit; i += 20) {
    const chunk = queued.slice(i, i + 20);
    const custody = await checkDocsCustody("yuho-quant", chunk.map((r) => r.docId));
    for (const row of chunk) {
      const c = custody.get(row.docId);
      if (c?.t1 === "complete" || (fetchMissing && c?.t1 === "missing")) targets.push(row);
      else noCustody++;
      if (targets.length >= limit) break;
    }
  }
  console.info("[edinet-shares] backfill-annual", JSON.stringify({
    enumerated: rows.length, queued: queued.length, targets: targets.length, noCustody, limit, fetchMissing }));
  for (const row of targets) {
    try {
      const prev = processed.get(row.docId);
      if (prev !== undefined) await deleteSharesDoc(db, row.docId);
      let saved: Awaited<ReturnType<typeof readSavedZipWithSubmission>>;
      try {
        saved = await readSavedZipWithSubmission(row.docId);
      } catch (e) {
        if (!(e instanceof SavedEdinetZipMissingError) || !fetchMissing) throw e;
        // type別保管が無い旧通は、提出日の一覧から再取得する (repair と同じ経路)。
        const listDate = row.submittedAt.toISOString().slice(0, 10);
        const { list } = await captureListSnapshot(listDate);
        const doc = list.results.find((d) => d.docID === row.docId);
        if (!doc) {
          console.warn(`[edinet-shares] 再取得: 一覧 ${listDate} に docID=${row.docId} がありません`);
          tally.errors++;
          continue;
        }
        addOutcome(tally, await ingestFromListDoc(db, doc, processed, { retryHeld }));
        continue;
      }
      const identity: SharesPitIdentity = {
        docId: row.docId, code: row.code, edinetCode: row.edinetCode,
        docTypeCode: row.docTypeCode, submitDateTime: saved.submitDateTime,
      };
      const result = parseSharesPit(Buffer.from(saved.bytes), identity);
      if (result.periodEnd === null) {
        console.warn(`[edinet-shares] stem 未確定 doc=${row.docId} code=${row.code}`);
        tally.held++;
        continue;
      }
      if (result.periodEnd !== row.periodEnd) {
        console.warn(`[edinet-shares] 期間末不一致 doc=${row.docId} d1=${row.periodEnd} stem=${result.periodEnd}`);
        tally.errors++;
        continue;
      }
      await storeSharesPitResult(db, {
        identity, formCode: null, archivePageId: saved.pageId,
        result, fetchedAtEpoch: Math.floor(Date.now() / 1000),
      });
      processed.set(row.docId, result.status);
      addOutcome(tally, result.status === "ok" ? "stored" : result.status);
    } catch (e) {
      // 保管読戻し/解析の文書単位の失敗は数えて続ける (再実行で再開可能)。
      console.warn(`[edinet-shares] backfill-annual 文書失敗 doc=${row.docId}: ${e instanceof Error ? e.message : String(e)}`);
      tally.errors++;
    }
  }
  console.info("[edinet-shares] backfill-annual done", JSON.stringify(tally));
  return tally.errors > 0 || tally.fetchFailed > 0 ? 1 : 0;
}

/** 四半期・半期を jss_financials の EDINET doc から取得する。一覧は開示日で引く。 */
async function backfillFilings(args: readonly string[]): Promise<0 | 1> {
  yuhoEnv.EDINET_API_KEY(); notionEnv.NOTION_TOKEN(); notionEnv.NOTION_ARCHIVE_PAGE_ID();
  sharedEnv.CLOUDFLARE_API_TOKEN(); sharedEnv.CLOUDFLARE_ACCOUNT_ID(); sharedEnv.D1_DATABASE_ID();
  const limit = intArg(args, "limit", 100);
  const codeFilter = optArg(args, "code");
  const minPeriod = minPeriodArg(args);
  const retryHeld = args.includes("--retry-held");
  const db = makeDb();
  const codeToId = await loadIngestCodeToId(db);
  const processed = await loadProcessedDocIds(db);
  const enumRows = await exactRows(
    "SELECT code, doc_id, fiscal_period_end, disclosed_at FROM jss_financials" +
    " WHERE source = 'EDINET' AND doc_id IS NOT NULL AND disclosure_type IN ('1Q','2Q','3Q','中間')" +
    (minPeriod === undefined ? "" : ` AND fiscal_period_end >= '${minPeriod}'`) +
    " GROUP BY doc_id ORDER BY fiscal_period_end DESC"
  );
  const seen = new Set<string>();
  const targets: Array<{ code: string; docId: string; listDate: string }> = [];
  for (const r of enumRows) {
    const code = String(r.code), docId = String(r.doc_id);
    if (seen.has(docId)) continue;
    seen.add(docId);
    if (codeFilter !== undefined && code !== codeFilter) continue;
    if (!codeToId.has(code)) continue;
    const prev = processed.get(docId);
    if (prev !== undefined && !(prev === "held" && retryHeld)) continue;
    const disclosedAt = typeof r.disclosed_at === "number" ? r.disclosed_at : null;
    if (disclosedAt === null) continue;
    const listDate = new Date((disclosedAt + 9 * 3600) * 1000).toISOString().slice(0, 10);
    targets.push({ code, docId, listDate });
    if (targets.length >= limit) break;
  }
  console.info("[edinet-shares] backfill-filings", JSON.stringify({ enumerated: enumRows.length, targets: targets.length, limit }));
  const tally = newTally();
  const byDate = new Map<string, typeof targets>();
  for (const t of targets) byDate.set(t.listDate, [...(byDate.get(t.listDate) ?? []), t]);
  for (const [date, dayTargets] of byDate) {
    const { list } = await captureListSnapshot(date);
    for (const t of dayTargets) {
      const doc = list.results.find((d) => d.docID === t.docId);
      if (!doc) {
        console.warn(`[edinet-shares] 一覧 ${date} に docID=${t.docId} がありません (開示日推定の限界として保留)`);
        tally.errors++;
        continue;
      }
      addOutcome(tally, await ingestFromListDoc(db, doc, processed, { retryHeld }));
      await sleep(300);
    }
  }
  console.info("[edinet-shares] backfill-filings done", JSON.stringify(tally));
  return tally.errors > 0 || tally.fetchFailed > 0 ? 1 : 0;
}

function jstToday(offsetDays = 0): string {
  return new Date(Date.now() + 9 * 3600_000 - offsetDays * 86_400_000).toISOString().slice(0, 10);
}

/** 直近日の一覧から対象文書の新規分を取り込む (日次)。 */
async function catchup(args: readonly string[]): Promise<0 | 1> {
  yuhoEnv.EDINET_API_KEY(); notionEnv.NOTION_TOKEN(); notionEnv.NOTION_ARCHIVE_PAGE_ID();
  sharedEnv.CLOUDFLARE_API_TOKEN(); sharedEnv.CLOUDFLARE_ACCOUNT_ID(); sharedEnv.D1_DATABASE_ID();
  const days = intArg(args, "days", 3);
  const limit = intArg(args, "limit", 60);
  const db = makeDb();
  const codeToId = await loadIngestCodeToId(db);
  const processed = await loadProcessedDocIds(db);
  const tally = newTally();
  let attempted = 0;
  for (let back = days - 1; back >= 0 && attempted < limit; back--) {
    const date = jstToday(back);
    const { list } = await captureListSnapshot(date);
    const docs = list.results.filter((d) => {
      const r = identityFromListDoc(d);
      return !("skip" in r) && codeToId.has(r.identity.code);
    });
    for (const doc of docs) {
      if (attempted >= limit) break;
      if (processed.has(doc.docID)) { tally.skipped++; continue; }
      attempted++;
      addOutcome(tally, await ingestFromListDoc(db, doc, processed, { retryHeld: false }));
      await sleep(300);
    }
  }
  console.info("[edinet-shares] catchup done", JSON.stringify({ ...tally, attempted }));
  return tally.errors > 0 || tally.fetchFailed > 0 ? 1 : 0;
}

/** 本決算で正式値と代用値 (純利益÷EPS) を突き合わせ、誤差分布を出す (読取専用)。 */
async function compare(args: readonly string[]): Promise<0> {
  sharedEnv.CLOUDFLARE_API_TOKEN(); sharedEnv.CLOUDFLARE_ACCOUNT_ID(); sharedEnv.D1_DATABASE_ID();
  const minPeriod = minPeriodArg(args);
  const rows = await exactRows(
    "SELECT s.code, s.period_end, s.doc_id, s.disclosed_at, s.basis_kind, s.metric, s.share_scope, s.shares," +
    " f.net_income, f.eps, f.consolidated" +
    " FROM yuho_issued_shares s JOIN jss_financials f" +
    " ON f.code = s.code AND f.fiscal_period_end = s.period_end" +
    " WHERE f.disclosure_type = '本決算' AND f.source = 'EDINET' AND f.net_income IS NOT NULL" +
    " AND f.eps IS NOT NULL AND f.eps != 0 AND f.consolidated IN ('連結','単体')" +
    (minPeriod === undefined ? "" : ` AND s.period_end >= '${minPeriod}'`) +
    " ORDER BY s.code, s.period_end, s.disclosed_at"
  );
  interface DocFacts { disclosedAt: number; issuedPeOrd?: number; issuedFdOrd?: number; treasury?: number; multiClass: boolean }
  const byKey = new Map<string, { docs: Map<string, DocFacts>; implied: number }>();
  const scopeRank = (c: unknown) => (c === "連結" ? 0 : 1);
  const bestScope = new Map<string, number>();
  for (const r of rows) {
    const key = `${String(r.code)}\0${String(r.period_end)}`;
    const rank = scopeRank(r.consolidated);
    const prevRank = bestScope.get(key);
    if (prevRank !== undefined && rank > prevRank) continue;
    if (prevRank === undefined || rank < prevRank) {
      bestScope.set(key, rank);
      byKey.set(key, { docs: new Map(), implied: Number(r.net_income) / Number(r.eps) });
    }
    const entry = byKey.get(key)!;
    entry.implied = Number(r.net_income) / Number(r.eps);
    const docId = String(r.doc_id);
    let doc = entry.docs.get(docId);
    if (doc === undefined) { doc = { disclosedAt: Number(r.disclosed_at), multiClass: false }; entry.docs.set(docId, doc); }
    if (r.share_scope === "other-class") doc.multiClass = true;
    if (r.metric === "issued" && r.share_scope === "ordinary" && r.basis_kind === "period-end") doc.issuedPeOrd = Number(r.shares);
    if (r.metric === "issued" && r.share_scope === "ordinary" && r.basis_kind === "filing-date") doc.issuedFdOrd = Number(r.shares);
    if (r.metric === "treasury") doc.treasury = Number(r.shares);
  }
  const pairs: ComparePair[] = [];
  let multiClassExcluded = 0, incomplete = 0, invalidImplied = 0;
  for (const [key, entry] of byKey) {
    const docs = [...entry.docs.values()].filter((d) => d.issuedPeOrd !== undefined && d.treasury !== undefined)
      .sort((a, b) => b.disclosedAt - a.disclosedAt);
    if (docs.length === 0) { incomplete++; continue; }
    const doc = docs[0];
    if (doc.multiClass) { multiClassExcluded++; continue; }
    if (!(entry.implied > 0) || !Number.isFinite(entry.implied)) { invalidImplied++; continue; }
    const [code, periodEnd] = key.split("\0");
    const ratio = doc.issuedFdOrd !== undefined && doc.issuedPeOrd !== undefined && doc.issuedPeOrd > 0
      ? doc.issuedFdOrd / doc.issuedPeOrd : 1;
    pairs.push({
      code, periodEnd,
      formalOutstanding: doc.issuedPeOrd! - doc.treasury!,
      impliedShares: entry.implied,
      splitWindow: ratio >= 1.4 || ratio <= 0.7,
    });
  }
  const report = {
    enumeratedRows: rows.length, pairs: pairs.length, multiClassExcluded, incomplete, invalidImplied,
    all: summarizeErrors(pairs),
    noSplitWindow: summarizeErrors(pairs.filter((p) => !p.splitWindow)),
    splitWindow: summarizeErrors(pairs.filter((p) => p.splitWindow)),
    worst: [...pairs].sort((a, b) => Math.abs(b.impliedShares / b.formalOutstanding - 1) - Math.abs(a.impliedShares / a.formalOutstanding - 1))
      .slice(0, 10).map((p) => ({ code: p.code, periodEnd: p.periodEnd, relErr: p.impliedShares / p.formalOutstanding - 1, splitWindow: p.splitWindow })),
  };
  console.info("[edinet-shares] compare", JSON.stringify(report, null, 2));
  return 0;
}

export async function main(args = process.argv.slice(2)): Promise<0 | 1> {
  const [mode, ...rest] = args;
  if (mode === "inspect") return inspect(rest);
  if (mode === "inspect-saved") return inspectSaved(rest);
  if (mode === "export-fixture") return exportFixture(rest);
  if (mode === "ingest-doc") return ingestDoc(rest);
  if (mode === "backfill-annual") return backfillAnnual(rest);
  if (mode === "backfill-filings") return backfillFilings(rest);
  if (mode === "catchup") return catchup(rest);
  if (mode === "compare") return compare(rest);
  throw new Error(`unknown mode: ${String(mode)}`);
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(e); process.exitCode = 1; });
}
