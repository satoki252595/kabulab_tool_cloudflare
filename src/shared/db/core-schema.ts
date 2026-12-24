/**
 * 共有 core スキーマ (D1/SQLite)。銘柄マスタ・財務の一次情報
 * (「Yahoo Finance 等から取得した生に近いデータ」のみ。指標やスコアは各サービス側)。
 *
 * 方言マッピング (PostgreSQL → SQLite):
 *   serial / timestamp(tz)+now() / date / boolean → integer PK autoincrement /
 *   integer({mode:'timestamp'}) default unixepoch() / text / integer({mode:'boolean'})
 */
import { sql, relations } from "drizzle-orm";
import {
  sqliteTable,
  integer,
  text,
  real,
  index,
  uniqueIndex,
  check,
  primaryKey,
} from "drizzle-orm/sqlite-core";

/**
 * 株式日次同期の失敗台帳。失敗バッチ JSON (Notion 保管) が正本で、こちらは
 * ops_check が銘柄ごとの失敗分類 (配信未提供・一過性・HOLD 等) を読むための
 * 運用メタデータ。取引日ごとに1行で、同一日の再確認で上書きする。
 */
export const stockSyncFailures = sqliteTable(
  "stock_sync_failures",
  {
    code: text("code").notNull(),
    tradingDate: text("trading_date").notNull(),
    category: text("category").notNull(),
    error: text("error").notNull(),
    runId: text("run_id").notNull(),
    observedAt: text("observed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.code, t.tradingDate] })]
);

/**
 * 適時開示 PDF の原本不在の観測台帳。writer (catchup の IR 保管) が
 * catalog・JPX 両経路で原本が無い (unavailable) と観測した文書を記録する。
 * ops_check は読み取りのみで、複数日にわたる不在を「原本の恒久不在」と
 * して未保管の判定から分ける。PDF が保管できたら resolved_at を立てる。
 */
export const irPdfSourceAbsence = sqliteTable("ir_pdf_source_absence", {
  tdnetId: text("tdnet_id").primaryKey(),
  firstSeenAt: text("first_seen_at").notNull(),
  lastSeenAt: text("last_seen_at").notNull(),
  lastSeenDate: text("last_seen_date").notNull(),
  observedDays: integer("observed_days").notNull(),
  resolvedAt: text("resolved_at"),
});

/**
 * EDINET 有報の原本不在の観測台帳 (配当履歴バックフィル用)。writer
 * (edinet_dps_history) が書類本文の取得で 404 を観測した書類を記録する。
 * 異なる JST 日で3日以上・48時間以上にわたり不在が続いた書類は「原本の
 * 恒久不在」として対象から分け、ログに件数と doc_id を出し続ける
 * (黙らせない)。取得できたら resolved_at を立てる。判定基準は
 * ir_pdf_source_absence と同じ。
 */
export const edinetDpsSourceAbsence = sqliteTable("edinet_dps_source_absence", {
  docId: text("doc_id").primaryKey(),
  code: text("code").notNull(),
  firstSeenAt: text("first_seen_at").notNull(),
  lastSeenAt: text("last_seen_at").notNull(),
  lastSeenDate: text("last_seen_date").notNull(),
  observedDays: integer("observed_days").notNull(),
  resolvedAt: text("resolved_at"),
});

/**
 * 短信 XBRL の原本不在の観測台帳。writer (pipeline の tdnet_xbrl_backfill) が
 * JPX「上場会社情報サービス」で 404 を観測した短信を記録する。判定基準は
 * edinet_dps_source_absence と同じで、複数日続いたものだけを「原本の恒久不在」
 * として再取得の対象と未取得の警告から分け、件数と doc_id をログに出し続ける。
 * 取得できたら resolved_at を立てる。
 */
export const tdnetXbrlSourceAbsence = sqliteTable("tdnet_xbrl_source_absence", {
  docId: text("doc_id").primaryKey(),
  code: text("code").notNull(),
  firstSeenAt: text("first_seen_at").notNull(),
  lastSeenAt: text("last_seen_at").notNull(),
  lastSeenDate: text("last_seen_date").notNull(),
  observedDays: integer("observed_days").notNull(),
  resolvedAt: text("resolved_at"),
});

/**
 * VWAP 日足の HOLD 継続台帳。writer (ingest-daily) が銘柄ごとの HOLD を
 * upsert し、書込成功で resolved_at を立てる。ops_check は読み取りのみで、
 * 前進していない HOLD を自動再取得の計画から外すために使う。原本ではなく
 * 運用メタデータ（正本は run summary の outcomes）。
 */
export const vwapDailyHolds = sqliteTable("vwap_daily_holds", {
  code: text("code").primaryKey(),
  reasonCode: text("reason_code").notNull(),
  sourceLatestBar: text("source_latest_bar"),
  firstSeenRun: text("first_seen_run").notNull(),
  lastSeenRun: text("last_seen_run").notNull(),
  firstSeenAt: text("first_seen_at").notNull(),
  lastSeenAt: text("last_seen_at").notNull(),
  attempts: integer("attempts").notNull(),
  resolvedAt: text("resolved_at"),
});

/** Yahooプロキシ全isolateの停止期限。初期行は未観測、実応答ではない。 */
export const yahooProxyCooldown = sqliteTable("yahoo_proxy_cooldown", {
  id: integer("id").primaryKey(),
  retryAtMs: integer("retry_at_ms").notNull(),
  upstreamStatus: integer("upstream_status"),
}, table => [
  check("yahoo_proxy_cooldown_singleton", sql`${table.id} = 1`),
  check("yahoo_proxy_cooldown_deadline", sql`typeof(${table.retryAtMs}) = 'integer' AND ${table.retryAtMs} >= 0 AND ${table.retryAtMs} <= 9007199254740991`),
  check("yahoo_proxy_cooldown_status", sql`(${table.retryAtMs} = 0 AND ${table.upstreamStatus} IS NULL) OR (${table.retryAtMs} > 0 AND ${table.upstreamStatus} IS NOT NULL AND ${table.upstreamStatus} IN (429, 503))`),
]);

/**
 * 銘柄マスタ（共有）
 *
 * ⚠️ **ライセンス境界**: `market` / `sector` / `instrument_type` は
 * `personal-only`。公開面 (HTML / JSON API) へ出してはいけない。drizzle の
 * 既定 select は**全列返し**なので、`db.select().from(stocks)` (列指定なし)
 * はこれらを必ず含んだ行を返す。公開面で列指定なし select を使う場合は、
 * 必要フィールドだけを詰め替えること (行の spread / JSON.stringify はしない)。
 * この約束は src/shared/db/core-stocks-license-boundary.test.ts が機械的に見ている。
 *
 * `sector` は JPX 由来 (personal-only)。`sector33` 列は EDINET の「提出者業種」で
 * 別物。公開面が読むのは `sector33` 側で、切替は public-columns.ts が 1 箇所で決める。
 *
 * ⚠️ 2026-09-25: `edinet_code` / `listing_status` / `listing_date` /
 * `delisting_date` / `license_tag` / `src_source` / `src_data_date` /
 * `src_fetched_at` / `quality` の 9 列 (+ 部分索引 `idx_core_stocks_edinet`)
 * を DROP した。本番 3,810 行で非 NULL 0 件・書込経路無しと実測済み
 * (D-14-1 で P4b〜P8 計画自体が中止済み。sector17 の DROP (0023) と同じ理由)。
 * pipeline 側 (`pipeline/src/jp_stock_pipeline/cloud_store/core_stocks.py` の
 * `NEW_COLUMNS` / `NEW_INDEXES`、`schema.py` の
 * `MIXED_LICENSE_COLUMNS["core_stocks"]`) も**同じ PR で同時に**この 9 列を
 * 削除済み。`core_stocks_migrate.py --verify` (E7) は「本番にあって定義に
 * 無い列」も「定義にあって本番に無い列」も両方向 failure にするため、
 * `drizzle/d1/0024` の適用はこの PR のマージ直後に行うこと
 * (`drizzle/d1/0024_careless_cammi.sql` 冒頭コメント参照)。
 */
export const stocks = sqliteTable(
  "core_stocks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    code: text("code").notNull().unique(),
    name: text("name").notNull(),
    market: text("market").notNull(),
    /**
     * `personal-only`。**JPX 33業種区分の置き場**。src/cron/universe.ts が JPX
     * 東証上場銘柄一覧 (data_j.xls) の 33業種区分をこの列へ書いている
     * (`sector: r.sector33`)。
     *
     * ⚠️ 2026-09-13 以降、**公開面はこの列を読まない**。data_j.xls の再配布可否が
     * 未判断なので、公開面の業種は下の `sector33` (EDINET 提出者業種) へ
     * 切り替えた (src/shared/db/public-columns.ts)。取込・集計 (src/cron) が
     * この列を読むのは従来どおり構わない。
     *
     * 「読むのは `sector`」だった旧方針をここに書いていたが、それは
     * **公開面については誤り**になったので消した。取込側の書き込み先は `sector`
     * のままで、`sector33` へ JPX の値を書き足してはいけない (下参照)。
     */
    sector: text("sector"),
    isActive: integer("is_active", { mode: "boolean" }).default(true).notNull(),
    /**
     * 株主優待を実施している銘柄か。母集団は東証内国普通株 (~3,700) だが、
     * 002 otakara-yutai は is_yutai=true のみを母集団とする。
     */
    isYutai: integer("is_yutai", { mode: "boolean" }).default(false).notNull(),
    createdAt: integer("created_at", { mode: "timestamp" })
      .default(sql`(unixepoch())`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .default(sql`(unixepoch())`)
      .notNull(),

    // -------------------------------------------------------------------------
    // 以下 2 列は stockStock 側の移行 P4a (2026-09-12) が本番 D1 へ直接 ALTER で
    // 足したもの。**本番の PRAGMA に合わせて全列 nullable / default なし**。
    // 型を勝手に notNull や default 付きにすると、この宣言から生成した DDL で
    // 作った非本番 DB だけが本番と違う形になる。
    // 2026-09-24 時点: instrument_type は src/cron/universe.ts (JPX, #27〜)、
    // sector33 は stockStock の master_sync (EDINET, 2026-09-13〜) が充填済み
    // (sector33 は現役普通株 3,700 件で NULL 0 件)。
    // P4a が同時に足した他の 10 列 (sector17 / edinet_code / listing_status /
    // listing_date / delisting_date / license_tag / src_source / src_data_date /
    // src_fetched_at / quality) は書込経路が無く全行 NULL のまま推移し、
    // sector17 は 0023 (2026-09-24)、残り 9 列は今回 DROP した (上のクラス doc
    // comment 参照)。
    // -------------------------------------------------------------------------

    /** `personal-only`。内国普通株 / ETF / REIT 等の区分。 */
    instrumentType: text("instrument_type"),
    /**
     * **公開面が業種として読む列** (src/shared/db/public-columns.ts)。値を書くのは
     * stockStock の `collectors/edinet_codelist.py` だけで、そこは EDINET
     * コードリストの「提出者業種」を `license_tag=commercial-ok` として取る。
     * 2026-09-24 時点: stockStock の master_sync (2026-09-13〜) が充填済み
     * (現役普通株 3,700 件で NULL 0 件、全体 3,810 件中 3,757 件が非 NULL)。
     *
     * ⚠️ **この列へ JPX (data_j.xls) の 33業種区分を書いてはいけない。** 名前が
     * `sector33` なので上の `sector` と同じ値を入れたくなるが、この列は公開面に
     * 出ているため、JPX の値を入れると無認証の HTML / JSON が personal-only を
     * 返す状態に**テストが全部緑のまま**戻る。この禁止は
     * src/shared/db/core-stocks-license-boundary.test.ts が機械的に見ている。
     */
    sector33: text("sector33"),
  },
  (table) => [
    // 本番に実在する索引。以前は「drizzle 管理外」として宣言していなかったが、
    // それだと snapshot が索引 1 本のままで、ドリフト検査 (CI の db:generate:d1 +
    // git status) が「列は合っているが索引は嘘」の状態を緑と判定してしまう。
    // `idx_core_stocks_edinet` (edinet_code の部分索引) は列ごと DROP した
    // 2026-09-25 に一緒に外した。
    index("idx_core_stocks_active_market").on(table.isActive, table.market),
  ]
);

/** 最新ファンダメンタルズ（共有）。1 銘柄 1 行のため stock_id が PK (L-53) */
export const stockFinancials = sqliteTable(
  "core_stock_financials",
  {
    stockId: integer("stock_id")
      .primaryKey()
      .references(() => stocks.id, { onDelete: "cascade" }),
    price: real("price"),
    per: real("per"),
    pbr: real("pbr"),
    dividendYield: real("dividend_yield"),
    eps: real("eps"),
    bps: real("bps"),
    roe: real("roe"),
    roa: real("roa"),
    marketCap: real("market_cap"),
    /** 営業利益率 TTM。Yahoo `financialData.operatingMargins` の生値 (0.1234=12.34%) */
    operatingMargin: real("operating_margin"),
    dataDate: text("data_date").notNull(),
    fetchedAt: integer("fetched_at", { mode: "timestamp" })
      .default(sql`(unixepoch())`)
      .notNull(),
  }
  // stock_id の列宣言 (.unique()) が自動索引を作るので、named な重複は持たない (L-45)。
);

/**
 * 年度財務（共有） — 売上高の年度推移。
 * Yahoo が無料 API から operatingIncome を削除したため revenue のみ保持。
 *
 * この表には Yahoo 由来の既知の欠陥が 2 つ埋まっている (どちらも列では直していない)。
 *
 * 1. `revenue` は**連結と単体が混在**する。Yahoo の
 *    `incomeStatementHistory[].totalRevenue` をそのまま入れているが、Yahoo は期ごとに
 *    連結 (売上収益) と親会社単体の売上高を混ぜて返す。持株会社では単体が連結の
 *    2〜10% しかないため、同一銘柄の系列内に 10〜40 倍の段差が生まれる。
 *    → この列で売上トレンドを判定する側は
 *      `src/shared/indicators/blue-chip.ts` の `hasDefinitionBreak` で降りること。
 *
 * 2. `fiscal_year` は**銘柄間で意味が違う**。期末日 (endDate) を
 *    `getUTCFullYear()` で暦年に丸めているだけなので、3 月期企業の 2025 は
 *    和暦 2024 年度、12 月期企業の 2025 は 2025 年度を指す。
 *    → 銘柄をまたいだ「同じ fiscal_year 同士の比較」は成立しない。
 *      同一銘柄内の時系列としてのみ使う。
 *
 * どちらも列追加 (連結/単体フラグ・期末日) で直せるが、この表は
 * 「現状維持のまま、既存消費者を新しい正本へ向け終えたら DROP する」方針なので、
 * 寿命の短い表にスキーマ変更を積まない。
 */
export const stockAnnualFinancials = sqliteTable(
  "core_stock_annual_financials",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    stockId: integer("stock_id")
      .references(() => stocks.id, { onDelete: "cascade" })
      .notNull(),
    fiscalYear: integer("fiscal_year").notNull(),
    revenue: real("revenue"),
  },
  (table) => [
    uniqueIndex("idx_core_annual_stock_year").on(table.stockId, table.fiscalYear),
  ]
);

// --- Relations（dialect 非依存。Neon 版と同一） ---

export const stocksRelations = relations(stocks, ({ one, many }) => ({
  annualFinancials: many(stockAnnualFinancials),
  financials: one(stockFinancials, {
    fields: [stocks.id],
    references: [stockFinancials.stockId],
  }),
}));

export const stockFinancialsRelations = relations(stockFinancials, ({ one }) => ({
  stock: one(stocks, {
    fields: [stockFinancials.stockId],
    references: [stocks.id],
  }),
}));

export const stockAnnualFinancialsRelations = relations(
  stockAnnualFinancials,
  ({ one }) => ({
    stock: one(stocks, {
      fields: [stockAnnualFinancials.stockId],
      references: [stocks.id],
    }),
  })
);
