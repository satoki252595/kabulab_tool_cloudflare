/**
 * 自社株買い (自己株式取得) 関連開示の PDF 原本を R2 へ日次退避する。
 *
 * 背景: TDnet の原本は公開から約 30〜45 日で消える (2026-10-08 実測:
 * 37 日は残存、41 日は 404)。過去の取得決議の上限 (株数・金額・期間) を
 * 後から復元できるよう、原本が残っている間にバイト列を R2
 * (`kabulab-cf/tdnet-buyback-pdf/...`, バケットは既存の R2_BUCKET_RAW)
 * へ保存し、メタデータを `ir_buyback_pdf_archive` に記録する。
 * 候補は既存取込が D1 に入れた `ir_disclosures` から選ぶため、TDnet 一覧
 * への追加アクセスはしない。PDF 取得は 1 件ずつ直列で最小間隔を空ける。
 *
 * 既存ジョブ (catchup の TDnet 取込・Notion 銘柄別投入) は変更しない。
 * 本ジョブは読み取り (ir_disclosures) と自分の表への書き込みだけを行う。
 *
 * ルール6: 取得した PDF バイト列は一次データとして、公開日 (JST) 単位の
 * バッチで Notion へ実体アップロードする (recordPrimaryData + 読戻し照合)。
 * Notion 記録が未完の行は `notion_page_id` が NULL のまま残り、次回実行が
 * R2 原本から記録し直す (TDnet へは再アクセスしない)。
 *
 * 失敗の扱い (ルール2):
 * - 原本が確定不能 (404 等) → status=unavailable の行を残す (終端)。
 * - 一過性失敗 (5xx/429/通信断) → 行を作らず件数と tdnetId をログに残す。
 *   次回実行が再試行する。候補があって 1 件も前進しなかったら throw。
 * - R2/D1/Notion の基盤エラー → throw してジョブを止める。
 */
import { and, asc, eq, gte, isNull, like, lt } from "drizzle-orm";
import type { Database } from "../../services/ir-catalog/src/db/client.js";
import {
  buybackPdfArchive,
  disclosures,
} from "../../services/ir-catalog/src/db/schema.js";
import {
  classifyBuybackTitle,
  type BuybackTitleClassification,
} from "../../services/ir-catalog/src/services/buyback/kind.js";
import { extractBuybackLimits } from "../../services/ir-catalog/src/services/buyback/extract-limits.js";
import { fetchOfficialPdf } from "../../services/ir-catalog/src/services/official-pdf.js";
import { extractPdfText } from "../../services/ir-catalog/src/services/pdf-sentiment/extract-text.js";
import { companyCodeToTicker } from "../../services/ir-catalog/src/services/tdnet/types.js";
import {
  recordPrimaryData,
  verifyArchivedAttachments,
} from "../shared/notion-archive/index.js";
import { sha256Hex, sha256HexBytes } from "../shared/sha256.js";
import { sharedEnv } from "../shared/env.js";
import { TDNET_PDF_RETAIN_DAYS } from "./ir-catalog-tdnet.js";
import { r2GetBytesVersion, r2PutBytes } from "../../scripts/vwap/lib/r2.js";

/** TDnet/JPX への PDF 取得の最小間隔 (開始間隔)。一覧取得の 750ms より広く取る。 */
const PDF_MIN_INTERVAL_MS = 1000;
const PDF_TIMEOUT_MS = 30_000;
const TEXT_TIMEOUT_MS = 15_000;
/** R2 キーの接頭辞。サービス名を先頭に含める。 */
export const BUYBACK_R2_PREFIX = "kabulab-cf/tdnet-buyback-pdf";
/**
 * Notion 記録で再読しないために保持する取得直後バイト列の上限。
 * 超えた分は古い順に捨て、Notion 記録時に R2 から読む (正しさは変わらない)。
 */
const FRESH_BYTES_BUDGET = 128 * 1024 * 1024;

export interface BuybackCandidate {
  disclosureId: number;
  stockId: number;
  tdnetId: string;
  companyCode: string;
  companyName: string;
  title: string;
  pubdate: Date;
  documentUrl: string;
  classification: BuybackTitleClassification;
}

