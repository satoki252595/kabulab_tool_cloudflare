import { Hono } from "hono";
import { assertBenefitSchedule } from "../../../otakara-yutai/src/record-date.js";
import { parsePublicBenefitFacts, type PublicBenefitFacts } from "../../../otakara-yutai/src/public-facts.js";

import { envelope, errorBody } from "./envelope";
import { isPublishableAsMetadata, isPublishableInFull, redactColumns } from "./license";
import {
  OHLCV_CACHE_TTL_SECS,
  fetchAdjustedOhlcvCached,
} from "./ohlcv-cache";
import {
  SupplyFilterError,
  fetchSupplyLatest,
  fetchSupplySeries,
  parseSupplyFilter,
  supplySourcesFromLatest,
  supplySourcesFromSeries,
} from "./supply";
import { isSupplyCode } from "./jpx-margin";
import {
  G1FilterError,
  MASTER_LICENSES,
  fetchDisclosures,
  fetchFinancialsByCodes,
  fetchForecastHistory,
  fetchOhlcvR2,
  fetchSharesPit,
  fetchUniverseEvents,
  fetchUniverseMaster,
  hasSharesRows,
  parseEventKind,
  parseG1Date,
  parseG1Text,
  parseSharesAsOf,
} from "./g1";
import {
  fetchBuybackPdfObject,
  fetchBuybackPdfs,
  parseBuybackKind,
  parseBuybackStatus,
  parseTdnetId,
} from "./buyback";
import type { AnyEnv, PrivateEnv } from "./types";

/** 外部の月は実月のみ。公式「随時」は NULL と schedule で明示する。 */
type YutaiBenefitResponse = {
  genre_id: number;
  min_shares: number;
  record_month: number | null;
  record_date: string | null;
  schedule: "one_off" | "anytime" | "monthly";
  public_facts: PublicBenefitFacts | null;
  can_aggregate: false;
};

/** D1 の COUNT 等で 1 行だけ欲しいときの薄いヘルパ。 */
async function first<T>(stmt: D1PreparedStatement): Promise<T | null> {
  return (await stmt.first<T>()) ?? null;
}

const MAX_LIMIT = 500;

export function parseLimit(raw: string | undefined, fallback = 100, max = MAX_LIMIT): number {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

/**
 * 1回の MCP 呼び出しで受ける銘柄コードの上限。
 *
 * D1 は1クエリ100バインド変数までなので (memory: d1-bound-param-limit)、
 * `code IN (?, ?, ...)` に codes をそのまま展開しても安全な余裕を持たせる。
 */
export const MAX_BATCH_CODES = 50;

/**
 * 需給・OHLCV と違い、銘柄テクニカル・バリュエーションは複数銘柄をまとめて
 * 引きたい呼び手 (kabulab スキル等) が多いため、MCP 側だけ codes[] を受ける。
 * 空・上限超過・不正コード混入は早期に throw する (ルール2: 無効値で埋めて続行しない)。
 */
export function parseCodes(raw: unknown, max = MAX_BATCH_CODES): string[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("codes は1件以上の銘柄コード配列で指定する");
  }
  if (raw.length > max) {
    throw new Error(`codes は最大 ${max} 件まで`);
  }
  const codes = raw.map((c) => String(c));
  for (const code of codes) {
    if (!isValidCode(code)) throw new Error(`銘柄コードは4桁: ${code}`);
  }
  return codes;
}

/**
 * 4文字の銘柄コードだけ受ける。索引が効かない述語を外から作らせない。
 *
 * パターンは銘柄コード契約の正準形 (docs/CONTRACTS.md 不変条件9)。
 * `services/jss-api/` は別言語・別ビルドなので `contracts/stock_code.py` を
 * import できないため、**共有テストベクタの `canonical_regex` と一致しているか**を
 * `services/jss-api/test/stock-code-contract.test.ts` が固定している。
 *
 * 以前は `/^[0-9A-Z]{4}$/` で、1-3 桁目の英字 (`A130` / `ABCD`) まで通していた。
 * JPX の付番体系に無い形なので、索引は引けても必ず 0 件になる述語を公開 API が
 * 受けていたことになる。正準形へ寄せて 400 で返す。
 *
 * 正規化 (小文字化・全角半角) は**しない**: URL パスをそのままキャッシュキー・
 * D1 述語に使う面なので、表記揺れを吸収すると同じ銘柄に複数の URL ができる。
 */
export function isValidCode(code: string): boolean {
  return /^[0-9]{3}[0-9A-Z]$/.test(code);
}

