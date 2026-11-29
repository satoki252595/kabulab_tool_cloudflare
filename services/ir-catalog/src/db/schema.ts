/**
 * 006 ir-catalog 固有スキーマ（Cloudflare D1 / SQLite 版 — ADR-0001）。
 *
 * TDnet (適時開示) の 1 開示 = 1 行。`tdnet_id` が yanoshin TDnet WebAPI 上の
 * 一意キーで、これを unique にして冪等な再取り込みを保証する。
 *
 * 銘柄マスタ core は 001 が所有するため **読み取り専用で参照** し、共有 core
 * スキーマ（src/shared/db/core-schema）を import する。D1 は 1 DB = 1 SQLite で
 * 名前空間が無いため、旧 `ir_catalog` スキーマ名を接頭辞 `ir_` に降ろす
 * （disclosures → ir_disclosures）。export 名は不変。
 *
 * 設計原則 (CLAUDE.md ルール1/2): タイトルからタグを決定論的に分類。当てはまら
 * ない開示は tags=[] / primary_tag=NULL のまま保存し「未分類」と正直に表示する。
 *
 * 方言マッピング（ADR-0001 §4）: serial→integer autoIncrement /
 * text[]→text({mode:'json'}) / timestamp(tz)→integer({mode:'timestamp'}) /
 * real→real。
 */
import { sql } from "drizzle-orm";
import {
  sqliteTable,
  integer,
  text,
  real,
  index,
  uniqueIndex,
  primaryKey,
} from "drizzle-orm/sqlite-core";
import { stocks } from "../../../../src/shared/db/core-schema.js";
import { HIGH_SIGNAL_TAG_LIST_SQL } from "../services/classify.js";

export const disclosures = sqliteTable(
  "ir_disclosures",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** 高速クエリ用 (タイムラインは銘柄単位で引く) */
    stockId: integer("stock_id")
      .references(() => stocks.id, { onDelete: "cascade" })
      .notNull(),
    /** yanoshin TDnet WebAPI の開示 ID — 冪等キー */
    tdnetId: text("tdnet_id").notNull().unique(),
    /** TDnet 表記の 5 桁証券コード */
    companyCode: text("company_code").notNull(),
    /** TDnet 表記の会社名 (原文 provenance として保持。core.stocks の複製ではない) */
    companyName: text("company_name").notNull(),
    /** 開示表題 (原文) */
    title: text("title").notNull(),
    /** 開示日時 (適時開示の pubdate) */
    pubdate: integer("pubdate", { mode: "timestamp" }).notNull(),
    /** 開示資料 (PDF) への yanoshin リダイレクト URL */
    documentUrl: text("document_url").notNull(),
    /** XBRL ZIP の URL (提供されない開示は NULL — 捏造しない) */
    xbrlUrl: text("xbrl_url"),
    /** 上場市場文字列。ETF/投信等で欠落=NULL (捏造しない) */
    marketsString: text("markets_string"),
    /** 決定論的に分類したタグ群（JSON 配列）。0 件可 (= 未分類)。架空タグで埋めない。 */
    tags: text("tags", { mode: "json" }).$type<string[]>().notNull(),
    /** 色分け用の代表タグ。highSignal 優先で1つ。無ければ NULL (UIは「未分類」) */
    primaryTag: text("primary_tag"),
    /** Notion 子DB「適時開示｜<ticker>」上のこの開示行の page id。未投入は NULL */
    notionPageId: text("notion_page_id"),
    /** PDF 本文センチメント判定。positive/negative/mixed/unknown/skipped、未判定=NULL */
    pdfSentiment: text("pdf_sentiment"),
    /** 判定エンジン世代 (rule_v1 / dict_v1)。未判定=NULL */
    pdfSentimentMethod: text("pdf_sentiment_method"),
    /** 集計スコア。rule_v1=1.0/NULL、dict_v1=-1.0〜+1.0 */
    pdfSentimentScore: real("pdf_sentiment_score"),
    /** 判定時刻 (再判定/version 移行検出用) */
    pdfSentimentAt: integer("pdf_sentiment_at", { mode: "timestamp" }),
    /**
     * PDF 本文テキストの保存結果。ok | no_text (PDF はあるが抽出 0 文字:
     * 画像化/暗号化等) | error (保存失敗)。未処理は NULL。
     * テキスト本体は `ir_disclosure_texts` に置く (一覧クエリを重くしない)。
     */
    pdfTextStatus: text("pdf_text_status"),
    ingestedAt: integer("ingested_at", { mode: "timestamp" })
      .default(sql`(unixepoch())`)
      .notNull(),
  },
  (t) => [
    // tdnet_id の列宣言 (.unique()) が自動索引を作るので、 named な重複は持たない (L-45)。
    index("ir_disclosures_stock_pubdate_idx").on(t.stockId, t.pubdate),
    // primary_tag の単独索引は持たない。recentHighSignal 以外に primary_tag で
    // 絞る SQL は無く、残すと planner がそちら + TEMP B-TREE を選び続けて
    // 部分索引が使われない (本番 EXPLAIN で確認。L-50 の後日談)。
    // home/signals の「高シグナル最新 N 件」を引く部分索引 (L-50)。
    // 述語は HIGH_SIGNAL_TAG_LIST_SQL と同じ文字列であること (classify.ts)。
    // 束縛パラメータの IN では planner が部分索引を選ばないので、
    // クエリ側も同じリテラル列で書く。
    index("ir_disclosures_high_signal_pubdate")
      .on(sql`"pubdate" DESC`)
      .where(sql.raw(`"primary_tag" IN (${HIGH_SIGNAL_TAG_LIST_SQL})`)),
  ]
);

