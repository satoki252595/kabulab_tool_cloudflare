# drizzle/d1 の運用

Cloudflare D1 (`kabulab-cf`) 用のスキーマ生成物。生成は
`pnpm db:generate:d1` (= `drizzle-kit generate --config=drizzle.d1.config.ts`)。

## 原則

1. **`drizzle-kit push` を D1 に対して絶対に使わない。**
   `push` はライブ DB と宣言の差分を取るので、drizzle が知らないオブジェクトを
   DROP しようとする。`drizzle.d1.config.ts` にも同じ注意を書いてある。
2. **生成された SQL は手で読む。** 意図した表以外への DDL が混ざっていたら落とす。
3. **`meta/` を手で書かない。** 手書きの snapshot は journal との対応を崩し、
   次の `generate` が「何からの差分か」を見失う。
4. **旧 snapshot は残さない。** `generate` は journal の最新 snapshot だけを読むので、
   実施済み migration の旧 snapshot は `git rm` する（最新と `_journal.json` だけ残す）。

## 適用先が 2 系統あることに注意

### 0042 — 優待の適時開示を読んだ台帳（2026-12-25 本番適用済み）

`0042_yutai_disclosure_reviews.sql` は8列・主キー `tdnet_id` の空表を CREATE するだけ。
既存表は変更しない。writer は `pnpm yutai:disclosure apply --execute`、reader は同CLI、
002 の銘柄詳細、pipeline の `ops_check`（優待の新しさ）。D1 REST `/query` で1回だけ適用し、
適用前に対象表が無いこと、適用後に他の全表・索引の定義が不変で新表が0行であることを確認した
（SQL 304B、SHA `314efb37e6d36f56083490f1019b4f2e6d4e7dd9fdff069ace117818c390c06d`）。

### 0041 — 短信XBRLの原本不在台帳（2026-12-24 本番適用済み）

`0041_tdnet_xbrl_source_absence.sql` は7列・主キー `doc_id` の空表を CREATE するだけ。
既存表は変更しない。writer は pipeline の `tdnet_xbrl_backfill`、reader は同ジョブと
`ops_check`。D1 REST `/query` で1回だけ適用し、適用前に対象表が無いこと、適用後に
他の全表・索引の定義が不変で新表が0行であることを確認した（SQL 257B、SHA
`9626b52110c40006a3201c90820cc9dc681edc006df5987ba0ebd6fafa85b01a`）。

### 0039 — 時点発行済株式数（2026-11-29 本番適用済み）

`0039_military_leech.sql` は `yuho_issued_shares`（19列・索引3本）と
`yuho_issued_shares_docs`（9列・索引1本）の CREATE だけ。既存表は変更しない。
writer は `scripts/sync/edinet-shares.ts`（EDINET 株式数専用ジョブ）、reader は
jss-api 内部面 `/v1/shares/:code`。株数は分割調整なしの原文実数を保存する。
適用は生成 SQL を読んでから D1 REST `/query` で1回だけ実行し（適用時点で
wrangler OAuth 失効のため REST を使用。SQL 1,425B、SHA
`8330b91e6a1ba25b4d11c2e47d8691aace5cc83a729e35f063b798884bd2b5c4`。
適用時のファイル名は `0035_normal_baron_strucker.sql` で、並行作業の
0035/0036/0037/0038 と採番が衝突したため同一バイト列のまま 0039 へ採番し直した。
本番 D1 に wrangler の `d1_migrations` 適用記録テーブルは存在しないことを
読み取りで確認済み（2026-11-29）で、適用はファイル単位の手作業が正。
したがって採番変更に伴う本番側の記録修正は不要で、このファイルを再適用
してはいけない。再適用した場合は既存表のため CREATE が失敗する），
適用前に対象表0件・適用後に新2表+索引4本・0行を確認した。rollback 時も
蓄積した株式数行を失わないため表は DROP しない。
容量見積り: 全量でも約30万行（数十MB）。本番 D1 は約0.79GB 使用で、
Workers Paid の 10GB/DB 枠内に十分収まる。

