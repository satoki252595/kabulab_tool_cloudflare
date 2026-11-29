/**
 * 005 yuho-quant 固有スキーマ（Cloudflare D1 / SQLite 版 — ADR-0001）。
 *
 * EDINET の有価証券報告書から構造化した「受注高 / 受注残高」を保持する。
 * 銘柄マスタ core は 001 が所有するため **読み取り専用で参照** し、ここでは
 * 再宣言せず共有 core スキーマ（src/shared/db/core-schema）を import する。
 *
 * D1 は 1 DB = 1 SQLite で名前空間が無いため、旧 `yuho_quant` スキーマ名を
 * 接頭辞 `yuho_` に降ろす（documents → yuho_documents 等）。export 名は
 * 不変（yuhoDocuments / orderFacts）なので参照側は変更不要。
 *
 * 設計原則（CLAUDE.md）:
 *   - ルール1: 構造化できなかった有報も parse_status で事実を記録し、架空の
 *     数値で埋めない。
 *   - ルール2: 金額欠損（有報で「－」）は NULL のまま保存する（0 で代替しない）。
 *     is_consolidated も判定不能なら NULL。
 *
 * 方言マッピング（PostgreSQL → SQLite, ADR-0001 §4）:
 *   serial → integer autoIncrement / date → text / boolean → integer(boolean) /
 *   bigint(number) → integer(number) / doublePrecision → real /
 *   timestamp(tz) → integer({mode:'timestamp'})（JS Date を保ち比較が可能）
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

/** 日付一覧の実体と通ごとの完了を保持。未完日を rolling window で削除しない。 */
export const edinetCatchupProgress = sqliteTable("yuho_edinet_catchup_progress", {
  scope: text("scope").notNull(),
  date: text("date").notNull(),
  snapshot: text("snapshot"),
  completedIds: text("completed_ids").notNull().default("[]"),
  pendingIds: text("pending_ids").notNull().default("[]"),
  finished: integer("finished", {mode: "boolean"}).notNull().default(false),
  sealed: integer("sealed", {mode: "boolean"}).notNull().default(false),
  inFlightDocId: text("in_flight_doc_id"),
  revision: integer("revision").notNull().default(0),
  pendingCheckedDate: text("pending_checked_date"),
  updatedAt: integer("updated_at").notNull().default(sql`(unixepoch())`),
}, (t) => [
  primaryKey({columns: [t.scope, t.date]}),
  index("yuho_edinet_progress_queue_idx").on(t.scope, t.finished, t.sealed, t.date),
]);

/** 原日付一覧の変更観測。親の資格・金融値への適用とは分離し、null提出者も残す。 */
export const edinetReportedChanges = sqliteTable("yuho_edinet_reported_changes", {
  sourcePageId: text("source_page_id").notNull(),
  seqNumber: integer("seq_number").notNull(),
  sourceRawSha256: text("source_raw_sha256").notNull(),
  docId: text("doc_id").notNull(),
  parentDocId: text("parent_doc_id"),
  reportedState: text("reported_state").notNull(),
  observationJson: text("observation_json").notNull(),
  /** 完全な原報告と通常identityの両mapが一致した場合だけの報告投影。未取込factsではない。 */
  stockId: integer("stock_id"),
  periodEnd: text("period_end"),
  submittedAt: integer("submitted_at", { mode: "timestamp" }),
}, (t) => [
  primaryKey({ columns: [t.sourcePageId, t.seqNumber] }),
  index("yuho_edinet_reported_doc_idx").on(t.docId),
  index("yuho_edinet_reported_stock_period_idx").on(t.stockId, t.periodEnd, t.submittedAt),
]);

