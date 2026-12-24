# 006 ir-catalog — IRカタログ (適時開示の意味別色分け)

東証上場の **個別株の適時開示 (IR / TDnet)** を全量取得し、表題から
**決定論的に** タグ分類して色分け、銘柄ごとに発表タイミングを時系列
マッピングするサービス。

> kabulab mono-repo (`services/ir-catalog/`) として配置され、
> `https://kabulab-cf.satoki252595.workers.dev/ir-catalog/*` で公開される。

## コンセプト

- 「いつ・どの銘柄が・どんな意味の開示を出したか」を一覧化。増配 /
  上方修正 / 自社株買い / 配当政策の変更 などの **高シグナル開示** を
  色で即判別できる。
- **タグ分類は表題のみ** から決定論的に行う (全量取得が現実的)。どの規則
  にも当たらない開示は **「未分類」** と正直に出す (推測タグを捏造しない —
  ルール1/2)。
- 方向 (増配/減配・上方/下方) は **表題に明示があるときだけ** 付ける。
  「配当予想の修正」等で方向が書かれていなければ中立タグに留める。
- **PDF 本文のセンチメント (ポジ/ネガ) 判定** は、表題だけで方向が確定
  しない一部の高シグナルタグ (業績予想の修正 / 配当(決定・予想) / 特別損益 /
  配当政策の変更 / エクイティファイナンス / 自己株式の処分) に **限り**、
  開示 PDF 本文を取得して **OSS 軽量実装** で判定する (クラウド AI API 不使用・
  利用料ゼロ)。判定不能・対象外は捏造せず `unknown`/`skipped` を正直記録
  (ルール1/2)。詳細は後述の「PDF センチメント判定」節。

## データ取得元 (yanoshin TDnet WebAPI)

| 用途 | エンドポイント |
|---|---|
| 開示一覧 | `GET https://webapi.yanoshin.jp/webapi/tdnet/list/{range}.json?limit=N` |

- `{range}` = `YYYYMMDD` / `YYYYMMDD-YYYYMMDD` / `recent`。
  `?page=N` は**無視される** (変えても常に最新 limit 件)。取込は日単位
  (`{YYYYMMDD}.json?limit=DAY_LIMIT`) で 1 日ずつ全件取得する。
- `total_count` は当該レスポンス件数なので **件数判定に使わない**。
- `company_code` は 5 桁 (例 `72030` → ティッカー `7203`)。先頭 4 桁を
  取り、取込の母集団 (`src/shared/db/active-equity.ts` の `loadIngestCodeToId`) の
  `core_stocks.code` と突合。居なければ **ユニバース外**として正直に除外
  (ETF/REIT 等の非普通株・区分が NULL の active 行・`core_stocks` に無いコード)。
  上場廃止 (`is_active=0`) の銘柄は取り込む。
- 全 TDnet 通信は `tdnet/client.ts` がプロセス内で直列化し最小間隔
  750ms を強制 (サイト負荷回避)。5xx/429 は指数バックオフ、4xx は throw。

## タグ分類 (`src/services/classify.ts`)

決定論的キーワード規則。配列順 = primaryTag 優先順位。高シグナル
(`highSignal`) を上位に並べる。色は UI チップと Notion multi_select で
共有する単一定義。各タグに投資初心者向けバルーン文 (ルール7) を持つ。

**高シグナル**: 上方修正 / 下方修正 / 増配 / 減配・無配 /
配当政策の変更 / 自社株買い / 自己株式の消却。
**その他**: 配当(決定・予想) / 業績予想の修正 / 決算短信 / 特別損益 /
株式分割・併合 / エクイティファイナンス / 自己株式の処分 /
M&A・資本提携 / 月次・速報 / 重要事象(調査等) / 上場・市場区分 /
人事・組織 / 訂正・取消。

## PDF センチメント判定 (`src/services/pdf-sentiment/`)