### 0033 — Yahooプロキシの共有停止期限（2026-10-19 本番適用済み）

`0033_yahoo_proxy_cooldown.sql`は運用用3列・1主キーの表をCREATEし、
未観測状態`id=1/retry_at_ms=0/upstream_status=NULL`を1行だけ初期化する。
既存表の金融値・原本・receiptは変更しない。runtimeは欠損行を再作成しない。
生成DDLに初期行のINSERTを明示追記した。新schemaの通常generateは変更0を確認する。

新コードをmainへマージする前に、固定SQLを本番へ1回だけ適用し、
既存catalog全同値・新3列・索引追加0・初期1行と共有Notionの物理PRE/POSTを確認する。
応答不明は再送しない。rollback時も表をDROPしない。
適用実績・対象範囲・追加コストは[検証記録](../../docs/test-logs/yahoo-shared-cooldown-20261019.md)へ残す。

### 0032 — EDINETの報告状態観測（2026-10-17 本番schema適用済み）

`0032_edinet_reported_changes.sql`は10列の観測表とdoc/stock-period索引の追加だけ。
元Notion一覧ページ＋seqを主キーに、raw SHA・原報告とsnapshotを保持する。
既存金融値・projection・株数・価格をUPDATEしない。

**本番D1 `kabulab-cf`へ固定SQLを1回適用し、全schema/indexの
物理PRE/POSTと既存表へのDML0・新10列/nullable3/PK/索引/空表をroot受入してからコードPRをmergeする。**
公開readguardが新表を参照するため、table未作成のまま自動CF deployへ進めない。
ACK不明の再送やmissing-table fallbackをしない。rollbackでも原観測表をDROPしない。
対象/費用/未適用範囲は[検証記録](../../docs/test-logs/edinet-reported-lineage-20261017.md)を参照。
10/17のroot単発batchで空表と索引を追加し、旧catalog全同値/新0行/物理PREPOSTを受入済み。
固定SQL644B SHA `28da5b93381228aa0f5f9b435086083c2a73ed94c6130389da24d37ba9d6d017`。
元producerのCOLLECTED後controller exit13と別saved-only監査の区別は検証記録に残す。
既存観測の取込・コード配備・定期受入をschema適用済みから推定しない。

### 0031 — 同一指標snapshotの調整済み終値（2026-10-16 本番適用済み）

`0031_stock_adjusted_point.sql`は`swing_stock_indicators.latest_adjclose`のnullable REAL
1列ADDだけ。10/16 23:49 JSTに生成SQLを既存D1 batch senderで1回だけ適用し、
3,767行の全旧38列・索引の保持、新列全件NULLと物理PRE/POST・全SHA読戻しを確認した。
応答不明の再送は0。SQLは64B、SHAは
`ace1151f44fc56f83eaa67bd9e3bbc69613cbf7aa100b1e56ff95f02a9ec1849`。
実行証跡は[権利処理検証記録](../../docs/test-logs/corporate-actions-20261016.md)を参照。
原値のUPDATEは行わない。日次の既存起動時SELECTで
未適用を取得前にSTOPし、新列とSMAを同じindicator upsertで保存する。

月次は同日付の新列だけをMA25比較へ使う。旧NULLはMA成分のみHOLDし、他の技術点は
既存の按分契約で保持する。初回充填後に旧株価writerを再開しない（旧コードは新列を
更新せず、SMAと新列を別原本にしてしまう）。列追加だけで過去行の充填・次回日次成功を
受入済みにしない。snapshot/journalはgenerateで作り、直前0030 snapshotを削除する。

### 0030 — 地域注記の省略理由（2026-10-16 本番適用済み）

