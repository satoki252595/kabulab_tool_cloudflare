"""tdnet_xbrl_backfill: 取り込めていない短信 XBRL を JPX から取り直す。

毎時の `tdnet_hourly` が時間切れや失敗で処理できなかった短信を、翌日以降に
1 件ずつ埋める。毎日動かし、過去分は期間を指定して手動で回す。

- 対象は `tdnet_xbrl_gap` が返す未取得の短信。新しい開示から処理する。
- 取得元は JPX「上場会社情報サービス」。TDnet 本体は約 1 か月で消えるが、
  こちらには過去分が残る（2026-04〜12 の抜き取り 42 件中 41 件）。同じバイト列で
  あることは保管済みの 18 件で確かめた（2026-12-24）。当日の開示はまだ
  載らないので、対象は前日まで。
- 保存は `tdnet_hourly` と同じ関数を通す（原本→③→D1）。過去の書類が新しい値を
  上書きしないのは、既にある開示日時の比較による。
- JPX に無い (404) 書類は台帳 `tdnet_xbrl_source_absence` に観測を残し、複数日
  続いたものだけを恒久不在として対象から分ける。値は作らない。それまでの間は、
  前の回で無かった書類をほかの書類の後で確かめ直す。
- 分担 (`--shard`) は銘柄コード単位。同じ会社の本体と訂正を別の処理が同時に
  書かないため。
- 時間の上限に来たら次の書類へ進まず、残り件数を出して終わる。処理済みは
  台帳で分かるので、同じ指定でもう一度動かせば続きから始まる。
"""

from __future__ import annotations

import argparse
import hashlib
import logging
import re
import time
from collections import Counter
from datetime import date, datetime, timedelta

from ..cloud_store import source_absence
from ..cloud_store.d1 import D1Store
from ..collectors.tdnet_yanoshin import DOC_TYPE_TANSHIN
from ..http import FetchError
from ..licensing import source_license
from ..models import DisclosureRecord, Provenance, Source, now_jst
from ..notion import file_upload
from ..notion.client import NotionUnknownResultError
from .runner import (
    STATUS_OUTSIDE_SCOPE,
    STATUS_VERIFIED_NO_CHANGE,
    JobContext,
    apply_limit,
    build_parser,
    main_exit,
    run_job,
)
from .tdnet_hourly import _load_master_map, _process_financial_xbrl, _resolve_master
from .tdnet_xbrl_gap import LOOKBACK_DAYS, TanshinXbrl, load_gap

logger = logging.getLogger(__name__)

JOB_NAME = "tdnet_xbrl_backfill"
JPX_DISCLOSURE_BASE = "https://www2.jpx.co.jp/disc"

DEFAULT_BUDGET_MINUTES = 150.0
# 取得元への GET の最小間隔。1 件の保存に数秒かかるため、効くのは 404 が続くとき。
MIN_FETCH_INTERVAL_SECONDS = 1.0
# これだけ続けて 404 なら、書類が無いのではなく置き場所が変わったとみて止める。
# 前の回で既に無かった書類の 404 は数えない（続きから始める回では先頭に固まる）。
MAX_CONSECUTIVE_ABSENT = 10
# 保存先（pCloud / D1）の失敗がこれだけ続いたら、残りも同じ結果になるので止める。
MAX_CONSECUTIVE_STORE_FAILURES = 3

_SHARD_RE = re.compile(r"([1-9]\d?)/([1-9]\d?)")


def jpx_xbrl_url(target: TanshinXbrl) -> str:
    return f"{JPX_DISCLOSURE_BASE}/{target.company_code}/{target.xbrl_name}"


def parse_shard(value: str) -> tuple[int, int]:
    """`2/3` = 3 分割の 2 番目。"""
    match = _SHARD_RE.fullmatch(value)
    if match is None or int(match.group(1)) > int(match.group(2)):
        raise argparse.ArgumentTypeError(f"分担は 1/3 の形で指定する: {value!r}")
    return int(match.group(1)), int(match.group(2))


def in_shard(code: str, shard: tuple[int, int]) -> bool:
    """銘柄コードだけで決まる分担。実行の時刻や対象件数が変わっても動かない。"""
    index, total = shard
    digest = hashlib.sha256(code.encode()).digest()
    return int.from_bytes(digest[:4], "big") % total == index - 1


