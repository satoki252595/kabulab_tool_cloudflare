"""保管済みの原本を読み直して、財務の行の空欄を埋めるジョブ。

読み取りを直しても、直す前に取り込んだ行は古いまま残っていた。空欄だけを埋めること、
既にある値は確かめずに替えないこと、別の期や信託の書類の値を入れないことを固定する。
証券コード・書類 ID・数値は合成値。
"""

from __future__ import annotations

import argparse
import hashlib
import io
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime

import pytest
from _doubles import FakeR2, SqliteD1

from jp_stock_pipeline.cloud_store import financial_forecasts, financials
from jp_stock_pipeline.cloud_store import schema as D1Schema
from jp_stock_pipeline.cloud_store.sink import CloudSink
from jp_stock_pipeline.config import CloudStoreSettings, load_settings
from jp_stock_pipeline.jobs import financials_reparse as mod
from jp_stock_pipeline.jobs.runner import STATUS_VERIFIED_NO_CHANGE, JobContext
from jp_stock_pipeline.licensing import LicenseTag
from jp_stock_pipeline.models import JST, FinancialSummaryRecord, Provenance, Source
from jp_stock_pipeline.notion import schema as S
from jp_stock_pipeline.notion.client import NotionClient

DISCLOSED = int(datetime(2026, 6, 25, 15, 0, tzinfo=JST).timestamp())
FETCHED = int(datetime(2026, 6, 25, 21, 0, tzinfo=JST).timestamp())
PAGE = "11111111-2222-3333-4444-555555555555"
HEADER = "要素ID\t項目名\tコンテキストID\t相対年度\t連結・個別\t期間・時点\tユニットID\t単位\t値"


def _original(
    *, revenue: int = 500, profit: int = 30, eps: float | None = None, fund: str = "－",
) -> bytes:
    """EDINET の CSV 形式の有報。売上高は「営業収益」で届け出ている。"""
    facts = [
        ("jpcrp_cor:OperatingRevenue1SummaryOfBusinessResults", "CurrentYearDuration", "JPY", revenue),
        ("jpcrp_cor:OrdinaryIncomeLossSummaryOfBusinessResults", "CurrentYearDuration", "JPY", profit),
        ("jpdei_cor:CurrentPeriodEndDateDEI", "FilingDateInstant", "", "2026-03-31"),
        ("jpdei_cor:TypeOfCurrentPeriodDEI", "FilingDateInstant", "", "FY"),
        ("jpdei_cor:AccountingStandardsDEI", "FilingDateInstant", "", "Japan GAAP"),
        ("jpdei_cor:FundCodeDEI", "FilingDateInstant", "", fund),
    ]
    if eps is not None:
        facts.append((
            "jpcrp_cor:BasicEarningsLossPerShareSummaryOfBusinessResults",
            "CurrentYearDuration", "JPYPerShares", eps))
    lines = [HEADER] + [f"{e}\t\t{c}\t当期\tその他\t\t{u}\t\t{v}" for e, c, u, v in facts]
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        archive.writestr("XBRL_TO_CSV/report.csv", "\n".join(lines).encode("utf-16"))
    return output.getvalue()


def _insert(table: str, row: dict) -> tuple[str, tuple]:
    return (
        f"INSERT INTO {table} ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
        tuple(row.values()),
    )


def _statement(content: bytes, **kw) -> tuple[str, tuple]:
    """直す前の読み取りで入った行。売上高が空欄。"""
    return _insert(financials.TABLE, {
        "code": "1001", "fiscal_period_end": "2026-03-31", "disclosure_type": "本決算",
        "consolidated": "連結", "accounting_standard": "日本基準", "ordinary_income": 30.0,
        "disclosed_at": DISCLOSED, "doc_id": "S1000001",
        "raw_sha256": hashlib.sha256(content).hexdigest(), "source": "EDINET",
        "license_tag": "commercial-ok", "data_date": "2026-06-25", "fetched_at": FETCHED,
        "quality": "正常", "raw_page_id": PAGE,
    } | kw)


