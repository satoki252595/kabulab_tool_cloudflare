"""pcloud_archive: 控えの保管・台帳と実体の照合・目録づくりのテスト（実通信なし）。

銘柄コードは実在しない 1000〜1299 を使う（tests/test_fixture_policy.py）。
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import sqlite3
import time
from datetime import UTC, date, datetime, timedelta

import pytest

from jp_stock_pipeline.cloud_store.keys import derived_key, raw_key
from jp_stock_pipeline.cloud_store.pcloud import PCloudError
from jp_stock_pipeline.config import load_settings
from jp_stock_pipeline.jobs import pcloud_archive as job
from jp_stock_pipeline.jobs.runner import JobContext
from jp_stock_pipeline.notion.client import NotionClient

LABEL = "pcloud:/kabulab-archive"
NOW = datetime.now(UTC)
OLD = NOW - timedelta(days=job.KEEP_DAYS + 1)
NEW = NOW - timedelta(days=job.KEEP_DAYS - 1)


class _PCloud:
    bucket_label = LABEL

    def __init__(self, files: dict[str, bytes] | None = None) -> None:
        self.files = dict(files or {})
        self.puts: list[str] = []
        self.gets: list[str] = []

    def put_bytes(self, key: str, data: bytes, *, content_type: str) -> None:
        self.files[key] = data
        self.puts.append(key)

    def get_bytes(self, key: str) -> bytes | None:
        self.gets.append(key)
        return self.files.get(key)

    def sha1(self, key: str) -> str | None:
        body = self.files.get(key)
        return None if body is None else hashlib.sha1(body).hexdigest()

    def list_files(self, prefix: str) -> dict[str, int]:
        root = prefix.rstrip("/") + "/"
        return {key: len(body) for key, body in self.files.items() if key.startswith(root)}

    def catalog(self, key: str) -> list[dict]:
        body = self.files[key]
        assert body.startswith(b"\xef\xbb\xbf")  # Excel が UTF-8 と判別できる
        return list(csv.DictReader(io.StringIO(body.decode("utf-8-sig"), newline="")))


class _R2:
    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, datetime]] = {}
        self.gets: list[str] = []

    def list_objects(self, prefix: str) -> list[dict]:
        return [
            {"key": key, "last_modified": at}
            for key, (_body, at) in self.objects.items() if key.startswith(prefix)
        ]

    def get_bytes(self, key: str) -> bytes | None:
        self.gets.append(key)
        found = self.objects.get(key)
        return None if found is None else found[0]


def _ctx(*, dry_run: bool = False, limit: int | None = None) -> JobContext:
    settings = load_settings(env={"RAW_DATA_DIR": "/tmp"}, dry_run=dry_run)
    return JobContext(
        settings=settings, client=NotionClient(None, rps=1000.0, dry_run=True),
        args=argparse.Namespace(limit=limit, budget_min=60.0),
    )


def _operation(char: str) -> str:
    return char * 64


def _record(
    *, kind: str = "supplement-update", code: str = "1001", name: str = "テスト工業",
    at: str = "2026-12-01T20:00:00.000Z",
) -> tuple[bytes, bytes]:
    request = json.dumps({"page": {"id": f"page-{code}", "properties": {
        "銘柄コード": {"rich_text": [{"plain_text": code}]},
        "銘柄名": {"title": [{"plain_text": name}]},
    }}} if kind == "supplement-update" else {"version": 1}, ensure_ascii=False).encode()
    completed = json.dumps({
        "version": 1, "kind": kind, "snapshotSha256": hashlib.sha256(request).hexdigest(),
        "output": {}, "at": at,
    }).encode()
    return request, completed


def _put_operation(r2: _R2, char: str, *, saved: datetime = OLD, **kw) -> tuple[bytes, bytes]:
    request, completed = _record(**kw)
    prefix = f"{job.OPERATIONS_PREFIX}{_operation(char)}"
    r2.objects[f"{prefix}/request.json"] = (request, saved)
    r2.objects[f"{prefix}/completed.json"] = (completed, saved)
    return request, completed


def _archive(ctx: JobContext, r2: _R2, pcloud: _PCloud, *, seconds: float = 60) -> None:
    job.archive_records(ctx, r2, pcloud, deadline=time.monotonic() + seconds)


class TestRecords:
    def test_only_finished_and_old_enough_records_are_selected(self) -> None:
        r2 = _R2()
        _put_operation(r2, "a")
        _put_operation(r2, "b", saved=NEW)
        _put_operation(r2, "c")
        del r2.objects[f"{job.OPERATIONS_PREFIX}{_operation('c')}/completed.json"]
        finished, unfinished = job.finished_operations(
            r2.list_objects(job.OPERATIONS_PREFIX), before=NOW - timedelta(days=job.KEEP_DAYS)
        )
        assert (finished, unfinished) == ([_operation("a")], 1)

    def test_unexpected_file_in_the_folder_stops(self) -> None:
        with pytest.raises(ValueError, match="想定外のファイル"):
            job.finished_operations(
                [{"key": f"{job.OPERATIONS_PREFIX}memo.txt", "last_modified": OLD}], before=NOW
            )

    def test_row_describes_the_record_in_japanese(self) -> None:
        request, completed = _record()
        row = job.record_row(_operation("a"), request, completed)
        assert row["完了日時"] == "2026-12-02 05:00:00"  # JST
        assert (row["種類"], row["銘柄コード"], row["銘柄名"]) == ("銘柄マスタ補足の更新", "1001", "テスト工業")
        assert row["置き場所"] == f"{job.OPERATIONS_PREFIX}{_operation('a')}/"
        assert row["更新前の全文のサイズ"] == len(request)

    def test_row_rejects_mismatched_content_and_unknown_kind(self) -> None:
        request, completed = _record()
        with pytest.raises(ValueError, match="SHA-256"):
            job.record_row(_operation("a"), request + b" ", completed)
        with pytest.raises(ValueError, match="知らない種類"):
            job.record_row(_operation("a"), *_record(kind="something-new"))

    def test_records_are_copied_once_and_listed(self) -> None:
        r2, pcloud, ctx = _R2(), _PCloud(), _ctx()
        request, completed = _put_operation(r2, "a")
        _put_operation(r2, "b", kind="yutai-summary", at="2026-11-30T20:00:00.000Z")
        _archive(ctx, r2, pcloud)
        prefix = f"{job.OPERATIONS_PREFIX}{_operation('a')}"
        assert pcloud.files[f"{prefix}/request.json"] == request
        assert pcloud.files[f"{prefix}/completed.json"] == completed
        assert [row["種類"] for row in pcloud.catalog(job.RECORD_CATALOG_KEY)] == [
            "優待の要約の更新", "銘柄マスタ補足の更新",
        ]
        assert (ctx.processed, ctx.failed) == (2, 0)
        assert set(r2.objects) == {
            f"{job.OPERATIONS_PREFIX}{_operation(c)}/{n}.json"
            for c in "ab" for n in ("request", "completed")
        }  # R2 からは消さない

        r2.gets.clear()
        pcloud.puts.clear()
        again = _ctx()
        _archive(again, r2, pcloud)
        assert (r2.gets, pcloud.puts, again.processed) == ([], [], 0)

    def test_already_copied_file_is_kept_but_different_content_is_not_overwritten(self) -> None:
        r2 = _R2()
        request, completed = _put_operation(r2, "a")
        prefix = f"{job.OPERATIONS_PREFIX}{_operation('a')}"
        same = _PCloud({f"{prefix}/request.json": request, f"{prefix}/completed.json": completed})
        _archive(_ctx(), r2, same)
        assert same.puts == [job.RECORD_CATALOG_KEY]

        other = _PCloud({f"{prefix}/request.json": b"other"})
        with pytest.raises(PCloudError, match="上書きしない"):
            _archive(_ctx(), r2, other)
        assert other.files[f"{prefix}/request.json"] == b"other"

    def test_listed_record_missing_from_pcloud_is_a_failure(self) -> None:
        r2, pcloud = _R2(), _PCloud()
        _put_operation(r2, "a")
        _archive(_ctx(), r2, pcloud)
        del pcloud.files[f"{job.OPERATIONS_PREFIX}{_operation('a')}/request.json"]
        ctx = _ctx()
        _archive(ctx, r2, pcloud)
        assert ctx.failed == 1

    def test_time_limit_and_dry_run(self) -> None:
        r2, pcloud = _R2(), _PCloud()
        _put_operation(r2, "a")
        _archive(_ctx(), r2, pcloud, seconds=-1)
        assert pcloud.puts == []
        _archive(_ctx(dry_run=True), r2, pcloud)
        assert (pcloud.puts, r2.gets) == ([], [])


class _SqliteD1:
    """本番と同じ SQL を SQLite で実行する。"""

    def __init__(self) -> None:
        self.con = sqlite3.connect(":memory:")
        self.con.row_factory = sqlite3.Row
        self.con.executescript(
            "CREATE TABLE jss_raw_files (sha256 TEXT PRIMARY KEY, r2_bucket, r2_key, derived_key,"
            " source, datatype, doc_id, code, data_date, size_bytes, first_fetched_at);"
            "CREATE TABLE core_stocks (code, name);"
            "CREATE TABLE ir_disclosures (id INTEGER PRIMARY KEY, title, document_url, xbrl_url);"
        )

    def query(self, sql: str, params: list | None = None) -> list[dict]:
        return [dict(row) for row in self.con.execute(sql, params or [])]

    def add(
        self, key: str, body: bytes, *, source: str, datatype: str, bucket: str = LABEL,
        derived: str | None = None, doc_id: str | None = None, code: str | None = None,
        day: str | None = "2026-12-01",
    ) -> None:
        self.con.execute(
            "INSERT INTO jss_raw_files VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (hashlib.sha256(key.encode()).hexdigest(), bucket, key, derived, source, datatype,
             doc_id, code, day, len(body), 1796083200),
        )


def _library() -> tuple[_SqliteD1, _PCloud]:
    d1, pcloud = _SqliteD1(), _PCloud()
    listing = json.dumps({"results": [
        {"docID": "S100AAAA", "docDescription": "有価証券報告書－第10期"},
        {"docID": "S100BBBB", "docDescription": None},
    ]}, ensure_ascii=False).encode()
    files = {
        "raw/edinet/documents_list/l.json": listing,
        "raw/edinet/csv/a.zip": b"zip-a",
        "derived/edinet/csv/a.csv": b"csv-a",
        "raw/edinet/csv/b.zip": b"zip-b",
        "raw/tdnet/tdnet_xbrl/t.zip": b"zip-t",
        "raw/_/zandaka/z.csv": b"zandaka",
    }
    pcloud.files.update(files)
    d1.add("raw/edinet/documents_list/l.json", listing, source="EDINET", datatype="documents_list")
    d1.add("raw/edinet/csv/a.zip", b"zip-a", source="EDINET", datatype="csv",
           derived="derived/edinet/csv/a.csv", doc_id="S100AAAA", code="1001")
    d1.add("raw/edinet/csv/b.zip", b"zip-b", source="EDINET", datatype="csv",
           doc_id="S100BBBB", code="1002")
    d1.add("raw/tdnet/tdnet_xbrl/t.zip", b"zip-t", source="TDnet", datatype="tdnet_xbrl",
           doc_id="140120261201500001", code="1001")
    d1.add("raw/_/zandaka/z.csv", b"zandaka", source="日証金", datatype="zandaka")
    d1.add("raw/_/shina/s.csv", b"shina", source="日証金", datatype="shina", bucket="jp-stock-raw")
    d1.con.execute("INSERT INTO core_stocks VALUES ('1001', 'テスト工業')")
    d1.con.execute(
        "INSERT INTO ir_disclosures VALUES (1, '2027年3月期 第2四半期決算短信',"
        " 'https://www.release.tdnet.info/inbs/140120261201500001.pdf', 'https://example.invalid/x.zip')"
    )
    return d1, pcloud


class TestCatalogs:
    def test_catalogs_name_the_company_and_document(self) -> None:
        d1, pcloud = _library()
        ctx = _ctx()
        job.rebuild_raw_catalogs(ctx, pcloud, d1)
        assert ctx.failed == 0
        rows = {row["置き場所"]: row for row in pcloud.catalog("目録/EDINET.csv")}
        first = rows["raw/edinet/csv/a.zip"]
        assert (first["日付"], first["銘柄コード"], first["銘柄名"]) == ("2026-12-01", "1001", "テスト工業")
        assert first["書類名"] == "有価証券報告書－第10期"
        assert first["データの種類"] == "有価証券報告書などのCSV一式"
        assert first["変換後のファイル"] == "derived/edinet/csv/a.csv"
        # 書類名も銘柄名も分からないものは空欄のまま（別の値で埋めない）。
        assert (rows["raw/edinet/csv/b.zip"]["書類名"], rows["raw/edinet/csv/b.zip"]["銘柄名"]) == ("", "")
        assert pcloud.catalog("目録/TDnet.csv")[0]["書類名"] == "2027年3月期 第2四半期決算短信"
        # R2 に残す品貸料率は載らない。
        assert [row["置き場所"] for row in pcloud.catalog("目録/日証金.csv")] == ["raw/_/zandaka/z.csv"]
        assert pcloud.files[job.README_KEY].decode("utf-8-sig").startswith("kabulab のデータ保管庫")

    def test_second_run_reuses_names_without_reading_originals(self) -> None:
        d1, pcloud = _library()
        job.rebuild_raw_catalogs(_ctx(), pcloud, d1)
        before = pcloud.files["目録/EDINET.csv"]
        pcloud.gets.clear()
        ctx = _ctx()
        job.rebuild_raw_catalogs(ctx, pcloud, d1)
        assert pcloud.files["目録/EDINET.csv"] == before
        assert not any(key.startswith("raw/") for key in pcloud.gets)
        assert ctx.processed == 0

    def test_ledger_rows_without_files_are_reported_and_not_listed(self) -> None:
        d1, pcloud = _library()
        del pcloud.files["raw/edinet/csv/a.zip"]
        pcloud.files["raw/_/zandaka/z.csv"] = b"truncated"
        ctx = _ctx()
        job.rebuild_raw_catalogs(ctx, pcloud, d1)
        assert sorted(ctx.failed_codes) == ["raw/_/zandaka/z.csv", "raw/edinet/csv/a.zip"]
        assert "raw/edinet/csv/a.zip" not in {
            row["置き場所"] for row in pcloud.catalog("目録/EDINET.csv")
        }
        assert "目録/日証金.csv" not in pcloud.files

    def test_missing_derived_file_is_reported(self) -> None:
        d1, pcloud = _library()
        del pcloud.files["derived/edinet/csv/a.csv"]
        ctx = _ctx()
        job.rebuild_raw_catalogs(ctx, pcloud, d1)
        assert ctx.failed_codes == ["derived/edinet/csv/a.csv"]

    def test_files_outside_the_ledger_are_counted_by_kind(self) -> None:
        def key(content: str, doc_id: str | None) -> str:
            return raw_key(source="EDINET", datatype="csv", scope="1001", ext="zip",
                           data_date=date(2026, 12, 1), sha256=content * 64, doc_id=doc_id)

        listed, copy, stray = key("a", "S100AAAA"), key("a", None), key("b", "S100BBBB")
        ledger = [{"r2_key": listed, "derived_key": derived_key(listed, suffix="csv"), "sha256": "a" * 64}]
        files = [
            listed, copy, stray,
            derived_key(listed, suffix="csv"),
            derived_key(listed, suffix="parquet"),  # 原本が台帳にあるので数えない
            derived_key(stray, suffix="csv"),
        ]
        assert job.unlisted_files(ledger, files) == (2, 1, 1)
        assert job.unlisted_files(ledger, [listed]) == (0, 0, 0)

    def test_dry_run_checks_but_writes_nothing(self) -> None:
        d1, pcloud = _library()
        del pcloud.files["raw/edinet/csv/a.zip"]
        ctx = _ctx(dry_run=True)
        job.rebuild_raw_catalogs(ctx, pcloud, d1)
        assert (ctx.failed, pcloud.puts) == (1, [])

    def test_catalog_with_unexpected_columns_stops(self) -> None:
        d1, pcloud = _library()
        pcloud.files["目録/EDINET.csv"] = "日付,メモ\r\n".encode("utf-8-sig")
        with pytest.raises(ValueError, match="目録の列"):
            job.rebuild_raw_catalogs(_ctx(), pcloud, d1)

    def test_every_page_of_the_ledger_is_read(self, monkeypatch) -> None:
        monkeypatch.setattr(job, "_PAGE", 2)
        d1, _pcloud = _library()
        assert len(job.load_ledger(d1, LABEL)) == 5


def test_job_requires_every_store() -> None:
    ctx = _ctx()
    with pytest.raises(RuntimeError, match="pCloud"):
        job.execute(ctx)
