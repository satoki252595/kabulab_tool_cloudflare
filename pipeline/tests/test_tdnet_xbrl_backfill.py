"""短信 XBRL の取り込み漏れの判定・再取得・点検。

2026-11-12・13 の決算集中日に約 1,000 件が欠けたまま誰も気付かなかった。
「取り込み自体が無い短信」を数えること、翌日に取り直すこと、取得元に無いものを
作らずに分けることを固定する。書類 ID と銘柄コードは合成値。
"""

from __future__ import annotations

import argparse
import logging
from datetime import date, datetime, timedelta
from types import SimpleNamespace

import pytest

from jp_stock_pipeline import http
from jp_stock_pipeline.cloud_store import source_absence
from jp_stock_pipeline.config import load_settings
from jp_stock_pipeline.http import FetchError
from jp_stock_pipeline.jobs import ops_check, runner, tdnet_xbrl_gap
from jp_stock_pipeline.jobs import tdnet_xbrl_backfill as mod
from jp_stock_pipeline.jobs.runner import JobContext
from jp_stock_pipeline.models import JST
from jp_stock_pipeline.notion.client import NotionClient
from jp_stock_pipeline.notion.file_upload import RawUploadError
from test_ops_slo import _FakeStore

TODAY = date(2026, 12, 24)
NOW = datetime(2026, 12, 24, 22, 10, tzinfo=JST)
TITLE = "2027年３月期 第３四半期決算短信〔日本基準〕（連結）"


def _doc(day: date, n: int) -> str:
    return f"1401{day:%Y%m%d}{n:06d}"


def _list(store, day: date, n: int, *, code: str = "10010", title: str = TITLE,
          xbrl: bool = True, hour: int = 15) -> str:
    """TDnet 一覧の写しに 1 件載せ、書類 ID を返す。"""
    doc_id = _doc(day, n)
    base = "https://webapi.yanoshin.jp/rd.php?https://www.release.tdnet.info/inbs"
    store.query(
        "INSERT INTO ir_disclosures (tdnet_id, company_code, title, pubdate, document_url, xbrl_url)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        [
            f"t{day:%m%d}{n}", code, title,
            int(datetime(day.year, day.month, day.day, hour, tzinfo=JST).timestamp()),
            f"{base}/{doc_id}.pdf",
            f"{base}/0812{day:%Y%m%d}{n:06d}.zip" if xbrl else None,
        ],
    )
    return doc_id


def _ledger(store, day: date, sha: str, *, doc_id: str | None, last: int = 1) -> None:
    store.query(
        "INSERT INTO jss_raw_files (sha256, r2_bucket, r2_key, source, datatype, scope, doc_id,"
        " code, data_date, ext, size_bytes, license_tag, convert_status, first_fetched_at,"
        " last_fetched_at) VALUES (?, 'b', ?, 'TDnet', 'tdnet_xbrl', '1001', ?, '1001', ?, 'zip',"
        " 1, 'factual-cite', '済', 1, ?)",
        [sha, sha, doc_id, day.isoformat(), last],
    )


def _forecast(store, day: date, doc_id: str) -> None:
    store.query(
        "INSERT INTO jss_financial_forecasts (code, doc_id, forecast_scope, consolidated,"
        " source_period_end, source_disclosure_type, disclosed_at, source, license_tag, fetched_at)"
        " VALUES ('1001', ?, 'current_year', '連結', '2026-09-30', '2Q', ?, 'TDnet',"
        " 'factual-cite', 1)",
        [doc_id, int(datetime(day.year, day.month, day.day, 15, tzinfo=JST).timestamp())],
    )


