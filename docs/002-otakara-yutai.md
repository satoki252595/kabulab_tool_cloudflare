# 002 お宝優待 — kabulab

割安な株主優待銘柄をファンダメンタルズ × テクニカル分析のスコアリングで発見するサービス。

> kabulab mono-repo (`services/otakara-yutai/`) として配置され、Cloudflare Workers 上で `https://kabulab-cf.satoki252595.workers.dev/otakara-yutai/*` として公開される。

## コンセプト

- 東証対象銘柄の株主優待を分類・スクリーニング
- 独自スコアリング (ファンダ 60% + テクニカル 40%) で「割安な優待銘柄」を自動ランク付け
- モバイルファーストの PWA 対応 UI で投資判断を支援
- 優待内容は原文・受取条件と照合した短縮サマリー (`shortSummary`) をカード表示に活用

## ディレクトリ構成

```
services/otakara-yutai/
├── app.ts                     # Hono サブアプリ — 全 SSR ページ (/, /screening, /genres/:slug,
│                              #   /stocks/:code 等) と /api/screening を保持する単一ファイル構成
├── src/
│   ├── db/
│   │   ├── client.ts          # createDb(c.env.DB) — D1 + Drizzle (drizzle-orm/d1)
│   │   └── schema.ts          # yutai_* / otakara_* 接頭辞テーブル定義
│   │                          # (stocks は core-schema.ts から再 export — 銘柄マスタ統一化)
│   └── tests/                 # scoring は src/shared/ に移動済み、本サービスは他の unit test のみ
├── data-scripts/              # 月次パイプライン + 1 回限りの保守スクリプト
│   ├── fetch-yutai-full.ts             # 月次 ①minkabu 取得 → yutai_benefits + is_yutai
│   ├── export-benefit-descriptions.ts  # 月次 ②ユニーク description 抽出 → JSONL (Notion 一次データ記録)
│   ├── export-summary-tasks.ts         # 月次 ③要約タスク書き出し (要約は外部のクラウド LLM)
│   ├── import-summary-results.ts       # ④LLM の結果を検証し short_summary/estimated_value を D1 反映 (既定 dry-run)
│   ├── summary-tasks.ts / summary-import.ts  # ③④の純ロジック (タスク選定 / 結果検証)
│   ├── grant-amount.ts / estimated-value-guard.ts / amount-reading.ts  # 金額: 表の整形 / 厳密判定 / 1回分の額の読み方
│   ├── private-path.ts / benefit-rows.ts  # 置き場所ガード / D1 読み取り
│   ├── benefit-key.ts / summary-contract.ts  # 上記が共有するキー生成・要約契約
│   ├── yutai-full-import.ts            # fetch-yutai-full の取り込み本体 (純ロジック分離)
│   ├── disclosure-update.ts            # 適時開示からの直近化: 読み手の結果の検証と計画 (純関数)
│   ├── disclosure-body.ts              # 題名に「優待」が無い開示から、本文で変更を知らせるものを選ぶ規則 (純関数)
│   ├── annual-reports.ts               # 同じ直近化で有価証券報告書を読むときの、読む会社の選び方 (純関数)
│   ├── update-from-disclosures.ts      # 同 CLI (tasks / check / apply)
│   └── data/                  # (gitignore) 掲載文を含む作業ファイル: 抽出 JSONL・要約タスク・結果
├── docs/llm-summary-task.md   # クラウド LLM 向けの要約作業仕様書
├── docs/disclosure-update-task.md  # 適時開示から直近化する読み手の作業仕様書
├── CLAUDE.md
└── README.md
```

**過去から変わった点** (2026-09):

- `src/routes/` (5 ファイル) と `src/views/` (8 ファイル)、および `src/types.ts` /
  `src/validators/index.ts` / `src/middleware/index.ts` / `src/middleware/db.ts` を **削除**
  (計 17 ファイル / 4,245 行)。いずれも `app.ts` 単一ファイル構成へ移行した後に
  残っていた**未マウントの並行実装**で、本番エントリ
  (`wrangler.toml` → `worker/entry.ts` → `src/index.ts` → `app.ts`) から到達不能だった。
  `src/views/*.tsx` は overview.md の「ビューは JSX を使わず template literal」という
  mono-repo 方針にも反していた。
- 放置の代償として、D1 (SQLite) が解釈できない `ILIKE` と同一オブジェクト内の
  重複キー 5 箇所を抱えたまま CI が緑だった。再発防止は
  [docs/ci-typecheck-blind-spots.md](./ci-typecheck-blind-spots.md) を参照。
- `src/middleware/db.ts` は `DATABASE_URL` 文字列を `createDb()` に渡す Neon 期の残骸で、
  D1 バインディング経由のみの方針と矛盾していたため削除。`app.ts` はインライン版を使う。

**過去から変わった点** (2026-04):

- 本サービス固有の `yahoo-finance.ts` / `stock-data-sync.ts` / `scoring.ts` / `cron-auth.ts` / `validators/yahoo-finance.ts` / `scripts/sync-and-score.ts` は **削除**。
- `scoring.ts` は [src/shared/scoring.ts](../src/shared/scoring.ts) に移動 (純関数のみ)。DB I/O を伴う `scoreAllStocks` は [src/cron/monthly.ts](../src/cron/monthly.ts) に統合。
- 銘柄マスタを `core.stocks` に一本化 (旧 `public.stocks` は削除、`yutai_benefits.stock_id` の FK を付け替え)。`src/db/schema.ts` は `stocks` シンボルを `coreStocks` の再 export として提供しているので、`app.ts` の既存クエリはそのまま動く。
- 本サービス内の cron ルート `/api/cron/sync-monthly` は廃止。月次 rebuild は GitHub Actions (`stock-sync.yml` の月次 cron → `sync:universe` + `sync:monthly:core`) が代替 (Worker 上の cron ルートは存在しない)。

`app.ts` がモノリシックに全ての SSR ページと内部 API (`/api/screening`) を保持する設計は変わらず。`src/db/` は単一 source of truth として `app.ts` と `data-scripts/` の両方から参照される。

ルート Hono アプリ (`src/index.ts`) は次のようにマウントする:

```ts
import { otakaraYutaiApp, BASE_PATH as OTAKARA_BASE_PATH } from "../services/otakara-yutai/app.js";
app.route(OTAKARA_BASE_PATH, otakaraYutaiApp);
```

PWA 静的アセット (`manifest.json` / `sw.js` / `icon-*.png`) は ルート repo の `public/otakara-yutai/` に配置し、Cloudflare Worker の静的アセット (`ASSETS` バインディング) として配信する。

