"""EDINET の原本と ④ 開示書類の抜けを埋めるジョブ。

2026-07-13〜17 は日次ジョブが動かず、その週の書類は原本も ④ の行も無いままだった。
足りない書類だけを日次ジョブと同じ処理へ渡すこと、保管の結果が分からないときに先へ
進まないことを固定する。書類 ID・証券コード・EDINET コードは合成値。
"""

from __future__ import annotations

import argparse
from datetime import date, datetime, timedelta

import pytest
from _doubles import SqliteD1

from jp_stock_pipeline.cloud_store import schema as D1Schema
from jp_stock_pipeline.config import load_settings
from jp_stock_pipeline.http import FetchError
from jp_stock_pipeline.jobs import edinet_fill as mod
from jp_stock_pipeline.jobs.runner import STATUS_VERIFIED_NO_CHANGE, JobContext
from jp_stock_pipeline.licensing import LicenseTag
from jp_stock_pipeline.models import JST, Source
from jp_stock_pipeline.notion import file_upload
from jp_stock_pipeline.notion import schema as S
from jp_stock_pipeline.notion.client import NotionClient, NotionUnknownResultError
from jp_stock_pipeline.rawstore import save_raw

NOW = datetime(2026, 12, 24, 5, 50, tzinfo=JST)
YESTERDAY = date(2026, 12, 23)
BEFORE = YESTERDAY - timedelta(days=1)
CSV, PDF, XBRL = mod.TYPE_CSV, mod.TYPE_PDF, mod.TYPE_XBRL


def _args(**kw) -> argparse.Namespace:
    base = {
        "date": None, "since": BEFORE, "until": None, "limit": None,
        "financial_only": False, "holdings_only": False, "shard": (1, 1), "budget_min": 100.0,
    }
    return argparse.Namespace(**(base | kw))


HALF_YEAR = ("2026-04-01", "2026-09-30")


def _doc(doc_id: str, day: date, *, kind: str = "160", **kw) -> dict:
    """一覧の 1 件。既定は証券コード付きの半期報告書。"""
    base = {
        "docID": doc_id, "docTypeCode": kind, "secCode": "10010", "edinetCode": "E00001",
        "periodStart": HALF_YEAR[0], "periodEnd": HALF_YEAR[1],
        "issuerEdinetCode": None, "ordinanceCode": "010", "formCode": "043A00",
        "submitDateTime": f"{day} 15:30", "csvFlag": "1", "pdfFlag": "1",
        "withdrawalStatus": "0", "docInfoEditStatus": "0", "disclosureStatus": "0",
    }
    return base | kw


def _holding(doc_id: str, day: date) -> dict:
    return _doc(doc_id, day, kind="350", secCode=None, issuerEdinetCode="E00001", csvFlag="0")


def _financial(doc_id: str, at: datetime, *, period_end: str = HALF_YEAR[1], **values) -> tuple:
    """D1 の財務の行。値を渡さなければ売上高だけを持つ。"""
    row = {
        "code": "1001", "fiscal_period_end": period_end, "disclosure_type": "中間",
        "consolidated": "連結", "disclosed_at": int(at.timestamp()), "doc_id": doc_id,
        "source": "EDINET", "license_tag": "commercial-ok", "fetched_at": 0, "quality": "正常",
    } | (values or {"net_sales": 1.0})
    names = ", ".join(row)
    return f"INSERT INTO jss_financials ({names}) VALUES ({', '.join('?' * len(row))})", tuple(row.values())


