"""原本照合・再開・旧キーの隔離で、財務の誤補正を防ぐ。"""

from __future__ import annotations

import json
import os
import runpy
import sqlite3
import subprocess
import sys
from dataclasses import replace
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from threading import Barrier, Event, Lock
from types import SimpleNamespace

import pytest
import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import reparse_financials_from_notion as reparse  # noqa: E402
from test_backfill_financials_from_notion import _page  # noqa: E402
from jp_stock_pipeline.notion import schema as S  # noqa: E402
from jp_stock_pipeline.notion.upsert import _FIN_FIELD_TO_PROP  # noqa: E402
from jp_stock_pipeline.cloud_store.financials import COLUMNS, build_upsert_sql, record_to_row  # noqa: E402
from jp_stock_pipeline.cloud_store.schema import _FINANCIALS  # noqa: E402
from test_financial_context_units import EDINET_CASES, fixture_provenance, fixture_tidy  # noqa: E402
from jp_stock_pipeline.transform.normalize import tidy_to_financial_record  # noqa: E402


def test_cli_help_binds_script_source_before_stale_pythonpath(tmp_path):
    """別cwd/旧editable相当の負fixtureでも、実CLI自身と同じsourceを読む。"""
    wrong_package = tmp_path / "declared-stale-package" / "jp_stock_pipeline"
    wrong_package.mkdir(parents=True)
    (wrong_package / "__init__.py").write_text(
        'raise RuntimeError("DECLARED_STALE_EDITABLE_PACKAGE")\n'
    )
    other_cwd = tmp_path / "outside-repository"
    other_cwd.mkdir()
    result = subprocess.run(
        [sys.executable, str(Path(reparse.__file__).resolve()), "--help"],
        cwd=other_cwd,
        env={**os.environ, "PYTHONPATH": str(wrong_package.parent),
             "PYTHONDONTWRITEBYTECODE": "1"},
        capture_output=True, text=True, timeout=30,
    )
    assert result.returncode == 0, result.stderr
    assert "--diagnose-capture" in result.stdout
    assert "DECLARED_STALE_EDITABLE_PACKAGE" not in result.stderr


@pytest.mark.parametrize("invalid", [None, "id", "parent", "archived", "in_trash"])
def test_audit_reads_only_selected_relations_and_checks_identity(
    tmp_path, monkeypatch, capsys, invalid
):
    case = EDINET_CASES[0]
    record = tidy_to_financial_record(fixture_tidy(case), case["code"], fixture_provenance(case))
    raw_id, raw_database_id = case["page_id"], EDINET_CASES[1]["page_id"]
    raw = {"id": raw_id, "parent": {"type": "database_id", "database_id": raw_database_id},
           "archived": False, "in_trash": False}
    if invalid == "id":
        raw["id"] = raw_database_id
    elif invalid == "parent":
        raw["parent"]["database_id"] = raw_id
    elif invalid is not None:
        raw[invalid] = True
    reads, parsed = [], []

    class Client:
        def query_database(self, database_id, **kwargs):
            assert database_id == "financials"  # 全市場の⑤queryは失敗させる。
            assert kwargs == {"filter": {"and": [{"or": [{
                "property": S.FIN_PROP_CODE, "rich_text": {"equals": case["code"]},
            }]}]}, "strict": True}
            return [{"id": "financial-a"}, {"id": "financial-b"}]

        def get_page(self, page_id):
            assert page_id == raw_id
            reads.append(page_id)
            return raw

    def parse(old, raw_page, *args):
        parsed.append(raw_page["id"])
        return old, {"changes": {}}

    monkeypatch.setattr(reparse, "NotionClient", lambda *args, **kwargs: Client())
    monkeypatch.setattr(reparse, "load_settings", lambda: SimpleNamespace(
        notion_token="test-token", notion_rps=1,
        db_id=lambda name: raw_database_id if name == "raw_files" else name,
    ))
    monkeypatch.setattr(reparse, "_page_record", lambda page: record)
    monkeypatch.setattr(reparse, "reparse_record", parse)
    journal = tmp_path / "audit.jsonl"
    kwargs = dict(source=None, future_after=None, limit=2, journal=journal,
                  cache_dir=tmp_path / "raw", codes=[case["code"]])
    if invalid is not None:
        with pytest.raises(ValueError, match="原本のID/親/active"):
            reparse.audit(**kwargs)
        assert parsed == []
        assert journal.read_text() == ""
    else:
        reparse.audit(**kwargs)
        assert parsed == [raw_id, raw_id]
        items = reparse._journal_items(journal)
        assert set(items) == {"financial-a", "financial-b"}
        assert all(item["old"] == item["new"] for item in items.values())
        assert json.loads(capsys.readouterr().out.splitlines()[-1])["raw_page_gets"] == 1
    assert reads == [raw_id]  # 同じrelationは同一groupで再GETしない。


@pytest.mark.parametrize("helper_name", ["direct_roa.py", "direct_roa_table.py"])
def test_roa_helper_change_reparses_cached_success(tmp_path, monkeypatch, helper_name):
    """実原本の値は不変。補助parserだけの変更でも旧成功を再検証する。"""
    case = EDINET_CASES[0]
    record = tidy_to_financial_record(fixture_tidy(case), case["code"], fixture_provenance(case))
    item = {
        "page_id": case["page_id"], "old": reparse._record_dict(record),
        "new": reparse._record_dict(record), "raw_sha256": case["raw_sha256"],
        "parser_sha256": reparse.PARSER_SHA256,
    }
    source, journal = tmp_path / "source.jsonl", tmp_path / "audit.jsonl"
    source.write_text(json.dumps(item) + "\n")
    journal.write_text(source.read_text())
    checked = []

    def cached_item(saved, cache_dir):
        checked.append(saved["page_id"])
        return {**saved, "parser_sha256": reparse.PARSER_SHA256, "changes": {}}

    monkeypatch.setattr(reparse, "_cached_item", cached_item)
    reparse.reparse_cached(source, journal, tmp_path)
    assert checked == []

    helper = Path(reparse.normalize_module.__file__).with_name(helper_name)
    read_bytes = Path.read_bytes
    monkeypatch.setattr(Path, "read_bytes", lambda path: read_bytes(path) + (
        b"\n# parser source changed\n" if path == helper else b""
    ))
    changed = runpy.run_path(reparse.__file__)["PARSER_SHA256"]
    assert changed != reparse.PARSER_SHA256
    monkeypatch.setattr(reparse, "PARSER_SHA256", changed)
    reparse.reparse_cached(source, journal, tmp_path)
    assert checked == [case["page_id"]]
    assert reparse._journal_items(journal)[case["page_id"]]["parser_sha256"] == changed