`0030_overseas_omission_proof.sql` は `yuho_documents.overseas_omission_json`
nullable TEXT 1列のADDだけ。既存行はNULLで、UPDATEやfacts/statusの変更はない。
本文固定3,666件・safe20の受入、旧有限writerの終端と歴史POSTの保全、最新mainへの
統合後、10/16 20:30 JST前後に生成SQLそのものを既存D1 batch senderで1回だけ送信した。
38,219行の行数・既存列定義・索引の一致、新列のnullable TEXT/default NULL・全行NULLを
確認し、schema PRE/POSTをNotionへ物理保管・全SHA読戻しした。単一SQLにはファイル
importを使わず、応答不明の自動再送をしない。受入receipt SHA:
`a02500f5e5f95d4a306f30ad406b68f4fee6814cc18c49198a09ab20166f1ab5`。
既存955件への理由反映は別intent。このmigrationやデプロイが過去行を埋めることはない。
snapshot/journalはgenerateで作り、直前0029 snapshotのみ削除した。

| 適用先 | やること |
| --- | --- |
| 本番 `kabulab-cf` | **`0010_common_black_bird.sql` は流さない**（適用済み。流すと `duplicate column name` で落ちる）。それ以外の未適用ファイルを番号順に `wrangler d1 execute kabulab-cf --remote --file=...` |
| 新規 DB (ローカル / preview) | `0000` から**全ファイルを番号順に流す**。`0010` も含める |

`0011_clean_iron_fist.sql`（`p_momentum` の CREATE TABLE）は 2026-09-13 に本番
`sqlite_master` で `p_momentum` の存在を確認済み。
流す前にこれを適用しておかないと、日次 sync が Phase 1 の `assertDailySchema` で
`p_momentum.closes` を確認できず即座に落ちる（3,700 銘柄を取り終えてから
落ちるのを避けるために、あえて取得前に落としている）。

### 0013〜0017 は通常の DDL。番号順に流す

| migration | 内容 | 本番 |
|---|---|---|
| `0013` | 索引の整理 (未使用 INDEX の DROP + `ir_disclosures` 高シグナル部分索引の CREATE) | 要確認 |
| `0014` | `ir_disclosures_primary_tag_idx` の DROP | 要確認 |
| `0015` | `swing_stock_screening` の DROP + `swing_stock_indicators` へ畳み込み 6 列の ADD (L-52) | 要確認 |
| `0016` | `otakara_stock_scores` へ `yutai_months` / `yutai_genre_ids` の ADD | 要確認 |
| `0017` | L2 投影 `p_yuho_growth` の CREATE TABLE (K4b) | **適用済み** (09-14 に 1,302 行を確認) |
| `0018` | 1 銘柄 1 行 4 表のサロゲート id 撤去 (stock_id を PK に作り直し) + `rsi_percentile.operating_margin_ttm` と `swing_sector_daily.pct_5d` の DROP COLUMN (L-53/K5d) | 未適用 (P4: マージ後に手動適用) |
| `0019` | `yuho_text_sections` の CREATE TABLE + 索引 2 本 + `yuho_documents.text_parse_status` の ADD (開示テキスト 39 項目) | **適用済み** (09-20 に手動適用) |
| `0020` | `ir_disclosure_texts` の CREATE TABLE + 索引 2 本 + `ir_disclosures.pdf_text_status` の ADD (開示 PDF 本文) | **適用済み** (09-20 に手動適用) |
| `0023` | `core_stocks.sector17` の DROP COLUMN。書込経路も参照も無く、本番 3,810 行で非 NULL 0 件と実測済み (2026-09-24) | **適用済み** (09-24 に手動適用。PRAGMA で 20 列を確認、`jss_column_license` の sector17 行も削除) |
| `0024` | `core_stocks` の 9 列 (`edinet_code` / `listing_status` / `listing_date` / `delisting_date` / `license_tag` / `src_source` / `src_data_date` / `src_fetched_at` / `quality`) + 部分索引 `idx_core_stocks_edinet` の DROP。書込経路・参照経路とも無く、本番 3,810 行で非 NULL 0 件と実測済み (2026-09-25)。同じファイルで `yutai_benefits.estimate_source_url` の DROP も行う (本番 8,295 行で非 NULL 0 件。`estimate_value_source` は 50 行が非 NULL の現役列なので DROP しない) | **未適用**。pipeline 側 `cloud_store/core_stocks.py` の `NEW_COLUMNS`/`NEW_INDEXES`、`schema.py` の `MIXED_LICENSE_COLUMNS["core_stocks"]`、関連テスト、共有契約 `tests/fixtures/contracts/d1-license-map.json` は**同じ PR で追随済み**。適用はマージ直後に (sector17 と同じ運用: `core_stocks_migrate.py --verify` が両方向 failure なので、SQL 適用がずれた場合の窓は次の daily ops_check(14:30 UTC) より前に閉じること。ファイル冒頭コメント参照) |

