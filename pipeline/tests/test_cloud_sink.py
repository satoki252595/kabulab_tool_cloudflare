"""CloudSink と JobContext の Cloudflare 配線 (docs/CF-CANONICAL-DESIGN.md)。

実通信はしない。検証点:
(a) 書込順序が保管先 → D1 であること（逆だと索引が嘘をつく）
(b) 同一内容の再取得で PUT を繰り返さないこと（immutable キー）
(c) Cloudflare の失敗で収集が止まらないこと（移行中の第3系統）
"""

from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

from _doubles import FakeR2, RecordingD1

from jp_stock_pipeline.cloud_store.sink import CloudSink
from jp_stock_pipeline.config import CloudStoreSettings
from jp_stock_pipeline.licensing import LicenseTag
from jp_stock_pipeline.models import ConvertStatus, RawArtifact, Source

JST = timezone.utc


def _settings(**kw) -> CloudStoreSettings:
    base = dict(
        cf_account_id="acct",
        r2_access_key_id="k",
        r2_secret_access_key="s",
        cf_api_token="tok",
        d1_database_id="db",
        pcloud_api_host="api.pcloud.com",
        pcloud_access_token="secret-token",
    )
    base.update(kw)
    return CloudStoreSettings(**base)


def _artifact(tmp_path, *, doc_id="S100XU9L", converted=False) -> RawArtifact:
    path = tmp_path / "edinet_csv_7203_20260630.zip"
    path.write_bytes(b"raw-bytes")
    converted_paths = []
    if converted:
        conv = tmp_path / "edinet_csv_7203_20260630_converted.csv"
        conv.write_bytes(b"code,doc_id,element\n")
        converted_paths.append(conv)
    return RawArtifact(
        source=Source.EDINET, datatype="csv", scope="7203",
        data_date=date(2026, 6, 30), fetched_at=datetime(2026, 6, 30, 21, 0, tzinfo=JST),
        url="https://example/doc", local_path=path, sha256="c" * 64,
        size_bytes=9, license_tag=LicenseTag.COMMERCIAL_OK,
        converted_paths=converted_paths, convert_status=ConvertStatus.DONE,
        doc_id=doc_id,
    )


class _FakeStore(FakeR2):
    """原本の保管先（R2 / pCloud）の共通の口。"""

    bucket_label = "pcloud:/kabulab-archive"


class _FakeD1(RecordingD1):
    """発行文の形だけ見る。`calls` は旧名の別名（呼び出し側はそのまま）。"""

    def __init__(self, *, fail: bool = False) -> None:
        super().__init__(fail_on_upsert=fail)

    @property
    def calls(self) -> list[tuple]:
        return self.upserts


def _sink(settings=None, *, store=None, d1=None) -> CloudSink:
    sink = CloudSink(settings or _settings(), writer="edinet_daily")
    sink._pcloud = store if store is not None else _FakeStore()  # noqa: SLF001
    sink._d1 = d1 if d1 is not None else _FakeD1()  # noqa: SLF001
    return sink


