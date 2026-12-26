"""有価証券報告書の「株主に対する特典」の書き出し。会社・書類・文はすべて架空。"""

from __future__ import annotations

import hashlib
import io
import json
import sys
import zipfile
from datetime import UTC, date, datetime
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import export_yutai_annual_reports as export  # noqa: E402
from _doubles import SqliteD1  # noqa: E402

from jp_stock_pipeline.cloud_store.schema import SCHEMA_STATEMENTS  # noqa: E402

BUCKET = "pcloud:/架空"
STOCKS_DDL = "CREATE TABLE core_stocks (code TEXT, is_active INTEGER, instrument_type TEXT)"


def _zip(*values: tuple[str, str], header: str = '"要素ID"\t"項目名"\t"値"') -> bytes:
    body = "\r\n".join([header, *(f'"{element}"\t"欄"\t"{value}"' for element, value in values)])
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("XBRL_TO_CSV/jpaud.csv", header.encode("utf-16"))
        archive.writestr("XBRL_TO_CSV/jpcrp.csv", body.encode("utf-16"))
        archive.writestr("XBRL_TO_CSV/readme.txt", b"\xff")
    return buffer.getvalue()


def _section(text: str) -> bytes:
    return _zip(("jpcrp_cor:Other", "株主に対する特典 別の欄"), (export.ELEMENT, text))


def _at(day: str) -> int:
    return int(datetime.fromisoformat(f"{day}T06:00:00+00:00").timestamp())


class Company:
    """1 社分の報告書を台帳と保管先へ置く。"""

    def __init__(self) -> None:
        self.store = SqliteD1(ddl=(*SCHEMA_STATEMENTS, STOCKS_DDL))
        self.files: dict[tuple[str, str], bytes] = {}

    def stock(self, code: str, *, active: int = 1, kind: str = "equity") -> None:
        self.store.con.execute("INSERT INTO core_stocks VALUES (?, ?, ?)", (code, active, kind))

    def report(
        self, code: str, period_end: str, doc_id: str, content: bytes | None, *,
        disclosed: str = "2026-06-25", source: str = "EDINET", kind: str = "本決算",
        consolidated: str = "連結",
    ) -> None:
        self.store.con.execute(
            "INSERT INTO jss_financials (code, fiscal_period_end, disclosure_type, consolidated,"
            " disclosed_at, doc_id, source, license_tag, fetched_at, quality)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, 'commercial-ok', 0, 'ok')",
            (code, period_end, kind, consolidated, _at(disclosed), doc_id, source),
        )
        if content is None:
            return
        self.files[BUCKET, doc_id] = content
        self.store.con.execute(
            "INSERT OR IGNORE INTO jss_raw_files (sha256, r2_bucket, r2_key, source, datatype, scope,"
            " doc_id, code, ext, size_bytes, license_tag, convert_status, first_fetched_at,"
            " last_fetched_at) VALUES (?, ?, ?, ?, 'csv', ?, ?, ?, 'zip', 1, 'x', 'x', 0, 0)",
            (hashlib.sha256(content).hexdigest(), BUCKET, doc_id, source, code, doc_id, code),
        )

    def read_bytes(self, bucket: str, key: str) -> bytes:
        return self.files[bucket, key]


@pytest.fixture
def company() -> Company:
    return Company()


def test_benefit_section_keeps_everything_after_the_heading():
    text = "公告掲載方法 電子公告\n株主に対する特典\n100株以上 QUOカード\n(注) 単元未満株式"
    assert export.benefit_section(_section(text)) == (
        "株主に対する特典\n100株以上 QUOカード\n(注) 単元未満株式"
    )
    assert export.benefit_section(_section("公告掲載方法 電子公告")) is None


def test_unexpected_header_is_not_read_as_missing_section():
    with pytest.raises(KeyError):
        export.benefit_section(_zip((export.ELEMENT, "株主に対する特典"), header='"a"\t"b"\t"c"'))


