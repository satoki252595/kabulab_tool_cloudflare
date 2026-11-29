/**
 * 時点発行済株式数の D1 保存 (yuho_issued_shares / yuho_issued_shares_docs)。
 *
 * facts は一意索引への INSERT OR IGNORE、台帳は最後に upsert する。途中で
 * 落ちても台帳が無ければ未完了として再実行され、facts の再投入は無害
 * (冪等)。既定値での穴埋めはしない: held / not-observed は台帳に理由ごと残す。
 */
import { eq } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { issuedShares, issuedSharesDocs } from "../db/schema.js";
import {
  submitDateTimeToEpoch,
  type SharesPitIdentity,
  type SharesPitResult,
} from "./edinet/shares-pit.js";

/** 19 列/行のため bind 上限 100 に対して 5 行/文が上限。余裕を見て 4 行。 */
const FACT_ROWS_PER_STMT = 4;

export async function loadProcessedDocIds(db: Database): Promise<Map<string, string>> {
  const rows = await db
    .select({ docId: issuedSharesDocs.docId, status: issuedSharesDocs.status })
    .from(issuedSharesDocs);
  return new Map(rows.map((r) => [r.docId, r.status]));
}

export async function storeSharesPitResult(
  db: Database,
  args: {
    identity: SharesPitIdentity;
    formCode: string | null;
    archivePageId: string | null;
    result: SharesPitResult;
    fetchedAtEpoch: number;
  }
): Promise<void> {
  const { identity, result } = args;
  const disclosedAt = submitDateTimeToEpoch(identity.submitDateTime);
  if (result.status === "ok") {
    const rows = result.facts.map((f) => ({
      code: identity.code,
      docId: identity.docId,
      docTypeCode: identity.docTypeCode,
      formCode: args.formCode,
      periodEnd: result.periodEnd,
      basisKind: f.basisKind,
      basisDate: f.basisDate,
      metric: f.metric,
      shareScope: f.shareScope,
      classKey: f.classKey,
      shares: f.shares,
      disclosedAt,
      submitDateTime: identity.submitDateTime,
      sourceZipSha256: result.zipSha256,
      archivePageId: args.archivePageId,
      licenseTag: "commercial-ok",
      fetchedAt: args.fetchedAtEpoch,
    }));
    for (let i = 0; i < rows.length; i += FACT_ROWS_PER_STMT) {
      await db
        .insert(issuedShares)
        .values(rows.slice(i, i + FACT_ROWS_PER_STMT))
        .onConflictDoNothing();
    }
  }
  const periodEnd = result.periodEnd;
  if (periodEnd === null) {
    // stem すら確定できない文書は台帳キー (period_end NOT NULL) を作れない。
    // 呼び出し側のログで追えるよう、保存せず例外として知らせる。
    throw new Error(`shares-store: periodEnd 未確定の文書は台帳へ保存できません doc=${identity.docId} status=${result.status}`);
  }
  const ledger = {
    docId: identity.docId,
    code: identity.code,
    docTypeCode: identity.docTypeCode,
    periodEnd,
    status: result.status,
    reason: result.status === "ok" ? null : result.reason,
    factCount: result.status === "ok" ? result.facts.length : 0,
    sourceZipSha256: result.zipSha256,
    processedAt: args.fetchedAtEpoch,
  };
  await db
    .insert(issuedSharesDocs)
    .values(ledger)
    .onConflictDoUpdate({ target: issuedSharesDocs.docId, set: ledger });
}

export async function deleteSharesDoc(db: Database, docId: string): Promise<void> {
  await db.delete(issuedShares).where(eq(issuedShares.docId, docId));
  await db.delete(issuedSharesDocs).where(eq(issuedSharesDocs.docId, docId));
}