class TestRawArtifact:
    def test_unknown_reference_date_stays_null_in_index(self, tmp_path):
        artifact = _artifact(tmp_path)
        artifact.data_date = None
        store, d1 = _FakeStore(), _FakeD1()
        assert _sink(store=store, d1=d1).upsert_raw_artifact(artifact) is True
        assert store.puts == ["raw/edinet/csv/nodate/nodate/7203/S100XU9L/cccccccccccccccc.zip"]
        _table, columns, rows, _conflict, _keep = d1.calls[0]
        assert rows[0][columns.index("data_date")] is None
        assert rows[0][columns.index("first_fetched_at")] == int(artifact.fetched_at.timestamp())

    def test_saves_original_then_indexes_in_d1(self, tmp_path):
        store, d1 = _FakeStore(), _FakeD1()
        assert _sink(store=store, d1=d1).upsert_raw_artifact(_artifact(tmp_path)) is True
        assert store.puts == [
            "raw/edinet/csv/2026/2026-06-30/7203/S100XU9L/cccccccccccccccc.zip"
        ]
        table, columns, rows, conflict, keep = d1.calls[0]
        assert table == "jss_raw_files"
        assert conflict == ["sha256"]
        assert rows[0][columns.index("r2_key")] == store.puts[0]
        assert rows[0][columns.index("doc_id")] == "S100XU9L"
        assert keep == ["first_fetched_at", "data_date"]

    def test_later_same_bytes_keep_canonical_date_and_first_clock_in_sqlite(self, tmp_path):
        import sqlite3

        from jp_stock_pipeline.cloud_store.d1 import D1Store
        from jp_stock_pipeline.cloud_store.sink import _RAW_COLUMNS

        for original_date in (date(2026, 6, 30), None):
            con = sqlite3.connect(":memory:")
            con.execute("CREATE TABLE jss_raw_files (sha256 TEXT PRIMARY KEY, "
                        + ", ".join(_RAW_COLUMNS[1:]) + ")")

            class SqliteD1(D1Store):
                def query(self, sql, params=None, *, idempotent=True):
                    con.execute(sql, params or [])
                    return []

            sink = _sink(d1=SqliteD1(_settings(), writer="test"))
            artifact = _artifact(tmp_path, doc_id=None)
            artifact.data_date = original_date
            first_epoch = int(artifact.fetched_at.timestamp())
            assert sink.upsert_raw_artifact(artifact) is True
            artifact.data_date = date(2026, 7, 1)
            artifact.fetched_at += timedelta(days=1)
            artifact.doc_id = "S100XU9L"
            assert sink.upsert_raw_artifact(artifact) is True
            assert con.execute("SELECT data_date, first_fetched_at, last_fetched_at, doc_id "
                               "FROM jss_raw_files").fetchone() == (
                None if original_date is None else original_date.isoformat(),
                first_epoch, int(artifact.fetched_at.timestamp()), "S100XU9L",
            )
            con.close()

    def test_d1_is_not_touched_when_the_original_is_not_saved(self, tmp_path):
        """索引が嘘をつく状態を作らない（保管先 → D1 の順序）。"""
        store, d1 = _FakeStore(fail_on_put=True), _FakeD1()
        assert _sink(store=store, d1=d1).upsert_raw_artifact(_artifact(tmp_path)) is False
        assert d1.calls == []

    def test_existing_immutable_key_is_not_reuploaded(self, tmp_path):
        key = "raw/edinet/csv/2026/2026-06-30/7203/S100XU9L/cccccccccccccccc.zip"
        store = _FakeStore({key})
        assert _sink(store=store).upsert_raw_artifact(_artifact(tmp_path)) is True
        assert store.puts == []  # 同一内容は PUT しない

    def test_converted_file_goes_to_derived_and_is_indexed(self, tmp_path):
        store, d1 = _FakeStore(), _FakeD1()
        _sink(store=store, d1=d1).upsert_raw_artifact(_artifact(tmp_path, converted=True))
        assert any(k.startswith("derived/") for k in store.puts)
        _table, columns, rows, _c, _keep = d1.calls[0]
        assert rows[0][columns.index("derived_ext")] == "csv"

    def test_saved_original_without_d1_config_is_still_success(self, tmp_path):
        """原本が残ればトレーサビリティは保たれる。索引は後から作れる。"""
        settings = _settings(cf_api_token=None, d1_database_id=None)
        store = _FakeStore()
        assert _sink(settings, store=store).upsert_raw_artifact(_artifact(tmp_path)) is True
        assert store.puts

    def test_d1_failure_is_reported_but_raw_is_kept(self, tmp_path):
        store, d1 = _FakeStore(), _FakeD1(fail=True)
        assert _sink(store=store, d1=d1).upsert_raw_artifact(_artifact(tmp_path)) is False
        assert store.puts  # 原本自体は残っている

    def test_disabled_when_no_credentials(self, tmp_path):
        sink = CloudSink(CloudStoreSettings(), writer="w")
        assert sink.upsert_raw_artifact(_artifact(tmp_path)) is None

    def test_dry_run_never_writes(self, tmp_path):
        sink = CloudSink(_settings(), writer="w", dry_run=True)
        assert sink.upsert_raw_artifact(_artifact(tmp_path)) is None


class TestJobContextWiring:
    def _ctx(self, cloud):
        import argparse

        from jp_stock_pipeline.config import load_settings
        from jp_stock_pipeline.jobs.runner import JobContext
        from jp_stock_pipeline.notion.client import NotionClient

        settings = load_settings(env={"RAW_DATA_DIR": "/tmp"}, dry_run=True)
        ctx = JobContext(
            settings=settings,
            client=NotionClient(None, rps=1000.0, dry_run=True),
            args=argparse.Namespace(),
        )
        ctx.cloud = cloud
        return ctx

    def test_cloud_failure_increments_counter_without_raising(self):
        class _Boom:
            def upsert_raw_artifact(self, artifact):
                raise RuntimeError("network down")

        ctx = self._ctx(_Boom())
        assert ctx._cloud(lambda c: c.upsert_raw_artifact(None), "x") is False  # noqa: SLF001
        assert ctx.cloud_failed == 1

    def test_false_result_is_counted_too(self):
        ctx = self._ctx(object())
        assert ctx._cloud(lambda c: False, "x") is False  # noqa: SLF001
        assert ctx.cloud_failed == 1

    def test_absent_cloud_returns_none_and_counts_nothing(self):
        ctx = self._ctx(None)
        assert ctx._cloud(lambda c: True, "x") is None  # noqa: SLF001
        assert ctx.cloud_failed == 0