/** `code IN (?, ?, ...)` のプレースホルダを codes.length 個作る。 */
function inPlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/**
 * 旧 Notion「②株価テクニカル」の代替。`swing_stock_indicators` を
 * `core_stocks.code` で引く。1銘柄1行 upsert なので、行があれば最新断面。
 *
 * 見つからなかった code は結果に含めない（呼び出し側が `not_found` として
 * 明示し、理由は classifyMissingCodes で未知/未収録に分ける。#652）。
 */
export async function fetchIndicatorsByCodes(
  db: D1Database,
  codes: string[],
): Promise<Record<string, unknown>[]> {
  const { results } = await db.prepare(
    "SELECT s.code, s.name, i.latest_close, i.latest_volume, i.latest_date, i.pct_change_1d," +
      " i.sma_5, i.sma_20, i.sma_25, i.sma_60, i.sma_75," +
      " i.rsi_14, i.macd, i.macd_signal, i.macd_hist," +
      " i.atr_14, i.atr_pct, i.volume_ratio, i.avg_turnover_20d," +
      " i.range_20d_high, i.range_20d_low, i.range_width, i.computed_at" +
      " FROM swing_stock_indicators i JOIN core_stocks s ON s.id = i.stock_id" +
      ` WHERE s.code IN (${inPlaceholders(codes.length)}) ORDER BY s.code`,
  ).bind(...codes).all<Record<string, unknown>>();
  return results;
}

/**
 * 旧 Notion「②株価テクニカル」のバリュエーション欄の代替。
 * 日次・全銘柄の `core_stock_financials` を `core_stocks.code` で引く。
 * `otakara_stock_financials` は優待銘柄限定の月次コピー (母集団の約46%)
 * のため、汎用バリュエーションの引先には使わない (#652)。
 * 値は Yahoo 由来の断面 (PER/EPS は trailing)。分母の basis は Yahoo 定義に
 * 従い、一次情報 (財務サマリ) の代替ではない。
 */
export async function fetchValuationByCodes(
  db: D1Database,
  codes: string[],
): Promise<Record<string, unknown>[]> {
  const { results } = await db.prepare(
    "SELECT s.code, s.name, f.price, f.per, f.pbr, f.dividend_yield, f.eps, f.bps," +
      " f.roe, f.roa, f.market_cap, f.data_date, f.fetched_at" +
      " FROM core_stock_financials f JOIN core_stocks s ON s.id = f.stock_id" +
      ` WHERE s.code IN (${inPlaceholders(codes.length)}) ORDER BY s.code`,
  ).bind(...codes).all<Record<string, unknown>>();
  return results;
}

/**
 * 会社業績予想の最新開示1行 (#652)。`jss_financial_forecasts` は
 * TDnet 短信 1 開示 = 1 行で、銘柄ごとに開示時刻が最大の行だけを返す。
 *
 * 列ごとの最新値合成は**しない**。最新開示が予想未定 (全値 NULL) なら
 * その行がそのまま返り、古い開示の予想で埋めることはない (ルール2)。
 * 同一開示時刻の決着は fetched_at → doc_id の順で決定的にする
 * (doc_id は (code, doc_id) で一意)。
 */
export async function fetchForecastLatestByCodes(
  db: D1Database,
  codes: string[],
): Promise<Record<string, unknown>[]> {
  const { results } = await db.prepare(
    "SELECT code, name, doc_id, disclosed_at, target_period_end, forecast_scope," +
      " consolidated, forecast_net_sales, forecast_operating_income," +
      " forecast_ordinary_income, forecast_net_income, forecast_eps, dps_forecast," +
      " dps_target_period_end, source_period_end, source_disclosure_type," +
      " raw_sha256, source, license_tag, fetched_at" +
      " FROM (SELECT f.*, s.name AS name, ROW_NUMBER() OVER (PARTITION BY f.code" +
      " ORDER BY (f.disclosed_at IS NULL), f.disclosed_at DESC, f.fetched_at DESC," +
      " f.doc_id DESC) AS rn" +
      " FROM jss_financial_forecasts f LEFT JOIN core_stocks s ON s.code = f.code" +
      ` WHERE f.code IN (${inPlaceholders(codes.length)})) WHERE rn = 1 ORDER BY code`,
  ).bind(...codes).all<Record<string, unknown>>();
  return results;
}

/** not_found の理由。未知コードと、実在するが未収録を区別する (#652)。 */
export type MissingCodeReason = "unknown_code" | "not_collected";

export interface MissingCode {
  code: string;
  reason: MissingCodeReason;
}

/**
 * 結果に無かった code を、銘柄マスタに存在するかで分類する。
 * マスタに無いものは unknown_code、あるが断面行が無いものは not_collected。
 * personal-only 列の値は引かず、code の存在だけを見る。
 */