/** 情報修正の完了証拠だけを追記する。原観測は更新せず、未知の完了は解除しない。 */
export const edinetReportedResolutions = sqliteTable("yuho_edinet_reported_resolutions", {
  sourcePageId: text("source_page_id").notNull(),
  seqNumber: integer("seq_number").notNull(),
  sourceRawSha256: text("source_raw_sha256").notNull(),
  observationJson: text("observation_json").notNull(),
  docId: text("doc_id").notNull(),
  metadataSha256: text("metadata_sha256").notNull(),
  proofJson: text("proof_json").notNull(),
  resolvedAt: integer("resolved_at").notNull(),
}, (t) => [
  primaryKey({ columns: [t.sourcePageId, t.seqNumber] }),
  index("yuho_edinet_resolution_input_idx").on(t.docId, t.metadataSha256),
]);

/**
 * 取り込んだ有価証券報告書 1 通 = 1 行。docId が EDINET 上の一意キーで、
 * これを unique にして冪等な再取り込みを保証する。
 */
export const yuhoDocuments = sqliteTable(
  "yuho_documents",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    stockId: integer("stock_id")
      .references(() => stocks.id, { onDelete: "cascade" })
      .notNull(),
    /** 提出者 EDINET コード (例 E02126) */
    edinetCode: text("edinet_code").notNull(),
    /** EDINET 書類 ID (例 S100W6XE) — 冪等キー */
    docId: text("doc_id").notNull().unique(),
    /** 120=有価証券報告書 / 130=訂正有価証券報告書 */
    docTypeCode: text("doc_type_code").notNull(),
    filerName: text("filer_name").notNull(),
    periodStart: text("period_start"),
    /** 会計期末 (YYYY-MM-DD) */
    periodEnd: text("period_end").notNull(),
    submittedAt: integer("submitted_at", { mode: "timestamp" }).notNull(),
    /**
     * 受注構造化の結果。ok_pattern_a|ok_pattern_b|orders_only|
     * table_unrecognized|no_order_table。UI はこれを根拠に
     * 「データなし」「未対応」を正直に表示する (架空値で埋めない)。
     */
    parseStatus: text("parse_status").notNull(),
    /** 抽出元の本文 iXBRL ファイル名 (調査・監査用) */
    honbunFile: text("honbun_file"),
    /**
     * 海外（地域別）売上 構造化の結果。ok_geo_rows|ok_geo_cols|
     * geo_present_unstructured|no_overseas_table|parse_error。受注とは独立に同じ
     * 有報 1 通から構造化する（取込は XBRL を 1 回だけ取得し両方を解く）。未取込は
     * NULL（後方互換: 受注のみ取込済みの旧レコードは NULL のまま）。
     */
    overseasParseStatus: text("overseas_parse_status"),
    /** 海外売上 抽出元の本文 iXBRL ファイル名（調査・監査用）。未取込は NULL */
    overseasHonbunFile: text("overseas_honbun_file"),
    /** 明示された地域注記の省略理由と原文/原典SHA。未検証・未保存はNULL。 */
    overseasOmissionJson: text("overseas_omission_json"),
    /**
     * 定性セクション (事業の内容・リスク等) の抽出結果。ok |
     * no_text_sections | parse_error。CSV (type=5) のみから抽出するので
     * XBRL の有無に依らない。未取込は NULL（後方互換: 既存レコードは
     * バックフィルまで NULL のまま）。
     */
    textParseStatus: text("text_parse_status"),
    /**
     * Notion 側の全文保管行 ID (銘柄親ページ配下「有報テキスト」DB の行)。
     * 有報テキスト本文は D1 に置かず Notion のみ (D1 10GB 上限対策) のため、
     * D1→Notion の追跡はこの ID で行う。未保管は NULL。
     */
    notionDocPageId: text("notion_doc_page_id"),
    /** DB取込イベント。初回INSERTと、全文照合済み本文のpointer/status完成時に更新。同値再読戻しは保持。 */
    ingestedAt: integer("ingested_at", { mode: "timestamp" })
      .default(sql`(unixepoch())`)
      .notNull(),
  },
  (t) => [index("yuho_documents_stock_idx").on(t.stockId)]
);