表題だけで方向が確定しない一部タグに限り、開示 PDF 本文を取得して
ポジ/ネガを **OSS 軽量実装** で判定する (クラウド AI API 不使用)。テキスト
抽出は `unpdf`、判定は `dispatch.ts` が `primary_tag` でエンジンを振り分ける。
日本語の文字対応表 (CMap) は `unpdf` に入っておらず、渡さないと対応表を名前だけで
参照する PDF の文字が例外もなく消えるため、`pdfjs-dist` の公式の表を渡す。
`unpdf` を上げるときは中の pdf.js と `pdfjs-dist` の版をそろえる (試験で固定)。

| 対象タグ | エンジン | 方式 |
|---|---|---|
| 業績予想の修正 | `rule_v1` (forecast) | 数値テーブル抽出 (営業利益等の新旧比較) |
| 配当(決定・予想) | `rule_v1` (dividend) | 配当額テーブル抽出 |
| 特別損益 | `rule_v1` (extra) | 特別損益テーブル抽出 |
| 配当政策の変更 / エクイティファイナンス / 自己株式の処分 | `dict_v1` | kuromoji 形態素解析 + 東北大『日本語評価極性辞書』 |

- 出力: `positive` / `negative` / `mixed` / `unknown` / `skipped`、`score` (-1.0〜+1.0)、`method` (rule_v1/dict_v1)。
- **表題で方向確定済**のタグ (上方修正 / 下方修正 / 増配 / 減配・無配 / 自社株買い / 自己株式の消却 等) や判定不要タグ・未分類は `skipped`。PDF が画像化/抽出 0 文字なら `unknown`。**架空の positive/negative で埋めない** (ルール1/2)。
- ingest 経路 (`ingest.ts`) で算出し DB の `pdf_sentiment*` 4 列へ保存。既存行の再判定は `pnpm ir:backfill -- --rejudge-pdf-sentiment` (terminal でない行を再評価)。
- 判定用に抽出した本文テキストは同じバイト列を使い回して `ir_disclosure_texts` へ原文保存する (二重取得なし。要約・言い換えなし)。`pdf_text_status` (ok / no_text / error、未処理 NULL) で保存結果を追い、error は日次の遡及と `ir-pdf-backfill` が拾い直す。再埋め戻しも `--rejudge-pdf-sentiment` で回収する (ただし TDnet は PDF を ~31 日で purge するため古い開示の本文は取得不能 = 行なし)。

## DB スキーマ (`ir_disclosures`)

単一 D1 `kabulab-cf` に全サービスが接頭辞テーブルで同居。

```
ir_disclosures   1 適時開示 = 1 行 (tdnet_id 一意 = 冪等キー)
  stock_id → core_stocks(id)            -- core は日次 sync が更新。本サービスは読み取り専用
  tdnet_id / company_code / company_name / title
  pubdate / document_url / xbrl_url(nullable) / markets_string
  tags (JSON 文字列・0件可=未分類) / primary_tag(nullable=未分類)
  ingested_at
  -- PDF センチメント (後述。判定対象外/未判定は NULL)
  pdf_sentiment text(nullable)         -- positive / negative / mixed / unknown / skipped
  pdf_sentiment_method text(nullable)  -- rule_v1 / dict_v1
  pdf_sentiment_score real(nullable)   -- -1.0〜+1.0
  pdf_sentiment_at integer(nullable)   -- epoch (SQLite timestamp)
  pdf_text_status text(nullable)       -- ok / no_text / error (本文保存結果。未処理 NULL)
ir_disclosure_texts  1 開示の PDF 本文 = 1 行 (disclosure_id 一意 = 冪等キー)
  disclosure_id → ir_disclosures(id) / tdnet_id (非正規化)
  text (原文全文) / char_count
```

> ⚠️ スキーマ正本は `services/ir-catalog/src/db/schema.ts` (sqlite-core。
> export 名は `disclosures`、実テーブル名は `ir_disclosures`)。実 DB 反映は
> `pnpm db:generate:d1` →
> `wrangler d1 execute kabulab-cf --remote --file=drizzle/d1/<n>.sql`。
> 読取は Worker の `c.env.DB` バインディング。`pdf_sentiment` は NULL 多数の
> ため WHERE 付き部分 index。Neon 期の記述 (手書き SQL
> `drizzle/create-ir-catalog.sql` / `apply-migration.mjs` / pg dialect の
> `drizzle.ir-catalog.config.ts`) は歴史的経緯であり現行では使わない。

