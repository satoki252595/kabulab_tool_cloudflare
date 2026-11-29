/**
 * 自社株買い PDF アーカイブ台帳 (`ir_buyback_pdf_archive`) の読み取り専用
 * データ層 (内部面 `jss-api-private` のみ)。
 *
 * TDnet 原本は約 30〜45 日で消えるため、日次ジョブ
 * (`src/cron/tdnet-buyback-archive.ts`) が PDF バイト列を R2
 * (`jp-stock-raw` の `kabulab-cf/tdnet-buyback-pdf/...`) へ退避し、
 * 台帳にメタデータと取得上限の抽出結果を残す。ここはその台帳の一覧と、
 * 保存済み原本そのものを返す (harness の過去検証が使う)。
 *
 * 契約は `g1.ts` に揃える: 欠損は捏造せず、壊れた保存値 (未知の
 * kind/status、台帳と R2 の不整合) は成功扱いにせず throw する。
 * クライアント由来の filter 不正は `G1FilterError` (REST 400)。
 * 原本が確定不能だった開示は `status=unavailable` の行として正直に返し、
 * PDF 取得は 404 (`original_unavailable`) になる。
 */
import {
  G1FilterError,
  assertG1Range,
  jstDayStartEpoch,
  parseDisclosuresCursor,
} from "./g1";

/** 台帳の書き手が使う R2 バケット (RAW バインディング先)。 */
export const BUYBACK_R2_BUCKET = "jp-stock-raw";
export const BUYBACK_R2_PREFIX = "kabulab-cf/tdnet-buyback-pdf/";

export const BUYBACK_KINDS: ReadonlySet<string> = new Set([
  "resolution",
  "status",
  "result",
  "completion",
  "change_cancel",
  "other",
]);

export const BUYBACK_STATUSES: ReadonlySet<string> = new Set([
  "archived",
  "unavailable",
]);

const EXTRACTION_STATUSES: ReadonlySet<string> = new Set([
  "ok",
  "partial",
  "not_found",
  "no_text",
  "not_attempted",
]);

/** `?kind=` の検証。`undefined` だけが省略。 */
export function parseBuybackKind(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !BUYBACK_KINDS.has(value)) {
    throw new G1FilterError("kind", value);
  }
  return value;
}

/** `?status=` の検証。`undefined` だけが省略。 */
export function parseBuybackStatus(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !BUYBACK_STATUSES.has(value)) {
    throw new G1FilterError("status", value);
  }
  return value;
}

/** パスの `:tdnetId`。yanoshin の開示 ID は数字文字列。 */
export function parseTdnetId(value: string): string {
  if (!/^\d+$/.test(value)) throw new G1FilterError("tdnetId", value);
  return value;
}

export interface BuybackPdfsOptions {
  code?: string;
  from?: string;
  to?: string;
  kind?: string;
  status?: string;
  limit: number;
  cursor?: string;
}

const LIST_COLUMNS =
  "a.tdnet_id, a.ticker AS code, a.company_code, a.company_name, a.title," +
  " a.pubdate, a.kind, a.is_correction, a.document_url, a.status, a.source," +
  " a.resolved_url, a.http_status, a.r2_bucket, a.r2_key, a.sha256," +
  " a.size_bytes, a.extraction_status, a.max_shares, a.max_amount_yen," +
  " a.period_from, a.period_to, a.archived_at, a.id AS _id";

/** 保存行の形を検証し、API 行へ写す。壊れた保存値は throw (成功にしない)。 */
function toApiRow(r: Record<string, unknown>): Record<string, unknown> {
  const tdnetId = String(r.tdnet_id);
  if (typeof r.pubdate !== "number" || !Number.isFinite(r.pubdate)) {
    throw new Error(`ir_buyback_pdf_archive.pubdate が epoch 数値でない (tdnet_id=${tdnetId})`);
  }
  if (typeof r.kind !== "string" || !BUYBACK_KINDS.has(r.kind)) {
    throw new Error(`ir_buyback_pdf_archive.kind が未知 (tdnet_id=${tdnetId}): ${String(r.kind)}`);
  }
  if (typeof r.status !== "string" || !BUYBACK_STATUSES.has(r.status)) {
    throw new Error(`ir_buyback_pdf_archive.status が未知 (tdnet_id=${tdnetId}): ${String(r.status)}`);
  }
  if (typeof r.extraction_status !== "string" || !EXTRACTION_STATUSES.has(r.extraction_status)) {
    throw new Error(`ir_buyback_pdf_archive.extraction_status が未知 (tdnet_id=${tdnetId}): ${String(r.extraction_status)}`);
  }
  if (r.is_correction !== 0 && r.is_correction !== 1) {
    throw new Error(`ir_buyback_pdf_archive.is_correction が 0/1 でない (tdnet_id=${tdnetId})`);
  }
  if (r.status === "archived") {
    if (
      typeof r.r2_bucket !== "string" || r.r2_bucket !== BUYBACK_R2_BUCKET ||
      typeof r.r2_key !== "string" || !r.r2_key.startsWith(BUYBACK_R2_PREFIX) ||
      typeof r.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(r.sha256) ||
      typeof r.size_bytes !== "number" || !Number.isSafeInteger(r.size_bytes) || r.size_bytes <= 0
    ) {
      throw new Error(`ir_buyback_pdf_archive の archived 行に R2 所在が無い/不正 (tdnet_id=${tdnetId})`);
    }
  }
  const { _id, is_correction, ...rest } = r;
  return { ...rest, is_correction: is_correction === 1 };
}

