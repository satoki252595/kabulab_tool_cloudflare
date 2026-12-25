import { sql, relations } from "drizzle-orm";
import { sqliteTable, integer, text, real, index } from "drizzle-orm/sqlite-core";
import { stocks as coreStocks } from "../../../../src/shared/db/core-schema.js";
import type { PublicBenefitFacts } from "../public-facts.js";

/**
 * 002 お宝優待 のスキーマ定義（Cloudflare D1 / SQLite 版） — ADR-0001。
 *
 * 銘柄マスタは core.stocks に一本化済み (2026-04)。public.stocks は廃止し、
 * ここからは core.stocks を `stocks` として再 export して UI の query を変えずに
 * 使えるようにしている。
 *
 * D1 は名前空間が無いため、core_stock_financials と衝突しないよう
 * 旧 public.stock_financials / stock_scores は `otakara_` 接頭辞へ降ろす。
 * 優待固有テーブルはそのまま yutai_genres / yutai_benefits。
 */

/** 優待ジャンルマスタ */
export const yutaiGenres = sqliteTable("yutai_genres", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().unique(),
  slug: text("slug").notNull().unique(),
  description: text("description"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .default(sql`(unixepoch())`)
    .notNull(),
});

/**
 * 銘柄マスタ (core.stocks への alias)
 *
 * 既存 app.ts の query は `stocks` シンボルを参照しているので、import パスは
 * そのままで `coreStocks` を再 export する形にすることで差分を最小化している。
 */
export const stocks = coreStocks;

/** 優待情報 — stock_id は core.stocks(id) を参照 */
export const yutaiBenefits = sqliteTable(
  "yutai_benefits",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    stockId: integer("stock_id")
      .references(() => coreStocks.id)
      .notNull(),
    genreId: integer("genre_id")
      .references(() => yutaiGenres.id)
      .notNull(),
    description: text("description").notNull(),
    shortSummary: text("short_summary"),
    /** 原文を公開面へ読ませず、条件・評価保留理由・出典を渡す厳密DTO。 */
    publicFacts: text("public_facts", { mode: "json" }).$type<PublicBenefitFacts>(),
    minShares: integer("min_shares").notNull(),
    /** 1〜12 は実月、0 は公式掲載が「随時」の専用 enum。未知月は保存しない。 */
    recordMonth: integer("record_month").notNull(),
    /** 単発の実基準日 (YYYY-MM-DD)。非NULL行は定常月・年間利回りから除外する。 */
    recordDate: text("record_date"),
    estimatedValue: integer("estimated_value"),
    /**
     * estimated_value の根拠区分 (ルール1: 推定値と企業公表値を機械可読に分離)。
     *   - "company": description に企業が「○○円相当/分」と明示した額 (or
     *     カタログ交換ポイント等、本文から確定できる額)。従来の解釈経路の値。
     *   - "web": 金額表記が無い自社商品について、外部 EC (楽天市場 API) の
     *     実勢価格から推定した参考値。確度は company より低く、UI で「WEB推定」
     *     バッジを必ず付ける。
     *     ⚠️ 2026-09-25 時点: 出典 URL の保持列 `estimate_source_url` は
     *     X-01 で DROP した (writer が常に `null` を書くだけの死に列だった)。
     *     "web" 推定の再構築 (enrich-from-web) は決定 U5-(A) で行わない方針
     *     なので、"web" は今後も付かない見込み。"company" は
     *     `estimated_value` が非 null のときの唯一の実値 (2026-09-25 時点で
     *     本番 8,295 行中 50 行が非 null)。
     * null は estimated_value 自体が null (推定不能) のとき。
     */
    estimateValueSource: text("estimate_value_source"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .default(sql`(unixepoch())`)
      .notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .default(sql`(unixepoch())`)
      .notNull(),
  },
  (table) => [
    index("idx_yutai_benefits_stock_id").on(table.stockId),
    index("idx_yutai_benefits_genre_id").on(table.genreId),
  ]
);

/** 株価・財務データ (1 銘柄 1 行) — stock_id は core.stocks(id) を参照し PK (L-53) */
export const stockFinancials = sqliteTable(
  "otakara_stock_financials",
  {
    stockId: integer("stock_id")
      .primaryKey()
      .references(() => coreStocks.id),
    price: real("price"),
    per: real("per"),
    pbr: real("pbr"),
    dividendYield: real("dividend_yield"),
    eps: real("eps"),
    bps: real("bps"),
    roe: real("roe"),
    roa: real("roa"),
    marketCap: real("market_cap"),
    ma5: real("ma_5"),
    ma25: real("ma_25"),
    ma75: real("ma_75"),
    rsi14: real("rsi_14"),
    macd: real("macd"),
    macdSignal: real("macd_signal"),
    yutaiYield: real("yutai_yield"),
    fetchedAt: integer("fetched_at", { mode: "timestamp" })
      .default(sql`(unixepoch())`)
      .notNull(),
    dataDate: text("data_date").notNull(),
  }
  // stock_id の列宣言 (.unique()) が自動索引を作るので、named な重複は持たない (L-45)。
);