def test_parallel_repair_drains_inflight_failure_and_reproves_without_repatch(tmp_path, monkeypatch):
    """実EDINETの値は不変。旧連結欄の欠損・再読ドリフトだけを障害注入する。"""
    cases = {case["code"]: case for case in EDINET_CASES}
    records = {code: tidy_to_financial_record(fixture_tidy(case), code, fixture_provenance(case))
               for code, case in cases.items()}
    assert len(records) == 4
    pages = {code: {"id": code, "record": replace(record, consolidated=None)}
             for code, record in records.items()}
    journal, receipts = tmp_path / "audit.jsonl", tmp_path / "applied.jsonl"
    journal.write_text("\n".join(json.dumps({
        "page_id": code, "old": reparse._record_dict(pages[code]["record"]),
        "new": reparse._record_dict(record), "changes": {"consolidated": {}},
        "parser_sha256": reparse.PARSER_SHA256, "raw_sha256": cases[code]["raw_sha256"],
    }) for code, record in records.items()) + "\n")
    lock, simultaneous = Lock(), Barrier(2)
    failed_reread, release_inflight = Event(), Event()
    updates, queries, clients = [], [], []
    stop_signals = []
    failing = True

    class Client:
        def query_database(self, *args, **kwargs):
            code = kwargs["filter"]["or"][0]["rich_text"]["equals"]
            with lock:
                queries.append(code)
                page = pages[code].copy()
                if failing and code == "5918" and page["record"] == records[code]:
                    page["record"] = replace(records[code], consolidated=None)
                    failed_reread.set()
                return [page]

        def update_page(self, code, *args):
            with lock:
                updates.append(code)
            if failing:
                simultaneous.wait(timeout=3)
                if code == "6269":
                    assert release_inflight.wait(3)
            with lock:
                pages[code]["record"] = records[code]
                return pages[code].copy()

        def archive_page(self, *args):
            pytest.fail("同じ原ページの修復で退避しない")

    def connect(*args, **kwargs):
        clients.append(Client())
        return clients[-1]

    def stopping_event():
        signal = Event()
        stop_signals.append(signal)
        return signal

    monkeypatch.setattr(reparse, "NotionClient", connect)
    monkeypatch.setattr(reparse, "load_settings", lambda: SimpleNamespace(
        notion_token="test-token", notion_rps=6, db_id=lambda key: "db"))
    monkeypatch.setattr(reparse, "_page_record", lambda page: page["record"])
    monkeypatch.setattr(reparse, "financial_overwrite_allowed", lambda *args: True)
    monkeypatch.setattr(reparse, "APPLY_BATCH_CODES", 1)
    monkeypatch.setattr(reparse, "Event", stopping_event)
    with ThreadPoolExecutor(max_workers=1) as caller:
        future = caller.submit(reparse.apply_journal, journal, receipts, workers=2)
        try:
            assert failed_reread.wait(3)
            assert stop_signals[-1].wait(3)
            assert not future.done()  # 先行失敗でも開始済みPATCHの応答をdrainする。
        finally:
            release_inflight.set()
        with pytest.raises(ValueError, match="まとめ再読値"):
            future.result(timeout=3)
    assert len(clients) == 1
    assert set(queries) == set(updates) == {"5918", "6269"}
    assert receipts.read_text() == ""
    failing = False
    queries.clear()
    reparse.apply_journal(journal, receipts, workers=2)
    assert len(clients) == 2  # 各runは1 clientだけ。
    assert updates.count("5918") == updates.count("6269") == 1
    proved = reparse._journal_items(receipts)
    assert set(proved) == set(records)
    for code, record in records.items():
        assert proved[code]["record"] == reparse._record_dict(record)
        assert proved[code]["raw_sha256"] == cases[code]["raw_sha256"]
        assert proved[code]["parser_sha256"] == reparse.PARSER_SHA256


def test_mismatched_archive_hash_stops_before_parsing(tmp_path, monkeypatch):
    old = reparse.notion_financial(_page())
    digest = "a" * 64
    (tmp_path / f"{digest}.zip").write_bytes(b"corrupted archive")
    raw = {
        "properties": {
            S.PROP_SOURCE: {"select": {"name": "EDINET"}},
            S.RAW_PROP_SCOPE: {"rich_text": [{"plain_text": "8154"}]},
            S.RAW_PROP_SHA256: {"rich_text": [{"plain_text": digest}]},
        }
    }
    parsed = []
    monkeypatch.setattr(reparse, "edinet_csv_zip_to_tidy", lambda *args: parsed.append(args))
    with reparse.httpx.Client() as client, pytest.raises(ValueError, match="SHA256が一致しません"):
        reparse.reparse_record(old, raw, tmp_path, client)
    assert parsed == []


def test_stream_download_rejects_over_limit_before_buffering_more(monkeypatch):
    monkeypatch.setattr(reparse, "MAX_RAW_BYTES", 3)
    transport = httpx.MockTransport(lambda request: httpx.Response(200, content=b"abcd"))
    with httpx.Client(transport=transport) as client, pytest.raises(ValueError, match="上限"):
        reparse._download("https://example.invalid/archive", "8154", client)