class TestGap:
    DAY = date(2026, 11, 13)

    def _missing(self, store) -> list[str]:
        gap = tdnet_xbrl_gap.load_gap(store, date(2026, 11, 1), date(2026, 11, 30))
        assert gap.unusable == ()
        return [item.doc_id for item in gap.missing]

    def test_財務にも会社予想にも無い短信だけを新しい順に返す(self) -> None:
        store = _FakeStore()
        early = _list(store, self.DAY, 1, hour=13)
        late = _list(store, self.DAY, 2, code="10020", hour=16)
        _forecast(store, self.DAY, _list(store, self.DAY, 3))
        in_financials = _list(store, self.DAY, 4, code="10030")
        store.query(
            "INSERT INTO jss_financials (code, fiscal_period_end, disclosure_type, consolidated,"
            " disclosed_at, doc_id, source, license_tag, fetched_at, quality)"
            " VALUES ('1003','2026-09-30','2Q','連結',?,?,'TDnet','factual-cite',1,'正常')",
            [int(datetime(2026, 11, 13, 15, tzinfo=JST).timestamp()), in_financials],
        )
        _list(store, self.DAY, 5, title="業績予想の修正に関するお知らせ")
        _list(store, self.DAY, 6, xbrl=False)
        _list(store, date(2026, 10, 31), 7)
        assert self._missing(store) == [late, early]

    def test_決算を省いた四半期短信も短信として扱う(self) -> None:
        store = _FakeStore()
        doc_id = _list(store, self.DAY, 1, title="2027年３月期 第１四半期短信〔日本基準〕（連結）")
        assert self._missing(store) == [doc_id]

    def test_原本だけで数値の無い短信は1度だけ取り直す(self, caplog) -> None:
        """原本の保管と数値の保存の間で止まった回は、原本だけが残る（2026-12-24 に実例）。"""
        store = _FakeStore()
        cut_off = _list(store, self.DAY, 1)
        _ledger(store, self.DAY, "a", doc_id=cut_off)
        # 2026-09-10 までの原本は書類 ID が無く、会社予想が入っていない。
        unnamed = _list(store, self.DAY, 2)
        _ledger(store, self.DAY, "b", doc_id=None)
        assert sorted(self._missing(store)) == [cut_off, unnamed]
        # 取り直しても数値が無ければ、毎晩は取り直さず、外したことを知らせる。
        store.query("UPDATE jss_raw_files SET doc_id = ?, last_fetched_at = 2 WHERE sha256 = 'b'",
                    [unnamed])
        with caplog.at_level(logging.WARNING):
            assert self._missing(store) == [cut_off]
        assert unnamed in caplog.text

    def test_分割して読んでも取りこぼさない(self, monkeypatch) -> None:
        monkeypatch.setattr(tdnet_xbrl_gap, "_PAGE", 2)
        store = _FakeStore()
        docs = [_list(store, self.DAY, n, code=f"10{n:02d}0") for n in range(1, 8)]
        for doc_id in docs[:3]:
            _forecast(store, self.DAY, doc_id)
        for n, doc_id in enumerate(docs[3:6]):
            _ledger(store, self.DAY, f"sha{n}", doc_id=doc_id, last=2)
        assert self._missing(store) == docs[6:]

    def test_取得先を特定できない行は黙って捨てない(self) -> None:
        store = _FakeStore()
        _list(store, self.DAY, 1, code="1001")
        gap = tdnet_xbrl_gap.load_gap(store, self.DAY, self.DAY)
        assert gap.missing == ()
        assert gap.listed == 1
        assert "銘柄コード" in gap.unusable[0]


def _args(**kw) -> argparse.Namespace:
    base = {"date": None, "since": None, "until": None, "limit": None,
            "shard": (1, 1), "budget_min": 60.0}
    return argparse.Namespace(**{**base, **kw})


