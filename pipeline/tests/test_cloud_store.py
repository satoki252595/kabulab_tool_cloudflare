"""Cloudflare 正本ストアの単体テスト (docs/CF-CANONICAL-DESIGN.md)。

実通信はしない。R2 の後退禁止ガードと immutable キー命名は、破ると
再取得不能なデータ（信用残 2026-06-12〜07-31 は JPX から取り直せない）を
失うため、ここで機械的に固定する。
"""

from __future__ import annotations

from datetime import date

import pytest

from jp_stock_pipeline.config import ConfigError, load_settings
from jp_stock_pipeline.cloud_store import keys
from jp_stock_pipeline.cloud_store.guards import (
    GuardError,
    check_contract_keys,
    check_no_regression,
)

# 公開 Worker が依存する契約キー（削除・改名が禁止）
MARGIN_CONTRACT = {
    "$": ("week",),
    "rows[]": ("code", "sell", "sell_chg", "buy", "buy_chg"),
}


@pytest.mark.parametrize("canonical,legacy,field", [
    ("CLOUDFLARE_ACCOUNT_ID", "CF_ACCOUNT_ID", "cf_account_id"),
    ("CLOUDFLARE_API_TOKEN", "CF_API_TOKEN", "cf_api_token"),
    ("D1_DATABASE_ID", "CF_D1_DATABASE_ID", "d1_database_id"),
])
@pytest.mark.parametrize("canonical_value,legacy_value,expected", [
    pytest.param(" declared-shared-value ", None, "declared-shared-value", id="canonical"),
    pytest.param(None, " declared-shared-value ", "declared-shared-value", id="legacy"),
    pytest.param(" declared-shared-value ", "declared-shared-value", "declared-shared-value", id="same"),
    pytest.param("DECLARED_CANONICAL_SECRET", "DECLARED_LEGACY_SECRET", ConfigError, id="conflict"),
    pytest.param(None, None, None, id="missing"),
    pytest.param("", "", None, id="empty"),
    pytest.param(" \t", "  ", None, id="blank"),
    pytest.param("  ", "declared-shared-value", "declared-shared-value", id="canonical-blank"),
    pytest.param("declared-shared-value", "  ", "declared-shared-value", id="legacy-blank"),
])
def test_cloud_environment_aliases(tmp_path, canonical, legacy, field,
                                  canonical_value, legacy_value, expected):
    env = {"NOTION_DB_IDS_FILE": str(tmp_path / "absent-db-ids.json"),
           "CF_ACCOUNT_ID": "declared-account", "CF_API_TOKEN": "declared-token",
           "CF_D1_DATABASE_ID": "declared-db", "R2_ACCESS_KEY_ID": "declared-r2-access",
           "R2_SECRET_ACCESS_KEY": "declared-r2-secret",
           "PCLOUD_API_HOST": "declared-pcloud-host", "PCLOUD_ACCESS_TOKEN": "declared-pcloud-token"}
    env.pop(legacy)
    for key, value in ((canonical, canonical_value), (legacy, legacy_value)):
        if value is not None:
            env[key] = value
    before = dict(env)
    if expected is ConfigError:
        with pytest.raises(ConfigError) as caught:
            load_settings(env=env)
        assert canonical in str(caught.value) and legacy in str(caught.value)
        assert canonical_value not in str(caught.value) and legacy_value not in str(caught.value)
    else:
        settings = load_settings(env=env).cloud_store
        assert getattr(settings, field) == expected
        if expected is None:
            with pytest.raises(ConfigError, match=legacy):
                settings.require_complete()
        else:
            settings.require_complete()
    assert env == before


