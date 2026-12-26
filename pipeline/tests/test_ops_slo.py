"""鮮度 SLO とジョブ結果記録のテスト。

「壊れても音が鳴らない」が本システム最大の欠陥だった。実測:
  EDINET 11 営業日連続 processed=0 で「成功」/ JPX 33 日停止 / 優待 81.5 日停止
  jss_job_runs も jss_dataset_freshness も 0 行（writer 不在）
ここが機能しなくなったら気づけるようにする。
"""

from __future__ import annotations

import json
import logging
import re
from datetime import UTC, date, datetime, timedelta

import pytest

from _doubles import SqliteD1

from jp_stock_pipeline.cloud_store import datasets, ops, slo
from jp_stock_pipeline.contracts.market_calendar import is_session_day
from jp_stock_pipeline.jobs import freshness_probe, ops_check, runner
from jp_stock_pipeline.models import JST

# 移行元 kabulab-cf が所有する既存表。stockStock の schema.py は jss_* しか作らない
# ので、観測 SQL を流すためにテスト側で最小の DDL を置く。**マニフェストの SQL が
# 触る列だけ**を宣言している。
#
# 限界: ここは本番の DDL のコピーではないので、本番側の列名変更や列名のタイプミスは
# このテストでは検出できない（検出できるのは本番で実クエリを投げたときだけ）。
# だから PR では「マージ後に freshness_probe を手動実行して 9 行入ることを確認する」
# を必須手順にしている。
_LEGACY_DDL: tuple[str, ...] = (
    "CREATE TABLE core_stock_financials"
    " (stock_id INTEGER PRIMARY KEY, data_date TEXT, fetched_at INTEGER, price REAL)",
    # 取得時刻の列は宣言しない。設計書にも既存コードにも出てこないので、
    # マニフェストがそれを参照していたらここで `no such column` にして落とす。
    "CREATE TABLE ir_disclosures (id INTEGER PRIMARY KEY, stock_id INTEGER, tdnet_id TEXT, company_code TEXT,"
    " title TEXT, pubdate INTEGER, document_url TEXT, xbrl_url TEXT, notion_page_id TEXT)",
    "CREATE TABLE ir_pdf_source_absence (tdnet_id TEXT PRIMARY KEY, first_seen_at TEXT,"
    " last_seen_at TEXT, last_seen_date TEXT, observed_days INTEGER, resolved_at TEXT)",
    "CREATE TABLE edinet_dps_source_absence (doc_id TEXT PRIMARY KEY, code TEXT,"
    " first_seen_at TEXT, last_seen_at TEXT, last_seen_date TEXT, observed_days INTEGER,"
    " resolved_at TEXT)",
    "CREATE TABLE tdnet_xbrl_source_absence (doc_id TEXT PRIMARY KEY, code TEXT,"
    " first_seen_at TEXT, last_seen_at TEXT, last_seen_date TEXT, observed_days INTEGER,"
    " resolved_at TEXT)",
    "CREATE TABLE vwap_daily_holds (code TEXT PRIMARY KEY, reason_code TEXT,"
    " source_latest_bar TEXT, first_seen_run TEXT, last_seen_run TEXT,"
    " first_seen_at TEXT, last_seen_at TEXT, attempts INTEGER, resolved_at TEXT)",
    "CREATE TABLE swing_stock_indicators (stock_id INTEGER PRIMARY KEY, latest_date TEXT, latest_close REAL)",
    "CREATE TABLE p_momentum (stock_id INTEGER PRIMARY KEY, as_of TEXT, source_max_date TEXT, bars INTEGER)",
    "CREATE TABLE swing_market_context (date TEXT PRIMARY KEY)",
    "CREATE TABLE swing_sector_daily (date TEXT, sector TEXT)",
    "CREATE TABLE core_stocks (id INTEGER PRIMARY KEY, code TEXT, updated_at INTEGER,"
    " is_active INTEGER DEFAULT 1, instrument_type TEXT DEFAULT 'equity')",
    "CREATE TABLE universe_official_events (code TEXT, kind TEXT, effective_date TEXT)",
    "CREATE TABLE yutai_benefits"
    " (id INTEGER PRIMARY KEY, stock_id INTEGER, record_date TEXT, created_at INTEGER, updated_at INTEGER)",
    "CREATE TABLE yutai_disclosure_reviews (tdnet_id TEXT PRIMARY KEY, recheck_on TEXT)",
)


def _FakeStore() -> SqliteD1:
    """D1Store の代わりにローカル sqlite へ本物の SQL を流す。"""
    from jp_stock_pipeline.cloud_store.schema import SCHEMA_STATEMENTS

    return SqliteD1(ddl=(*SCHEMA_STATEMENTS, *_LEGACY_DDL))


_D1_ENV = {
    # run_job は dry-run でない限り NOTION_TOKEN を要求する（判定ジョブでも通る経路）
    "NOTION_TOKEN": "dummy-token",
    "CF_ACCOUNT_ID": "acct",
    "CF_API_TOKEN": "token",
    "CF_D1_DATABASE_ID": "db",
}


def _wire(monkeypatch, store: _FakeStore, *modules) -> None:
    """run_job 経由で走らせるための配線。本物の HTTP を一切出させない。"""
    from jp_stock_pipeline.cloud_store import d1 as d1_module

    def factory(settings, *, writer, database_id=None):
        return store

    for module in modules:
        monkeypatch.setattr(module, "D1Store", factory)
    # runner は関数内で d1 を import するのでモジュール属性を差し替える
    monkeypatch.setattr(d1_module, "D1Store", factory)
    monkeypatch.setattr(runner, "connect_local_store", lambda *a, **k: None)
    # 判定の本体テストは一覧を注入する。main() はネットワークへ出さない。
    # raising=False: 関数が無い版では属性を足すだけで、main() はそれを呼ばない。
    def _fresh_tdnet_listings(now: datetime):
        # 空配列は上流停止。無関係な SLO テストは、欠測窓に入らない生きた pubdate を渡す。
        return ([ops_check.TdnetListItem("yanoshin-live", None, now)], 0)

    monkeypatch.setattr(
        ops_check, "fetch_tdnet_window_listings", _fresh_tdnet_listings, raising=False
    )
    # 容量観測は database API を叩くので小さな値で差し替える (個別テストで上書き可)。
    # 入れないと probe のテストが本物の HTTP を出す。
    store.database_file_size = lambda: {"file_size": 1_000_000_000, "num_tables": 32}
    # VWAP保存日足の判定は R2 列挙を伴う。個別テスト (TestVwapDailyCoverage) が
    # 本体を見るので、main 経路では「母集団全件が当日書込済み」のスタブに倒す。
    class _FreshDailyR2:
        def list_objects(self, prefix: str):
            rows = store.query(
                "SELECT code FROM core_stocks"
                " WHERE is_active = 1 AND instrument_type = 'equity'"
            )
            stamp = datetime.now(UTC)
            return [
                {"key": f"daily/{row['code']}.json", "last_modified": stamp}
                for row in rows
            ]

    monkeypatch.setattr(ops_check, "_vwap_daily_r2", lambda settings: _FreshDailyR2(), raising=False)


def _jst_today() -> date:
    """JST の当日。UTC の暦日を使うと JST 夜間にテストが揺れる。"""
    return datetime.now(slo.JST).date()


NOW = datetime(2026, 9, 12, 0, 0, tzinfo=UTC)

# 観測ジョブが記録するデータセット（判定するもの + 判定しないが観測は続けるもの）。
_OBSERVED = set(slo.SLO_BY_DATASET) | set(slo.NOT_REFRESHED)


def _epoch_days_ago(days: float) -> int:
    return int((NOW - timedelta(days=days)).timestamp())


class TestFreshnessSlo:
    def test_全データセットに閾値がある(self) -> None:
        """閾値が無いと「33日古い」が異常か判定できない。

        観測する全データセットが閾値か、判定しない理由を持つことを守る。
        """
        assert len(slo.SLOS) + len(slo.NOT_REFRESHED) >= 7
        for s in slo.SLOS:
            assert s.green_hours < s.yellow_hours, s.dataset
            assert s.note, s.dataset

    @pytest.mark.parametrize("days, verdict", [(13, "green"), (15, "yellow"), (31, "red")])
    def test_優待は読んでいない開示の古さで判定する(self, days, verdict) -> None:
        assert "yutai_benefits" not in slo.NOT_REFRESHED
        assert slo.judge_observation(
            "yutai_benefits", latest_data_date=None, source_epoch=_epoch_days_ago(days),
            row_count=7921, now=NOW,
        ) == verdict

    def test_未定義のデータセットは緑にしない(self) -> None:
        """知らないものを「問題なし」に倒さない。"""
        assert slo.judge("unknown_dataset", _epoch_days_ago(0), now=NOW) == "unknown"

    def test_記録が無ければ緑にしない(self) -> None:
        assert slo.judge("d1_core_stock_financials", None, now=NOW) == "unknown"
        assert slo.judge("d1_core_stock_financials", 0, now=NOW) == "unknown"

    @pytest.mark.parametrize(
        ("dataset", "days", "expected"),
        [
            # 実測値そのもの
            ("d1_core_stock_financials", 0.1, "green"),      # 2.4h
            ("jsf_supply", 0.5, "green"),
            ("core_stocks", 33.0, "green"),       # 33.0日 = まだ緑（あと7日で黄）
            ("core_stocks", 41.0, "yellow"),
            ("core_stocks", 46.0, "red"),
            ("edinet_documents", 0.5, "green"),
            ("edinet_documents", 1.5, "yellow"),  # 36h
            ("edinet_documents", 3.0, "red"),
        ],
    )
    def test_実測値の判定(self, dataset: str, days: float, expected: str) -> None:
        assert slo.judge(dataset, _epoch_days_ago(days), now=NOW) == expected

    def test_境界ちょうどは緑(self) -> None:
        s = slo.SLO_BY_DATASET["d1_core_stock_financials"]
        assert s.judge(s.green_hours) == "green"
        assert s.judge(s.green_hours + 0.01) == "yellow"
        assert s.judge(s.yellow_hours) == "yellow"
        assert s.judge(s.yellow_hours + 0.01) == "red"


class TestRecordJobRun:
    def test_実行結果を残す(self) -> None:
        store = _FakeStore()
        ops.record_job_run(
            store, job_name="edinet_daily", status="成功", processed=0, failed=0,
            failed_codes=[], run_url="https://example/1", duration_secs=70.0,
            finished_at=int(datetime.now(UTC).timestamp()),
        )
        rows = store.query("SELECT * FROM jss_job_runs")
        assert len(rows) == 1
        assert rows[0]["job_name"] == "edinet_daily"
        assert rows[0]["processed"] == 0

    def test_失敗コードは上限で切る(self) -> None:
        store = _FakeStore()
        codes = [f"{i:04d}" for i in range(200)]
        ops.record_job_run(
            store, job_name="j", status="一部失敗", processed=1, failed=200,
            failed_codes=codes, run_url=None, duration_secs=None,
            finished_at=int(datetime.now(UTC).timestamp()),
        )
        saved = json.loads(store.query("SELECT failed_codes FROM jss_job_runs")[0]["failed_codes"])
        assert len(saved) == ops.MAX_FAILED_CODES

    def test_処理ゼロの成功も残る(self) -> None:
        """EDINET が 11 営業日「成功 processed=0」だったのを後から見つけられるように。"""
        store = _FakeStore()
        now = int(datetime.now(UTC).timestamp())
        for day in range(11):
            ops.record_job_run(
                store, job_name="edinet_daily", status="成功", processed=0, failed=0,
                failed_codes=[], run_url=None, duration_secs=70.0,
                finished_at=now - day * 86400,
            )
        rows = store.query(
            "SELECT COUNT(*) AS n FROM jss_job_runs"
            " WHERE job_name='edinet_daily' AND status='成功' AND processed=0"
        )
        assert rows[0]["n"] == 11

    def test_90日より古い履歴は書き込みのたび剪定する(self) -> None:
        """剪定が無いと空振り検知の ROW_NUMBER が無限に育つ (L-17)。"""
        store = _FakeStore()
        old = int((datetime.now(UTC) - timedelta(days=100)).timestamp())
        store.con.execute(
            "INSERT INTO jss_job_runs (job_name, status, processed, failed,"
            " failed_codes, run_url, duration_secs, finished_at)"
            " VALUES ('old_job', '成功', 0, 0, NULL, NULL, NULL, ?)",
            (old,),
        )
        store.con.commit()
        ops.record_job_run(
            store, job_name="new_job", status="成功", processed=1, failed=0,
            failed_codes=[], run_url=None, duration_secs=1.0,
            finished_at=int(datetime.now(UTC).timestamp()),
        )
        rows = store.query("SELECT job_name FROM jss_job_runs")
        assert [r["job_name"] for r in rows] == ["new_job"]

    def test_記録に失敗してもジョブを落とさない(self) -> None:
        class Broken:
            def query(self, sql, params=None):
                from jp_stock_pipeline.cloud_store.d1 import D1Error

                raise D1Error("boom")

        assert ops.safe_record_job_run(Broken(), job_name="j", status="成功", processed=1,
                                       failed=0, failed_codes=[], run_url=None,
                                       duration_secs=None, finished_at=1) is False

    def test_D1_未設定なら記録しないが落ちない(self) -> None:
        assert ops.safe_record_job_run(None, job_name="j", status="成功", processed=1,
                                       failed=0, failed_codes=[], run_url=None,
                                       duration_secs=None, finished_at=1) is False