/**
 * D1 行 (タイトルに「自己株式」を含む粗選別済み) からアーカイブ候補を選ぶ
 * 純関数。種別判定が対象外 (処分・消却単体・応募等) の行は落とし、
 * 原本の消滅が近い古い順に並べる。
 */
export function selectBuybackCandidates(
  rows: ReadonlyArray<{
    id: number;
    stockId: number;
    tdnetId: string;
    companyCode: string;
    companyName: string;
    title: string;
    pubdate: Date;
    documentUrl: string;
  }>,
  existingTdnetIds: ReadonlySet<string>
): BuybackCandidate[] {
  const out: BuybackCandidate[] = [];
  for (const row of rows) {
    if (existingTdnetIds.has(row.tdnetId)) continue;
    const classification = classifyBuybackTitle(row.title);
    if (classification === null) continue;
    out.push({
      disclosureId: row.id,
      stockId: row.stockId,
      tdnetId: row.tdnetId,
      companyCode: row.companyCode,
      companyName: row.companyName,
      title: row.title,
      pubdate: row.pubdate,
      documentUrl: row.documentUrl,
      classification,
    });
  }
  out.sort(
    (a, b) =>
      a.pubdate.getTime() - b.pubdate.getTime() ||
      a.tdnetId.localeCompare(b.tdnetId)
  );
  return out;
}

/** R2 オブジェクトキー。内容ハッシュを含め、再実行でも同じキーになる。 */
export function buybackR2Key(input: {
  pubdate: Date;
  ticker: string;
  tdnetId: string;
  sha256: string;
}): string {
  const jst = new Date(input.pubdate.getTime() + 9 * 3600 * 1000);
  const yyyy = String(jst.getUTCFullYear());
  const mm = String(jst.getUTCMonth() + 1).padStart(2, "0");
  return `${BUYBACK_R2_PREFIX}/${yyyy}/${mm}/${input.ticker}/${input.tdnetId}-${input.sha256}.pdf`;
}

