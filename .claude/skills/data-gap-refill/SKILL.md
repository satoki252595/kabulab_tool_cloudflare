---
name: data-gap-refill
description: kabulab-cfで取れていないデータを数え、毎日動いているのと同じジョブで取り直す。日次点検の赤、何日か止まったジョブ、「欠けているデータを取り直して」という依頼のときに使う。取得元の追加や読み取りの変更は通常の実装作業。
---

# data-gap-refill — 欠けの数え方と取り直し

リポジトリの `CLAUDE.md` と [`docs/production-job-inventory.md`](../../../docs/production-job-inventory.md)
（ジョブごとの止まり方・重複防止）に従う。

## 考え方

- **取り直しは通常のジョブを期間指定で動かす**。手元だけの復旧スクリプトで終えない。どのジョブも、
  同じ指定でもう一度動かせば続きから始まる。対応するジョブが無い欠けは、ジョブを直してから埋める。
- **監視が緑でも欠けていることがある**。「最新の1件だけを見る」取込は、数日止まると二度と埋まらない。
  鮮度ではなく件数で確かめる。
- **「取り直せない」と決める前に、別の置き場所を見る**。
  - JPXの一覧から消えた週・月は、「年を選ぶ欄」から開く年のページに残っていることがある。
  - 適時開示のPDFと短信のXBRLは、TDnetでは約1か月で消えるが、JPX「上場会社情報サービス」に残る
    （名古屋・福岡・札幌だけに上場する会社の分は無い）。
  - EDINETは、縦覧期間を過ぎた書類が404になる。
- 公表値が無いものを、計算や前後の値で埋めない。取得を断っている取得元（405・429）を別の経路で取りに行かない。

## 1. 数える

| 欠け | 数え方（書き込まない） |
|---|---|
| EDINETの有報・半期・大量保有 | `jobs.edinet_fill --dry-run --since … --until …`（財務だけなら `--financial-only`）。1日ずつNotionを読むので、期間は3か月まで |
| 決算短信のXBRL | `jobs.tdnet_xbrl_backfill --dry-run --since …` |
| 適時開示の一覧（Notion ④） | `jobs.tdnet_disclosure_fill --dry-run --since …` |
| 適時開示のPDF・本文 | 下のSQL |
| 財務の行の空欄 | `jobs.financials_reparse --dry-run` |
| 5年分の1株配当 | `jobs.edinet_dps_history --dry-run` |
| 資金フロー | `docs/moneyflow.md` の取得元ごとに、保管済みの期間の並びを見る |

```bash
# Nixの開発環境の中、リポジトリ直下から
uv run --frozen --env-file .env --project pipeline python -m jp_stock_pipeline.jobs.edinet_fill \
  --dry-run --financial-only --since 2026-09-01 --until 2026-11-30
```

```sql
-- 適時開示（2026-04-01以降）のうち、PDF・本文が無い件数
SELECT SUM(notion_page_id IS NULL OR notion_page_id = '') AS no_pdf,
       SUM(pdf_text_status IS NULL OR pdf_text_status IN ('pending', 'error')) AS no_text
FROM ir_disclosures WHERE pubdate >= unixepoch('2026-04-01', '-9 hours');
```

**平日17:00〜23:30に、D1の表全体を読む集計を手元から流さない**。D1は混むと、データベース全体で
429を返す。2026-12-25はこれで17時の日足の保管が途中で止まった。

## 2. 動かす

