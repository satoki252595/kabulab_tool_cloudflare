"""Notion の通信障害注入。財務データではなく再送回数と既存失敗経路を検証する。"""

import json
import logging
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Lock
from pathlib import Path
from unittest.mock import Mock

import httpx
import pytest
import requests

from jp_stock_pipeline.notion import client as module


def test_concurrent_sends_share_pacing_and_429_529_retry_after(monkeypatch):
    """金融値を含まないHTTP障害注入。別threadも同じ冷却期限で停止する。"""
    client = module.NotionClient("test-token-not-a-credential", rps=6)
    paused, lock, sends = Event(), Lock(), []
    original_defer = client._throttle.defer

    def defer(seconds):
        original_defer(seconds)
        paused.set()

    def send(request):
        with lock:
            position = len(sends)
            sends.append(time.monotonic())
        if position < 2:
            status, code = (429, "rate_limited") if position == 0 else (529, "service_overload")
            return httpx.Response(status, json={"code": code, "message": "wait"},
                                  headers={"Retry-After": "1"}, request=request)
        return httpx.Response(200, json={"id": request.url.path.rsplit("/", 1)[-1]}, request=request)

    def read(position):
        if position:
            assert paused.wait(3)
        return client.get_page(f"protocol-{position}")

    monkeypatch.setattr(client._throttle, "defer", defer)
    monkeypatch.setattr(client._client.client, "send", send)
    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            futures = [pool.submit(read, i) for i in range(4)]
            assert {future.result(timeout=6)["id"] for future in futures} == {
                f"protocol-{i}" for i in range(4)
            }
        assert len(sends) == 6  # 4 reads + 429/529再試行。通信先は全て上のdouble。
        assert sends[1] - sends[0] >= 0.98
        assert sends[2] - sends[1] >= 0.98
        assert all(b-a >= 1/6-0.025 for a, b in zip(sends, sends[1:]))
    finally:
        client._client.close()
        client._session.close()


@pytest.fixture
def client(monkeypatch):
    c = module.NotionClient("test-token-not-a-credential")
    monkeypatch.setattr(c._throttle, "wait", lambda: None)
    monkeypatch.setattr(module.time, "sleep", Mock())
    # 不意の実通信を禁止。各テストで必要な通信ダブルだけを設定する。
    monkeypatch.setattr(c._client.client, "send", Mock(side_effect=AssertionError("実通信禁止")))
    monkeypatch.setattr(c._session, "request", Mock(side_effect=AssertionError("実通信禁止")))
    yield c
    c._client.close()
    c._session.close()


def sdk_responses(client, outcomes):
    calls = []
    replies = iter(outcomes)

    def send(request):
        calls.append(request)
        result = next(replies)
        if isinstance(result, Exception):
            raise result
        status, body, headers = result
        return httpx.Response(status, json=body, headers=headers, request=request)

    client._client.client.send = send
    return calls


def raw_response(status, body=None, headers=None):
    response = requests.Response()
    response.status_code = status
    response._content = json.dumps(body or {"id": "result"}).encode()
    response.headers.update(headers or {})
    return response


CREATES = [
    lambda c: c.create_page(parent={"database_id": "db"}, properties={}),
    lambda c: c.create_database(parent_page_id="parent", title="test", properties={}),
    lambda c: c.append_block_children("parent", [{"object": "block"}]),
]


@pytest.mark.parametrize("operation", CREATES, ids=["page", "database", "append"])
@pytest.mark.parametrize("failure", [
    httpx.ReadTimeout("response lost after server accepted request"),
    httpx.ConnectError("connection lost"),
    (503, {"code": "service_unavailable", "message": "unavailable"}, {}),
    (529, {"code": "service_overload", "message": "overloaded"}, {"Retry-After": "7"}),
    (502, {"unexpected": "unstructured error"}, {}),
])
def test_creation_ambiguous_result_is_sent_once(client, operation, failure):
    calls = sdk_responses(client, [failure, (200, {"id": "duplicate"}, {})])
    with pytest.raises(module.NotionUnknownResultError, match="結果不明.*自動再送しません"):
        operation(client)
    assert len(calls) == 1
    module.time.sleep.assert_not_called()


@pytest.mark.parametrize("operation", CREATES, ids=["page", "database", "append"])
@pytest.mark.parametrize("status,code", [(429, "rate_limited")])
def test_creation_rate_limit_still_retries_with_retry_after(client, operation, status, code):
    calls = sdk_responses(client, [
        (status, {"code": code, "message": "wait"}, {"Retry-After": "7"}),
        (200, {"id": "created-once"}, {}),
    ])
    assert operation(client)["id"] == "created-once"
    assert len(calls) == 2
    module.time.sleep.assert_called_once_with(7.0)