/**
 * 台帳を新しい順 (`pubdate DESC, id DESC`) で返す。`code` は
 * 4 文字ティッカー (台帳の非正規化列) で引く。未保存 (unavailable) の
 * 行も欠損の事実として含む (status で絞れる)。
 */
export async function fetchBuybackPdfs(
  db: D1Database,
  options: BuybackPdfsOptions,
): Promise<{ rows: Record<string, unknown>[]; cursor: string | null }> {
  assertG1Range(options.from, options.to);
  const cursor = parseDisclosuresCursor(options.cursor);
  const conds: string[] = [];
  const params: unknown[] = [];
  if (options.code) {
    conds.push("a.ticker = ?");
    params.push(options.code);
  }
  if (options.from) {
    conds.push("a.pubdate >= ?");
    params.push(jstDayStartEpoch(options.from));
  }
  if (options.to) {
    conds.push("a.pubdate < ?");
    params.push(jstDayStartEpoch(options.to) + 86400);
  }
  if (options.kind) {
    conds.push("a.kind = ?");
    params.push(options.kind);
  }
  if (options.status) {
    conds.push("a.status = ?");
    params.push(options.status);
  }
  if (cursor) {
    conds.push("(a.pubdate < ? OR (a.pubdate = ? AND a.id < ?))");
    params.push(cursor.pubdate, cursor.pubdate, cursor.id);
  }
  params.push(options.limit + 1);
  const { results } = await db.prepare(
    `SELECT ${LIST_COLUMNS} FROM ir_buyback_pdf_archive a` +
      (conds.length > 0 ? ` WHERE ${conds.join(" AND ")}` : "") +
      " ORDER BY a.pubdate DESC, a.id DESC LIMIT ?",
  ).bind(...params).all<Record<string, unknown>>();
  const page = results.slice(0, options.limit);
  const rows = page.map(toApiRow);
  const last = page[page.length - 1];
  const next = results.length > options.limit && last
    ? `${String(last.pubdate)}:${String(last._id)}`
    : null;
  return { rows, cursor: next };
}

export type BuybackPdfObjectResult =
  | { type: "found"; row: Record<string, unknown>; object: R2ObjectBody }
  | { type: "missing" }
  | { type: "unavailable"; row: Record<string, unknown> };

/**
 * 1 開示の保存済み原本を R2 から引く。台帳に無い場合は missing、
 * 原本が確定不能だった行は unavailable。台帳が archived なのに R2 に
 * 実体が無い/サイズが違う場合は不整合として throw する (404 にしない)。
 */
export async function fetchBuybackPdfObject(
  db: D1Database,
  bucket: R2Bucket,
  tdnetId: string,
): Promise<BuybackPdfObjectResult> {
  const { results } = await db.prepare(
    `SELECT ${LIST_COLUMNS} FROM ir_buyback_pdf_archive a WHERE a.tdnet_id = ? LIMIT 1`,
  ).bind(tdnetId).all<Record<string, unknown>>();
  const raw = results[0];
  if (raw === undefined) return { type: "missing" };
  const row = toApiRow(raw);
  if (row.status !== "archived") return { type: "unavailable", row };
  const key = row.r2_key as string;
  const object = await bucket.get(key);
  if (object === null) {
    throw new Error(`台帳は archived だが R2 に原本が無い (tdnet_id=${tdnetId} key=${key})`);
  }
  if (object.size !== row.size_bytes) {
    throw new Error(`R2 原本のサイズが台帳と一致しない (tdnet_id=${tdnetId} key=${key})`);
  }
  return { type: "found", row, object };
}