## DB スキーマ

銘柄マスタは **`core_stocks` を参照** する (2026-04 に `public.stocks` を廃止)。`yutai_benefits.stock_id` / `otakara_stock_financials.stock_id` / `otakara_stock_scores.stock_id` は全て `core_stocks(id)` に対する FK。

```
yutai_genres
├── id / name (UNIQUE) / slug (UNIQUE) / description?
└── created_at

yutai_benefits
├── id          integer PK (autoincrement)
├── stock_id    FK → core_stocks(id)
├── genre_id    FK → yutai_genres   # 行ごとに決める (「ジャンルの決め方」)
├── description     text        # スクレイピング元テキスト (長文)
├── short_summary   text?       # 契約検証済みの短縮文言 (256文字以内)
├── min_shares      integer     # 最低必要株数
├── record_month    integer     # 権利確定月 (1-12)
├── record_date     text?       # 単発の実基準日 (YYYY-MM-DD)。NULL は従来の月表現
├── estimated_value integer?    # 推定金銭価値 (円)
└── created_at / updated_at

otakara_stock_financials
├── stock_id PK + FK → core_stocks(id) (旧サロゲート id は 0018 で撤去)
├── price / per / pbr / dividend_yield / eps / bps   # core から monthly sync でコピー
├── roe / roa / market_cap                           # core から monthly sync でコピー
├── ma_5 / ma_25 / ma_75       # swing_stock_indicators から monthly sync でコピー
├── rsi_14 / macd / macd_signal # swing_stock_indicators から monthly sync でコピー
├── yutai_yield                 # monthly sync で yutai_benefits から算出
├── data_date / fetched_at

otakara_stock_scores
├── stock_id PK + FK → core_stocks(id) (旧サロゲート id は 0018 で撤去)
├── fundamental_score / technical_score / total_score   real (0-100)
├── yutai_months / yutai_genre_ids   text?  # 月次 rebuild が集計する昇順 JSON 配列 (0016。/api/screening の月・ジャンル絞り込み用)
└── scored_at
```

`record_date` がある行は、詳細画面と一覧のカードに実基準日と単発優待の説明を表示し、定常の権利月・年間優待利回りには含めない。月とジャンルの絞り込みには、基準日が来るまでの間だけ載せる (`groupBenefitDisplaySets` に渡す日本時間の今日以降)。過ぎたものは載せない。詳細画面では、過ぎたものを「もう終わった優待」として下に畳む (`renderBenefits`)。日付を月末や毎年の月へ変換しない。不正な暦日や列の欠落は停止する。全量取込は同じ銘柄・掲載文・株数・月の既存実基準日を保持し、単発行を同定できない場合は削除前に停止する。掲載文そのものに「※2026年12月末日限定」と書かれた日付は、文から読み直せるので (`limitedRecordDate`)、文が変わっても止めない。要約契約 `2026-10-02.1` は受取条件に `recordDate` を必須とし、発行後の日付変更も stale として拒否する。

公式の権利時期が「随時」の場合は `record_month=0` の専用値で保存し、「随時」と表示する。0は未取得や暦月を意味せず、実月1〜12との混在表示・不明月・単発日との混在は停止する。年間受取回数を推定しないため年間優待利回りと月別カレンダーから除外し、ジャンル検索には残す。内部APIの外部表現は `record_month=null, schedule=anytime`。要約契約 `2026-10-04.3` もこの受取条件を束縛し、「0月」を拒否する。

**基準日が月末ではない会社は、日付まで表示する** (`closingDayOf` / `recordMonthLabel`。2026-12-26)。優待の権利は「月末」ではなく基準日の株主名簿で決まる。`record_month` は月しか持たないので、6月20日締めの会社の優待を「12月」とだけ出すと、12月末のつもりで買った人は間に合わない。締め日は `jss_financials` の本決算の期末 (有価証券報告書の値だけ。`annualStatementCondition()`) から表示のたびに読み、別の場所には保存しない。

- 直近2期の期末が同じ月日で、月末ではないときだけ「20日締め」のように扱う。会社更生などで1回だけ途中の日に締めた期や、締め日を変えた直後は、日付を出さない (「12月」のまま)。
- 日付を添えるのは、決算の月とその半年後の月だけ。株主名簿の基準日はこの2つに置かれる。それ以外の月は決算日からは分からないので、月だけを出す。
- 銘柄詳細では、開かなくても読める注意書きを出す (`renderRecordDayNote`)。`/api/screening` は `benefitMonths` (数) と `monthLabels` (表示用) の両方を返す。
- 確かめ方: 2026-12-26 に、優待のある1,725社の最新の有価証券報告書「株式事務の概要」にある基準日と突き合わせた。月末ではない32社 (44組) はすべて一致し、月末の会社に日付が付くものは無かった。
- 権利付最終日 (買う期限の日付) は出さない。取引所の休業日の表 (`src/shared/market-calendar.json`) は2027年分までしか無く、それ以降の年を求められると止まるため。

> 過去には `public.stock_history` (月次 PER/PBR 推移) も持っていたが、
> アプリ側から一切参照されていなかったため 2026-04 に削除した。
>
> 過去には `public.stocks` (002 固有の銘柄マスタ) もあったが、2026-04 の refactor で
> `core.stocks` に一本化された。`yutai_benefits` 等の FK は code ベースで remap 済み。

## スコアリングエンジン

### ファンダメンタルスコア (総合の 60%)

| 指標 | 配分 | ロジック |
|---|---|---|
| PER | 25% | <10→100, <15→80, <20→60, <30→40, else 20 |
| PBR | 20% | <0.5→100, <1.0→80, <1.5→60, <2.0→40, else 20 |
| 配当利回り | 25% | >5%→100, ≥4%→80, ≥3%→60, ≥2%→40, ≥1%→20, else 10 |
| ROE | 15% | >15%→100, ≥10→80, ≥5→60, ≥0→40, else 20 |
| 優待利回り | 15% | >5%→100, ≥3→80, ≥2→60, ≥1→40, else 20 |

### テクニカルスコア (総合の 40%)

| 指標 | 配分 | ロジック |
|---|---|---|
| MA25 乖離率 | 45% | 乖離率 <-10→100, <-5→80, <0→60, <5→40, else 20 (下回るほど高スコア) |
| RSI(14) | 35% | <30→100, <40→80, <50→60, <60→40, <70→20, else 10 (売られすぎ=買いシグナル) |
| MACD | 20% | MACD>Signal かつ 両方<0 (底値ゴールデンクロス) →100、MACD>Signal→60、else 20 |