@pytest.mark.parametrize("operation", [
    lambda c: c.query_database("db"),  # SDK は POST /databases/db/query を送信する。
    lambda c: c.get_page("page"),
    lambda c: c.retrieve_database("db"),
    lambda c: c.list_child_blocks("block"),
    lambda c: c.update_page("page", {}),
    lambda c: c.update_database("db", properties={}),
    lambda c: c.archive_page("page"),  # 何度 archive しても同じ結果なので再試行してよい
], ids=["query-post", "get-page", "get-db", "list-blocks", "update-page", "update-db",
        "archive-page"])
def test_reads_and_property_overwrites_still_recover(client, operation):
    calls = sdk_responses(client, [
        httpx.ReadTimeout("timeout"),
        (503, {"code": "service_unavailable", "message": "wait"}, {"Retry-After": "4"}),
        (200, {"results": [], "id": "existing", "has_more": False, "next_cursor": None}, {}),
    ])
    operation(client)
    assert len(calls) == 3
    assert [call.args[0] for call in module.time.sleep.call_args_list] == [1.0, 4.0]


@pytest.mark.parametrize("method,path", [
    ("POST", "pages"), ("POST", "file_uploads"),
    ("POST", "file_uploads/upload/send"), ("POST", "file_uploads/upload/complete"),
    ("PATCH", "blocks/block/children"),
])
@pytest.mark.parametrize("failure", [requests.Timeout("response lost"), raw_response(503), raw_response(529, headers={"Retry-After": "9"})])
def test_raw_writes_never_repeat_ambiguous_result(client, method, path, failure):
    client._session.request.side_effect = [failure, raw_response(200)]
    with pytest.raises(module.NotionUnknownResultError, match="結果不明"):
        client.raw_api(method, path, json_body={})
    assert client._session.request.call_count == 1
    module.time.sleep.assert_not_called()


@pytest.mark.parametrize("status", [429])
def test_raw_creation_rate_limits_keep_retry_after(client, status):
    client._session.request.side_effect = [
        raw_response(status, headers={"Retry-After": "9"}), raw_response(200),
    ]
    assert client.raw_api("POST", "file_uploads")["id"] == "result"
    assert client._session.request.call_count == 2
    module.time.sleep.assert_called_once_with(9.0)


@pytest.mark.parametrize("method,path", [
    ("GET", "pages/page"), ("POST", "search"),
    ("POST", "databases/db/query"), ("POST", "/data_sources/source/query/"),
])
@pytest.mark.parametrize("status", [503, 529])
def test_raw_reads_including_post_recover(client, method, path, status):
    terminal = {"id": "result", "results": [], "has_more": False, "next_cursor": None}
    client._session.request.side_effect = [
        requests.Timeout("timeout"), raw_response(status, headers={"Retry-After": "3"}), raw_response(200, terminal),
    ]
    assert client.raw_api(method, path)["id"] == "result"
    assert client._session.request.call_count == 3
    module.time.sleep.assert_any_call(3.0)


def test_rate_limit_then_unknown_creation_result_does_not_send_third_request(client):
    calls = sdk_responses(client, [
        (429, {"code": "rate_limited", "message": "wait"}, {}),
        httpx.ReadTimeout("accepted but response lost"),
        (200, {"id": "duplicate"}, {}),
    ])
    with pytest.raises(module.NotionRequestError, match="結果不明"):
        CREATES[0](client)
    assert len(calls) == 2


def test_api_validation_error_keeps_original_type_without_retry(client):
    from notion_client.errors import APIResponseError

    calls = sdk_responses(client, [
        (400, {"code": "validation_error", "message": "invalid"}, {}),
    ])
    with pytest.raises(APIResponseError):
        CREATES[0](client)
    assert len(calls) == 1


def test_dry_run_creation_still_records_without_network(dry_client):
    for operation in CREATES:
        assert operation(dry_client)["id"].startswith("dry-run-")
    assert dry_client.raw_api("POST", "file_uploads")["id"].startswith("dry-run-")
    assert len(dry_client.ops) == 4


def test_archive_page_sends_archived_flag_only(client):
    """archive は復元可能な削除（archived=true）だけを送り、プロパティは触らない (#13)。"""
    calls = sdk_responses(client, [(200, {"id": "page", "archived": True}, {})])
    client.archive_page("page")
    assert len(calls) == 1
    assert calls[0].method == "PATCH"
    assert json.loads(calls[0].content) == {"archived": True}


def test_dry_run_archive_is_recorded_without_network(dry_client):
    dry_client.archive_page("page")
    assert [(op.op, op.payload) for op in dry_client.ops] == [
        ("archive_page", {"page_id": "page"})
    ]


_DOWNLOAD_DIAG = (
    "[INC-20261105-kabulab_tool_cloudflare-tdnet-notion-attach-verify] "
    "download_file RequestException "
)


