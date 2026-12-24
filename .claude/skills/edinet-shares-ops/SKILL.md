---
name: edinet-shares-ops
description: kabulab-cfの時点発行済株式数（yuho_issued_shares）を運用する。バックフィルの続き、日次catchupの確認、代用値との誤差確認、カバー率の点検に使う。抽出ロジックの変更は通常の実装作業。
---

# edinet-shares-ops — 時点発行済株式数の運用

正本: writer は `scripts/sync/edinet-shares.ts`、抽出は
`services/yuho-quant/src/services/edinet/shares-pit.ts`、保存は
`shares-store.ts`、読み取りは jss-api 内部面 `GET /v1/shares/:code?asOf=` /
MCP `jp_shares_pit`（`services/jss-api/README.md` の「時点株式数」）。
日次は `.github/workflows/edinet-shares.yml`（平日21:30 JST）。直近3日を最大60通
処理したあと、期末が約15か月以内で台帳に無い有報・四半期・半期を、それぞれ
新しい順に最大150通拾う（提出集中日は1日400〜800通あり、60通の枠からあふれるため）。
急ぐときは `gh workflow run edinet-shares.yml -f backlog_limit=1000`。
リポジトリの `CLAUDE.md` と各サービスの `CLAUDE.md` も従う。

- **株数は原文実数（分割調整なし）**。調整済み系列を作らない。時点時価総額は
  同時点の未調整株価 × `shares_outstanding` で計算する前提を崩さない。
- **開示日時は EDINET 一覧の submitDateTime が正**。訂正文書の XBRL 内
  FilingDateInstant（原報の提出日）を開示日時へ使わない。
- **取得した ZIP は必ず Notion 保管してから D1 へ書く**（ルール6）。
  `inspect`/`ingest-doc`/`backfill-filings`/`catchup` は全て保管経路を通る。
  保管なしの素の EDINET 取得を足さない。
- **保留（held）は台帳 `yuho_issued_shares_docs` の reason で追う**。
  値を推測で埋めて ok にしない。再試行は `--retry-held` を明示したときだけ。
- **表紙の提出日と EDINET の提出日時のずれは7日まで認める**。表紙に予定日が
  残ったまま提出される書類があるため。提出者・期間末・証券コード・原報/訂正の
  版数が合うことが条件で、実際の提出より後の日付の「提出日現在」株数は保存しない。
- **type別行に提出日時が無い書類は、旧形式の行（Key=docID）から読む**。
  ZIP と提出日時は同じ行のものを組で使い、行をまたいで混ぜない。

すべてリポジトリルートから実行する（`.env` はメイン checkout の実体を使う）。

```bash
# 日次と同じ処理を手動で（直近3日・上限60通）
pnpm ingest:edinet-shares catchup --days=3 --limit=60

# 有報バックフィルの続き（保管ZIPから再解析、新しい期末順。再開可能）
pnpm ingest:edinet-shares backfill-annual --limit=500
# type別保管が無い旧通を EDINET から再取得する場合だけ付ける
pnpm ingest:edinet-shares backfill-annual --limit=200 --fetch-missing

# 四半期・半期バックフィル（jss_financials の EDINET doc から取得）
pnpm ingest:edinet-shares backfill-filings --limit=100
# どちらも --min-period=YYYY-MM-DD で期末の範囲を絞れる。有報は --docs=S...,S... で指名できる

# 1通だけ確認/投入
pnpm ingest:edinet-shares inspect --date=2026-11-27 --doc=S100ZK83
pnpm ingest:edinet-shares ingest-doc --date=2026-11-27 --doc=S100ZK83

# 純利益÷EPS 代用値との誤差分布（読取専用）
pnpm ingest:edinet-shares compare
```

進捗とカバー率は D1 を直接数える（実行ログの tally は再実行で重なるため
最終確認には使わない）。

```sql
SELECT status, COUNT(*) FROM yuho_issued_shares_docs GROUP BY status;
SELECT COUNT(DISTINCT code) FROM yuho_issued_shares;  -- 母集団 core_stocks と対比
SELECT doc_type_code, COUNT(DISTINCT doc_id) FROM yuho_issued_shares GROUP BY doc_type_code;
```

- バックフィルは期末の新しい順。銘柄カバー率を先に上げるため、古い期へ
  進む前に直近期の全銘柄が入ったかを確認する。
- EDINET の取得可能期間を過ぎた旧通は再取得が 404 になり得る。保管も
  再取得もできない通は、その旨を報告して欠測のままにする（別値で埋めない）。
- 日次ワークフローが失敗したら Issue（notify-failure）で気づく経路がある。
  台帳に held が増えたら reason の内訳を確認し、様式変更なら
  `shares-pit.ts` の stem/要素の前提を見直す。