class TestKeys:
    def test_raw_key_includes_doc_id_and_sha(self):
        key = keys.raw_key(
            source="EDINET", datatype="PDF", scope="8306",
            data_date=date(2024, 7, 29),
            sha256="a" * 64, ext=".pdf", doc_id="S100ABCD",
        )
        assert key == "raw/edinet/pdf/2024/2024-07-29/8306/S100ABCD/aaaaaaaaaaaaaaaa.pdf"

    def test_same_scope_and_date_but_different_doc_id_never_collide(self):
        """(scope, date) では一意にならない実測事例の再発防止。

        edinet_pdf_8306_20240729 には 250 個の別内容原本が存在した。
        """
        common = dict(
            source="edinet", datatype="pdf", scope="8306",
            data_date=date(2024, 7, 29), ext="pdf",
        )
        a = keys.raw_key(sha256="1" * 64, doc_id="S100AAAA", **common)
        b = keys.raw_key(sha256="2" * 64, doc_id="S100BBBB", **common)
        assert a != b

    def test_doc_id_absent_falls_back_without_breaking_key(self):
        key = keys.raw_key(
            source="edinet", datatype="documents_list", scope="ALL",
            data_date=date(2026, 9, 10), sha256="f" * 64, ext="json",
        )
        assert "/_/" in key  # 一覧は文書単位でないので fallback

    def test_raw_key_requires_sha256(self):
        with pytest.raises(ValueError):
            keys.raw_key(
                source="edinet", datatype="pdf", scope="8306",
                data_date=date(2024, 7, 29), sha256="", ext="pdf",
            )

    def test_derived_key_mirrors_raw_key(self):
        raw = keys.raw_key(
            source="edinet", datatype="xbrl", scope="7203",
            data_date=date(2026, 6, 30), sha256="b" * 64, ext="zip", doc_id="S100XU9L",
        )
        assert keys.derived_key(raw, suffix="csv") == (
            "derived/edinet/xbrl/2026/2026-06-30/7203/S100XU9L/bbbbbbbbbbbbbbbb.csv"
        )

    def test_derived_key_rejects_non_raw(self):
        with pytest.raises(ValueError):
            keys.derived_key("supply/7203.json", suffix="csv")

    def test_margin_key_matches_existing_layout(self):
        """既存 10 週と同じ形。変えると公開 Worker が読めなくなる。"""
        assert keys.margin_key(date(2026, 6, 12)) == "margin/2026-06-12.json"


class TestNoRegressionGuard:
    def test_new_object_is_allowed(self):
        check_no_regression(None, {"writer": "w", "bars": []}, writer="w")

    def test_shrinking_array_is_rejected(self):
        old = {"writer": "w", "bars": [{"date": "2026-01-01"}, {"date": "2026-01-02"}]}
        new = {"writer": "w", "bars": [{"date": "2026-01-01"}]}
        with pytest.raises(GuardError, match="ガード2違反"):
            check_no_regression(old, new, writer="w")

    def test_weeks_json_cannot_be_emptied(self):
        """margin/weeks.json は公開 Worker の信用残 API の唯一の入口。

        空配列で上書きすると R2 上にオブジェクトが残っていても画面上は
        データが消えたのと同じになる。既存 10 週は再取得不能。
        """
        old = ["2026-06-12", "2026-06-19", "2026-07-31"]
        with pytest.raises(GuardError, match="ガード2違反"):
            check_no_regression(old, [], writer="w", require_writer=False)

    def test_same_length_but_swapped_elements_is_rejected(self):
        old = ["2026-06-12", "2026-06-19"]
        new = ["2026-08-07", "2026-08-14"]
        with pytest.raises(GuardError, match="ガード3違反"):
            check_no_regression(old, new, writer="w", require_writer=False)

    def test_appending_is_allowed(self):
        old = ["2026-06-12", "2026-06-19"]
        new = ["2026-06-12", "2026-06-19", "2026-08-07"]
        check_no_regression(old, new, writer="w", require_writer=False)

    def test_nested_series_array_is_guarded(self):
        """supply/{code}.json の series.* のようなネストした配列も対象。"""
        old = {"writer": "w", "series": {"jsf_zandaka": [{"d": "2026-09-01"}]}}
        new = {"writer": "w", "series": {"jsf_zandaka": []}}
        with pytest.raises(GuardError, match="series.jsf_zandaka"):
            check_no_regression(old, new, writer="w")

    def test_foreign_writer_on_existing_object_is_rejected(self):
        """R2 の 429 はキーが分散する経路では出ないので payload で検知する。"""
        old = {"writer": "kabulab-cf", "bars": []}
        new = {"writer": "stockStock", "bars": []}
        with pytest.raises(GuardError, match="ガード5違反"):
            check_no_regression(old, new, writer="stockStock")

    def test_payload_writer_must_match_self(self):
        with pytest.raises(GuardError, match="ガード5違反"):
            check_no_regression(None, {"writer": "other"}, writer="stockStock")

    def test_first_date_must_not_regress(self):
        old = {"writer": "w", "first_date": "2016-01-04", "bars": []}
        new = {"writer": "w", "first_date": "2026-01-04", "bars": []}
        with pytest.raises(GuardError, match="ガード4違反"):
            check_no_regression(old, new, writer="w")