class _World:
    """EDINET の一覧・⑤・④・D1 の代わり。日次ジョブへ渡した書類を順に残す。

    `financials` を渡さなければ、保管済みの書類はすべて財務の行に反映済みとする。
    """

    def __init__(self, monkeypatch, tmp_path, lists: dict[date, list[dict]],
                 stored: dict[str, tuple[int, ...]] | None = None,
                 rows: set[str] | None = None,
                 financials: list[tuple] | None = None) -> None:
        self.lists, self.stored, self.rows = lists, stored or {}, rows or set()
        if financials is None:
            financials = [
                _financial(doc_id, datetime(2026, 12, 23, 15, 30, tzinfo=JST))
                for doc_id in self.stored
            ]
        store = SqliteD1(ddl=D1Schema.SCHEMA_STATEMENTS, seed=tuple(financials))
        monkeypatch.setattr(mod, "D1Store", lambda settings, *, writer: store)
        self.events: list[tuple] = []
        self.errors: dict[str, Exception] = {}
        self.ctx = JobContext(
            settings=load_settings(
                env={"RAW_DATA_DIR": str(tmp_path), "NOTION_TOKEN": "t"}, dry_run=False
            ),
            client=NotionClient(None, rps=1000.0, dry_run=True), args=_args(),
        )
        monkeypatch.setattr(self.ctx, "upload_raw", self._upload)
        monkeypatch.setattr(mod, "now_jst", lambda: NOW)
        monkeypatch.setattr(mod, "LIST_INTERVAL_SECONDS", 0.0)
        monkeypatch.setattr(mod.json_to_parquet, "convert_artifact", lambda artifact, kind: None)
        monkeypatch.setattr(
            mod.edinet_daily, "_load_master_maps",
            lambda _ctx: ({"1001": "master"}, {"E00001": "1001"}, True),
        )
        monkeypatch.setattr(mod.edinet, "list_documents", self._list)
        monkeypatch.setattr(mod.file_upload, "load_raw_day", self._raw_day)
        monkeypatch.setattr(mod.upsert, "load_disclosure_page_entries", self._disclosures)
        monkeypatch.setattr(mod.edinet_daily, "_process_document", self._process)

    def _list(self, settings, day):
        artifact = save_raw(
            str(day).encode(), source=Source.EDINET, datatype="documents_list", scope="ALL",
            data_date=day, url="https://example.invalid/list", ext="json",
            license_tag=LicenseTag.COMMERCIAL_OK, base_dir=settings.raw_data_dir,
        )
        return artifact, self.lists.get(day, [])

    def _raw_day(self, client, settings, *, source, data_date):
        assert source is Source.EDINET
        urls = {
            mod.edinet.document_url(doc_id, kind)
            for doc_id, kinds in self.stored.items() for kind in kinds
        }
        return file_upload.RawDay({}, frozenset(urls))

    def _disclosures(self, client, settings, *, disclosed_date):
        return {doc_id: (f"page-{doc_id}", {}) for doc_id in self.rows}

    def _upload(self, artifact, *, sha_map=None, sha_map_date=None):
        self.events.append(("一覧", sha_map_date))
        return f"list-{sha_map_date}"

    def _process(self, ctx, doc, list_page_id, **kw):
        assert (kw["master_map_ok"], kw["disc_map_ok"]) == (True, True)
        assert list_page_id == f"list-{kw['target_date']}"
        self.events.append((doc["docID"], tuple(kw["disc_map"])))
        if doc["docID"] in self.errors:
            raise self.errors[doc["docID"]]

    def run(self, **args) -> JobContext:
        self.ctx.args = _args(**args)
        mod.execute(self.ctx)
        return self.ctx

    @property
    def processed(self) -> list[str]:
        return [event[0] for event in self.events if event[0] != "一覧"]


def test_財務書類を先に新しい日から埋め大量保有は後へ回す(monkeypatch, tmp_path) -> None:
    world = _World(monkeypatch, tmp_path, {
        YESTERDAY: [_holding("S1", YESTERDAY), _doc("S2", YESTERDAY)],
        BEFORE: [_doc("S3", BEFORE), _holding("S4", BEFORE)],
    })
    ctx = world.run()
    assert world.events == [
        ("一覧", YESTERDAY), ("S2", ()), ("一覧", BEFORE), ("S3", ()), ("S1", ()), ("S4", ()),
    ]
    assert (ctx.processed, ctx.failed) == (4, 0)


def test_財務書類だけの指定では大量保有を数えず残件にもしない(monkeypatch, tmp_path) -> None:
    world = _World(monkeypatch, tmp_path, {
        YESTERDAY: [_holding("S1", YESTERDAY), _doc("S2", YESTERDAY)],
        BEFORE: [_holding("S3", BEFORE)],
    })
    ctx = world.run(financial_only=True)
    assert world.events == [("一覧", YESTERDAY), ("S2", ())]
    assert (ctx.processed, ctx.failed) == (1, 0)