null 指標はウェイト再配分で欠損を補正。実装は [src/shared/scoring.ts](../src/shared/scoring.ts) (純関数)。

MA25は分割・配当調整済み終値の移動平均。比較価格には、同じ日次indicator upsertで
保存した`latest_adjclose`を使い、財務行と同じ日付の場合だけ採用する。通常終値や、
別取得日の値が混じる日足表からの係数推定は使わない。旧NULL・日付不一致・不正値は
MA成分だけを理由付きHOLDとし、有効なRSI/MACDの重みを再配分する。
画面の株価・優待利回りの分母は受領価格を保持し、月次の実行日で株価の日付を進めない。
優待の額面/要約更新では、技術入力は変わらないため保存技術点を保持し、
ファンダメンタルと総合だけを共有式で再計算する。

## SSR ページ

| パス | 内容 |
|---|---|
| `/` | ジャンル一覧、今月/来月注目銘柄 |
| `/genres/:slug` | ジャンル別スクリーニング (ページネーション + フィルタ) |
| `/stocks/:code` | 銘柄詳細 (スコア内訳、財務、優待情報をジャンル→保有段階→商品の 3 階層で表示) |
| `/screening` | スクリーニング一覧 (2026-04: カードスワイプ UI を廃止、一覧のみに統一) |

> 旧 `/months/:month` (月別一覧) と `/search` (銘柄検索) のルートは現行 `app.ts` に無い。月・ジャンルの絞り込みは `/screening` + `/api/screening` のクエリで行う。

## 月次 sync フロー

実装は [src/cron/monthly.ts](../src/cron/monthly.ts)。**Yahoo を 1 回も叩かない**。

```
GitHub Actions 月次
  Phase 1: pnpm sync:universe
           JPX 公式 XLS → core_stocks を東証内国普通株 ~3,700 に同期
           (新規 upsert + name/market/sector 更新 + JPX 基準の対象外化)
  Phase 2: pnpm yutai:fetch
           現行一覧→個別ページ（直列1秒、最初の失敗で後続停止）
           原応答・更新前全優待行をNotionへ物理保管・全バイト照合
           銘柄ごとのD1原子batchで取込。真廃止だけ優待削除・フラグ解除
  Phase 3: pnpm sync:monthly:core
    for each core_stocks (is_active AND is_yutai):   # 優待銘柄のみ ~1,600
      - core_stock_financials から PER/PBR/配当/EPS/BPS/ROE/時価総額 を取得
      - swing_stock_indicators から MA5/25/75 / RSI14 / MACD/Signal を取得
      - yutai_benefits から推定価値合計 → yutai_yield 算出
      - yutai_benefits を銘柄ごとに集計 → yutai_months / yutai_genre_ids (昇順 JSON 配列。L-51)
      - scoreStock(input) でファンダ + テクニカル → 総合スコア
      - otakara_stock_financials と otakara_stock_scores に multi-row upsert (K4a-3)
```

> **母集団について**: 2026-05 に sync 母集団は「優待縛り ~1,600」から **東証プライム／スタンダード／グロースの内国株式（共有4文字コード、約3,700）** へ拡張された (004 financial-math が一般日本株を要するため)。地域市場の単独上場銘柄と5桁種類株は対象外。`core_stocks` には非優待銘柄も含まれるが、002 otakara は一覧・カウント・詳細・スコアいずれも `is_yutai=true` で絞るため、優待サービスとしての見え方は不変。`is_yutai` フラグの writer は優待スクレイパー [services/otakara-yutai/data-scripts/fetch-yutai-full.ts](../services/otakara-yutai/data-scripts/fetch-yutai-full.ts) (core_stocks は削除せず upsert + フラグ更新)。

自動実行: GitHub Actions の [.github/workflows/stock-sync.yml](../.github/workflows/stock-sync.yml) の月次 cron (**毎月10日 01:30 UTC = JST 10:30**) で universe seed → 優待取得・取込 → monthly rebuild が走る。JPXの旧版を翌月分として扱わず、原本未公表・取得失敗では後続を停止する。NodeからD1 RESTで書き込む。

> ※ 日次の Yahoo データ取得は統一 daily sync ([src/cron/daily.ts](../src/cron/daily.ts)) が `core_stock_financials` / `swing_stock_indicators` を更新することで間接的に本サービスにも反映される。本サービス独自の Yahoo 呼び出しはゼロ。

## 適時開示からの直近化 (2026-12-25)

掲載一覧サイトは 2026-11 から自動取得を断っている (HTTP 405)。断られた取得を別の経路で続けることは
しない。以後の新設・変更・廃止は、**会社の適時開示**から反映する。取得元は、毎日保存している
IRカタログの一覧 (`ir_disclosures`) と本文 (`ir_disclosure_texts`) で、新しい通信は増えない。

```
pnpm yutai:disclosure tasks --dir <非公開の作業場所>   # まだ読んでいない開示 + 確認日が来た開示 (D1は読むだけ)
  → 読み手 (外部のエージェント) が read/<コード>.md を読み、results/<コード>.json を書く
  → 別の読み手がもう一度読み、食い違いを本文と原本PDFで決める
pnpm yutai:disclosure check --dir <同じ場所>           # 引用・株数・月・金額・日付の検証 (通信しない)
pnpm yutai:disclosure apply --dir <同じ場所> --execute # 原本と更新前をNotionへ保管 → 1社ずつ原子的に反映
pnpm sync:monthly:core                                  # 利回り・権利月・分野・点数を作り直す
```

- 対象は、題名に「優待」を含む 2026-10-01 以後の開示 (`DISCLOSURE_BASELINE_DATE`)。それより前は
  2026-10-21 の掲載一覧の取得に入っている。
- 題名に「優待」が無い開示も、**本文で優待の変更を知らせていれば対象に入れる** (`disclosure-body.ts`)。配当や
  株式分割のお知らせの一節だけで知らせる会社、「株主プレミアム」のような別の名前で始める会社、題名が長くて
  途中で切れている開示がある。決算短信や説明資料のように発表済みの内容をまとめ直した資料と、同じ日に題名で
  知らせた会社の開示は除く。月に10件ほど増え、多くは `no_change` になる。「優待」という語が本文にも無い
  特典は拾えない (2026-12-26 に「特典」で保存済みの全文を探したときは、該当が無かった)。
- 例外は、起点より前に発表され、**後から始まる**変更。掲載一覧には「株式分割の後に変わる」という予告だけが
  載り、始まった後の内容が無いことがある。会社と日付を指定して読む
  (`tasks --codes 1111,2222 --since 2026-08-01`)。一度読んで確認日を入れた開示は、公表日を問わず、
  その日に読み残しへ戻る。