class TestContractKeys:
    def test_margin_contract_passes(self):
        payload = {
            "week": "2026-09-04",
            "rows": [{"code": "1301", "sell": 1, "sell_chg": 0, "buy": 2, "buy_chg": 0}],
        }
        check_contract_keys(payload, MARGIN_CONTRACT)

    def test_missing_top_level_key_is_rejected(self):
        with pytest.raises(GuardError, match="トップレベル"):
            check_contract_keys({"rows": []}, MARGIN_CONTRACT)

    def test_missing_row_key_is_rejected(self):
        payload = {"week": "2026-09-04", "rows": [{"code": "1301", "sell": 1}]}
        with pytest.raises(GuardError, match=r"rows\[0\]"):
            check_contract_keys(payload, MARGIN_CONTRACT)


class TestR2StoreHasNoDelete:
    def test_delete_object_is_intentionally_absent(self):
        """delete_object を実装しないのは設計判断であり実装漏れではない。

        既存 10 週 (2026-06-12〜、うち 07-03・07-10 は恒久欠測) を物理的に
        消せなくするためのガード。復活させるならユーザー判断を先に仰ぐこと。
        """
        from jp_stock_pipeline.cloud_store.r2 import R2Store

        assert not hasattr(R2Store, "delete_object")
        assert not hasattr(R2Store, "delete")


class _FakeS3:
    """boto3 S3 クライアントの最小スタブ（実通信なし）。"""

    def __init__(self, objects: dict[str, bytes] | None = None, *, get_error=None):
        self.objects = dict(objects or {})
        self.get_error = get_error
        self.puts: list[tuple[str, bytes]] = []

    def get_object(self, *, Bucket, Key):  # noqa: N803 - boto3 の引数名に合わせる
        if self.get_error is not None:
            raise self.get_error
        if Key not in self.objects:
            raise _make_client_error("NoSuchKey", 404)
        import io

        return {"Body": io.BytesIO(self.objects[Key])}

    def put_object(self, *, Bucket, Key, Body, ContentType):  # noqa: N803
        self.objects[Key] = Body
        self.puts.append((Key, Body))

    def head_object(self, *, Bucket, Key):  # noqa: N803
        if Key not in self.objects:
            raise _make_client_error("404", 404)
        return {}


def _make_client_error(code: str, status: int) -> Exception:
    exc = Exception(f"{code}")
    exc.response = {"Error": {"Code": code}, "ResponseMetadata": {"HTTPStatusCode": status}}
    return exc


def _store(fake: _FakeS3, bucket: str = "jp-stock-raw", writer: str = "stockStock"):
    from jp_stock_pipeline.cloud_store.r2 import R2Store
    from jp_stock_pipeline.config import CloudStoreSettings

    store = R2Store(CloudStoreSettings(), bucket, writer=writer)
    store._s3 = fake  # noqa: SLF001 - テスト用に差し込む
    return store