def _download_diag_lines(caplog) -> list[str]:
    return [
        record.getMessage()
        for record in caplog.records
        if record.levelname == "WARNING" and record.getMessage().startswith(_DOWNLOAD_DIAG)
    ]


@pytest.mark.parametrize("status", [200, 302, 403])
def test_hosted_readback_is_uncredentialed_and_final_answers_are_not_retried(client, monkeypatch, status, caplog):
    from types import SimpleNamespace

    get = Mock(return_value=SimpleNamespace(status_code=status, content=b"whole-file-protocol"))
    monkeypatch.setattr(module.requests, "get", get)
    with caplog.at_level(logging.WARNING):
        if status == 200:
            assert (
                client.download_file("https://files.example/attachment")
                == b"whole-file-protocol"
            )
        else:
            with pytest.raises(module.NotionRequestError, match=f"HTTP {status}"):
                client.download_file("https://files.example/attachment")
    get.assert_called_once_with("https://files.example/attachment", timeout=120,
                                allow_redirects=False)
    assert _download_diag_lines(caplog) == []


@pytest.fixture
def readback_waits(monkeypatch):
    waits: list[float] = []
    monkeypatch.setattr(module.time, "sleep", waits.append)
    return waits


@pytest.mark.parametrize("failure", [
    503, 429, requests.ConnectionError("reset"), requests.Timeout("slow"),
    requests.exceptions.ChunkedEncodingError("cut"),
])
@pytest.mark.parametrize("max_bytes", [None, 20])
def test_hosted_readback_rereads_the_whole_file_after_a_transient_failure(
    client, monkeypatch, readback_waits, failure, max_bytes
):
    from types import SimpleNamespace

    def response(status, content):
        return SimpleNamespace(status_code=status, content=content, headers={}, close=lambda: None,
                               iter_content=lambda **kw: iter([content]))

    first = response(failure, b"error page") if isinstance(failure, int) else failure
    get = Mock(side_effect=[first, response(200, b"whole-file-protocol")])
    monkeypatch.setattr(module.requests, "get", get)
    url = "https://files.example/attachment"
    assert client.download_file(url, max_bytes=max_bytes) == b"whole-file-protocol"
    assert [call.args for call in get.call_args_list] == [(url,), (url,)]
    assert readback_waits == [1.0]


def test_hosted_readback_cut_in_the_middle_does_not_join_two_reads(client, monkeypatch, readback_waits):
    from types import SimpleNamespace

    def cut(**kw):
        yield b"whole-"
        raise requests.exceptions.ChunkedEncodingError("cut")

    closed = []
    get = Mock(side_effect=[
        SimpleNamespace(status_code=200, headers={}, iter_content=cut, close=lambda: closed.append("cut")),
        SimpleNamespace(status_code=200, headers={}, iter_content=lambda **kw: iter([b"whole-file-protocol"]),
                        close=lambda: closed.append("whole")),
    ])
    monkeypatch.setattr(module.requests, "get", get)
    assert client.download_file("https://files.example/attachment", max_bytes=20) == b"whole-file-protocol"
    assert closed == ["cut", "whole"] and readback_waits == [1.0]


def test_hosted_readback_waits_as_told_and_stops_after_the_last_attempt(client, monkeypatch, readback_waits):
    from types import SimpleNamespace

    get = Mock(return_value=SimpleNamespace(status_code=503, headers={"Retry-After": "7"}))
    monkeypatch.setattr(module.requests, "get", get)
    with pytest.raises(module.NotionRequestError, match="HTTP 503"):
        client.download_file("https://files.example/attachment")
    assert get.call_count == module.DOWNLOAD_ATTEMPTS
    assert readback_waits == [7.0] * (module.DOWNLOAD_ATTEMPTS - 1)


def test_hosted_readback_checks_the_deadline_before_each_reread(client, monkeypatch, readback_waits):
    from types import SimpleNamespace

    from jp_stock_pipeline.request_guard import RequestNotStartedError, request_guard

    def guard():
        if readback_waits:
            raise RequestNotStartedError("scheduled_request_not_started")

    get = Mock(return_value=SimpleNamespace(status_code=503, headers={}))
    monkeypatch.setattr(module.requests, "get", get)
    with request_guard(guard), pytest.raises(RequestNotStartedError):
        client.download_file("https://files.example/attachment")
    assert get.call_count == 1