### 0028 — 適時開示の銘柄ページ写し

`ir_notion_stock_pages` の CREATE だけ（複合 PK は表定義の中）。既存表への
DROP / UPDATE / DELETE はない。本番 D1（kabulab-cf, 639c0315-0d41-4345-95ab-aec5906224ed）に 2026-10-11 適用済み（統括がコネクタで実行、sqlite_master で確認。本番に d1_migrations テーブルは無い）。
Workers Builds は `migrations_dir` が無く、デプロイではマイグレーションを適用しない。
0028 生成後の直前 0027 snapshot は削除し、journal と 0027 の SQL は残す。

### 0027 — EDINET catchup の日付・文書進捗

`0027_edinet_catchup_progress.sql` は `yuho_edinet_catchup_progress` 一表と
queue用索引のCREATEだけ。既存表へのDROP/UPDATEはない。**本番は2026-10-04適用済み**。
実表11列・複合PK・索引4列・空の初期行数を読戻し確認した。
0027生成後の直前0026 snapshotはルール4に従って削除し、journalと0026 SQLは保持する。
既存のさらに古いsnapshot整理はこの変更に含めない。
新catchupコードとTABLE_LICENSE宣言を反映する切替で、SQL適用と実表確認を
合わせる。未適用のまま次の定期取込やops_checkを動かさない。
ローカル回帰と未完・未知送信の境界は
[EDINET自動取得の検証記録](../../docs/test-logs/edinet-automatic-coverage-20261004.md)を参照。

0013〜0016 は本番 `sqlite_master` で適用状態を確かめてから、未適用のものだけ
番号順に流す。0012 と同じく stockStock の地図 (`TABLE_LICENSE`) との突合 (P6)
が前提。0017 は適用済みなので流さない。

> `RETIRED_TABLES`（表を退役させる間だけ地図の「無い表 = failure」を止める
> 仕組み）は、finmath 2 表の DROP 完了後に不要になった死コードとして
> `governance.py` から既に削除されている（2026-09-25 に本書の記述漏れとして
> 発覚。ledger L-13 参照）。以後の表retirement は `coverage()` の
> fail-open/fail-closed の非対称性（「地図に無い表 = warning」「地図にあって
> 無い表 = failure」）を使い、**宣言を先に外してから**物理 DROP する順序で
> 代替する（`jss_xbrl_documents` / `jss_xbrl_elements` の退役で採った方法。
> `pipeline/src/jp_stock_pipeline/cloud_store/governance.py` の
> `TABLE_LICENSE` 冒頭コメント参照）。

### 0012（finmath の 2 表の DROP）は順序と事前確認がある

`0012_tearful_abomination.sql` は `finmath_price_snapshot` / `finmath_daily_ohlcv` の
`DROP TABLE` 2 文だけ。流す前に:

1. **stockStock の地図の変更（`governance.RETIRED_TABLES`）が main に入っていること。**
   入る前に DROP すると、stockStock の日次 `license_map`（`ops_check.yml`）が
   「地図にあって本番に無い表」で失敗して Issue を立てる。
2. 本番 Worker が PR #23 以降のコードで動いていること（それより前のコードは
   GET 中にこの 2 表を読み書きする）。
3. 退避時と同じか読み取りで確かめる:
   `SELECT (SELECT COUNT(*) FROM finmath_price_snapshot), (SELECT MAX(fetched_at) FROM finmath_price_snapshot), (SELECT COUNT(*) FROM finmath_daily_ohlcv), (SELECT MAX(fetched_at) FROM finmath_daily_ohlcv)`
   → `3759 / 1789179268 / 3490 / 1789179270`。違えば書いている経路が残っている。
