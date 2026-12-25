# 決定的な本番処理

更新: 2026-11-03。**本文39/基本補足と優待の決定的同期はGitHub Actions日次。Mac定期は廃止・停止済みで、Clef・競合の意味判断・優待`--allow-model`は[月次手動](mac-monthly-manual.md)**。[取得元・機能の全件一覧](batch-data-inventory.md)を参照。取得・抽出・計算・照合・保存・検証は通常CLIと共有関数を使う。過去分の有限補完も同じparser・保存・停止条件を通す。

予定・担当・先行条件・LLM利用は[README](../README.md#本番の定期処理先行条件llm利用)、workflowとSSHの運用は[本番処理一覧](production-job-inventory.md)、最新の実測・残件・未受入は[10/25の作業記録](work-plans/production-completion-20261025.md)を参照する。予定と実行成功、個別復旧と全件完了を区別する。

## 実行場所

| 場所 | 担当 | 実行しない処理 |
|---|---|---|
| Cloudflare | API、予定のdispatch、receiptと期限の監視 | 長時間の全市場取込 |
| GitHub Actions | 日次/月次のNode・Python取得、構造抽出、金融計算、原本保管、本文39/基本補足・優待機械同期 | 事業タグの定期モデルwriter |
| 旧Mac | 定期2本をdisable/unload済み。Clef・競合の意味判断・優待`--allow-model`だけ月次手動 | 自動再開しない。state/未完記録/原本を保持 |
| SSH nipogi | 必要対象を固定した不足補完 | 日次の重複cron、全履歴RAWミラー |

ローカル・SSHはリポジトリのNixと依存lockを使う。本番Actionsの通常CLIと入力契約を合わせ、復旧中のruntime・設定は固定する。

株式同期とVWAPの市場session・日足・5分足は、Actionsで開始前にNode直接取得を明示選択する。既存のD1共有停止と通信期限を通し、失敗後にCloudflare経由へ切り替えない。VWAPの通常CLIは`--yahoo-direct`を使い、Actions run IDとjob開始時計がない指定を取得前に拒否する。

財務NULLの[有限診断](financial-null-audit.md)はNixの手動CLI。コード別の③読取だけにsingle-attempt/HTTP上限/絶対期限を適用し、保存原本のlocal再解析を分離する。既存normalizerの任意診断で理由を残し、Actions/CF/Macの通常writer・定期・計算結果は変更しない。未完partitionや原本HOLDを全履歴充足にしない。

## 機械処理と意味判断

- 株価・需給・有報・IR・財務・保有・原本索引は機械処理。未取得、主体不明、期間/単位/basis不一致を別値で埋めない。
- 旧事業タグは適格新規の初回、実入力変更、固定修復だけ`Cloudflare/clef-flash`。現行MPS限定で、月次手動の準備のみ。日次自動は停止中。保存済み同入力の判断は再利用する。自由文を作文して事業内容へ入れない。
- 本文39/基本補足と優待要約の決定的部分は`sync:mechanical`で日次処理する。未対応は理由付き保留。優待の既存MLXはMac月次手動の`--allow-model`だけ。
- 競合は候補・質問・保存物検証まで機械化。定期の意味判定は停止を維持する。

- 優待の新設・変更・廃止は、保存済みの適時開示の本文から反映する (`pnpm yutai:disclosure`。手動。Macで実行)。対象の選び出し・引用と数字の照合・金額の判定・計画・反映・反映後の照合はCLIが行い、「どの株数に何が、いつから」を読み取るところだけを外部の読み手に渡す。結果は開示の本文のSHAに束縛し、本文に無い引用・株数・月・金額が1つでもあれば会社ごと採らない。読んだ後に開示か行が変わっていれば止まる。先行条件は適時開示の本文の保存 (`ir-pdf-backfill`)、止まる条件は共有の書き込み担当の未完了の予約。

## 保存・資格・停止

1. 一次原本は`src/shared/notion-archive/`経由で物理保管し、実体・全SHA・metadataを検証する。D1へ構造化、R2へ時系列・receiptを保存する。
2. 主体・書類・期間・最新pointerを確認し、既存writerのPRE/CAS/POSTを通す。株式分割・併合・増資等は法的効力・株数/単位・価格basisが成立したものだけ金融計算へ使う。
3. Yahoo 429/503は共有期限内の後続取得を止める。D1の期限読取失敗でも上流へ進まない。株式は物理照合済みの正常snapshotだけを保存して元の取得停止を返し、全量成功時の集計・掃除へ進まない。
4. 通信や保存の結果不明はintent/inFlightを残し、自動再送しない。価格PUTだけは同processで送信した全bytes・全metadataを単発の完全GETで確認できた場合に限り、ACK不明の証拠を残して続行する。旧値や照合不能は停止を維持し、過去runのunknownを解除しない。Notionの明示429は未実行が確定しているため結果不明とは分ける。有報の日次経路（`catchup`）は429だけを Retry-After 後に送り直し、尽きた場合も inFlight を外して次の回が同じ書類から再開する。有報の本文は、前回の実行が追記の途中で切れて先頭部分だけ残っていれば、次の回が保存済みの全ブロックを照合したうえで残りだけを足し、全文照合の後に確定する。1ブロックでも違えば何も足さない。明示の修復・置換CLIは単発のまま送り直さない。
5. EDINET情報修正は、修正前後の主体・形式・期末、保存ZIP、通常parserの全factsと全文が完全一致した観測だけを追記台帳で解決する。取下げ・不開示・parser不一致はHOLD。
6. `exit0`・未処理0・タグ判定済みだけで全データ充足とは扱わない。全no・要確認・候補0・原本なしを分け、予定日・対象集合・結果・欠測理由・receiptで検収する。
7. `tdnet_hourly` は、やのしんの監視窓が 14400 秒以内でも、公式一覧（`I_list_*.html`。ページャは10ページごとの区切りと前後1ページだけを出す）を確定できないときは fresh にも 0 件成功にもしない。やのしんが 1 件以上のときは、最新時刻を分へ切り捨てた締切より前の doc_id だけを公式と比べ、1 件でも違えば count_mismatch。同じ分とそれより後は次の run に回す。予定 19:00 はその件数と doc_id をログに残す。予定 09:00 は直前の平日の doc_id 集合全体を照合し、違えば失敗する（分の締切は掛けない。JPX 休場日は推測しない）。当日レコードの処理が新規取得期限で止まっても、この照合は実行してから期限の失敗を返す。照合不一致は、その回に保存できた当日分を残したまま失敗する。やのしん 0 件のときは締切が無く、公式件数 0 との等号のまま。休日は HTTP 200 で「に開示された情報はありません。」かつ表も kaijiSum も無いページだけ。取得失敗（FetchError）とは分ける。追加 GET は最大 40。14400 秒は変えない。

8. 自社株買い関連開示のPDF原本は `tdnet-buyback-archive.yml`（毎日20:40 JST、GitHub schedule）が、TDnet原本の保持期間（約40日）のうちにR2 `kabulab-cf/tdnet-buyback-pdf/` へ退避し、台帳 `ir_buyback_pdf_archive` とNotion日別バッチ（ルール6）へ記録する。取得上限（株数・金額・期間）は本文の定型表からの決定的抽出のみで、抽出不能はNULLのまま理由を分ける。原本確定不能は `unavailable` 行、一過性失敗は無記録で翌日以降が回収する。読み取りは jss-api-private の `/v1/buyback-pdfs`。

9. 短信XBRLの取り込み漏れは `tdnet-xbrl-backfill.yml`（毎日22:10 JST、GitHub schedule）が翌日以降に埋める。`tdnet_hourly` は1回30分で止まるため、決算集中日（1日2,000件超）は処理しきれない前提で置く。
   - 対象は「`ir_disclosures` にXBRL付きの短信としてあるのに、数値の行（`jss_financials` と `jss_financial_forecasts`）のどちらにも書類IDが無い」もの（`jobs/tdnet_xbrl_gap.py` の1か所で定義し、`ops_check` も同じ判定を使う）。原本が `jss_raw_files` にあるだけでは済みとしない。保存の途中で止まった回と、書類IDの無い2026-09-10までの原本には、数値か会社予想が無い。2回以上取得しても数値の無い書類は、警告に出して外す。
   - 取得元はJPX「上場会社情報サービス」の `https://www2.jpx.co.jp/disc/{5桁コード}/{ファイル名}`。TDnet本体は約1か月で消えるが、こちらには過去分が残る（2026年4月〜12月の抜き取り42件中41件）。保管済み18件とSHA-256が全て一致した（2026-12-24）。当日分は未掲載（404）なので前日までを対象にする。
   - 保存は `tdnet_hourly` と同じ関数を通す。既存行より古い開示は上書きしない（開示日時の比較）。
   - 過去分は `gh workflow run tdnet-xbrl-backfill.yml -f since=YYYY-MM-DD -f until=YYYY-MM-DD -f shards=3 -f budget_min=330`。処理済みは台帳で分かるので、同じ指定の再実行で続きから始まる。
   - Notion ④開示書類の抜けは別に `tdnet-disclosure-fill.yml`（毎日05:40 JST）が埋める。毎時の最終回は19:00で1回15分の打ち切りがあるため、19時以降の開示と決算集中日の残りは必ず抜ける前提で置く。過去分は `gh workflow run tdnet-disclosure-fill.yml -f since=YYYY-MM-DD -f budget_min=330`。上場・廃止の状態が古い開示で戻らないよう、終了日は指定せず前日までを対象にする。
   - EDINET側（一覧・CSV/XBRL・PDFの原本と④の行）の抜けは `edinet-fill.yml`（毎日05:50 JST）が埋める。`edinet_daily` は動かなかった日へ自分では戻らないため（2026-07-06・07-13〜17・10-05は丸ごと、10-19は途中から無かった）。原本が揃っていても財務の行（D1 `jss_financials`）へ反映されていない有報・半期などは、同じジョブが処理し直す（2026-07-31以前に提出された訂正報告書の多くが、原本の保管だけで止まっていた）。過去分は `gh workflow run edinet-fill.yml -f since=YYYY-MM-DD -f until=YYYY-MM-DD -f limit=3000 -f budget_min=330`（`-f financial_only=true` で大量保有を除き、財務書類だけにする。`-f shards=8` で会社ごとに分担して並べる。財務書類は1件に数十秒かかり、そのほとんどが保管先の応答待ちなので、数千件を埋めるときは分ける。Notionへの通信速度の上限は、分担の数によらず合計2.5回/秒）。`edinet_daily` と同時に動かない設定なので、21:00の定時に重ならない時間に起動する。
   - 有報の5年分の1株配当は `edinet-dps-backfill.yml`（毎日06:10 JST、1回300書類まで）が入れる。日次の取込は当期の値だけを入れるため、新しく入った有報（過去分の補完で入ったものを含む）を翌日以降に拾う。数千件をまとめて処理するときは `-f limit=1000`。
   - 財務の読み取り（`transform/normalize.py`・`direct_roa*.py`・`convert/xbrl_to_csv.py`）を直すと、`financials-reparse.yml` が main への反映をきっかけに保管済みの原本を1周読み直し、前に取り込んだ行の空欄を埋める。日次の取込も抜けを埋めるジョブも既にある行は見直さないので、読み取りを直しただけでは過去の行に空欄が残る（IFRSのCFは2026-10-26に読めるようになったが、それより前の約2,000行は2か月後も空欄だった）。
     - 既にある値が変わる・消える行、決算期や連結・単体が行と違う行は書かずに、今の値と読み直した値をログに出して失敗にする。内容を確かめたら `gh workflow run financials-reparse.yml -f allow_replace=true` で書く。
     - 原本はpCloudから読む。Notionを使うのは書き直す行だけ。pCloudに控えの無い原本は `-f notion_originals=true` を付けたときだけNotionから読み、控えも作る。
     - 書き直しは日次と同じ関数を通し、出典・公開区分・取得日時は変えない。同じ指定で何度動かしても、値の同じ行には書かない。

   - 開示のPDF原本と本文の抜けは `ir-pdf-backfill.yml`（毎日00:10 JST）が埋める。平日19:00の `catchup` は公開から40日以内の未保存だけを1回25分の予算で拾うので、決算集中日にあふれた分と、一覧だけ先に入れた過去分は拾い切れない前提で置く。
     - 対象は `ir_disclosures` に行があり、Notionの行（PDF）か本文が無い開示。取込の条件（`unsavedDisclosureCondition`）は日次と共有する。2026-04-01より前は一部の月だけの行なので既定では触らない。
     - 取得元はTDnet、無ければJPXの同じ会社・同じ公式ファイル名の原本だけ。別の書類で代用しない。両方に無いことを3日以上・48時間以上かけて確かめた開示は対象から外し、`ops_check` が終端として出し続ける。Notionの状態が `unavailable`・`error` でPDFの無いページは、確定した不在とみなさず取り直す。
     - 銘柄IDで3つに分担し、同じ銘柄のNotion表を同時に触らない。過去分は `gh workflow run ir-pdf-backfill.yml -f budget_min=330`。保存済みはD1で分かるので、同じ指定の再実行で続きから始まる。
     - 本文の抽出器を直した後は、`gh workflow run ir-pdf-backfill.yml -f recheck_before=<直した版が入ったJST日時 YYYY-MM-DDTHH:MM> -f budget_min=330` を1度実行する。それより前に判定した保存済みの本文を公開先のPDF（公開先に無い開示は保管原本）から読み直し、抜けていた開示だけを保管原本から書き替える（`disclosure-text-recheck.ts`）。前の本文の文字が残らない開示は触らず「要確認」として失敗で知らせる。
     - `ops_check` の未保管の判定は、公開40日以内だけでなく2026-04-01以降の全件を数える（2026-12-24に変更）。40日を過ぎた約1.9万件が判定から外れて、欠けが見えないまま残っていたため。

10. 原本と控えの置き場所は「画面・APIが都度読むものはR2、それ以外はpCloud」とする（正本は [設計書 §3.6](CF-CANONICAL-DESIGN.md)）。
   - 原本は取得時に `cloud_store/sink.py` が振り分ける。`--require-cloud` のジョブはpCloudの設定が無ければ開始前に止まる。保存はpCloudが返すSHA-1と手元の内容が一致したときだけ成功とする。
   - `pcloud-archive.yml`（毎週日曜05:20 JST、GitHub schedule）が、完了から7日たったNotion更新の控えをpCloudへ写し、pCloud保管とされている台帳の全行について実体の有無とサイズを照合し、目録（`目録/*.csv`）を作り直す。書類名はEDINETの提出一覧の原本とTDnetの開示一覧から引き、分からないものは空欄のままにする。
   - R2からの削除はこのジョブでは行わない。

## 欠測の定点監視と自動再取得

定点監視は既存の `ops_check`（日次 23:30 JST、全日次ジョブ完了後）が担う。`freshness_probe` が実表を測り、`ops_check` が SLO・カバレッジ・欠け日を判定して、違反は SLO 違反 Issue へ出す。2026-11-24 の実測では検知自体は機能していた（11 項目を検知）が、対処が Issue へのコメント蓄積だけで欠測が残り続けていたため、再取得を接続した。

`ops_check --refetch-plan-out` は、検知した欠測のうち「既存の手動 dispatch 入口で対象を絞って冪等に埋め直せる分」だけを計画 JSON にする（`pipeline/src/jp_stock_pipeline/jobs/refetch_plan.py` が純粋関数で組み立てる）。ops_check.yml の後段ステップが計画を読み、対象 workflow に実行中・待機中の run が無い場合だけ `gh workflow run` で dispatch する。ops_check は日次1回なので自動 dispatch も最大1日1回/対象で、回復は翌日の判定で確認する（緑に戻れば Issue は既存の仕組みで閉じる）。

自動再取得の対象（2026-11-29 時点）:

| 欠測 | 再取得先 | 上限 |
|---|---|---|
| VWAP 保存日足が2取引日以上遅れ・欠落の銘柄 | `vwap-ingest.yml`（`target=daily`, `daily_codes`=欠測銘柄） | 50 銘柄 |

短信XBRLの取り込み漏れは、この計画を通さず専用の日次ジョブ（上記9）が直接埋める。`ops_check` は開示から5日たっても残っている分だけを違反にし、JPXに原本が無いと確認済みの書類は件数と書類IDを毎日warningに出す。

定時の日足・5分足が途中で止まった夜（保存結果の不明、保存先やD1の一時的なエラー、期限）は、同じ workflow の `resume` job が続きを1回だけ出す。日足が止まったときは `target=daily`（取得の済んだ銘柄は取得元へ行かずに飛ばす）と `target=intra` を順に出し、間に18時の株価取得が入れるようにする。5分足だけが止まったときは、保存の済んでいない銘柄だけを `target=intra` に渡す。結果不明のPUTを送り直すのではなく、新しい run が保存物を読み直してから条件付きで保存する。続きは手動用の対象で動くので、また止まっても次は出ず、翌営業日の定時が拾う。取得元の停止中は、共有の停止状態を見て取得前に止まる（11-16〜12-25 の29営業日のうち14夜が、エラー1回で途中で止まっていた）。

VWAP の HOLD（配信元の最新行が benchmark 日に届いていない session HOLD、保存済み行が新応答から消えた repair HOLD）は、writer が D1 台帳 `vwap_daily_holds` に記録する（2026-11-29 に本番へ表を作成）。定時の5分足が終わったあと（22時台）、同じ job が台帳の未解決銘柄だけを `ingest:vwap-daily --held` で取り直す。上場から約1か月までの銘柄は、夕方の応答に当日の1本しか無く repair HOLD になるが、夜には上場日からの全履歴がそろうため（2026-12-24 に 18:22 と 19:17 の応答で確認）。5分足が exit 0/1 以外で終わった夜は叩かない。取り直しでも残った HOLD は失敗に数えず、台帳に残す。^N225 の終値は日付が変わると空になるため、取り直しは当日中だけ有効である。

信用残（`scheduled-margin`、平日17:00）は、JPXの一覧に残る5営業日分を毎回見て、保存していない日と、訂正版（ファイル名の末尾に `_01`）が出た日も取り込む。訂正版の原本は `jpx-margin-daily-<基準日>-r1` として最初の版と並べて保管し、R2の値は訂正後に置き換える。取り込んだ日は、前後に保存した営業日と「残高 − 前日比 = 前の営業日の残高」を全銘柄で照合し、合わなければ保存したうえで job を失敗させる（間の日の抜けか、訂正の見落とし）。JPXは5営業日を過ぎたPDFを消すため、それより前の日は、Internet Archive にある無加工の写し（URLの日時の後ろに `id_`）を人が保存し、`pnpm ingest:vwap-margin --capture=<保存したファイル>,<写しのURL>` で渡したときだけ取り込める（複数指定可。訂正が連続する日は一度に渡す）。Internet Archive は自動取得を断るため、CLIからは取りに行かない。写しは照合が全銘柄で合うときだけ使い、合わなければ何も保存しない。写しも無い日は欠けたままにする（2026-12-10。前日比から逆算した値は観測値ではないので入れない）。

配信元が古い履歴を返さなくなった銘柄（8303 は 2026-11-24 より前が返らない）は、欠けたのが応答の先頭より前だけで、重なる全日の四本値と出来高が一致するときに限り、保存済みの古い日を残して新しい日をつなぐ。保存物の `retainedHistory` に境界日・本数・引き継ぎ元の応答（観測時刻と SHA-256）を残す。重なりが無い、または1日でも値が違うときは repair HOLD のままにする。

ops_check は未解決で2回以上の run で観測された銘柄を計画から外し、理由別の内訳を違反行に出す（同じ run の取り直しは1回と数える）。5 JPX 営業日ごとに1回は計画へ戻して配信元の回復を検知する。台帳が読めない場合は外さず再取得で試す側に倒す。

適時開示 PDF の Notion 未保管は当初 `backfill.yml` の `job=ir`（月範囲）へ流したが、実測で使えず 2026-11-29 に対象から外した。初回 dispatch は成功しても未保管 3 件（tdnetId=1289486,1292798,1295712）は解消せず、2 回目以降は月次アーカイブ鍵 `tdnet-2026-11` の入力変更で保全停止（書込0）になる。入口を追加するときは、dispatch できることではなく「欠測が実際に埋まる」ことを実地で確認してからにする。

その後の切り分けで、この3件は差替・取り下げによる原本の恒久不在だった（catchup が毎日試行して両経路 404）。writer は不在観測を D1 台帳 `ir_pdf_source_absence` に日単位で記録し（2026-11-29 に本番へ表を作成）、ops_check は異なる JST 日で3日以上・48時間以上にわたる不在を「終端」として未保管の違反から分け、毎日 warning で出し続ける。終端までは従来どおり違反として Issue に出る。PDF が再び出れば通常経路で保管され、台帳は解消として残る。

自動再取得しないもの: HOLD・通信/保存の結果不明（上記4の自動再送禁止を維持）、コード起因の失敗（再実行しても直らない）、売買なし等で原本が存在しない欠測、全量再実行が要る欠測、上限を超える系統障害規模の欠測。これらは従来どおり Issue で人が見る。上限で計画から外した場合も、判定ログに理由を残して黙らない。対象を増やすときは、対象を絞れる冪等な手動入口があることを先に確認し、`refetch_plan.py` に上限付きで足す。

## マクロ欠け日

定時 `scheduled-context`（Actions の market context sync。米東17:00。夏は火〜土 06:00 JST、冬は火〜土 07:00 JST）は予定日の1行に加え、終端日から30暦日の日米共通営業日で `swing_market_context` に無い日を検出する。検出は予定日の chart（1mo、追加取得なし）と、日本側の保存原本（R2 `macro/jp-close/<日付>.json`、JP leg）だけを使う。値が欠けたらその日は HOLD で、別日の終値では埋めない。

日本側の原本は、次の2つの場合も新しい取得をせずに埋める（2026-12-16・12-23 の2日が欠けた原因への対処）。

- 夕方の Yahoo 応答で前営業日の終値だけが空のとき: 前営業日の保存原本にある確定終値を前日終値に使う。どの原本から取ったかを manifest の `n225.prevCloseFrom` に残す。前営業日の原本も無ければ HOLD。
- 夕方の原本を保存できなかった日: 翌営業日の保存原本から復元する（`recoverMacroJpLeg`）。日経平均はその日の日付つき終値、日経VIは翌営業日のページの「前日終値」を使う。日経VIは現物市場の営業日だけ算出されるため、その前日は欠けた日に決まる。保存原本48日ぶん（2026-10-14〜12-24）で公式の日次終値と全件一致した。

D1 への INSERT は環境変数 `MACRO_CONTEXT_GAP_FILL=1` のときだけ（既定は未設定で検出のみ。Actions はリポジトリ変数を渡す）。既存行は `ON CONFLICT DO NOTHING`。開始窓は米東17:00–17:30、保存期限は17:00の60分後（夏 22:00 UTC、冬 23:00 UTC）。ops_check は同じ30暦日の欠け日数を読み、`MAX(date)` との比較も残す。

リポジトリ変数 `MACRO_CONTEXT_GAP_FILL=1` は設定済みで、欠け日は次の定時 run が書き込む。揃わなければ HOLD のまま翌 run で再試行し、30暦日を過ぎた日は対象から外れる。米国の短縮取引日（次回 2026-12-24）は VIX の session guard で当日分が HOLD になり、欠け日補完で埋まる。

株式の翌朝再確認（未実施の設計）: 薄い銘柄は当日行の配信が夕方の定時 run に間に合わず、翌朝には存在するため、失敗した取引日を対象にした翌朝の銘柄限定再確認が要る。失敗分類は台帳 `stock_sync_failures` に記録済み（2026-11-29 に本番へ表を作成）。ただし `runDailySync` を部分母集団でそのまま回すことはできない。Phase 3.5 の entry_signals sweep と Phase 6 の投影掃除は run 開始時刻を境に他銘柄の行を消し、母集団 overlay・完了記録・実行窓も全量 run 前提のためである。再確認は、銘柄ごとの同期部品だけを再利用し、overlay・sweep・prune・投影掃除・完了記録を通さない専用経路として作る。対象日は明示入力とし、最新完了 JPX セッションと一致するときだけ実行する。価格書込後に同日のセクター集計だけを再実行する。対象分類は配信未提供（source_unavailable）と、再確認時点で前進した銘柄に限る一過性（networkparse）だけとし、unknown・保存失敗・価格ガード・履歴 HOLD は自動対象にしない。入口ができたら、固着銘柄（例: 5969）の手動 dispatch で D1 の最新日が前進することを確認してから再取得計画へ接続する。

## 必要原本だけを扱う

歴史78,832件の全量R2コピー・独立全量再GETは停止した。最新shina等の本番が実際に読む原本は`raw:required`で対象を先に絞り、通常validator・本文SHA・索引を確認する。必要な過去原本だけ個別に補完し、原本不足を生成値で補わない。

本文39列の同期、保有明細・価格queue、海外/受注backfillは通常共有publisherを使う。意味判断・金融資格・原本保存・本文同期の完了を互いに代用しない。各機能の実測と未受入は復旧状況から対応する検証記録を参照する。

## 情報修正の派生metadataだけを明示訂正する

`yuho:reaccept:derived-metadata`は明示1doc・保存済みイベント/元提出日一覧のprivate receiptと各SHA・10分以内の予算を必須とする。上流取得は行わず、元提出日一覧の実物がない場合もSTOPする。通常のstrict/v1やreaderは変更しない。現旧ZIP全member、主体/native8、全facts・本文索引・全文、省略理由の完全一致から、通常parserの`honbun_file`/`overseas_parse_status`/`overseas_honbun_file`/`overseas_omission_json`だけを候補にする。旧manifestのunknownはPREへそのまま残す。

```bash
nix develop --offline --no-write-lock-file --command pnpm yuho:reaccept:derived-metadata \
  --doc=<明示docID> --event-snapshot=<private receipt> --event-sha256=<receipt SHA256> \
  --original-snapshot=<元提出日private receipt> --original-sha256=<receipt SHA256> --budget-min=10
```

`.env`はcanonical repoと同じ親のprivateファイルを明示loadする。planの`preSha256`を確認後、同じ引数に`--execute --expected-pre-sha256=<plan SHA256>`を加える。PREは現在時刻や一時URLに依存しない。同一Git common rootの`tmp/edinet-information-edit-basis/<docID>/`へO_EXCLでlatch・完全PRE/INTENT/POSTを保存し、既存共有ownerを取得する。PRE/POSTは既存`一次データ｜yuho-quant`にも`information-edit-basis:<docID>:<PRE SHA256>:PRE/POST`で物理保管・全bytes確認する。全材料を再照合し、issuer/現主体・観測/解決集合・全データ・進捗の同一batch CASを通した一度だけの4列UPDATE後、完全POSTと元strict一致を検証する。金融数値・本文・時計・解決台帳は更新しない。

成功も`basis_reaccepted_resolution_pending`であり、解決は通常のstrict再資格化へ残す。通常再資格化が元日付一覧の新captureを要する場合は、本CLIとは別の明示本番操作とする。unknownや失敗はowner/固定latchを保全し、自動再送・別dir迂回・状態解除を行わない。実3776回帰fixtureの元提出日receiptは保存原物から取得し、通信応答は明示offline controlとする。回帰を実運用の原典資格へ代用せず、本番適用は別途の対象限定受入が必要。