class TestR2Store:
    def test_control_get_keeps_exact_bytes_and_etag_in_one_response(self):
        import io
        body = b'{ "status" : "pending" }\n'
        calls = []
        fake = _FakeS3()
        fake.get_object = lambda **kwargs: calls.append(kwargs) or {"Body": io.BytesIO(body), "ETag": '"old"'}
        value, raw, etag = _store(fake).get_json_with_etag("control", max_bytes=len(body))
        assert value == {"status": "pending"} and raw == body and etag == '"old"'
        assert len(calls) == 1

    @pytest.mark.parametrize("body,etag,limit", [(b"{}", None, 2), (b"[]", '"old"', 2),
                                               (b"not-json", '"old"', 8), (b"{} ", '"old"', 2)])
    def test_control_get_incomplete_is_not_absent(self, body, etag, limit):
        import io
        from jp_stock_pipeline.cloud_store.r2 import R2Error
        fake = _FakeS3()
        fake.get_object = lambda **kwargs: {"Body": io.BytesIO(body), "ETag": etag}
        with pytest.raises(R2Error, match="reconcile禁止"):
            _store(fake).get_json_with_etag("control", max_bytes=limit)

    def test_conditional_claim_completion_and_locked_sdk_model(self):
        import json
        from botocore.session import Session

        assert {"IfNoneMatch", "IfMatch"} <= set(
            Session().get_service_model("s3").operation_model("PutObject").input_shape.members
        )
        calls = []
        fake = _FakeS3()
        def conditional(**kwargs):
            calls.append(kwargs)
            return {"ETag": '"opaque-claim-etag"'}
        fake.put_object = conditional
        store = _store(fake)
        etag = store.put_json_conditional("financial-page-operation", {"status": "pending"})
        store.put_json_conditional("financial-page-operation", {"status": "completed"}, etag=etag)
        assert calls[0]["IfNoneMatch"] == "*" and "IfMatch" not in calls[0]
        assert calls[1]["IfMatch"] == etag and "IfNoneMatch" not in calls[1]
        assert json.loads(calls[0]["Body"]) == {"status": "pending"}

    @pytest.mark.parametrize("fault", ["412", "unknown", "no-etag"])
    def test_conditional_failure_never_reclaims(self, fault):
        from jp_stock_pipeline.cloud_store.r2 import R2Error

        fake, calls = _FakeS3(), []
        def conditional(**kwargs):
            calls.append(kwargs)
            if fault != "no-etag":
                raise _make_client_error(fault, 412 if fault == "412" else 500)
            return {}
        fake.put_object = conditional
        with pytest.raises(R2Error, match="do not retry"):
            _store(fake).put_json_conditional("financial-page-operation", {"status": "pending"})
        assert len(calls) == 1

    def test_put_json_guarded_creates_new_object(self):
        import json

        fake = _FakeS3()
        _store(fake).put_json_guarded("margin/weeks.json", {"weeks": ["2026-06-12"]})
        assert len(fake.puts) == 1
        written = json.loads(fake.puts[0][1])
        assert written["weeks"] == ["2026-06-12"]
        assert written["writer"] == "stockStock"  # 自動付与される

    def test_put_json_guarded_refuses_to_shrink(self):
        import json

        from jp_stock_pipeline.cloud_store.r2 import R2Store  # noqa: F401

        existing = json.dumps(
            {"writer": "stockStock", "weeks": ["2026-06-12", "2026-06-19"]}
        ).encode()
        fake = _FakeS3({"margin/weeks.json": existing})
        with pytest.raises(GuardError):
            _store(fake).put_json_guarded("margin/weeks.json", {"weeks": ["2026-06-12"]})
        assert fake.puts == []  # PUT していない

    def test_get_failure_other_than_404_is_not_treated_as_absent(self):
        """ガード1: 「取れなかった」を「無かった」に潰すとガードが無力化する。"""
        from jp_stock_pipeline.cloud_store.r2 import R2Error

        fake = _FakeS3(get_error=_make_client_error("InternalError", 500))
        with pytest.raises(R2Error):
            _store(fake).put_json_guarded("margin/weeks.json", {"weeks": []})
        assert fake.puts == []

    def test_get_bytes_returns_raw_and_none_on_404(self):
        """原本読み戻し用。404 は None、500 は R2Error (不在に潰さない)。"""
        from jp_stock_pipeline.cloud_store.r2 import R2Error

        fake = _FakeS3({"raw/x.zip": b"PK\x03\x04zip-bytes"})
        assert _store(fake).get_bytes("raw/x.zip") == b"PK\x03\x04zip-bytes"
        assert _store(fake).get_bytes("raw/missing.zip") is None
        failing = _FakeS3(get_error=_make_client_error("InternalError", 500))
        with pytest.raises(R2Error):
            _store(failing).get_bytes("raw/x.zip")

    def test_exists_is_false_on_404_and_raises_on_other_errors(self):
        from jp_stock_pipeline.cloud_store.r2 import R2Error

        assert _store(_FakeS3()).exists("raw/x") is False
        fake = _FakeS3()
        fake.head_object = lambda **_: (_ for _ in ()).throw(
            _make_client_error("InternalError", 500)
        )
        with pytest.raises(R2Error):
            _store(fake).exists("raw/x")

    def test_list_objects_paginates_and_returns_key_and_last_modified(self):
        from datetime import UTC, datetime

        stamp = datetime(2026, 11, 6, 9, 0, tzinfo=UTC)
        pages = [
            {"Contents": [{"Key": "daily/7203.json", "LastModified": stamp}],
             "IsTruncated": True, "NextContinuationToken": "tok-2"},
            {"Contents": [{"Key": "daily/9983.json", "LastModified": stamp}],
             "IsTruncated": False},
        ]
        calls: list[dict] = []
        fake = _FakeS3()
        fake.list_objects_v2 = lambda **kwargs: calls.append(kwargs) or pages[len(calls) - 1]
        objects = _store(fake, bucket="vwap-data").list_objects("daily/")
        assert objects == [
            {"key": "daily/7203.json", "last_modified": stamp},
            {"key": "daily/9983.json", "last_modified": stamp},
        ]
        assert calls[0].get("ContinuationToken") is None
        assert calls[1]["ContinuationToken"] == "tok-2"
        assert all(c["Prefix"] == "daily/" and c["Bucket"] == "vwap-data" for c in calls)

    def test_list_objects_raises_on_page_error_and_truncated_without_token(self):
        from jp_stock_pipeline.cloud_store.r2 import R2Error

        failing = _FakeS3()
        failing.list_objects_v2 = lambda **_: (_ for _ in ()).throw(
            _make_client_error("InternalError", 500)
        )
        with pytest.raises(R2Error):
            _store(failing).list_objects("daily/")

        truncated = _FakeS3()
        truncated.list_objects_v2 = lambda **_: {"Contents": [], "IsTruncated": True}
        with pytest.raises(R2Error):
            _store(truncated).list_objects("daily/")


