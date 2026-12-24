# 006 ir-catalog — kabulab

**kabulab** プロジェクト群の 006 番。東証上場の個別株の適時開示 (IR /
TDnet) を全量取得し、表題から決定論的にタグ分類して色分け、銘柄ごとに
発表タイミングを時系列マッピングするサービス。

仕様の正本は [docs/006-ir-catalog.md](../../docs/006-ir-catalog.md)。
本ファイルは実装時の規約のみを持つ。

## このサービス固有の絶対ルール (mono-repo CLAUDE.md に追加)

### タグは「表題から確信できた時だけ」付ける

**タグ分類**は `src/services/classify.ts` の **決定論的キーワード規則のみ**で、
**表題から行い本文は取得しない**。どの規則にも当たらない開示は `tags=[]` /
`primary_tag=NULL` のまま保存し、UI/Notion で「未分類」と正直に出す
(ルール1/2)。新しい分類を足すときも「それっぽい語で拾う」のは禁止。
必ず `classify.test.ts` に固定してからタグを追加する。

> ※ タグ分類とは別に、方向が表題で確定しない一部の高シグナルタグに限り
> **PDF 本文のセンチメント (ポジ/ネガ)** を `src/services/pdf-sentiment/` の
> OSS 軽量実装 (数値ルール + kuromoji 形態素解析 + 東北大極性辞書) で判定し、
> `pdf_sentiment*` 4 列へ保存する (クラウド AI API 不使用)。判定不能・対象外は
> `unknown`/`skipped` を正直記録 (捏造しない)。判定用に抽出した本文テキストは
> 同じバイト列を使い回して `ir_disclosure_texts` へ原文保存する
> (二重取得なし。要約・言い換えなし)。詳細は docs/006-ir-catalog.md。

### 方向を捏造しない

「配当予想の修正」「業績予想の修正」は **表題に方向 (増配/減配・
上方/下方) が明示されているときだけ** 方向タグを付ける。明示が
無ければ中立タグ (配当(決定・予想) / 業績予想の修正) に留める。

### ユニバース外は正直に切り捨てる

`company_code` 先頭 4 桁が取込の母集団 (`src/shared/db/active-equity.ts` の
`loadIngestCodeToId`。`core_stocks` から非普通株と、区分が NULL の active 行を除いたもの)
に居ない開示 (ETF/REIT 等・`core_stocks` に無いコード) は取り込まない。上場廃止
(`is_active=0`) の銘柄の開示は取り込む。推測で銘柄を当てない。
除外した件数・理由・tdnetId はログに残す。母集団の定義は変えない。
日次は直近7日を全件 upsert し、公開から40日以内で母集団に入っていて D1 に
行が無い開示だけを追加で挿入する（銘柄追加が開示より遅れても、原本が残る
あいだは日次で入る）。

### サイトに負荷をかけない

TDnet 通信は `tdnet/client.ts` が全リクエストを直列化し最小間隔
750ms を強制。バックフィルは確定済み過去月を API で再取得しない
(Notion key 冪等で判定)。

### Notion: 一次=バッチ確定ファイル / 二次=銘柄別1IR=1行 (ルール6)

設計の詳細は docs/006 の「Notion 記録」節。要点のみ:

- **一次データ**: `recordPrimaryData` で月/当日バッチの確定 JSON 配列
  (`.json`) を実体アップロード (`一次データ｜ir-catalog`)。