- 読んだ開示は台帳 `yutai_disclosure_reviews` に 1 件 1 行で残す: 扱い (反映した / 変わらない /
  まだ始まっていない)、理由、次に確認する日。本文の SHA も持ち、本文が後から変われば別の作業になる。
- **行は「作業日のあと最初に来る基準日に受け取れる内容」を表す**。始まるのが先の変更、株式分割の後の
  株数で書かれた変更、公開買付けの成立を条件にした廃止は、行を変えずに確認日だけを入れる。
- 株式分割に合わせて株数を書き直しただけの変更は、行を作り直さずに株数だけを読み替える (`rescale`)。何倍に
  するかと効力発生日は開示の文から機械が読み、「実質的な変更は無い」と書かれていることと、分割前後の最低の
  株数が本文にあることを確かめる。新しい表が画像でしか載っていない開示でも直せる。
- 1 回限りの優待、次の基準日で終わる優待、初回だけ内容や条件が違う優待の初回は `record_date` に日付を
  入れる。その日を過ぎると定例の優待として数えない。初回の違いが、もう過ぎた基準日の記録の数え方だけ
  なら (これから買う人の条件は同じ)、定例の行のまま変えない。
- 行の由来は `public_facts` の版で分かる。会社の資料を読んだ行は v8 で、出典に資料の種類
  (`tdnet_disclosure` か `edinet_annual_report`)・番号・公表日時・原本の場所・本文の SHA を持つ。画面は
  v8 の行を「会社の適時開示」か「会社の有価証券報告書」、それ以外を掲載サイトの情報として示す。
  銘柄詳細の「優待についての会社の発表」には、適時開示が反映済みかどうかと原本への入口を並べる
  (起点より前の開示は、読んだ記録があるものだけ。題名に「優待」が無い開示は、読んで優待に関わると
  分かったものだけ)。
- 金額は掲載サイトの行と同じ厳密判定 (`qualifyCompanyValue`) だけで決める。保有期間や
  選ぶ物で額が変わる優待と、円の換算が書かれていないポイントは `null` のまま (利回りに入れない)。
- 反映は共有の書き込み担当 (R2 の owner) を取り、開始の予約を残してから 1 社ずつ原子的に行う。
  途中で応答が分からなくなったら予約を残して止まる。**自動で送り直さない**。
- 新しさの点検 (`ops_check` の `yutai_benefits`) は、「まだ読んでいない優待の開示」か「確認日を過ぎた
  開示」のうち最も古いものの日数を見る。14 日で注意、30 日で異常。まだ読んでいない開示は題名だけで数え、
  本文までは探さない (本文の検索は `tasks` を動かしたときに行う)。
- 掲載一覧の取得が再び動いたときは、これまでどおり掲載の内容で作り直す。適時開示から入れた 1 回限りの
  行だけは、掲載に無くてもそのまま残す。

### 適時開示に出ない変更 (有価証券報告書)

品物の値上げや、配る月の違いのような小さな変更は、適時開示に出ないことがある。そのときは年 1 回の
有価証券報告書の「提出会社の株式事務の概要」にある「株主に対する特典」にだけ載る。適時開示と同じ
検証と反映の道具で、出典だけを変えて読む。

```
uv run --frozen --env-file .env --project pipeline python \
  pipeline/scripts/export_yutai_annual_reports.py --out <作業場所>/reports.jsonl   # 保管済みの原本から欄を取り出す
pnpm yutai:disclosure tasks --dir <別の作業場所> --reports <作業場所>/reports.jsonl  # 以後は適時開示と同じ
```

- 原本は、毎日の `edinet_daily` が保管したもの。新しい通信は EDINET へ出さない。優待の行が無い会社も
  含めて、上場中の全社の最新と 1 期前を取り出す。
- 読むのは、2026-12-26 以後に提出され、1 期前から文が変わり、まだ読んでいない報告書
  (`ANNUAL_REPORT_BASELINE`)。それより前は 2026-12-26 に全社を今の行と突き合わせた。
  会社を指定すれば (`--codes`)、時期を問わずに読める。
- **報告書は古いことがある**。決算期末より後の適時開示のほうが新しい。読んでいない適時開示がある会社は
  書き出さず、読んだ後の会社には期末より後の優待の発表の題名を添える。
- 報告書に優待の記載が無いことは、廃止の根拠にしない (書いていない会社が 361 社ある)。

手順は [skill `yutai-disclosure-update`](../.claude/skills/yutai-disclosure-update/SKILL.md)、
読み方は [作業仕様書](../services/otakara-yutai/docs/disclosure-update-task.md)。

## 金額と利回りの数え方 (2026-12-26)

優待の額は、掲載文に書かれた「1 回の付与で受け取る全体の額」だけを入れる。人によって額が変わる優待は、
いちばん控えめな額を 1 つ選び、どれを選んだかを画面に添える。書かれた額から決まらなければ空欄にして、
理由を出す。利回りの過大表示を避けるため、迷う形は空欄に倒す。

**額の読み方** ([`grant-amount.ts`](../services/otakara-yutai/data-scripts/grant-amount.ts) →
[`estimated-value-guard.ts`](../services/otakara-yutai/data-scripts/estimated-value-guard.ts) →
[`amount-reading.ts`](../services/otakara-yutai/data-scripts/amount-reading.ts))

- 単価と枚数は掛けた額にする。離れた行でも、単価が 1 種類で枚数の行が 1 つなら掛ける
  (「20枚」+「※1枚当たり500円相当」→ 10,000円)。
- 総額と内訳が両方あるときは、計算が合う場合だけ総額 1 つとして読む (「3,000円相当(500円券×6枚)」)。
- 「A 2,500円相当とB 2,500円相当」のように品が 2 つ届く文は、同じ額でも片方の額にしない。「合計5,000円相当」まで
  書かれていて計算が合えば、その合計を入れる。合計が無ければ空欄 (足してよいかは文から決まらない)。
- 1 回の権利を何回かに分けて届ける優待は、受け取る合計にする (権利月が 1 つで「3,000円相当を年6回（年18,000円相当）」
  → 18,000円)。権利月と同じ回数だけ届くなら、1 回分のまま。
- 単価だけの額、1 枚の額か全体の額か決まらない額、申込み・契約・初回の登録をした人だけの額、「5回受診するごとに」の
  ように使った回数で付く額、実施しない・まだ始まっていない優待の額、「100株ごとに」の額を多い株数の行に当てた額は入れない。
- 額だけの行 (「3,000円相当」) の後に続く品の一覧・使い方・申込みの説明は、額を変えない。「1円単位で利用可」
  「カタログから 1 点を選択」「約 6 か月」のような語があるだけでは空欄にしない。