/**
 * 開示 PDF の本文テキスト = 1 開示 1 行。センチメント判定用に取得済みの
 * PDF バイト列を使い回す (二重取得なし)。抽出テキストは原文のまま保存し、
 * 要約・言い換えはしない (ルール1)。
 * TDnet の原本保持は固定日数ではない (2026-10-08 実測: 公開後 37 日は残存、
 * 41 日は 404)。消えた開示の本文は取得不能 = 行なし (欠損は欠損のまま。ルール2)。
 */
export const disclosureTexts = sqliteTable(
  "ir_disclosure_texts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    disclosureId: integer("disclosure_id")
      .references(() => disclosures.id, { onDelete: "cascade" })
      .notNull(),
    /** 高速クエリ用の非正規化 (tdnet_id でも引ける) */
    tdnetId: text("tdnet_id").notNull(),
    /** 抽出テキスト全文 */
    text: text("text").notNull(),
    /** text の文字数 (UTF-16 単位) */
    charCount: integer("char_count").notNull(),
  },
  (t) => [
    uniqueIndex("ir_texts_disclosure_uq").on(t.disclosureId),
    index("ir_texts_tdnet_idx").on(t.tdnetId),
  ]
);

/**
 * 銘柄 → Notion 会社ページの写し。catchup が実行ごとに
 * 「銘柄一覧」の検索と子 DB の取得を繰り返さないためのもの。
 * 値は Notion の page id / database id だけで、開示本文は持たない。
 * 子 DB のプロパティを変えたら `schema_version` をコード側で +1 する
 * （古い行は使わず再解決する）。既存表の列は変えない。
 */
/**
 * 自社株買い (自己株式取得) 関連開示の PDF 原本アーカイブ台帳 = 1 開示 1 行。
 *
 * TDnet の原本は公開から約 30〜45 日で消える (2026-10-08 実測: 37 日は残存、
 * 41 日は 404) ため、取得決議・取得状況・取得終了等の PDF バイト列を
 * R2 (`kabulab-cf/tdnet-buyback-pdf/...`) へ日次で退避し、この表に
 * メタデータと R2 キーを残す。書き手は専用ジョブ
 * (`scripts/sync/tdnet-buyback-archive.ts`) のみ。読み手は jss-api-private。
 *
 * - `status=archived`: R2 に原本があり sha256/size が確定している行。
 * - `status=unavailable`: TDnet/JPX 両経路で原本が確定不能 (404 等) だった
 *   行。R2 列は NULL のまま残し、欠損を欠損として記録する (ルール2)。
 *   一過性失敗 (5xx/429/通信断) は行を作らず次回実行が再試行する。
 * - 取得上限 (maxShares/maxAmountYen/periodFrom/periodTo) は PDF 本文から
 *   決定論的に抽出できた値だけを入れる。抽出できなければ NULL で、
 *   `extractionStatus` が理由を区別する (捏造しない。ルール1/2)。
 * - `notionPageId` はルール6 の一次データ記録 (日別バッチ) の page id。
 *   NULL は Notion 記録が未完で、次回実行が R2 原本から記録し直す。
 */