export async function classifyMissingCodes(
  db: D1Database,
  missing: string[],
): Promise<MissingCode[]> {
  if (missing.length === 0) return [];
  const { results } = await db.prepare(
    `SELECT code FROM core_stocks WHERE code IN (${inPlaceholders(missing.length)})`,
  ).bind(...missing).all<{ code: string }>();
  const known = new Set(results.map((r) => String(r.code)));
  return missing.map((code) => ({
    code,
    reason: known.has(code) ? "not_collected" : "unknown_code",
  }));
}

/** 単銘柄 REST の 404 理由を、未知コード/未収録で分けた errorBody にする。 */
async function missingCodeError(
  db: D1Database,
  code: string,
  notCollectedLabel: string,
) {
  const [m] = await classifyMissingCodes(db, [code]);
  return m?.reason === "unknown_code"
    ? errorBody("見つからない（未知コード）", "unknown_code")
    : errorBody(`見つからない（${notCollectedLabel}）`, "not_collected");
}

export interface ForecastMissingCode {
  code: string;
  reason: "unknown_code" | "no_forecast_in_store";
}

/**
 * 予想の欠落理由。実在するが予想行が1つも無い場合は、汎用の
 * not_collected ではなく `no_forecast_in_store` と名指しする
 * (未収録なのか予想を開示していないのかは、行が無いことからは
 * 区別できないため、どちらとも断定しない名前)。未知コードは共通。
 */
export async function classifyForecastMissingCodes(
  db: D1Database,
  missing: string[],
): Promise<ForecastMissingCode[]> {
  const base = await classifyMissingCodes(db, missing);
  return base.map((m) => ({
    code: m.code,
    reason: m.reason === "unknown_code" ? "unknown_code" : "no_forecast_in_store",
  }));
}

async function forecastMissingError(db: D1Database, code: string) {
  const [m] = await classifyForecastMissingCodes(db, [code]);
  return m?.reason === "unknown_code"
    ? errorBody("見つからない（未知コード）", "unknown_code")
    : errorBody("見つからない（会社予想が未収録）", "no_forecast_in_store");
}

/**
 * 旧 Notion「⑦収集ジョブログ」の鮮度ガード用途の代替。
 * `jss_job_runs` を job_name ごとに最新1件へ畳んで返す
 * (`/v1/meta/jobs` は履歴の直近N件で、頻度の高いジョブが少ないジョブの
 * 最新行を limit の外へ押し出しうるため、鮮度確認には向かない)。
 */
export async function fetchLatestJobRuns(
  db: D1Database,
  jobName: string | null,
): Promise<Record<string, unknown>[]> {
  const stmt = jobName
    ? db.prepare(
        "SELECT job_name, status, processed, failed, run_url, duration_secs, finished_at" +
          " FROM jss_job_runs WHERE id IN (SELECT MAX(id) FROM jss_job_runs" +
          " WHERE job_name = ? GROUP BY job_name) ORDER BY job_name",
      ).bind(jobName)
    : db.prepare(
        "SELECT job_name, status, processed, failed, run_url, duration_secs, finished_at" +
          " FROM jss_job_runs WHERE id IN (SELECT MAX(id) FROM jss_job_runs" +
          " GROUP BY job_name) ORDER BY job_name",
      );
  const { results } = await stmt.all<Record<string, unknown>>();
  return results;
}

/**
 * 公開面・内部面で共通のルート。
 * surface に応じてライセンスフィルタの強さだけが変わる。
 */