class TestSelection:
    def test_取得先はJPXの銘柄別フォルダ(self) -> None:
        store = _FakeStore()
        day = date(2026, 11, 13)
        _list(store, day, 12)
        target = tdnet_xbrl_gap.load_gap(store, day, day).missing[0]
        assert mod.jpx_xbrl_url(target) == (
            "https://www2.jpx.co.jp/disc/10010/081220261113000012.zip"
        )

    def test_分担は銘柄ごとに必ず1つ(self) -> None:
        codes = [f"{n:04d}" for n in range(1000, 1300)]
        for code in codes:
            assert sum(mod.in_shard(code, (i, 3)) for i in (1, 2, 3)) == 1
        counts = [sum(mod.in_shard(code, (i, 3)) for code in codes) for i in (1, 2, 3)]
        assert min(counts) > 60  # 極端に偏らない

    @pytest.mark.parametrize("value", ["0/3", "4/3", "1", "a/b", "1/0"])
    def test_分担の書式違いは始めない(self, value) -> None:
        with pytest.raises(argparse.ArgumentTypeError):
            mod.parse_shard(value)

    def test_既定は前日までの45日で当日は指定できない(self) -> None:
        assert mod.resolve_period(_args(), TODAY) == (date(2026, 11, 9), date(2026, 12, 23))
        assert mod.resolve_period(_args(date=date(2026, 11, 13)), TODAY) == (
            date(2026, 11, 13), date(2026, 11, 13)
        )
        with pytest.raises(ValueError, match="当日"):
            mod.resolve_period(_args(until=TODAY), TODAY)
        with pytest.raises(ValueError, match="逆"):
            mod.resolve_period(_args(since=TODAY, until=date(2026, 12, 1)), TODAY)
        with pytest.raises(ValueError, match="同時"):
            mod.resolve_period(_args(date=date(2026, 11, 13), since=date(2026, 11, 1)), TODAY)