def test_hosted_unknown_readback_stops_without_leaking_the_signed_url(client, monkeypatch, caplog, readback_waits):
    import traceback

    url = "https://files.example/attachment?X-Amz-Signature=downloadargsecret"
    get = Mock(side_effect=requests.Timeout(
        "read failed https://files.example/attachment?X-Amz-Signature=private%20signed"
        "&token=rawquerysecret Token=casesecret X-AMZ-Security-Token=uppersecret"
        ' Authorization="private signed" Authorization: Bearer headersecret'
    ))
    monkeypatch.setattr(module.requests, "get", get)
    with caplog.at_level(logging.WARNING):
        with pytest.raises(module.NotionRequestError, match="結果不明") as failure:
            client.download_file(url)
    assert "private signed" not in str(failure.value)
    assert "private signed" not in "".join(traceback.format_exception(failure.value))
    assert failure.value.__cause__ is None
    assert failure.value.__suppress_context__ is True
    assert get.call_count == module.DOWNLOAD_ATTEMPTS
    assert all(call.args == (url,) and call.kwargs == {"timeout": 120, "allow_redirects": False}
               for call in get.call_args_list)
    assert not any("downloadargsecret" in record.getMessage() or "private signed" in record.getMessage()
                   for record in caplog.records)
    lines = _download_diag_lines(caplog)
    assert len(lines) == module.DOWNLOAD_ATTEMPTS
    message = lines[0]
    assert "type=Timeout" in message
    assert "status=none" in message
    elapsed = message.split("elapsed_ms=", 1)[1].split(" ", 1)[0]
    assert elapsed.isdigit()
    msg = message.split("msg=", 1)[1]
    assert len(msg) <= 200
    assert "<url>" in msg
    for secret in (
        "https://files.example/attachment",
        "private signed",
        "private%20signed",
        "rawquerysecret",
        "downloadargsecret",
        "headersecret",
        "casesecret",
        "uppersecret",
        "X-Amz-Signature=downloadargsecret",
    ):
        assert secret not in message
    assert "Token=<redacted>" in message
    assert "X-AMZ-Security-Token=<redacted>" in message
    assert "Authorization=<redacted>" in message
    assert "Authorization: <redacted>" in message


def test_hosted_http_error_readback_logs_status_and_is_not_retried(client, monkeypatch, caplog):
    import traceback

    url = "https://files.example/attachment?token=downloadargsecret"
    err = requests.HTTPError(
        "https://files.example/attachment?Signature=rawquerysecret"
        ' Authorization="private signed"',
        response=Mock(status_code=403),
    )
    get = Mock(side_effect=err)
    monkeypatch.setattr(module.requests, "get", get)
    with caplog.at_level(logging.WARNING):
        with pytest.raises(module.NotionRequestError, match="結果不明") as failure:
            client.download_file(url)
    assert "private signed" not in str(failure.value)
    assert "private signed" not in "".join(traceback.format_exception(failure.value))
    assert "HTTP 403" not in str(failure.value)
    assert failure.value.__cause__ is None
    assert failure.value.__suppress_context__ is True
    assert get.call_count == 1
    get.assert_called_once_with(url, timeout=120, allow_redirects=False)
    lines = _download_diag_lines(caplog)
    assert len(lines) == 1
    message = lines[0]
    assert "type=HTTPError" in message
    assert "status=403" in message
    assert "status=none" not in message
    elapsed = message.split("elapsed_ms=", 1)[1].split(" ", 1)[0]
    assert elapsed.isdigit()
    for secret in (
        "https://files.example/attachment",
        "private signed",
        "rawquerysecret",
        "downloadargsecret",
    ):
        assert secret not in message
    assert "<url>" in message
    assert "Authorization=<redacted>" in message


@pytest.mark.parametrize("length,chunks,accepted", [
    ("19", [b"whole-file-protocol"], True),
    ("21", [], False),
    (None, [b"whole-file-protocol", b"more"], False),
])
def test_hosted_readback_optional_size_cap_is_streamed_once_and_closed(client, monkeypatch, length, chunks, accepted):
    from types import SimpleNamespace

    closed = []
    response = SimpleNamespace(status_code=200, headers={} if length is None else {"Content-Length": length},
                               iter_content=lambda **kw: iter(chunks), close=lambda: closed.append(True))
    get = Mock(return_value=response)
    monkeypatch.setattr(module.requests, "get", get)
    if accepted:
        assert client.download_file("https://files.example/attachment", max_bytes=20) == b"whole-file-protocol"
    else:
        with pytest.raises(module.NotionConfigError, match="サイズ上限"):
            client.download_file("https://files.example/attachment", max_bytes=20)
    assert closed == [True]
    get.assert_called_once_with("https://files.example/attachment", timeout=120, allow_redirects=False, stream=True)