/** スコアリング結果 (1 銘柄 1 行) — stock_id は core.stocks(id) を参照し PK (L-53) */
export const stockScores = sqliteTable(
  "otakara_stock_scores",
  {
    stockId: integer("stock_id")
      .primaryKey()
      .references(() => coreStocks.id),
    fundamentalScore: real("fundamental_score").notNull(),
    technicalScore: real("technical_score").notNull(),
    totalScore: real("total_score").notNull(),
    /**
     * 権利月の集計 (L-51)。`yutai_benefits.record_month` の銘柄ごとの
     * 昇順・重複なし JSON 配列 (例: "[3,9]")。月次 rebuild が書く。
     * /api/screening と /genres/:slug の月フィルターはこの列を引き、
     * benefits 8,295 行の IN 副問合せを打たない。優待なし銘柄は NULL。
     */
    yutaiMonths: text("yutai_months"),
    /**
     * ジャンルの集計 (L-51)。`yutai_benefits.genre_id` の銘柄ごとの
     * 昇順・重複なし JSON 配列。月次 rebuild が書く。優待なし銘柄は NULL。
     */
    yutaiGenreIds: text("yutai_genre_ids"),
    scoredAt: integer("scored_at", { mode: "timestamp" })
      .default(sql`(unixepoch())`)
      .notNull(),
  }
  // stock_id の列宣言 (.unique()) が自動索引を作るので、named な重複は持たない (L-45)。
);

/**
 * 優待の適時開示を読んだ記録 (1 開示 1 行)。
 *
 * 題名に「優待」を含む適時開示 (`ir_disclosures`) のうち、この表に行が無いものが
 * 「まだ反映していない発表」。ops_check がその件数と最古の日を毎日数え、銘柄ページは
 * 発表ごとに反映の有無を出す。writer は `data-scripts/update-from-disclosures.ts` だけ。
 */
export const yutaiDisclosureReviews = sqliteTable("yutai_disclosure_reviews", {
  tdnetId: text("tdnet_id").primaryKey(),
  stockId: integer("stock_id").notNull(),
  /** 読んだ本文 (`ir_disclosure_texts.text`) の SHA-256。 */
  textSha256: text("text_sha256").notNull(),
  /** reflected=優待の行へ反映した / no_change=行は変わらない / held=適用日前・条件待ちで未反映。 */
  outcome: text("outcome", { enum: ["reflected", "no_change", "held"] }).notNull(),
  reason: text("reason").notNull(),
  /** この日 (JST) 以後にもう一度読む。適用日が先の変更・最後の基準日・条件つきの廃止で使う。 */
  recheckOn: text("recheck_on"),
  contractVersion: text("contract_version").notNull(),
  reviewedAt: integer("reviewed_at", { mode: "timestamp" })
    .default(sql`(unixepoch())`)
    .notNull(),
});

// --- Relations ---
//
// app.ts は db.query.stocks.findFirst({ with: { benefits, financials, scores } })
// の形で otakara 固有のリレーションを参照する。coreStocks をここで再 export した上で、
// otakara 用のリレーション集を定義する。

export const stocksRelations = relations(coreStocks, ({ many }) => ({
  benefits: many(yutaiBenefits),
  financials: many(stockFinancials),
  scores: many(stockScores),
}));

export const yutaiGenresRelations = relations(yutaiGenres, ({ many }) => ({
  benefits: many(yutaiBenefits),
}));

export const yutaiBenefitsRelations = relations(yutaiBenefits, ({ one }) => ({
  stock: one(coreStocks, {
    fields: [yutaiBenefits.stockId],
    references: [coreStocks.id],
  }),
  genre: one(yutaiGenres, {
    fields: [yutaiBenefits.genreId],
    references: [yutaiGenres.id],
  }),
}));

export const stockFinancialsRelations = relations(
  stockFinancials,
  ({ one }) => ({
    stock: one(coreStocks, {
      fields: [stockFinancials.stockId],
      references: [coreStocks.id],
    }),
  })
);

export const stockScoresRelations = relations(stockScores, ({ one }) => ({
  stock: one(coreStocks, {
    fields: [stockScores.stockId],
    references: [coreStocks.id],
  }),
}));