class TestBackfill:
    DAY = date(2026, 12, 22)

    def _run(self, monkeypatch, tmp_path, store, process, **args) -> JobContext:
        ctx = JobContext(
            settings=load_settings(
                env={"RAW_DATA_DIR": str(tmp_path), "NOTION_TOKEN": "t"}, dry_run=False
            ),
            client=NotionClient(None, rps=1000.0, dry_run=True),
            args=_args(**args),
        )
        ctx.cloud = SimpleNamespace(prefetch_stock_ids=lambda codes: len(codes))
        monkeypatch.setattr(mod, "D1Store", lambda settings, *, writer: store)
        monkeypatch.setattr(mod, "now_jst", lambda: NOW)
        monkeypatch.setattr(mod, "_load_master_map", lambda _ctx: ({"1001": "master"}, True))
        monkeypatch.setattr(mod, "_load_sha_map", lambda _ctx, day: {})
        monkeypatch.setattr(mod, "MIN_FETCH_INTERVAL_SECONDS", 0.0)
        monkeypatch.setattr(
            mod, "_process_financial_xbrl",
            lambda _ctx, record, url, **kw: process(_ctx, record, url, kw),
        )
        self.ctx = ctx
        mod.execute(ctx)
        return ctx

    def test_未取得の短信を新しい順に保存する(self, monkeypatch, tmp_path) -> None:
        store = _FakeStore()
        old = _list(store, date(2026, 12, 21), 1)
        new = _list(store, self.DAY, 2)
        seen = []

        def process(_ctx, record, url, kw):
            seen.append((record.doc_id, record.code, record.doc_type, url, kw["master_id"],
                         kw["sha_map_date"]))
            return True

        ctx = self._run(monkeypatch, tmp_path, store, process)
        base = "https://www2.jpx.co.jp/disc/10010"
        assert seen == [
            (new, "1001", "短信", f"{base}/081220261222000002.zip", "master", self.DAY),
            (old, "1001", "短信", f"{base}/081220261221000001.zip", "master", date(2026, 12, 21)),
        ]
        assert (ctx.processed, ctx.failed) == (2, 0)

    def test_404は台帳へ残し値を作らず次へ進む(self, monkeypatch, tmp_path) -> None:
        store = _FakeStore()
        gone = _list(store, self.DAY, 2)
        _list(store, self.DAY, 1, hour=9)

        def process(_ctx, record, url, kw):
            if record.doc_id == gone:
                raise FetchError("取得失敗", status_code=404)
            return True

        ctx = self._run(monkeypatch, tmp_path, store, process)
        assert (ctx.processed, ctx.failed) == (1, 0)
        rows = store.query("SELECT doc_id, code, observed_days, resolved_at"
                           " FROM tdnet_xbrl_source_absence")
        assert rows == [{"doc_id": gone, "code": "1001", "observed_days": 1, "resolved_at": None}]

    def test_後日取得できたら不在の観測を解消する(self, monkeypatch, tmp_path) -> None:
        store = _FakeStore()
        doc_id = _list(store, self.DAY, 1)
        source_absence.record(store, source_absence.TDNET_XBRL, doc_id=doc_id, code="1001",
                              now=NOW - timedelta(days=1))
        self._run(monkeypatch, tmp_path, store, lambda *a: True)
        assert source_absence.open_doc_ids(store, source_absence.TDNET_XBRL) == set()

    def test_全件が取得元に無いときは空振りの成功にしない(self, monkeypatch, tmp_path) -> None:
        store = _FakeStore()
        _list(store, self.DAY, 1)

        def process(*a):
            raise FetchError("取得失敗", status_code=404)

        ctx = self._run(monkeypatch, tmp_path, store, process)
        assert ctx.verified_zero_status == runner.STATUS_OUTSIDE_SCOPE

    def test_404が続いたら置き場所の変更を疑って止める(self, monkeypatch, tmp_path) -> None:
        store = _FakeStore()
        for n in range(1, 21):
            _list(store, self.DAY, n, code=f"10{n:02d}0")
        calls = []

        def process(_ctx, record, url, kw):
            calls.append(record.doc_id)
            raise FetchError("取得失敗", status_code=404)

        with pytest.raises(RuntimeError, match="置き場所"):
            self._run(monkeypatch, tmp_path, store, process)
        assert len(calls) == mod.MAX_CONSECUTIVE_ABSENT

    def test_前の回で無かった書類は後へ回し置き場所の変更とは数えない(
        self, monkeypatch, tmp_path
    ) -> None:
        """2026-12-25 の続きの回は、前の回の 404 が先頭に 10 件並び、6 分で止まった。"""
        store = _FakeStore()
        gone = [_list(store, self.DAY, n, code=f"10{n:02d}0") for n in range(11, 26)]
        found = _list(store, date(2026, 12, 21), 1)
        for doc_id in gone:
            source_absence.record(store, source_absence.TDNET_XBRL, doc_id=doc_id, code="1011",
                                  now=NOW - timedelta(days=1))
        calls = []

        def process(_ctx, record, url, kw):
            calls.append(record.doc_id)
            if record.doc_id != found:
                raise FetchError("取得失敗", status_code=404)
            return True

        ctx = self._run(monkeypatch, tmp_path, store, process)
        assert calls[0] == found
        assert sorted(calls[1:]) == sorted(gone)
        assert (ctx.processed, ctx.failed) == (1, 0)
        rows = store.query("SELECT DISTINCT observed_days FROM tdnet_xbrl_source_absence")
        assert rows == [{"observed_days": 2}]

    @pytest.mark.parametrize("error", [
        FetchError("取得失敗", status_code=403), FetchError("通信失敗"), RawUploadError("保管不明"),
    ])
    def test_拒否や障害や保管不明では次を取りに行かない(self, monkeypatch, tmp_path, error) -> None:
        store = _FakeStore()
        _list(store, self.DAY, 1)
        _list(store, self.DAY, 2)
        calls = []

        def process(_ctx, record, url, kw):
            calls.append(record.doc_id)
            raise error

        with pytest.raises(type(error)):
            self._run(monkeypatch, tmp_path, store, process)
        assert len(calls) == 1
        assert source_absence.open_doc_ids(store, source_absence.TDNET_XBRL) == set()

    def test_1書類の変換失敗では残りを止めない(self, monkeypatch, tmp_path) -> None:
        store = _FakeStore()
        broken = _list(store, self.DAY, 2)
        _list(store, self.DAY, 1, hour=9)

        def process(_ctx, record, url, kw):
            if record.doc_id == broken:
                raise ValueError("XBRL を読めない")
            return True

        ctx = self._run(monkeypatch, tmp_path, store, process)
        assert (ctx.processed, ctx.failed_codes) == (1, [broken])

    def test_保存先の失敗が続いたら止める(self, monkeypatch, tmp_path) -> None:
        store = _FakeStore()
        for n in range(1, 8):
            _list(store, self.DAY, n)
        calls = []

        def process(ctx, record, url, kw):
            calls.append(record.doc_id)
            ctx.cloud_failed += 1
            return True

        with pytest.raises(RuntimeError, match="続けて失敗"):
            self._run(monkeypatch, tmp_path, store, process)
        assert len(calls) == mod.MAX_CONSECUTIVE_STORE_FAILURES

    def test_時間の上限で止まり残りを知らせる(self, monkeypatch, tmp_path, caplog) -> None:
        store = _FakeStore()
        for n in range(1, 4):
            _list(store, self.DAY, n)
        with caplog.at_level(logging.INFO):
            ctx = self._run(monkeypatch, tmp_path, store,
                            lambda *a: pytest.fail("上限後の取得"), budget_min=0.0)
        assert ctx.processed == 0
        assert "時間切れで次回へ 3 件" in caplog.text

    def test_未取得が無ければ差分なしとして終わる(self, monkeypatch, tmp_path) -> None:
        store = _FakeStore()
        ctx = self._run(monkeypatch, tmp_path, store, lambda *a: pytest.fail("不要な取得"))
        assert ctx.verified_zero_status == runner.STATUS_VERIFIED_NO_CHANGE