def test_大量保有だけの指定では財務書類を数えず残件にもしない(monkeypatch, tmp_path) -> None:
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [_holding("S1", YESTERDAY), _doc("S2", YESTERDAY)]})
    ctx = world.run(holdings_only=True)
    assert [event for event in world.events if event[0] != "一覧"] == [("S1", ())]
    assert (ctx.processed, ctx.failed) == (1, 0)


def test_財務だけと大量保有だけは同時に指定できない() -> None:
    with pytest.raises(SystemExit):
        mod.main(["--financial-only", "--holdings-only"])


def test_分担しても全件をちょうど1回ずつ扱い同じ会社は同じ分担に入る(monkeypatch, tmp_path) -> None:
    companies = [f"{n:04d}" for n in range(1001, 1013)]
    lists = {
        day: [_doc(f"{day.day}-{code}", day, secCode=f"{code}0") for code in companies]
        for day in (BEFORE, YESTERDAY)
    }
    lists[YESTERDAY].append(_holding("保有", YESTERDAY))
    seen: list[list[str]] = []
    for index in (1, 2, 3):
        world = _World(monkeypatch, tmp_path, lists)
        world.run(shard=(index, 3))
        seen.append(world.processed)
    everything = [doc["docID"] for docs in lists.values() for doc in docs]
    assert sorted(doc_id for part in seen for doc_id in part) == sorted(everything)
    assert all(seen)
    owners = [{doc_id.split("-")[-1] for doc_id in part if doc_id != "保有"} for part in seen]
    assert sum(len(owner) for owner in owners) == len(companies)


def test_会社の分からない書類は書類ごとに分担する() -> None:
    holding = _holding("S1", YESTERDAY)
    assert mod.shard_key(holding, {"E00001": "1001"}) == "1001"
    assert mod.shard_key(holding, {}) == "S1"


@pytest.mark.parametrize(("argv", "financial_only"), [
    ([], False), (["--financial-only"], True),
])
def test_財務書類だけの指定は引数で受け取る(monkeypatch, argv, financial_only) -> None:
    seen: list[argparse.Namespace] = []
    monkeypatch.setattr(
        mod, "run_job", lambda name, execute, args, *, parser, env: seen.append(parser.parse_args(args)) or 0
    )
    assert mod.main(argv) == 0
    assert seen[0].financial_only is financial_only
    assert seen[0].shard == (1, 1)


@pytest.mark.parametrize(("doc", "stored", "row", "missing"), [
    (_doc("S1", YESTERDAY), (CSV, PDF), True, False),
    (_doc("S1", YESTERDAY), (XBRL, PDF), True, False),  # CSV が無い書類は XBRL を保管する
    (_doc("S1", YESTERDAY), (PDF,), True, True),
    (_doc("S1", YESTERDAY), (CSV,), True, True),
    (_doc("S1", YESTERDAY, pdfFlag="0"), (CSV,), True, False),
    (_doc("S1", YESTERDAY), (CSV, PDF), False, True),
    (_holding("S1", YESTERDAY), (PDF,), True, False),
    (_holding("S1", YESTERDAY), (), True, True),
])
def test_本文とPDFと開示の行が揃っていない書類だけを対象にする(
    monkeypatch, tmp_path, doc, stored, row, missing
) -> None:
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [doc]}, stored={"S1": stored},
                   rows={"S1"} if row else set())
    ctx = world.run()
    assert world.processed == (["S1"] if missing else [])
    assert (ctx.verified_zero_status == STATUS_VERIFIED_NO_CHANGE) is not missing
    if missing:
        # 既にある ④ の行を渡す。渡さないと同じ書類の行をもう 1 つ作ってしまう。
        assert world.events[-1] == ("S1", ("S1",) if row else ())


SUBMITTED = datetime(2026, 12, 23, 15, 30, tzinfo=JST)
EARLIER, LATER = SUBMITTED - timedelta(minutes=1), SUBMITTED + timedelta(minutes=1)


