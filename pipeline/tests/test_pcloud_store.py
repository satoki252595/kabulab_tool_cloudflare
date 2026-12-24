"""PCloudStore と CloudSink の pCloud アーカイブ配線テスト。"""

from __future__ import annotations

import hashlib
from datetime import date, datetime, timezone
from typing import Any

import pytest
from _doubles import FakeR2, RecordingD1

from jp_stock_pipeline.cloud_store.pcloud import PCloudError, PCloudStore
from jp_stock_pipeline.cloud_store.sink import CloudSink
from jp_stock_pipeline.config import CloudStoreSettings, ConfigError, _load_cloud_store
from jp_stock_pipeline.licensing import LicenseTag
from jp_stock_pipeline.models import ConvertStatus, RawArtifact, Source

UTC = timezone.utc


class _FakeResponse:
    def __init__(self, status_code: int, payload: Any, *, content: bytes = b"") -> None:
        self.status_code = status_code
        self._payload = payload
        self.text = str(payload)
        self.content = content

    def json(self) -> Any:
        if isinstance(self._payload, Exception):
            raise self._payload
        return self._payload


class _FakeSession:
    def __init__(self, handler) -> None:
        self.handler = handler
        self.calls: list[dict[str, Any]] = []

    def request(self, method: str, url: str, **kwargs) -> _FakeResponse:
        call = {"method": method, "url": url, **kwargs}
        self.calls.append(call)
        return self.handler(call)


def _uploaded(call: dict[str, Any], *, sha1: str | None = None) -> _FakeResponse:
    """uploadfile の応答（2026-12-24 に実物で確認した形）。"""
    _name, body, _type = call["files"]["file"]
    digest = hashlib.sha1(body).hexdigest() if sha1 is None else sha1
    return _FakeResponse(
        200, {"result": 0, "metadata": [{"fileid": 99}], "checksums": [{"sha1": digest}], "fileids": [99]}
    )


class _FakePCloud:
    def __init__(self, existing: set[str] | None = None, *, fail_on_put: bool = False) -> None:
        self.existing = set(existing or ())
        self.fail_on_put = fail_on_put
        self.puts: list[str] = []
        self.bucket_label = "pcloud:/kabulab-archive"

    def exists(self, key: str) -> bool:
        return key in self.existing

    def put_bytes(self, key: str, data: bytes, *, content_type: str = "application/octet-stream") -> None:
        if self.fail_on_put:
            raise PCloudError("simulated pCloud failure")
        self.puts.append(key)
        self.existing.add(key)


def _settings(**kw) -> CloudStoreSettings:
    base: dict[str, Any] = dict(
        cf_account_id="acct",
        r2_access_key_id="k",
        r2_secret_access_key="s",
        cf_api_token="tok",
        d1_database_id="db",
        pcloud_api_host="api.pcloud.com",
        pcloud_access_token="secret-token",
        pcloud_archive_root="/kabulab-archive",
    )
    base.update(kw)
    return CloudStoreSettings(**base)


def _artifact(
    tmp_path,
    *,
    source: Source = Source.EDINET,
    datatype: str = "csv",
    ext: str = "zip",
    converted: bool = False,
) -> RawArtifact:
    path = tmp_path / f"{source}_{datatype}_7203_20261212.{ext}"
    path.write_bytes(b"raw-bytes")
    converted_paths = []
    if converted:
        conv = tmp_path / f"{source}_{datatype}_7203_20261212_converted.csv"
        conv.write_bytes(b"col1,col2\n1,2\n")
        converted_paths.append(conv)
    return RawArtifact(
        source=source,
        datatype=datatype,
        scope="7203",
        data_date=date(2026, 12, 12),
        fetched_at=datetime(2026, 12, 12, 0, 0, tzinfo=UTC),
        url="https://example.invalid/doc",
        local_path=path,
        sha256="a" * 64,
        size_bytes=9,
        license_tag=LicenseTag.COMMERCIAL_OK,
        converted_paths=converted_paths,
        convert_status=ConvertStatus.DONE,
        doc_id="S100TEST",
    )