def _ledger(content: bytes) -> tuple[str, tuple]:
    return _insert("jss_raw_files", {
        "sha256": hashlib.sha256(content).hexdigest(), "r2_bucket": "pcloud:/archive",
        "r2_key": "raw/x.zip", "source": "EDINET", "datatype": "csv", "scope": "1001",
        "doc_id": "S1000001", "code": "1001", "data_date": "2026-06-25", "ext": "zip",
        "size_bytes": len(content), "license_tag": "commercial-ok", "convert_status": "完了",
        "first_fetched_at": FETCHED, "last_fetched_at": FETCHED,
    })


class _Inline(ThreadPoolExecutor):
    """呼び出し側の thread でそのまま動かす。sqlite の接続は thread をまたげない。"""

    def map(self, fn, *iterables, chunksize=1):
        return map(fn, *iterables)


class _World:
    """D1・保管先・Notion の代わり。③ へ渡したレコードを順に残す。"""

    def __init__(self, monkeypatch, tmp_path, content: bytes, *seed: tuple[str, tuple]) -> None:
        self.store = SqliteD1(ddl=(
            "CREATE TABLE core_stocks (id INTEGER PRIMARY KEY, code TEXT)",
            *D1Schema.SCHEMA_STATEMENTS,
        ), seed=seed)
        self.copies = FakeR2()
        self.copies.bucket_label = "pcloud:/archive"
        self.notion: list[FinancialSummaryRecord] = []
        self.content = content
        self.settings = load_settings(
            env={"RAW_DATA_DIR": str(tmp_path), "NOTION_TOKEN": "t"}, dry_run=False)
        self.monkeypatch = monkeypatch
        monkeypatch.setattr(mod, "D1Store", lambda settings, *, writer: self.store)
        monkeypatch.setattr(mod, "ProcessPoolExecutor", _Inline)
        monkeypatch.setattr(mod, "ThreadPoolExecutor", _Inline)
        monkeypatch.setattr(mod.notion_pages, "load_stock_master_map", lambda store: {"1001": "m"})
        monkeypatch.setattr(mod.Originals, "read", lambda _self, item: self.read(item))
        monkeypatch.setattr(mod.upsert, "upsert_financial_summary", self._upsert)

    def read(self, item: mod.Item) -> mod.Original:
        return mod.Original(self.content, item.row["original_datatype"])

    def _upsert(self, client, settings, record, master_id) -> str:
        assert master_id == "m"
        self.notion.append(record)
        return "page"

    def run(self, **kw) -> JobContext:
        args = {
            "limit": None, "codes": None, "shard": (1, 1), "budget_min": 10.0,
            "allow_replace": False, "notion_originals": False,
        } | kw
        ctx = JobContext(
            settings=self.settings, client=NotionClient(None, rps=1000.0, dry_run=True),
            args=argparse.Namespace(**args),
        )
        ctx.cloud = CloudSink(CloudStoreSettings(
            cf_account_id="a", cf_api_token="t", d1_database_id="d",
            pcloud_api_host="h", pcloud_access_token="t",
        ), writer="test")
        ctx.cloud._d1, ctx.cloud._pcloud = self.store, self.copies  # noqa: SLF001
        mod.execute(ctx)
        assert ctx.cloud_failed == 0
        return ctx

    def row(self) -> dict:
        (row,) = self.store.query(f"SELECT * FROM {financials.TABLE} WHERE code = '1001'")
        return row


def test_blank_is_filled_and_nothing_else_changes(monkeypatch, tmp_path) -> None:
    content = _original()
    world = _World(monkeypatch, tmp_path, content, _statement(content), _ledger(content))
    before = world.row()
    ctx = world.run()
    assert (ctx.processed, ctx.failed) == (1, 0)
    assert world.row() == before | {"net_sales": 500.0}
    (record,) = world.notion
    assert (record.net_sales, record.provenance.raw_page_id) == (500.0, PAGE)

    again = world.run()
    assert (again.processed, len(world.notion)) == (0, 1)
    assert again.verified_zero_status == STATUS_VERIFIED_NO_CHANGE