@pytest.mark.parametrize(("financials", "missing"), [
    ([_financial("S1", SUBMITTED)], False),
    # 同じ期の新しい開示があれば、この書類の値は使われないので処理し直さない。
    ([_financial("T1", LATER)], False),
    ([_financial("T1", EARLIER)], True),  # 訂正前の値のまま
    # 短信の値が入っている行。あとに出た短信でも、有報・半期報告書の値に替える。
    ([_financial("T1", LATER, source="TDnet", net_sales=1.0)], True),
    ([_financial("T1", LATER, period_end="2027-03-31")], True),
    # 翌年の有報が作る、過去の期の配当だけの行。その期の決算ではない。
    ([_financial("T1", LATER, dps_actual=10.0)], True),
    ([], True),
])
def test_原本が揃っていても財務の行に反映されていない書類は処理し直す(
    monkeypatch, tmp_path, financials, missing
) -> None:
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [_doc("S1", YESTERDAY, kind="170")]},
                   stored={"S1": (CSV, PDF)}, rows={"S1"}, financials=financials)
    world.run()
    # ④ の行を渡す。渡さないと同じ書類の行をもう 1 つ作ってしまう。
    assert world.events == ([("一覧", YESTERDAY), ("S1", ("S1",))] if missing else [])


@pytest.mark.parametrize("doc", [
    _doc("S1", YESTERDAY, csvFlag="0"),  # XBRL は取るたびに中身が変わり、原本の行が増える
    _doc("S1", YESTERDAY, fundCode="G00001"),  # 信託の決算。会社の財務の行にはならない
    _holding("S1", YESTERDAY),
])
def test_財務の行を確かめるのはCSVのある会社の財務書類だけ(monkeypatch, tmp_path, doc) -> None:
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [doc]},
                   stored={"S1": (XBRL, PDF)}, rows={"S1"}, financials=[])
    ctx = world.run()
    assert (world.events, ctx.verified_zero_status) == ([], STATUS_VERIFIED_NO_CHANGE)


@pytest.mark.parametrize(("kind", "start", "end", "title", "expected"), [
    ("120", "2025-04-01", "2026-03-31", "有価証券報告書", date(2026, 3, 31)),
    ("140", "2023-04-01", "2023-06-30", "四半期報告書", date(2023, 6, 30)),
    ("160", "2026-04-01", "2026-09-30", "半期報告書", date(2026, 9, 30)),
    # 期間を年度で届け出た半期報告書。期首から半年で数える。
    ("160", "2026-04-01", "2027-03-31", "半期報告書", date(2026, 9, 30)),
    ("160", "2026-10-01", "2027-09-30", "半期報告書", date(2027, 3, 31)),
    ("160", "2026-05-09", "2027-05-08", "半期報告書", date(2026, 11, 8)),
    ("160", "2026-08-31", "2027-08-30", "半期報告書", date(2027, 2, 28)),
    # 訂正報告書は期間が書類名にだけある。
    ("130", None, None, "訂正有価証券報告書－第9期(2025/04/01－2026/03/31)", date(2026, 3, 31)),
    ("170", None, None, "訂正半期報告書－第9期（2026/04/01－2027/03/31）", date(2026, 9, 30)),
    ("130", None, None, "訂正有価証券報告書", None),
    ("120", "2025-04-01", "2026-02-30", "有価証券報告書", None),
])
def test_書類が報告する決算期末を一覧から求める(kind, start, end, title, expected) -> None:
    doc = _doc("S1", YESTERDAY, kind=kind, periodStart=start, periodEnd=end, docDescription=title)
    assert mod.statement_period_end(doc) == expected


def test_期末が分からない書類は自分の行があるときだけ反映済みとする() -> None:
    doc = _doc("S1", YESTERDAY, kind="130", periodStart=None, periodEnd=None)
    later = {"fiscal_period_end": HALF_YEAR[1], "disclosed_at": int(LATER.timestamp())}
    assert not mod.is_reflected(doc, [later | {"doc_id": "T1"}])
    assert mod.is_reflected(doc, [later | {"doc_id": "S1"}])


def test_提出が集中した日も問い合わせの上限を超えない() -> None:
    codes = {f"{n}" for n in range(1000, 1250)}
    store = SqliteD1(ddl=D1Schema.SCHEMA_STATEMENTS, seed=(_financial("S1", SUBMITTED),))
    rows = mod.load_statement_rows(store, codes, SUBMITTED)
    assert ([row["doc_id"] for row in rows["1001"]], list(rows)) == (["S1"], ["1001"])
    assert len(store.sql_log) == 3