/**
 * 受注ファクト = (有報, 会計期末, セグメント) 粒度。セグメント別 + 全社合計
 * (segment_kind で区別)。金額は「表の単位そのままの raw」と「円換算」を両方
 * 保持し、欠損は NULL。
 */
export const orderFacts = sqliteTable(
  "yuho_order_facts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    documentId: integer("document_id")
      .references(() => yuhoDocuments.id, { onDelete: "cascade" })
      .notNull(),
    /** 高速クエリ用の非正規化 (チャートは stock 単位で引く) */
    stockId: integer("stock_id")
      .references(() => stocks.id, { onDelete: "cascade" })
      .notNull(),
    /** この行が属する会計期末 */
    fiscalYearEnd: text("fiscal_year_end").notNull(),
    /** 表記そのままのセグメント名 (合計含む) */
    segmentName: text("segment_name").notNull(),
    /** segment | subtotal | total | elimination */
    segmentKind: text("segment_kind").notNull(),
    /** 連結=true / 個別=false / 判定不能=NULL (推測しない) */
    isConsolidated: integer("is_consolidated", { mode: "boolean" }),
    /** 金額単位ラベル (例: 百万円) */
    unitLabel: text("unit_label").notNull(),
    /** 受注高 (表の単位のまま, 欠損=NULL) */
    ordersReceivedRaw: real("orders_received_raw"),
    /** 受注残高/期末繰越高 (表の単位のまま, 欠損=NULL) */
    orderBacklogRaw: real("order_backlog_raw"),
    /** 受注高 (円換算, 欠損=NULL)。SQLite INTEGER は 64bit、円は 2^53 未満で安全 */
    ordersReceivedYen: integer("orders_received_yen", { mode: "number" }),
    /** 受注残高 (円換算, 欠損=NULL) */
    orderBacklogYen: integer("order_backlog_yen", { mode: "number" }),
    /** pattern_a | pattern_b */
    pattern: text("pattern").notNull(),
  },
  (t) => [
    uniqueIndex("order_facts_doc_period_seg_uq").on(
      t.documentId,
      t.fiscalYearEnd,
      t.segmentName
    ),
    index("order_facts_stock_period_idx").on(t.stockId, t.fiscalYearEnd),
  ]
);

/**
 * 海外売上ファクト = (有報, 会計期末, 地域) 粒度。受注ファクトと同じ
 * yuho_documents を親に持つ（同一有報を 1 回取得して受注・海外売上を両方構造化）。
 * region_kind:
 *   - domestic       : 日本/本邦 向け売上高
 *   - overseas       : 個別の海外地域 (北米/欧州/アジア/中国/その他…)
 *   - overseas_total : 海外売上高合計 (= 開示された overseas 行の合計)
 *   - total          : 連結売上高 (外部顧客への売上高/連結) = 比率の分母
 * 金額は raw + 円換算を両方保持し、欠損は NULL（0 で埋めない・ルール2）。
 */
export const overseasSalesFacts = sqliteTable(
  "yuho_overseas_facts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    documentId: integer("document_id")
      .references(() => yuhoDocuments.id, { onDelete: "cascade" })
      .notNull(),
    stockId: integer("stock_id")
      .references(() => stocks.id, { onDelete: "cascade" })
      .notNull(),
    fiscalYearEnd: text("fiscal_year_end").notNull(),
    /** 表記そのままの地域名 (合計含む) */
    regionName: text("region_name").notNull(),
    /** domestic | overseas | overseas_total | total */
    regionKind: text("region_kind").notNull(),
    /** 連結=true / 個別=false / 判定不能=NULL (推測しない) */
    isConsolidated: integer("is_consolidated", { mode: "boolean" }),
    unitLabel: text("unit_label").notNull(),
    /** 売上高 (表の単位のまま, 欠損=NULL) */
    salesRaw: real("sales_raw"),
    /** 売上高 (円換算, 欠損=NULL) */
    salesYen: integer("sales_yen", { mode: "number" }),
    /** 連結売上高に占める割合 (%)。開示/算出があるときのみ。無ければ NULL */
    ratioPct: real("ratio_pct"),
    /** geo_rows | geo_cols | none */
    pattern: text("pattern").notNull(),
  },
  (t) => [
    uniqueIndex("overseas_facts_doc_period_region_uq").on(
      t.documentId,
      t.fiscalYearEnd,
      t.regionName
    ),
    index("overseas_facts_stock_period_idx").on(t.stockId, t.fiscalYearEnd),
    // スクリーニングは region_kind IN ('overseas_total','total'[,'overseas']) を
    // 全銘柄走査する。region_kind 先頭の複合インデックスで対象種だけをシーク。
    index("overseas_facts_kind_stock_idx").on(
      t.regionKind,
      t.stockId,
      t.fiscalYearEnd
    ),
  ]
);