class TestD1Store:
    def _store(self, monkeypatch, captured: list, response: dict):
        from jp_stock_pipeline import http
        from jp_stock_pipeline.cloud_store.d1 import D1Store
        from jp_stock_pipeline.config import CloudStoreSettings

        class _Resp:
            def json(self):
                return response

        def fake_post(url, *, json_body, headers, idempotent=False, **kwargs):
            captured.append({"url": url, "body": json_body, "idempotent": idempotent})
            return _Resp()

        monkeypatch.setattr(http, "post_json", fake_post)
        settings = CloudStoreSettings(
            cf_account_id="acct", cf_api_token="tok", d1_database_id="db"
        )
        return D1Store(settings, writer="stockStock")

    def test_success_false_is_an_error_even_on_http_200(self, monkeypatch):
        """Cloudflare API は HTTP 200 でも body の success=false でエラーを返す。"""
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(monkeypatch, captured, {"success": False, "errors": ["boom"]})
        with pytest.raises(D1Error, match="D1 エラー"):
            store.query("SELECT 1")

    def test_query_returns_rows(self, monkeypatch):
        captured: list = []
        store = self._store(
            monkeypatch, captured,
            {"success": True, "result": [{"success": True, "results": [{"code": "7203"}]}]},
        )
        assert store.query("SELECT code FROM t") == [{"code": "7203"}]
        assert captured[0]["idempotent"] is True  # upsert/SELECT のみ通す前提

    def test_bound_param_limit_is_enforced(self, monkeypatch):
        """D1 の 1 リクエストのバインドパラメータ上限は 100。"""
        from jp_stock_pipeline.cloud_store.d1 import MAX_BOUND_PARAMS, D1Error

        captured: list = []
        store = self._store(monkeypatch, captured, {"success": True, "result": [{"success": True, "results": []}]})
        with pytest.raises(D1Error, match="バインドパラメータ上限"):
            store.query("SELECT 1", list(range(MAX_BOUND_PARAMS + 1)))

    def test_bound_limit_boundary_sends(self, monkeypatch):
        """ちょうど 100 は送る。境界の off-by-one を固定する。"""
        from jp_stock_pipeline.cloud_store.d1 import MAX_BOUND_PARAMS

        captured: list = []
        store = self._store(monkeypatch, captured, {"success": True, "result": [{"success": True, "results": []}]})
        assert store.query("SELECT 1", list(range(MAX_BOUND_PARAMS))) == []
        assert len(captured) == 1

    @pytest.mark.parametrize("bad", [
        float("nan"), float("inf"), float("-inf"), True, False,
        {"k": 1}, ["x"], b"x",
    ])
    def test_non_finite_scalar_bind_sends_zero(self, monkeypatch, bad):
        """有限スカラー (None/str/int/有限 float) 以外は送らず弾く。"""
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(monkeypatch, captured, {"success": True, "result": [{"success": True, "results": []}]})
        with pytest.raises(D1Error, match="bind"):
            store.query("SELECT ?", [bad])
        assert captured == []

    @pytest.mark.parametrize("bad", [{"a": 1}, "x", (1, 2), {1, 2}])
    def test_non_list_params_sends_zero(self, monkeypatch, bad):
        """params は list か None。それ以外 (dict/str/tuple…) は送らず弾く。

        形検査なしでは dict→key 列・str→文字列へ素通しし、JSON params の
        形が崩れる。実呼び出しは list のみ。
        """
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(monkeypatch, captured, {"success": True, "result": [{"success": True, "results": []}]})
        with pytest.raises(D1Error, match="list か None"):
            store.query("SELECT ?", bad)
        assert captured == []

    def test_finite_scalar_binds_send(self, monkeypatch):
        captured: list = []
        store = self._store(monkeypatch, captured, {"success": True, "result": [{"success": True, "results": []}]})
        assert store.query("SELECT ?", [None, "s", 1, 0, 1.5, -0.0]) == []
        assert len(captured) == 1

    @pytest.mark.parametrize("response,match", [
        ([], "object でない"),
        ({"success": 1, "result": [{"success": True, "results": []}]}, "D1 エラー"),
        ({"success": "true", "result": [{"success": True, "results": []}]}, "D1 エラー"),
        ({"result": [{"success": True, "results": []}]}, "D1 エラー"),
        ({"success": True}, "1 文の list"),
        ({"success": True, "result": []}, "1 文の list"),
        ({"success": True, "result": [{}, {}]}, "1 文の list"),
        ({"success": True, "result": "x"}, "1 文の list"),
        ({"success": True, "result": [[]]}, "entry が success"),
        ({"success": True, "result": [{"success": False, "results": []}]}, "entry が success"),
        ({"success": True, "result": [{"results": []}]}, "entry が success"),
        ({"success": True, "result": [{"success": True}]}, "results が list"),
        ({"success": True, "result": [{"success": True, "results": {}}]}, "results が list"),
        ({"success": True, "result": [{"success": True, "results": ["x"]}]}, "object でない"),
        ({"success": True, "result": [{"success": True, "results": [None]}]}, "object でない"),
    ])
    def test_malformed_response_is_rejected(self, monkeypatch, response, match):
        """応答の形 (dict・literal True・result exact1・entry・results・行) を
        厳密検査する。不正は例外 (応答後のため送信は 1 回発生する)。"""
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(monkeypatch, captured, response)
        with pytest.raises(D1Error, match=match):
            store.query("SELECT 1")
        assert len(captured) == 1

    def test_empty_results_and_extension_keys_are_accepted(self, monkeypatch):
        """空 results (行なし SELECT・書込空応答) は正常。entry の拡張 key も許す。"""
        captured: list = []
        store = self._store(
            monkeypatch, captured,
            {"success": True, "result": [{"success": True, "results": [], "meta": {}}],
             "errors": [], "messages": []},
        )
        assert store.query("SELECT 1") == []
        assert len(captured) == 1

    def test_upsert_builds_conflict_clause_without_overwriting_pk(self, monkeypatch):
        captured: list = []
        store = self._store(monkeypatch, captured, {"success": True, "result": [{"success": True, "results": []}]})
        written = store.upsert(
            "jss_supply_latest",
            ["code", "data_date", "buy"],
            [["7203", "2026-09-10", 100]],
            conflict=["code"],
        )
        assert written == 1
        sql = captured[0]["body"]["sql"]
        assert "ON CONFLICT (code) DO UPDATE SET" in sql
        assert "data_date = excluded.data_date" in sql
        assert "code = excluded.code" not in sql  # 主キーは自分で上書きしない

    def test_keep_columns_are_written_back_from_the_table_not_excluded(self, monkeypatch):
        """`keep` に挙げた列は再送のたびに excluded.* で上書きしない (overlaps_refactor)。"""
        captured: list = []
        store = self._store(monkeypatch, captured, {"success": True, "result": [{"success": True, "results": []}]})
        store.upsert(
            "jss_raw_files",
            ["sha256", "first_fetched_at", "last_fetched_at"],
            [["a" * 64, 1, 2]],
            conflict=["sha256"],
            keep=["first_fetched_at"],
        )
        sql = captured[0]["body"]["sql"]
        assert "first_fetched_at = jss_raw_files.first_fetched_at" in sql
        assert "first_fetched_at = excluded.first_fetched_at" not in sql
        assert "last_fetched_at = excluded.last_fetched_at" in sql


