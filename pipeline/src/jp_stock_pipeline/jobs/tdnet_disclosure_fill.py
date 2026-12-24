"""tdnet_disclosure_fill: Notion ④ 開示書類に入らなかった開示を翌日以降に埋める。

毎時の `tdnet_hourly` は 19:00 が最終回で、1 回 15 分で打ち切る。そのため
- 19 時以降に出た開示は、どの回でも ④ に入らない（毎日 数件）。
- 決算集中日は書き切れずに終わる（2026-11-13 は 2,232 件中 1,748 件が抜けた）。
翌朝の照合 (`reconcile_deferred_tail`) は取得元の一覧どうしを比べるだけで埋めない。

- 対象は前日まで。やのしんの日次一覧（終わった日はもう増えない）と ④ を書類 ID で
  比べ、無いものだけを作る。既にある行は触らない。
- 一覧の原本は毎時ジョブと同じく ⑤ へ保管し、作る行の根拠として結ぶ。
- ① の上場・廃止の状態は、期間内の同じ銘柄でいちばん新しい開示だけを反映する。
  古い開示を後から入れても、新しい状態を戻さない。過去分は終了日を既定（前日）の
  ままにして回す。
- 短信の財務 (XBRL) は扱わない。`tdnet_xbrl_backfill` が別に埋める。
- 時間の上限に来たら次の開示へ進まず、残り件数を失敗として知らせる。作った行は
  ④ に残るので、同じ指定でもう一度動かせば続きから始まる。
"""

from __future__ import annotations

import argparse
import json
import logging
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta

from ..collectors import tdnet_yanoshin
from ..convert import convert_artifact
from ..models import DisclosureRecord, RawArtifact, now_jst
from ..notion import upsert
from .runner import (
    STATUS_VERIFIED_NO_CHANGE,
    JobContext,
    apply_limit,
    build_parser,
    main_exit,
    run_job,
)
from .tdnet_hourly import YANOSHIN_LIMIT, _load_master_map, _resolve_master

logger = logging.getLogger(__name__)

JOB_NAME = "tdnet_disclosure_fill"
# 連休明けでも、休み前の夜に出た開示へ必ず何度か届く長さ。
LOOKBACK_DAYS = 10
DEFAULT_BUDGET_MINUTES = 100.0
# 取得元（個人運営の API）への GET の間隔。
FETCH_INTERVAL_SECONDS = 1.0


@dataclass(frozen=True)
class DayGap:
    day: date
    artifact: RawArtifact
    listed: tuple[DisclosureRecord, ...]
    missing: tuple[DisclosureRecord, ...]


def resolve_period(args: argparse.Namespace, today: date) -> tuple[date, date]:
    """対象の開示日。既定は前日までの 10 日間。"""
    if args.date is not None:
        if args.since is not None or args.until is not None:
            raise ValueError("--date と --since/--until は同時に指定できない")
        since = until = args.date
    else:
        until = args.until if args.until is not None else today - timedelta(days=1)
        since = (
            args.since
            if args.since is not None
            else until - timedelta(days=LOOKBACK_DAYS - 1)
        )
    if until >= today:
        raise ValueError(f"当日の一覧はまだ増える。前日までを指定する: {until}")
    if since > until:
        raise ValueError(f"期間が逆です: {since} > {until}")
    return since, until


def load_day_gap(ctx: JobContext, day: date) -> DayGap:
    """1 日分の一覧と ④ を比べる。一覧が全件か分からない日は推測せず止める。"""
    artifact, records = tdnet_yanoshin.list_disclosures(
        ctx.settings, day.strftime("%Y%m%d"), limit=YANOSHIN_LIMIT
    )
    items = json.loads(artifact.local_path.read_bytes())["items"]
    if len(items) >= YANOSHIN_LIMIT:
        raise RuntimeError(f"{day} の一覧が上限 {YANOSHIN_LIMIT} 件に達し、全件か分からない")
    listed = [record for record in records if record.disclosed_at.date() == day]
    if len(listed) != len(items):
        ctx.add_failure(
            day.isoformat(),
            f"一覧 {len(items)} 件のうち、その日の開示として読めたのは {len(listed)} 件",
        )
    if not listed:
        return DayGap(day, artifact, (), ())
    held = upsert.load_disclosure_page_map(ctx.client, ctx.settings, disclosed_date=day)
    missing = {record.doc_id: record for record in listed if record.doc_id not in held}
    return DayGap(day, artifact, tuple(listed), tuple(missing.values()))


def latest_lifecycle(gaps: list[DayGap]) -> dict[str, str]:
    """銘柄コード → 期間内でいちばん新しい上場・廃止の開示の書類 ID。"""
    latest: dict[str, DisclosureRecord] = {}
    for gap in gaps:
        for record in gap.listed:
            if record.doc_type not in upsert.LIFECYCLE_DOC_TYPES or not record.code:
                continue
            current = latest.get(record.code)
            if current is None or (record.disclosed_at, record.doc_id) > (
                current.disclosed_at, current.doc_id
            ):
                latest[record.code] = record
    return {code: record.doc_id for code, record in latest.items()}


