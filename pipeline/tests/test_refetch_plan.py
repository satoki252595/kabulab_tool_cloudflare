"""欠測の自動再取得計画（refetch_plan）と ops_check からの接続のテスト。

ops_check は検知できても対処は Issue のみで、欠測が翌日以降も残っていた
（2026-11-24 実測: VWAP 日足 4 銘柄が 2 取引日以上遅れ）。計画は
「対象を絞れる冪等な手動入口があり、実際に埋まることを確認した欠測
だけ」を対象とし、上限超過・系統障害は自動で叩かないことを固定する。
"""

from __future__ import annotations

import json
from datetime import datetime

from jp_stock_pipeline.jobs import ops_check
from jp_stock_pipeline.jobs.refetch_plan import (
    MAX_VWAP_DAILY_CODES,
    RefetchRequest,
    vwap_daily_request,
    write_plan,
)
from jp_stock_pipeline.models import JST
from test_ops_slo import _FakeDailyR2, _FakeStore


class TestVwapDailyRequest:
    def test_欠測銘柄だけを日足再取得する(self) -> None:
        request = vwap_daily_request(["8139", "1788", "1788"], expected_date="2026-11-24")
        assert request == RefetchRequest(
            kind="vwap_daily",
            workflow="vwap-ingest.yml",
            inputs={"target": "daily", "daily_codes": "1788,8139"},
            reason="VWAP保存日足: 期待取引日 2026-11-24 に対し2取引日以上遅れ・欠落 2 銘柄",
        )

    def test_空と上限超過は計画しない(self) -> None:
        assert vwap_daily_request([], expected_date="2026-11-24") is None
        codes = [f"{1000 + i}" for i in range(MAX_VWAP_DAILY_CODES + 1)]
        assert vwap_daily_request(codes, expected_date="2026-11-24") is None

    def test_不正コードは計画しない(self) -> None:
        assert vwap_daily_request(["17 88"], expected_date="2026-11-24") is None
        assert vwap_daily_request(["1788,7203"], expected_date="2026-11-24") is None


class TestWritePlan:
    def test_計画JSONはworkflowとinputsを持つ(self, tmp_path) -> None:
        path = tmp_path / "plan.json"
        request = vwap_daily_request(["1788"], expected_date="2026-11-24")
        assert request is not None
        write_plan(str(path), [request])
        payload = json.loads(path.read_text(encoding="utf-8"))
        assert payload["requests"][0]["workflow"] == "vwap-ingest.yml"
        assert payload["requests"][0]["inputs"]["daily_codes"] == "1788"

    def test_計画なしは空リストを書く(self, tmp_path) -> None:
        path = tmp_path / "plan.json"
        write_plan(str(path), [])
        assert json.loads(path.read_text(encoding="utf-8")) == {"requests": []}


class TestOpsCheckWiring:
    NOW = datetime(2026, 11, 6, 23, 35, tzinfo=JST)

    def _store(self, codes=("7203", "7204", "7205")):
        store = _FakeStore()
        for i, code in enumerate(codes, start=1):
            store.query(
                "INSERT INTO core_stocks (id,code,is_active,instrument_type) VALUES (?,?,1,'equity')",
                [i, code],
            )
        return store

    def test_vwap欠測は再取得計画にも入る(self) -> None:
        problems: list[str] = []
        refetch: list[RefetchRequest] = []
        r2 = _FakeDailyR2({"7203": datetime(2026, 11, 6, 18, 30, tzinfo=JST),
                           "7204": datetime(2026, 11, 4, 18, 30, tzinfo=JST)})
        ops_check._check_vwap_daily_coverage(
            self._store(), r2, problems, now=self.NOW, refetch=refetch
        )
        assert len(problems) == 1
        assert len(refetch) == 1
        assert refetch[0].inputs == {"target": "daily", "daily_codes": "7204,7205"}

    def _holds_store(self, rows):
        store = self._store()
        store.query(
            "CREATE TABLE IF NOT EXISTS vwap_daily_holds (code TEXT PRIMARY KEY, reason_code TEXT,"
            " source_latest_bar TEXT, first_seen_run TEXT, last_seen_run TEXT,"
            " first_seen_at TEXT, last_seen_at TEXT, attempts INTEGER, resolved_at TEXT)"
        )
        for code, reason, attempts, last_seen, resolved in rows:
            store.query(
                "INSERT INTO vwap_daily_holds VALUES (?, ?, NULL, 'r1', 'r2', ?, ?, ?, ?)",
                [code, reason, last_seen, last_seen, attempts, resolved],
            )
        return store

    def test_hold継続銘柄は計画から外れ内訳が出る(self) -> None:
        store = self._holds_store([
            ("7204", "session", 2, "2026-11-05T21:53:00Z", None),
        ])
        problems: list[str] = []
        refetch: list[RefetchRequest] = []
        r2 = _FakeDailyR2({"7203": datetime(2026, 11, 6, 18, 30, tzinfo=JST),
                           "7204": datetime(2026, 11, 4, 18, 30, tzinfo=JST)})
        ops_check._check_vwap_daily_coverage(store, r2, problems, now=self.NOW, refetch=refetch)
        assert len(problems) == 1
        assert "HOLD継続で再取得対象外=1 (session 1: 7204)" in problems[0]
        assert len(refetch) == 1
        assert refetch[0].inputs == {"target": "daily", "daily_codes": "7205"}

    def test_hold初回観測と再確認期限後は計画に残る(self) -> None:
        r2 = _FakeDailyR2({"7203": datetime(2026, 11, 6, 18, 30, tzinfo=JST),
                           "7204": datetime(2026, 11, 4, 18, 30, tzinfo=JST)})
        for rows in (
            [("7204", "session", 1, "2026-11-05T21:53:00Z", None)],
            [("7204", "session", 3, "2026-10-28T21:53:00Z", None)],
            [("7204", "session", 3, "2026-11-05T21:53:00Z", "2026-11-06T00:00:00Z")],
        ):
            problems: list[str] = []
            refetch: list[RefetchRequest] = []
            ops_check._check_vwap_daily_coverage(
                self._holds_store(rows), r2, problems, now=self.NOW, refetch=refetch
            )
            assert len(problems) == 1
            assert "再取得対象外" not in problems[0]
            assert refetch[0].inputs == {"target": "daily", "daily_codes": "7204,7205"}

    def test_当日書込0の系統障害は再取得しない(self) -> None:
        problems: list[str] = []
        refetch: list[RefetchRequest] = []
        stamp = datetime(2026, 11, 5, 18, 30, tzinfo=JST)
        r2 = _FakeDailyR2({"7203": stamp, "7204": stamp, "7205": stamp})
        ops_check._check_vwap_daily_coverage(
            self._store(), r2, problems, now=self.NOW, refetch=refetch
        )
        assert len(problems) == 1
        assert refetch == []

    def test_refetch未指定なら従来どおり判定だけする(self) -> None:
        problems: list[str] = []
        r2 = _FakeDailyR2({"7203": datetime(2026, 11, 6, 18, 30, tzinfo=JST)})
        ops_check._check_vwap_daily_coverage(self._store(), r2, problems, now=self.NOW)
        assert len(problems) == 1