- 保有期間で額が変わる優待は、いちばん短い期間の額を入れる。画面には「持ち始めの額」「1年以上保有の額」と添える。
- 選ぶ物で額が変わる優待は、額の書かれた物のうちいちばん低い額を入れ、「選ぶ物で変わる」と添える。どれを選んでも
  同じ額なら何も添えない。寄付の額は数えない。額の書かれていない物や割引も選べるときは、同じように添える。
- 「約」「≒」の付いた額は、書かれた額をそのまま入れ、画面でも「約」を付ける。
- ポイントは、「1ポイント=1円」のように円の換算が書かれているときだけ円で読む。
- 割引率、抽選、使うときに払う料金、届く月が分かれる額、2 つ以上選ぶ優待で額が違うもの、長く持つ人だけに足される額は空欄。

どの額を選んだかは公開条件の `valueBasis` に残す (`shortest_holding` と月数・`lowest_choice`・`approximate`。1 つに決まる額には
付けない)。画面と、内部 API の `/v1/yutai/:code` (別に配備する Worker `jss-api-private`) が同じ
[`src/public-facts.ts`](../services/otakara-yutai/src/public-facts.ts) で読む。形や理由の種類を変えたら、値を書く前に
`jss-api-private` を配備する。先に書くと、内部 API がその銘柄でエラーになる (2026-12-25〜26 に実際に起きた)。

**利回りに数える行** ([`yield-scope.ts`](../services/otakara-yutai/data-scripts/yield-scope.ts))

分子は「最少の株数を買った人が、1 年に受け取る額」。同じ株数の行を 1 年分足すが、次の行は足さない。

- 一回限りの優待 (`record_date` がある行と、文に「※2026年12月末日限定」とある行)。対象の基準日が全部並べて書かれた
  期間限定の優待と、一度実施して次の回は「検討」「未定」とだけ書かれた優待、見出しに実施した回の日付がある
  抽選、受け取れる株主を年つきの 1 つの日付だけで書いた優待 (「※2026年8月末現在、…を保有する株主」) も
  同じに扱う。見出しに「※2026年9月まで」とある内容は、その月が過ぎたら最後の回の日付を付けて外す
  (`endedRecordDate`)
- 数年に 1 回の優待 (「5年ごと」)
- もらえない権利月の行 (権利月は 3 月と 9 月だが「3月末のみ」)
- 長く持つ人だけの上乗せ (必要な保有期間が最も短い行だけを足す)

月次の再構築 (`src/cron/monthly.ts`) と個別の再計算 (`recompute-yields.ts`) は、同じ `yieldBenefit` で行を
選び、同じ `calcYutaiYield` で割る。

**規則を変えたとき**は、保存済みの全行を読み直して揃える。通信するのは D1 と Notion だけ。

```
pnpm yutai:values --dir <非公開の作業場所>             # 変わる行と理由の一覧 (D1は読むだけ)
pnpm yutai:values --dir <同じ場所> --execute           # 更新前と計画をNotionへ保管 → 1社ずつ原子的に反映
pnpm sync:monthly:core                                  # 利回り・点数・ジャンルの絞り込みを作り直す
```

直すのは額・額の出典・一回限りの基準日・公開条件 (`public_facts`)・ジャンルだけで、掲載文と要約には触らない。
反映の手順は適時開示からの直近化と同じ (`benefit-publishing.ts`)。途中で応答が分からなくなったら、
予約を残して止まり、自動で送り直さない。

どの反映の後も `pnpm yutai:verify` で、全社の銘柄ページと内部API が、保存した行と同じ内容を返すかを確かめる
([`verify-published.ts`](../services/otakara-yutai/data-scripts/verify-published.ts))。読むだけで、約40秒かかる。
内部API は別の Worker でマージしても配備されないため、公開条件の形を変えた後に配備を忘れると、
その会社の応答だけがエラーになる。

## ジャンルの決め方 (2026-12-26)

ジャンルは優待の 1 行ごとに決める。規則は
[`benefit-genre.ts`](../services/otakara-yutai/data-scripts/benefit-genre.ts)、ジャンルの名前と説明の正本は
[`genres.ts`](../services/otakara-yutai/data-scripts/genres.ts) (取込と反映のたびに `yutai_genres` へ写す)。

もとは会社ごとに 1 つだけ付けていた。QUOカードと自社製品を出す会社は自社製品まで「QUOカード」に入り、
キーワードの表に無い品 (「デジタルギフト」など) は「その他」に落ち、ジャンル別の一覧から多くの銘柄が漏れていた。

- 見る順番は、見出しの品名 → その行の説明文 → 会社ごとの表・本文 → 業種。業種は、公開してよい EDINET の
  区分 (`core_stocks.sector33`) だけを使う。
- 1 行に付くジャンルは 1 つ。選べる優待は、先に書かれている品にする。
- 分からないものは近いジャンルへ寄せず「その他」にする。
- 会社ごとの表 (`COUPON_OF`・`GOODS_OF`) は、「株主優待券」とだけ書く飲食店のように、文からは何の店・何の製品か
  分からない会社だけに使う。
- 適時開示から入れた行は、開示を読んだ人が選んだジャンルを使う。見出しの品名だけで決まるときは規則に揃える。
- 説明文がまだ無い行は、掲載文の注記より前を読む。説明文が付いた後の取込か `yutai:values` で決め直す。

2026-12-26 に、優待 2,180 種類すべてを、規則を見ていない読み手 (エージェント 4 つで分担) に読ませて突き合わせた。
読み手の答え (迷うものは 2 つまで) に入る割合は、元の決め方の 51.7% に対して 99.5%。食い違いを 1 件ずつ見て
規則を直した後の数字なので、新しく載る優待ではこれより下がる。残った 11 件は、どちらとも取れるもの。

規則を変えたときは、額と同じく `pnpm yutai:values` で変わる行を見てから反映する。

## 優待データの短縮サマリー (`shortSummary`)

変更・未要約の優待は、Linux/GitHub Actionsの毎日04:17 JSTの本文job終了後に最大60群ずつ通常CLIで処理する。通常は決定的compilerだけを使い、モデルは使用しない。意味判断が必要な群は明示した手動レビューの保存結果を同じ共有publisherへ渡す。旧Macの自動起動は廃止し、受入済みの固定Mac runtimeを自動更新しない。手順は[機械公開](mechanical-publishing.md)と[Mac月次手動](mac-monthly-manual.md)を参照。

