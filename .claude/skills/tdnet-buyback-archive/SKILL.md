---
name: tdnet-buyback-archive
description: kabulab-cfの自社株買い（自己株式取得）関連開示PDF原本アーカイブを運用する。候補確認、バックフィル、保存件数・未保存の点検、失敗時の切り分けに使う。種別判定・上限抽出ロジックの変更は通常の実装作業。
---

# tdnet-buyback-archive — 自社株買いPDF原本アーカイブの運用

TDnet 原本は公開から約30〜45日で消える（2026-10-08 実測: 37日は残存、41日は404）。
自己株式取得関連開示（決議・状況・結果・終了・変更/中止）の PDF バイト列を
保持期間内に R2 へ退避し、取得上限の復元を可能にするための仕組み。
リポジトリの `CLAUDE.md` にも従う。

## 構成（正本）

- 本体: [`src/cron/tdnet-buyback-archive.ts`](../../../src/cron/tdnet-buyback-archive.ts)
  （候補選択→公式PDF取得→R2保管・読戻し照合→上限抽出→台帳→Notion日別バッチ）
- CLI: [`scripts/sync/tdnet-buyback-archive.ts`](../../../scripts/sync/tdnet-buyback-archive.ts)
  （`pnpm ingest:tdnet-buyback`）
- 日次: [`.github/workflows/tdnet-buyback-archive.yml`](../../../.github/workflows/tdnet-buyback-archive.yml)
  （毎日20:40 JST、GitHub schedule。catchup の後）
- 台帳: D1 `ir_buyback_pdf_archive`（スキーマは
  [`services/ir-catalog/src/db/schema.ts`](../../../services/ir-catalog/src/db/schema.ts)、
  migration `drizzle/d1/0037_*`。本番へは 0035 番号で先行適用したため
  ファイル番号だけ後続PRとの衝突回避で振り直し済み。SQL は同一で再適用は不要）
- 原本: R2 バケット `R2_BUCKET_RAW`（`jp-stock-raw`）の
  `kabulab-cf/tdnet-buyback-pdf/{yyyy}/{mm}/{ticker}/{tdnetId}-{sha256}.pdf`
- 一次データ（ルール6）: Notion「一次データ｜ir-catalog」に公開日（JST）単位で
  manifest JSON + PDF 実体を記録。キー `tdnet-buyback-pdf-YYYY-MM-DD-<manifest sha256>`。
  Notion の Files は100件/ページが上限のため、決算ピーク日など PDF が99件を超える日は
  `...-p{連番}of{総数}-<sha>` の複数ページに分割される（2026-11-02 は163件で2ページ）
- 読み取り: jss-api-private `GET /v1/buyback-pdfs`（一覧・メタデータ・上限）と
  `GET /v1/buyback-pdfs/:tdnetId/pdf`（原本）。公開面には無い

候補は既存取込が D1 に入れた `ir_disclosures`（直近40日）から選ぶ。TDnet 一覧へは
追加アクセスしない。種別判定は
[`services/ir-catalog/src/services/buyback/kind.ts`](../../../services/ir-catalog/src/services/buyback/kind.ts)、
上限抽出は同 `extract-limits.ts`（決議表の定型のみ。取れない項目は NULL で理由を分ける）。

## 状態の意味

- `status=archived`: R2 に原本があり sha256 確定済み
- `status=unavailable`: TDnet/JPX 両経路で原本確定不能（終端。再試行しない）
- 行が無い: 未処理、または前回が一過性失敗（5xx/429/通信断）。次回が古い順に回収
- `notion_page_id` が NULL: Notion 記録が未完。次回実行が R2 原本から記録する
  （TDnet へは再アクセスしない）
- `extraction_status`: `ok`（株数・金額・期間が揃った）/ `partial` / `not_found`
  （定型表記なし）/ `no_text`（本文0文字）/ `not_attempted`（原本なし）

## 手動実行（リポジトリルート、.env が必要）

```bash
pnpm ingest:tdnet-buyback -- --dry-run            # 候補件数だけ（D1 読取のみ）
pnpm ingest:tdnet-buyback -- --limit=5            # 古い順に5件だけ実保存（疎通確認）
pnpm ingest:tdnet-buyback                         # 直近40日の未保存を全部
pnpm ingest:tdnet-buyback -- --from=2026-11-01 --to=2026-11-10  # JST 日付範囲
pnpm ingest:tdnet-buyback -- --days=45            # 窓を広げる（消失済みは unavailable になる）
gh workflow run tdnet-buyback-archive.yml          # Actions で手動実行（main 反映後）
gh workflow run tdnet-buyback-archive.yml -f dry_run=true
```

- 実行は冪等。途中で止まっても保存済みは保持され、再実行が続きから進む
- PDF 取得は直列・開始間隔1秒以上（TDnet/JPX へ負荷をかけない）。並列化しない
- 本番への DDL は `drizzle-kit push` を使わない（`drizzle/d1/README.md` の一本道）

## 点検（保存実績の確認）

D1（`wrangler d1 execute kabulab-cf --remote --command "..."` か REST）で:

```sql
SELECT status, kind, COUNT(*) FROM ir_buyback_pdf_archive GROUP BY status, kind;
SELECT COUNT(*) FROM ir_buyback_pdf_archive WHERE notion_page_id IS NULL;
SELECT extraction_status, COUNT(*) FROM ir_buyback_pdf_archive GROUP BY extraction_status;
-- 直近40日の対象のうち未保存が残っていないか（タイトル判定は概算）
SELECT COUNT(*) FROM ir_disclosures d
WHERE d.pubdate >= unixepoch('now','-40 days') AND d.title LIKE '%自己株式%'
  AND NOT EXISTS (SELECT 1 FROM ir_buyback_pdf_archive a WHERE a.tdnet_id = d.tdnet_id);
```

読み取り口の疎通（要 `JSS_API_KEYS` の実キー。値は出さない）:

```bash
curl -s -H "X-API-Key: $KEY" "https://jss-api-private.<sub>.workers.dev/v1/buyback-pdfs?kind=resolution&limit=3"
curl -s -H "X-API-Key: $KEY" -o /tmp/x.pdf "https://jss-api-private.<sub>.workers.dev/v1/buyback-pdfs/<tdnetId>/pdf"
```

## 失敗時の切り分け

- workflow 失敗 + Issue: ログの `[tdnet-buyback-archive]` 行を見る。
  `候補=` の後に進んでいない場合は D1/R2/Notion の設定不足（事前確認で throw する設計）
- 全件一過性失敗で停止: TDnet/JPX 側の障害の可能性。時間を空けて再実行する
- `unavailable` が急増: 保持期間切れに追いついていない。日次が止まっていないか、
  未保存の古さを確認する（古い順処理なので、滞留が解ければ収束する）
- Notion 記録だけ失敗: 台帳の `notion_page_id IS NULL` が残る。再実行で R2 から記録される。
  `fileTooLarge` の場合は Notion の容量上限 — 捏造で埋めず運用判断に上げる
- 台帳と R2 の不一致で停止: 手で消したり上書きしない。対象 tdnet_id とキーを控えて原因を調べる