class TestConfig:
    def test_partial_pcloud_env_raises_config_error(self) -> None:
        with pytest.raises(ConfigError):
            _load_cloud_store({"PCLOUD_API_HOST": "api.pcloud.com"})
        with pytest.raises(ConfigError):
            _load_cloud_store({"PCLOUD_ACCESS_TOKEN": "tok"})

    def test_production_jobs_require_pcloud(self) -> None:
        _settings().require_complete()
        with pytest.raises(ConfigError, match="PCLOUD_ACCESS_TOKEN"):
            _settings(pcloud_access_token=None).require_complete()

    def test_complete_pcloud_env_enables_pcloud(self) -> None:
        cfg = _load_cloud_store({
            "PCLOUD_API_HOST": "api.pcloud.com",
            "PCLOUD_ACCESS_TOKEN": "tok",
        })
        assert cfg.pcloud_enabled() is True
        assert cfg.pcloud_archive_root == "/kabulab-archive"


class TestPCloudStore:
    def test_exists_handles_found_not_found_and_error(self) -> None:
        responses = iter([
            _FakeResponse(200, {"result": 0, "metadata": {"fileid": 1}}),
            _FakeResponse(200, {"result": 2005, "error": "Directory does not exist."}),
            _FakeResponse(200, {"result": 2055, "error": "File not found."}),
            # 2002: 親ディレクトリ未作成 (新規日付フォルダ配下の stat)。親が
            # 無い以上ファイルも無いので False。2026-12-14〜17 の全件失敗の再現。
            _FakeResponse(
                200,
                {"result": 2002, "error": "A component of parent directory does not exist."},
            ),
            _FakeResponse(200, {"result": 2000, "error": "Log in failed."}),
        ])
        session = _FakeSession(lambda _call: next(responses))
        store = PCloudStore(_settings(), writer="test", session=session)  # type: ignore[arg-type]

        assert store.exists("raw/edinet/a.pdf") is True
        assert store.exists("raw/edinet/b.pdf") is False
        assert store.exists("raw/edinet/c.pdf") is False
        assert store.exists("raw/edinet/2026/2026-12-17/d.pdf") is False
        with pytest.raises(PCloudError):
            store.exists("raw/edinet/e.pdf")

    def test_exists_then_put_on_fresh_nested_path(self) -> None:
        """新規フォルダ配下: exists が 2002 で False → put がフォルダを作って保存できる。"""
        def handler(call: dict[str, Any]) -> _FakeResponse:
            if call["url"].endswith("/stat"):
                return _FakeResponse(
                    200,
                    {"result": 2002, "error": "A component of parent directory does not exist."},
                )
            if call["url"].endswith("/createfolderifnotexists"):
                return _FakeResponse(200, {"result": 0, "metadata": {"folderid": 10}})
            if call["url"].endswith("/uploadfile"):
                return _uploaded(call)
            raise AssertionError(f"unexpected call: {call}")

        session = _FakeSession(handler)
        store = PCloudStore(_settings(), writer="test", session=session)  # type: ignore[arg-type]

        key = "raw/tdnet/tdnet_official_list/2026/2026-12-17/p001/x.html"
        assert store.exists(key) is False
        store.put_bytes(key, b"hello", content_type="text/html")
        uploads = [c for c in session.calls if c["url"].endswith("/uploadfile")]
        assert len(uploads) == 1

    def test_put_bytes_creates_folders_once_and_uploads(self) -> None:
        def handler(call: dict[str, Any]) -> _FakeResponse:
            if call["url"].endswith("/createfolderifnotexists"):
                return _FakeResponse(200, {"result": 0, "metadata": {"folderid": 10}})
            if call["url"].endswith("/uploadfile"):
                return _uploaded(call)
            raise AssertionError(f"unexpected call: {call}")

        session = _FakeSession(handler)
        store = PCloudStore(_settings(), writer="test", session=session)  # type: ignore[arg-type]

        store.put_bytes("raw/edinet/2026/a.pdf", b"hello", content_type="application/pdf")
        store.put_bytes("raw/edinet/2026/b.pdf", b"world", content_type="application/pdf")

        mkdir_paths = [
            c["params"]["path"]
            for c in session.calls
            if c["url"].endswith("/createfolderifnotexists")
        ]
        # 2回目のアップロードでは同一フォルダの createfolderifnotexists をキャッシュで省略する
        assert mkdir_paths == [
            "/kabulab-archive",
            "/kabulab-archive/raw",
            "/kabulab-archive/raw/edinet",
            "/kabulab-archive/raw/edinet/2026",
        ]
        uploads = [c for c in session.calls if c["url"].endswith("/uploadfile")]
        assert len(uploads) == 2
        assert uploads[0]["params"] == {
            "path": "/kabulab-archive/raw/edinet/2026",
            "filename": "a.pdf",
            "nopartial": 1,
        }


    def test_put_bytes_fails_when_saved_content_differs(self) -> None:
        """保存後の SHA-1 が違う・返らないときは成功にしない。"""
        for checksums in ([{"sha1": "0" * 40}], [], None):
            def handler(call: dict[str, Any], checksums=checksums) -> _FakeResponse:
                if call["url"].endswith("/uploadfile"):
                    return _FakeResponse(
                        200, {"result": 0, "metadata": [{"fileid": 99}], "checksums": checksums}
                    )
                return _FakeResponse(200, {"result": 0, "metadata": {"folderid": 10}})

            store = PCloudStore(_settings(), writer="test", session=_FakeSession(handler))  # type: ignore[arg-type]
            with pytest.raises(PCloudError, match="SHA-1"):
                store.put_bytes("raw/a.csv", b"hello")

    def test_get_bytes_downloads_without_sending_the_token(self) -> None:
        def handler(call: dict[str, Any]) -> _FakeResponse:
            if call["url"].endswith("/getfilelink"):
                return _FakeResponse(
                    200, {"result": 0, "hosts": ["c1.example.invalid"], "path": "/dl/a.csv", "size": 5}
                )
            assert call["url"] == "https://c1.example.invalid/dl/a.csv"
            assert "headers" not in call  # 配信ホストへ認証情報を渡さない
            return _FakeResponse(200, None, content=b"hello")

        store = PCloudStore(_settings(), writer="test", session=_FakeSession(handler))  # type: ignore[arg-type]
        assert store.get_bytes("raw/a.csv") == b"hello"

    def test_get_bytes_and_sha1_distinguish_absent_from_error(self) -> None:
        for code, error in ((2009, "File not found."), (2002, "No parent.")):
            session = _FakeSession(lambda _call, code=code, error=error: _FakeResponse(
                200, {"result": code, "error": error}))
            store = PCloudStore(_settings(), writer="test", session=session)  # type: ignore[arg-type]
            assert store.get_bytes("raw/a.csv") is None
            assert store.sha1("raw/a.csv") is None
        failing = PCloudStore(
            _settings(), writer="test",
            session=_FakeSession(lambda _call: _FakeResponse(200, {"result": 2000, "error": "Log in failed."})),  # type: ignore[arg-type]
        )
        for read in (failing.get_bytes, failing.sha1, failing.list_files):
            with pytest.raises(PCloudError):
                read("raw/a.csv")

    def test_get_bytes_rejects_truncated_download(self) -> None:
        def handler(call: dict[str, Any]) -> _FakeResponse:
            if call["url"].endswith("/getfilelink"):
                return _FakeResponse(200, {"result": 0, "hosts": ["c1"], "path": "/a", "size": 5})
            return _FakeResponse(200, None, content=b"hell")

        store = PCloudStore(_settings(), writer="test", session=_FakeSession(handler))  # type: ignore[arg-type]
        with pytest.raises(PCloudError, match="サイズ"):
            store.get_bytes("raw/a.csv")

    def test_list_files_walks_nested_folders(self) -> None:
        tree = {"isfolder": True, "contents": [
            {"name": "top.csv", "isfolder": False, "size": 1},
            {"name": "2026", "isfolder": True, "contents": [
                {"name": "a.zip", "isfolder": False, "size": 20},
                {"name": "empty", "isfolder": True, "contents": []},
            ]},
        ]}
        session = _FakeSession(lambda _call: _FakeResponse(200, {"result": 0, "metadata": tree}))
        store = PCloudStore(_settings(), writer="test", session=session)  # type: ignore[arg-type]
        assert store.list_files("raw/") == {"raw/top.csv": 1, "raw/2026/a.zip": 20}
        assert session.calls[0]["params"]["path"] == "/kabulab-archive/raw"
        absent = _FakeSession(lambda _call: _FakeResponse(200, {"result": 2005, "error": "none"}))
        assert PCloudStore(_settings(), writer="test", session=absent).list_files("raw") == {}  # type: ignore[arg-type]