生成するのは `shortSummary` だけ。`estimatedValue` は既存の `qualifyCompanyValue` で一意に認定できた企業提示の1回分額面だけを採用し、曖昧なものは理由とともにNULLを保持する。原文・受取条件と異なる単位付き数値、256字超、転載、内部ラベル、旧版結果を同じ共有契約で拒否する。通常再取込のcarryも同じ長さ・注記・文体・内部記号の契約を検査する。拒否された群は前値を保持し、未処理数を記録して非0終了する。private進捗で先頭の拒否群が後続を永久に妨げないようにする。

契約`2026-12-26.16`の256字は重要条件を保持するための共有上限であり、DBの物理制約ではない。詳細は全文、一覧カードは既存の80字clipと省略記号で表示する。上限変更前の保存snapshot全7,728行では最長119字で、上限変更だけで既存要約を新たに有効扱いする行はない。この実測を未確認の旧長文の受入証明には用いず、新しい結果は現行taskから全共有検証を通す。

説明文には**何がもらえるか (品名) と量**が必ず要る。数字の照合だけでは「3,000円相当」のように品名の無い文や、QUOカードを「カタログギフト」と書いた文が通るため、版`2026-12-26.14`から`summary-items.ts`で品名と量を見出し・本文に照らす。合わない既存の説明は日次の対象に戻し、合わない結果は取込ではじく。見出しに品名が並ぶ掲載文 (`QUOカード、優待品`) は、株数によってもらえる物が違うので、並んだうちの 1 つか、本文に書かれた品名があればよい。見出しに品名があり本文が額・枚数・保有期間だけの掲載文は、`headed-summary.ts`が「品名 + 量」をそのまま並べて作る (モデルは使わない。額は従来どおり共有判定だけで決める)。品を選ぶことや寄付に替えられることが注記にだけあるときは、短く言い添える。版`2026-12-26.16`からは、受け取れるかどうかに関係の無い期間 (段の区切りの言い直し・別の株数の段の数え方) と、選択ではない「または」(記載または登録・変更または廃止) を、説明文に求めない。求めると「1年以上でも対象外」のような逆の意味に読める文になっていた。同じ版から、会社の開示額として 1 つに決まった額を説明文の数字で説明できない組 (別の株数の量を書いた文) も作り直しに選び、取込ではじく。作れない群は保留し、`pnpm yutai:summary:export`で書き出してレビュー済みの結果を`pnpm yutai:summary:local --reviewed-tasks …`で入れる。いまの説明が契約どおりでも内容を直したいときは、書き出しに`--retask-keys`を付ける。

アークランズ9842は、元提供元と公式HTML/券額面PNG/店舗案内PDF/IRニュースの関連開示リンク/導入PDF/統合日程変更PDFを束縛した3全文だけを処理する。100/200/1000株・2月末/8月末の6行、550円券2/4/20枚の1回額1100/2200/11000円は既存の額面判定を通し、税換算はしない。2月分は同年5月下旬頃、8月分は同年10月下旬頃発送、2026年8月末分だけの2027年5月31日期限、海外/券売機等の除外とエバーアクションの印付き店は持帰りのみという利用制限、2023年株式交換/2024年初回と2026年公表の統合効力日未定を保持する。明示保存mode `--adopt-arclands-source` は全原本・全4表PREの完全SHAを要求し、旧200株要約を含む全6行を同じ銘柄batchで更新、通常の利回り/score再計算と全列CASを共用する。完全同値はSQL0、部分状態・派生値だけの追加修復・unknownの再送は拒否する。研究原本の未保管状態を本番保管済みと扱わない。

9種類の優待券を含む対応済み全文は、全文SHAに束縛した完全な定型要約だけを通常compilerで生成する。全9種類の内容と重要条件を保持し、実recipientが単一の100株・7月・単発基準日なしの場合だけ共有照合する。種類や条件の省略・追加、全文・recipientの変更はHOLDし、割引等を受取額へ換算せず推定額はNULLを保持する。

8336の正常月次取得は、元提供元を保全したうえで公式HTML・導入PDFの全文を資格化し、3月の3段階を同じ通常取込へ渡す。両公式原本と元提供元は実体添付し、URL・受信日時・SHA・新本文との対応を通常アーカイブで照合する。2027年の半年/2回と2028年以降の1年/3回以上、歴史保有200株と同一株主番号、選択・預金・国内配送を定型要約にも保持する。未知の原本変更はHOLDし、初回2026年9月30日の単発追加は専用modeで別に扱う。

既存3月3行の訂正だけは、全市場を取得せず、同じparser/canonical/compilerを使う明示modeへ保存原本packet・全4表PREと各完全SHAを渡す。

```bash
nix develop --offline --no-write-lock-file --command pnpm yutai:fetch \
  --adopt-musashino-source --saved-source=<private packet.json> --saved-source-sha256=<64桁SHA> \
  --expected-pre=<private 全4表PRE.json> --expected-pre-sha256=<64桁SHA> --state-dir=<新規private state>
```

packetは`version:1`、元provider原本の`providerArchiveKey`/`providerArchiveSha256`/`providerBatchFetchedAt`と、provider HTML・公式HTML・導入PDFの順の`pages`を持つ。各pageは通常rawと同じ`url/receivedAt/status/contentType/byteLength/bodyBase64`。固定した2026-10-21 providerの全原本SHAと8336本文bytesを資格化し、新公式の全文を同じ通常parserへ通す。raw packet・原文をGitへ入れない。

このmodeは8336全3tier・ID62011/62012/62013・旧3全文SHA・単発日なしへ限定し、fresh全4表と期待PREを照合してから、既存共有writerと全列CASで3UPDATEだけを原子適用する。ID/genre/月/date/created_atと非対象列を保持し、通常の利回り・スコア計算が他列更新を要求した場合は停止する。同じ原本のPOST再計画はSQL0。原本・PRE・POSTは共有の実体保管と全bytes読戻しが必須で、不明結果や既存stateは自動再送せず保全する。原本取得・実装検証だけを、本番Notion保管・現存3行の適用完了とは扱わない。

5243 noteも通常取得で元提供元・公式FAQ・導入PDFを別原本として保持し、資格済み全文から11月末の100株/200株2段階を採用する。5月末は継続名簿の中間日で、優待行を追加しない。同一番号100株以上の3回連続記録、初回の歴史日付、2月の招集通知同封予定、有料記事購入用ポイントとサービス内レートを保持し、推定額は通常の金額guardで両行NULLとする。現存2行の訂正は同じ上記CLIのフラグを`--adopt-note-source`へ替え、note専用packetと期待PREを渡す。ID59703/59704・旧2本文SHA・100株行の既存要約を束縛し、同じ全4表CASで2UPDATEだけを行う。5月行・初回行の追加や現金評価はしない。原本変更はHOLDし、実体保管と訂正の完了は別途受入まで未完とする。