export const buybackPdfArchive = sqliteTable(
  "ir_buyback_pdf_archive",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    disclosureId: integer("disclosure_id")
      .references(() => disclosures.id, { onDelete: "cascade" })
      .notNull(),
    /** yanoshin TDnet WebAPI の開示 ID — 冪等キー */
    tdnetId: text("tdnet_id").notNull().unique(),
    stockId: integer("stock_id")
      .references(() => stocks.id, { onDelete: "cascade" })
      .notNull(),
    /** 4 文字ティッカー (jss-api の絞り込み用に非正規化) */
    ticker: text("ticker").notNull(),
    /** TDnet 表記の 5 桁証券コード (原文) */
    companyCode: text("company_code").notNull(),
    companyName: text("company_name").notNull(),
    /** 開示表題 (原文) */
    title: text("title").notNull(),
    pubdate: integer("pubdate", { mode: "timestamp" }).notNull(),
    /**
     * 開示種別 (タイトルからの決定論的分類):
     * resolution=取得決議 / status=取得状況 / result=取得結果 /
     * completion=取得終了 / change_cancel=変更・中止 / other=その他取得関連
     */
    kind: text("kind").notNull(),
    /** 訂正開示か (0/1)。kind は訂正対象の内容で判定する */
    isCorrection: integer("is_correction").notNull(),
    /** TDnet 一覧が示した資料 URL (原文) */
    documentUrl: text("document_url").notNull(),
    /** archived=原本を R2 に保存済み / unavailable=原本が確定不能 */
    status: text("status").notNull(),
    /** 取得経路 catalog(TDnet) / jpx(JPX ミラー)。unavailable は NULL */
    source: text("source"),
    /** 実際に取得した URL (リダイレクト解決後)。unavailable は NULL */
    resolvedUrl: text("resolved_url"),
    /** unavailable 確定時の HTTP ステータス (判明した場合のみ) */
    httpStatus: integer("http_status"),
    r2Bucket: text("r2_bucket"),
    r2Key: text("r2_key"),
    sha256: text("sha256"),
    sizeBytes: integer("size_bytes"),
    /**
     * 取得上限の抽出結果: ok=株数・金額・期間が揃った /
     * partial=一部のみ / not_found=本文はあるが上限表記が無い /
     * no_text=本文抽出 0 文字 / not_attempted=原本が無く未実施
     */
    extractionStatus: text("extraction_status").notNull(),
    /** 取得する株式の総数 (上限、株) */
    maxShares: integer("max_shares"),
    /** 株式の取得価額の総額 (上限、円) */
    maxAmountYen: integer("max_amount_yen"),
    /** 取得期間の開始日 YYYY-MM-DD (開示原文の日付) */
    periodFrom: text("period_from"),
    /** 取得期間の終了日 YYYY-MM-DD */
    periodTo: text("period_to"),
    /** ルール6: 一次データ記録 (日別バッチ) の Notion page id。未完は NULL */
    notionPageId: text("notion_page_id"),
    archivedAt: integer("archived_at", { mode: "timestamp" })
      .default(sql`(unixepoch())`)
      .notNull(),
  },
  (t) => [
    index("ir_buyback_pdf_pubdate_idx").on(t.pubdate),
    index("ir_buyback_pdf_ticker_pubdate_idx").on(t.ticker, t.pubdate),
    index("ir_buyback_pdf_kind_pubdate_idx").on(t.kind, t.pubdate),
  ]
);

export const notionStockPages = sqliteTable(
  "ir_notion_stock_pages",
  {
    service: text("service").notNull(),
    ticker: text("ticker").notNull(),
    stockPageId: text("stock_page_id").notNull(),
    childDbId: text("child_db_id").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .default(sql`(unixepoch())`)
      .notNull(),
  },
  (t) => [primaryKey({ columns: [t.service, t.ticker] })]
);