def test_dry_run_writes_nothing(monkeypatch, tmp_path) -> None:
    content = _original()
    world = _World(monkeypatch, tmp_path, content, _statement(content), _ledger(content))
    world.settings.dry_run = True
    ctx = world.run()
    assert world.store.write_sql == [] and world.notion == []
    assert ctx.verified_zero_status is None  # 差分なしとは報告しない


def test_existing_value_is_replaced_only_when_allowed(monkeypatch, tmp_path) -> None:
    content = _original(profit=30)
    seed = (_statement(content, ordinary_income=99.0), _ledger(content))
    world = _World(monkeypatch, tmp_path, content, *seed)
    ctx = world.run()
    assert (ctx.processed, ctx.failed) == (0, 1)
    assert (world.row()["ordinary_income"], world.row()["net_sales"]) == (99.0, None)
    assert world.notion == []

    ctx = world.run(allow_replace=True)
    assert (ctx.processed, ctx.failed) == (1, 0)
    assert (world.row()["ordinary_income"], world.row()["net_sales"]) == (30.0, 500.0)


def test_summary_tag_left_on_a_filed_report_is_corrected(monkeypatch, tmp_path) -> None:
    """有報の値に替わった行に短信の印が残り、公開面に出なかった。値は変えずに印だけ直す。"""
    content = _original(eps=12.0)
    fact = _insert("jss_per_share_facts", {
        "code": "1001", "fiscal_period_end": "2026-03-31", "disclosure_type": "本決算",
        "consolidated": "連結", "metric": "eps", "doc_id": "S1000001", "value": 12.0,
        "element_scope": "連結", "source_context_kind": "current", "split_basis": "unknown",
        "check_status": "not_checkable", "disclosed_at": DISCLOSED, "source": "EDINET",
        "license_tag": "factual-cite", "fetched_at": FETCHED,
    })
    seed = (_statement(content, license_tag="factual-cite", net_sales=500.0, eps=12.0),
            _ledger(content), fact)
    world = _World(monkeypatch, tmp_path, content, *seed)
    before = world.row()
    ctx = world.run()
    assert (ctx.processed, ctx.failed) == (1, 0)
    assert world.row() == before | {"license_tag": "commercial-ok"}
    assert [record.provenance.license_tag for record in world.notion] == [LicenseTag.COMMERCIAL_OK]
    (saved,) = world.store.query("SELECT license_tag FROM jss_per_share_facts")
    assert saved["license_tag"] == "commercial-ok"
    assert world.run().verified_zero_status == STATUS_VERIFIED_NO_CHANGE


def test_tag_stays_while_a_value_is_not_from_the_original(monkeypatch, tmp_path) -> None:
    """原本に無い値が残る行は、短信の値が混ざっているかもしれない。確かめるまで公開しない。"""
    content = _original()
    row = _statement(content, license_tag="factual-cite", net_sales=500.0, bps=700.0)
    world = _World(monkeypatch, tmp_path, content, row, _ledger(content))
    ctx = world.run()
    assert (ctx.processed, ctx.failed, world.notion) == (0, 1, [])
    assert (world.row()["license_tag"], world.row()["bps"]) == ("factual-cite", 700.0)


def test_dividend_filled_from_later_reports_is_kept(monkeypatch, tmp_path) -> None:
    """配当の過去分のジョブが埋めた値は、この書類に無くても消さない。③ には持ち込まない。"""
    content = _original()
    fact = _insert("jss_per_share_facts", {
        "code": "1001", "fiscal_period_end": "2026-03-31", "disclosure_type": "本決算",
        "consolidated": "連結", "metric": "dps_actual", "doc_id": "S1000009", "value": 40.0,
        "element_scope": "連結", "source_context_kind": "prior_restated", "split_basis": "unknown",
        "check_status": "not_checkable", "diagnostic_reason": "dps_history_backfill",
        "disclosed_at": DISCLOSED, "source": "EDINET", "license_tag": "commercial-ok",
        "fetched_at": FETCHED,
    })
    seed = (_statement(content, dps_actual=40.0), _ledger(content))
    world = _World(monkeypatch, tmp_path, content, *seed, fact)
    ctx = world.run()
    assert (ctx.processed, ctx.failed) == (1, 0)
    assert (world.row()["net_sales"], world.row()["dps_actual"]) == (500.0, 40.0)
    assert world.notion[0].dps_actual is None

    # 出どころの分からない配当は、値が変わる行として知らせる。
    world = _World(monkeypatch, tmp_path, content, *seed)
    assert (world.run().failed, world.row()["dps_actual"]) == (1, 40.0)