class TestPostJsonErrorDetail:
    """4xx の応答本文を握り潰さない。どの権限が足りないかは本文にしか無い。"""

    def test_body_is_included_in_the_error(self, monkeypatch):
        import requests

        from jp_stock_pipeline import http

        class _Resp:
            status_code = 403
            text = '{"success":false,"errors":[{"code":7403,"message":"Unauthorized"}]}'

        monkeypatch.setattr(
            requests.Session, "post", lambda self, url, **kw: _Resp()
        )
        with pytest.raises(http.FetchError, match="7403"):
            http.post_json("https://example/api", json_body={})

    def test_unreadable_body_does_not_mask_the_status(self, monkeypatch):
        import requests

        from jp_stock_pipeline import http

        class _Resp:
            status_code = 500

            @property
            def text(self):
                raise RuntimeError("decode failed")

        monkeypatch.setattr(
            requests.Session, "post", lambda self, url, **kw: _Resp()
        )
        with pytest.raises(http.FetchError, match="HTTP 500"):
            http.post_json("https://example/api", json_body={})

class TestQueryTruncation:
    """Notion の 10,000 件打ち切りを「全件取れた」と誤認しない (§3-2)。

    上限に達すると has_more が false になるので、素直に読むと欠損に気付けない。
    ⑥エクスポートは全件を1ファイルに固めるため、部分データを完全なデータセットと
    して配ると事実誤認を配ることになる。
    """

    def _client(self, monkeypatch, resp):
        from jp_stock_pipeline.notion.client import NotionClient

        client = NotionClient("tok", rps=1000.0, dry_run=False)

        class _DB:
            def query(self, **kwargs):
                return resp

        class _Inner:
            databases = _DB()

        client._client = _Inner()  # noqa: SLF001
        return client

    def test_incomplete_marker_raises_in_strict_mode(self, monkeypatch):
        from jp_stock_pipeline.notion.client import QueryTruncatedError

        client = self._client(monkeypatch, {
            "results": [{"id": "x"}],
            "has_more": False,
            "next_cursor": None,
            "request_status": {
                "type": "incomplete", "incomplete_reason": "query_result_limit_reached"
            },
        })
        with pytest.raises(QueryTruncatedError, match="打ち切られた"):
            client.query_database("db", strict=True)

    def test_reaching_the_cap_is_detected_without_the_marker(self, monkeypatch):
        """marker欠測の旧応答でも件数上限の保険を維持する。"""
        from jp_stock_pipeline.notion.client import QUERY_RESULT_LIMIT, QueryTruncatedError

        client = self._client(monkeypatch, {
            "results": [{"id": str(i)} for i in range(QUERY_RESULT_LIMIT)],
            "has_more": False,
            "next_cursor": None,
        })
        with pytest.raises(QueryTruncatedError):
            client.query_database("db", page_size=QUERY_RESULT_LIMIT, strict=True)

    def test_non_strict_incomplete_also_raises(self, monkeypatch):
        client = self._client(monkeypatch, {
            "results": [{"id": "x"}],
            "has_more": False,
            "next_cursor": None,
            "request_status": {"type": "incomplete"},
        })
        with pytest.raises(module.QueryTruncatedError, match="打ち切られた"):
            client.query_database("db")

    @pytest.mark.parametrize("marker", [None, {"type": "complete"}])
    def test_natural_cap_rejects_default_full_query(self, monkeypatch, marker):
        response = {"results": [{"id": str(i)} for i in range(module.QUERY_RESULT_LIMIT)],
                    "has_more": False, "next_cursor": None}
        if marker is not None:
            response["request_status"] = marker
        client = self._client(monkeypatch, response)
        with pytest.raises(module.QueryTruncatedError):
            client.query_database("db")

    def test_explicit_partial_cap_keeps_non_strict_contract(self, monkeypatch, caplog):
        response = {"results": [{"id": str(i)} for i in range(module.QUERY_RESULT_LIMIT)],
                    "has_more": True, "next_cursor": "c2"}
        client = self._client(monkeypatch, response)
        with caplog.at_level("WARNING"):
            assert len(client.query_database("db", max_pages=1)) == module.QUERY_RESULT_LIMIT
        with pytest.raises(module.QueryTruncatedError):
            client.query_database("db", max_pages=1, strict=True)

    @pytest.mark.parametrize("marker", [None, {"type": "complete"}])
    def test_normal_result_neither_warns_nor_raises(self, monkeypatch, caplog, marker):
        response = {"results": [{"id": "x"}], "has_more": False, "next_cursor": None}
        if marker is not None:
            response["request_status"] = marker
        client = self._client(monkeypatch, response)
        with caplog.at_level("WARNING"):
            rows = client.query_database("db", strict=True)
        assert len(rows) == 1
        assert not [r for r in caplog.records if "打ち切られた" in r.message]