export function mountCommon(app: Hono<{ Bindings: AnyEnv }>) {
  app.get("/v1/meta/licenses", (c) =>
    c.json(
      envelope({
        "commercial-ok": "商用・再配布可（出典記載が条件）",
        "factual-cite": "事実データの抽出利用可。原文は内部保管のみ",
        "personal-only": "私的利用限定。公開・商用組込は不可",
      }),
    ),
  );

  app.get("/v1/meta/freshness", async (c) => {
    const { results } = await c.env.DB.prepare(
      "SELECT dataset, store, location, latest_data_date, row_or_object_count," +
        " bytes, license_tag, updated_at FROM jss_dataset_freshness ORDER BY dataset",
    ).all<Record<string, unknown>>();
    const rows = c.env.SURFACE === "public"
      ? results.filter((r) => isPublishableAsMetadata(String(r.license_tag ?? "")))
      : results;
    return c.json(envelope(rows, { licenses: rows.map((r) => String(r.license_tag ?? "")) }));
  });

  app.get("/v1/meta/jobs", async (c) => {
    const limit = parseLimit(c.req.query("limit"), 50);
    const jobName = c.req.query("job_name");
    const stmt = jobName
      ? c.env.DB.prepare(
          "SELECT job_name, status, processed, failed, run_url, duration_secs, finished_at" +
            " FROM jss_job_runs WHERE job_name = ? ORDER BY finished_at DESC LIMIT ?",
        ).bind(jobName, limit)
      : c.env.DB.prepare(
          "SELECT job_name, status, processed, failed, run_url, duration_secs, finished_at" +
            " FROM jss_job_runs ORDER BY finished_at DESC LIMIT ?",
        ).bind(limit);
    const { results } = await stmt.all<Record<string, unknown>>();
    return c.json(envelope(results));
  });

  // `/v1/xbrl/elements` (jss_xbrl_elements) は 2026-09-25 に削除した。
  // jss_xbrl_documents / jss_xbrl_elements は本番 0 行・writer 不在のまま
  // 退役させた (pipeline/src/jp_stock_pipeline/cloud_store/schema.py 参照)。
  // 物理 DROP は別途手順で本番へ流す。

  // ⑤原本のメタ。公開面は commercial-ok の行だけ返す。
  // メタだけでも日証金 CSV や JPX PDF の所在が漏れるため「メタは全行公開可」としない。
  app.get("/v1/files/:sha256", async (c) => {
    const sha = c.req.param("sha256");
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      return c.json(errorBody("sha256 は 64 桁の16進数", "invalid_sha256"), 400);
    }
    const row = await first<Record<string, unknown>>(
      c.env.DB.prepare(
        "SELECT sha256, r2_bucket, r2_key, derived_key, derived_ext, source, datatype," +
          " scope, doc_id, code, data_date, ext, size_bytes, license_tag, convert_status" +
          " FROM jss_raw_files WHERE sha256 = ?",
      ).bind(sha),
    );
    if (!row) return c.json(errorBody("見つからない", "not_found"), 404);
    const tag = String(row.license_tag ?? "");
    if (c.env.SURFACE === "public" && !isPublishableInFull(tag)) {
      return c.json(errorBody("この原本は公開面では返せない", "restricted"), 403);
    }
    return c.json(envelope(row, { sources: [String(row.source ?? "")], licenses: [tag] }));
  });

  app.get("/v1/files/:sha256/content", async (c) => {
    const sha = c.req.param("sha256");
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      return c.json(errorBody("sha256 は 64 桁の16進数", "invalid_sha256"), 400);
    }
    const row = await first<Record<string, unknown>>(
      c.env.DB.prepare(
        "SELECT r2_bucket, r2_key, derived_key, license_tag, ext FROM jss_raw_files WHERE sha256 = ?",
      ).bind(sha),
    );
    if (!row) return c.json(errorBody("見つからない", "not_found"), 404);
    const tag = String(row.license_tag ?? "");
    if (c.env.SURFACE === "public" && !isPublishableInFull(tag)) {
      return c.json(errorBody("この原本は公開面では返せない", "restricted"), 403);
    }
    const useDerived = c.req.query("derived") === "1";
    const key = String((useDerived ? row.derived_key : row.r2_key) ?? "");
    if (!key) return c.json(errorBody("その形式は存在しない", "not_found"), 404);
    // 画面・API が読まない原本は R2 に無い。所在は /v1/files/:sha256 が返す。
    if (String(row.r2_bucket).startsWith("pcloud:")) {
      return c.json(errorBody("この原本は pCloud に保管しており、API からは中身を返さない", "archived"), 404);
    }
    // R2 の原本は jp-stock-raw にしか無い。SUPPLY を参照しないので公開面でも安全。
    const object = await c.env.RAW.get(key);
    if (!object) return c.json(errorBody("R2 に実体が無い", "not_found"), 404);
    return new Response(object.body, {
      headers: {
        "Content-Type": object.httpMetadata?.contentType ?? "application/octet-stream",
        // 原本キーは SHA256 入りの immutable なので恒久キャッシュしてよい。
        "Cache-Control": "public, max-age=31536000, immutable",
      },
    });
  });

  app.get("/health", (c) => c.json({ ok: true, surface: c.env.SURFACE }));
  app.notFound((c) => c.json(errorBody("そのパスは無い", "not_found"), 404));
}

/** G1 filter 不正の error.code。field から決定的に引く。 */
function g1ErrorCode(field: string): string {
  if (field === "code" || field === "codes") return "invalid_code";
  if (field === "asOf") return "invalid_as_of";
  if (field === "from" || field === "to") return "invalid_range";
  if (field === "cursor") return "invalid_cursor";
  if (field === "kind") return "invalid_kind";
  return "invalid_query";
}