3045カワサキは元提供元・公式案内HTML・拡充PDF全2ページを別原本として資格化し、100株/300株の2月・8月の年次4行を通常取込へ渡す。PDF表の注番号と金額のセル境界を保ち、変更前のEC・ホテル両方の額面、2027年2月28日基準からの半年/3年別額面、同一株主番号の名簿2回/7回、既保有への遡及、5月/11月同封予定と初回2027年5月中旬発送予定を保持する。旧提供元の6月表記は原本に残し、新本文へ混ぜない。推定額は通常guardでNULL。公開factsは厳密DTO v7で変更前の保有期間を「記載なし」とし、半年/3年は拡充後の期間として表示する。変更前の保有不要や本人への適用を確定しない。訂正は同じCLIの`--adopt-kawasaki-source`へ専用packetと期待PREを渡し、ID57774–57777・旧2全文SHA・全4表CASに束縛した4UPDATEだけを行う。同値SQL0・翌月carry・実体保管/読戻しを共用し、新規行は追加しない。原本物理保管と本番4行適用は未実施。

初回2026年9月30日の3段階は、現存要約のpending群とは別の実日付付き単発として扱う。上の3月訂正の完全POST受入・保管完了・結果不明解消後だけ、同じ固定packetとfresh全4表PREを別の新規stateへ渡し、フラグを`--add-musashino-initial-event`へ替える。両フラグの同時指定は拒否する。初回は保有期間の定めなし・同日の株主名簿200株以上、3tierの贈答・カタログ選択・共通預金優待・国内配送・分割後株数を保持し、`recordMonth=9`と実日付`recordDate=2026-09-30`の3INSERTだけを計画する。年次9月へ合成せず、推定額/出典はNULL。DB実採番IDだけを全列post-CASへ反映し、既存3月行/他3表は不変。完全同値再入はSQL0、部分・重複・別日・原本/主体driftはHOLDする。通常翌月は実取得日の日本日付より前の単発を原ID・全列のまま保持し、年間利回り・月カレンダーへ含めない。

初回の公開条件は専用の厳密DTO v6で`holding=false`と「当該初回は保有期間の定めなし」を明示し、名簿条件の200株と実日付を保持する。一般の「掲載に保有条件が見当たらない」状態や長期保有必須へ読み替えず、本人への適用は確認済みとしない。生成は上記の公式初回3全文だけで、年次3行のDTOは変えない。

入力・生成結果・適用計画・PRE/POSTはprivateに保存し、D1更新前のNotion実体保管と全バイト照合、銘柄単位の原子適用、実POST再読を必須にする。未確定の書込みやPOST保管の失敗は保留マーカーを残し、翌日の自動再送を止める。対象0群ならモデル・Notion・業務書込みは0。TypeSafeの設定は変更しない。

外部エージェントによる個別修復にも、次の既存経路を引き続き使える。

1. `pnpm yutai:summary:export` が要約の要る `(銘柄, 掲載文)` をタスク JSONL に書き出す (要約が NULL / 既存要約が契約違反。`--violations-only` で後者だけ)。`--retask-keys` で内容キー指定の作り直し (`rework`) も出せる (2026-09-28。契約上有効だが別群の要約・tier 違いの修復用)。
2. 外部エージェントが [作業仕様書](../services/otakara-yutai/docs/llm-summary-task.md) に従って結果 JSONL を返す。
3. 保存結果の採用は通常の `pnpm yutai:summary:local` へtasks/results両ファイルと全SHAを明示し、共有publisherで要約契約・厳密金額判定・掲載文と全受取条件・契約版を検証する。[作業仕様書](../services/otakara-yutai/docs/llm-summary-task.md)の手動コマンドを使い、退役したstandalone importの`--apply`は使わない。金額は原文で一意に裏づけられた1回分の全体額だけを`company`へ採用し、ポイント換算・選択肢の代表額・任意合算・年間額の各月への流用はしない。通常の同一入力/CAS/全POSTと利回り・スコア再計算を共用し、`data_date`を保護する。未知の結果を再送しない。

fetch (`fetch-yutai-full.ts`) は掲載文・株数・権利月が一致する解釈だけを持ち越す。現在の表見出し・全受取条件の群を同じ厳密判定へ渡し、不認定の旧値は持ち越さない。要約を持ち越した行の金額は、現在の掲載原文・表ローカルの月条件をいまの規則で読んだ額 (公開条件の額と同じ) に揃え、読めなければ金額と出典をともに `null` にする。未対応出典の非NULL値は削除前に停止する。取込終了時には利回りとスコアも再計算する。月次・再計算もこの共通判定を通る金額だけを使い、値不明を0円として計算しない。

タスク / 結果ファイルは掲載文を含むので gitignore 済みの `data-scripts/data/` かリポジトリ外にしか置けない (`private-path.ts` が git に確かめて止める)。

旧ローカル経路には長さチェックの退路があり、契約違反の要約85行を残していた。現行の自動経路には切詰めや有料APIへの切替を入れず、外部修復と同じ契約・金額判定・原子適用を使う。ローカルの電力・実行時間は無料とは扱わず、追加のモデルAPI従量課金が無いことと区別する。

- 例: `"QUOカード 1,000円相当"` / `"ゼンショー食事券 6,000円(年12,000円)"` / `"高島屋10%割引(限度30万円)"`
- `estimatedValue`: その権利月に受け取る優待全体の1回分の円建て額面。原文から一意に決められないものは `null`
- カード一覧: `shortSummary` を `" / "` 区切りで表示
- 銘柄詳細: `shortSummary` のみを表示する。`description` は出典サイトの掲載文そのもので、
  規約上の再掲不可のため**公開面には出さない** (推定額の算出など内部処理専用。
  `app.ts` の `publicSummary()` と `public-summary-safety.test.ts` で固定)

## スクリーニングのページングと総件数 (2026-09-12)

### 直った実害

`/api/screening` は `month/genre/perMax/pbrMax/yieldMin/rsiMax/sort/order/limit` の 9 個を
サーバ側で読む (**サーバ側フィルタは以前から実在した**。「固定 50 件を返すだけ」という理解は誤り)。
ジャンル・権利月の効かせ方は L-51 で変わった: 旧形は `yutai_benefits` (8,295 行) を引く
`inArray` 副問合せだったが、現行は月次 rebuild が集計した `otakara_stock_scores` の
`yutai_months` / `yutai_genre_ids` (昇順 JSON 配列) を `json_each` で引く
(`hasYutaiMonth` / `hasYutaiGenre`。バインド変数 1 個)。