@pytest.mark.parametrize(("original", "stored", "reason"), [
    ({}, {"consolidated": "単体"}, "行と違う"),
    ({}, {"fiscal_period_end": "2025-03-31"}, "行と違う"),
    ({"fund": "G00001"}, {}, "信託・投資信託"),
    ({}, {"raw_sha256": "0" * 64}, "SHA-256"),
])
def test_values_of_another_document_are_not_written(
    monkeypatch, tmp_path, caplog, original, stored, reason
) -> None:
    content = _original(**original)
    ledger = _ledger(content)
    if "raw_sha256" in stored:
        ledger = (ledger[0], (stored["raw_sha256"], *ledger[1][1:]))
    world = _World(monkeypatch, tmp_path, content, _statement(content, **stored), ledger)
    ctx = world.run(allow_replace=True)
    assert (ctx.processed, ctx.failed) == (0, 1)
    assert reason in caplog.text
    assert world.store.write_sql == []


def test_reit_results_are_read_although_they_carry_a_fund_code(monkeypatch) -> None:
    """REIT は会社自身がファンドなので、自分の短信にもファンドコードが載る。"""
    monkeypatch.setattr(mod, "xbrl_zip_to_tidy", mod.edinet_csv_zip_to_tidy)
    content = _original(fund="G00001")
    row = {
        "source": "TDnet", "license_tag": "factual-cite", "fetched_at": FETCHED,
        "disclosed_at": DISCLOSED,
    }
    item = mod.Item("1001", None, hashlib.sha256(content).hexdigest(), statement=row)
    reading = mod.read_original(item, mod.Original(content, "tdnet_xbrl"))
    assert reading.problem is None and reading.record.net_sales == 500.0


def test_dividend_only_rows_are_not_read(monkeypatch, tmp_path) -> None:
    """後年の有報から作った配当だけの行。原本は後年のものなので、読むと別の期になる。"""
    content = _original()
    row = _statement(
        content, fiscal_period_end="2024-03-31", accounting_standard=None,
        ordinary_income=None, dps_actual=20.0,
    )
    world = _World(monkeypatch, tmp_path, content, row, _ledger(content))
    assert world.run().verified_zero_status == STATUS_VERIFIED_NO_CHANGE


def test_original_kept_only_in_notion_is_copied(monkeypatch, tmp_path) -> None:
    content = _original()
    digest = hashlib.sha256(content).hexdigest()
    world = _World(monkeypatch, tmp_path, content, _statement(content))
    ctx = world.run()  # 既定では Notion を読まない
    assert (ctx.processed, ctx.failed, world.row()["net_sales"]) == (0, 0, None)

    def text(value: str, kind: str = "rich_text") -> dict:
        return {kind: [{"plain_text": value}]}

    monkeypatch.setattr(NotionClient, "get_page", lambda _self, page_id: {"properties": {
        S.PROP_SOURCE: {"select": {"name": "EDINET"}},
        S.RAW_PROP_SCOPE: text("1001"), S.RAW_PROP_SHA256: text(digest),
        S.RAW_PROP_FILENAME: text("a.zip", "title"), S.RAW_PROP_DATATYPE: text("csv"),
        S.RAW_PROP_FILES: {"files": [
            {"name": "a.zip", "type": "file", "file": {"url": f"https://example.invalid/{page_id}"}},
            {"name": "a.csv", "type": "file", "file": {"url": "https://example.invalid/csv"}},
        ]},
        S.RAW_PROP_URL: {"url": "https://example.invalid/doc"},
        S.RAW_PROP_CONVERT_STATUS: {"select": {"name": "完了"}},
    }})
    monkeypatch.setattr(
        NotionClient, "download_file",
        lambda _self, url, *, max_bytes: content if url.endswith(PAGE) else b"")
    ctx = world.run(notion_originals=True)
    assert (ctx.processed, ctx.failed, world.row()["net_sales"]) == (1, 0, 500.0)
    (ledger,) = world.store.query("SELECT * FROM jss_raw_files")
    assert (ledger["sha256"], ledger["doc_id"], ledger["first_fetched_at"]) == (
        digest, "S1000001", FETCHED)
    assert world.copies.puts == [ledger["r2_key"]]