class TestRecordFreshness:
    def test_1データセット1行で上書きする(self) -> None:
        store = _FakeStore()
        for n, ts in ((10, 100), (20, 200)):
            ops.record_freshness(
                store, dataset="d1_core_stock_financials", store_name="D1", location="core_stock_financials",
                writer="kabulab-cf daily.ts", latest_data_date="2026-09-11",
                row_or_object_count=n, bytes_=None, license_tag="personal-only", updated_at=ts,
            )
        rows = store.query("SELECT * FROM jss_dataset_freshness")
        assert len(rows) == 1
        assert rows[0]["row_or_object_count"] == 20
        assert rows[0]["updated_at"] == 200

    def test_date型を受け付ける(self) -> None:
        from datetime import date

        store = _FakeStore()
        ops.record_freshness(
            store, dataset="d", store_name="D1", location="t", writer="w",
            latest_data_date=date(2026, 9, 11), row_or_object_count=1, bytes_=None,
            license_tag=None, updated_at=1,
        )
        assert store.query("SELECT latest_data_date FROM jss_dataset_freshness")[0][
            "latest_data_date"
        ] == "2026-09-11"


class TestDatasetManifest:
    def test_SLOとマニフェストのデータセット集合が一致する(self) -> None:
        """片方だけ増えると「閾値はあるが測っていない」「測っているが判定されない」

        のどちらかが静かに生まれる。等号で縛る。

        判定しない（`NOT_REFRESHED`）データセットも観測は続けるので、マニフェストは
        「判定する」と「判定しないと理由つきで宣言した」の**和**と一致させる。
        両方に入る名前は import 時に `validate_declarations` が弾くので、和は
        互いに素である。
        """
        assert not set(slo.SLO_BY_DATASET) & set(slo.NOT_REFRESHED)
        assert set(datasets.DATASET_SOURCE_BY_NAME) == (
            set(slo.SLO_BY_DATASET) | set(slo.NOT_REFRESHED)
        )

    def test_SQLは1文の集約でUNIONを使わない(self) -> None:
        """D1 の compound SELECT 上限は 5。UNION を許すと構造的に抵触する。"""
        for src in datasets.DATASET_SOURCES:
            upper = src.sql.upper()
            # n は件数 (COUNT) か存在 (CASE WHEN MAX..IS NULL) のどちらか。
            # 大きい表は存在判定にしないと索引シークが全走査に落ちる (L-17)。
            assert "COUNT(" in upper or "CASE WHEN MAX(" in upper, src.dataset
            assert "MAX(" in upper or "MIN(" in upper, src.dataset
            assert "SELECT *" not in upper, src.dataset
            for forbidden in ("UNION", "INTERSECT", "EXCEPT"):
                assert forbidden not in upper, f"{src.dataset}: {forbidden}"

    def test_ライセンスタグが全件埋まっている(self) -> None:
        """1件でも None があると公開面のフィルタが判断できない。"""
        from jp_stock_pipeline.licensing import LicenseTag

        valid = {t.value for t in LicenseTag}
        for src in datasets.DATASET_SOURCES:
            assert src.license_tag in valid, src.dataset

    def test_混在する表は最も厳しいタグへ倒す(self) -> None:
        """core_stocks を commercial-ok にすると JPX 由来の断面メタが公開 API に出る。"""
        assert datasets.DATASET_SOURCE_BY_NAME["core_stocks"].license_tag == "personal-only"

    def test_uniform表のタグは地図と一致する(self) -> None:
        """二重宣言にしない（L-37）。導出元が uniform で無くなったら落ちる。"""
        from jp_stock_pipeline.cloud_store import governance as G

        checked = set()
        for src in datasets.DATASET_SOURCES:
            spec = G.TABLE_LICENSE.get(src.location)
            if spec is None or spec.kind is not G.TableKind.UNIFORM:
                continue
            checked.add(src.dataset)
            assert spec.tag is not None, src.dataset
            assert src.license_tag == spec.tag.value, (
                f"{src.dataset}: マニフェスト {src.license_tag} /"
                f" 地図 {spec.tag.value}"
            )
        # 空振り防止：今日 uniform 観測はこの 3 件。
        assert checked == {
            "d1_core_stock_financials", "tdnet_disclosures", "yutai_benefits",
        }, checked

    def test_uniformでない表は導出を拒否する(self) -> None:
        """行タグ・列地図・絞り込み観測に `_uniform_tag` を使うと落ちる。"""
        with pytest.raises(ValueError, match="uniform ではない"):
            datasets._uniform_tag("jss_raw_files")
        with pytest.raises(ValueError, match="uniform ではない"):
            datasets._uniform_tag("core_stocks")

    def test_観測SQLは読み取りだけ(self) -> None:
        """観測ジョブは移行元 (kabulab-cf) の本番 DB へのハンドルも持つ。

        マニフェストに書き込み文が混ざると、そこが移行元の本番データを壊す唯一の
        経路になる。SELECT 以外は構造的に禁止する。
        """
        # 単語境界で見る（`updated_at` の部分一致で誤検知しないため）。
        forbidden = re.compile(
            r"\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE|ATTACH|PRAGMA|VACUUM)\b"
        )
        for src in datasets.DATASET_SOURCES:
            upper = src.sql.upper()
            assert upper.lstrip().startswith("SELECT"), src.dataset
            assert ";" not in src.sql, f"{src.dataset}: 複文にしない"
            hit = forbidden.search(upper)
            assert hit is None, f"{src.dataset}: {hit.group(0) if hit else ''}"

    def test_epoch列の日付化はJSTへ寄せる(self) -> None:
        """UTC のままだと他データセットの JST 営業日文字列と 1 日ずれる。"""
        for name in ("tdnet_disclosures", "financial_forecasts"):
            sql = datasets.DATASET_SOURCE_BY_NAME[name].sql
            assert "'unixepoch','+9 hours'" in sql, name


class TestJudgeObservation:
    def test_測った結果ゼロ件は赤(self) -> None:
        """0 件は「分からない」ではない。jss_financials が実際にこれ。"""
        assert slo.judge_observation(
            "financials", latest_data_date=None, source_epoch=None, row_count=0, now=NOW
        ) == "red"

    def test_会社予想は開示日で判定する(self) -> None:
        """取得時刻 (fetched_at) はバックフィルでも進むので判定に使わない。

        source_epoch は今日でも、最新の開示日が古ければ赤。逆に開示日が
        新しければ緑。latest_date が無い行だけなら unknown のままにする。
        """
        recent_epoch = _epoch_days_ago(0.1)
        assert slo.judge_observation(
            "financial_forecasts", latest_data_date="2026-09-11",
            source_epoch=recent_epoch, row_count=10, now=NOW,
        ) == "green"
        assert slo.judge_observation(
            "financial_forecasts", latest_data_date="2026-08-01",
            source_epoch=recent_epoch, row_count=10, now=NOW,
        ) == "red"
        assert slo.judge_observation(
            "financial_forecasts", latest_data_date=None,
            source_epoch=recent_epoch, row_count=10, now=NOW,
        ) == "unknown"

    def test_測れていないならunknown(self) -> None:
        assert slo.judge_observation(
            "d1_core_stock_financials", latest_data_date=None, source_epoch=None,
            row_count=None, now=NOW,
        ) == "unknown"

    def test_取得時刻が新しくてもデータ基準日が古ければ赤(self) -> None:
        """偽の緑の回帰テスト。

        jss_supply_latest は data_date=2026-09-10 なのに fetched_at は 2026-09-11。
        supply_daily は fetched_at を全行 now_jst() で塗り直すので、取得時刻基準では
        日証金が同じスナップショットを返し続けても永遠に緑になる。
        """
        fresh_epoch = _epoch_days_ago(0.2)
        assert slo.judge_observation(
            "jsf_supply", latest_data_date="2026-08-20", source_epoch=fresh_epoch,
            row_count=4351, now=NOW,
        ) == "red"
        # 取得時刻だけを見る旧判定だと緑になってしまうことを明示しておく
        assert slo.judge("jsf_supply", fresh_epoch, now=NOW) == "green"

    def test_基準日の列が無い表は取得時刻で測る(self) -> None:
        """core_stocks は日付列が無いのでこれしか手がない。"""
        assert slo.judge_observation(
            "core_stocks", latest_data_date=None, source_epoch=_epoch_days_ago(33.0),
            row_count=4445, now=NOW,
        ) == "green"
        assert slo.judge_observation(
            "core_stocks", latest_data_date=None, source_epoch=_epoch_days_ago(46.0),
            row_count=4445, now=NOW,
        ) == "red"

    @pytest.mark.parametrize("basis", ["不明", "2026-09-12junk", "2026-02-30"])
    def test_不正な基準日を新しい取得時刻で緑にしない(self, basis) -> None:
        with pytest.raises(ValueError, match="基準日が不正"):
            slo.judge_observation(
                "d1_core_stock_financials", latest_data_date=basis, source_epoch=_epoch_days_ago(0.1),
                row_count=3764, now=NOW,
            )

    def test_欠損基準日は取得時刻で代用せずunknown(self) -> None:
        assert slo.judge_observation(
            "d1_core_stock_financials", latest_data_date=None, source_epoch=_epoch_days_ago(0.1),
            row_count=3764, now=NOW,
        ) == "unknown"



