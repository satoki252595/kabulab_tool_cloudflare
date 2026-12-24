"""Notion ④ 開示書類の抜けを埋めるジョブ。

2026-11-13 は 2,232 件中 1,748 件、ふだんの日も 19 時以降の開示が ④ に入らない
ままだった。無いものだけを作ること、一覧を確定できない日を完了にしないこと、
古い上場・廃止の開示で新しい状態を戻さないことを固定する。書類 ID と銘柄コードは合成値。
"""

from __future__ import annotations

import argparse
import json
from datetime import date, datetime, timedelta

import pytest

from jp_stock_pipeline.collectors import tdnet_yanoshin
from jp_stock_pipeline.config import load_settings
from jp_stock_pipeline.jobs import tdnet_disclosure_fill as mod
from jp_stock_pipeline.jobs.runner import STATUS_VERIFIED_NO_CHANGE, JobContext
from jp_stock_pipeline.licensing import source_license
from jp_stock_pipeline.models import JST, Source
from jp_stock_pipeline.notion.client import NotionClient, NotionUnknownResultError
from jp_stock_pipeline.rawstore import save_raw

NOW = datetime(2026, 12, 24, 5, 40, tzinfo=JST)
YESTERDAY = date(2026, 12, 23)


def _args(**kw) -> argparse.Namespace:
    base = {"date": None, "since": YESTERDAY, "until": None, "limit": None, "budget_min": 100.0}
    return argparse.Namespace(**(base | kw))


def _item(day: date, n: int, *, code: str = "10010", title: str = "業績予想の修正に関するお知らせ",
          hour: int = 19) -> dict:
    return {"Tdnet": {
        "id": str(n), "pubdate": f"{day} {hour:02d}:30:00", "company_code": code, "title": title,
        "document_url": "https://webapi.yanoshin.jp/rd.php?https://www.release.tdnet.info/inbs/"
                        f"{_doc(day, n)}.pdf",
        "url_xbrl": None,
    }}


def _doc(day: date, n: int) -> str:
    return f"1401{day:%Y%m%d}{n:06d}"


class _World:
    """取得元の一覧と ④・① の代わり。書いた順を events に残す。"""

    def __init__(self, monkeypatch, tmp_path, lists: dict[date, list[dict]],
                 held: set[str] = frozenset()) -> None:
        self.lists, self.held, self.events = lists, set(held), []
        self.error: Exception | None = None
        self.ctx = JobContext(
            settings=load_settings(
                env={"RAW_DATA_DIR": str(tmp_path), "NOTION_TOKEN": "t"}, dry_run=False
            ),
            client=NotionClient(None, rps=1000.0, dry_run=True), args=_args(),
        )
        monkeypatch.setattr(self.ctx, "upload_raw", self._upload)
        monkeypatch.setattr(mod, "now_jst", lambda: NOW)
        monkeypatch.setattr(mod, "FETCH_INTERVAL_SECONDS", 0.0)
        monkeypatch.setattr(mod, "convert_artifact", lambda artifact, kind: None)
        monkeypatch.setattr(mod, "_load_master_map", lambda _ctx: ({"1001": "master"}, True))
        monkeypatch.setattr(mod.tdnet_yanoshin, "list_disclosures", self._list)
        monkeypatch.setattr(mod.upsert, "load_disclosure_page_map", self._held)
        monkeypatch.setattr(mod.upsert, "upsert_disclosure", self._create)
        monkeypatch.setattr(mod.upsert, "apply_disclosure_lifecycle", self._lifecycle)

    def _list(self, settings, target, limit):
        day = datetime.strptime(target, "%Y%m%d").date()
        payload = {"items": self.lists.get(day, [])}
        artifact = save_raw(
            json.dumps(payload).encode(), source=Source.TDNET, datatype="tdnet_list",
            scope=target, data_date=day, url="https://example.invalid/list", ext="json",
            license_tag=source_license(Source.TDNET), base_dir=settings.raw_data_dir,
        )
        return artifact, tdnet_yanoshin.parse_list_payload(payload, fetched_at=NOW)

    def _held(self, client, settings, *, disclosed_date):
        return {doc: "page" for doc in self.held if doc[4:12] == f"{disclosed_date:%Y%m%d}"}

    def _upload(self, artifact, *, sha_map=None, sha_map_date=None):
        self.events.append(("raw", sha_map_date))
        return f"raw-{sha_map_date}"

    def _create(self, client, settings, record, master, *, existing_page_id, page_resolved):
        if self.error is not None:
            raise self.error
        assert (existing_page_id, page_resolved) == (None, True)
        self.held.add(record.doc_id)
        self.events.append(("④", record.doc_id, master, record.provenance.raw_page_id))
        return "new"

    def _lifecycle(self, client, settings, record, *, master_page_id, master_resolved):
        self.events.append(("①", record.doc_id))
        return master_page_id

    def run(self, **args) -> JobContext:
        self.ctx.args = _args(**args)
        mod.execute(self.ctx)
        return self.ctx