def test_resumed_success_supersedes_error_without_erasing_history(tmp_path):
    journal = tmp_path / "audit.jsonl"
    lines = [{"page_id": "p", "error": "HTTP 503"}, {"page_id": "p", "changes": {}}]
    journal.write_text("\n".join(map(json.dumps, lines)) + "\n")
    assert reparse._journal_items(journal) == {"p": lines[-1]}
    assert len(journal.read_text().splitlines()) == 2


def test_stale_parser_journal_is_rejected_before_notion_connection(tmp_path, monkeypatch):
    journal = tmp_path / "audit.jsonl"
    journal.write_text(
        json.dumps({"page_id": "p", "parser_sha256": "old-parser", "changes": {}}) + "\n"
    )
    monkeypatch.setattr(
        reparse, "NotionClient", lambda *args, **kwargs: pytest.fail("未検証のparserで接続しない")
    )
    with pytest.raises(ValueError, match="parserが監査後に変わりました"):
        reparse.apply_journal(journal)


def test_old_key_is_not_archived_until_corrected_value_is_read_back(monkeypatch):
    old = reparse.notion_financial(_page())
    corrected = replace(old, consolidated="単体")
    old_page, target = {"id": "old"}, {"id": "target"}
    events = []

    class Client:
        def query_database(self, *args, **kwargs):
            return [target]

        def update_page(self, page_id, props):
            events.append(("update", page_id))

        def get_page(self, page_id):
            events.append(("read", page_id))
            return target

        def archive_page(self, page_id):
            events.append(("archive", page_id))

    monkeypatch.setattr(reparse, "financial_overwrite_allowed", lambda *args: True)
    monkeypatch.setattr(reparse, "_page_record", lambda page: old)
    with pytest.raises(ValueError, match="再読値"):
        reparse.apply_reparsed(Client(), "db", old_page, corrected)
    assert events == [("update", "target"), ("read", "target")]
    events.clear()
    monkeypatch.setattr(reparse, "_page_record", lambda page: corrected)
    assert reparse.apply_reparsed(Client(), "db", old_page, corrected) == ("reparsed", target)
    assert events == [("update", "target"), ("read", "target"), ("archive", "old")]


def _full_props():
    """同値判定が通る完全形の properties（実 API は全 prop を明示形で返す）。"""
    props = dict(_page()["properties"])
    props[S.FIN_PROP_TITLE] = {"title": [{"plain_text": "8154 2025/03期 本決算"}]}
    props[S.PROP_RAW_RELATION] = {"relation": [{"id": "raw-1"}]}
    for prop in _FIN_FIELD_TO_PROP.values():
        props.setdefault(prop, {"number": None})
    return props


def test_apply_reparsed_skips_same_value_without_patch():
    """L-22: 再解析値が既存行と同値なら PATCH せず already_reparsed。"""
    props = _full_props()
    target = {"id": "target", "properties": props}
    old = reparse.notion_financial({"id": "target", "properties": props})
    record = replace(
        old,
        provenance=replace(
            old.provenance, raw_page_id="raw-1",
            fetched_at=old.provenance.fetched_at + timedelta(days=1),
        ),
    )
    events = []

    class Client:
        def update_page(self, *args):
            pytest.fail("同値は PATCH しない")

        def get_page(self, page_id):
            events.append(("read", page_id))
            return target

        def archive_page(self, page_id):
            events.append(("archive", page_id))

    action, saved = reparse.apply_reparsed(
        Client(), "db", target, record, targets=[target]
    )
    assert (action, saved) == ("already_reparsed", target)
    assert events == [("read", "target")]  # 再読は維持、退避は同一ページで不要


def test_apply_reparsed_skip_verifies_fresh_page_before_archive():
    """skip 後に再読値が変わっていたら退避せず止める（drift 検出）。"""
    props = _full_props()
    target = {"id": "target", "properties": props}
    old = reparse.notion_financial({"id": "target", "properties": props})
    record = replace(
        old,
        provenance=replace(
            old.provenance, raw_page_id="raw-1",
            fetched_at=old.provenance.fetched_at + timedelta(days=1),
        ),
    )
    drifted_props = dict(props)
    drifted_props[S.FIN_PROP_NET_SALES] = {"number": 1.0}  # クエリ後に変化
    drifted = {"id": "target", "properties": drifted_props}
    events = []

    class Client:
        def update_page(self, *args):
            pytest.fail("同値は PATCH しない")

        def get_page(self, page_id):
            events.append(("read", page_id))
            return drifted

        def archive_page(self, page_id):
            events.append(("archive", page_id))

    with pytest.raises(ValueError, match="再読値が一致しません"):
        reparse.apply_reparsed(
            Client(), "db", {"id": "old"}, record, targets=[target]
        )
    assert ("archive", "old") not in events  # 退避しない


def test_newer_disclosure_is_kept_when_old_key_collides(monkeypatch):
    old = reparse.notion_financial(_page())
    corrected = replace(old, consolidated="単体")
    newer = replace(corrected, disclosed_at=old.disclosed_at + timedelta(days=1))
    target = {
        "id": "target",
        "properties": {
            S.FIN_PROP_DISCLOSED_AT: {"date": {"start": newer.disclosed_at.isoformat()}}
        },
    }
    events = []

    class Client:
        def query_database(self, *args, **kwargs):
            return [target]

        def get_page(self, page_id):
            events.append(("read", page_id))
            return target

        def update_page(self, *args):
            pytest.fail("新しい開示は上書きしない")

        def archive_page(self, page_id):
            events.append(("archive", page_id))

    monkeypatch.setattr(reparse, "_page_record", lambda page: newer)
    assert (
        reparse.apply_reparsed(Client(), "db", {"id": "old"}, corrected)
        == ("newer_disclosure_preserved", target)
    )
    assert events == [("read", "target"), ("archive", "old")]