## データ取得フロー

1. **全履歴バックフィル (手動)**: `pnpm ir:backfill`
   (`-- --from=YYYY-MM` / `--to=YYYY-MM` / `--ticker=7203` /
   `--no-archive` / `--no-notion-by-stock` / `--refetch-archived` /
   `--rejudge-pdf-sentiment` / `--notion-deadline-hours=N`)。
   月単位で新しい順に遡り、空月が 12 連続したらデータ開始点に到達と
   判断して停止 (推測でなく事実で止める)。tdnet_id / Notion key 冪等で
   **再開可能**。確定済み過去月は API を叩かずスキップ。
   遡及下限は **少なくとも 2010-06** (2026-09-21 に単月プローブで検証:
   2020-06・2015-06・2010-06 のメタデータ取得に成功。コード想定は
   2008-01)。ただし PDF・本文は purge のため直近約 1 ヶ月分のみ。
2. **日次キャッチアップ**: GitHub Actions `catchup.yml` が平日に
   `pnpm ingest:ir-tdnet` (`scripts/sync/ir-tdnet.ts`) を実行。PDF
   センチメントが kuromoji (Node 専用) 依存のため **Node で実行**し、
   D1 へは D1 HTTP API (createD1HttpDb) で書く。共有ロジック
   `src/cron/ir-catalog-tdnet.ts` の `runIrCatalogCatchup` を再利用し、
   直近数日を 1 回で取得 (TDnet は範囲一括取得でシャード分散不要)。
   TDnet はホストが異なり 429 されないためプロキシ不要。失敗しても
   他サービスを壊さず、結果はログに載せ運用者が気づける。

### Notion 記録 (一次データ + 二次データ)

**一次データ (ルール6)**: 取得バッチ (= 月 / 当日) 単位の確定 JSON 配列
(`.json`) を物理アップロード (`一次データ｜ir-catalog`、key 冪等)。DB が
全件の正本。

**二次データ (銘柄ごと階層)**: 親 DB `銘柄一覧｜ir-catalog`
(「バックアップ」配下。1 銘柄 = 1 ページ。列: 銘柄コード[タイトル] /
銘柄名[rich_text・buffett-code リンク] / コード[select]) → 各銘柄ページ
配下に子 DB `適時開示｜<コード>` を自動生成し、その銘柄の
**全適時開示・全タグ・1 IR = 1 行** で冪等記録する。一次データの
D1 格納と同タイミング、TDnet API へ追加負荷なし。冪等キー:
親=ticker / 子行=TDnet ID。暫定採用していた旧フラット DB
`適時開示｜ir-catalog` は初回に **自動で Notion ゴミ箱へ退避**
(D1 から再生可)。

子 DB の列 (タイトル列は Notion 仕様上必ず最左固定。タグはタイトル直後):
開示表題[タイトル] / **タグ[multi_select・色付き・全タグ]** /
代表タグ[select] / IR発表日[date] / 市場[rich_text] /
資料[URL=document_url] / **IR資料[files=開示 PDF 実体]** /
**IR資料状態[select: uploaded/unavailable/too_large/error]** /
**PDF判定[select: positive/negative/mixed/skipped・色は UI チップと整合]** /
TDnet ID[rich_text=冪等キー]。TDnet ID だけが変わって載り直した同じ PDF
(表題・発表日・`資料` の URL が同じ) は、既存の 1 行にまとめる。表題と発表日が
同じでも URL が違えば別の文書として別の行にする。子DB行は銘柄が文脈で確定するため
銘柄コード/銘柄名列は持たない (親ページ側で表現)。Notion API には
列の表示順を設定するエンドポイントが無いため、UI上の最終列順は
一度のドラッグ調整が必要 (プログラムからは保証不可・プラットフォーム制約)。