class TestBusinessDayAging:
    """土日月に日次データセットが赤にならないこと（週3日鳴る通知を作らない）。"""

    # 2026-09-11 は金曜。観測は 23:30 JST（cron 14:30 UTC）に走る。
    FRIDAY = "2026-09-11"

    def test_日曜に観測したEDINET一覧は月曜の実経過時間だけ加齢する(self) -> None:
        # 通常 ops 37254314741 の原観測: 10/4(日)の一覧、10/5(月)11:11 JST。
        # 開始日を除く土日の日数では、日曜の24時間を加齢へ足してしまう。
        now = datetime(2026, 10, 5, 2, 11, tzinfo=UTC)
        args = {
            "latest_data_date": "2026-10-04",
            "source_epoch": 1791124576,
        }
        assert slo.observation_age_hours("edinet_documents", **args, now=now) == pytest.approx(
            11 + 11 / 60
        )
        assert slo.judge_observation(
            "edinet_documents", **args, row_count=1453, now=now
        ) == "green"

    @pytest.mark.parametrize(
        ("start", "end", "expected"),
        [
            ((2, 23), (3, 1), 1),  # 金曜深夜から土曜: 金曜の1時間を消さない
            ((2, 23), (4, 1), 1),
            ((3, 12), (5, 11), 11),  # 土曜開始: 月曜の11時間だけ
            ((4, 0), (5, 11), 11),
            ((3, 10), (4, 14), 0),  # 週末内だけでは加齢しない
            ((2, 0), (5, 11), 35),  # 金曜の正当な35時間は黄のまま
            ((5, 8), (5, 11), 3),
            ((4, 23), (2, 23), 0),  # 起点が未来なら既存の0クランプを維持
        ],
    )
    def test_土日の実重複部分だけ差し引く(self, start, end, expected) -> None:
        base = datetime(2026, 10, *start, tzinfo=slo.JST)
        now = datetime(2026, 10, *end, tzinfo=slo.JST)
        assert slo.elapsed_hours(base, now, business_days=True) == expected
        assert slo.elapsed_hours(
            base.astimezone(UTC), now.astimezone(UTC), business_days=True
        ) == expected

    def test_金曜基準の35時間と暦時間の契約を保持する(self) -> None:
        monday = datetime(2026, 10, 5, 11, tzinfo=slo.JST)
        assert slo.judge_observation(
            "tdnet_disclosures", latest_data_date="2026-10-02", source_epoch=1790936100,
            row_count=1, now=monday,
        ) == "yellow"
        assert slo.elapsed_hours(
            datetime(2026, 10, 2, 23, tzinfo=slo.JST),
            datetime(2026, 10, 3, 1, tzinfo=slo.JST),
            business_days=False,
        ) == 2

    @pytest.mark.parametrize(
        ("label", "now_jst_day"),
        [("土", 12), ("日", 13), ("月", 14)],
    )
    @pytest.mark.parametrize("dataset", ["d1_core_stock_financials", "tdnet_disclosures", "edinet_documents"])
    def test_金曜の基準日は土日月でも赤にならない(
        self, dataset: str, label: str, now_jst_day: int
    ) -> None:
        now = datetime(2026, 9, now_jst_day, 23, 30, tzinfo=slo.JST)
        verdict = slo.judge_observation(
            dataset, latest_data_date=self.FRIDAY, source_epoch=None,
            row_count=100, now=now,
        )
        assert verdict in ("green", "yellow"), f"{dataset} {label}曜: {verdict}"

    def test_土日は緑のまま(self) -> None:
        for day in (12, 13):
            now = datetime(2026, 9, day, 23, 30, tzinfo=slo.JST)
            assert slo.judge_observation(
                "d1_core_stock_financials", latest_data_date=self.FRIDAY, source_epoch=None,
                row_count=100, now=now,
            ) == "green"

    def test_暦時間のままなら日曜に赤だった(self) -> None:
        """営業日加齢が無いと何が起きていたかを残す（この値が回帰の根拠）。"""
        sunday = datetime(2026, 9, 13, 23, 30, tzinfo=slo.JST)
        friday_midnight = datetime(2026, 9, 11, 0, 0, tzinfo=slo.JST)
        calendar = slo.elapsed_hours(friday_midnight, sunday, business_days=False)
        assert calendar > slo.SLO_BY_DATASET["d1_core_stock_financials"].yellow_hours
        assert slo.SLO_BY_DATASET["d1_core_stock_financials"].judge(calendar) == "red"

    def test_公表遅延のあるデータセットも平常時は緑(self) -> None:
        """日証金の貸借残は翌営業日公表なので data_date は常に T-1。

        lag_days が無いと jsf_supply は平常運転でも恒久的に黄になる。
        """
        friday_night = datetime(2026, 9, 11, 23, 30, tzinfo=slo.JST)
        assert slo.judge_observation(
            "jsf_supply", latest_data_date="2026-09-10", source_epoch=None,
            row_count=4351, now=friday_night,
        ) == "green"

    def test_18時writerは当日基準_翌営業日に欠落すると黄(self) -> None:
        for day, verdict in [(11, "green"), (14, "yellow"), (15, "red")]:
            assert slo.judge_observation(
                "d1_core_stock_financials", latest_data_date="2026-09-11", source_epoch=None,
                row_count=100, now=datetime(2026, 9, day, 23, 30, tzinfo=slo.JST),
            ) == verdict

    def test_JPX祝日は加齢せず翌営業日の欠落を隠さない(self) -> None:
        for day, verdict in [(12, "green"), (13, "yellow")]:
            assert slo.judge_observation(
                "d1_core_stock_financials", latest_data_date="2026-10-09", source_epoch=None,
                row_count=100, now=datetime(2026, 10, day, 23, 30, tzinfo=slo.JST),
            ) == verdict
        # 貸借残の翌営業日公表も10/12休場を飛ばす。
        assert slo.judge_observation(
            "jsf_supply", latest_data_date="2026-10-09", source_epoch=None,
            row_count=4351, now=datetime(2026, 10, 13, 23, 30, tzinfo=slo.JST),
        ) == "green"

    @pytest.mark.parametrize(
        "dataset", ["tdnet_disclosures", "edinet_documents", "financials", "financial_forecasts"]
    )
    def test_年末年始は提出が無いのが正常なので提出物を加齢しない(self, dataset: str) -> None:
        # 2026-12-31 と 2027-01-01 は平日（木・金）。最終の開示は 12/30。
        for year, month, day in [(2026, 12, 31), (2027, 1, 1), (2027, 1, 2), (2027, 1, 3)]:
            assert slo.judge_observation(
                dataset, latest_data_date="2026-12-30", source_epoch=None,
                row_count=100, now=datetime(year, month, day, 23, 30, tzinfo=slo.JST),
            ) == "green", f"{year}-{month}-{day}"

    def test_年始の営業日に止まっていれば従来どおり気づく(self) -> None:
        for day, verdict in [(4, "yellow"), (5, "red")]:
            assert slo.judge_observation(
                "tdnet_disclosures", latest_data_date="2026-12-30", source_epoch=None,
                row_count=100, now=datetime(2027, 1, day, 23, 30, tzinfo=slo.JST),
            ) == verdict


class TestAcceptedRed:
    def test_writerができたデータセットは受容から外す(self) -> None:
        """`financials` の writer（`cloud_store/financials.py`）が出来た。

        受容したままだと「実装済みの writer が動いていない」が受容済みとして
        沈黙する。受容は「今は直せない」ものに限る。
        """
        assert "financials" not in slo.ACCEPTED_RED
        assert "financials" in slo.SLO_BY_DATASET

    def test_受容理由が必須(self) -> None:
        """理由の無い受容は消音と区別できず、誰も外せなくなる。"""
        assert set(slo.ACCEPTED_RED) <= set(slo.SLO_BY_DATASET)
        for dataset, reason in slo.ACCEPTED_RED.items():
            assert reason.strip(), dataset
            assert len(reason) > 20, dataset


class TestNotRefreshed:
    """「そもそも更新しない」データセット。判定から外すのは加齢だけ。"""

    @pytest.fixture(autouse=True)
    def _declared_exemption(self, monkeypatch) -> None:
        """除外機能は明示した独立条件で試し、現在の月次優待を除外しない。"""
        monkeypatch.setattr(slo, "SLO_BY_DATASET", {
            k: v for k, v in slo.SLO_BY_DATASET.items() if k != "yutai_benefits"
        })
        monkeypatch.setattr(slo, "NOT_REFRESHED", {
            "yutai_benefits": "テスト内だけ更新停止を明示し、件数と不明の監視を維持する"
        })

    def test_理由が必須(self) -> None:
        for dataset, reason in slo.NOT_REFRESHED.items():
            assert len(reason.strip()) > 20, dataset
        with pytest.raises(ValueError, match="理由が無い"):
            slo.validate_declarations(slo.SLO_BY_DATASET, {}, {"yutai_benefits": "  "})

    def test_受容済みの赤と同時に宣言するとエラー(self) -> None:
        with pytest.raises(ValueError, match="両方に入っている"):
            slo.validate_declarations(
                slo.SLO_BY_DATASET,
                {"core_stocks": "直すまで受容する理由"},
                {"core_stocks": "更新しない理由"},
            )

    def test_閾値があるのに判定対象外にするとエラー(self) -> None:
        with pytest.raises(ValueError, match="SLOS に閾値がある"):
            slo.validate_declarations(
                slo.SLO_BY_DATASET, {}, {"core_stocks": "更新しない理由"}
            )

    def test_矛盾した宣言では_import_時に落ちる(self, monkeypatch) -> None:
        """`validate_declarations` を関数として試すだけでは、import 時の呼び出しを
        消しても緑のままになる（矛盾した宣言で ops_check が黙って起動する）。

        slo.py の本文を別名のモジュールとして、宣言だけ矛盾させて実行する。
        """
        import sys
        import types
        from pathlib import Path

        path = Path(slo.__file__)
        src = path.read_text(encoding="utf-8")
        original = "ACCEPTED_RED: dict[str, str] = {}"
        assert original in src, "ACCEPTED_RED の定義行が変わったらこのテストも直す"
        src = src.replace(
            original,
            'ACCEPTED_RED: dict[str, str] = {"yutai_benefits": "矛盾させるための受容理由"}',
        )
        src = src.replace(
            "NOT_REFRESHED: dict[str, str] = {}",
            'NOT_REFRESHED: dict[str, str] = {"yutai_benefits": "矛盾させるための除外理由"}',
        )
        name = "jp_stock_pipeline.cloud_store._slo_contradiction_probe"
        module = types.ModuleType(name)
        module.__package__ = "jp_stock_pipeline.cloud_store"
        module.__file__ = str(path)
        monkeypatch.setitem(sys.modules, name, module)
        with pytest.raises(ValueError, match="両方に入っている"):
            exec(compile(src, str(path), "exec"), module.__dict__)

    def test_現在の宣言は矛盾していない(self) -> None:
        slo.validate_declarations(slo.SLO_BY_DATASET, slo.ACCEPTED_RED, slo.NOT_REFRESHED)

    def test_何日止まっていても判定対象外(self) -> None:
        """81.96 日でも 800 日でも赤にも緑にもしない。"""
        for days in (81.96, 800.0):
            assert slo.judge_observation(
                "yutai_benefits", latest_data_date=None,
                source_epoch=_epoch_days_ago(days), row_count=8314, now=NOW,
            ) == slo.VERDICT_NOT_REFRESHED
        # 緑でも unknown でもない別の値であること（緑は「新鮮」と読まれ、
        # unknown は ops_check が違反として毎日鳴らす）。
        assert slo.VERDICT_NOT_REFRESHED not in ("green", "yellow", "red", "unknown")

    def test_判定対象外でも0行は赤_測れなければunknown(self) -> None:
        """更新しないことと、再取得不能な資産が消えてよいことは違う。"""
        assert slo.judge_observation(
            "yutai_benefits", latest_data_date=None, source_epoch=None,
            row_count=0, now=NOW,
        ) == "red"
        assert slo.judge_observation(
            "yutai_benefits", latest_data_date=None, source_epoch=None,
            row_count=None, now=NOW,
        ) == "unknown"

    def test_加齢はログ用に暦時間で返す(self) -> None:
        age = slo.observation_age_hours(
            "yutai_benefits", latest_data_date=None,
            source_epoch=_epoch_days_ago(10.0), now=NOW,
        )
        assert age == pytest.approx(240.0)

    def test_定義に無いデータセットは判定対象外とも扱わない(self) -> None:
        """未定義を「判定しない」へ倒すと、名前のタイプミスが黙って消える。"""
        assert slo.judge_observation(
            "yutai_benefit", latest_data_date=None, source_epoch=_epoch_days_ago(0),
            row_count=1, now=NOW,
        ) == "unknown"
        assert slo.observation_age_hours(
            "yutai_benefit", latest_data_date=None, source_epoch=_epoch_days_ago(0), now=NOW,
        ) is None