def test_load_reports_takes_the_newest_two_annual_reports(company):
    company.report("1299", "2023-12-31", "S1000001", _section("x"), disclosed="2024-03-25")
    company.report("1299", "2024-12-31", "S1000002", _section("x"), disclosed="2025-03-25")
    company.report("1299", "2025-12-31", "S1000003", _section("x"), disclosed="2026-03-25")
    company.report("1299", "2025-12-31", "S1000004", _section("y"), disclosed="2026-05-25",
                   consolidated="単体")
    company.report("1299", "2026-06-30", "S1000005", _section("x"), kind="中間")
    company.report("1299", "2026-12-31", "9000001", None, source="TDnet")
    company.report("1298", "2020-12-31", "S1000006", _section("x"), disclosed="2021-03-25")
    found = export.load_reports(company.store, ["1298", "1299"], today=date(2026, 12, 26))
    assert {code: [r.doc_id for r in reports] for code, reports in found.items()} == {
        "1299": ["S1000004", "S1000002"],
    }
    assert found["1299"][0].submitted_at == datetime(2026, 5, 25, 6, tzinfo=UTC)
    assert not company.store.write_sql


def _run(company, monkeypatch, tmp_path, *args: str) -> tuple[int, list[dict]]:
    monkeypatch.setattr(export, "D1Store", lambda *_a, **_k: company.store)
    monkeypatch.setattr(export, "Originals", lambda _settings: company)
    out = tmp_path / "reports.jsonl"
    code = export.main(["--out", str(out), *args])
    return code, [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]


def test_main_writes_one_line_per_company_with_the_previous_text(company, monkeypatch, tmp_path):
    for code in ("1297", "1298", "1299"):
        company.stock(code)
    company.stock("1296", active=0)
    company.stock("1295", kind="reit_fund")
    newest = _section("株主に対する特典 200株以上 QUOカード")
    company.report("1299", "2025-12-31", "S1000001", _section("株主に対する特典 100株以上"))
    company.report("1299", "2026-03-31", "S1000002", newest)
    company.report("1298", "2026-03-31", "S1000003", _section("公告掲載方法"))
    company.report("1296", "2026-03-31", "S1000004", _section("株主に対する特典 上場廃止"))
    code, lines = _run(company, monkeypatch, tmp_path)
    assert code == 0
    assert lines == [{
        "stockCode": "1299", "docId": "S1000002", "periodEnd": "2026-03-31",
        "submittedAt": "2026-06-25T06:00:00.000Z",
        "sourceSha256": hashlib.sha256(newest).hexdigest(),
        "text": "株主に対する特典 200株以上 QUOカード", "previousText": "株主に対する特典 100株以上",
    }]
    with pytest.raises(FileExistsError):
        _run(company, monkeypatch, tmp_path)


def test_main_reports_unreadable_originals_without_replacing_them(
    company, monkeypatch, tmp_path, caplog,
):
    for code in ("1297", "1298", "1299"):
        company.stock(code)
    company.report("1299", "2026-03-31", "S1000001", _section("株主に対する特典 1 期前"))
    company.report("1299", "2026-12-31", "S1000002", None)
    company.report("1298", "2026-03-31", "S1000003", _section("株主に対する特典 原本"))
    company.files[BUCKET, "S1000003"] = _section("株主に対する特典 差し替え")
    company.report("1297", "2026-03-31", "S1000004", _section("株主に対する特典 100株以上"))
    with caplog.at_level("INFO"):
        code, lines = _run(company, monkeypatch, tmp_path)
    assert code == 1
    assert [(line["stockCode"], line["previousText"]) for line in lines] == [("1297", None)]
    assert "S1000002: ValueError('原本が台帳に無い')" in caplog.text
    assert "S1000003: ValueError('原本の SHA-256 が台帳と違う')" in caplog.text


def test_main_limits_to_the_given_companies(company, monkeypatch, tmp_path):
    company.stock("1299")
    company.stock("1298")
    for code, doc_id in (("1299", "S1000001"), ("1298", "S1000002")):
        company.report(code, "2026-03-31", doc_id, _section(f"株主に対する特典 {code}"))
    assert [line["stockCode"] for line in _run(
        company, monkeypatch, tmp_path, "--codes", "1298",
    )[1]] == ["1298"]
    with pytest.raises(SystemExit):
        export.main(["--out", str(tmp_path / "other.jsonl"), "--codes", "1297"])
