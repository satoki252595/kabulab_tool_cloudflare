"""edinet_dps_history の書込規則のテスト (#703)。

既存行は空欄だけ埋め、値は上書きしない。行が無い期は配当だけの行を作る。
配当要素が無い書類も処理済みの印 (fact) を残し、再処理が先頭で詰まらない。
"""

from __future__ import annotations

from datetime import date

import pandas as pd
import pytest
from jp_stock_pipeline.cloud_store import per_share_facts
from jp_stock_pipeline.http import FetchError
from jp_stock_pipeline.jobs.edinet_dps_history import (
    RECHECK_REASON,
    _TARGETS_SQL,
    _apply_history,
    _changed_year_end,
    _fact_rows,
    _is_source_not_found,
    _prioritize_by_company,
    _record_absence,
    _resolve_absence,
    _with_real_period_ends,
)
from test_ops_slo import _FakeStore

TARGET = {
    "doc_id": "S100TEST",
    "code": "7203",
    "fiscal_period_end": "2026-03-31",
    "consolidated": "単体",
    "disclosed_at": 1796000000,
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


class TestChangedYearEnd:
    """決算期を変えた会社の前の期は、1年ずつ引いても実際の期末にならない。"""

    DOC = {"periodStart": "2024-05-01"}

    def test_期末が毎年同じなら従来どおり(self) -> None:
        ends = {date(2023, 4, 30), date(2024, 4, 30), date(2025, 4, 30)}
        assert not _changed_year_end(self.DOC, date(2025, 4, 30), ends)

    def test_うるう年の2月末は変更とみなさない(self) -> None:
        ends = {date(2024, 2, 29), date(2025, 2, 28)}
        assert not _changed_year_end({"periodStart": "2024-03-01"}, date(2025, 2, 28), ends)
        assert not _changed_year_end({"periodStart": "2023-03-01"}, date(2024, 2, 29), ends)

    def test_前の期に別の期末があれば変更とみなす(self) -> None:
        ends = {date(2023, 10, 31), date(2024, 4, 30), date(2025, 4, 30)}
        assert _changed_year_end(self.DOC, date(2025, 4, 30), ends)

    def test_書類より後の変更は関係ない(self) -> None:
        assert not _changed_year_end(self.DOC, date(2025, 4, 30), {date(2025, 12, 31)})

    def test_1年でない期と開始日の無い書類は日付を確かめる(self) -> None:
        assert _changed_year_end({"periodStart": "2023-11-01"}, date(2024, 4, 30), set())
        assert _changed_year_end({"periodStart": None}, date(2024, 4, 30), set())

    def test_期末は文脈の日付を使い決まらなければ失敗にする(self) -> None:
        ref = "Prior1YearDuration_NonConsolidatedMember"
        tidy = pd.DataFrame({"context_ref": [ref, ref], "period_end": ["2023-10-31"] * 2})
        item = _item("2023-04-30", 11.0)
        fixed = _with_real_period_ends(tidy, [item])
        assert [(i["fiscal_period_end"], i["value"]) for i in fixed] == [(date(2023, 10, 31), 11.0)]
        for ends in (["", ""], ["2023-10-31", "2023-04-30"]):
            with pytest.raises(ValueError, match="期末日"):
                _with_real_period_ends(tidy.assign(period_end=ends), [item])


class TestRecheck:
    def test_印をrecheckにした書類は対象に戻り誤った期だけ印が残る(self) -> None:
        store = _FakeStore()
        store.query(
            "INSERT INTO jss_financials (code, fiscal_period_end, disclosure_type,"
            " stock_id, consolidated, disclosed_at, doc_id, source, license_tag,"
            " fetched_at, quality)"
            " VALUES ('7203','2026-03-31','本決算',42,'単体',1796000000,'S100TEST',"
            " 'EDINET','commercial-ok',1,'正常')"
        )
        assert [r["recheck"] for r in store.query(_TARGETS_SQL)] == [0]
        wrong = [_item("2026-03-31", 25.0), _item("2025-03-31", 22.0)]
        per_share_facts.write(store, _fact_rows(TARGET, wrong, raw_sha256="sha", fetched_at=1))
        assert store.query(_TARGETS_SQL) == []
        store.query("UPDATE jss_per_share_facts SET diagnostic_reason = ?", [RECHECK_REASON])
        assert [r["recheck"] for r in store.query(_TARGETS_SQL)] == [1]
        right = [_item("2026-03-31", 25.0), _item("2025-06-30", 22.0)]
        per_share_facts.write(store, _fact_rows(TARGET, right, raw_sha256="sha", fetched_at=2))
        assert store.query(_TARGETS_SQL) == []
        left = store.query(
            "SELECT fiscal_period_end FROM jss_per_share_facts WHERE diagnostic_reason = ?",
            [RECHECK_REASON])
        assert [r["fiscal_period_end"] for r in left] == ["2025-03-31"]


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


class TestSourceAbsence:
    """本文404の観測台帳 (#708)。終端条件は ir_pdf_source_absence と同じ。"""

    NOT_FOUND = FetchError(
        "EDINET 書類取得エラーレスポンス: docID=S100TEST type=1 "
        "body=b'{\\r\\n  \"metadata\": {\\r\\n    \"status\": \"404\","
        "\\r\\n    \"message\": \"Not Found\"\\r\\n  }\\r\\n}'"
    )

    def test_404だけを原本不在と判定する(self) -> None:
        assert _is_source_not_found(self.NOT_FOUND)
        assert not _is_source_not_found(FetchError("EDINET 書類一覧 HTTP 状態不正"))
        assert not _is_source_not_found(FetchError("tidy 変換失敗のため抽出できない"))

    def _financial(self, store) -> None:
        store.query(
            "INSERT INTO jss_financials (code, fiscal_period_end, disclosure_type,"
            " stock_id, consolidated, disclosed_at, doc_id, source, license_tag,"
            " fetched_at, quality)"
            " VALUES ('7203','2026-03-31','本決算',42,'単体',1796000000,'S100TEST',"
            " 'EDINET','commercial-ok',1,'正常')"
        )

    def test_3日かつ48時間を満たすまで対象に残り終端で外れる(self) -> None:
        from datetime import datetime, timedelta

        store = _FakeStore()
        self._financial(store)
        target = {"doc_id": "S100TEST", "code": "7203"}
        from jp_stock_pipeline.models import JST

        day1 = datetime(2026, 12, 2, 12, 0, tzinfo=JST)
        _record_absence(store, target, now=day1)
        _record_absence(store, target, now=day1 + timedelta(hours=2))
        rows = store.query("SELECT observed_days FROM edinet_dps_source_absence")
        assert rows[0]["observed_days"] == 1  # 同日は1日として数える
        assert [r["doc_id"] for r in store.query(_TARGETS_SQL)] == ["S100TEST"]

        _record_absence(store, target, now=day1 + timedelta(days=1))
        _record_absence(store, target, now=day1 + timedelta(days=2, hours=1))
        rows = store.query("SELECT observed_days FROM edinet_dps_source_absence")
        assert rows[0]["observed_days"] == 3
        assert store.query(_TARGETS_SQL) == []  # 終端: 対象から外れる

    def test_取得できたら解消され対象に戻る(self) -> None:
        from datetime import datetime, timedelta

        from jp_stock_pipeline.models import JST

        store = _FakeStore()
        self._financial(store)
        target = {"doc_id": "S100TEST", "code": "7203"}
        day1 = datetime(2026, 12, 2, 12, 0, tzinfo=JST)
        for offset in (0, 1, 2):
            _record_absence(store, target, now=day1 + timedelta(days=offset, hours=offset))
        assert store.query(_TARGETS_SQL) == []
        _resolve_absence(store, "S100TEST", now=day1 + timedelta(days=3))
        assert [r["doc_id"] for r in store.query(_TARGETS_SQL)] == ["S100TEST"]