状態の意味と再実行収束:
- `uploaded` … PDF 実体添付済 (終端・再実行 skip)
- `unavailable` … 前の回では、どちらの取得元にも原本が無かった (404/非PDF)。
  本文が未保存のうちは次の回が取り直し、同じ結果ならページは書き換えない。両方に
  無いことの確定は D1 の不在台帳 `ir_pdf_source_absence` が行う (3日以上・48時間以上)。
  2026-05-20 の取込は TDnet だけを見て作ったため、4-01〜4-10の開示約1,550件に
  この状態が付いたが、原本は JPX に残っている (2026-12-25 に終端の扱いをやめた)
- `too_large` … WS ファイル上限超過 (終端)
- `error` … **一過性失敗** (原本側 5xx/429/timeout/network、または
  Notion 側エッジ遮断が client.ts 再試行後も継続)。**再実行で再取得・
  ページ更新され収束**する (作り直さず PATCH。重複作成なし)。

> ⚠️ TDnet (release.tdnet.info) は開示 PDF を **公開後 ~31 日で purge**
> する。よって物理添付できるのは概ね直近 ~31 日の開示のみ — 日次
> キャッチアップ分は実添付され、全履歴 backfill の過去分は原本が既に
> 存在せず `unavailable` を正直記録する (ファイルは捏造しない・`資料`
> URL 列で出典は担保 — ルール1/2)。JPX「上場会社情報サービス」には同じ
> ファイルが残るため、2026-04-01 以降の分は `ir-pdf-backfill.yml` がそこから
> 埋める (2026-12-24)。

> ℹ️ 大量投入時、Notion 前段の CDN/WAF が一過性 HTML 403 を返すことが
> ある。client.ts は **非 JSON 4xx をエッジ起因の一過性とみなし指数
> バックオフ再試行** する (真正 Notion エラー JSON は従来どおり恒久
> throw で surface)。1 行の最終失敗はバッチ全体を落とさず `error` で
> 可視化し、再実行で収束。backfill は `--notion-deadline-hours=N` で
> 上限を設けると、広域遮断継続時に正直に打ち切り (`(打切)` ログ) →
> 再実行で `error`/未添付行から収束できる。
一次データの D1 格納と **同タイミング** で投入する (手元の items を
そのまま使うため TDnet API へ追加負荷なし)。親は ticker、子行は TDnet ID
で冪等 (全履歴投入が再開可能)。

> ⚠️ 「1 IR = 1 Notion 行」を全銘柄・全履歴で行うのは、ルール6
> 「高頻度・大量取得の境界」が個別大量生成を避ける根拠とした Notion
> 上限/コストに直結する。これは規模 (IR行 数十万・全履歴投入 数日級)
> をユーザが明示了承したうえでの設計判断。冪等・再開可能 (現状の運用
> 方針は「直近 ~1ヶ月」。過去 5 年は不要)。

日次キャッチアップの二次データ投入は GitHub Actions 実行を軽量に保つため
`NOTION_BUDGET_MS`(12分) で必ず打ち切り、残りは WINDOW_DAYS の重なりと
公開から `TDNET_PDF_RETAIN_DAYS`(40日) 以内の未保存、および同じ40日以内で
D1 に行が無い母集団内の開示を、TDnet ID 冪等で翌日以降が回収する
(常態的に打ち切るなら過去ギャップ大 = backfill を回す合図)。
40日を過ぎても PDF か本文が揃っていない開示は `ir-pdf-backfill.yml` が毎日
00:10 JST に埋める (2026-04-01 以降。JPX「上場会社情報サービス」に残る同じ
公式ファイル名の原本を使う)。同じジョブを `recheck_before` 付きで手動起動すると、
抽出器を直す前に保存した本文を読み直し、抜けていた分だけを書き替える。
直近7日は全件を再 upsert し、それより前は欠測行だけを挿入する。
予算は二次フェーズ開始から測る (D1 フェーズの
所要に食われない。開始起点の 50s では 2026-06 以降ほぼ 0 件投入だった)。
backfill は無制限 (再開可能)。Notion 通信は
全て共有 `notion-archive` のレート制御クライアント経由
(api.notion.com を直叩きしない)。`一次データ｜ir-catalog` の `.json`
バッチ archive は従来どおり不変。