| 欠け | 起動（`gh workflow run … --ref main`） | Notion通信/件 | 実測の速さ |
|---|---|---|---|
| EDINETの財務書類 | `edinet-fill.yml -f since=… -f until=… -f financial_only=true -f shards=8 -f budget_min=330` | 約19回 | 単独で450〜510件/時（8分担）。ほかと並べると200〜300件/時 |
| 大量保有 | 同じ。`financial_only` の代わりに `holdings_only=true`。公開は提出から5年で終わるので、過去分は古い期間から | 約8回 | 約1,070件/時（8分担）。ほかに先に全日を調べる時間が、9か月分で約1時間 |
| 決算短信のXBRL | `tdnet-xbrl-backfill.yml -f since=… -f shards=3 -f budget_min=330` | 約13回 | 約460件/時 |
| 適時開示のPDF・本文 | `ir-pdf-backfill.yml -f budget_min=330` | 約5回 | 760〜1,550件/時 |
| 適時開示の一覧（④） | `tdnet-disclosure-fill.yml -f since=… -f budget_min=330` | 1回ほど | 520〜1,800件/時（ほかと並べて） |
| 財務の行の空欄 | `financials-reparse.yml -f notion_originals=true` | 書く行だけ2〜3回 | 全47,000行を読むのに約25分。書く行は約500行/時 |
| 5年分の1株配当 | `edinet-dps-backfill.yml -f limit=850` | 約5回 | 420〜620件/時。1回120分で止まるので `limit` は900まで |
| 発行済株式数 | `edinet-shares.yml -f backlog_limit=1000` | 約8回 | 510〜550件/時。ほかと並べると約330件/時 |
| 本文の補足の同期 | `mechanical-publishing.yml -f target=supplement` | 未計測 | 1回10社ほど |
| 日足と5分足 | `vwap-ingest.yml -f target=daily-intra`（済んだ銘柄は飛ばす） | 0回 | 全銘柄で約3時間 |
| 資金フロー | `moneyflow.yml -f only=<取得元名>` | 1行1回ほど | |

- 期間は約3か月ずつに分ける。EDINETは期間の全日を先に調べるので、広いと1件目までに時間がかかる。
  新しい日から順に埋めるので、続きを出すときは `until` を縮めると、調べ直す時間が減る。
- **Notionは、全部の合計で1秒に3回ほどが上限**（3つ並べた実測で3.0〜3.6回/秒）。EDINETの8分担だけで
  約3回/秒を使うので、並べるのはもう1つ（短信・開示・読み直しのどれか）まで。並べても合計の速さは
  変わらず、お互いが遅くなる。
- `financials-reparse` と `edinet-fill` の8分担は同時に動かさない。どちらもD1を多く読み、2026-12-29は
  D1が429を返して `edinet-fill` の7分担が調べる途中で止まった（書き込みの前で、出し直せば済む）。
- GitHub Actionsで同時に動くのは約20 job。
- **平日17:00〜23:30は定時の処理に空ける**。大きな取り直しは夜23:30以降と週末に回す。
- `edinet-fill`・`tdnet-xbrl-backfill`・`ir-pdf-backfill`・`tdnet-disclosure-fill`・`edinet-shares`・
  `vwap-ingest`・`moneyflow` は、続けて出すと順番待ちになる。`financials-reparse`・`edinet-dps-backfill` は
  1つしか待てず、後から出すと前の待ちが取り消される。
- 実行は、出した時点の `main` のコードで動く。修正をマージしてから出す。

## 3. 順番

1. 画面に出る値から入れる。財務の空欄の読み直し → 決算短信 → EDINETの財務書類。
   同じ期に両方あるときは有報・半期報告書の値が残るので、入れる順番で結果は変わらない
   （`financial_precedence.py`）。
2. 次に原本。適時開示のPDF・本文、大量保有。
3. EDINETの財務書類が入ってから、5年分の1株配当。最後に、財務の空欄の読み直しをもう一度。

## 4. 止まったとき

- `NotionUnknownResultError`・`RawUploadError`: 書き込みの結果が分からず、設計どおりその分担だけ止まった。
  同じ指定でもう一度動かす。
- 「時間の上限で N 件を残した」: 続きがある。同じ指定でもう一度動かす。
- 値が変わる行があると `financials-reparse` は書かずに失敗で知らせる。ログの新旧を原本と見比べ、正しいと
  確かめてから `codes` を絞って `allow_replace=true` を付ける。
- 自分が動かしたのではない実行は取り消さない。

## 5. 終わったら

- もう一度数え、残りの1件ずつに理由を付ける（取得元に無い・対象外・解析できない）。
- 画面かAPIで数社を見る。桁、連結と単体、決算期、前後の期とのつながり。
- `docs/release-notes.md` に「（本番作業）」として、件数と、埋まらなかった理由を書く。