- **二次データ**: 親 DB `銘柄一覧｜ir-catalog` → 銘柄ページ配下の子 DB
  `適時開示｜<コード>` に **全 IR・全タグ・1IR=1行** を冪等記録
  (親=ticker / 子行=TDnet ID)。TDnet ID だけが違う同じ PDF (表題・発表日・URL が
  同じ) は既存の行を共有し、URL が違えば別の文書として別の行にする。
  行に開示 PDF 実体を `IR資料` 添付 +
  `IR資料状態` (uploaded/unavailable/too_large/**error**)。
  TDnet 原本の保持は固定 31 日ではない (2026-10-08 実測: 公開後 37 日は
  残存、41 日は 404)。日次は取得を試み、404/非PDF は行を作らず
  `skippedNoFile` として tdnetId をログに残す。一過性失敗は `error` にして
  継続し、再実行の PATCH 更新で収束。PDF の無い `unavailable` のページも終端に
  せず取り直す (不在の確定は D1 `ir_pdf_source_absence` だけが行う)。
- 「1IR=1行を全銘柄全履歴」は rule-6「高頻度・大量取得の境界」の明示的
  逸脱。**ユーザが規模 (IR数十万・数日級) を了承済** (現運用は直近~1ヶ月) の
  設計判断。冪等・再開可能を必ず維持し、日次は `NOTION_BUDGET_MS` で
  打ち切る。予算は `notion_page_id` が空の行だけに使い、公開から
  `TDNET_PDF_RETAIN_DAYS` (40) 日以内の未保存を古い順に拾う。打ち切った
  tdnetId はログに残す。backfill は無制限。40 日を過ぎた未保存の PDF・本文は
  `ir-pdf-backfill.yml` (毎日 00:10 JST、`pnpm ingest:ir-pdf-backfill`) が JPX に
  残る原本から埋める。銘柄ページと子 DB の ID は
  D1 `ir_notion_stock_pages` に残し、次回からその銘柄の Notion 検索を省く。
  使う前に子 DB の parent.page_id が銘柄ページと一致するか GET で確かめる。
  写しが無い・版が違う・ページが無い/アーカイブ済み・親が違うか判定できないときだけ引き直す。
  引き直しても親が一致しない、または判定できないときは停止する。
  readback は省かない。
- Notion 通信は共有 `notion-archive` 経由のみ (api.notion.com 直叩き禁止)。

## ディレクトリ

```
services/ir-catalog/
├── app.ts / base-path.ts
└── src/
    ├── index.ts                  # Hono サブアプリ本体
    ├── db/{client,schema}.ts     # ir_disclosures スキーマ (sqlite-core) + Drizzle
    ├── routes/pages.ts           # SSR + JSON API
    ├── services/
    │   ├── tdnet/{client,types}.ts
    │   ├── classify.ts           # 決定論的タグ分類 (UI/Notion 共通色)
    │   ├── ingest.ts             # バッチ取込 (backfill/cron 共用)
    │   ├── disclosure-text-query.ts  # PDF 本文読み (tdnet_id 指定)
    │   ├── query.ts              # UI クエリ
    │   ├── sentiment.ts          # センチメント表示ヘルパ
    │   └── pdf-sentiment/        # OSS 軽量判定 (rule_v1/dict_v1)
    ├── views/{layout,home,stock-detail,signals,tag-chip}.ts
    └── tests/                    # classify / sentiment / pdf-sentiment / recent-high-signal
└── data-scripts/backfill.ts
```

## コマンド

すべて **リポジトリルート** から実行する (一覧は root README 参照):

```bash
pnpm ir:backfill -- --from=YYYY-MM --to=YYYY-MM  # 全履歴 (冪等・再開可能)
pnpm ingest:ir-tdnet                            # 手動キャッチアップ (通常は catchup.yml)
pnpm ingest:ir-tdnet --resume-from=YYYY-MM-DD --resume-to=YYYY-MM-DD # 保存D1から二次保管のみ再開（両端を含む）
# 単一再開は上記日付に --resume-tdnet-id=<ID> --deadline-at=<1時間以内のUTC ISO時刻・ミリ秒付きZ> を両方付ける。
# 保存行が一意でない・期限切れ・既知の元公式PDF名とredirect先が異なる場合は原本を代用しない。
pnpm ingest:ir-pdf-backfill -- --since=YYYY-MM-DD --until=YYYY-MM-DD --limit=20 # PDF・本文の抜けを過去へさかのぼって埋める (通常は ir-pdf-backfill.yml)
pnpm test / pnpm typecheck / pnpm lint
```
