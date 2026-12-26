"""有価証券報告書の「株主に対する特典」を、会社ごとに 1 行の JSON で書き出す (読むだけ)。

002 お宝優待 (services/otakara-yutai) は、会社の適時開示から優待を直近化する。ただし小さな
変更は適時開示に出ず、有価証券報告書の「提出会社の株式事務の概要」にだけ載ることがある。
保管済みの原本からその欄を取り出し、`pnpm yutai:disclosure tasks --reports` へ渡す。

- 対象は上場中の会社の、最新の本決算と 1 期前。優待の行が無い会社も含める
  (新しく始めた優待が、適時開示に出ていないことがある)。
- 原本は台帳の保管先 (pCloud か R2) から読み、SHA-256 が一致したものだけを使う。
- D1 と保管先は読むだけ。欄が無い会社と、原本を読めない会社は一覧に出し、別の値で埋めない。
  読めない会社が 1 社でもあれば、終了コードを 1 にする。

使い方 (リポジトリの直下で):

    uv run --frozen --env-file .env --project pipeline python \\
      pipeline/scripts/export_yutai_annual_reports.py --out <作業場所>/reports.jsonl [--codes 1001,1002]
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import logging
import sys
import zipfile
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, date, datetime
from itertools import batched
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from jp_stock_pipeline.cloud_store.d1 import D1Store  # noqa: E402
from jp_stock_pipeline.config import load_settings  # noqa: E402
from jp_stock_pipeline.jobs.financials_reparse import Originals  # noqa: E402

logger = logging.getLogger(__name__)

ELEMENT = "jpcrp_cor:OverviewOfOperationalProceduresForSharesTextBlock"
HEADING = "株主に対する特典"
CODES_PER_QUERY = 90  # D1 の bind 上限 (100/文) に収める
YEARS_BACK = 3  # 最新と 1 期前が入る幅。決算期の変更があっても足りるよう 1 年余分に見る
WORKERS = 10

_CODES_SQL = (
    "SELECT code FROM core_stocks WHERE is_active = 1 AND instrument_type = 'equity' ORDER BY code"
)
_REPORTS_SQL = (
    "SELECT DISTINCT f.code, f.fiscal_period_end, f.doc_id, f.disclosed_at,"
    " r.sha256, r.r2_bucket, r.r2_key"
    " FROM jss_financials f"
    " LEFT JOIN jss_raw_files r ON r.doc_id = f.doc_id AND r.datatype = 'csv'"
    " WHERE f.code IN ({marks}) AND f.source = 'EDINET' AND f.disclosure_type = '本決算'"
    " AND f.fiscal_period_end >= ?"
)


@dataclass(frozen=True)
class Report:
    """1 通の有価証券報告書。原本が台帳に無ければ、場所と SHA-256 は None。"""

    code: str
    period_end: str
    doc_id: str
    submitted_at: datetime
    sha256: str | None
    bucket: str | None
    key: str | None


def load_reports(store: D1Store, codes: Sequence[str], *, today: date) -> dict[str, list[Report]]:
    """会社ごとに、決算期の新しい順で最大 2 通。同じ期に 2 通あれば後に出たものを使う。"""
    since = f"{today.year - YEARS_BACK}-{today.month:02d}-01"
    newest: dict[tuple[str, str], Report] = {}
    for chunk in batched(codes, CODES_PER_QUERY):
        sql = _REPORTS_SQL.format(marks=",".join("?" * len(chunk)))
        for row in store.query(sql, [*chunk, since]):
            report = Report(
                code=row["code"], period_end=row["fiscal_period_end"], doc_id=row["doc_id"],
                submitted_at=datetime.fromtimestamp(row["disclosed_at"], tz=UTC),
                sha256=row["sha256"], bucket=row["r2_bucket"], key=row["r2_key"],
            )
            known = newest.get((report.code, report.period_end))
            if known is None or known.submitted_at < report.submitted_at:
                newest[report.code, report.period_end] = report
    by_code: dict[str, list[Report]] = {}
    for report in sorted(newest.values(), key=lambda r: r.period_end, reverse=True):
        by_code.setdefault(report.code, []).append(report)
    return {code: by_code[code][:2] for code in sorted(by_code)}


def benefit_section(zip_bytes: bytes) -> str | None:
    """原本の CSV から「株主に対する特典」より後ろの文を取り出す。欄が無ければ None。"""
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as archive:
        for name in sorted(archive.namelist()):
            if not name.lower().endswith(".csv"):
                continue
            text = archive.read(name).decode("utf-16")
            for row in csv.DictReader(io.StringIO(text), delimiter="\t"):
                if row["要素ID"] == ELEMENT and HEADING in row["値"]:
                    return row["値"][row["値"].index(HEADING):].strip()
    return None


def read_section(report: Report, read_bytes: Callable[[str, str], bytes]) -> str | None | Exception:
    """1 通を読む。1 社の失敗でほかの会社を止めないよう、失敗は例外ではなく結果で返す。"""
    try:
        if report.sha256 is None or report.bucket is None or report.key is None:
            raise ValueError("原本が台帳に無い")
        content = read_bytes(report.bucket, report.key)
        if hashlib.sha256(content).hexdigest() != report.sha256:
            raise ValueError("原本の SHA-256 が台帳と違う")
        return benefit_section(content)
    except Exception as exc:
        return exc


def build_lines(
    by_code: dict[str, list[Report]], sections: dict[str, str | None | Exception],
) -> tuple[list[dict], list[str], list[str]]:
    """書き出す行、欄が無い会社、読めなかった書類と理由。"""
    lines: list[dict] = []
    without: list[str] = []
    failed: list[str] = []
    for code, reports in by_code.items():
        found = [sections[report.doc_id] for report in reports]
        errors = [
            f"{code} {report.doc_id}: {section!r}"
            for report, section in zip(reports, found, strict=True)
            if isinstance(section, Exception)
        ]
        if errors:
            failed.extend(errors)
        elif found[0] is None:
            without.append(code)
        else:
            latest = reports[0]
            lines.append({
                "stockCode": code,
                "docId": latest.doc_id,
                "periodEnd": latest.period_end,
                "submittedAt": latest.submitted_at.strftime("%Y-%m-%dT%H:%M:%S.000Z"),
                "sourceSha256": latest.sha256,
                "text": found[0],
                "previousText": found[1] if len(found) == 2 else None,
            })
    return lines, without, failed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", required=True, type=Path, help="書き出す JSONL。既にあれば止める")
    parser.add_argument("--codes", help="銘柄コードのカンマ区切り。省けば上場中の全社")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    settings = load_settings(dry_run=True).cloud_store
    store = D1Store(settings, writer="yutai_annual_reports")
    listed = [row["code"] for row in store.query(_CODES_SQL)]
    codes = listed if args.codes is None else sorted(set(args.codes.split(",")))
    if unknown := sorted(set(codes) - set(listed)):
        parser.error(f"上場中の普通株ではないコード: {', '.join(unknown)}")
    by_code = load_reports(store, codes, today=datetime.now(tz=UTC).date())
    reports = [report for pair in by_code.values() for report in pair]
    originals = Originals(settings)
    with ThreadPoolExecutor(WORKERS) as executor:
        found = executor.map(lambda report: read_section(report, originals.read_bytes), reports)
        sections = {r.doc_id: section for r, section in zip(reports, found, strict=True)}
    lines, without, failed = build_lines(by_code, sections)
    with args.out.open("x", encoding="utf-8") as out:
        out.writelines(json.dumps(line, ensure_ascii=False) + "\n" for line in lines)
    missing = [code for code in codes if code not in by_code]
    logger.info("書き出した会社: %d", len(lines))
    for label, values in (
        ("欄が無い会社", without), ("有価証券報告書が無い会社", missing), ("読めない書類", failed),
    ):
        logger.info("%s: %d %s", label, len(values), ", ".join(values))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