def test_bulk_proof_repair_is_read_back_and_resumes_without_rewriting(tmp_path, monkeypatch):
    old = reparse.notion_financial(_page())
    corrected = replace(old, consolidated="単体", net_sales=117_513_000_000)
    journal, receipts = tmp_path / "audit.jsonl", tmp_path / "applied.jsonl"
    item = {
        "page_id": "p", "old": reparse._record_dict(old),
        "new": reparse._record_dict(corrected), "changes": {"consolidated": {}},
        "parser_sha256": reparse.PARSER_SHA256, "raw_sha256": "a" * 64,
    }
    journal.write_text(json.dumps(item) + "\n")
    page = {"id": "p", "record": old}
    events = []

    class Client:
        def query_database(self, *args, **kwargs):
            events.append("bulk_read")
            return [page.copy()]

        def update_page(self, *args):
            events.append("update")
            page["record"] = corrected
            return page.copy()

        def get_page(self, *args):
            events.append("read_back")
            return page.copy()

    monkeypatch.setattr(reparse, "NotionClient", lambda *args, **kwargs: Client())
    monkeypatch.setattr(reparse, "load_settings", lambda: SimpleNamespace(
        notion_token="test-token", notion_rps=2.5, db_id=lambda key: "db",
    ))
    monkeypatch.setattr(reparse, "_page_record", lambda page: page["record"])
    monkeypatch.setattr(reparse, "financial_overwrite_allowed", lambda *args: True)
    reparse.apply_journal(journal, receipts)
    assert events == ["bulk_read", "update", "bulk_read"]
    receipt = reparse._journal_items(receipts)["p"]
    assert receipt["record"] == item["new"]
    assert receipt["raw_sha256"] == item["raw_sha256"]
    events.clear()
    reparse.apply_journal(journal, receipts)
    assert events == ["bulk_read"]
    assert reparse._journal_items(receipts)["p"]["record"] == item["new"]


@pytest.mark.parametrize("drift", ["target", "old", "duplicate"])
def test_batch_reread_drift_blocks_all_archive_and_receipts_then_resumes(tmp_path, monkeypatch, drift):
    original = reparse.notion_financial(_page())
    old = replace(original, fiscal_period_end=reparse.date(2027, 3, 31))
    target_old = replace(original, net_sales=None)
    pages = {"old": {"id": "old", "record": old},
             "target": {"id": "target", "record": target_old}}
    journal, receipts = tmp_path / "audit.jsonl", tmp_path / "applied.jsonl"
    item = {"page_id": "old", "old": reparse._record_dict(old),
            "new": reparse._record_dict(original), "changes": {"fiscal_period_end": {}},
            "parser_sha256": reparse.PARSER_SHA256, "raw_sha256": "a" * 64}
    journal.write_text(json.dumps(item) + "\n")
    events, queries = [], 0
    mismatch = True

    class Client:
        def query_database(self, *args, **kwargs):
            nonlocal queries
            queries += 1
            events.append("query")
            result = {key: page.copy() for key, page in pages.items()}
            if mismatch and queries == 2:
                if drift == "duplicate":
                    result["duplicate"] = {"id": "duplicate", "record": original}
                else:
                    result[drift]["record"] = replace(result[drift]["record"], net_sales=1)
            return list(result.values())
        def update_page(self, page_id, *args):
            events.append("update")
            pages[page_id]["record"] = original
            return pages[page_id].copy()
        def get_page(self, *args):
            pytest.fail("まとめ再読で個別GETを増やさない")
        def archive_page(self, page_id):
            events.append("archive")
            del pages[page_id]

    monkeypatch.setattr(reparse, "NotionClient", lambda *args, **kwargs: Client())
    monkeypatch.setattr(reparse, "load_settings", lambda: SimpleNamespace(
        notion_token="test-token", notion_rps=2.5, db_id=lambda key: "db"))
    monkeypatch.setattr(reparse, "_page_record", lambda page: page["record"])
    monkeypatch.setattr(reparse, "financial_overwrite_allowed", lambda *args: True)
    with pytest.raises(ValueError, match="まとめ再読値|旧正本が変わりました|新正本キーが重複"):
        reparse.apply_journal(journal, receipts)
    assert events == ["query", "update", "query"]
    assert receipts.read_text() == "" and "old" in pages
    mismatch = False
    events.clear()
    reparse.apply_journal(journal, receipts)
    assert events == ["query", "query", "archive"]
    assert reparse._journal_items(receipts)["old"]["record"] == item["new"]


def test_verified_repair_clears_wrong_values_and_protects_newer_disclosure():
    conn = sqlite3.connect(":memory:")
    conn.execute(_FINANCIALS)
    original = reparse.notion_financial(_page())
    wrong = replace(original, net_sales=117_513_000_000, dps_actual=999)
    old_row = record_to_row(wrong, stock_id=None, doc_id="S100YNQJ", raw_sha256=None)
    old_row[COLUMNS.index("license_tag")] = "factual-cite"
    conn.execute(reparse._repair_sql(), [json.dumps([{"new": old_row, "old": None}])])
    correct_row = record_to_row(original, stock_id=None, doc_id=None, raw_sha256="a" * 64)
    for _ in range(2):
        before = list(conn.execute("SELECT * FROM jss_financials").fetchone())
        conn.execute(reparse._repair_sql(), [json.dumps([{"new": correct_row, "old": before}])])
    assert conn.execute("SELECT net_sales,dps_actual,doc_id,license_tag,raw_sha256 "
                        "FROM jss_financials").fetchone() == (
        547_779_000_000, None, "S100YNQJ", "commercial-ok", "a" * 64,
    )
    newer = replace(original, disclosed_at=original.disclosed_at + timedelta(days=1),
                    net_sales=original.net_sales + 1)
    before = list(conn.execute("SELECT * FROM jss_financials").fetchone())
    conn.execute(reparse._repair_sql(), [json.dumps([{
        "new": record_to_row(newer, stock_id=None, doc_id=None, raw_sha256="b" * 64),
        "old": before,
    }])])
    before = list(conn.execute("SELECT * FROM jss_financials").fetchone())
    conn.execute(reparse._repair_sql(), [json.dumps([{"new": correct_row, "old": before}])])
    assert conn.execute("SELECT net_sales,raw_sha256 FROM jss_financials").fetchone() == (
        newer.net_sales, "b" * 64,
    )