class TestFreshnessProbe:
    """観測ジョブ。記録だけを行い、判定も通知もしない。"""

    def _ctx(self, *, dry_run: bool = False) -> runner.JobContext:
        import argparse

        from jp_stock_pipeline.config import load_settings
        from jp_stock_pipeline.notion.client import NotionClient

        settings = load_settings(dry_run=dry_run or None, env=dict(_D1_ENV))
        return runner.JobContext(
            settings=settings,
            client=NotionClient(None, rps=1000.0, dry_run=True),
            args=argparse.Namespace(dry_run=dry_run),
        )

    def _seed_all(self, store: _FakeStore, *, prices_fetched_at: int) -> None:
        """8 データセットぶんの実表に 1 行ずつ置く (financials だけ 0 行)。"""
        today = _jst_today().isoformat()
        store.query(
            "INSERT INTO core_stock_financials (stock_id, data_date, fetched_at)"
            " VALUES (1, ?, ?)",
            [today, prices_fetched_at],
        )
        store.query(
            "INSERT INTO ir_disclosures (tdnet_id, pubdate) VALUES ('t', ?)",
            [prices_fetched_at],
        )
        store.query(
            "INSERT INTO core_stocks (code, updated_at) VALUES ('7203', ?)",
            [prices_fetched_at],
        )
        store.query(
            "INSERT INTO yutai_benefits (stock_id, created_at, updated_at) VALUES (1, ?, ?)",
            [prices_fetched_at, prices_fetched_at],
        )
        store.query(
            "INSERT INTO jss_supply_latest"
            " (code, data_type, data_date, r2_key, license_tag, fetched_at, quality)"
            " VALUES ('7203', 'jsf_zandaka', ?, 'k', 'personal-only', ?, '正常')",
            [today, prices_fetched_at],
        )
        store.query(
            "INSERT INTO jss_raw_files"
            " (sha256, r2_bucket, r2_key, source, datatype, scope, data_date, ext,"
            "  size_bytes, license_tag, convert_status, first_fetched_at, last_fetched_at)"
            " VALUES ('s', 'b', 'k', 'EDINET', 'xbrl', 'x', ?, 'zip', 1,"
            "  'commercial-ok', '完了', ?, ?)",
            [today, prices_fetched_at, prices_fetched_at],
        )
        store.query(
            "INSERT INTO jss_financial_forecasts"
            " (code, doc_id, forecast_scope, consolidated, source_period_end,"
            "  source_disclosure_type, disclosed_at, source, license_tag, fetched_at)"
            " VALUES ('7203', 'd1', 'current_year', '連結', ?, '本決算', ?,"
            "  'TDnet', 'factual-cite', ?)",
            [today, prices_fetched_at, prices_fetched_at],
        )
        # financials (jss_financials) は本番同様 0 行のままにしておく

    def _yutai(self, store: _FakeStore) -> dict:
        return store.query(datasets.DATASET_SOURCE_BY_NAME["yutai_benefits"].sql)[0]

    def test_優待は読み残した開示のうち最も古いものの時刻で測る(self) -> None:
        """掲載一覧の取得日では測らない（掲載サイトが自動取得を拒み、直せない赤になる）。"""
        store = _FakeStore()
        latest = int(datetime.now(UTC).timestamp()) - 3600
        self._seed_all(store, prices_fetched_at=latest)
        store.query("INSERT INTO core_stocks (id, code, is_active) VALUES (2, '7204', 1), (3, '7205', 0)")
        store.query("INSERT INTO yutai_benefits (stock_id, created_at, updated_at) VALUES (2, 1, 1), (3, 1, 1)")
        day = 86400
        for tdnet_id, stock_id, title, pubdate in (
            ("unread", 2, "株主優待制度の変更に関するお知らせ", latest - 5 * day),
            ("newer", 1, "株主優待制度の新設に関するお知らせ", latest - 2 * day),
            ("read", 2, "株主優待制度の廃止に関するお知らせ", latest - 9 * day),
            ("delisted", 3, "株主優待制度の廃止に関するお知らせ", latest - 20 * day),
            ("other", 2, "剰余金の配当に関するお知らせ", latest - 20 * day),
            ("before", 2, "株主優待制度の変更に関するお知らせ", 1_790_780_399),  # 2026-09-30 23:59:59 JST
        ):
            store.query(
                "INSERT INTO ir_disclosures (tdnet_id, stock_id, title, pubdate) VALUES (?, ?, ?, ?)",
                [tdnet_id, stock_id, title, pubdate],
            )
        store.query("INSERT INTO yutai_disclosure_reviews VALUES ('read', NULL)")
        assert self._yutai(store) == {"latest_date": None, "source_epoch": latest - 5 * day, "n": 2}
        store.query("INSERT INTO yutai_disclosure_reviews VALUES ('unread', '2999-01-01'), ('newer', NULL)")
        assert self._yutai(store)["source_epoch"] == latest, "読み残しが無ければ最後に取り込んだ開示の時刻"

    @pytest.mark.parametrize("title", ["株主優待制度の変更", "剰余金の配当に関するお知らせ"])
    def test_確認し直す日が来た優待の開示は読み残しに戻る(self, title) -> None:
        """題名に「優待」が無い開示も、本文を読んで確認し直す日を残してあれば戻す。"""
        store = _FakeStore()
        latest = int(datetime.now(UTC).timestamp()) - 3600
        self._seed_all(store, prices_fetched_at=latest)
        store.query(
            "INSERT INTO ir_disclosures (tdnet_id, stock_id, title, pubdate) VALUES ('held', 1, ?, ?)",
            [title, latest - 60],
        )
        due = _jst_today() - timedelta(days=3)
        store.query("INSERT INTO yutai_disclosure_reviews VALUES ('held', ?)", [due.isoformat()])
        assert self._yutai(store)["source_epoch"] == int(datetime(due.year, due.month, due.day, tzinfo=JST).timestamp())

    def test_読み始める日より前の開示も_確認し直す日が来れば読み残しに戻る(self) -> None:
        """9月に発表された「1月1日の株式分割の後の内容」は、始まる日まで行に入れられない。"""
        store = _FakeStore()
        latest = int(datetime.now(UTC).timestamp()) - 3600
        self._seed_all(store, prices_fetched_at=latest)
        store.query("INSERT INTO core_stocks (id, code, is_active) VALUES (3, '7205', 0)")
        before = 1_790_780_399  # 2026-09-30 23:59:59 JST
        for tdnet_id, stock_id in (("old", 1), ("delisted", 3)):
            store.query(
                "INSERT INTO ir_disclosures (tdnet_id, stock_id, title, pubdate) VALUES (?, ?, '株主優待制度の変更', ?)",
                [tdnet_id, stock_id, before],
            )
        day = _jst_today()
        store.query("INSERT INTO yutai_disclosure_reviews VALUES ('old', ?)", [(day + timedelta(days=1)).isoformat()])
        store.query("INSERT INTO yutai_disclosure_reviews VALUES ('delisted', ?)", [(day - timedelta(days=9)).isoformat()])
        assert self._yutai(store)["source_epoch"] == latest, "確認し直す日はまだ来ていない"
        due = day - timedelta(days=2)
        store.query("UPDATE yutai_disclosure_reviews SET recheck_on = ? WHERE tdnet_id = 'old'", [due.isoformat()])
        assert self._yutai(store)["source_epoch"] == int(datetime(due.year, due.month, due.day, tzinfo=JST).timestamp())

    def test_開示の取込が止まれば優待も古くなる(self) -> None:
        """読み残しが無いことを「今」と記録すると、取込が死んでも恒久的に緑になる。"""
        store = _FakeStore()
        self._seed_all(store, prices_fetched_at=_epoch_days_ago(40))
        row = self._yutai(store)
        assert row["source_epoch"] == _epoch_days_ago(40)
        assert slo.judge_observation(
            "yutai_benefits", latest_data_date=None, source_epoch=row["source_epoch"], row_count=row["n"], now=NOW,
        ) == "red"

    def test_優待の開示を読み始める日は画面と読み手の側と同じ(self) -> None:
        """日付が片方だけ動くと、画面は「未反映」なのに点検は緑（またはその逆）になる。"""
        from pathlib import Path

        source = (Path(__file__).resolve().parents[2] / "services/otakara-yutai/src/disclosure-review.ts").read_text(encoding="utf-8")
        baseline = re.search(r'DISCLOSURE_BASELINE_DATE = "(\d{4}-\d{2}-\d{2})"', source)
        assert baseline is not None
        assert f"unixepoch('{baseline.group(1)}', '-9 hours')" in datasets.DATASET_SOURCE_BY_NAME["yutai_benefits"].sql

    def test_記録するupdated_atは実表のepochで記録時刻ではない(self, monkeypatch) -> None:
        """偽の緑の回帰テスト。

        ここに now を入れると、実表が凍結していても翌日から恒久的に緑になる。
        """
        store = _FakeStore()
        frozen = _epoch_days_ago(3.0)
        self._seed_all(store, prices_fetched_at=frozen)
        _wire(monkeypatch, store, freshness_probe)
        ctx = self._ctx()
        freshness_probe.execute(ctx)
        rows = {
            r["dataset"]: r
            for r in store.query("SELECT dataset, updated_at FROM jss_dataset_freshness")
        }
        assert rows["d1_core_stock_financials"]["updated_at"] == frozen

    def test_空表はredとして判定される(self, monkeypatch) -> None:
        """jss_financials は 0 行。測れた上でのゼロ件を unknown に倒さない。"""
        store = _FakeStore()
        self._seed_all(store, prices_fetched_at=_epoch_days_ago(0.1))
        _wire(monkeypatch, store, freshness_probe)
        ctx = self._ctx()
        freshness_probe.execute(ctx)
        assert ctx.failed == 0, "0 行の表は記録できる（記録できないとジョブが毎日赤になる）"
        row = store.query(
            "SELECT row_or_object_count AS n, updated_at FROM jss_dataset_freshness"
            " WHERE dataset = 'financials'"
        )[0]
        assert row["n"] == 0
        assert slo.judge_observation(
            "financials", latest_data_date=None, source_epoch=row["updated_at"],
            row_count=row["n"],
        ) == "red"

    def test_9件すべて記録される(self, monkeypatch) -> None:
        """8 鮮度 + 1 容量。容量行は鮮度データセットではないので等号から分ける。"""
        store = _FakeStore()
        self._seed_all(store, prices_fetched_at=_epoch_days_ago(0.1))
        _wire(monkeypatch, store, freshness_probe)
        ctx = self._ctx()
        freshness_probe.execute(ctx)
        assert ctx.failed == 0
        rows = store.query("SELECT dataset, license_tag FROM jss_dataset_freshness")
        assert {r["dataset"] for r in rows} == _OBSERVED | {freshness_probe.CAPACITY_DATASET}
        # 容量行は運用メタデータで対象データではないため license_tag は None のまま。
        assert all(r["license_tag"] for r in rows if r["dataset"] in _OBSERVED)
        assert [
            r["license_tag"] for r in rows
            if r["dataset"] == freshness_probe.CAPACITY_DATASET
        ] == [None]

    def test_母集団表が壊れると依存観測も失敗し他7件は記録する(self, monkeypatch) -> None:
        """runner は failed>0 & processed>0 を exit 0 にするので、素直に書くと

        表名のタイプミスで 1 件落ちても Issue が立たず、凍結した行が SLO を
        超えるまで（優待なら最長 30 日）気づけない。
        """
        store = _FakeStore()
        self._seed_all(store, prices_fetched_at=_epoch_days_ago(0.1))
        store.query("DROP TABLE core_stocks")  # 1 表だけ測れない状態にする
        _wire(monkeypatch, store, freshness_probe)
        code = freshness_probe.main([], env=dict(_D1_ENV))
        recorded = {
            r["dataset"]
            for r in store.query("SELECT dataset FROM jss_dataset_freshness")
        }
        assert recorded == (_OBSERVED - {"core_stocks", "yutai_benefits"}) | {freshness_probe.CAPACITY_DATASET}
        assert code == 1, "1 件でも測れなければジョブ全体を失敗にする"

    def test_dry_runは1文も書き込まない(self, monkeypatch) -> None:
        """run_job 経由で確認する。fake store を直接注入するだけでは

        「ctx.cloud が dry-run で None」の欠陥を踏まず緑になってしまう。
        """
        store = _FakeStore()
        self._seed_all(store, prices_fetched_at=_epoch_days_ago(0.1))
        seeded_writes = len(store.write_sql)
        _wire(monkeypatch, store, freshness_probe)
        code = freshness_probe.main(["--dry-run"], env=dict(_D1_ENV))
        assert code == 0, "dry-run は完走しなければならない"
        assert len(store.write_sql) == seeded_writes, store.write_sql[seeded_writes:]
        assert store.query("SELECT COUNT(*) AS n FROM jss_dataset_freshness")[0]["n"] == 0