class TestDatabaseFileSize:
    """容量観測は database API の file_size を読む (行を走査しない)。"""

    def _store(self, monkeypatch, captured: list, response):
        from jp_stock_pipeline import http
        from jp_stock_pipeline.cloud_store.d1 import D1Store
        from jp_stock_pipeline.config import CloudStoreSettings

        class _Resp:
            def json(self):
                if isinstance(response, Exception):
                    raise response
                return response

        def fake_get(url, *, params=None, headers, **kwargs):
            captured.append({"url": url, "headers": headers})
            return _Resp()

        monkeypatch.setattr(http, "fetch", fake_get)
        settings = CloudStoreSettings(
            cf_account_id="acct", cf_api_token="tok", d1_database_id="db"
        )
        return D1Store(settings, writer="stockStock")

    def test_parses_file_size_and_table_count(self, monkeypatch):
        captured: list = []
        store = self._store(
            monkeypatch, captured,
            {"success": True, "result": {"file_size": 871_886_848, "num_tables": 32}},
        )
        assert store.database_file_size() == {"file_size": 871_886_848, "num_tables": 32}
        assert captured[0]["url"].endswith("/d1/database/db")
        assert captured[0]["headers"] == {"Authorization": "Bearer tok"}

    def test_success_false_is_an_error(self, monkeypatch):
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(
            monkeypatch, captured, {"success": False, "errors": ["boom"]}
        )
        with pytest.raises(D1Error, match="D1 容量エラー"):
            store.database_file_size()

    def test_fetch_failure_is_wrapped(self, monkeypatch):
        from jp_stock_pipeline import http
        from jp_stock_pipeline.cloud_store.d1 import D1Error, D1Store
        from jp_stock_pipeline.config import CloudStoreSettings

        def fake_get(url, *, params=None, headers, **kwargs):
            raise http.FetchError("取得失敗: boom")

        monkeypatch.setattr(http, "fetch", fake_get)
        store = D1Store(
            CloudStoreSettings(cf_account_id="a", cf_api_token="t", d1_database_id="d"),
            writer="w",
        )
        with pytest.raises(D1Error, match="D1 容量を取得できない"):
            store.database_file_size()

    def test_non_json_response_is_an_error(self, monkeypatch):
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(monkeypatch, captured, ValueError("no json"))
        with pytest.raises(D1Error, match="JSON でない"):
            store.database_file_size()

    @pytest.mark.parametrize("result", [
        {"num_tables": 32},
        {"file_size": "871886848", "num_tables": 32},
        {"file_size": True, "num_tables": 32},
        {"file_size": -1, "num_tables": 32},
        {"file_size": 10, "num_tables": None},
    ])
    def test_invalid_payload_is_an_error(self, monkeypatch, result):
        """型を外した値を容量として記録しない (推測で埋めない)。"""
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(monkeypatch, captured, {"success": True, "result": result})
        with pytest.raises(D1Error, match="読めない"):
            store.database_file_size()

    @pytest.mark.parametrize("response,match", [
        ([], "object でない"),
        ({"success": 1, "result": {"file_size": 1, "num_tables": 1}}, "D1 容量エラー"),
        ({"success": True, "result": []}, "result が object"),
        ({"success": True, "result": None}, "result が object"),
        ({"success": True}, "result が object"),
    ])
    def test_envelope_is_strict(self, monkeypatch, response, match):
        """dict 応答・literal True・result dict を必須にする (兄弟経路も同格)。"""
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(monkeypatch, captured, response)
        with pytest.raises(D1Error, match=match):
            store.database_file_size()