def _sink(settings: CloudStoreSettings | None = None, *, pcloud=None):
    r2, d1 = FakeR2(), RecordingD1()
    sink = CloudSink(settings or _settings(), writer="test")
    sink._raw_bucket = r2  # noqa: SLF001
    sink._pcloud = pcloud or _FakePCloud()  # type: ignore[assignment]  # noqa: SLF001
    sink._d1 = d1  # noqa: SLF001
    return sink, r2, sink._pcloud, d1  # noqa: SLF001


class TestCloudSinkRouting:
    """R2 に置くのは画面・API が読む原本だけ。ほかは全て pCloud。"""

    @pytest.mark.parametrize(("source", "datatype"), [
        (Source.EDINET, "csv"), (Source.TDNET, "tdnet_xbrl"),
        (Source.YFINANCE, "daily_prices_batch"), (Source.JPX, "margin_daily"),
        (Source.JSF, "zandaka"), (Source.JSF, "meigara"),
        (Source.CALC, "financial-master-pre"),
    ])
    def test_originals_go_to_pcloud(self, tmp_path, source, datatype) -> None:
        sink, r2, pcloud, d1 = _sink()
        art = _artifact(tmp_path, source=source, datatype=datatype, converted=True)
        assert sink.upsert_raw_artifact(art) is True
        assert r2.puts == []
        assert [key.split("/")[0] for key in pcloud.puts] == ["raw", "derived"]
        _table, columns, rows, _conflict, _keep = d1.upserts[0]
        assert rows[0][columns.index("r2_bucket")] == "pcloud:/kabulab-archive"
        assert rows[0][columns.index("r2_key")] == pcloud.puts[0]

    def test_shina_stays_in_r2_because_the_api_reads_it(self, tmp_path) -> None:
        sink, r2, pcloud, d1 = _sink()
        art = _artifact(tmp_path, source=Source.JSF, datatype="shina", ext="csv")
        assert sink.upsert_raw_artifact(art) is True
        assert pcloud.puts == []
        assert len(r2.puts) == 1
        _table, columns, rows, _conflict, _keep = d1.upserts[0]
        assert rows[0][columns.index("r2_bucket")] == "jp-stock-raw"

    def test_missing_destination_settings_fail_instead_of_using_the_other_store(self, tmp_path) -> None:
        sink, r2, pcloud, d1 = _sink(_settings(pcloud_api_host=None, pcloud_access_token=None))
        assert sink.upsert_raw_artifact(_artifact(tmp_path)) is False
        assert (r2.puts, pcloud.puts, d1.upserts) == ([], [], [])

        sink, r2, pcloud, d1 = _sink(_settings(r2_access_key_id=None))
        shina = _artifact(tmp_path, source=Source.JSF, datatype="shina", ext="csv")
        assert sink.upsert_raw_artifact(shina) is False
        assert (r2.puts, pcloud.puts, d1.upserts) == ([], [], [])

    def test_pcloud_failure_does_not_use_r2_or_write_d1(self, tmp_path) -> None:
        sink, r2, _pcloud, d1 = _sink(pcloud=_FakePCloud(fail_on_put=True))
        assert sink.upsert_raw_artifact(_artifact(tmp_path)) is False
        assert r2.puts == []
        assert d1.upserts == []