@pytest.mark.parametrize("changed", [None, "net_sales", "raw_sha256", "fetched_at", "raw_page_id"])
def test_row_cas_requires_the_full_observed_row_at_the_same_disclosure(changed):
    case = EDINET_CASES[0]
    record = tidy_to_financial_record(fixture_tidy(case), case["code"], fixture_provenance(case))
    old = record_to_row(replace(record, net_sales=None), stock_id=None,
                        doc_id=None, raw_sha256=case["raw_sha256"])
    new = record_to_row(record, stock_id=None, doc_id=None,
                        raw_sha256=case["raw_sha256"])
    conn = sqlite3.connect(":memory:")
    conn.execute(_FINANCIALS)
    conn.execute(reparse._repair_sql(), [json.dumps([{"new": old, "old": None}])])
    if changed is not None:
        # 実原本由来の行へ並行変更を障害注入。開示日時は同じままにする。
        concurrent = {"net_sales": record.net_sales + 1,
                      "raw_sha256": EDINET_CASES[1]["raw_sha256"],
                      "fetched_at": old[COLUMNS.index("fetched_at")] + 1,
                      "raw_page_id": EDINET_CASES[1]["page_id"]}[changed]
        conn.execute(f"UPDATE jss_financials SET {changed} = ?", [concurrent])
    current = conn.execute("SELECT * FROM jss_financials").fetchone()
    assert current[COLUMNS.index("disclosed_at")] == old[COLUMNS.index("disclosed_at")]
    changes = conn.total_changes
    conn.execute(reparse._repair_sql(), [json.dumps([{"new": new, "old": old}])])
    assert conn.total_changes - changes == (1 if changed is None else 0)
    assert conn.execute("SELECT * FROM jss_financials").fetchone() == (
        tuple(new) if changed is None else current
    )


def test_row_cas_keeps_an_insert_that_arrived_after_observed_absence():
    case = EDINET_CASES[0]
    record = tidy_to_financial_record(fixture_tidy(case), case["code"], fixture_provenance(case))
    new = record_to_row(record, stock_id=None, doc_id=None, raw_sha256=case["raw_sha256"])
    concurrent = record_to_row(replace(record, net_sales=None), stock_id=None,
                               doc_id=None, raw_sha256=case["raw_sha256"])
    conn = sqlite3.connect(":memory:")
    conn.execute(_FINANCIALS)
    conn.execute(reparse._repair_sql(), [json.dumps([{"new": concurrent, "old": None}])])
    changes = conn.total_changes
    conn.execute(reparse._repair_sql(), [json.dumps([{"new": new, "old": None}])])
    assert conn.total_changes == changes
    assert conn.execute("SELECT * FROM jss_financials").fetchone() == tuple(concurrent)


@pytest.mark.parametrize("shape", ["legacy", "missing_old", "short_old"])
def test_row_cas_does_not_treat_unqualified_payload_as_observed_absence(shape):
    case = EDINET_CASES[0]
    record = tidy_to_financial_record(fixture_tidy(case), case["code"], fixture_provenance(case))
    new = record_to_row(record, stock_id=None, doc_id=None, raw_sha256=case["raw_sha256"])
    item = {"legacy": new, "missing_old": {"new": new},
            "short_old": {"new": new, "old": new[:-1]}}[shape]
    conn = sqlite3.connect(":memory:")
    conn.execute(_FINANCIALS)
    conn.execute(reparse._repair_sql(), [json.dumps([item])])
    assert conn.execute("SELECT COUNT(*) FROM jss_financials").fetchone() == (0,)


@pytest.mark.parametrize("wrong_value", [False, True])
def test_d1_repair_rejects_missing_notion_read_proof_before_connecting(
    tmp_path, monkeypatch, wrong_value,
):
    old = reparse.notion_financial(_page())
    item = {"page_id": "p", "old": reparse._record_dict(old),
            "new": reparse._record_dict(old), "changes": {},
            "parser_sha256": reparse.PARSER_SHA256, "raw_sha256": "a" * 64}
    journal, receipts = tmp_path / "audit.jsonl", tmp_path / "applied.jsonl"
    journal.write_text(json.dumps(item) + "\n")
    receipt = {"page_id": "p", "target_page_id": "p",
               "record": reparse._record_dict(replace(old, net_sales=old.net_sales + 1)),
               "parser_sha256": reparse.PARSER_SHA256, "raw_sha256": "a" * 64}
    receipts.write_text(json.dumps(receipt) + "\n" if wrong_value else "")
    monkeypatch.setattr(reparse, "load_settings", lambda: pytest.fail("未検証なら接続しない"))
    with pytest.raises(ValueError, match="Notion再読成功"):
        reparse.sync_d1(journal, receipts)


def test_d1_repair_rejects_receipt_from_another_original_key(tmp_path, monkeypatch):
    cases = EDINET_CASES[:2]
    records = [tidy_to_financial_record(fixture_tidy(case), case["code"], fixture_provenance(case))
               for case in cases]
    journal, receipts = tmp_path / "audit.jsonl", tmp_path / "applied.jsonl"
    journal.write_text("\n".join(json.dumps({
        "page_id": case["code"], "old": reparse._record_dict(record),
        "new": reparse._record_dict(record), "parser_sha256": reparse.PARSER_SHA256,
        "raw_sha256": case["raw_sha256"],
    }) for case, record in zip(cases, records, strict=True)) + "\n")
    receipts.write_text("\n".join(json.dumps({
        "page_id": case["code"], "target_page_id": cases[1]["code"],
        "record": reparse._record_dict(records[1]), "parser_sha256": reparse.PARSER_SHA256,
        "raw_sha256": case["raw_sha256"],
    }) for case in cases) + "\n")
    monkeypatch.setattr(reparse, "load_settings", lambda: pytest.fail("別原本キーなら接続しない"))
    with pytest.raises(ValueError, match="元原本の財務キー"):
        reparse.sync_d1(journal, receipts)