class TestD1BatchUpsert:
    """複数行を1文にまとめて往復を減らす。

    1行ずつ投げると往復回数が行数と同じになり、jss_supply_latest の 4,755 行で
    約16分かかった（本番実測）。D1 のバインドパラメータ上限 100 から逆算して詰める。
    """

    def _store(self, monkeypatch, captured: list):
        from jp_stock_pipeline import http
        from jp_stock_pipeline.cloud_store.d1 import D1Store
        from jp_stock_pipeline.config import CloudStoreSettings

        class _Resp:
            def json(self):
                return {"success": True, "result": [{"success": True, "results": []}]}

        def fake_post(url, *, json_body, headers, idempotent=False, **kwargs):
            captured.append(json_body)
            return _Resp()

        monkeypatch.setattr(http, "post_json", fake_post)
        return D1Store(
            CloudStoreSettings(cf_account_id="a", cf_api_token="t", d1_database_id="d"),
            writer="w",
        )

    def test_rows_per_request_is_derived_from_the_bind_limit(self, monkeypatch):
        store = self._store(monkeypatch, [])
        assert store.rows_per_request(14) == 7   # 100 // 14
        assert store.rows_per_request(100) == 1
        assert store.rows_per_request(3) == 33

    def test_many_rows_are_sent_in_few_requests(self, monkeypatch):
        captured: list = []
        store = self._store(monkeypatch, captured)
        rows = [[f"c{i}", "t", i] for i in range(100)]
        written = store.upsert("t", ["code", "data_type", "n"], rows, conflict=["code"])
        assert written == 100
        # 3 列なら 33 行/回 → 100 行は 4 回。1 行ずつなら 100 回だった。
        assert len(captured) == 4

    def test_params_are_flattened_in_row_order(self, monkeypatch):
        captured: list = []
        store = self._store(monkeypatch, captured)
        store.upsert("t", ["a", "b"], [[1, 2], [3, 4]], conflict=["a"])
        assert captured[0]["params"] == [1, 2, 3, 4]
        assert captured[0]["sql"].count("(?, ?)") == 2

    def test_never_exceeds_the_bind_limit(self, monkeypatch):
        from jp_stock_pipeline.cloud_store.d1 import MAX_BOUND_PARAMS

        captured: list = []
        store = self._store(monkeypatch, captured)
        columns = [f"c{i}" for i in range(14)]
        rows = [[i] * 14 for i in range(50)]
        store.upsert("t", columns, rows, conflict=["c0"])
        assert all(len(body["params"]) <= MAX_BOUND_PARAMS for body in captured)

    def test_ragged_row_is_rejected_before_sending(self, monkeypatch):
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(monkeypatch, captured)
        with pytest.raises(D1Error, match="値の数が列数と違う"):
            store.upsert("t", ["a", "b"], [[1, 2], [3]], conflict=["a"])
        assert captured == []  # 送っていない

    def test_second_half_nan_sends_zero(self, monkeypatch):
        """全行の有限検査は最初の chunk 送信より前。後半 NaN でも送らない。"""
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(monkeypatch, captured)
        rows = [[f"c{i}", "t", float(i)] for i in range(40)]
        rows[35][2] = float("nan")  # 2 chunk 目 (3 列なら 33 行/回)
        with pytest.raises(D1Error, match="非有限 float"):
            store.upsert("t", ["code", "data_type", "n"], rows, conflict=["code"])
        assert captured == []

    @pytest.mark.parametrize("bad", [True, {"k": 1}, float("inf")])
    def test_upsert_rejects_non_scalar_before_sending(self, monkeypatch, bad):
        """upsert も `query` と同じ helper で検査する (sends 0)。"""
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(monkeypatch, captured)
        with pytest.raises(D1Error, match="列目"):
            store.upsert("t", ["a", "b"], [[1, 2], [3, bad]], conflict=["a"])
        assert captured == []

    @pytest.mark.parametrize("rows", ["ab", ("a", "b"), {"k": 1}, [["a", "b"], "cd"], [["a", "b"], ("c", "d")]])
    def test_upsert_rejects_non_list_container_before_sending(self, monkeypatch, rows):
        """rows 全体・各行は list 形が必須。str 行は幅一致でも文字 flatten するため
        幅検査より先に弾く (sends 0)。"""
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        captured: list = []
        store = self._store(monkeypatch, captured)
        with pytest.raises(D1Error, match="list"):
            store.upsert("t", ["a", "b"], rows, conflict=["a"])
        assert captured == []

    def test_all_columns_as_conflict_key_is_rejected(self, monkeypatch):
        """更新する列が無い upsert は SQL が壊れるので事前に弾く。"""
        from jp_stock_pipeline.cloud_store.d1 import D1Error

        store = self._store(monkeypatch, [])
        with pytest.raises(D1Error, match="更新できる列が無い"):
            store.upsert("t", ["a"], [[1]], conflict=["a"])

    def test_empty_rows_is_a_noop(self, monkeypatch):
        captured: list = []
        store = self._store(monkeypatch, captured)
        assert store.upsert("t", ["a"], [], conflict=["a"]) == 0
        assert captured == []