def test_list_page_property_items_follows_cursor(client):
    """relation が 25 件を超えるページは、プロパティ取得 API を next_cursor で最後まで読む。"""
    first = {"object": "list", "has_more": True, "next_cursor": "c2",
             "results": [{"object": "property_item", "type": "relation", "relation": {"id": "a"}}]}
    second = {"object": "list", "has_more": False, "next_cursor": None,
              "results": [{"object": "property_item", "type": "relation", "relation": {"id": "b"}}]}
    calls = sdk_responses(client, [(200, first, {}), (200, second, {})])
    items = client.list_page_property_items("page-1", "prop%3A1")
    assert [i["relation"]["id"] for i in items] == ["a", "b"]
    assert len(calls) == 2
    assert calls[0].method == "GET" and "/pages/page-1/properties/" in str(calls[0].url)
    assert "start_cursor=c2" in str(calls[1].url)


@pytest.mark.parametrize("projection", [None, ["code", "master%3A1"]])
def test_database_projection_is_optional_and_carried_over_pagination(client, projection):
    calls = sdk_responses(client, [
        (200, {"results": [{"id": "a"}], "has_more": True, "next_cursor": "next"}, {}),
        (200, {"results": [{"id": "b"}], "has_more": False, "next_cursor": None}, {}),
    ])
    assert len(client.query_database("db", filter_properties=projection, strict=True)) == 2
    for call in calls:
        assert call.url.params.get_list("filter_properties") == (projection or [])
        assert "filter_properties" not in json.loads(call.content)


LIST_OPS = [
    lambda c: c.query_database("db"),
    lambda c: c.list_page_property_items("page", "prop"),
    lambda c: c.list_child_blocks("block"),
]

def test_actual_native_incomplete_terminal_metadata_stops_default_query(client):
    # TSと同じ実native envelope投影。行本文/署名URLを保持しない技術metadataだけ。
    fixture = Path(__file__).resolve().parents[2] / "src/shared/notion-archive/fixtures/query-result-limit-metadata.json"
    envelope = json.loads(fixture.read_text())["envelope"]
    calls = sdk_responses(client, [(200, {**envelope, "results": []}, {})])
    with pytest.raises(module.QueryTruncatedError):
        client.query_database("db")
    assert len(calls) == 1
    module.time.sleep.assert_not_called()


@pytest.mark.parametrize("operation", LIST_OPS, ids=["query", "property", "blocks"])
def test_known_incomplete_first_page_stops_all_read_lists(client, operation):
    body = {"object": "list", "results": [], "has_more": True, "next_cursor": "c2",
            "request_status": {"type": "incomplete", "incomplete_reason": "query_result_limit_reached"}}
    calls = sdk_responses(client, [(200, body, {})])
    with pytest.raises(module.QueryTruncatedError):
        operation(client)
    assert len(calls) == 1
    module.time.sleep.assert_not_called()


@pytest.mark.parametrize("status", [None, [], "complete", {}, {"type": "unknown"},
    {"type": "incomplete", "incomplete_reason": "unknown"},
    {"type": "complete", "incomplete_reason": "query_result_limit_reached"},
    {"type": "complete", "incomplete_reason": None}, {"type": "complete", "unknown": True}])
def test_malformed_request_status_does_not_retry(client, status):
    calls = sdk_responses(client, [(200, {"object": "list", "results": [], "has_more": False,
                                        "next_cursor": None, "request_status": status}, {})])
    with pytest.raises(module.NotionConfigError, match="request_status"):
        client.query_database("db")
    assert len(calls) == 1
    module.time.sleep.assert_not_called()


def test_raw_and_scalar_request_status_use_same_guard(client):
    body = {"object": "property_item", "id": "p", "type": "number", "number": 5,
            "request_status": {"type": "incomplete"}}
    calls = sdk_responses(client, [(200, body, {})])
    with pytest.raises(module.QueryTruncatedError):
        client.list_page_property_items("page", "prop")
    assert len(calls) == 1
    client._session.request.return_value = raw_response(200, body)
    client._session.request.side_effect = None
    with pytest.raises(module.QueryTruncatedError):
        client.raw_api("GET", "/pages/page/properties/prop")
    assert client._session.request.call_count == 1
    module.time.sleep.assert_not_called()


MALFORMED_ENVELOPES = [
    ("non-dict", ["not", "a", "dict"]),
    ("missing-results", {"has_more": False, "next_cursor": None}),
    ("results-non-list", {"results": {}, "has_more": False, "next_cursor": None}),
    ("missing-has-more", {"results": [], "next_cursor": None}),
    ("has-more-int", {"results": [], "has_more": 1, "next_cursor": "c"}),
    ("has-more-str", {"results": [], "has_more": "true", "next_cursor": None}),
    ("missing-cursor", {"results": [], "has_more": False}),
    ("cursor-int", {"results": [], "has_more": True, "next_cursor": 123}),
    ("true-none-cursor", {"results": [], "has_more": True, "next_cursor": None}),
    ("true-blank-cursor", {"results": [], "has_more": True, "next_cursor": "  "}),
    ("false-str-cursor", {"results": [], "has_more": False, "next_cursor": "c"}),
    ("object-page", {"object": "page", "results": [], "has_more": False, "next_cursor": None}),
    ("scalar-missing-type", {"object": "property_item", "id": "x"}),
]