@pytest.mark.parametrize("newer", [False, True])
def test_d1_repair_rejects_duplicate_live_key_before_d1_write(tmp_path, monkeypatch, newer):
    case = EDINET_CASES[0]
    record = tidy_to_financial_record(fixture_tidy(case), case["code"], fixture_provenance(case))
    journal, receipts = tmp_path / "audit.jsonl", tmp_path / "applied.jsonl"
    journal.write_text(json.dumps({
        "page_id": "original", "old": reparse._record_dict(record),
        "new": reparse._record_dict(record), "parser_sha256": reparse.PARSER_SHA256,
        "raw_sha256": case["raw_sha256"],
    }) + "\n")
    receipts.write_text(json.dumps({
        "page_id": "original", "target_page_id": "original",
        "record": reparse._record_dict(record), "parser_sha256": reparse.PARSER_SHA256,
        "raw_sha256": case["raw_sha256"],
    }) + "\n")
    # 実原本の値は不変。後発の重複ページというメタ情報だけを障害注入する。
    duplicate = replace(record, disclosed_at=record.provenance.fetched_at + timedelta(days=1)) if newer else record

    class Client:
        def query_database(self, *args, **kwargs):
            return [{"id": "original", "record": record}, {"id": "duplicate", "record": duplicate}]

    monkeypatch.setattr(reparse, "NotionClient", lambda *args, **kwargs: Client())
    monkeypatch.setattr(reparse, "_page_record", lambda page: page["record"])
    monkeypatch.setattr(reparse, "load_settings", lambda: SimpleNamespace(
        notion_token="test-token", notion_rps=2.5, db_id=lambda key: "db",
        cloud_store=SimpleNamespace(d1_enabled=lambda: True),
    ))
    monkeypatch.setattr(reparse, "D1Store", lambda *args, **kwargs: pytest.fail("重複ならD1接続しない"))
    with pytest.raises(ValueError, match="財務キーが一意"):
        reparse.sync_d1(journal, receipts)


@pytest.mark.parametrize("relation", ["same", "older_existing", "other_source", "other_raw",
                                     "missing_old_raw", "missing_new_raw", "new_disclosure", "new_key"])
def test_normal_and_verified_repair_keep_later_clock_only_for_the_same_original(
    tmp_path, monkeypatch, relation,
):
    case = EDINET_CASES[0]
    record = tidy_to_financial_record(fixture_tidy(case), case["code"], fixture_provenance(case))
    record = replace(record, disclosed_at=record.provenance.fetched_at)
    digest = None if relation == "missing_new_raw" else case["raw_sha256"]
    item = {"page_id": "original", "old": reparse._record_dict(record),
            "new": reparse._record_dict(record), "parser_sha256": reparse.PARSER_SHA256,
            "raw_sha256": digest, "raw_url": case["raw_url"]}
    journal, receipts = tmp_path / "audit.jsonl", tmp_path / "applied.jsonl"
    journal.write_text(json.dumps(item) + "\n")
    receipts.write_text(json.dumps({"page_id": "original", "target_page_id": "original",
                                   "record": item["new"], "parser_sha256": reparse.PARSER_SHA256,
                                   "raw_sha256": digest}) + "\n")
    new = record_to_row(record, stock_id=1, doc_id=reparse._doc_id(item), raw_sha256=digest)
    old = dict(zip(COLUMNS, new, strict=True))
    # 実原本の金融値は不変。取得順と原本同一性の境界だけを宣言した障害注入。
    old["fetched_at"] += -1 if relation == "older_existing" else 1
    if relation == "other_source":
        old["source"] = "TDnet"
    elif relation == "other_raw":
        old["raw_sha256"] = EDINET_CASES[1]["raw_sha256"]
    elif relation == "missing_old_raw":
        old["raw_sha256"] = None
    elif relation == "missing_new_raw":
        old["raw_sha256"] = case["raw_sha256"]
    elif relation == "new_disclosure":
        old["disclosed_at"] -= 1
    elif relation == "new_key":
        old["consolidated"] = "単体" if record.consolidated == "連結" else "連結"
    expected = dict(zip(COLUMNS, new, strict=True))
    if relation == "same":
        expected["fetched_at"] = old["fetched_at"]
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.execute(_FINANCIALS)
    conn.execute("CREATE TABLE core_stocks(id INTEGER,code TEXT)")
    conn.execute("INSERT INTO core_stocks VALUES(1,?)", [record.code])

    class Store:
        def query(self, sql, params=None):
            return [dict(row) for row in conn.execute(sql, params or []).fetchall()]

    class Client:
        def query_database(self, *args, **kwargs):
            return [{"id": "original", "record": record}]

    monkeypatch.setattr(reparse, "D1Store", lambda *args, **kwargs: Store())
    monkeypatch.setattr(reparse, "NotionClient", lambda *args, **kwargs: Client())
    monkeypatch.setattr(reparse, "_page_record", lambda page: page["record"])
    monkeypatch.setattr(reparse, "load_settings", lambda: SimpleNamespace(
        notion_token="test-token", notion_rps=2.5, db_id=lambda key: "db",
        cloud_store=SimpleNamespace(d1_enabled=lambda: True),
    ))
    for normal in (True, False):
        conn.execute("DELETE FROM jss_financials")
        conn.execute(build_upsert_sql(1), [old[c] for c in COLUMNS])
        if normal:
            conn.execute(build_upsert_sql(1), new)
        else:
            reparse.sync_d1(journal, receipts)
            reparse.sync_d1(journal, receipts)  # 完全再入でも全34列の期待値が一致する。
        saved = Store().query("SELECT * FROM jss_financials WHERE consolidated = ?",
                              [expected["consolidated"]])
        assert len(saved) == 1 and saved[0] == expected
        if relation == "new_key":
            assert Store().query("SELECT * FROM jss_financials WHERE consolidated = ?",
                                 [old["consolidated"]]) == [old]


