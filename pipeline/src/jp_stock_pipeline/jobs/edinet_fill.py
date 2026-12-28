"""edinet_fill: EDINET の原本と Notion ④ 開示書類の抜けを、翌日以降に埋める。

`edinet_daily` は 1 日 1 回、その日の一覧だけを処理する。そのため
- 動かなかった日（2026-07-06・07-13〜17・10-05）と途中で止まった日（10-19）は、
  日付を指定して動かし直さない限り抜けたままになる。
- 対象会社の見分け方を直す前（2026-09-10 まで）の大量保有報告書は、ほぼ全部が無い。

- 対象は前日まで。EDINET の一覧にある対象書類を、⑤ 原本の取得 URL・④ の書類管理番号と
  比べ、足りない書類だけを日次ジョブと同じ処理へ渡す。
- 原本と ④ が揃っていても、D1 の財務の行に反映されていない財務書類は処理し直す。
  2026-07-31 以前に提出された訂正報告書の多くは、原本だけが保管され、訂正前の数値が
  残っていた。反映済みとみなすのは、その書類の行があるか、同じ決算期の行が、その書類
  以後の EDINET の書類で更新されているとき。短信の行は数えない。有報・半期報告書の値を
  短信より優先するため（`financial_precedence`）。
- 比べるのはその日に提出された書類だけ。過去の書類が情報修正で再び載った行は、
  提出した日の側で数える。
- 有報・半期などの財務書類を先に、その中では新しい日から処理する。件数の多い
  大量保有報告書は後へ回す（`--financial-only` を付けると財務書類だけにする）。
- 大量保有報告書は提出から 5 年で公開が終わる。過去分は `--holdings-only` で古い期間から埋める。
- 後から入れても新しい値は戻らない。③ と D1 は、同じ出典の古い書類では上書きしない
  （後年の有報から作った、配当だけの行は除く。`cloud_store/financials.py`）。
- 取得できない書類は失敗に数えて次へ進み、続けて失敗したら取得元の障害とみて止める。
  保管の結果が分からないときは、日次ジョブと同じくその場で止める。
- 分担 (`--shard`) は会社単位。同じ会社の財務の行を、別の処理が同時に書かないため。
- 時間の上限に来たら次の書類へ進まない。同じ指定でもう一度動かせば続きから始まる。
"""

from __future__ import annotations

import calendar
import logging
import re
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from itertools import batched

from ..cloud_store.d1 import MAX_BOUND_PARAMS, D1Store
from ..collectors import edinet
from ..convert import json_to_parquet
from ..http import FetchError
from ..models import JST, RawArtifact, Source, now_jst
from ..notion import file_upload, upsert
from ..notion.client import NotionUnknownResultError
from . import edinet_daily
from .runner import (
    STATUS_VERIFIED_NO_CHANGE,
    JobContext,
    apply_limit,
    build_parser,
    main_exit,
    run_job,
)
from .tdnet_disclosure_fill import resolve_period
from .tdnet_xbrl_backfill import in_shard, parse_shard

logger = logging.getLogger(__name__)

JOB_NAME = "edinet_fill"
DEFAULT_BUDGET_MINUTES = 100.0
# 一覧 API への GET の間隔。
LIST_INTERVAL_SECONDS = 1.0
MAX_CONSECUTIVE_FETCH_ERRORS = 3

TYPE_XBRL, TYPE_PDF, TYPE_CSV = 1, 2, 5

SEMIANNUAL_DOC_TYPES = frozenset({
    edinet.DOC_TYPE_SEMIANNUAL_REPORT, edinet.DOC_TYPE_SEMIANNUAL_REPORT_AMEND,
})
# 半期報告書の期間を、半期ではなく年度で届け出る会社がある。
MAX_HALF_YEAR_DAYS = 200
_PERIOD_IN_TITLE = re.compile(r"[(（](\d{4}/\d{2}/\d{2})[－-](\d{4}/\d{2}/\d{2})[)）]")
# 財務の行が決算を反映しているかを見る列。有報は過去 5 年分の配当も行にするので、
# 配当だけの行をその期の決算とは数えない。
_STATEMENT_COLUMNS = (
    "net_sales", "operating_income", "ordinary_income", "net_income",
    "eps", "bps", "equity_ratio_pct", "cf_operating",
)