4. `wrangler d1 execute kabulab-cf --remote --file=drizzle/d1/0012_tearful_abomination.sql`
5. `sqlite_master` に `finmath_` の表・索引が 0 件であることを確かめる。

戻すときは `~/kabulab-cf-backup-20260913/d1-finmath/README.md`（CREATE 文と行の
JSONL）か、30 日以内なら D1 Time Travel を使う。

本番に `d1_migrations` 表は**無い**（`sqlite_master` の 32 表に存在しない）。
つまり適用は完全に手動で、D1 が自動で再生することはない。逆に「どこまで流したか」
の記録も DB 側に無いので、本番へ流すときは必ずこの表と各ファイル冒頭のコメントを
読むこと。

## 0010 が特殊な理由（列定義ドリフトの後始末）

`core_stocks` の 12 列 (`instrument_type` / `sector33` / `sector17` /
`edinet_code` / `listing_status` / `listing_date` / `delisting_date` /
`license_tag` / `src_source` / `src_data_date` / `src_fetched_at` / `quality`) と
2 索引 (`idx_core_stocks_active_market` / `idx_core_stocks_edinet`) は、
stockStock 側の移行 P4a (2026-09-12) が本番 D1 へ**直接 ALTER で**入れた
（このうち `sector17` は書込経路も参照も無かったため `0023` で DROP する
未適用のマイグレーションがある。以下は 0010 生成当時の記録）。
drizzle 側は 9 列・索引 1 本の snapshot のまま取り残され、本番 (21 列・索引 3 本)
と乖離していた。

0010 は `src/shared/db/core-schema.ts` へ宣言を足した結果の生成物なので、
**本番との差分ではなく snapshot との差分**である。

生成 SQL を空にして snapshot だけ 21 列にする案は採らなかった。空にすると
`drizzle/d1/*.sql` を順に流して作る新規 DB は `core_stocks` が 9 列のままになり、
「snapshot は 21 列・DB は 9 列」という**今と同じ形のドリフトを非本番側に量産する**。
DDL を残しておけば新規 DB は正しい形になり、本番へ誤って流したときは 1 文目で
落ちて気付ける（無言で通るより良い）。journal には 0010 のエントリを残す。
手で snapshot を書くと journal との対応が崩れるため。

## 0034 EDINET情報修正の完了台帳

`0034_edinet_reported_resolutions.sql` は一表と `(doc_id, metadata_sha256)` 索引だけを追加する。既存観測をUPDATE/DELETEせず、機械的な全原本/既存値一致を終えた観測PK・原本SHA・原観測JSONと完了pinsを保持する。初期seedは不要。2026-10-20 01:23:06〜01:23:20 JSTに本番適用を受入済み（13.596秒）。通常の物理PRE/POST全文bytes、既存catalog不変、新8列/複合PK/2索引（PK自動索引を含む）、新行0・既存表DML0を確認した。D1は読取6要求＋DDL1、Notion13要求・429/再試行0。コード配備と3776の解決は未受入。Workerの共通HOLD読取も表を参照するため、DDL受入をコード配備より先に行う。

## CI がドリフトを捕まえる仕組み

`.github/workflows/ci.yml` が `pnpm db:generate:d1` を実行し、
`git status --porcelain drizzle/d1` が非空なら落とす。スキーマファイルを変えたのに
`generate` を忘れた PR がここで止まる。

`drizzle-kit export` による golden diff 方式は採らなかった。`export` は**スキーマ
ファイルから DDL を吐くだけで snapshot を見ない**ので、「宣言と snapshot の乖離」
という捕まえたい事象をそもそも観測しない。`drizzle-kit check` も journal/snapshot
同士の衝突しか見ない。Secret 無しで snapshot の再生成漏れを強制できるのは
generate + `git status` だけ。

なお CI は**本番 D1 を見ていない**。「宣言 ⇄ snapshot」の一致しか保証しないので、
本番との一致は手 ALTER をやめる（= 変更は必ず generate した SQL 経由で入れる）
ことでしか守れない。