def test_別の日に提出された再掲載と対象外の書類は数えない(monkeypatch, tmp_path) -> None:
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [
        _doc("S1", BEFORE, docInfoEditStatus="1"),  # 情報修正で再び載った書類
        _doc("S2", YESTERDAY, kind="180"),  # 臨時報告書
        _doc("S3", YESTERDAY, kind="120", secCode=None, formCode="030000", edinetCode="E99999"),
        _doc("S4", YESTERDAY, kind="120", secCode=None, formCode="030000"),  # ① から会社が分かる
    ]})
    world.run()
    assert world.processed == ["S4"]


def test_取得できない書類は飛ばし続けて失敗したら止める(monkeypatch, tmp_path) -> None:
    docs = [_doc(f"S{n}", YESTERDAY) for n in range(1, 8)]
    world = _World(monkeypatch, tmp_path, {YESTERDAY: docs})
    world.errors = {doc_id: FetchError("404") for doc_id in ("S1", "S2", "S4", "S5", "S6")}
    with pytest.raises(RuntimeError, match="3 件続けて"):
        world.run()
    assert world.processed == ["S1", "S2", "S3", "S4", "S5", "S6"]
    assert (world.ctx.processed, world.ctx.failed_codes) == (1, ["S1", "S2", "S4", "S5", "S6"])


@pytest.mark.parametrize("error", [
    file_upload.RawUploadError("保管できず"), NotionUnknownResultError("結果不明"),
])
def test_保管が不明なら次の書類を取得しない(monkeypatch, tmp_path, error) -> None:
    world = _World(monkeypatch, tmp_path,
                   {YESTERDAY: [_doc("S1", YESTERDAY), _doc("S2", YESTERDAY)]})
    world.errors = {"S1": error}
    with pytest.raises(type(error)):
        world.run()
    assert world.processed == ["S1"]


def test_1書類の処理失敗は残りを止めない(monkeypatch, tmp_path) -> None:
    world = _World(monkeypatch, tmp_path,
                   {YESTERDAY: [_doc("S1", YESTERDAY), _doc("S2", YESTERDAY)]})
    world.errors = {"S1": RuntimeError("④ に書けず")}
    ctx = world.run()
    assert (ctx.processed, ctx.failed_codes) == (1, ["S1"])


@pytest.mark.parametrize(("args", "failed"), [
    ({"budget_min": 0.0}, ["remaining"]),
    ({"budget_min": 0.0, "limit": 5}, []),  # 件数を区切った手動の回は、残っても失敗にしない
])
def test_時間の上限で残した書類を黙って終わらせない(monkeypatch, tmp_path, args, failed) -> None:
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [_doc("S1", YESTERDAY)]})
    ctx = world.run(**args)
    assert (world.events, ctx.failed_codes) == ([], failed)
    assert ctx.verified_zero_status is None


def test_銘柄表を読めない回は抜けを判定しない(monkeypatch, tmp_path) -> None:
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [_holding("S1", YESTERDAY)]})
    monkeypatch.setattr(mod.edinet_daily, "_load_master_maps", lambda _ctx: ({}, {}, False))
    with pytest.raises(RuntimeError, match="銘柄表"):
        world.run()
    assert world.events == []


def test_原本の1日分は取得元と日付で絞り途中までの結果を使わない(monkeypatch) -> None:
    client = NotionClient(None, rps=1000.0, dry_run=True)
    settings = load_settings(env={"NOTION_DB_RAW_FILES": "db-raw"}, dry_run=True)
    url = mod.edinet.document_url("S1", PDF)
    seen: dict = {}

    def query(db_id, **kw):
        seen.update(kw, db_id=db_id)
        return [{"id": "p1", "created_time": "2026-12-23T12:00:00.000Z", "properties": {
            S.RAW_PROP_SHA256: {"rich_text": [{"plain_text": "ab"}]}, S.RAW_PROP_URL: {"url": url},
        }}]

    monkeypatch.setattr(client, "query_database", query)
    day = file_upload.load_raw_day(client, settings, source=Source.EDINET, data_date=YESTERDAY)
    assert day == file_upload.RawDay({"ab": "p1"}, frozenset({url}))
    assert (seen["db_id"], seen["strict"]) == ("db-raw", True)
    assert seen["filter"] == {"and": [
        {"property": S.PROP_SOURCE, "select": {"equals": "EDINET"}},
        {"property": S.PROP_DATA_DATE, "date": {"equals": "2026-12-23"}},
    ]}