def test_storage_outage_stops_the_run(monkeypatch, tmp_path) -> None:
    content = _original()
    world = _World(monkeypatch, tmp_path, content, _statement(content), _ledger(content))
    monkeypatch.setattr(world, "read", lambda item: (_ for _ in ()).throw(ValueError("停止中")))
    assert world.run().failed == 1  # 1 本だけなら、その行の失敗として数える
    monkeypatch.setattr(mod, "BATCH_SIZE", 1)
    with pytest.raises(RuntimeError, match="停止中"):
        world.run()


def test_time_limit_is_reported(monkeypatch, tmp_path) -> None:
    content = _original()
    world = _World(monkeypatch, tmp_path, content, _statement(content), _ledger(content))
    ctx = world.run(budget_min=0.0)
    assert (ctx.processed, ctx.failed_codes) == (0, ["時間切れ"])


class TestForecast:
    """会社予想の行。数値の行が新しい開示に替わった後も、書類ごとに残っている。"""

    def _reading(self, **values) -> mod.Reading:
        record = FinancialSummaryRecord(
            code="1001", fiscal_period_end=date(2026, 6, 30), disclosure_type="1Q",
            provenance=Provenance(
                source=Source.TDNET, license_tag=LicenseTag.FACTUAL_CITE, data_date=None,
                fetched_at=datetime.fromtimestamp(FETCHED, tz=JST),
            ), consolidated="連結", **values,
        )
        found = {
            "allowlisted_rows": 1, "status": "value", "next_year": False,
            "period_ends": ["2027-03-31"],
        }
        return mod.Reading(record, {name: found for name in values})

    def _item(self, **values) -> mod.Item:
        row = dict.fromkeys(financial_forecasts.COLUMNS) | {
            "code": "1001", "doc_id": "140120260801000001", "consolidated": "連結",
            "forecast_scope": "current_year", "target_period_end": "2027-03-31",
            "source_period_end": "2026-06-30", "source_disclosure_type": "1Q",
            "source": "TDnet",
        } | values
        return mod.Item(row["code"], row["doc_id"], "0" * 64, forecast=row)

    def test_only_the_missing_forecast_is_a_fill(self) -> None:
        reading = self._reading(forecast_net_sales=700.0, forecast_net_income=50.0)
        verdict = mod.judge(self._item(forecast_net_income=50.0), reading)
        assert verdict.changes == {"会社予想:forecast_net_sales": (None, 700.0)}
        assert verdict.replaced == {}

    def test_unknown_scope_counts_as_blank(self) -> None:
        reading = self._reading(forecast_net_sales=700.0)
        verdict = mod.judge(
            self._item(forecast_scope="unknown", target_period_end=None), reading)
        assert set(verdict.forecast) == {
            "forecast_net_sales", "forecast_scope", "target_period_end"}
        assert verdict.replaced == {}

    def test_changed_forecast_is_a_replacement(self) -> None:
        reading = self._reading(forecast_net_income=50.0)
        verdict = mod.judge(self._item(forecast_net_income=40.0), reading)
        assert verdict.replaced == {"会社予想:forecast_net_income": (40.0, 50.0)}

    def test_a_row_without_forecast_elements_is_left_for_review(self) -> None:
        assert mod.judge(self._item(), self._reading()).problem is not None