/**
 * 定性セクション = (有報, セクション) 粒度。有報の開示テキスト項目
 * (39 項目。TEXT_SECTIONS が正本) の本文テキストを保持する。
 * 抽出は CSV (type=5) のみ・追加ダウンロードなし。原文の語句は変えず
 * HTML タグ除去・実体参照復号・空白畳み込みだけを行う（要約・言い換えは
 * しない。ルール1）。
 * セクション種の追加は TEXT_SECTIONS に 1 行足すだけで DDL 不要。
 */
export const textSections = sqliteTable(
  "yuho_text_sections",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    documentId: integer("document_id")
      .references(() => yuhoDocuments.id, { onDelete: "cascade" })
      .notNull(),
    /** 高速クエリ用の非正規化 (銘柄単位で最新期を引く) */
    stockId: integer("stock_id")
      .references(() => stocks.id, { onDelete: "cascade" })
      .notNull(),
    /** この行が属する会計期末 */
    fiscalYearEnd: text("fiscal_year_end").notNull(),
    /** TextSectionKey (39 項目。edinet/text-sections.ts の TEXT_SECTIONS が正本) */
    sectionKey: text("section_key").notNull(),
    // 本テーブルは索引のみ (D1 10GB 上限対策。P4 で text 列を DROP)。
    // 本文は Notion (銘柄親ページ配下「有報テキスト」DB) に置き、
    // D1→Notion 追跡は yuho_documents.notion_doc_page_id で行う。
    /** 抽出元の要素 ID (例 jpcrp_cor:BusinessRisksTextBlock。監査用) */
    elementId: text("element_id").notNull(),
    /** 抽出元の項目名 (表記ゆれ前の原文ラベル。監査用) */
    itemName: text("item_name").notNull(),
    /** 抽出元のコンテキスト ID (当期・連結の来歴。監査用) */
    contextId: text("context_id").notNull(),
    /** text の文字数 (UTF-16 単位) */
    charCount: integer("char_count").notNull(),
  },
  (t) => [
    uniqueIndex("text_sections_doc_section_uq").on(
      t.documentId,
      t.sectionKey
    ),
    index("text_sections_stock_section_period_idx").on(
      t.stockId,
      t.sectionKey,
      t.fiscalYearEnd
    ),
  ]
);

/**
 * 時点発行済株式数 (point-in-time shares) = EDINET 有報・四半期報告書・
 * 半期報告書 (各訂正含む) の【発行済株式】表と【自己株式等】表の原文値。
 * 1 行 = 1 文書 × metric × basis × 株式クラス。
 *
 * - 株数は分割調整なしの原文実数 (基準日時点の実株数)。調整は読む側の責務で、
 *   ここへ調整値を書かない (ルール1)。
 * - `disclosed_at` は EDINET 一覧の submitDateTime (JST) を真の UTC epoch 秒へ
 *   変換したもの。point-in-time 参照は「disclosed_at <= 基準日 (JST) の終端」
 *   で未来の開示を混ぜない。原文文字列は `submit_date_time` に保持する。
 * - `class_key` は次元メンバーの QName (次元なしは空文字列)。`share_scope` は
 *   その分類 (ordinary=普通株 / all-classes=次元なし総数 / other-class=その他
 *   種類株式)。自己株式は【自己株式等】の次元なし合計だけを保存し、holder 行
 *   (SequentialNumbersAxis) は内訳として保存しない。
 * - writer は EDINET 株式数ジョブ (scripts/sync/edinet-shares.ts)、reader は
 *   jss-api 内部面の PIT 読み取り口。EDINET 由来のため license_tag は
 *   jss_financials の EDINET 行と同じ 'commercial-ok'。
 */