def resolve_period(args: argparse.Namespace, today: date) -> tuple[date, date]:
    """対象の開示日。既定は前日までの 45 日間。"""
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
        raise ValueError(f"当日の短信は JPX にまだ無い。前日までを指定する: {until}")
    if since > until:
        raise ValueError(f"期間が逆です: {since} > {until}")
    return since, until


def _record(target: TanshinXbrl, fetched_at: datetime) -> DisclosureRecord:
    return DisclosureRecord(
        doc_id=target.doc_id,
        title=target.title,
        disclosed_at=target.disclosed_at,
        provenance=Provenance(
            source=Source.TDNET,
            license_tag=source_license(Source.TDNET),
            data_date=target.disclosed_date,
            fetched_at=fetched_at,
        ),
        code=target.code,
        doc_type=DOC_TYPE_TANSHIN,
        source_url=target.source_url,
        has_xbrl=True,
    )


def _load_sha_map(ctx: JobContext, day: date) -> dict[str, str] | None:
    try:
        return file_upload.load_raw_page_map(ctx.client, ctx.settings, data_date=day)
    except Exception as exc:  # noqa: BLE001 - 失敗時は原本ごとの検索に戻る（保存側の既定動作）
        logger.warning("⑤ 事前マップ取得失敗 → 原本ごとに検索: %s", exc)
        return None


class _Pace:
    """取得元への GET の間隔を空ける。"""

    def __init__(self, interval: float) -> None:
        self._interval = interval
        self._last: float | None = None

    def wait(self) -> None:
        if self._last is not None:
            delay = self._last + self._interval - time.monotonic()
            if delay > 0:
                time.sleep(delay)
        self._last = time.monotonic()


def execute(ctx: JobContext) -> None:
    today = now_jst().date()
    since, until = resolve_period(ctx.args, today)
    # 読み取りだけなので dry-run でも設定から直接組む（ops_check と同じ形）。
    store = D1Store(ctx.settings.cloud_store, writer=JOB_NAME)
    gap = load_gap(store, since, until)
    for reason in gap.unusable:
        ctx.add_failure("unusable", f"取得先を特定できない開示: {reason}")
    absent_ids = source_absence.terminal_doc_ids(store, source_absence.TDNET_XBRL)
    absent = set(absent_ids)
    targets = [item for item in gap.missing if item.doc_id not in absent]
    if absent_ids:
        logger.warning(
            "JPX に原本が無い短信として対象から分離: %d 件 (%s)",
            len(absent_ids), ", ".join(absent_ids[:10]),
        )
    mine = apply_limit(
        [item for item in targets if in_shard(item.code, ctx.args.shard)], ctx.args.limit
    )
    logger.info(
        "短信XBRL %s〜%s: 一覧 %d 件 / 未取得 %d 件 / 今回の担当 %d 件 (分担 %d/%d)",
        since, until, gap.listed, len(targets), len(mine), *ctx.args.shard,
    )
    if ctx.settings.dry_run:
        by_month = Counter(item.disclosed_date.strftime("%Y-%m") for item in mine)
        logger.info("dry-run: 取得・保存はしない。月別 %s", dict(sorted(by_month.items())))
        return
    if ctx.cloud is None:
        raise RuntimeError("D1 / 原本保存先が未設定。取り直しても台帳に残らないため始めない")
    if not mine:
        if not gap.unusable:
            ctx.confirm_zero_work(STATUS_VERIFIED_NO_CHANGE)
        return
    _backfill(ctx, store, mine, deadline=time.monotonic() + ctx.args.budget_min * 60)