@pytest.mark.parametrize("operation", LIST_OPS, ids=["query", "property", "blocks"])
@pytest.mark.parametrize("case,body", MALFORMED_ENVELOPES, ids=[m[0] for m in MALFORMED_ENVELOPES])
def test_malformed_list_envelope_stops_after_single_fetch(client, operation, case, body):
    """壊れた envelope は 1 fetch で即 STOP。再試行も追加 GET もしない。"""
    calls = sdk_responses(client, [(200, body, {})])
    with pytest.raises(module.NotionConfigError, match="再試行しません"):
        operation(client)
    assert len(calls) == 1
    module.time.sleep.assert_not_called()


def _list_page(results, has_more, next_cursor):
    return {"object": "list", "results": results, "has_more": has_more, "next_cursor": next_cursor}


@pytest.mark.parametrize("operation", LIST_OPS, ids=["query", "property", "blocks"])
@pytest.mark.parametrize("cursors,n_calls", [(["A", "A"], 2), (["A", "B", "A"], 3)],
                                        ids=["same", "aba"])
def test_repeated_cursor_stops_before_extra_get(client, operation, cursors, n_calls):
    """same/A→B→A は追加 GET 前に止める。無限ページネーションにしない。"""
    pages = [
        _list_page([{"id": f"r{i}"}], True, cur) for i, cur in enumerate(cursors)
    ]
    pages.append(_list_page([{"id": "never"}], False, None))
    calls = sdk_responses(client, [(200, p, {}) for p in pages])
    with pytest.raises(module.NotionConfigError, match="同一 cursor の再送"):
        operation(client)
    assert len(calls) == n_calls
    module.time.sleep.assert_not_called()


@pytest.mark.parametrize("operation", LIST_OPS, ids=["query", "property", "blocks"])
def test_normal_two_pages_concatenate(client, operation):
    first = _list_page([{"id": "a"}], True, "c2")
    second = _list_page([{"id": "b"}], False, None)
    calls = sdk_responses(client, [(200, first, {}), (200, second, {})])
    assert [r["id"] for r in operation(client)] == ["a", "b"]
    assert len(calls) == 2
    # query は POST body、他は URL に cursor を載せる。
    second_call = str(calls[1].url) + calls[1].content.decode()
    assert "c2" in second_call and "start_cursor" in second_call


def test_query_max_pages_returns_first_page_only(client):
    first = _list_page([{"id": "a"}], True, "c2")
    calls = sdk_responses(client, [(200, first, {})])
    assert client.query_database("db", max_pages=1) == [{"id": "a"}]
    assert len(calls) == 1


def test_scalar_property_item_returns_single_item(client):
    """正規 scalar (object=property_item + type 判別子の union 形) だけ通す。"""
    body = {"object": "property_item", "id": "p", "type": "number", "number": 5}
    calls = sdk_responses(client, [(200, body, {})])
    assert client.list_page_property_items("page", "prop") == [body]
    assert len(calls) == 1


@pytest.mark.parametrize("first_results", [[{"id": "a"}], []], ids=["nonempty", "empty"])
def test_scalar_after_list_pages_is_rejected(client, first_results):
    """pagination begun 後の scalar は初頁の空/非空を問わず拒否する。"""
    calls = sdk_responses(client, [
        (200, _list_page(first_results, True, "c2"), {}),
        (200, {"object": "property_item", "id": "p", "type": "number", "number": 5}, {}),
    ])
    with pytest.raises(module.NotionConfigError, match="list 頁の後に scalar"):
        client.list_page_property_items("page", "prop")
    assert len(calls) == 2


@pytest.mark.parametrize("operation", [
    lambda c: c.query_database("db"),
    lambda c: c.list_child_blocks("block"),
], ids=["query", "blocks"])
def test_query_and_blocks_keep_optional_object_compat(client, operation):
    """query/children は object 欠落の list を受理する (後方互換を保持)。"""
    body = {"results": [{"id": "a"}], "has_more": False, "next_cursor": None}
    calls = sdk_responses(client, [(200, body, {})])
    assert operation(client) == [{"id": "a"}]
    assert len(calls) == 1


def test_property_list_missing_object_is_rejected(client):
    """property endpoint は own object 必須。missing object の list 成功はない。"""
    body = {"results": [{"id": "a"}], "has_more": False, "next_cursor": None}
    calls = sdk_responses(client, [(200, body, {})])
    with pytest.raises(module.NotionConfigError, match="list/property_item ではない"):
        client.list_page_property_items("page", "prop")
    assert len(calls) == 1
    module.time.sleep.assert_not_called()