export const issuedShares = sqliteTable(
  "yuho_issued_shares",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** 銘柄コード4文字 (core_stocks.code と同値。jss_financials と同じ持ち方) */
    code: text("code").notNull(),
    /** EDINET 書類 ID (例 S100ZK83) */
    docId: text("doc_id").notNull(),
    /** 120/130=有報(訂正含む) / 140/150=四半期 / 160/170=半期 */
    docTypeCode: text("doc_type_code").notNull(),
    /** 様式コード。一覧メタがある経路だけ入る (旧保存メタに無い文書は NULL) */
    formCode: text("form_code"),
    /** 基準期間末 (事業年度末 / 四半期末 / 中間期末) 'YYYY-MM-DD' */
    periodEnd: text("period_end").notNull(),
    /** period-end=期末現在 / filing-date=提出日現在 (【発行済株式】表の列) */
    basisKind: text("basis_kind").notNull(),
    /** 株数の基準日。period-end は period_end と同日、filing-date は原文の FilingDateInstant */
    basisDate: text("basis_date").notNull(),
    /** issued=発行済株式総数 / treasury=自己株式等合計 */
    metric: text("metric").notNull(),
    /** ordinary | all-classes | other-class */
    shareScope: text("share_scope").notNull(),
    /** 次元メンバー QName。次元なしは空文字列 */
    classKey: text("class_key").notNull(),
    /** 株数 (原文実数、株単位) */
    shares: integer("shares", { mode: "number" }).notNull(),
    /** 開示日時 (submitDateTime JST → UTC epoch 秒) */
    disclosedAt: integer("disclosed_at").notNull(),
    /** 開示日時の原文 'YYYY-MM-DD HH:MM' (JST) */
    submitDateTime: text("submit_date_time").notNull(),
    /** 抽出元 type1 ZIP の SHA-256 */
    sourceZipSha256: text("source_zip_sha256").notNull(),
    /** Notion 一次データ保管の type1 行 ID (保管経路で確定したときのみ) */
    archivePageId: text("archive_page_id"),
    licenseTag: text("license_tag").notNull(),
    fetchedAt: integer("fetched_at").notNull(),
  },
  (t) => [
    uniqueIndex("yuho_issued_shares_doc_fact_uq").on(
      t.docId,
      t.metric,
      t.basisKind,
      t.classKey
    ),
    index("yuho_issued_shares_code_disclosed_idx").on(t.code, t.disclosedAt),
    index("yuho_issued_shares_code_period_idx").on(t.code, t.periodEnd),
  ]
);

/**
 * 株式数抽出の文書単位の処理台帳 (バックフィルの再開・保留の可視化)。
 * status: ok=1件以上の資格化factを保存 / not-observed=対象要素なし /
 * held=資格を確定できず保留 (reason が必須)。数値を捏造せず、未処理と
 * 保留を区別するために処理した文書は必ず1行残す。
 */
export const issuedSharesDocs = sqliteTable(
  "yuho_issued_shares_docs",
  {
    docId: text("doc_id").primaryKey(),
    code: text("code").notNull(),
    docTypeCode: text("doc_type_code").notNull(),
    periodEnd: text("period_end").notNull(),
    status: text("status").notNull(),
    reason: text("reason"),
    factCount: integer("fact_count").notNull(),
    sourceZipSha256: text("source_zip_sha256"),
    processedAt: integer("processed_at").notNull(),
  },
  (t) => [index("yuho_issued_shares_docs_code_period_idx").on(t.code, t.periodEnd)]
);