## UI

- `/` 検索 (コード/会社名) + タグ色分け凡例 (初心者バルーン付) +
  最近の高シグナル開示。ヒット 0 件は「該当なし」を正直表示。
- `/stock/:code` IR 発表タイミングの月グループ・タグ色分け
  タイムライン。期間 1年/2年/5年/全期間。銘柄名は buffett-code へ
  リンク。加えて **横軸シグナル時系列 SVG** (JS 不要。title 確定=塗り潰し /
  PDF推定=中抜き dashed / TITLE+PDF=外輪) と **シグナルハイライト** 節で、
  title 判定 (確定) と PDF 判定 (推定) を source 付きで混在表示。各行は
  PDF センチメントで左ボーダー色付け、矛盾時は「本文確認推奨」を明示。
  「PDF推定」は確定でない旨と「AI API 不使用 (利用料 0)」をバルーンで明記。
- `/signals` 全銘柄横断の高シグナル一覧。
- `/file/:tdnetId` 開示 PDF の Worker プロキシ。Notionの単一hosted実添付→catalog原URL→同社・同公式PDF名のJPX原本を使う。external／複数添付はNotion保管へ昇格しない。JPX候補はcatalog会社コードと、catalog URL／実redirect先の18桁PDF名からだけ作り、7桁catalog IDや別会社・別期の資料から推測しない。JPXのredirectは追わない。PDF magic・20,000,000B以内・実SHA256を検査し、`X-IR-*`にschema `ir-pdf-provenance-v1`、catalog ID／会社コード／公式PDF ID（実URLで判明した場合のみ）／原公表日時／実取得日時／取得元／公開URL／PDF bytes・SHA／先行経路の失敗codeを返す。Notion署名URLは返さない。全経路失敗はHTTP502と同schemaの`unavailable`／`transient`・安全な取得元別code／HTTP statusを本文と許可headerへ返し、失敗本文を保存しないconsumerも分類を保持できる。古い決算へ差し替えない。
- 既存Notion保管は大容量の従来取得・upload上限を維持し、同じJPX URL resolverだけを再利用する。新JPX取得は同じ子DB行の`IR取得来歴` rich_text（1900字以内JSON、schema `ir-pdf-archive-provenance-v1`）へcatalog ID／会社コード／公表日時／同社JPX実URL／公式18桁ID／初回取得日時／実PDF SHA・bytesを保存する。既存不足列PATCHを使い、新DBは作らない。資料URLと添付済みの行は変更せず、添付全bytesと来歴fresh GETの一致後だけ既存D1 callbackを許可する。proxyは再取得したhosted bytesと来歴のidentity・時刻・SHAを照合し、`X-IR-Archive-Provenance`で公開originだけ返す。矛盾は停止、来歴の無い旧添付は未報告のまま。既存の表題／公開時刻aliasで今回catalog IDと保存origin IDが異なる場合、`archive_catalog_alias`／`X-IR-Archive-Catalog-ID`で区別して502を返す。同一PDF版の追加証拠が無いaliasを今回要求原本の取得成功・財務検証へ昇格しない。[Notion file種別](https://developers.notion.com/reference/file-object)／[rich_textと上限](https://developers.notion.com/reference/request-limits)確認日2026-10-11。
- `/api/stock/:code` JSON。
- デザインは共通 Editorial Swiss Grid (`src/shared/design.ts`)。

## 注意・免責

- 分類は **表題ベース**。内容の最終確認は各開示の原本 (PDF) で行う。
- 「未分類」は推測タグを付けていない開示 (≠分類漏れの黙殺)。
- 出典: TDnet (yanoshin WebAPI)。投資判断は必ず開示原本を確認。