**ジャンルと権利月を同時に絞るときだけは、優待の行を引く** (`hasYutaiGenreInMonth`。2026-12-26)。
集計列は銘柄ごとの「月の集合」と「ジャンルの集合」なので、重ねるだけだと、3月がカタログギフトで
9月が通販クーポンの会社が「カタログギフト × 9月」にも出る (2,929 組中 193 組)。副問合せはそのジャンルの
行を 1 回だけ引き、実測は 1 クエリ 4,853〜5,399 rows_read で、集計列 2 つを引く形 (7,554〜9,072) より
少ない。銘柄ごとに優待を引く相関 `EXISTS` にしてはいけない (160 万 rows_read になり、D1 全体が
数秒間 429 を返した)。

集計列は、優待が終わった銘柄の行にも前の値のまま残る (月次は優待のある銘柄だけを作り直す)。
一覧は必ず `yutaiExistsCondition()` と組で使う。

カードの一行サマリは 80 字で切るので、絞り込んだジャンル・権利月に当てはまる優待から書く
(`matchingFirst`)。登録の順のままだと、2,128 組のうち 270 組で、そのジャンルの優待が見えなかった。

実害は別のところにあった:

- `limit` は既定 50・**上限 100 にクランプ**され、`offset` / `page` が無かった。
  優待銘柄の母集団は **1,616**、権利月3月だけで **848 件**。どう絞り込んでも
  **101 件目以降に到達する手段が無かった**。
- 総件数を返していないため、読者は「848 件中の 100 件を見ている」ことを知れなかった。

応答は裸の配列から `{ items, total, offset, limit }` に変えた。利用者は同ファイル内の
スクリーニングページのクライアント JS だけ (README でも内部利用と明記) なので、
互換シムは置かなかった。

### COUNT の走査コスト (D1 は走査行課金)

同一 WHERE の `COUNT(*)` は**データ取得クエリと同額の走査を払う**。実測 rows_read:

| クエリ | rows_read |
|--------|-----------|
| データ取得 (無フィルタ / OFFSET 0) | 6,947 |
| データ取得 (無フィルタ / OFFSET 1550) | 6,947 |
| `COUNT` 無フィルタ | 6,947 |
| `COUNT` 権利月=3 | 13,725 |
| `COUNT` 全条件 | 13,412 |

OFFSET の走査コストは平坦 (0 と 1550 で同値) なので keyset ページングは採らず素直な
OFFSET にした。一方 COUNT を毎リクエスト打つと権利月フィルタ時に 13,725 → 27,450 と
倍になるため、次の 2 段構えにした:

1. **`withTotal=1` を付けた時だけ COUNT を打つ。** クライアントは絞り込み条件を
   変えた最初の 1 回だけ付ける (ページ送り・ソート変更では総件数が変わらない)。
   SSR の `/screening` は 1 ページ目と総件数を埋め込むので、ページを開いた時点では
   API も COUNT も走らない。
2. **参照しない JOIN は COUNT から落とす。** LEFT JOIN は行を減らさず、
   `otakara_stock_financials` / `otakara_stock_scores` の `stock_id` は UNIQUE なので
   行も増えない → 落とした `count(*)` と同値。財務列フィルタがあるときは financials を、
   月かジャンルの片方だけの条件があるときは (集計列が scores 上にあるため L-51 以降) scores を
   join し、その場合だけ `count(distinct stocks.id)` で数える。

採らなかった案: 「先頭 N 件で打ち切って `N+` と表示」。母集団 1,616 / 権利月3月 848 件
という規模では「848 件中」と正確に出せる価値の方が大きい。

この設計は `services/otakara-yutai/src/tests/screening-pagination.test.ts` の
「COUNT の走査コスト設計」で SQL レベルに固定してある (withTotal 無しでは COUNT が
1 回も発行されないこと、join を落とす/落とさない分岐)。

### 死にコードの除去

`.limit(limit * 3)` + JS 側の重複除去は死にコードだった。`schema.ts` の
`stockId.unique()` (本番 D1 にも `otakara_stock_financials_stock_id_unique` /
`otakara_stock_scores_stock_id_unique` が実在) により JOIN で行は増えないため、
重複除去は一度も仕事をしない。素直な `.limit(limit).offset(offset)` にした。

「保険として残す」は採らなかった。**この組み合わせは前提が崩れたときにこそ有害**で、
OFFSET は重複除去**前**の行数を数えるため、除去した分だけページ境界が実際の
銘柄数からずれて次ページの先頭を取りこぼす (offset が無かった旧実装では先頭
ページしか出せなかったのでこのズレは露出しなかった)。前提が成り立つなら無駄・
崩れるなら有害、という判断で外し、UNIQUE 前提の側をテストで固定した。

ORDER BY には第 2 キーとして `stocks.id` を足した。総合スコアは NULL と同値が
大量にあり単一キーでは全順序にならず、OFFSET ページングではページ間で順序が
揺れると行の重複と欠落が起きる。これは「実際に取りこぼす」形ではテストに
固定できない (node:sqlite はこの規模だと第 2 キー無しでも安定した順序を返し、
第 2 キーを外してもページング系のテストは全て通ってしまう。順序が揺れるのは
索引や実行計画が変わる本番 D1 側)。そのため**発行 SQL の ORDER BY 句の形**を
`screening-pagination.test.ts` の「ページ跨ぎの順序安定性」で固定してある。

なお同じ「第 2 キーが無い OFFSET ページング」は `/genres/:slug` の SSR ページング
(`gSortExpr` + `page` パラメータ) にも残っていたが、現行は `.orderBy(gSortExpr,
asc(stocks.id))` と第 2 キー付きで解消済み。

### 索引: `is_yutai` / `record_month` に索引が無い (残タスク)

EXPLAIN では `idx_core_stocks_active_market` で SEARCH → 権利月/ジャンルの
条件で `yutai_benefits` を走査する形だった。**`core_stocks.is_yutai` と
`yutai_benefits.record_month` に索引が無い** (実測で確認)。母集団が増えれば
走査行課金に直接跳ねる。

当時入れなかった理由のうち「snapshot が本番と乖離 (9 列・索引 1 本 vs 本番
21 列・索引 3 本) していて `db:generate:d1` が余計な ALTER を混入させる」は、
0010 で snapshot を本番に合わせたため解消済み (現行 snapshot は 21 列・索引 3 本)。
残りは索引の追加だけなので、`db:generate:d1` で生成して番号順に流す通常手順で
入れられる。別タスクとして切る。