class TestFetchStatus:
    """「原本が無い」(404) と「取れなかった」を文言ではなく値で区別する。"""

    @pytest.mark.parametrize("status", [403, 404])
    def test_4xxは状態を持つ(self, status) -> None:
        session = SimpleNamespace(get=lambda *a, **k: SimpleNamespace(status_code=status))
        with pytest.raises(FetchError) as raised:
            http.fetch("https://example.invalid/x.zip", session=session)
        assert raised.value.status_code == status

    def test_障害で再試行が尽きたときは状態を持たない(self, monkeypatch) -> None:
        monkeypatch.setattr(http._get.retry, "sleep", lambda seconds: None)
        calls = []
        session = SimpleNamespace(
            get=lambda *a, **k: calls.append(1) or SimpleNamespace(status_code=503)
        )
        with pytest.raises(FetchError) as raised:
            http.fetch("https://example.invalid/x.zip", session=session)
        assert raised.value.status_code is None
        assert len(calls) == http.MAX_ATTEMPTS


class TestOpsCheck:
    def _problems(self, store) -> list[str]:
        problems: list[str] = []
        ops_check._check_tanshin_xbrl_gap(store, problems, now=NOW)
        return problems

    def test_5日たっても無い短信だけを違反にする(self) -> None:
        store = _FakeStore()
        old = _list(store, TODAY - timedelta(days=5), 1)
        _list(store, TODAY - timedelta(days=4), 2)
        _list(store, TODAY - timedelta(days=46), 3)
        problems = self._problems(store)
        assert len(problems) == 1
        assert old in problems[0]
        assert " 1 件" in problems[0]

    def test_原本が無いと確認済みの書類は警告に分ける(self, caplog) -> None:
        store = _FakeStore()
        gone = _list(store, TODAY - timedelta(days=5), 1)
        for days in (3, 2, 1):
            source_absence.record(store, source_absence.TDNET_XBRL, doc_id=gone, code="1001",
                                  now=NOW - timedelta(days=days))
        with caplog.at_level(logging.WARNING):
            assert self._problems(store) == []
        assert gone in caplog.text