class TestOpsCheck:
    """判定ジョブ。何も書かず、異常だけを報告する。"""

    def _seed_freshness(self, store: _FakeStore, *, overrides=None) -> None:
        """全8データセットを緑で置く。古い原本と0行は個別に試す。"""
        today = _jst_today().isoformat()
        recent = int(datetime.now(UTC).timestamp()) - 3600
        rows = {
            "d1_core_stock_financials": (today, 3764, recent),
            "tdnet_disclosures": (today, 37338, recent),
            "edinet_documents": (today, 100, recent),
            "jsf_supply": (today, 4351, recent),
            "core_stocks": (None, 4445, recent),
            "financials": (today, 12000, recent),
            "financial_forecasts": (today, 100, recent),
            "yutai_benefits": (None, 8314, recent),
        }
        rows.update(overrides or {})
        current = datetime.now(UTC)
        price_date = ops_check.expected_stock_date(current).isoformat()
        macro_date = ops_check.expected_macro_date(current)
        window_start = macro_date - timedelta(days=ops_check.MACRO_CONTEXT_GAP_LOOKBACK_DAYS - 1)
        store.query("INSERT OR IGNORE INTO core_stocks (id,code) VALUES (1,'7203')")
        store.query("INSERT OR REPLACE INTO core_stock_financials (stock_id,data_date,price) VALUES (1,?,100)", [price_date])
        store.query("INSERT OR REPLACE INTO swing_stock_indicators VALUES (1,?,100)", [price_date])
        store.query("INSERT OR REPLACE INTO p_momentum VALUES (1,?,?,90)", [price_date, price_date])
        day = window_start
        while day <= macro_date:
            if is_session_day(day, ("JPX", "NYSE")):
                store.query(
                    "INSERT OR IGNORE INTO swing_market_context (date) VALUES (?)",
                    [day.isoformat()],
                )
            day += timedelta(days=1)
        # セクター日次 (swing_sector_daily) も期待取引日までの JPX 営業日を緑で置く。
        sector_end = ops_check.expected_stock_date(current)
        day = sector_end - timedelta(days=ops_check.SECTOR_DAILY_GAP_LOOKBACK_DAYS - 1)
        while day <= sector_end:
            if is_session_day(day, ("JPX",)):
                store.query(
                    "INSERT INTO swing_sector_daily (date, sector) VALUES (?, '化学')",
                    [day.isoformat()],
                )
            day += timedelta(days=1)
        for dataset, (latest, n, epoch) in rows.items():
            ops.record_freshness(
                store, dataset=dataset, store_name="D1", location=dataset,
                writer="w", latest_data_date=latest, row_or_object_count=n,
                bytes_=None, license_tag="personal-only", updated_at=epoch or 0,
            )

    def _seed_probe_ok(self, store: _FakeStore) -> None:
        ops.record_job_run(
            store, job_name="freshness_probe", status=runner.STATUS_SUCCESS,
            processed=7, failed=0, failed_codes=[], run_url=None, duration_secs=1.0,
            finished_at=int(datetime.now(UTC).timestamp()) - 3600,
        )

    def test_ops_check自身は空振り判定に入らない(self) -> None:
        """実測で jss_job_runs の 2 行はどちらも ops_check の status='失敗'

        processed=0 だった。旧 SQL は status を見ないので、3 日続けば
        「処理ゼロで成功している」と自分自身を通報していた。
        """
        store = _FakeStore()
        for i in range(5):
            ops.record_job_run(
                store, job_name="ops_check", status=runner.STATUS_FAILURE, processed=0,
                failed=1, failed_codes=["slo"], run_url=None, duration_secs=1.0,
                finished_at=int(datetime.now(UTC).timestamp()) - i,
            )
        problems: list[str] = []
        ops_check._check_idle_runs(store, problems)
        assert problems == []

    def test_失敗した実行は空振りに数えない(self) -> None:
        store = _FakeStore()
        for i in range(5):
            ops.record_job_run(
                store, job_name="edinet_daily", status=runner.STATUS_FAILURE,
                processed=0, failed=3, failed_codes=["x"], run_url=None,
                duration_secs=1.0, finished_at=int(datetime.now(UTC).timestamp()) - i,
            )
        problems: list[str] = []
        ops_check._check_idle_runs(store, problems)
        assert problems == []

    def test_処理ゼロの成功が続く収集ジョブは通報する(self) -> None:
        """EDINET の 11 営業日連続 processed=0 を拾う本筋。"""
        store = _FakeStore()
        for i in range(5):
            ops.record_job_run(
                store, job_name="edinet_daily", status=runner.STATUS_SUCCESS,
                processed=0, failed=0, failed_codes=[], run_url=None,
                duration_secs=1.0, finished_at=int(datetime.now(UTC).timestamp()) - i,
            )
        problems: list[str] = []
        ops_check._check_idle_runs(store, problems)
        assert len(problems) == 1
        assert "edinet_daily" in problems[0]

    @pytest.mark.parametrize("status", sorted(runner.VERIFIED_ZERO_STATUSES))
    def test_原本検証済みの正常ゼロは理由不明の空振りに数えない(self, status) -> None:
        store = _FakeStore()
        for i in range(5):
            ops.record_job_run(
                store, job_name="edinet_daily", status=status,
                processed=0, failed=0, failed_codes=[], run_url=None,
                duration_secs=1.0, finished_at=int(datetime.now(UTC).timestamp()) - i,
            )
        problems: list[str] = []
        ops_check._check_idle_runs(store, problems)
        assert problems == []
        assert all(row["failed_codes"] is None for row in store.query("SELECT failed_codes FROM jss_job_runs"))

    def test_30日より前の実行は空振り判定に入らない(self) -> None:
        """直近窓が無いと昔の不調をいつまでも通報し続ける (L-17)。"""
        store = _FakeStore()
        old = int((datetime.now(UTC) - timedelta(days=40)).timestamp())
        for i in range(5):
            store.con.execute(
                "INSERT INTO jss_job_runs (job_name, status, processed, failed,"
                " failed_codes, run_url, duration_secs, finished_at)"
                " VALUES ('edinet_daily', '成功', 0, 0, NULL, NULL, NULL, ?)",
                (old - i,),
            )
        store.con.commit()
        problems: list[str] = []
        ops_check._check_idle_runs(store, problems)
        assert problems == []

    def test_観測ジョブが失敗しかしていないなら止まっていると報告する(self) -> None:
        """status を絞らないと runner が status に関わらず 1 行書くので

        「毎日失敗していても生きている」を返してしまう。
        """
        store = _FakeStore()
        ops.record_job_run(
            store, job_name="freshness_probe", status=runner.STATUS_FAILURE,
            processed=0, failed=7, failed_codes=["x"], run_url=None,
            duration_secs=1.0, finished_at=int(datetime.now(UTC).timestamp()),
        )
        problems: list[str] = []
        ops_check._check_probe_alive(store, problems)
        assert len(problems) == 1
        assert "成功していない" in problems[0]

    def test_観測ジョブが黙って2日経てば報告する(self) -> None:
        store = _FakeStore()
        ops.record_job_run(
            store, job_name="freshness_probe", status=runner.STATUS_SUCCESS,
            processed=7, failed=0, failed_codes=[], run_url=None, duration_secs=1.0,
            finished_at=int((datetime.now(UTC) - timedelta(days=3)).timestamp()),
        )
        problems: list[str] = []
        ops_check._check_probe_alive(store, problems)
        assert len(problems) == 1
        assert "止まっている" in problems[0]

    def test_鮮度表が空ならfreshness_probeを促す(self, caplog) -> None:
        """空を「問題なし」と読ませない。かつ何をすればよいかを書く。"""
        import logging

        store = _FakeStore()
        ctx = TestFreshnessProbe()._ctx()
        problems: list[str] = []
        with caplog.at_level(logging.WARNING):
            ops_check._check_freshness(ctx, store, problems)
        assert ctx.failed == 1
        assert "freshness_probe" in caplog.text
        assert problems == []

    def test_宣言済みの赤だけならexit0(self, monkeypatch) -> None:
        """毎日必ず鳴る判定は通知を殺す。既知の赤は警告に落とす。

        本番の `ACCEPTED_RED` は空だが、
        仕組みは残しているので、受容を差し込んで仕組みそのものを確かめる。
        """
        store = _FakeStore()
        self._seed_freshness(store, overrides={"core_stocks": (None, 4445, 1)})
        self._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        monkeypatch.setattr(slo, "ACCEPTED_RED", {"core_stocks": "テスト用の受容理由"})
        assert ops_check.main([], env=dict(_D1_ENV)) == 0

    def test_判定対象外は何日止まっていてもexit0で理由をログに出す(
        self, monkeypatch, caplog
    ) -> None:
        import logging

        store = _FakeStore()
        monkeypatch.setattr(slo, "SLO_BY_DATASET", {
            k: v for k, v in slo.SLO_BY_DATASET.items() if k != "yutai_benefits"
        })
        monkeypatch.setattr(slo, "NOT_REFRESHED", {"yutai_benefits": "テスト内だけの更新停止理由"})
        self._seed_freshness(store, overrides={
            "yutai_benefits": (None, 8314, int((datetime.now(UTC) - timedelta(days=82)).timestamp()))
        })
        self._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        with caplog.at_level(logging.INFO):
            assert ops_check.main([], env=dict(_D1_ENV)) == 0
        lines = [r.getMessage() for r in caplog.records if "yutai_benefits" in r.getMessage()]
        assert any("判定対象外" in m and slo.NOT_REFRESHED["yutai_benefits"] in m for m in lines)
        # 毎日必ず出る行を warning にしない（読まれなくなる）
        assert not [
            r for r in caplog.records
            if r.levelno >= logging.WARNING and "yutai_benefits" in r.getMessage()
        ]

    def test_判定対象外でも0行ならexit1(self, monkeypatch) -> None:
        """再取得不能な資産が消えたことは加齢と無関係に報告する。"""
        store = _FakeStore()
        self._seed_freshness(store, overrides={"yutai_benefits": (None, 0, None)})
        self._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        assert ops_check.main([], env=dict(_D1_ENV)) == 1

    def test_判定対象外でも鮮度表に載っていなければexit1(self, monkeypatch) -> None:
        """観測は続けると宣言したので、観測が消えたら報告する。"""
        store = _FakeStore()
        self._seed_freshness(store)
        store.query("DELETE FROM jss_dataset_freshness WHERE dataset = 'yutai_benefits'")
        self._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        assert ops_check.main([], env=dict(_D1_ENV)) == 1

    def test_宣言外の赤があればexit1(self, monkeypatch) -> None:
        store = _FakeStore()
        self._seed_freshness(
            store, overrides={"d1_core_stock_financials": ("2026-01-01", 3764, 1)}
        )
        self._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        assert ops_check.main([], env=dict(_D1_ENV)) == 1

    def test_financialsの0行は宣言外の赤としてexit1(self, monkeypatch) -> None:
        """受容宣言を外した目的そのもの。

        writer が出来た後に `jss_financials` が 0 行なら、writer が動いていない
        か PK 移行が未適用で ON CONFLICT が失敗している。受容したままだと
        「実装済みの writer が黙って死んでいる」が沈黙する。
        """
        store = _FakeStore()
        self._seed_freshness(store, overrides={"financials": (None, 0, None)})
        self._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        assert ops_check.main([], env=dict(_D1_ENV)) == 1

    def test_宣言済みが直ったら失敗させない(self, monkeypatch) -> None:
        """「宣言を外せる」は報告するが exit コードは落とさない。"""
        store = _FakeStore()
        self._seed_freshness(store)  # core_stocks は緑
        self._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        monkeypatch.setattr(slo, "ACCEPTED_RED", {"core_stocks": "テスト用の受容理由"})
        assert ops_check.main([], env=dict(_D1_ENV)) == 0

    def test_鮮度表へは何も書き込まない(self, monkeypatch) -> None:
        """ops_check は判定だけ。鮮度の記録は freshness_probe の責務。

        jss_job_runs の 1 行は runner が全ジョブ共通で書くので対象外
        （⑦ の実行履歴が無いと「走ったのに黙っている」と区別できない）。
        """
        store = _FakeStore()
        self._seed_freshness(store)
        self._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        before = len([s for s in store.write_sql if "jss_dataset_freshness" in s])
        ops_check.main([], env=dict(_D1_ENV))
        after = [s for s in store.write_sql if "jss_dataset_freshness" in s]
        assert len(after) == before, after[before:]

    @pytest.mark.parametrize("stale", [False, True])
    def test_廃止したMac日次receiptを読まず他のSLOは維持する(self, monkeypatch, caplog, stale) -> None:
        from jp_stock_pipeline.cloud_store import local_jobs

        def unexpected_r2(*args, **kwargs):
            raise AssertionError("廃止したMac日次receiptを読んではならない")

        monkeypatch.setattr(local_jobs, "R2Store", unexpected_r2)
        store = _FakeStore()
        overrides = {"d1_core_stock_financials": ("2026-01-01", 3764, 1)} if stale else None
        self._seed_freshness(store, overrides=overrides)
        self._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        assert ops_check.main([], env=dict(_D1_ENV)) == int(stale)
        assert "Mac biztag" not in caplog.text