def _backfill(
    ctx: JobContext, store: D1Store, targets: list[TanshinXbrl], *, deadline: float
) -> None:
    master_map, master_map_ok = _load_master_map(ctx)
    ctx.cloud.prefetch_stock_ids(sorted({item.code for item in targets}))
    observed_absent = source_absence.open_doc_ids(store, source_absence.TDNET_XBRL)
    targets = sorted(targets, key=lambda item: item.doc_id in observed_absent)
    pace = _Pace(MIN_FETCH_INTERVAL_SECONDS)
    day: date | None = None
    sha_map: dict[str, str] | None = None
    done = original_only = not_found = 0
    absent_run = store_failure_run = 0
    remaining = 0
    for position, target in enumerate(targets):
        if time.monotonic() >= deadline:
            remaining = len(targets) - position
            break
        if target.disclosed_date != day:
            day = target.disclosed_date
            sha_map = _load_sha_map(ctx, day)
        master_id, master_resolved = _resolve_master(
            ctx, target.code, master_map, master_map_ok, target.doc_id
        )
        store_failures_before = ctx.cloud_failed
        pace.wait()
        try:
            has_summary = _process_financial_xbrl(
                ctx, _record(target, now_jst()), jpx_xbrl_url(target),
                master_id=master_id, master_resolved=master_resolved,
                sha_map=sha_map, sha_map_date=day,
            )
        except FetchError as exc:
            if exc.status_code != 404:
                raise  # 拒否・障害のまま次の書類を取りに行かない。
            not_found += 1
            absent_run += target.doc_id not in observed_absent
            if absent_run >= MAX_CONSECUTIVE_ABSENT:
                raise RuntimeError(
                    f"JPX が {absent_run} 件続けて 404。置き場所が変わった可能性があるため止める"
                    f" (最後の書類 {target.doc_id})"
                ) from exc
            source_absence.record(
                store, source_absence.TDNET_XBRL,
                doc_id=target.doc_id, code=target.code, now=now_jst(),
            )
            logger.warning(
                "JPX に原本が無い: %s %s %s", target.disclosed_date, target.code, target.doc_id
            )
            continue
        except (file_upload.RawUploadError, NotionUnknownResultError):
            raise  # 原本の保管が不明なまま次の書類を取りに行かない。
        except Exception as exc:  # noqa: BLE001 - 1 書類の変換失敗で残りを止めない
            ctx.add_failure(target.doc_id, f"短信XBRL→③失敗: {exc}")
        else:
            done += 1
            original_only += 0 if has_summary else 1
            ctx.add_success()
            if target.doc_id in observed_absent:
                source_absence.resolve(
                    store, source_absence.TDNET_XBRL, doc_id=target.doc_id, now=now_jst()
                )
        absent_run = 0
        store_failure_run = (
            store_failure_run + 1 if ctx.cloud_failed > store_failures_before else 0
        )
        if store_failure_run >= MAX_CONSECUTIVE_STORE_FAILURES:
            raise RuntimeError(
                f"pCloud / D1 への保存が {store_failure_run} 件続けて失敗したため止める"
            )
        if (position + 1) % 100 == 0:
            logger.info("進み: %d / %d 件", position + 1, len(targets))
    logger.info(
        "短信XBRL 再取得: 保存 %d 件（うち原本のみ %d 件）/ JPXに無い %d 件 / 失敗 %d 件"
        " / 時間切れで次回へ %d 件",
        done, original_only, not_found, ctx.failed, remaining,
    )
    if done == 0 and ctx.failed == 0 and not_found > 0:
        # 残りは全て取得元に無いと確認できた。空振りの成功とは区別する。
        ctx.confirm_zero_work(STATUS_OUTSIDE_SCOPE)


def _iso_date(value: str) -> date:
    return datetime.strptime(value, "%Y-%m-%d").date()


def main(argv: list[str] | None = None, *, env: dict[str, str] | None = None) -> int:
    parser = build_parser("取り込めていない短信 XBRL を JPX から取り直す（再開可能）")
    parser.add_argument("--since", type=_iso_date, default=None, help="開示日の開始 (YYYY-MM-DD)")
    parser.add_argument("--until", type=_iso_date, default=None, help="開示日の終了 (既定は前日)")
    parser.add_argument(
        "--shard", type=parse_shard, default=(1, 1), help="分担 (例 1/3。銘柄コード単位)"
    )
    parser.add_argument(
        "--budget-min", type=float, default=DEFAULT_BUDGET_MINUTES,
        help="新しい書類に進む時間の上限（分）",
    )
    return run_job(JOB_NAME, execute, argv, parser=parser, env=env)


if __name__ == "__main__":
    main_exit(main())