class TestD1UpsertKeepAgainstRealSqlite:
    """文字列一致だけでなく、実際に SQLite (D1 と同じエンジン) に流して確認する。

    `jss_raw_files.first_fetched_at` が再取得のたびに上書きされていたバグ
    (overlaps_refactor) の回帰テスト。
    """

    def test_keep_column_survives_a_conflicting_upsert(self, monkeypatch):
        import sqlite3

        from jp_stock_pipeline import http
        from jp_stock_pipeline.cloud_store.d1 import D1Store
        from jp_stock_pipeline.config import CloudStoreSettings

        con = sqlite3.connect(":memory:")
        con.execute(
            "CREATE TABLE jss_raw_files (sha256 TEXT PRIMARY KEY, "
            "first_fetched_at INTEGER, last_fetched_at INTEGER)"
        )

        class _Resp:
            def json(self):
                return {"success": True, "result": [{"success": True, "results": []}]}

        def fake_post(url, *, json_body, headers, idempotent=False, **kwargs):
            con.execute(json_body["sql"], json_body["params"])
            con.commit()
            return _Resp()

        monkeypatch.setattr(http, "post_json", fake_post)
        store = D1Store(
            CloudStoreSettings(cf_account_id="a", cf_api_token="t", d1_database_id="d"),
            writer="w",
        )
        columns = ["sha256", "first_fetched_at", "last_fetched_at"]
        store.upsert(
            "jss_raw_files", columns, [["s1", 100, 100]],
            conflict=["sha256"], keep=["first_fetched_at"],
        )
        # 再取得（同一原本の再送）: 初回取得時刻はそのまま、最終取得時刻だけ進む。
        store.upsert(
            "jss_raw_files", columns, [["s1", 999, 200]],
            conflict=["sha256"], keep=["first_fetched_at"],
        )
        row = con.execute(
            "SELECT first_fetched_at, last_fetched_at FROM jss_raw_files WHERE sha256='s1'"
        ).fetchone()
        assert row == (100, 200)