class TestD1Capacity:
    """D1 全体容量の観測 (probe) と判定 (judge)。10GB 上限は引き上げ不可。"""

    def _seed_capacity(self, store: _FakeStore, *, size, updated_at=None) -> None:
        if updated_at is None:
            updated_at = int(datetime.now(UTC).timestamp())
        ops.record_freshness(
            store, dataset=freshness_probe.CAPACITY_DATASET, store_name="D1",
            location="正本DB全体", writer="file_size API",
            latest_data_date=_jst_today(), row_or_object_count=32,
            bytes_=size, license_tag=None, updated_at=updated_at,
        )

    def test_容量行にfile_sizeとテーブル数が記録される(self, monkeypatch) -> None:
        probe = TestFreshnessProbe()
        store = _FakeStore()
        probe._seed_all(store, prices_fetched_at=_epoch_days_ago(0.1))
        _wire(monkeypatch, store, freshness_probe)
        store.database_file_size = lambda: {"file_size": 871_886_848, "num_tables": 32}
        ctx = probe._ctx()
        freshness_probe.execute(ctx)
        assert ctx.failed == 0
        row = store.query(
            "SELECT bytes AS b, row_or_object_count AS n FROM jss_dataset_freshness"
            " WHERE dataset = ?",
            [freshness_probe.CAPACITY_DATASET],
        )[0]
        assert row["b"] == 871_886_848
        assert row["n"] == 32

    def test_容量が測れなくても8鮮度は記録されジョブは失敗する(self, monkeypatch) -> None:
        """容量の欠測で 8 件全滅させない。ただし黙らない (exit 1)。"""
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        probe = TestFreshnessProbe()
        store = _FakeStore()
        probe._seed_all(store, prices_fetched_at=_epoch_days_ago(0.1))
        _wire(monkeypatch, store, freshness_probe)

        def _boom():
            raise D1Error("テスト: API 停止")

        store.database_file_size = _boom
        code = freshness_probe.main([], env=dict(_D1_ENV))
        recorded = {
            r["dataset"] for r in store.query("SELECT dataset FROM jss_dataset_freshness")
        }
        assert recorded == _OBSERVED
        assert code == 1

    def test_容量行は鮮度の加齢判定を素通りする(self, monkeypatch) -> None:
        """測った瞬間が as_of の行を加齢判定すると unknown で毎日鳴る。

        updated_at を古代にしても exit 0 のままなら、加齢を見ていない証拠。
        """
        judge = TestOpsCheck()
        store = _FakeStore()
        judge._seed_freshness(store)
        self._seed_capacity(store, size=1_000_000_000, updated_at=1)
        judge._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        assert ops_check.main([], env=dict(_D1_ENV)) == 0

    def test_8GB以上でexit1(self, monkeypatch) -> None:
        judge = TestOpsCheck()
        store = _FakeStore()
        judge._seed_freshness(store)
        self._seed_capacity(store, size=8_500_000_000)
        judge._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        assert ops_check.main([], env=dict(_D1_ENV)) == 1

    def test_8GB未満でexit0(self, monkeypatch) -> None:
        judge = TestOpsCheck()
        store = _FakeStore()
        judge._seed_freshness(store)
        self._seed_capacity(store, size=7_999_999_999)
        judge._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        assert ops_check.main([], env=dict(_D1_ENV)) == 0

    def test_容量行が無くてもexit0(self, monkeypatch) -> None:
        """観測側が既に赤なので判定側は警告に留め二重に鳴らさない。"""
        judge = TestOpsCheck()
        store = _FakeStore()
        judge._seed_freshness(store)
        judge._seed_probe_ok(store)
        _wire(monkeypatch, store, ops_check)
        assert ops_check.main([], env=dict(_D1_ENV)) == 0

    def test_容量の赤は対処を書く(self) -> None:
        store = _FakeStore()
        self._seed_capacity(store, size=9_000_000_000)
        problems: list[str] = []
        ops_check._check_capacity(store, problems)
        assert len(problems) == 1
        assert "9.0GB/10GB" in problems[0]
        assert "引き上げ不可" in problems[0]

    def test_容量のbytesが変なら警告のみ(self) -> None:
        store = _FakeStore()
        self._seed_capacity(store, size="x")
        problems: list[str] = []
        ops_check._check_capacity(store, problems)
        assert problems == []


class TestForecastGap:
    NOW = datetime(2026, 12, 1, 23, 35, tzinfo=JST)
    EPOCH = int(NOW.timestamp())

    def _store(self):
        store = _FakeStore()
        # 7203 は予想履歴あり (古い doc の予想行がある)
        store.query(
            "INSERT INTO jss_financial_forecasts (code, doc_id, forecast_scope, consolidated,"
            " source_period_end, source_disclosure_type, source, license_tag, fetched_at)"
            " VALUES ('7203','doc-old','通期','連結','2026-03-31','本決算','TDnet','factual-cite',1)"
        )
        store.query(
            "INSERT INTO jss_financial_forecasts (code, doc_id, forecast_scope, consolidated,"
            " source_period_end, source_disclosure_type, source, license_tag, fetched_at)"
            " VALUES ('7204','doc-old4','通期','連結','2026-03-31','本決算','TDnet','factual-cite',1)"
        )
        return store

    def _financial(self, store, code: str, doc_id: str, days_ago: int,
                   period: str = "2026-09-30") -> None:
        store.query(
            "INSERT INTO jss_financials (code, fiscal_period_end, disclosure_type, consolidated,"
            " disclosed_at, doc_id, source, license_tag, fetched_at, quality)"
            " VALUES (?, ?, '2Q', '連結', ?, ?, 'TDnet', 'factual-cite', 1, '正常')",
            [code, period, self.EPOCH - days_ago * 86_400, doc_id],
        )

    def test_履歴のある会社の連続欠けだけを違反にする(self) -> None:
        store = self._store()
        # 7203: 直近2書類とも予想行なし = 違反。7204: 1書類だけ = ログのみ。
        self._financial(store, "7203", "doc-a", 20, period="2026-06-30")
        self._financial(store, "7203", "doc-b", 5)
        self._financial(store, "7204", "doc-c", 5)
        # 7205 は予想履歴なし → 対象外
        self._financial(store, "7205", "doc-d", 5, period="2026-06-30")
        self._financial(store, "7205", "doc-e", 3)
        problems: list[str] = []
        ops_check._check_forecast_gap(store, problems, now=self.NOW)
        assert len(problems) == 1
        assert "7203" in problems[0]
        assert "7204" not in problems[0]

    def test_欠けが無ければ鳴らさない(self) -> None:
        store = self._store()
        self._financial(store, "7203", "doc-old", 5)
        problems: list[str] = []
        ops_check._check_forecast_gap(store, problems, now=self.NOW)
        assert problems == []