def test_raw_property_list_missing_object_is_rejected(client):
    body = {"results": [{"id": "a"}], "has_more": False, "next_cursor": None}
    client._session.request.side_effect = [raw_response(200, body), raw_response(200)]
    with pytest.raises(module.NotionConfigError, match="list/property_item ではない"):
        client.raw_api("GET", "pages/page/properties/prop")
    assert client._session.request.call_count == 1
    module.time.sleep.assert_not_called()


def test_config_error_carries_no_id_body_or_cursor_values(client):
    """検証失敗の文面に ID/body/cursor 値を入れない。"""
    body = {"results": [{"id": "secret-page-id"}], "has_more": False,
            "next_cursor": "zz9secretcursor"}
    sdk_responses(client, [(200, body, {})])
    with pytest.raises(module.NotionConfigError) as excinfo:
        client.query_database("db")
    message = str(excinfo.value)
    assert "secret-page-id" not in message
    assert "zz9secretcursor" not in message


def test_sdk_list_decode_failure_is_config_error_without_retry(client):
    """SDK 経路の JSON decode 失敗は ConfigError 化し、retry に入れない。"""
    calls = []

    def send(request):
        calls.append(request)
        return httpx.Response(200, content=b"not json{{{", headers={}, request=request)

    client._client.client.send = send
    with pytest.raises(module.NotionConfigError, match="decode に失敗"):
        client.query_database("db")
    assert len(calls) == 1
    module.time.sleep.assert_not_called()


def _raw_invalid_json():
    response = requests.Response()
    response.status_code = 200
    response._content = b"not json{{{"
    return response


@pytest.mark.parametrize("method,path", [
    ("POST", "search"),
    ("POST", "databases/db/query"),
    ("GET", "blocks/block/children"),
    ("GET", "pages/page/properties/prop"),
])
def test_raw_read_list_decode_failure_never_retries(client, method, path):
    """read-list の raw JSON decode 失敗は即 ConfigError。call 1 回・sleep 0。"""
    client._session.request.side_effect = [_raw_invalid_json(), raw_response(200)]
    with pytest.raises(module.NotionConfigError, match="decode に失敗"):
        client.raw_api(method, path)
    assert client._session.request.call_count == 1
    module.time.sleep.assert_not_called()


@pytest.mark.parametrize("method,path", [
    ("POST", "search"),
    ("POST", "databases/db/query"),
    ("GET", "blocks/block/children"),
])
def test_raw_read_list_envelope_is_validated(client, method, path):
    good = {"object": "list", "results": [{"id": "a"}], "has_more": False, "next_cursor": None}
    client._session.request.side_effect = [raw_response(200, good)]
    assert client.raw_api(method, path)["results"] == [{"id": "a"}]
    bad = {"results": [], "has_more": 1, "next_cursor": "c"}
    client._session.request.side_effect = [raw_response(200, bad), raw_response(200)]
    with pytest.raises(module.NotionConfigError, match="exact bool"):
        client.raw_api(method, path)
    assert client._session.request.call_count == 2


def test_raw_property_scalar_passes_and_arbitrary_object_rejected(client):
    scalar = {"object": "property_item", "id": "p", "type": "checkbox", "checkbox": True}
    client._session.request.side_effect = [raw_response(200, scalar)]
    assert client.raw_api("GET", "pages/page/properties/prop") == scalar
    client._session.request.side_effect = [
        raw_response(200, {"object": "page", "id": "p"}), raw_response(200),
    ]
    with pytest.raises(module.NotionConfigError, match="list/property_item ではない"):
        client.raw_api("GET", "pages/page/properties/prop")
    assert client._session.request.call_count == 2


def test_raw_create_decode_failure_keeps_unknown_no_resend_contract(client):
    """raw 作成の decode 失敗は従来どおり結果不明・再送なし (validation 対象外)。"""
    client._session.request.side_effect = [_raw_invalid_json(), raw_response(200)]
    with pytest.raises(module.NotionRequestError, match="結果不明"):
        client.raw_api("POST", "file_uploads", json_body={})
    assert client._session.request.call_count == 1
    module.time.sleep.assert_not_called()


def test_sdk_create_decode_failure_is_not_retried_nor_validated(client):
    """SDK 作成の成功 shape は validation 対象外。decode 失敗はそのまま送出・再送なし。"""
    calls = []

    def send(request):
        calls.append(request)
        return httpx.Response(200, content=b"not json{{{", headers={}, request=request)

    client._client.client.send = send
    with pytest.raises(json.JSONDecodeError):
        client.create_page(parent={"database_id": "db"}, properties={})
    assert len(calls) == 1
    module.time.sleep.assert_not_called()