def test_d1_repair_does_not_keep_document_id_from_a_known_different_raw_sha():
    case = EDINET_CASES[0]
    record = tidy_to_financial_record(fixture_tidy(case), case["code"], fixture_provenance(case))
    conn = sqlite3.connect(":memory:")
    conn.execute(_FINANCIALS)
    row = record_to_row(record, stock_id=None, doc_id="previous-document", raw_sha256="a" * 64)
    conn.execute(reparse._repair_sql(), [json.dumps([{"new": row, "old": None}])])
    before = list(row)
    row[COLUMNS.index("doc_id")] = None
    row[COLUMNS.index("raw_sha256")] = case["raw_sha256"]
    conn.execute(reparse._repair_sql(), [json.dumps([{"new": row, "old": before}])])
    assert conn.execute("SELECT doc_id,raw_sha256 FROM jss_financials").fetchone() == (
        None, case["raw_sha256"],
    )


@pytest.mark.parametrize("relation_changed", [False, True])
def test_verified_repair_carries_only_the_same_fresh_original_relation(
    tmp_path, monkeypatch, relation_changed,
):
    from uuid import UUID

    case = EDINET_CASES[0]
    record = tidy_to_financial_record(fixture_tidy(case), case["code"], fixture_provenance(case))
    item = {"page_id": "original", "old": reparse._record_dict(record),
            "new": reparse._record_dict(record), "parser_sha256": reparse.PARSER_SHA256,
            "raw_sha256": case["raw_sha256"], "raw_url": case["raw_url"]}
    journal, receipts = tmp_path / "audit.jsonl", tmp_path / "applied.jsonl"
    journal.write_text(json.dumps(item) + "\n")
    receipts.write_text(json.dumps({"page_id": "original", "target_page_id": "original",
                                   "record": item["new"], "parser_sha256": reparse.PARSER_SHA256,
                                   "raw_sha256": case["raw_sha256"]}) + "\n")
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.execute(_FINANCIALS)
    conn.execute("CREATE TABLE core_stocks(id INTEGER,code TEXT)")
    conn.execute("INSERT INTO core_stocks VALUES(1,?)", [record.code])
    unknown = replace(record, provenance=replace(record.provenance, raw_page_id=None))
    conn.execute(reparse._repair_sql(), [json.dumps([{"new": record_to_row(
        unknown, stock_id=1, doc_id=reparse._doc_id(item), raw_sha256=case["raw_sha256"],
    ), "old": None}])])
    before = dict(conn.execute("SELECT * FROM jss_financials").fetchone())
    fresh = replace(record, provenance=replace(record.provenance, raw_page_id=EDINET_CASES[1]["page_id"])) if relation_changed else record

    class Store:
        def query(self, sql, params=None):
            return [dict(row) for row in conn.execute(sql, params or []).fetchall()]

    class Client:
        def query_database(self, *args, **kwargs):
            return [{"id": "original", "record": fresh}]

    monkeypatch.setattr(reparse, "NotionClient", lambda *args, **kwargs: Client())
    monkeypatch.setattr(reparse, "_page_record", lambda page: page["record"])
    monkeypatch.setattr(reparse, "load_settings", lambda: SimpleNamespace(
        notion_token="test-token", notion_rps=2.5, db_id=lambda key: "db",
        cloud_store=SimpleNamespace(d1_enabled=lambda: True),
    ))
    monkeypatch.setattr(reparse, "D1Store", lambda *args, **kwargs: Store())
    if relation_changed:
        with pytest.raises(ValueError, match="正本が再読成功後に変わりました"):
            reparse.sync_d1(journal, receipts)
        assert dict(conn.execute("SELECT * FROM jss_financials").fetchone()) == before
    else:
        reparse.sync_d1(journal, receipts)
        after = dict(conn.execute("SELECT * FROM jss_financials").fetchone())
        assert after["raw_page_id"] == str(UUID(case["page_id"]))
        assert {c: after[c] for c in COLUMNS[:-1]} == {c: before[c] for c in COLUMNS[:-1]}