class TestFinancialSummary:
    """③財務サマリ (D1 jss_financials)。器だけあって 0 行だった表への writer。"""

    def _record(self, **kw):
        from jp_stock_pipeline.models import (
            DataQuality,
            FinancialSummaryRecord,
            Provenance,
        )

        prov = Provenance(
            source=Source.EDINET,
            license_tag=LicenseTag.COMMERCIAL_OK,
            data_date=date(2026, 6, 25),
            fetched_at=datetime(2026, 6, 25, 21, 0, tzinfo=JST),
            quality=DataQuality.OK,
        )
        base = dict(
            code="7203",
            fiscal_period_end=date(2026, 3, 31),
            disclosure_type="本決算",
            provenance=prov,
            consolidated="連結",
            net_sales=1000.0,
            disclosed_at=datetime(2026, 6, 25, 15, 0, tzinfo=JST),
        )
        base.update(kw)
        return FinancialSummaryRecord(**base)

    def _store(self):
        from test_cloud_financials import FakeStore

        return FakeStore()

    def test_resolves_stock_id_and_writes_one_row(self):
        store = self._store()
        sink = _sink(d1=store)
        assert sink.upsert_financial_summary(
            self._record(), doc_id="S100AAAA", raw_sha256="a" * 64
        ) is True
        rows = store.fin_rows()
        assert len(rows) == 1
        assert rows[0]["stock_id"] == 11
        assert rows[0]["doc_id"] == "S100AAAA"
        assert rows[0]["raw_sha256"] == "a" * 64

    def test_stock_id_lookup_is_cached_across_records(self):
        """同じ銘柄が同日に複数の書類を出すのは普通。SELECT を繰り返さない。"""
        store = self._store()
        sink = _sink(d1=store)
        sink.upsert_financial_summary(self._record(), doc_id="S1", raw_sha256="a" * 64)
        sink.upsert_financial_summary(
            self._record(disclosure_type="1Q"), doc_id="S2", raw_sha256="b" * 64
        )
        from jp_stock_pipeline.cloud_store import financials

        assert store.sql_log.count(financials.STOCK_ID_SQL) == 1

    def test_a_failing_stock_id_lookup_is_reported_as_false_not_raised(self):
        """SELECT を try の外に出すと True/False/None の契約が破れる。"""
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        class _Boom:
            def query(self, sql, params=None, *, idempotent=True):
                raise D1Error("no such table: core_stocks")

            def rows_per_request(self, n):
                return 3

        assert _sink(d1=_Boom()).upsert_financial_summary(
            self._record(), doc_id="S1", raw_sha256="a" * 64
        ) is False

    def test_conflict_target_without_a_matching_unique_fails_loudly(self):
        """PK 移行前の本番はこの経路。黙って後勝ちさせず失敗させる。"""
        import sqlite3

        from jp_stock_pipeline.cloud_store import schema as S
        from test_cloud_financials import FakeStore

        store = FakeStore()
        store.con.execute("DROP TABLE jss_financials")
        ddl = next(s for s in S.SCHEMA_STATEMENTS if "jss_financials" in s)
        store.con.execute(
            ddl.replace(
                "PRIMARY KEY (code, fiscal_period_end, disclosure_type, consolidated)",
                "PRIMARY KEY (code, fiscal_period_end, disclosure_type)",
            ).strip()
        )

        original = store.query

        def query(sql, params=None, *, idempotent=True):
            from jp_stock_pipeline.cloud_store.d1 import D1Error

            try:
                return original(sql, params, idempotent=idempotent)
            except sqlite3.OperationalError as exc:  # D1 は success=false で返す
                raise D1Error(str(exc)) from exc

        store.query = query
        assert _sink(d1=store).upsert_financial_summary(
            self._record(), doc_id="S1", raw_sha256="a" * 64
        ) is False

    def test_dry_run_writes_nothing(self):
        store = self._store()
        sink = CloudSink(_settings(), writer="edinet_daily", dry_run=True)
        sink._d1 = store  # noqa: SLF001
        assert sink.upsert_financial_summary(
            self._record(), doc_id="S1", raw_sha256="a" * 64
        ) is None
        assert store.sql_log == []

    def test_disabled_without_d1_config(self):
        store = self._store()
        sink = _sink(_settings(cf_api_token=None, d1_database_id=None), d1=store)
        assert sink.upsert_financial_summary(
            self._record(), doc_id="S1", raw_sha256="a" * 64
        ) is None
        assert store.sql_log == []


class TestJobContextFinancialWiring:
    def test_none_record_is_a_programming_error_not_a_silent_noop(self):
        """`fin is None` のガードを呼び出し側から外したら気付けるようにする。"""
        import argparse

        import pytest

        from jp_stock_pipeline.config import load_settings
        from jp_stock_pipeline.jobs.runner import JobContext
        from jp_stock_pipeline.notion.client import NotionClient

        ctx = JobContext(
            settings=load_settings(env={"RAW_DATA_DIR": "/tmp"}, dry_run=True),
            client=NotionClient(None, rps=1000.0, dry_run=True),
            args=argparse.Namespace(),
        )
        with pytest.raises(ValueError):
            ctx.cloud_financial_summary(None, doc_id="S1", raw_sha256=None)