class TestIrPdfArchiveSlo:
    """取込期間の始まり以降で、公開から 8 日を超えて notion_page_id が空の適時開示は SLO 違反。"""

    NOW = 1_800_000_000
    DAY = 86_400
    START = 1_774_969_200  # 2026-04-01 00:00 JST

    def test_境界の内側だけを件数とtdnetIdで失敗にする(self) -> None:
        store = _FakeStore()
        rows = [
            ("edge8", self.NOW - 8 * self.DAY, None),
            ("over40", self.NOW - 41 * self.DAY, None),
            ("first", self.START, None),
            ("blank", self.NOW - 15 * self.DAY, ""),
            ("just_young", self.NOW - 8 * self.DAY + 1, None),
            ("before", self.START - 1, None),
            ("saved", self.NOW - 20 * self.DAY, "page-saved"),
        ]
        for tdnet_id, pubdate, page_id in rows:
            store.query(
                "INSERT INTO ir_disclosures (tdnet_id, pubdate, notion_page_id)"
                " VALUES (?, ?, ?)",
                [tdnet_id, pubdate, page_id],
            )
        problems: list[str] = []
        ops_check._check_ir_pdf_archive(store, problems, now_epoch=self.NOW)
        assert len(problems) == 1
        text = problems[0]
        assert "[INC-20261008-kabulab_tool_cloudflare-ir-pdf-502]" in text
        assert "4 件" in text
        for tdnet_id in ("edge8", "over40", "first", "blank"):
            assert tdnet_id in text
        for tdnet_id in ("just_young", "before", "saved"):
            assert tdnet_id not in text

    def test_保管済みだけなら問題にしない(self) -> None:
        store = _FakeStore()
        store.query(
            "INSERT INTO ir_disclosures (tdnet_id, pubdate, notion_page_id)"
            " VALUES ('saved', ?, 'page-1')",
            [self.NOW - 20 * self.DAY],
        )
        problems: list[str] = []
        ops_check._check_ir_pdf_archive(store, problems, now_epoch=self.NOW)
        assert problems == []

    def test_終端記録済みの不在は違反に数えず別行で出す(self, caplog) -> None:
        store = _FakeStore()
        pub = self.NOW - 20 * self.DAY
        store.query(
            "INSERT INTO ir_disclosures (tdnet_id, pubdate, notion_page_id) VALUES ('gone', ?, NULL)",
            [pub],
        )
        # 異なる JST 日で3日・48時間以上の不在観測 = 終端
        store.query(
            "INSERT INTO ir_pdf_source_absence VALUES ('gone', '2027-01-10T00:00:00Z',"
            " '2027-01-12T12:00:00Z', '2027-01-12', 3, NULL)"
        )
        problems: list[str] = []
        caplog.set_level(logging.WARNING, logger=ops_check.logger.name)
        ops_check._check_ir_pdf_archive(store, problems, now_epoch=self.NOW)
        assert problems == []
        assert "原本の恒久不在として終端記録済み 1 件" in caplog.text
        assert "gone" in caplog.text

    def test_終端条件未満と解消済みは違反に数える(self) -> None:
        pub = self.NOW - 20 * self.DAY
        for absence in (
            # 観測2日では終端にしない
            "INSERT INTO ir_pdf_source_absence VALUES ('gone', '2027-01-10T00:00:00Z',"
            " '2027-01-12T12:00:00Z', '2027-01-12', 2, NULL)",
            # 期間が48時間未満では終端にしない
            "INSERT INTO ir_pdf_source_absence VALUES ('gone', '2027-01-10T00:00:00Z',"
            " '2027-01-11T12:00:00Z', '2027-01-11', 3, NULL)",
            # 解消済みは終端にしない
            "INSERT INTO ir_pdf_source_absence VALUES ('gone', '2027-01-10T00:00:00Z',"
            " '2027-01-12T12:00:00Z', '2027-01-12', 3, '2027-01-13T00:00:00Z')",
        ):
            store = _FakeStore()
            store.query(
                "INSERT INTO ir_disclosures (tdnet_id, pubdate, notion_page_id) VALUES ('gone', ?, NULL)",
                [pub],
            )
            store.query(absence)
            problems: list[str] = []
            ops_check._check_ir_pdf_archive(store, problems, now_epoch=self.NOW)
            assert len(problems) == 1
            assert "1 件" in problems[0]

    def test_充足クエリの失敗は欠測を成功にしない(self) -> None:
        store = _FakeStore()
        store.fail_on_prefix = ("SELECT COUNT(*) AS N FROM IR_DISCLOSURES",)
        problems: list[str] = []
        ops_check._check_ir_pdf_archive(store, problems, now_epoch=self.NOW)
        assert len(problems) == 1
        assert "読めない" in problems[0]

    def test_日次判定は未保管があると失敗する(self, monkeypatch) -> None:
        store = _FakeStore()
        judge = TestOpsCheck()
        judge._seed_freshness(store)
        judge._seed_probe_ok(store)
        now = int(datetime.now(UTC).timestamp())
        store.query(
            "INSERT INTO ir_disclosures (tdnet_id, pubdate, notion_page_id)"
            " VALUES ('gap-1', ?, NULL)",
            [now - 10 * self.DAY],
        )
        _wire(monkeypatch, store, ops_check)
        assert ops_check.main([], env=dict(_D1_ENV)) == 1

    def test_同じ公開時刻の未保管サンプルはtdnet_id昇順(self) -> None:
        """公開時刻が同じ行は tdnet_id の辞書順。挿入順にも数値順にもしない。"""
        store = _FakeStore()
        same = self.NOW - 20 * self.DAY
        older = self.NOW - 30 * self.DAY
        for tdnet_id, pubdate in (("n-2", same), ("n-9", older), ("n-10", same)):
            store.query(
                "INSERT INTO ir_disclosures (tdnet_id, pubdate, notion_page_id)"
                " VALUES (?, ?, NULL)",
                [tdnet_id, pubdate],
            )
        problems: list[str] = []
        ops_check._check_ir_pdf_archive(store, problems, now_epoch=self.NOW)
        assert len(problems) == 1
        matched = re.search(r"\(tdnetId=([^)]*)\)", problems[0])
        assert matched is not None
        assert matched.group(1).split(",") == ["n-9", "n-10", "n-2"]
        assert ops_check.IR_PDF_GAP_SAMPLE_SQL.endswith(
            " ORDER BY pubdate ASC, tdnet_id ASC LIMIT 30"
        )

    def test_サンプルクエリの失敗は未保管を成功にしない(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        """COUNT のあと sample だけ失敗したら、欠測のまま失敗にする。

        execute は problems が空のときだけ add_success する。ここが空だと
        未保管件数を読めたのに tdnetId を落として緑になる。
        """
        store = _FakeStore()
        store.query(
            "INSERT INTO ir_disclosures (tdnet_id, pubdate, notion_page_id)"
            " VALUES ('gap-sample', ?, NULL)",
            [self.NOW - 20 * self.DAY],
        )
        store.fail_on_prefix = ("SELECT TDNET_ID",)
        problems: list[str] = []
        caplog.set_level(logging.INFO, logger=ops_check.logger.name)
        ops_check._check_ir_pdf_archive(store, problems, now_epoch=self.NOW)
        assert store.sql_log.index(ops_check.IR_PDF_GAP_COUNT_SQL) < store.sql_log.index(
            ops_check.IR_PDF_GAP_SAMPLE_SQL
        )
        assert len(problems) == 1
        text = problems[0]
        assert "未保管 1 件の tdnetId を読めない: テスト: SELECT TDNET_ID を失敗させる" in text
        assert "[INC-20261008-kabulab_tool_cloudflare-ir-pdf-502]" in text
        assert "充足を読めない" not in text
        assert "notion_page_id が NULL" not in text
        assert all("未保管は 0 件" not in record.message for record in caplog.records)


def _list_item(tdnet_id: str, code: str, when: datetime) -> ops_check.TdnetListItem:
    return ops_check.TdnetListItem(
        tdnet_id=tdnet_id,
        ticker=code,
        disclosed_at=when,
    )


class TestIrUniverseGap:
    """一覧にあって D1 に行が無い母集団内の開示は SLO 違反。"""

    NOW = datetime(2026, 10, 8, 2, 30, tzinfo=JST)

    def test_母集団内の保持窓だけを件数とtdnetIdで失敗にする(self) -> None:
        store = _FakeStore()
        for row in (
            (1, "7203", 1, "equity"),
            (2, "1203", 0, "equity"),
            (3, "1204", 0, None),
            (4, "1205", 1, None),
            (5, "1206", 1, "reit_fund"),
        ):
            store.query(
                "INSERT INTO core_stocks (id, code, is_active, instrument_type)"
                " VALUES (?, ?, ?, ?)",
                list(row),
            )
        assert ops_check.load_ingest_universe_codes(store) == {"7203", "1203", "1204"}
        have_at = int((self.NOW - timedelta(days=10)).timestamp())
        store.query(
            "INSERT INTO ir_disclosures (tdnet_id, pubdate, notion_page_id)"
            " VALUES ('have', ?, NULL)",
            [have_at],
        )
        items = [
            _list_item("missing", "7203", self.NOW - timedelta(days=20)),
            _list_item("have", "7203", self.NOW - timedelta(days=10)),
            _list_item("reit", "1206", self.NOW - timedelta(days=20)),
            _list_item("inactive", "1203", self.NOW - timedelta(days=12)),
            _list_item("too-new", "7203", self.NOW - timedelta(days=1)),
            _list_item("too-old", "7203", self.NOW - timedelta(days=41)),
            ops_check.TdnetListItem("bad-code", None, self.NOW - timedelta(days=15)),
        ]
        problems: list[str] = []
        ops_check._check_ir_universe_gap(
            store, problems, now=self.NOW, listings=(items, 0)
        )
        assert len(problems) == 1
        text = problems[0]
        assert "[INC-20261008-kabulab_tool_cloudflare-ir-universe-gap]" in text
        assert "2 件" in text
        assert "inactive" in text
        assert "missing" in text
        for absent in ("have", "reit", "too-new", "too-old", "bad-code"):
            assert absent not in text

    def test_読めない行は欠測0にしない(self) -> None:
        store = _FakeStore()
        problems: list[str] = []
        ops_check._check_ir_universe_gap(store, problems, now=self.NOW, listings=([], 2))
        assert len(problems) == 1
        assert "2 件" in problems[0]
        assert "読めない" in problems[0]

    def test_一覧取得の失敗は欠測0にしない(self) -> None:
        store = _FakeStore()
        problems: list[str] = []

        def boom(now: datetime) -> tuple[list[ops_check.TdnetListItem], int]:
            raise ops_check.FetchError("接続できない")

        original = ops_check.fetch_tdnet_window_listings
        ops_check.fetch_tdnet_window_listings = boom
        try:
            ops_check._check_ir_universe_gap(store, problems, now=self.NOW)
        finally:
            ops_check.fetch_tdnet_window_listings = original
        assert len(problems) == 1
        assert "TDnet一覧を読めない" in problems[0]

    def test_母集団クエリの失敗は欠測0にしない(self) -> None:
        store = _FakeStore()
        store.fail_on_prefix = ("SELECT CODE FROM CORE_STOCKS",)
        problems: list[str] = []
        ops_check._check_ir_universe_gap(
            store, problems, now=self.NOW, listings=([], 0)
        )
        assert len(problems) == 1
        assert "読めない" in problems[0]

    def test_日次判定はD1に行が無い母集団内開示で失敗する(self, monkeypatch) -> None:
        store = _FakeStore()
        judge = TestOpsCheck()
        judge._seed_freshness(store)
        judge._seed_probe_ok(store)
        store.query(
            "INSERT OR IGNORE INTO core_stocks (id, code, is_active, instrument_type)"
            " VALUES (1, '7203', 1, 'equity')"
        )
        when = datetime.now(JST) - timedelta(days=10)
        item_cls = getattr(ops_check, "TdnetListItem", None)
        gap = (
            item_cls(tdnet_id="late-1", ticker="7203", disclosed_at=when)
            if item_cls is not None
            else object()
        )
        _wire(monkeypatch, store, ops_check)
        monkeypatch.setattr(
            ops_check,
            "fetch_tdnet_window_listings",
            lambda now: ([gap], 0),
            raising=False,
        )
        assert ops_check.main([], env=dict(_D1_ENV)) == 1


class TestStockCoverage:
    def test_完了期限と日米共通休場の契約(self) -> None:
        assert ops_check.expected_stock_date(datetime(2026, 10, 13, 23, 29, tzinfo=JST)).isoformat() == "2026-10-09"
        assert ops_check.expected_stock_date(datetime(2026, 10, 13, 23, 30, tzinfo=JST)).isoformat() == "2026-10-13"
        assert ops_check.latest_session_date(date(2026, 10, 12), ("JPX", "NYSE")).isoformat() == "2026-10-09"
        with pytest.raises(ValueError, match="未収録"):
            ops_check.expected_stock_date(datetime(2028, 1, 4, 23, 30, tzinfo=JST))

    def test_1銘柄だけ最新でも残りの凍結と欠測を検知する(self) -> None:
        store = _FakeStore()
        store.query("INSERT INTO core_stocks (id,code) VALUES (1,'7203'),(2,'7204'),(3,'7205')")
        store.query("INSERT INTO core_stocks (id,code,is_active) VALUES (4,'7206',0)")
        store.query("INSERT INTO core_stock_financials (stock_id,data_date,price) VALUES (1,'2026-10-13',100),(2,'2026-10-09',100)")
        store.query("INSERT INTO swing_stock_indicators VALUES (1,'2026-10-13',100)")
        store.query("INSERT INTO p_momentum VALUES (1,'2026-10-13','2026-10-13',90)")
        store.query("INSERT INTO swing_market_context VALUES ('2026-10-09')")
        problems: list[str] = []
        ops_check._check_stock_coverage(store, problems, now=datetime(2026, 10, 13, 23, 35, tzinfo=JST))
        assert len(problems) == 3
        # 7204 の価格は前取引日 (10-09) のため1取引日遅れ。欠落の7205だけが
        # prices の2取引日以上遅れ・欠落として名指しされる。
        assert any("prices" in p and "1/3" in p and "7205" in p for p in problems)
        assert any("indicators" in p and "2/3" in p for p in problems)
        assert any("momentum" in p and "2/3" in p for p in problems)

    def test_価格だけ整っても投影とマクロの停止を隠さない(self) -> None:
        store = _FakeStore()
        store.query("INSERT INTO core_stocks (id,code) VALUES (1,'7203')")
        store.query("INSERT INTO core_stock_financials (stock_id,data_date,price) VALUES (1,'2026-10-13',100)")
        problems: list[str] = []
        ops_check._check_stock_coverage(store, problems, now=datetime(2026, 10, 13, 23, 35, tzinfo=JST))
        assert len(problems) == 3
        assert any("indicators" in problem for problem in problems)
        assert any("momentum" in problem for problem in problems)
        assert any("マクロ基準日" in problem for problem in problems)


    def test_1取引日遅れだけなら配信遅延として鳴らさない(self) -> None:
        store = _FakeStore()
        store.query("INSERT INTO core_stocks (id,code) VALUES (1,'7203'),(2,'7204')")
        store.query("INSERT INTO core_stock_financials (stock_id,data_date,price) VALUES (1,'2026-10-13',100),(2,'2026-10-09',100)")
        store.query("INSERT INTO swing_stock_indicators VALUES (1,'2026-10-13',100),(2,'2026-10-09',100)")
        store.query("INSERT INTO p_momentum VALUES (1,'2026-10-13','2026-10-13',90),(2,'2026-10-09','2026-10-09',90)")
        store.query("INSERT INTO swing_market_context VALUES ('2026-10-09')")
        problems: list[str] = []
        ops_check._check_stock_coverage(store, problems, now=datetime(2026, 10, 13, 23, 35, tzinfo=JST))
        assert problems == []

    def test_新規上場の猶予中は数えず猶予切れは数える(self) -> None:
        store = _FakeStore()
        store.query("INSERT INTO core_stocks (id,code) VALUES (1,'7203')")
        store.query("INSERT INTO core_stock_financials (stock_id,data_date,price) VALUES (1,'2026-10-13',100)")
        store.query("INSERT INTO swing_stock_indicators VALUES (1,'2026-10-13',100)")
        store.query("INSERT INTO p_momentum VALUES (1,'2026-10-13','2026-10-13',90)")
        store.query("INSERT INTO swing_market_context VALUES ('2026-10-09')")
        # 上場 10-13 (当日) で価格行なし = 猶予中
        store.query("INSERT INTO core_stocks (id,code) VALUES (2,'7204'),(3,'7205')")
        store.query("INSERT INTO universe_official_events (code,kind,effective_date)"
                    " VALUES ('7204','listing','2026-10-13'),('7205','listing','2026-09-01')")
        problems: list[str] = []
        ops_check._check_stock_coverage(store, problems, now=datetime(2026, 10, 13, 23, 35, tzinfo=JST))
        assert len(problems) == 3
        assert all("7205" in p for p in problems)
        assert all("7204" not in p for p in problems)
        assert all("新規上場猶予=1" in p for p in problems)

    @pytest.mark.parametrize(("basis", "expected_failures"), [("2026-10-09", 0), ("2026-10-13", 0), ("2026-10-12", 3), ("2026-10-14", 3)])
    def test_期限前は更新済の当日も許容し未来日は拒否する(self, basis, expected_failures) -> None:
        store = _FakeStore()
        store.query("INSERT INTO core_stocks (id,code) VALUES (1,'7203')")
        store.query("INSERT INTO core_stock_financials (stock_id,data_date,price) VALUES (1,?,100)", [basis])
        store.query("INSERT INTO swing_stock_indicators VALUES (1,?,100)", [basis])
        store.query("INSERT INTO p_momentum VALUES (1,?,?,90)", [basis, basis])
        store.query("INSERT INTO swing_market_context VALUES ('2026-10-09')")
        problems: list[str] = []
        ops_check._check_stock_coverage(store, problems, now=datetime(2026, 10, 13, 19, 0, tzinfo=JST))
        assert len(problems) == expected_failures


class _FakeDailyR2:
    def __init__(self, written: dict[str, datetime] | None = None, *, error: Exception | None = None):
        self._written = written or {}
        self._error = error

    def list_objects(self, prefix: str):
        if self._error is not None:
            raise self._error
        assert prefix == "daily/"
        return [
            {"key": f"daily/{code}.json", "last_modified": stamp}
            for code, stamp in sorted(self._written.items())
        ]


class TestVwapDailyCoverage:
    # 2026-11-06 (金) 23:35 JST。期待取引日=11/06、前取引日=11/05。
    NOW = datetime(2026, 11, 6, 23, 35, tzinfo=JST)

    def _store(self, codes=("7203", "7204", "7205")):
        store = _FakeStore()
        for i, code in enumerate(codes, start=1):
            store.query(
                "INSERT INTO core_stocks (id,code,is_active,instrument_type) VALUES (?,?,1,'equity')",
                [i, code],
            )
        # 母集団外 (REIT・非active) は数えない。
        store.query("INSERT INTO core_stocks (id,code,is_active,instrument_type) VALUES (90,'3470',1,'reit_fund')")
        store.query("INSERT INTO core_stocks (id,code,is_active,instrument_type) VALUES (91,'7206',0,'equity')")
        return store

    @staticmethod
    def _at(day: int) -> datetime:
        return datetime(2026, 11, day, 18, 30, tzinfo=JST)

    def test_全銘柄が当取引日に書かれていれば問題なし(self) -> None:
        problems: list[str] = []
        r2 = _FakeDailyR2({"7203": self._at(6), "7204": self._at(6), "7205": self._at(6), "3470": self._at(1)})
        ops_check._check_vwap_daily_coverage(self._store(), r2, problems, now=self.NOW)
        assert problems == []

    def test_1取引日遅れは次回backfill前提で鳴らさない(self) -> None:
        problems: list[str] = []
        r2 = _FakeDailyR2({"7203": self._at(6), "7204": self._at(5), "7205": self._at(6)})
        ops_check._check_vwap_daily_coverage(self._store(), r2, problems, now=self.NOW)
        assert problems == []

    def test_2取引日以上遅れと欠落は件数と例付きで失敗する(self) -> None:
        problems: list[str] = []
        r2 = _FakeDailyR2({"7203": self._at(6), "7204": self._at(4)})  # 7205 は欠落
        ops_check._check_vwap_daily_coverage(self._store(), r2, problems, now=self.NOW)
        assert len(problems) == 1
        assert "2/3" in problems[0]
        assert "7204" in problems[0] and "7205" in problems[0]

    def test_当日の書込が0ならrun不在として失敗する(self) -> None:
        problems: list[str] = []
        r2 = _FakeDailyR2({"7203": self._at(5), "7204": self._at(5), "7205": self._at(5)})
        ops_check._check_vwap_daily_coverage(self._store(), r2, problems, now=self.NOW)
        assert len(problems) == 1
        assert "0/3" in problems[0]

    def test_R2列挙失敗とR2未設定は判定不能として失敗する(self) -> None:
        from jp_stock_pipeline.cloud_store.r2 import R2Error

        problems: list[str] = []
        ops_check._check_vwap_daily_coverage(
            self._store(), _FakeDailyR2(error=R2Error("boom")), problems, now=self.NOW
        )
        assert len(problems) == 1 and "列挙" in problems[0]

        problems = []
        ops_check._check_vwap_daily_coverage(self._store(), None, problems, now=self.NOW)
        assert len(problems) == 1 and "R2" in problems[0]


def _expected_macro_date(now: datetime) -> date:
    # 旧式は utc.hour >= 22。夏の保存期限とだけ一致し、冬は1時間早かった。
    return ops_check.expected_macro_date(now)


def _joint_session_dates(
    end: date, lookback_days: int = ops_check.MACRO_CONTEXT_GAP_LOOKBACK_DAYS
) -> list[date]:
    start = end - timedelta(days=lookback_days - 1)
    days: list[date] = []
    day = start
    while day <= end:
        if is_session_day(day, ("JPX", "NYSE")):
            days.append(day)
        day += timedelta(days=1)
    return days


class TestMacroContextGaps:
    """MAX(date) が予定日と一致しても、窓の途中の穴を見逃さない。"""

    def test_窓は30暦日で休場日を含めない(self) -> None:
        days = ops_check.joint_session_dates(date(2026, 11, 2))
        assert ops_check.MACRO_CONTEXT_GAP_LOOKBACK_DAYS == 30
        assert days[0] == date(2026, 10, 5)
        assert days[-1] == date(2026, 11, 2)
        assert date(2026, 10, 30) in days
        assert date(2026, 10, 12) not in days
        assert date(2026, 11, 1) not in days

    def test_最新日が一致しても窓内の欠け日数を失敗にする(self, monkeypatch, caplog) -> None:
        store = _FakeStore()
        host = TestOpsCheck()
        host._seed_freshness(store)
        host._seed_probe_ok(store)
        now = datetime.now(UTC)
        expected = _joint_session_dates(_expected_macro_date(now))
        assert len(expected) >= 2
        missing = expected[-2]
        store.query("DELETE FROM swing_market_context")
        for day in expected:
            if day == missing:
                continue
            store.query(
                "INSERT INTO swing_market_context (date) VALUES (?)",
                [day.isoformat()],
            )
        _wire(monkeypatch, store, ops_check)
        with caplog.at_level(logging.WARNING):
            code = ops_check.main([], env=dict(_D1_ENV))
        assert code == 1
        warnings = [r.getMessage() for r in caplog.records if r.levelno >= logging.WARNING]
        gap = [line for line in warnings if "マクロ欠け日" in line and missing.isoformat() in line]
        assert gap
        assert "1 日" in gap[0]
        assert not any("マクロ基準日" in line for line in warnings)

    def test_窓が埋まっていてもMAXが違えばマクロ基準日を落とす(self, monkeypatch, caplog) -> None:
        store = _FakeStore()
        host = TestOpsCheck()
        host._seed_freshness(store)
        host._seed_probe_ok(store)
        now = datetime.now(UTC)
        expected = _joint_session_dates(_expected_macro_date(now))
        store.query("DELETE FROM swing_market_context")
        for day in expected:
            store.query(
                "INSERT INTO swing_market_context (date) VALUES (?)",
                [day.isoformat()],
            )
        store.query("INSERT INTO swing_market_context (date) VALUES ('2099-01-01')")
        _wire(monkeypatch, store, ops_check)
        with caplog.at_level(logging.WARNING):
            code = ops_check.main([], env=dict(_D1_ENV))
        assert code == 1
        warnings = [r.getMessage() for r in caplog.records if r.levelno >= logging.WARNING]
        assert any("マクロ基準日" in line for line in warnings)
        assert not any("swing_market_context に無い" in line for line in warnings)


class TestSectorDailyGaps:
    """swing_sector_daily の営業日欠け (部分日の集計スキップは翌日に埋まらない)。"""

    NOW = datetime(2026, 11, 6, 23, 35, tzinfo=JST)

    def _seed(self, store: _FakeStore, *, omit: set[str]) -> None:
        end = ops_check.expected_stock_date(self.NOW)
        day = end - timedelta(days=ops_check.SECTOR_DAILY_GAP_LOOKBACK_DAYS - 1)
        while day <= end:
            if is_session_day(day, ("JPX",)) and day.isoformat() not in omit:
                store.query(
                    "INSERT INTO swing_sector_daily (date, sector) VALUES (?, '化学')",
                    [day.isoformat()],
                )
            day += timedelta(days=1)

    def test_窓内の欠け日を件数と日付付きで失敗にする(self) -> None:
        store = _FakeStore()
        self._seed(store, omit={"2026-10-29", "2026-11-06"})
        problems: list[str] = []
        ops_check._check_sector_daily_gaps(store, problems, now=self.NOW)
        assert len(problems) == 1
        assert "2026-10-29" in problems[0] and "2026-11-06" in problems[0]

    def test_全営業日そろっていれば問題なし(self) -> None:
        store = _FakeStore()
        self._seed(store, omit=set())
        problems: list[str] = []
        ops_check._check_sector_daily_gaps(store, problems, now=self.NOW)
        assert problems == []

    def test_読めなければ判定不能として失敗する(self) -> None:
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        class _Broken:
            def query(self, sql, params=None):
                raise D1Error("boom")

        problems: list[str] = []
        ops_check._check_sector_daily_gaps(_Broken(), problems, now=self.NOW)
        assert len(problems) == 1