@dataclass
class DayGap:
    day: date
    artifact: RawArtifact
    targets: int
    missing: list[dict]  # 原本か ④ の行が無い書類
    unreflected: list[dict]  # 揃っているが、財務の行に反映されていない書類
    sha_map: dict[str, str]
    disclosures: dict[str, tuple[str, dict]]
    list_page_id: str | None = field(default=None)


def is_financial(doc: dict) -> bool:
    return doc.get("docTypeCode") in edinet_daily.FINANCIAL_DOC_TYPES


def select_targets(
    docs: list[dict], day: date, edinet_map: dict[str, str]
) -> tuple[list[dict], int]:
    """その日に提出された対象書類と、会社を特定できない年次報告書の件数を返す。

    後者は、非上場会社か未登録の会社。日次ジョブが公式の会社一覧で見分け、
    未登録なら失敗として知らせるので、ここでは数だけを残す。
    """
    targets: list[dict] = []
    unidentified = 0
    for doc in docs:
        if not edinet.is_target_document(doc) or not edinet.has_identifiable_company(doc):
            continue
        if (doc.get("submitDateTime") or "")[:10] != day.isoformat():
            continue
        if (
            edinet.has_sec_code(doc)
            or edinet.is_large_holding(doc)
            or edinet.resolve_company_code(doc, edinet_map) is not None
        ):
            targets.append(doc)
        else:
            unidentified += 1
    return targets, unidentified


def shard_key(doc: dict, edinet_map: dict[str, str]) -> str:
    """分担を決める値。会社を特定できない書類は、会社の行に触らないので書類ごとに分ける。"""
    return edinet.resolve_company_code(doc, edinet_map) or doc["docID"]


def is_missing(doc: dict, urls: frozenset[str], disclosures: dict[str, tuple[str, dict]]) -> bool:
    """原本（財務書類の本文・PDF）か ④ の行のどれかが無いか。"""
    doc_id = doc["docID"]

    def held(*doc_types: int) -> bool:
        return any(edinet.document_url(doc_id, doc_type) in urls for doc_type in doc_types)

    return (
        doc_id not in disclosures
        or (is_financial(doc) and not held(TYPE_CSV, TYPE_XBRL))
        or (doc.get("pdfFlag") == "1" and not held(TYPE_PDF))
    )


def _half_year_end(start: date) -> date:
    """期首から 6 か月目の末日（4/1 始まりなら 9/30、5/9 始まりなら 11/8）。"""
    years, month = divmod(start.month - 1 + 6, 12)
    first = date(start.year + years, month + 1, 1)
    last = first.replace(day=calendar.monthrange(first.year, first.month)[1])
    return min(first + timedelta(days=start.day - 2), last)


def statement_period_end(doc: dict) -> date | None:
    """財務書類が報告する決算期末。一覧から読み取れなければ None。

    訂正報告書は一覧の期間が空で、書類名にだけ書かれている。
    """
    start, end = doc.get("periodStart"), doc.get("periodEnd")
    if not end:
        in_title = _PERIOD_IN_TITLE.search(doc.get("docDescription") or "")
        if in_title is None:
            return None
        start, end = (value.replace("/", "-") for value in in_title.groups())
    try:
        period_end = date.fromisoformat(end)
        period_start = date.fromisoformat(start) if start else None
    except ValueError:
        return None
    if (
        doc.get("docTypeCode") in SEMIANNUAL_DOC_TYPES
        and period_start is not None
        and (period_end - period_start).days > MAX_HALF_YEAR_DAYS
    ):
        return _half_year_end(period_start)
    return period_end


def load_statement_rows(store: D1Store, codes: set[str], since: datetime) -> dict[str, list[dict]]:
    """`since` 以後に提出された EDINET の書類で書かれた、決算の値を持つ財務の行を銘柄ごとに返す。"""
    has_statement = " OR ".join(f"{column} IS NOT NULL" for column in _STATEMENT_COLUMNS)
    rows: dict[str, list[dict]] = {}
    for chunk in batched(sorted(codes), MAX_BOUND_PARAMS - 1):
        for row in store.query(
            "SELECT code, fiscal_period_end, disclosed_at, doc_id FROM jss_financials"
            f" WHERE code IN ({', '.join('?' * len(chunk))}) AND source = 'EDINET'"
            " AND disclosed_at >= ?"
            f" AND ({has_statement})",
            [*chunk, int(since.timestamp())],
        ):
            rows.setdefault(row["code"], []).append(row)
    return rows