def execute(ctx: JobContext) -> None:
    since, until = resolve_period(ctx.args, now_jst().date())
    deadline = time.monotonic() + ctx.args.budget_min * 60
    gaps: list[DayGap] = []
    day = since
    while day <= until:
        if gaps:
            time.sleep(FETCH_INTERVAL_SECONDS)
        gap = load_day_gap(ctx, day)
        gaps.append(gap)
        if gap.missing:
            logger.info("%s: 一覧 %d 件 / ④に無い %d 件", day, len(gap.listed), len(gap.missing))
        day += timedelta(days=1)
    total = sum(len(gap.missing) for gap in gaps)
    logger.info(
        "④ の抜け %s〜%s: 一覧 %d 件 / 無い %d 件",
        since, until, sum(len(gap.listed) for gap in gaps), total,
    )
    if ctx.settings.dry_run:
        logger.info("dry-run: 保存はしない")
        return
    if total == 0:
        if ctx.failed == 0:
            ctx.confirm_zero_work(STATUS_VERIFIED_NO_CHANGE)
        return
    _fill(ctx, gaps, total=total, deadline=deadline)


def _fill(ctx: JobContext, gaps: list[DayGap], *, total: int, deadline: float) -> None:
    master_map, master_map_ok = _load_master_map(ctx)
    lifecycle = latest_lifecycle(gaps)
    targets = apply_limit(
        [(gap, record) for gap in gaps for record in gap.missing], ctx.args.limit
    )
    raw_page_ids: dict[date, str | None] = {}
    tried = 0
    for gap, record in targets:
        if time.monotonic() >= deadline:
            break
        tried += 1
        if gap.day not in raw_page_ids:
            convert_artifact(gap.artifact, "json")  # 毎時ジョブと同じ形で保管する
            raw_page_ids[gap.day] = ctx.upload_raw(gap.artifact, sha_map_date=gap.day)
        record.provenance.raw_page_id = raw_page_ids[gap.day]
        master_id, master_resolved = _resolve_master(
            ctx, record.code, master_map, master_map_ok, record.doc_id
        )
        # 状態の反映を先にする。④ の行を先に作ると、途中で止まったとき次の回から
        # 「抜け」に見えなくなり、状態だけが反映されないまま残る。
        if (
            record.doc_type in upsert.LIFECYCLE_DOC_TYPES
            and record.code
            and lifecycle[record.code] == record.doc_id
            and not ctx.persist_lifecycle(
                record,
                lambda rec=record, mid=master_id, mr=master_resolved: (
                    upsert.apply_disclosure_lifecycle(
                        ctx.client, ctx.settings, rec,
                        master_page_id=mid, master_resolved=mr,
                    )
                ),
                label=f"①lifecycle:{record.doc_id}",
            )
        ):
            ctx.add_failure(record.doc_id, "①ライフサイクルを書けず、④ も作らない")
            continue
        if ctx.persist(
            record,
            lambda rec=record, mid=master_id: upsert.upsert_disclosure(
                ctx.client, ctx.settings, rec, mid, existing_page_id=None, page_resolved=True
            ),
            label=f"④{record.doc_id}",
        ):
            ctx.add_success()
        else:
            ctx.add_failure(record.doc_id, "④ に書けず")
        if tried % 200 == 0:
            logger.info("進み: %d / %d 件", tried, len(targets))
    remaining = total - tried
    logger.info(
        "④ の抜けを埋めた: 作成 %d 件 / 失敗 %d 件 / 次回へ %d 件",
        ctx.processed, ctx.failed, remaining,
    )
    if remaining and ctx.args.limit is None:
        ctx.add_failure("remaining", f"時間の上限で {remaining} 件を残した")


def _iso_date(value: str) -> date:
    return datetime.strptime(value, "%Y-%m-%d").date()


def main(argv: list[str] | None = None, *, env: dict[str, str] | None = None) -> int:
    parser = build_parser("④ 開示書類に入らなかった開示を翌日以降に埋める（再開可能）")
    parser.add_argument("--since", type=_iso_date, default=None, help="開示日の開始 (YYYY-MM-DD)")
    parser.add_argument("--until", type=_iso_date, default=None, help="開示日の終了 (既定は前日)")
    parser.add_argument(
        "--budget-min", type=float, default=DEFAULT_BUDGET_MINUTES,
        help="新しい開示に進む時間の上限（分）",
    )
    return run_job(JOB_NAME, execute, argv, parser=parser, env=env)


if __name__ == "__main__":
    main_exit(main())