/** 公開時刻の JST 暦日 YYYY-MM-DD (Notion バッチの日キー)。 */
export function jstDayOf(pubdate: Date): string {
  const jst = new Date(pubdate.getTime() + 9 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${jst.getUTCFullYear()}-${p(jst.getUTCMonth() + 1)}-${p(jst.getUTCDate())}`;
}

export interface BuybackArchiveOptions {
  /** 候補にする公開日時の下限 (この時刻以降) */
  from: Date;
  /** 候補にする公開日時の上限 (排他) */
  toExclusive: Date;
  /** この実行で新規取得する最大件数。未指定なら全候補 */
  limit?: number;
  /** 新規取得を開始してよい絶対期限 (epoch ms) */
  deadlineMs?: number;
  /** true なら候補の数え上げだけを行い、取得・書き込みをしない */
  dryRun?: boolean;
}

export interface BuybackArchiveResult {
  candidates: number;
  archived: number;
  unavailable: number;
  transientFailed: number;
  transientTdnetIds: string[];
  reachedDeadline: boolean;
  extraction: { ok: number; partial: number; notFound: number; noText: number };
  notionDays: number;
  notionRows: number;
  elapsedSec: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** R2 読取の Uint8Array<ArrayBufferLike> を WebCrypto 用の厳密な型へ複写する。 */
function exactBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(bytes);
}

/** 既定の候補窓: いまから TDNET_PDF_RETAIN_DAYS 日前〜いま。 */
export function defaultBuybackWindow(nowMs: number): {
  from: Date;
  toExclusive: Date;
} {
  return {
    from: new Date(nowMs - TDNET_PDF_RETAIN_DAYS * 86_400_000),
    toExclusive: new Date(nowMs + 60_000),
  };
}

async function loadCandidateRows(db: Database, opts: BuybackArchiveOptions) {
  return db
    .select({
      id: disclosures.id,
      stockId: disclosures.stockId,
      tdnetId: disclosures.tdnetId,
      companyCode: disclosures.companyCode,
      companyName: disclosures.companyName,
      title: disclosures.title,
      pubdate: disclosures.pubdate,
      documentUrl: disclosures.documentUrl,
    })
    .from(disclosures)
    .where(
      and(
        gte(disclosures.pubdate, opts.from),
        lt(disclosures.pubdate, opts.toExclusive),
        // 粗選別 (権威判定は classifyBuybackTitle)。対象タイトルは全て
        // 「自己株式」を含む (kind.ts の前提)。
        like(disclosures.title, "%自己株式%")
      )
    )
    .orderBy(asc(disclosures.pubdate), asc(disclosures.tdnetId));
}

async function loadExistingTdnetIds(
  db: Database,
  opts: BuybackArchiveOptions
): Promise<Set<string>> {
  const rows = await db
    .select({ tdnetId: buybackPdfArchive.tdnetId })
    .from(buybackPdfArchive)
    .where(
      and(
        gte(buybackPdfArchive.pubdate, opts.from),
        lt(buybackPdfArchive.pubdate, opts.toExclusive)
      )
    );
  return new Set(rows.map((r) => r.tdnetId));
}

type ArchiveRowInsert = typeof buybackPdfArchive.$inferInsert;

/**
 * 台帳へ 1 行入れる。tdnet_id の競合 (並行実行・再実行) は既存行と
 * 突合し、同じ結果なら冪等に読み替え、違えば throw する。
 */
async function insertArchiveRow(db: Database, row: ArchiveRowInsert): Promise<void> {
  await db
    .insert(buybackPdfArchive)
    .values(row)
    .onConflictDoNothing({ target: buybackPdfArchive.tdnetId });
  const hit = await db
    .select({
      status: buybackPdfArchive.status,
      sha256: buybackPdfArchive.sha256,
      r2Key: buybackPdfArchive.r2Key,
    })
    .from(buybackPdfArchive)
    .where(eq(buybackPdfArchive.tdnetId, row.tdnetId))
    .limit(1);
  if (hit.length !== 1) {
    throw new Error(`自社株買いPDF台帳の書込を確認できないため停止 tdnetId=${row.tdnetId}`);
  }
  const saved = hit[0]!;
  if (
    saved.status !== row.status ||
    (saved.sha256 ?? null) !== (row.sha256 ?? null) ||
    (saved.r2Key ?? null) !== (row.r2Key ?? null)
  ) {
    throw new Error(
      `自社株買いPDF台帳に異なる既存行があるため停止 tdnetId=${row.tdnetId} saved=${saved.status}/${saved.sha256 ?? "-"} new=${row.status}/${row.sha256 ?? "-"}`
    );
  }
}

/**
 * R2 へ原本を置き、読戻しの sha256 が一致するまでを保管とする。
 * 同じキーが既に同じ内容なら PUT しない (再実行の冪等)。
 */
async function putPdfToR2(
  bucket: string,
  key: string,
  bytes: Uint8Array<ArrayBuffer>,
  sha256: string,
  metadata: Record<string, string>
): Promise<void> {
  const existing = await r2GetBytesVersion(key, bucket, { singleAttempt: true });
  if (existing !== null) {
    const existingSha = await sha256HexBytes(exactBytes(existing.body));
    if (existingSha !== sha256) {
      throw new Error(`R2 の既存原本が取得した PDF と一致しないため停止 key=${key}`);
    }
    return;
  }
  await r2PutBytes(key, bytes, null, bucket, "application/pdf", metadata);
  const readback = await r2GetBytesVersion(key, bucket, { singleAttempt: true });
  if (readback === null) {
    throw new Error(`R2 書込後の読戻しで原本が無いため停止 key=${key}`);
  }
  const readbackSha = await sha256HexBytes(exactBytes(readback.body));
  if (readbackSha !== sha256) {
    throw new Error(`R2 読戻しの sha256 が一致しないため停止 key=${key}`);
  }
}

interface PendingNotionRow {
  tdnetId: string;
  ticker: string;
  companyCode: string;
  companyName: string;
  title: string;
  pubdate: Date;
  kind: string;
  isCorrection: number;
  status: string;
  source: string | null;
  resolvedUrl: string | null;
  httpStatus: number | null;
  r2Bucket: string | null;
  r2Key: string | null;
  sha256: string | null;
  sizeBytes: number | null;
  extractionStatus: string;
  maxShares: number | null;
  maxAmountYen: number | null;
  periodFrom: string | null;
  periodTo: string | null;
}

/**
 * Notion Files プロパティの上限は 100 ファイル/ページ (2026-11-29 実測:
 * 決算ピーク日の 164 ファイルで validation_error)。manifest 1 件を除き
 * PDF は 99 件までに分割する。
 */
export const NOTION_PDF_FILES_PER_PAGE = 99;

/**
 * 1 日ぶんの行を Notion ページ単位へ決定的に分割する純関数。
 * archived 行だけがファイル枠を消費する。unavailable 行はファイルが
 * 無いので現在のパートに同梱する。並びは入力順 (pubdate, tdnetId) を保つ。
 */
export function chunkNotionDayRows(
  rows: readonly PendingNotionRow[]
): PendingNotionRow[][] {
  const parts: PendingNotionRow[][] = [];
  let current: PendingNotionRow[] = [];
  let currentFiles = 0;
  for (const row of rows) {
    const isFile = row.status === "archived";
    if (isFile && currentFiles >= NOTION_PDF_FILES_PER_PAGE) {
      parts.push(current);
      current = [];
      currentFiles = 0;
    }
    current.push(row);
    if (isFile) currentFiles += 1;
  }
  if (current.length > 0 || parts.length === 0) parts.push(current);
  return parts;
}

/** Notion バッチの manifest JSON (決定的な並び・決定的な内容)。 */
export function buildBuybackManifest(
  date: string,
  rows: readonly PendingNotionRow[],
  part?: { index: number; total: number }
): string {
  const items = [...rows]
    .sort(
      (a, b) =>
        a.pubdate.getTime() - b.pubdate.getTime() ||
        a.tdnetId.localeCompare(b.tdnetId)
    )
    .map((r) => ({
      tdnetId: r.tdnetId,
      ticker: r.ticker,
      companyCode: r.companyCode,
      companyName: r.companyName,
      title: r.title,
      pubdate: r.pubdate.toISOString(),
      kind: r.kind,
      isCorrection: r.isCorrection === 1,
      status: r.status,
      source: r.source,
      resolvedUrl: r.resolvedUrl,
      httpStatus: r.httpStatus,
      r2Bucket: r.r2Bucket,
      r2Key: r.r2Key,
      sha256: r.sha256,
      sizeBytes: r.sizeBytes,
      extraction: {
        status: r.extractionStatus,
        maxShares: r.maxShares,
        maxAmountYen: r.maxAmountYen,
        periodFrom: r.periodFrom,
        periodTo: r.periodTo,
      },
    }));
  return JSON.stringify(
    {
      schema: "tdnet-buyback-pdf-manifest-v1",
      date,
      ...(part === undefined ? {} : { part }),
      items,
    },
    null,
    2
  );
}

/**
 * Notion 未完行 (notion_page_id IS NULL) を公開日 (JST) 単位で
 * recordPrimaryData へ実体アップロードし、page id を書き戻す。
 * 原本バイト列は今回取得分を優先し、無ければ R2 から読む (sha 照合)。
 */
async function flushNotionBatches(
  db: Database,
  bucket: string,
  freshBytes: ReadonlyMap<string, Uint8Array<ArrayBuffer>>,
  deadlineMs?: number
): Promise<{ days: number; rows: number }> {
  const pending = await db
    .select({
      tdnetId: buybackPdfArchive.tdnetId,
      ticker: buybackPdfArchive.ticker,
      companyCode: buybackPdfArchive.companyCode,
      companyName: buybackPdfArchive.companyName,
      title: buybackPdfArchive.title,
      pubdate: buybackPdfArchive.pubdate,
      kind: buybackPdfArchive.kind,
      isCorrection: buybackPdfArchive.isCorrection,
      status: buybackPdfArchive.status,
      source: buybackPdfArchive.source,
      resolvedUrl: buybackPdfArchive.resolvedUrl,
      httpStatus: buybackPdfArchive.httpStatus,
      r2Bucket: buybackPdfArchive.r2Bucket,
      r2Key: buybackPdfArchive.r2Key,
      sha256: buybackPdfArchive.sha256,
      sizeBytes: buybackPdfArchive.sizeBytes,
      extractionStatus: buybackPdfArchive.extractionStatus,
      maxShares: buybackPdfArchive.maxShares,
      maxAmountYen: buybackPdfArchive.maxAmountYen,
      periodFrom: buybackPdfArchive.periodFrom,
      periodTo: buybackPdfArchive.periodTo,
    })
    .from(buybackPdfArchive)
    .where(isNull(buybackPdfArchive.notionPageId))
    .orderBy(asc(buybackPdfArchive.pubdate), asc(buybackPdfArchive.tdnetId));

  const byDay = new Map<string, PendingNotionRow[]>();
  for (const row of pending) {
    const day = jstDayOf(row.pubdate);
    const list = byDay.get(day);
    if (list === undefined) byDay.set(day, [row]);
    else list.push(row);
  }

  let days = 0;
  let doneRows = 0;
  for (const [day, rows] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const parts = chunkNotionDayRows(rows);
    for (let partIndex = 0; partIndex < parts.length; partIndex++) {
      const partRows = parts[partIndex]!;
      const part =
        parts.length > 1 ? { index: partIndex + 1, total: parts.length } : undefined;
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        throw new Error("自社株買いPDFの Notion 記録が期限内に終わらないため停止 (記録済みは保持)");
      }
      const manifest = buildBuybackManifest(day, partRows, part);
      const files: Array<{ bytes: Uint8Array; filename: string; contentType: string }> = [
        {
          bytes: new TextEncoder().encode(manifest),
          filename:
            part === undefined
              ? `tdnet-buyback-pdf-${day}-manifest.json`
              : `tdnet-buyback-pdf-${day}-p${part.index}-manifest.json`,
          contentType: "application/json",
        },
      ];
      for (const row of partRows) {
        if (row.status !== "archived") continue;
        if (row.r2Key === null || row.r2Bucket === null || row.sha256 === null) {
          throw new Error(`archived 行に R2 所在が無いため停止 tdnetId=${row.tdnetId}`);
        }
        const fresh = freshBytes.get(row.tdnetId);
        let bytes: Uint8Array<ArrayBuffer>;
        if (fresh !== undefined) {
          bytes = fresh;
        } else {
          const found = await r2GetBytesVersion(row.r2Key, row.r2Bucket, {
            singleAttempt: true,
          });
          if (found === null) {
            throw new Error(`R2 原本が読めないため Notion 記録を停止 key=${row.r2Key}`);
          }
          bytes = exactBytes(found.body);
        }
        const sha = await sha256HexBytes(bytes);
        if (sha !== row.sha256) {
          throw new Error(`Notion 記録前の原本 sha256 が台帳と一致しない tdnetId=${row.tdnetId}`);
        }
        files.push({
          bytes,
          filename: `${row.tdnetId}.pdf`,
          contentType: "application/pdf",
        });
      }
      const manifestSha = await sha256Hex(manifest);
      const key =
        part === undefined
          ? `tdnet-buyback-pdf-${day}-${manifestSha}`
          : `tdnet-buyback-pdf-${day}-p${part.index}of${part.total}-${manifestSha}`;
      const archive = await recordPrimaryData({
        service: "ir-catalog",
        key,
        source: "TDnet/JPX 公式 PDF (自社株買い関連開示) 日次アーカイブ",
        metadata: {
          date: day,
          ...(part === undefined ? {} : { partIndex: part.index, partTotal: part.total }),
          count: partRows.length,
          archived: partRows.filter((r) => r.status === "archived").length,
          unavailable: partRows.filter((r) => r.status === "unavailable").length,
          manifestSha256: manifestSha,
          r2Bucket: bucket,
          r2Prefix: BUYBACK_R2_PREFIX,
        },
        files,
      });
      if (archive.fileTooLarge) {
        throw new Error(`自社株買いPDFが Notion 容量上限で未保管のため停止 date=${day}`);
      }
      await verifyArchivedAttachments(archive.pageId, files, "自社株買いPDF原本");
      for (const row of partRows) {
        await db
          .update(buybackPdfArchive)
          .set({ notionPageId: archive.pageId })
          .where(eq(buybackPdfArchive.tdnetId, row.tdnetId));
      }
      doneRows += partRows.length;
      console.info(
        `[tdnet-buyback-archive] Notion記録 date=${day}${part === undefined ? "" : ` part=${part.index}/${part.total}`} rows=${partRows.length} files=${files.length} outcome=${archive.outcome}`
      );
    }
    days += 1;
  }
  return { days, rows: doneRows };
}

/**
 * 候補を古い順に 1 件ずつ処理する: 公式 PDF 取得 → R2 保管 (読戻し照合)
 * → 上限抽出 → 台帳記録。最後に Notion 未完行を日別バッチで記録する。
 */
export async function runBuybackPdfArchive(
  db: Database,
  opts: BuybackArchiveOptions
): Promise<BuybackArchiveResult> {
  const started = Date.now();
  if (!Number.isFinite(opts.from.getTime()) || !Number.isFinite(opts.toExclusive.getTime())) {
    throw new Error("自社株買いPDFアーカイブの期間が不正です");
  }
  if (opts.from.getTime() >= opts.toExclusive.getTime()) {
    throw new Error("自社株買いPDFアーカイブの期間が逆転しています");
  }
  if (opts.limit !== undefined && (!Number.isSafeInteger(opts.limit) || opts.limit <= 0)) {
    throw new Error("自社株買いPDFアーカイブの limit が不正です");
  }
  const bucket = sharedEnv.R2_BUCKET_RAW();

  const [rows, existing] = await Promise.all([
    loadCandidateRows(db, opts),
    loadExistingTdnetIds(db, opts),
  ]);
  const allCandidates = selectBuybackCandidates(rows, existing);
  const candidates =
    opts.limit === undefined ? allCandidates : allCandidates.slice(0, opts.limit);
  console.info(
    `[tdnet-buyback-archive] 候補=${allCandidates.length} 処理対象=${candidates.length} 既存=${existing.size} dryRun=${opts.dryRun === true}`
  );

  const result: BuybackArchiveResult = {
    candidates: allCandidates.length,
    archived: 0,
    unavailable: 0,
    transientFailed: 0,
    transientTdnetIds: [],
    reachedDeadline: false,
    extraction: { ok: 0, partial: 0, notFound: 0, noText: 0 },
    notionDays: 0,
    notionRows: 0,
    elapsedSec: 0,
  };
  if (opts.dryRun === true) {
    result.elapsedSec = (Date.now() - started) / 1000;
    return result;
  }

  const freshBytes = new Map<string, Uint8Array<ArrayBuffer>>();
  let freshBytesTotal = 0;
  let lastFetchStart = 0;
  for (const cand of candidates) {
    if (opts.deadlineMs !== undefined && Date.now() >= opts.deadlineMs) {
      result.reachedDeadline = true;
      console.warn(
        `[tdnet-buyback-archive] 期限のため新規取得を停止 残候補あり archived=${result.archived}`
      );
      break;
    }
    const ticker = companyCodeToTicker(cand.companyCode);
    if (ticker === null) {
      throw new Error(
        `ir_disclosures の company_code をティッカーに変換できないため停止 tdnetId=${cand.tdnetId} companyCode=${cand.companyCode}`
      );
    }
    const wait = PDF_MIN_INTERVAL_MS - (Date.now() - lastFetchStart);
    if (wait > 0) await sleep(wait);
    lastFetchStart = Date.now();
    const pdf = await fetchOfficialPdf(cand.documentUrl, cand.companyCode, PDF_TIMEOUT_MS);
    if (pdf.status !== "available") {
      if (pdf.status === "transient") {
        result.transientFailed += 1;
        result.transientTdnetIds.push(cand.tdnetId);
        console.warn(
          `[tdnet-buyback-archive] 一過性失敗 (次回再試行) tdnetId=${cand.tdnetId} attempts=${JSON.stringify(pdf.attempts)}`
        );
        continue;
      }
      const lastHttp = [...pdf.attempts].reverse().find((a) => a.httpStatus !== undefined);
      await insertArchiveRow(db, {
        disclosureId: cand.disclosureId,
        tdnetId: cand.tdnetId,
        stockId: cand.stockId,
        ticker,
        companyCode: cand.companyCode,
        companyName: cand.companyName,
        title: cand.title,
        pubdate: cand.pubdate,
        kind: cand.classification.kind,
        isCorrection: cand.classification.isCorrection ? 1 : 0,
        documentUrl: cand.documentUrl,
        status: "unavailable",
        source: null,
        resolvedUrl: null,
        httpStatus: lastHttp?.httpStatus ?? null,
        r2Bucket: null,
        r2Key: null,
        sha256: null,
        sizeBytes: null,
        extractionStatus: "not_attempted",
        maxShares: null,
        maxAmountYen: null,
        periodFrom: null,
        periodTo: null,
        notionPageId: null,
      });
      result.unavailable += 1;
      console.warn(
        `[tdnet-buyback-archive] 原本確定不能 tdnetId=${cand.tdnetId} ticker=${ticker} http=${lastHttp?.httpStatus ?? "-"}`
      );
      continue;
    }

    const key = buybackR2Key({
      pubdate: cand.pubdate,
      ticker,
      tdnetId: cand.tdnetId,
      sha256: pdf.sha256,
    });
    await putPdfToR2(bucket, key, pdf.bytes, pdf.sha256, {
      tdnet_id: cand.tdnetId,
      ticker,
      kind: cand.classification.kind,
      sha256: pdf.sha256,
    });

    const text = await extractPdfText(pdf.bytes, { timeoutMs: TEXT_TIMEOUT_MS });
    let extractionStatus: string;
    let maxShares: number | null = null;
    let maxAmountYen: number | null = null;
    let periodFrom: string | null = null;
    let periodTo: string | null = null;
    if (text === null) {
      extractionStatus = "no_text";
      result.extraction.noText += 1;
    } else {
      const limits = extractBuybackLimits(text);
      extractionStatus = limits.status;
      maxShares = limits.maxShares;
      maxAmountYen = limits.maxAmountYen;
      periodFrom = limits.periodFrom;
      periodTo = limits.periodTo;
      if (limits.status === "ok") result.extraction.ok += 1;
      else if (limits.status === "partial") result.extraction.partial += 1;
      else result.extraction.notFound += 1;
    }

    await insertArchiveRow(db, {
      disclosureId: cand.disclosureId,
      tdnetId: cand.tdnetId,
      stockId: cand.stockId,
      ticker,
      companyCode: cand.companyCode,
      companyName: cand.companyName,
      title: cand.title,
      pubdate: cand.pubdate,
      kind: cand.classification.kind,
      isCorrection: cand.classification.isCorrection ? 1 : 0,
      documentUrl: cand.documentUrl,
      status: "archived",
      source: pdf.source,
      resolvedUrl: pdf.resolvedUrl,
      httpStatus: null,
      r2Bucket: bucket,
      r2Key: key,
      sha256: pdf.sha256,
      sizeBytes: pdf.bytes.byteLength,
      extractionStatus,
      maxShares,
      maxAmountYen,
      periodFrom,
      periodTo,
      notionPageId: null,
    });
    freshBytes.set(cand.tdnetId, pdf.bytes);
    freshBytesTotal += pdf.bytes.byteLength;
    while (freshBytesTotal > FRESH_BYTES_BUDGET) {
      const oldest = freshBytes.entries().next().value;
      if (oldest === undefined) break;
      freshBytes.delete(oldest[0]);
      freshBytesTotal -= oldest[1].byteLength;
    }
    result.archived += 1;
    console.info(
      `[tdnet-buyback-archive] 保存 tdnetId=${cand.tdnetId} ticker=${ticker} kind=${cand.classification.kind} extraction=${extractionStatus} bytes=${pdf.bytes.byteLength}`
    );
  }

  if (
    candidates.length > 0 &&
    result.archived + result.unavailable === 0 &&
    result.transientFailed > 0
  ) {
    throw new Error(
      `自社株買いPDFの取得が全件一過性失敗のため停止 candidates=${candidates.length}`
    );
  }
  if (result.reachedDeadline) {
    throw new Error("自社株買いPDFアーカイブが期限内に終わらないため停止 (保存済みは保持)");
  }

  const notion = await flushNotionBatches(db, bucket, freshBytes, opts.deadlineMs);
  result.notionDays = notion.days;
  result.notionRows = notion.rows;
  result.elapsedSec = (Date.now() - started) / 1000;
  console.info(
    `[tdnet-buyback-archive] 完了 candidates=${result.candidates} archived=${result.archived} unavailable=${result.unavailable} transient=${result.transientFailed} notionDays=${result.notionDays} notionRows=${result.notionRows} ${result.elapsedSec.toFixed(1)}s`
  );
  return result;
}