def is_reflected(doc: dict, rows: list[dict]) -> bool:
    """その書類の行があるか、同じ決算期の行がその書類以後の書類で更新されているか。

    決算期末が分からない書類は、その書類の行があるときだけ反映済みとする。
    """
    if any(row["doc_id"] == doc["docID"] for row in rows):
        return True
    period_end = statement_period_end(doc)
    if period_end is None:
        return False
    submitted = int(edinet.to_disclosure_record(doc).disclosed_at.timestamp())
    return any(
        row["fiscal_period_end"] == period_end.isoformat() and row["disclosed_at"] >= submitted
        for row in rows
    )


def find_unreflected(
    store: D1Store, day: date, docs: list[dict], edinet_map: dict[str, str]
) -> list[dict]:
    """原本と ④ は揃っているが、財務の行に反映されていない財務書類を返す。

    CSV の無い書類は対象にしない。XBRL の ZIP は取るたびに中身が変わり、処理し直すと
    原本の行が増えるため。信託・投資信託の決算は、会社の財務の行にならないので除く。
    """
    codes = {
        doc["docID"]: code for doc in docs
        if is_financial(doc) and doc.get("csvFlag") == "1" and not edinet.is_fund_document(doc)
        and (code := edinet.resolve_company_code(doc, edinet_map)) is not None
    }
    if not codes:
        return []
    rows = load_statement_rows(
        store, set(codes.values()), datetime.combine(day, datetime.min.time(), tzinfo=JST)
    )
    return [
        doc for doc in docs
        if doc["docID"] in codes and not is_reflected(doc, rows.get(codes[doc["docID"]], []))
    ]


def load_day_gap(
    ctx: JobContext, store: D1Store, day: date, edinet_map: dict[str, str]
) -> DayGap:
    artifact, docs = edinet.list_documents(ctx.settings, day)
    targets, unidentified = select_targets(docs, day, edinet_map)
    targets = [doc for doc in targets if in_shard(shard_key(doc, edinet_map), ctx.args.shard)]
    if ctx.args.financial_only:
        targets = [doc for doc in targets if is_financial(doc)]
    if ctx.args.holdings_only:
        targets = [doc for doc in targets if edinet.is_large_holding(doc)]
    if unidentified:
        logger.info("%s: 会社を特定できない年次報告書 %d 件（日次ジョブの判定に任せる）", day, unidentified)
    if not targets:
        return DayGap(day, artifact, 0, [], [], {}, {})
    held = file_upload.load_raw_day(ctx.client, ctx.settings, source=Source.EDINET, data_date=day)
    disclosures = upsert.load_disclosure_page_entries(ctx.client, ctx.settings, disclosed_date=day)
    missing: list[dict] = []
    archived: list[dict] = []
    for doc in targets:
        (missing if is_missing(doc, held.urls, disclosures) else archived).append(doc)
    unreflected = find_unreflected(store, day, archived, edinet_map)
    return DayGap(
        day, artifact, len(targets), missing, unreflected, held.page_ids,
        {
            doc["docID"]: disclosures[doc["docID"]]
            for doc in (*missing, *unreflected) if doc["docID"] in disclosures
        },
    )


def execute(ctx: JobContext) -> None:
    since, until = resolve_period(ctx.args, now_jst().date())
    deadline = time.monotonic() + ctx.args.budget_min * 60
    master_map, edinet_map, master_map_ok = edinet_daily._load_master_maps(ctx)
    if not master_map_ok:
        # 逆引き無しで比べると、大量保有報告書を会社なしの行で作ってしまう。
        raise RuntimeError("① の銘柄表を読めないため、抜けを判定しない")
    # 読み取りだけなので dry-run でも設定から直接組む（tdnet_xbrl_backfill と同じ形）。
    store = D1Store(ctx.settings.cloud_store, writer=JOB_NAME)
    gaps: list[DayGap] = []
    day = until
    while day >= since:
        if gaps:
            time.sleep(LIST_INTERVAL_SECONDS)
        gap = load_day_gap(ctx, store, day, edinet_map)
        gaps.append(gap)
        if gap.missing or gap.unreflected:
            financial = sum(is_financial(doc) for doc in gap.missing)
            logger.info(
                "%s: 対象 %d 件 / 無い %d 件（財務 %d・大量保有 %d）/ 財務の行に未反映 %d 件",
                day, gap.targets, len(gap.missing), financial, len(gap.missing) - financial,
                len(gap.unreflected),
            )
        day -= timedelta(days=1)
    unreflected = [doc["docID"] for gap in gaps for doc in gap.unreflected]
    total = sum(len(gap.missing) for gap in gaps) + len(unreflected)
    logger.info(
        "EDINET の抜け %s〜%s (分担 %d/%d): 対象 %d 件 / 無い %d 件 / 財務の行に未反映 %d 件%s",
        since, until, *ctx.args.shard,
        sum(gap.targets for gap in gaps), total - len(unreflected), len(unreflected),
        f"（{', '.join(unreflected[:10])}）" if unreflected else "",
    )
    if ctx.settings.dry_run:
        logger.info("dry-run: 保存はしない")
        return
    if total == 0:
        ctx.confirm_zero_work(STATUS_VERIFIED_NO_CHANGE)
        return
    _fill(
        ctx, gaps, total=total, deadline=deadline,
        master_map=master_map, edinet_map=edinet_map,
    )


