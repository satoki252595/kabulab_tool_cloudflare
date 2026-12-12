# 権利イベントと上場廃止の実データ突合 (2026-11-30)

検証実施: 2026-11-30 01:14–01:18 JST。確認した実例は計33件(分割15・併合5・上場廃止13、市場変更5を別枠)。

## 1. 結論

即座に対応すべき重大な不備は見つからなかった。分割・併合の実例は公開面で鮮度正常な最新値で表示され、上場廃止13件は全てスクリーニング母集団から除外済みだった。残る課題は上場廃止後の詳細ページの見え方と、1件の時価総額欠測の復旧確認など軽微なものだけである。

## 2. 見つけたこと

| 重大度 | 何が起きるか | 根拠 | 確認済み/推測 | 直し方の案 |
|---|---|---|---|---|
| 中 | 上場廃止後も銘柄詳細ページが200で開けて凍結データ(廃止日付近の終値・指標)を出す。現物売買判断に誤読の恐れがある。スクリーニングには出ないため一覧経由の誤購入は起きにくい | 再現: `GET /rsi-screening/stocks/6044` → 200・DATA DATE 2026-11-26(廃止日2026/11/27)。13件全件同傾向。`services/rsi-screening/src/services/screening-service.ts:118` は `activeEquityCondition()` で母集団を絞るが、詳細サービスには同条件が無い | 確認済み | 詳細ページに「上場廃止済み」バナーを出すか404化する。いずれも表示層のみの変更で済む |
| 低 | 6574(コンヴァノ、併合10:1・効力2026/11/01)の時価総額・PER・EPSが「—」欠測(株価・PBR・ROE/ROAは表示)。欠測自体は明示され捏造はないが、併合後に時価総額が取れない状態が続くかは未見 | 再現: `GET /rsi-screening/stocks/6574` の FUNDAMENTALS 節で時価総額・PER・EPS が「—」表示(株価・PBR・配当・ROE/ROA は実値) | 確認済み(欠測の事実)。永続するかは推測 | 数日後の再巡で欠測が解消されるか確認。復旧しなければ QuoteSummary の発行株数取得を点検する |
| 低 | 3681(ブイキューブ、廃止日2026/07/01)の DATA DATE が 2026-08-07 と廃止後になっている。1件のみ。他の廃止銘柄は廃止直前で止まっておりこの1件だけがはみ出す | 再現: `GET /rsi-screening/stocks/3681` → DATA DATE 2026-08-07。廃止日は JPX 上場廃止一覧(出典)。Yahoo 側の更新遅延か保存写像かは公開面から特定できない | 確認済み(日付の事実)。原因は推測 | 日次 sync の失敗台帳・原本で当該銘柄の最終更新経路を確認する(D1 読み取りが可能な環境で) |
| 低 | 7176(分割1:20・2025/11/01)が未出現(詳細404・母集団外)。同条件の 5135(TOKYO PRO Market)・9399(外国株スタンダード)は除外適正と確認できたが、7176 の区分は未特定 | 5135: [JPX銘柄情報](https://www2.jpx.co.jp/tseHpFront/StockSearch.do?method=topsearch)。9399: [JPX銘柄情報](https://www2.jpx.co.jp/tseHpFront/StockSearch.do?method=topsearch)「外国株スタンダード」。7176 は公開情報で区分を確定できず | 一部確認済み、7176 は未確認 | JPX 上場銘柄一覧 XLS の `instrument_type` で 7176 を確認する(ローカル同期手順で実行) |
| 低 | 母数(5年バー本数)が5537で730・7111で1015と5年上限(1,221)未満。これは上場経過年数に一致し断差ではないが、機械的には「短い履歴」と「履歴切断」を区別できないままである | 再現: `GET /rsi-screening/stocks/5537` 等の母数表示。5年未満は上場後年数による正常範囲。D1 生 OHLC は公開面から読めず位置の切断有無は未検証 | 確認済み(数値)。切断の有無は未確認 | 5年未満銘柄の母数は上場日基準の上限注記を添える(表示層のみ) |

## 3. 問題なしと確かめた点

- **分割15件の鮮度と整合**: 1333・2146・4107・8001・9984・9722・9757・2334・5537・7419・6039・4373(効力2025/10/04–2026/01/01)は公開面で 200・DATA DATE 2026-11-27(当日鮮度)。母数1,221の5年連続バーを確認。内部整合として株価÷PER ≒ EPS が全陽性銘柄で一致(例: 1333 は 1,174÷10.6=110.8 vs EPS 111、7419 は 1,307÷7.6=172.0 vs EPS 171)。損失銘柄(6731 の EPS -156、7600 -59、3987 -34、7038 -60)は PER「—」で誤値なし。時価総額÷株価の発行済株数は整数的で理論値との段差なし。出典: [楽天証券 株式分割一覧 2025Q4](https://www.rakuten-sec.co.jp/ITS/Companyfile/stock_split_20254.html)。再現: `GET /rsi-screening/stocks/{code}` と `GET /rsi-screening/screening?percentileMax=100&limit=200&offset={0..3600}`(全19ページ)。
- **併合5件の残存と小数比率**: 6574(10:1・2026/11/01)、6731(10:1・2026/04/01)、9252(1.2:1・2025/08/11・小数比率)、7111(15:1・2025/10/01)、1491(20:1・2025/10/01)はいずれも母集団内・当日鮮度で表示される。1.2:1 のような小数比率も `splitRatio` 検査正規表現 `^\d+(?:\.\d+)?:\d+(?:\.\d+)?$`(`src/shared/yahoo/stock-corporate-events.ts:223`)で受理され、9252 の実原本 fixture がテストで通過する。出典: [楽天証券 株式併合一覧](https://www.rakuten-sec.co.jp/ITS/Companyfile/reverse_stock_split.html) 2026Q4・2026Q2・2025Q3・2025Q4。
- **上場廃止13件の除外**: 6044・4178・3544・7523・8141・5484・9691・7490・7183・3787・7082・7240・3681(効力2026/07/01–2026/11/27)はスクリーニング全19ページ(3,494銘柄を解析、HITS 3,684)に出ない。詳細ページは残るが DATA DATE が廃止日付近で凍結し(例: 6044 は廃止前日、4178 は廃止前日)、最新指標への混入はない。出典: [JPX 上場廃止銘柄一覧](https://www.jpx.co.jp/listing/stocks/delisted/index.html)(2026/11/27 更新)。再現: 上記 screening 全頁取得 + 詳細ページ GET。
- **市場変更5件の残存**: 7600(2026/11/27・プライム→スタンダード)、3987(11/19・グロース→スタンダード)、7038(11/06・プライム→スタンダード)、4574(11/02・プライム→スタンダード)、3491(10/28・グロース→プライム)はいずれも母集団内に残り当日鮮度で表示される。出典: [JPX 市場区分変更一覧](https://www.jpx.co.jp/listing/stocks/transfers/index.html)。再現: 詳細ページ GET と screening 全頁。
- **調整済み終値と生 OHLC の分離・HOLD 設計**: `DailyOhlcv.adj` は別系列(`src/shared/types.ts:16-17`)。SMA・モメンタム・スクリーニングは adjclose 使用、ATR・前日比・出来高は受領 OHLCV 使用で、二重適用なし。報告分割を跨ぐ計算窓は HOLD 理由付きで NULL 化(`src/shared/yahoo/stock-corporate-events.ts:279-286` の `STOCK_SPLIT_WINDOW_HOLD`)。実原本 fixture の SHA 照合付きで 114 テスト PASS(`src/shared/yahoo/stock-split-windows.test.ts` 等 5 ファイル実行、2026-11-30)。鮮度ゲートも動作し、スクリーニングに「鮮度不足で除外 1件」が表示される。

## 4. 確かめられなかった点と、その理由

- **D1 生 OHLC・指標の実値と日次断差**: D1 への直接読み(`wrangler d1 execute --remote`)には認証情報がこの環境に無い(.env 不在・シェル env に Cloudflare 系変数なし・`wrangler` 未導入)ため使えず、公開面(HTML・母数・DATA DATE)では履歴の実値連続を直接見られない。株価詳細の株価・時価総額・EPS のみ検証し、生 OHLC の段差・HOLD 残存件数は未検証。実施には `wrangler d1 execute --remote` の SELECT による `swing_daily_ohlcv`(生 OHLCV + `adj` 別列・約90営業日保持、`services/swing-trading/src/db/schema.ts:38`)・`swing_stock_indicators`・`rsi_percentile` の読取が必要。
- **R2 VWAP 日足と intra の権利日連続**: R2 バケットは公開面なし(Worker binding 読取のみ)で、公開 GET では検証不可。5分足・日足の分割跨ぎ HOLD(`scripts/vwap/lib/daily-holds.ts` 系)の本番残存状態も未確認。
- **発行済株式数・時価総額の一次資料照合**: EDINET/TDnet の個別有報・開示と保存値の逐件照合は未実施(公開面には株数自体が出ないため)。代わりに内部整合(時価総額・株価・PER・EPS の相互一致)で確認した。`docs/test-logs/corporate-actions-sources-20261017.md:18-26` の株数精度の既知論と併せ、逐件照合は別途必要。
- **銘柄コード変更の実例**: 直近2年に該当するコード変更の公式実例を特定できず検証対象なし。コード変更は母集団・指標が旧コードに残る代表的リスクだが、今回の実例集合に含まれなかった。
- **7176 の区分特定**: 上記 §2 の通り。JPX 上場銘柄一覧 XLS へのローカル照合が未実施。

## 出典一覧

- JPX 上場廃止銘柄一覧: https://www.jpx.co.jp/listing/stocks/delisted/index.html
- JPX 市場区分変更銘柄一覧: https://www.jpx.co.jp/listing/stocks/transfers/index.html
- 楽天証券 株式分割一覧(2025Q4): https://www.rakuten-sec.co.jp/ITS/Companyfile/stock_split_20254.html
- 楽天証券 株式併合一覧: https://www.rakuten-sec.co.jp/ITS/Companyfile/reverse_stock_split.html
- 楽天証券 株式併合一覧(2026Q2): https://www.rakuten-sec.co.jp/ITS/Companyfile/reverse_stock_split_20262.html
- 楽天証券 株式併合一覧(2025Q3): https://www.rakuten-sec.co.jp/ITS/Companyfile/reverse_stock_split_20253.html
- 楽天証券 株式併合一覧(2025Q4): https://www.rakuten-sec.co.jp/ITS/Companyfile/reverse_stock_split_20254.html

## 付記

- 読み取り専用で実施した(SELECT/GET のみ。書込・migration・deploy なし)。秘密値は出力していない。
- 利用枠(開始時): Window 2%、Weekly 62%。終了時: Window 2%、Weekly 62%。