/** クエリの任意銘柄コード。空文字も不正 (省略は undefined のみ)。 */
function parseQueryCode(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  if (!isValidCode(raw)) throw new G1FilterError("code", raw);
  return raw;
}

/** `?codes=7203,6758`。最大50件、各コードを正準形で検証する。 */
function parseQueryCodes(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const codes = raw.split(",");
  if (codes.length === 0 || codes.length > MAX_BATCH_CODES) {
    throw new G1FilterError("codes", raw);
  }
  for (const code of codes) {
    if (!isValidCode(code)) throw new G1FilterError("codes", raw);
  }
  return codes;
}

/** `?activeOnly=true|false` のみ受ける。 */
function parseActiveOnly(raw: string | undefined): boolean {
  if (raw === undefined || raw === "false") return false;
  if (raw === "true") return true;
  throw new G1FilterError("activeOnly", raw);
}

/** 内部面のみ。personal-only を含む。 */
export function mountPrivate(app: Hono<{ Bindings: PrivateEnv }>) {
  app.get("/v1/supply/latest", async (c) => {
    const limit = parseLimit(c.req.query("limit"));
    let dataType: string | undefined;
    try {
      dataType = parseSupplyFilter("data_type", c.req.query("data_type"));
    } catch (e) {
      if (e instanceof SupplyFilterError) {
        return c.json(errorBody(e.message, "invalid_data_type"), 400);
      }
      throw e;
    }
    const results = await fetchSupplyLatest(c.env, dataType, limit);
    // 出典は実際に返した行から算出する。未知 type の行は throw → 500。
    return c.json(
      envelope(results, { sources: supplySourcesFromLatest(results), licenses: ["personal-only"] }),
    );
  });

  app.get("/v1/supply/:code", async (c) => {
    const code = c.req.param("code");
    if (!isSupplyCode(code)) {
      return c.json(errorBody("銘柄コードは4文字またはJPX原文5文字", "invalid_code"), 400);
    }
    // filter 検証は R2 get より前。不正 filter は欠損オブジェクト時も
    // 404 に、壊れ payload 時も 500 に変化せず契約どおり 400 を返す。
    let wanted: string | undefined;
    let from: string | undefined;
    let to: string | undefined;
    let cursor: string | undefined;
    try {
      wanted = parseSupplyFilter("series", c.req.query("series"));
      from = parseSupplyFilter("from", c.req.query("from"));
      to = parseSupplyFilter("to", c.req.query("to"));
      cursor = parseSupplyFilter("cursor", c.req.query("cursor"));
    } catch (e) {
      if (e instanceof SupplyFilterError) {
        const code2 = e.filterName === "series" ? "invalid_series" : "invalid_range";
        return c.json(errorBody(e.message, code2), 400);
      }
      throw e;
    }
    let result;
    try { result = await fetchSupplySeries(c.env, code, { wanted, from, to, cursor }); }
    catch (e) {
      if (e instanceof SupplyFilterError) return c.json(errorBody(e.message, "invalid_range"), 400);
      throw e;
    }
    if (!result) return c.json(errorBody("見つからない", "not_found"), 404);
    return c.json(envelope(result.data, { cursor: result.cursor, sources: supplySourcesFromSeries(result.data.series), licenses: ["personal-only"] }));
  });

  // 日足 OHLCV（提供元の OHLCV（分割調整済み）。adj_* は配当込 total-return）。出来高の現株数補正なし。Yahoo 由来のため内部面のみ。
  // 10年分 ≈ 2500 バーのため上限は 3000。from/to は YYYY-MM-DD のみ受け、
  // 書式違いは索引に載らない述語になるので 400 で拒否する。
  app.get("/v1/ohlcv/:code", async (c) => {
    const code = c.req.param("code");
    if (!isValidCode(code)) {
      return c.json(errorBody("銘柄コードは4桁", "invalid_code"), 400);
    }
    const from = c.req.query("from") || undefined;
    const to = c.req.query("to") || undefined;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if ((from && !dateRe.test(from)) || (to && !dateRe.test(to))) {
      return c.json(errorBody("from/to は YYYY-MM-DD", "invalid_range"), 400);
    }
    const limit = parseLimit(c.req.query("limit"), 250, 3000);
    const { result, hit } = await fetchAdjustedOhlcvCached(c.env.DB, code, {
      from,
      to,
      limit,
    });
    if (!result) return c.json(errorBody("見つからない", "not_found"), 404);
    c.header("X-Cache", hit ? "HIT" : "MISS");
    c.header("Cache-Control", `private, max-age=${OHLCV_CACHE_TTL_SECS}`);
    return c.json(
      envelope(result, { sources: ["Yahoo"], licenses: ["personal-only"] }),
    );
  });

  // 旧 Notion「②株価テクニカル」の代替。Yahoo 由来＝personal-only のため内部面のみ。
  app.get("/v1/indicators/:code", async (c) => {
    const code = c.req.param("code");
    if (!isValidCode(code)) {
      return c.json(errorBody("銘柄コードは4桁", "invalid_code"), 400);
    }
    const [row] = await fetchIndicatorsByCodes(c.env.DB, [code]);
    if (!row) return c.json(await missingCodeError(c.env.DB, code, "未計算"), 404);
    return c.json(envelope(row, { sources: ["Yahoo"], licenses: ["personal-only"] }));
  });

  // 旧 Notion「②株価テクニカル」のバリュエーション欄の代替。
  app.get("/v1/valuation/:code", async (c) => {
    const code = c.req.param("code");
    if (!isValidCode(code)) {
      return c.json(errorBody("銘柄コードは4桁", "invalid_code"), 400);
    }
    const [row] = await fetchValuationByCodes(c.env.DB, [code]);
    if (!row) return c.json(await missingCodeError(c.env.DB, code, "未取得"), 404);
    return c.json(envelope(row, { sources: ["Yahoo"], licenses: ["personal-only"] }));
  });

  // 会社業績予想の最新開示1行 (#652)。TDnet 由来 (factual-cite) のため内部面のみ。
  app.get("/v1/forecast/:code", async (c) => {
    const code = c.req.param("code");
    if (!isValidCode(code)) {
      return c.json(errorBody("銘柄コードは4桁", "invalid_code"), 400);
    }
    const [row] = await fetchForecastLatestByCodes(c.env.DB, [code]);
    if (!row) return c.json(await forecastMissingError(c.env.DB, code), 404);
    return c.json(
      envelope(row, {
        sources: [String(row.source ?? "")],
        licenses: [String(row.license_tag ?? "")],
      }),
    );
  });

  app.get("/v1/yutai/:code", async (c) => {
    const code = c.req.param("code");
    if (!isValidCode(code)) {
      return c.json(errorBody("銘柄コードは4桁", "invalid_code"), 400);
    }
    // 掲載文はSELECTしない。条件DTOも内部用途に限定し、再配布可とは扱わない。
    const { results } = await c.env.DB.prepare(
      "SELECT b.genre_id, b.min_shares, b.record_month, b.record_date, b.public_facts FROM yutai_benefits b" +
        " JOIN core_stocks s ON s.id = b.stock_id WHERE s.code = ? ORDER BY b.id",
    ).bind(code).all<Omit<YutaiBenefitResponse, "schedule" | "can_aggregate">>();
    return c.json(envelope(results.map((r): YutaiBenefitResponse => {
      const schedule = { recordMonth: r.record_month, recordDate: r.record_date };
      assertBenefitSchedule(schedule);
      const facts = parsePublicBenefitFacts(r.public_facts, code);
      // 外部 API は暦月と非定期を区別する。内部 enum 0 を月として出さない。
      return {
        ...redactColumns("yutai_benefits", r),
        record_month: schedule.recordMonth === 0 ? null : schedule.recordMonth,
        schedule: r.record_date !== null ? "one_off" : r.record_month === 0 ? "anytime" : "monthly",
        public_facts: facts,
        can_aggregate: false,
      };
    }), { licenses: ["personal-only"] }));
  });

  // --- G1・前向き検証向け読み取り専用 (内部面のみ。公開面には存在しない) ---

  // 適時開示一覧 (ir_disclosures、factual-cite)。本文は返さない。
  app.get("/v1/disclosures", async (c) => {
    try {
      const result = await fetchDisclosures(c.env.DB, {
        code: parseQueryCode(c.req.query("code")),
        from: parseG1Date("from", c.req.query("from")),
        to: parseG1Date("to", c.req.query("to")),
        titleContains: parseG1Text("titleContains", c.req.query("titleContains")),
        tag: parseG1Text("tag", c.req.query("tag")),
        limit: parseLimit(c.req.query("limit")),
        cursor: c.req.query("cursor"),
      });
      return c.json(envelope(result.rows, {
        cursor: result.cursor,
        sources: result.rows.length > 0 ? ["TDnet"] : [],
        licenses: ["factual-cite"],
      }));
    } catch (e) {
      if (e instanceof G1FilterError) return c.json(errorBody(e.message, g1ErrorCode(e.field)), 400);
      throw e;
    }
  });

  // 自社株買い PDF アーカイブ台帳 (ir_buyback_pdf_archive)。メタデータと
  // 取得上限の抽出結果を返す。原本が確定不能だった行も status=unavailable
  // として含む (欠損を隠さない)。
  app.get("/v1/buyback-pdfs", async (c) => {
    try {
      const result = await fetchBuybackPdfs(c.env.DB, {
        code: parseQueryCode(c.req.query("code")),
        from: parseG1Date("from", c.req.query("from")),
        to: parseG1Date("to", c.req.query("to")),
        kind: parseBuybackKind(c.req.query("kind")),
        status: parseBuybackStatus(c.req.query("status")),
        limit: parseLimit(c.req.query("limit")),
        cursor: c.req.query("cursor"),
      });
      return c.json(envelope(result.rows, {
        cursor: result.cursor,
        sources: result.rows.length > 0 ? ["TDnet"] : [],
        licenses: ["factual-cite"],
      }));
    } catch (e) {
      if (e instanceof G1FilterError) return c.json(errorBody(e.message, g1ErrorCode(e.field)), 400);
      throw e;
    }
  });

  // 保存済み PDF 原本そのもの (内部面のみ。台帳に無い開示は 404、
  // 原本が確定不能だった開示は 404 original_unavailable)。
  app.get("/v1/buyback-pdfs/:tdnetId/pdf", async (c) => {
    try {
      const tdnetId = parseTdnetId(c.req.param("tdnetId"));
      const result = await fetchBuybackPdfObject(c.env.DB, c.env.RAW, tdnetId);
      if (result.type === "missing") {
        return c.json(errorBody("見つからない", "not_found"), 404);
      }
      if (result.type === "unavailable") {
        return c.json(errorBody("原本が確定不能だった開示", "original_unavailable"), 404);
      }
      return c.body(result.object.body, 200, {
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="${tdnetId}.pdf"`,
        "X-Sha256": String(result.row.sha256),
      });
    } catch (e) {
      if (e instanceof G1FilterError) return c.json(errorBody(e.message, g1ErrorCode(e.field)), 400);
      throw e;
    }
  });

  // 財務要約 (jss_financials)。未知コードだけ 404、実在銘柄の0件は 200 空。
  app.get("/v1/financials/:code", async (c) => {
    const code = c.req.param("code");
    if (!isValidCode(code)) {
      return c.json(errorBody("銘柄コードは4桁", "invalid_code"), 400);
    }
    try {
      const rows = await fetchFinancialsByCodes(c.env.DB, [code], {
        from: parseG1Date("from", c.req.query("from")),
        to: parseG1Date("to", c.req.query("to")),
        limit: parseLimit(c.req.query("limit")),
      });
      if (rows.length === 0) {
        const [m] = await classifyMissingCodes(c.env.DB, [code]);
        if (m?.reason === "unknown_code") {
          return c.json(errorBody("見つからない（未知コード）", "unknown_code"), 404);
        }
        return c.json(envelope([], { licenses: [], sources: [] }));
      }
      return c.json(envelope(rows, {
        sources: rows.map((r) => String(r.source ?? "")),
        licenses: rows.map((r) => String(r.license_tag ?? "")),
      }));
    } catch (e) {
      if (e instanceof G1FilterError) return c.json(errorBody(e.message, g1ErrorCode(e.field)), 400);
      throw e;
    }
  });

  // 会社予想の開示単位履歴。範囲指定なしの0件は最新1行と同じ 404 理由、
  // 範囲指定ありの0件 (実在銘柄) は 200 空にする。
  app.get("/v1/forecasts/:code/history", async (c) => {
    const code = c.req.param("code");
    if (!isValidCode(code)) {
      return c.json(errorBody("銘柄コードは4桁", "invalid_code"), 400);
    }
    try {
      const from = parseG1Date("from", c.req.query("from"));
      const to = parseG1Date("to", c.req.query("to"));
      const rows = await fetchForecastHistory(c.env.DB, code, {
        from,
        to,
        limit: parseLimit(c.req.query("limit")),
      });
      if (rows.length === 0) {
        const [m] = await classifyForecastMissingCodes(c.env.DB, [code]);
        if (m?.reason === "unknown_code") {
          return c.json(errorBody("見つからない（未知コード）", "unknown_code"), 404);
        }
        if (from !== undefined || to !== undefined) {
          return c.json(envelope([], { licenses: [], sources: [] }));
        }
        return c.json(errorBody("見つからない（会社予想が未収録）", "no_forecast_in_store"), 404);
      }
      return c.json(envelope(rows, {
        sources: rows.map((r) => String(r.source ?? "")),
        licenses: rows.map((r) => String(r.license_tag ?? "")),
      }));
    } catch (e) {
      if (e instanceof G1FilterError) return c.json(errorBody(e.message, g1ErrorCode(e.field)), 400);
      throw e;
    }
  });

  // 上場・廃止・市場変更イベント (universe_official_events、personal-only)。
  app.get("/v1/universe/events", async (c) => {
    try {
      const result = await fetchUniverseEvents(c.env.DB, {
        kind: parseEventKind(c.req.query("kind")),
        from: parseG1Date("from", c.req.query("from")),
        to: parseG1Date("to", c.req.query("to")),
        code: parseQueryCode(c.req.query("code")),
        limit: parseLimit(c.req.query("limit")),
        cursor: c.req.query("cursor"),
      });
      return c.json(envelope(result.rows, {
        cursor: result.cursor,
        sources: result.rows.length > 0 ? ["JPX"] : [],
        licenses: ["personal-only"],
      }));
    } catch (e) {
      if (e instanceof G1FilterError) return c.json(errorBody(e.message, g1ErrorCode(e.field)), 400);
      throw e;
    }
  });

  // R2 10年分日足 (daily/{code}.json)。保存バーをそのまま返し調整しない。
  app.get("/v1/ohlcv-r2/:code", async (c) => {
    const code = c.req.param("code");
    if (!isValidCode(code)) {
      return c.json(errorBody("銘柄コードは4桁", "invalid_code"), 400);
    }
    try {
      const result = await fetchOhlcvR2(c.env.VWAP, code, {
        from: parseG1Date("from", c.req.query("from")),
        to: parseG1Date("to", c.req.query("to")),
      });
      if (!result) return c.json(errorBody("見つからない", "not_found"), 404);
      return c.json(envelope(result, { sources: ["Yahoo"], licenses: ["personal-only"] }));
    } catch (e) {
      if (e instanceof G1FilterError) return c.json(errorBody(e.message, g1ErrorCode(e.field)), 400);
      throw e;
    }
  });

  // 時点発行済株式数 (yuho_issued_shares、EDINET)。asOf (JST) までに開示済みの
  // 最新1文書の断面だけを返し、未来の開示を混ぜない。asOf は必須。
  app.get("/v1/shares/:code", async (c) => {
    const code = c.req.param("code");
    if (!isValidCode(code)) {
      return c.json(errorBody("銘柄コードは4桁", "invalid_code"), 400);
    }
    try {
      const asOf = parseSharesAsOf(c.req.query("asOf"));
      const result = await fetchSharesPit(c.env.DB, code, asOf);
      if (!result) {
        const [m] = await classifyMissingCodes(c.env.DB, [code]);
        if (m?.reason === "unknown_code") {
          return c.json(errorBody("見つからない（未知コード）", "unknown_code"), 404);
        }
        if (await hasSharesRows(c.env.DB, code)) {
          return c.json(errorBody("見つからない（基準日以前の開示なし）", "no_disclosure_on_or_before"), 404);
        }
        return c.json(errorBody("見つからない（株式数が未収録）", "no_shares_in_store"), 404);
      }
      return c.json(envelope(result, { sources: ["EDINET"], licenses: [result.license_tag] }));
    } catch (e) {
      if (e instanceof G1FilterError) return c.json(errorBody(e.message, g1ErrorCode(e.field)), 400);
      throw e;
    }
  });

  // 銘柄マスタ最小読み取り (core_stocks の code/name/sector33/is_active)。
  app.get("/v1/universe/master", async (c) => {
    try {
      const codes = parseQueryCodes(c.req.query("codes"));
      const cursorRaw = c.req.query("cursor");
      if (codes && cursorRaw !== undefined) throw new G1FilterError("cursor", cursorRaw);
      if (cursorRaw !== undefined && !isValidCode(cursorRaw)) {
        throw new G1FilterError("cursor", cursorRaw);
      }
      const result = await fetchUniverseMaster(c.env.DB, {
        codes,
        activeOnly: parseActiveOnly(c.req.query("activeOnly")),
        limit: parseLimit(c.req.query("limit")),
        cursor: cursorRaw,
      });
      return c.json(envelope(result.rows, {
        cursor: result.cursor,
        sources: result.rows.length > 0 ? ["EDINET", "JPX"] : [],
        licenses: MASTER_LICENSES,
      }));
    } catch (e) {
      if (e instanceof G1FilterError) return c.json(errorBody(e.message, g1ErrorCode(e.field)), 400);
      throw e;
    }
  });
}