def _fill(
    ctx: JobContext, gaps: list[DayGap], *, total: int, deadline: float,
    master_map: dict[str, str], edinet_map: dict[str, str],
) -> None:
    queue = [(gap, doc) for gap in gaps for doc in (*gap.missing, *gap.unreflected)]
    queue.sort(key=lambda item: not is_financial(item[1]))
    targets = apply_limit(queue, ctx.args.limit)
    tried = fetch_errors = 0
    for gap, doc in targets:
        if time.monotonic() >= deadline:
            break
        tried += 1
        try:
            if gap.list_page_id is None:
                json_to_parquet.convert_artifact(gap.artifact, "json")
                gap.list_page_id = ctx.upload_raw(
                    gap.artifact, sha_map=gap.sha_map, sha_map_date=gap.day
                )
            edinet_daily._process_document(
                ctx, doc, gap.list_page_id,
                master_map=master_map, master_map_ok=True, edinet_map=edinet_map,
                disc_map=gap.disclosures, disc_map_ok=True, target_date=gap.day,
                sha_map=gap.sha_map,
            )
        except (file_upload.RawUploadError, NotionUnknownResultError):
            raise  # 保管が不明なまま次の書類を取得しない。
        except FetchError as exc:
            ctx.add_failure(doc["docID"], f"EDINET から取得できない: {exc}")
            fetch_errors += 1
            if fetch_errors >= MAX_CONSECUTIVE_FETCH_ERRORS:
                raise RuntimeError(f"EDINET の取得に {fetch_errors} 件続けて失敗したため止める") from exc
            continue
        except Exception as exc:  # noqa: BLE001 - 1 書類の失敗で残りを止めない
            ctx.add_failure(doc["docID"], f"書類処理失敗: {exc}")
        else:
            ctx.add_success()
        fetch_errors = 0
        if tried % 100 == 0:
            logger.info("進み: %d / %d 件", tried, len(targets))
    remaining = total - tried
    logger.info(
        "EDINET の抜けを埋めた: 処理 %d 件 / 失敗 %d 件 / 次回へ %d 件",
        ctx.processed, ctx.failed, remaining,
    )
    if remaining and ctx.args.limit is None:
        ctx.add_failure("remaining", f"時間の上限で {remaining} 件を残した")


def _iso_date(value: str) -> date:
    return datetime.strptime(value, "%Y-%m-%d").date()


def main(argv: list[str] | None = None, *, env: dict[str, str] | None = None) -> int:
    parser = build_parser("EDINET の原本と ④ 開示書類の抜けを翌日以降に埋める（再開可能）")
    parser.add_argument("--since", type=_iso_date, default=None, help="提出日の開始 (YYYY-MM-DD)")
    parser.add_argument("--until", type=_iso_date, default=None, help="提出日の終了 (既定は前日)")
    kinds = parser.add_mutually_exclusive_group()
    kinds.add_argument(
        "--financial-only", action="store_true",
        help="大量保有報告書を除き、有報・半期・四半期などの財務書類だけを埋める",
    )
    kinds.add_argument(
        "--holdings-only", action="store_true", help="大量保有報告書だけを埋める",
    )
    parser.add_argument(
        "--shard", type=parse_shard, default=(1, 1), help="分担 (例 1/3。会社単位)"
    )
    parser.add_argument(
        "--budget-min", type=float, default=DEFAULT_BUDGET_MINUTES,
        help="新しい書類に進む時間の上限（分）",
    )
    return run_job(JOB_NAME, execute, argv, parser=parser, env=env)


if __name__ == "__main__":
    main_exit(main())