def test_抜けだけを古い日から作り一覧の原本に結ぶ(monkeypatch, tmp_path) -> None:
    before = YESTERDAY - timedelta(days=1)
    world = _World(monkeypatch, tmp_path, {
        before: [_item(before, 1), _item(before, 2)],
        YESTERDAY: [_item(YESTERDAY, 3, code="13010")],
    }, held={_doc(before, 1)})
    ctx = world.run(since=before)
    assert world.events == [
        ("raw", before), ("④", _doc(before, 2), "master", f"raw-{before}"),
        ("raw", YESTERDAY), ("④", _doc(YESTERDAY, 3), None, f"raw-{YESTERDAY}"),
    ]
    assert (ctx.processed, ctx.failed) == (2, 0)


def test_抜けが無い日は原本も行も増やさず差分なしで終わる(monkeypatch, tmp_path) -> None:
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [_item(YESTERDAY, 1)]},
                   held={_doc(YESTERDAY, 1)})
    ctx = world.run()
    assert world.events == []
    assert ctx.verified_zero_status == STATUS_VERIFIED_NO_CHANGE


def test_読めない行は失敗に数え読めた分は埋める(monkeypatch, tmp_path) -> None:
    broken = _item(YESTERDAY, 9)
    broken["Tdnet"]["pubdate"] = None
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [_item(YESTERDAY, 1), broken]})
    ctx = world.run()
    assert [event[1] for event in world.events if event[0] == "④"] == [_doc(YESTERDAY, 1)]
    assert (ctx.processed, ctx.failed_codes) == (1, [YESTERDAY.isoformat()])


def test_読めない行だけの日を差分なしにしない(monkeypatch, tmp_path) -> None:
    broken = _item(YESTERDAY, 9)
    broken["Tdnet"]["pubdate"] = None
    ctx = _World(monkeypatch, tmp_path, {YESTERDAY: [broken]}).run()
    assert ctx.verified_zero_status is None
    assert ctx.failed == 1


def test_一覧が上限に達した日は全件と決めつけない(monkeypatch, tmp_path) -> None:
    monkeypatch.setattr(mod, "YANOSHIN_LIMIT", 2)
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [_item(YESTERDAY, 1), _item(YESTERDAY, 2)]})
    with pytest.raises(RuntimeError, match="上限 2 件"):
        world.run()
    assert world.events == []


@pytest.mark.parametrize("newer_is_held", [True, False])
def test_上場廃止の状態は期間内で最新の開示だけを行より先に反映する(
    monkeypatch, tmp_path, newer_is_held
) -> None:
    before = YESTERDAY - timedelta(days=1)
    listing, delisting = "新規上場に関するお知らせ", "上場廃止に関するお知らせ"
    world = _World(monkeypatch, tmp_path, {
        before: [_item(before, 1, title=listing)],
        YESTERDAY: [_item(YESTERDAY, 2, title=delisting)],
    }, held={_doc(YESTERDAY, 2)} if newer_is_held else set())
    world.run(since=before)
    written = [event[:2] for event in world.events if event[0] != "raw"]
    assert written == [("④", _doc(before, 1))] + (
        [] if newer_is_held else [("①", _doc(YESTERDAY, 2)), ("④", _doc(YESTERDAY, 2))]
    )


def test_時間の上限で残した件数を成功にしない(monkeypatch, tmp_path) -> None:
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [_item(YESTERDAY, 1), _item(YESTERDAY, 2)]})
    ctx = world.run(budget_min=0.0)
    assert world.events == []
    assert (ctx.processed, ctx.failed_codes) == (0, ["remaining"])


def test_結果不明の書き込みでは次へ進まない(monkeypatch, tmp_path) -> None:
    world = _World(monkeypatch, tmp_path, {YESTERDAY: [_item(YESTERDAY, 1), _item(YESTERDAY, 2)]})
    world.error = NotionUnknownResultError("結果不明")
    with pytest.raises(NotionUnknownResultError):
        world.run()
    assert world.ctx.processed == 0


def test_期間は既定で前日までの10日間で当日は指定できない() -> None:
    today = NOW.date()
    assert mod.resolve_period(_args(since=None), today) == (date(2026, 12, 14), YESTERDAY)
    assert mod.resolve_period(_args(since=None, date=date(2026, 11, 13)), today) == (
        date(2026, 11, 13), date(2026, 11, 13))
    with pytest.raises(ValueError, match="前日まで"):
        mod.resolve_period(_args(until=today), today)
    with pytest.raises(ValueError, match="逆"):
        mod.resolve_period(_args(until=YESTERDAY - timedelta(days=1)), today)
    with pytest.raises(ValueError, match="同時"):
        mod.resolve_period(_args(date=YESTERDAY), today)
