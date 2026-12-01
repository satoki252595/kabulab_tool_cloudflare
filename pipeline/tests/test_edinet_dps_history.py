"""edinet_dps_history の書込規則のテスト (#703)。

既存行は空欄だけ埋め、値は上書きしない。行が無い期は配当だけの行を作る。
配当要素が無い書類も処理済みの印 (fact) を残し、再処理が先頭で詰まらない。
"""

from __future__ import annotations

from datetime import date

from jp_stock_pipeline.cloud_store import per_share_facts
from jp_stock_pipeline.jobs.edinet_dps_history import (
    _apply_history,
    _fact_rows,
    _prioritize_by_company,
)
from test_ops_slo import _FakeStore

TARGET = {
    "doc_id": "S100TEST",
    "code": "7203",
    "fiscal_period_end": "2026-03-31",
    "consolidated": "単体",
    "disclosed_at": 1796000000,
    "license_tag": "commercial-ok",
    "stock_id": 42,
    "data_date": "2026-06-25",
}


def _item(period: str, value: float) -> dict:
    return {
        "fiscal_period_end": date.fromisoformat(period),
        "consolidated": "単体",
        "value": value,
        "element": "DividendPaidPerShareSummaryOfBusinessResults",
        "context_refs": ["Prior1YearDuration_NonConsolidatedMember"],
        "source_context_kind": "prior_restated",
    }


class TestApplyHistory:
    def test_空欄だけ埋めて既存値は上書きしない(self) -> None:
        store = _FakeStore()
        store.query(
            "INSERT INTO jss_financials (code, fiscal_period_end, disclosure_type,"
            " stock_id, consolidated, dps_actual, source, license_tag, fetched_at, quality)"
            " VALUES ('7203','2025-03-31','本決算',42,'単体',NULL,'EDINET','commercial-ok',1,'正常'),"
            " ('7203','2024-03-31','本決算',42,'単体',99,'EDINET','commercial-ok',1,'正常')"
        )
        filled, inserted = _apply_history(
            store, TARGET,
            [_item("2025-03-31", 22.0), _item("2024-03-31", 20.0), _item("2023-03-31", 18.0)],
            raw_sha256="sha", raw_page_id="page", fetched_at=1796100000,
        )
        assert (filled, inserted) == (1, 1)
        rows = {
            row["fiscal_period_end"]: row["dps_actual"]
            for row in store.query(
                "SELECT fiscal_period_end, dps_actual FROM jss_financials WHERE code='7203'")
        }
        assert rows == {
            "2025-03-31": 22.0,
            "2024-03-31": 99.0,
            "2023-03-31": 18.0,
        }

    def test_fact行と印が書ける(self) -> None:
        store = _FakeStore()
        rows = _fact_rows(TARGET, [_item("2025-03-31", 22.0)], raw_sha256="sha", fetched_at=1)
        per_share_facts.write(store, rows)
        marker = _fact_rows(TARGET, [], raw_sha256="sha", fetched_at=1)
        per_share_facts.write(store, marker)
        facts = store.query(
            "SELECT fiscal_period_end, value, source_context_kind, diagnostic_reason"
            " FROM jss_per_share_facts ORDER BY fiscal_period_end")
        assert [(f["fiscal_period_end"], f["value"]) for f in facts] == [
            ("2025-03-31", 22.0),
            ("2026-03-31", None),
        ]
        assert all(f["diagnostic_reason"] == "dps_history_backfill" for f in facts)


class TestPrioritizeByCompany:
    def test_各社の最古が先にそろい同順位は提出順を保つ(self) -> None:
        day = date(2023, 6, 1)
        # disclosed_at 昇順の入力: A(2023), A(2024), B(2024), B(2025), A(2025)
        valid = [
            (day, {"code": "1001", "doc_id": "a1"}),
            (day, {"code": "1001", "doc_id": "a2"}),
            (day, {"code": "2002", "doc_id": "b1"}),
            (day, {"code": "2002", "doc_id": "b2"}),
            (day, {"code": "1001", "doc_id": "a3"}),
        ]
        ordered = [target["doc_id"] for _, target in _prioritize_by_company(valid)]
        assert ordered == ["a1", "b1", "a2", "b2", "a3"]