@pytest.mark.parametrize("read_back_net_sales", [547_779_000_000, 547_779_000_000.0])
@pytest.mark.parametrize("archive_parser", ["current", "previous-parser"])
@pytest.mark.parametrize("target_old_replaced", [False, True])
def test_newer_collision_is_reparsed_first_and_keeps_original_archive_proof(
    tmp_path, monkeypatch, read_back_net_sales, archive_parser, target_old_replaced,
):
    older = replace(reparse.notion_financial(_page()), fiscal_period_end=reparse.date(2027, 3, 31))
    older_new = replace(older, fiscal_period_end=reparse.date(2025, 3, 31))
    newer_old = replace(older_new, disclosed_at=older.disclosed_at + timedelta(days=1), net_sales=None)
    newer_new = replace(newer_old, net_sales=547_779_000_000)
    read_back = replace(newer_new, net_sales=read_back_net_sales)
    journal, receipts = tmp_path / "audit.jsonl", tmp_path / "applied.jsonl"
    def item(page_id, old, new, digest):
        return {"page_id": page_id, "old": reparse._record_dict(old),
                "new": reparse._record_dict(new), "changes": {"net_sales": {}},
                "parser_sha256": reparse.PARSER_SHA256, "raw_sha256": digest}
    originals = [
        item("archived", older, older_new, "a" * 64),
        item("target", newer_old, newer_new, "b" * 64),
    ]
    if target_old_replaced:
        # 後日原本の誤キーを古い原本の正しいキーへ合流済み。数値は同じ実fixture。
        originals = [
            item("archived", replace(newer_old, fiscal_period_end=older.fiscal_period_end),
                 newer_new, "b" * 64),
            item("target", older_new, older_new, "a" * 64),
        ]
    journal.write_text("\n".join(map(json.dumps, originals)) + "\n")
    receipts.write_text(json.dumps({
        "page_id": "archived", "target_page_id": "target",
        "record": reparse._record_dict(newer_old),
        "parser_sha256": reparse.PARSER_SHA256 if archive_parser == "current" else archive_parser,
        "raw_sha256": originals[0]["raw_sha256"], "action": "newer_disclosure_preserved",
    }) + "\n")
    page, events = {"id": "target", "record": read_back if target_old_replaced else newer_old}, []
    class Client:
        def query_database(self, *args, **kwargs):
            return [page.copy()]
        def update_page(self, *args):
            events.append("update_latest")
            page["record"] = read_back
            return page.copy()
        def get_page(self, *args):
            events.append("read_latest")
            return page.copy()
    monkeypatch.setattr(reparse, "NotionClient", lambda *args, **kwargs: Client())
    monkeypatch.setattr(reparse, "load_settings", lambda: SimpleNamespace(
        notion_token="test-token", notion_rps=2.5, db_id=lambda key: "db",
    ))
    monkeypatch.setattr(reparse, "_page_record", lambda page: page["record"])
    monkeypatch.setattr(reparse, "financial_overwrite_allowed",
                        lambda page, record: page["record"].disclosed_at <= record.disclosed_at)
    reparse.apply_journal(journal, receipts)
    assert events == ([] if target_old_replaced else ["update_latest"])
    proof = reparse._journal_items(receipts)
    assert proof["archived"]["record"] == reparse._record_dict(newer_new)
    assert proof["archived"]["raw_sha256"] == originals[0]["raw_sha256"]
    assert proof["target"]["raw_sha256"] == originals[1]["raw_sha256"]
    events.clear()
    reparse.apply_journal(journal, receipts)
    assert events == []
    if target_old_replaced:
        page["record"] = replace(read_back, net_sales=None)
        with pytest.raises(ValueError, match="監査後に正本が変わりました"):
            reparse.apply_journal(journal, receipts)
        assert events == []  # 未検証の欠損をcanonical最新版として認めない。


@pytest.mark.parametrize("stored_hash,source", [(None, "EDINET"), ("b" * 64, "EDINET"),
                                               ("a" * 64, "TDnet")])
def test_notion_verified_d1_repair_retires_only_matching_old_key(tmp_path, monkeypatch, stored_hash, source):
    old = replace(reparse.notion_financial(_page()), fiscal_period_end=reparse.date(2027, 3, 31))
    old = replace(old, provenance=replace(old.provenance, source=reparse.Source(source)))
    corrected = replace(old, fiscal_period_end=reparse.date(2025, 3, 31),
                        consolidated="単体", net_sales=117_513_000_000)
    item = {"page_id": "p", "old": reparse._record_dict(old),
            "new": reparse._record_dict(corrected), "changes": {"fiscal_period_end": {}},
            "parser_sha256": reparse.PARSER_SHA256, "raw_sha256": "a" * 64,
            "raw_url": "https://api.edinet-fsa.go.jp/api/v2/documents/S100YNQJ?type=5"}
    read_back = replace(corrected, net_sales=float(corrected.net_sales))
    receipt = {"page_id": "p", "target_page_id": "p", "record": reparse._record_dict(read_back),
               "parser_sha256": reparse.PARSER_SHA256, "raw_sha256": "a" * 64}
    journal, receipts = tmp_path / "audit.jsonl", tmp_path / "applied.jsonl"
    journal.write_text(json.dumps(item) + "\n")
    receipts.write_text(json.dumps(receipt) + "\n")
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.execute(_FINANCIALS)
    conn.execute(reparse._repair_sql(), [json.dumps([{
        "new": record_to_row(old, stock_id=None,
                      doc_id="140120260917537640" if source == "TDnet" else None,
                      raw_sha256=stored_hash), "old": None,
    }])])
    conn.execute("CREATE TABLE core_stocks (id INTEGER, code TEXT)")
    conn.execute("INSERT INTO core_stocks VALUES (1,'8154')")

    class Store:
        def query(self, sql, params=None):
            return [dict(row) for row in conn.execute(sql, params or []).fetchall()]

    class Client:
        def query_database(self, *args, **kwargs):
            return [{"id": "p", "record": read_back}]

    monkeypatch.setattr(reparse, "D1Store", lambda *args, **kwargs: Store())
    monkeypatch.setattr(reparse, "NotionClient", lambda *args, **kwargs: Client())
    monkeypatch.setattr(reparse, "_page_record", lambda page: page["record"])
    monkeypatch.setattr(reparse, "load_settings", lambda: SimpleNamespace(
        notion_token="test-token", notion_rps=2.5, db_id=lambda key: "db",
        cloud_store=SimpleNamespace(d1_enabled=lambda: True),
    ))
    reparse.sync_d1(journal, receipts)
    reparse.sync_d1(journal, receipts)
    result = [tuple(row) for row in conn.execute(
        "SELECT fiscal_period_end,consolidated,net_sales,stock_id,doc_id FROM jss_financials "
        "ORDER BY fiscal_period_end"
    )]
    doc_id = "140120260917537640" if source == "TDnet" else "S100YNQJ"
    assert result[0] == ("2025-03-31", "単体", 117_513_000_000, 1, doc_id)
    assert len(result) == (2 if stored_hash == "b" * 64 else 1)
