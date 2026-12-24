"""tdnet_hourly: やのしん当日分 → ④ + 原本。短信XBRL検出時は ③ へ反映 (§8.2, P3)。

- やのしんAPI失敗時は公式TDnetページパースへフォールバック (§11。実データのみ §3-2)
- 原本(一覧JSON/HTML)を ⑤ へ必ずアップロードしてから ④ を書く (§8.1-4)
- 短信 (classify=短信 かつ XBRL あり) は XBRL zip を取得 → tidy 変換 → ③ upsert
"""

from __future__ import annotations

import json
import logging
from datetime import date, datetime, timedelta
from functools import partial

from ..cloud_store import notion_pages
from ..cloud_store.d1 import D1Error, D1Store
from ..collectors import tdnet_official_fallback, tdnet_yanoshin
from ..collectors.yanoshin_upstream import (
    MAX_WATCH_SILENCE_SECONDS,
    YanoshinUpstreamStopped,
    format_yanoshin_upstream_log,
    judge_yanoshin_upstream,
    probe_yanoshin_newest,
)
from ..convert import convert_artifact, xbrl_to_csv
from ..http import FetchError, fetch
from ..licensing import source_license
from ..models import JST, ConvertStatus, DisclosureRecord, Provenance, RawArtifact, Source, now_jst
from ..notion import file_upload, upsert
from ..notion.client import NotionUnknownResultError
from ..rawstore import save_raw
from ..transform import normalize
from .runner import (
    STATUS_OBSERVED_EMPTY,
    JobContext,
    apply_limit,
    build_parser,
    main_exit,
    run_job,
)
from .scheduled import (
    ScheduledWindowError,
    add_scheduled_argument,
    assert_scheduled_io,
    assert_scheduled_source,
    scheduled_target,
    source_request_options,
)
from .tdnet_xbrl_completion import (
    XbrlProofStats,
    financial_xbrl_already_complete,
    load_tdnet_financials_by_doc_id,
)

logger = logging.getLogger(__name__)

JOB_NAME = "tdnet_hourly"

# 1日の一覧の上限。決算集中日は 2,000 件を超える（2026-11-13 は 2,232 件）。
# 1,000 件で切っていた間は、超えた分を公式ページから補っても XBRL の URL が付かず、
# 短信の財務が入らなかった。4,000 は公式一覧で読む上限（40 ページ × 100 件）と同じ。
# 到達時は公式ページ全件で補完する（無警告の取りこぼし防止）。
YANOSHIN_LIMIT = 4000


def _collect(ctx: JobContext, target_date: date) -> list[tuple[RawArtifact, list[DisclosureRecord], dict[str, str]]]:
    """一覧取得。やのしん一覧を取得し、既知の件数上限到達時だけ公式で coverage を補完。

    返り値: [(原本, records, doc_id→XBRL URL), ...]（公式は1ページ=1原本 §5.1）
    """
    assert_scheduled_source(ctx.args, now_jst())
    target = target_date.strftime("%Y%m%d")
    artifact, records = tdnet_yanoshin.list_disclosures(
        ctx.settings, target, limit=YANOSHIN_LIMIT, **source_request_options(ctx.args)
    )
    payload = json.loads(artifact.local_path.read_bytes())
    convert_artifact(artifact, "json")  # §5.2 ペア保存 (JSON→CSV+Parquet)
    batches = [(artifact, records, tdnet_yanoshin.xbrl_url_map(payload))]
    if len(records) >= YANOSHIN_LIMIT:
        # 次の上流取得より先に、取得済み一覧を物理保管する。
        ctx.upload_raw(artifact, sha_map_date=target_date)
        logger.warning(
            "やのしん一覧が上限 %d 件に到達。公式TDnetページで補完する (§11)",
            YANOSHIN_LIMIT,
        )
        seen = {r.doc_id for r in records}
        for page_artifact, page_records in tdnet_official_fallback.fetch_list_pages(
            ctx.settings, target_date,
            before_fetch=lambda: assert_scheduled_source(ctx.args, now_jst()),
            on_raw=lambda raw: ctx.upload_raw(raw, sha_map_date=target_date),
        ):
            extra = [r for r in page_records if r.doc_id not in seen]
            seen |= {r.doc_id for r in extra}
            batches.append((page_artifact, extra, {}))
    return batches


def _process_financial_xbrl(
    ctx: JobContext,
    record: DisclosureRecord,
    xbrl_url: str,
    *,
    master_id: str | None = None,
    master_resolved: bool = False,
    sha_map: dict[str, str] | None = None,
    sha_map_date=None,
) -> bool:
    """短信 XBRL → 原本⑤ → tidy → ③ upsert (§8.2)。

    master_resolved=True のとき master_id(事前①マップ由来)を ③ relation に使い、
    内部の find_stock_master_page(① per-record 検索)を省く (§8.3)。

    返り値は ③ まで書けたか。False は原本だけ保管した（決算期末を導出できず
    ③ を作れない書類）。
    """
    assert_scheduled_source(ctx.args, now_jst())
    resp = fetch(xbrl_url, **source_request_options(ctx.args))
    artifact = save_raw(
        resp.content,
        source=Source.TDNET,
        datatype="tdnet_xbrl",
        scope=record.code or record.doc_id,
        data_date=record.disclosed_at.date(),
        url=xbrl_url,
        ext="zip",
        license_tag=source_license(Source.TDNET),
        base_dir=ctx.settings.raw_data_dir,
        doc_id=record.doc_id,
    )
    # executeで通常resolverが既に同定した個社だけ。rawのための追加検索はしない。
    if record.code:
        artifact.qualified_master_page_id = master_id
    try:
        tidy = xbrl_to_csv.xbrl_zip_to_tidy(
            artifact.local_path.read_bytes(), record.code or "", record.doc_id
        )
        xbrl_to_csv.write_tidy(tidy, artifact)
    except Exception:
        # EDINETと同じく変換失敗も⑤へ保全。保管不明は送出し、③へ進まない。
        artifact.convert_status = ConvertStatus.FAILED
        ctx.upload_raw(artifact, sha_map=sha_map, sha_map_date=sha_map_date)
        raise
    raw_page_id = ctx.upload_raw(artifact, sha_map=sha_map, sha_map_date=sha_map_date)

    # ⑧ 短信 XBRL の全ファクトをローカル専用ストアへミラー（§7.1, factual-cite=内部利用）。
    ctx.mirror_xbrl_facts(tidy, artifact)

    prov = Provenance(
        source=Source.TDNET,
        license_tag=source_license(Source.TDNET),  # factual-cite (§2.1)
        data_date=record.disclosed_at.date(),
        fetched_at=now_jst(),
        raw_page_id=raw_page_id,
    )
    diagnostics: dict[str, dict] = {}
    fin = normalize.tidy_to_financial_record(
        tidy, record.code or "", prov,
        disclosed_at=record.disclosed_at, diagnostics=diagnostics,
    )
    if fin is None:
        logger.info("③レコード生成不可 (決算期末を導出できず): %s", record.doc_id)
        return False
    # ① relation: 事前マップが解決済みならそれを使い検索を省く。未解決時のみ per-record。
    if not master_resolved:
        try:
            master_id = (
                upsert.find_stock_master_page(ctx.client, ctx.settings, fin.code)
                if fin.code
                else None
            )
        except Exception as exc:  # noqa: BLE001 - relation 解決失敗は本体を止めない
            master_id = None
            logger.warning(
                "① relation 解決失敗 (master_id=None で続行 doc_id=%s): %s",
                record.doc_id, exc,
            )
    # ③ を Notion とローカルへ独立に書く（双方向フェールセーフ）。両系統失敗は
    # 呼び出し側 (execute) が「短信XBRL→③失敗」として記録する。
    assert_scheduled_io(ctx.args, now_jst())
    if not ctx.persist(
        fin,
        lambda: upsert.upsert_financial_summary(ctx.client, ctx.settings, fin, master_id),
        label=f"③{record.doc_id}",
    ):
        raise RuntimeError(f"③ を Notion/ローカル両系統に書けず: {record.doc_id}")
    # Cloudflare 正本 (D1 jss_financials)。fin is None は上で return 済み。
    # TDnet 由来なので行の license_tag は factual-cite (§2.1)。
    assert_scheduled_io(ctx.args, now_jst())
    ctx.cloud_financial_summary(
        fin, doc_id=record.doc_id, raw_sha256=artifact.sha256
    )
    # 1株当たり指標の出典 fact (#651)。③本体とは独立のベストエフォート。
    assert_scheduled_io(ctx.args, now_jst())
    ctx.cloud_per_share_facts(
        fin, diagnostics, doc_id=record.doc_id, raw_sha256=artifact.sha256
    )
    # 会社予想の開示単位レコード (#652)。予想の writer はここだけ。
    assert_scheduled_io(ctx.args, now_jst())
    ctx.cloud_financial_forecast(
        fin, diagnostics, doc_id=record.doc_id, raw_sha256=artifact.sha256
    )
    return True


def _load_map_guarded(loader, label: str):
    """事前マップを all-or-nothing でロードする。失敗時は ({}, False) で per-record へ。"""
    try:
        return loader(), True
    except Exception as exc:  # noqa: BLE001 - 失敗時は per-record 検索へフォールバック
        logger.warning("%s 事前マップ取得失敗 → per-record 検索にフォールバック: %s", label, exc)
        return {}, False


def _require_item_count(artifact: RawArtifact) -> int:
    """原本 JSON の items 件数。配列でなければ止める（0 件には読み替えない）。"""
    payload = json.loads(artifact.local_path.read_bytes())
    if not isinstance(payload, dict) or not isinstance(payload.get("items"), list):
        raise ValueError("やのしん list の items が配列でない")
    return len(payload["items"])


def _nonempty_upstream_stopped(judgement) -> bool:
    """非空一覧を上流停止にする。

    空一覧の共有判定は経過が 4 時間を超えたときだけ停止で、ちょうど 4 時間は fresh。
    非空は同じ秒数で、ちょうど 4 時間も停止にする。この 14400 秒は緩めない。
    ここで fresh でも、公式一覧の件数を確定できるまで成功にはしない
    （``_gate_official_list``）。2026-04-01 から 10-23 の JPX セッション 138 日
    （やのしん日次一覧、limit=1000）では、監視窓の開示間隔と 19:00 までの
    末尾沈黙の最大がどちらも 5400 秒で、4 時間以上は 0 日だった。
    """
    if judgement.judgement == "upstream_stopped":
        return True
    elapsed = judgement.elapsed_watch_seconds
    if elapsed is None:
        return False
    return elapsed >= MAX_WATCH_SILENCE_SECONDS


class OfficialListNotFresh(RuntimeError):
    """公式一覧の件数を確定できない。fresh にも 0 件成功にもしない。"""


# 19:00 で翌回へ回した分の照合場所。統括が catchup の保存件数へ差し替えるときは
# この値と reconcile_deferred_tail の本体だけを変える。
DEFERRED_TAIL_RECONCILE = "next_business_day_first_run"
INCIDENT_TAG = "[INC-20261026-kabulab_tool_cloudflare-tdnet-empty-success]"
_FIRST_RUN_HOUR = 9
_LAST_RUN_HOUR = 19


def floor_minute(moment: datetime) -> datetime:
    """タイムゾーン付き時刻を分へ切り捨てる。秒が無いまま分を繰り上げない。"""
    if moment.tzinfo is None or moment.utcoffset() is None:
        raise ValueError("開示時刻にタイムゾーンが必要です")
    local = moment.astimezone(JST)
    return local.replace(second=0, microsecond=0)


def _aware_disclosure(moment: datetime) -> datetime:
    if moment.tzinfo is None or moment.utcoffset() is None:
        raise ValueError("開示時刻にタイムゾーンが必要です")
    return moment.astimezone(JST)


def disclosure_cutoff(records: list[DisclosureRecord]) -> datetime:
    """やのしんの最新時刻を分へ切り捨てた締切。開示が無ければ締切を作らない。"""
    if not records:
        raise ValueError("やのしんの開示が無いので締切を切れない")
    latest = max(records, key=lambda record: _aware_disclosure(record.disclosed_at))
    return floor_minute(latest.disclosed_at)


def doc_ids_before(records: list[DisclosureRecord], cutoff: datetime) -> set[str]:
    return {
        record.doc_id
        for record in records
        if _aware_disclosure(record.disclosed_at) < cutoff
    }


def doc_ids_on_or_after(records: list[DisclosureRecord], cutoff: datetime) -> set[str]:
    return {
        record.doc_id
        for record in records
        if _aware_disclosure(record.disclosed_at) >= cutoff
    }


def previous_weekday(day: date) -> date:
    """定時が動く直前の平日。月曜は金曜。JPX 休場日は scheduled.py と同じく推測しない。"""
    prev = day - timedelta(days=1)
    while prev.weekday() >= 5:
        prev -= timedelta(days=1)
    return prev


def _join_doc_ids(doc_ids: set[str]) -> str:
    ordered = sorted(doc_ids)
    return ",".join(ordered) if ordered else "-"


def format_deferred_tail_log(
    *,
    cutoff: datetime,
    official_ids: set[str],
    yanoshin_ids: set[str],
) -> str:
    """19:00 で次の run に回した分。件数と doc_id を障害タグ付きで残す。"""
    return (
        f"{INCIDENT_TAG} deferred_tail"
        f" official_count={len(official_ids)} yanoshin_count={len(yanoshin_ids)}"
        f" official_doc_ids={_join_doc_ids(official_ids)}"
        f" yanoshin_doc_ids={_join_doc_ids(yanoshin_ids)}"
        f" cutoff={floor_minute(cutoff).isoformat()}"
    )


def _scheduled_slot_hour(ctx: JobContext) -> int | None:
    window = getattr(ctx.args, "_scheduled_window", None)
    if window is None:
        return None
    slot = window[0]
    if not isinstance(slot, datetime) or slot.tzinfo is None or slot.utcoffset() is None:
        raise ValueError("予定slotにタイムゾーン付き時刻が必要です")
    return slot.astimezone(JST).hour


def _official_list_line(census, status: str, expected_count: int, detail: str) -> str:
    return (
        f"tdnet_official_list status={status} count={census.count} expected={expected_count}"
        f" skipped={census.skipped_rows} gets={census.gets} detail={detail}"
    )


def _reject_official_list(judgement, line: str) -> None:
    logger.info(
        "%s",
        format_yanoshin_upstream_log(judgement, judgement_name="official_unconfirmed"),
    )
    logger.info("%s", line)
    raise OfficialListNotFresh(line)


def _gate_official_list(
    ctx: JobContext,
    target_date: date,
    yanoshin_records: list[DisclosureRecord],
    judgement,
) -> None:
    """時間判定が fresh のとき、締切より前の doc_id 集合を公式一覧と突き合わせる。

    締切はやのしんの最新時刻を分へ切り捨てたもの。同じ分とそれより後は次の run
    に回す。1 件でも違えば count_mismatch。リンクなし行は doc_id が無いので集合に
    入らない（census の count はリンクなしを除いた件数）。やのしんが 0 件のときは
    締切が無いので、公式件数との等号のまま（空一覧を件数未確定の成功にしない）。
    追加 GET は census の上限（40）まで。14400 秒の比較はここでは変えない。
    再試行は足さない。読めない件数を 0 で埋めない。
    """
    expected_count = len(yanoshin_records)
    if expected_count < 0:
        raise ValueError("公式一覧と突き合わせる件数は 0 以上が必要です")

    def before() -> None:
        assert_scheduled_source(ctx.args, now_jst())

    def keep(raw: RawArtifact) -> None:
        ctx.upload_raw(raw, sha_map_date=target_date)

    census = tdnet_official_fallback.census_official_list(
        ctx.settings, target_date, before_fetch=before, on_raw=keep
    )
    status = census.status
    detail = census.detail
    count = census.count
    matched = False
    if status in {"confirmed", "holiday"} and count is not None and not yanoshin_records:
        if count == expected_count:
            matched = True
        else:
            status = "count_mismatch"
            detail = f"{detail}; official={count} expected={expected_count}"
    elif status in {"confirmed", "holiday"} and count is not None:
        if len(census.records) != count:
            status = "count_mismatch"
            detail = (
                f"{detail}; official={count} expected={expected_count}"
                f"; records={len(census.records)}"
            )
        else:
            cutoff = disclosure_cutoff(yanoshin_records)
            official_rows = list(census.records)
            official_before = doc_ids_before(official_rows, cutoff)
            yanoshin_before = doc_ids_before(yanoshin_records, cutoff)
            if _scheduled_slot_hour(ctx) == _LAST_RUN_HOUR:
                logger.info(
                    "%s",
                    format_deferred_tail_log(
                        cutoff=cutoff,
                        official_ids=doc_ids_on_or_after(official_rows, cutoff),
                        yanoshin_ids=doc_ids_on_or_after(yanoshin_records, cutoff),
                    ),
                )
            if official_before != yanoshin_before:
                status = "count_mismatch"
                detail = (
                    f"{detail}; official={count} expected={expected_count}"
                    "; before_cutoff_only_official="
                    f"{_join_doc_ids(official_before - yanoshin_before)}"
                    "; before_cutoff_only_yanoshin="
                    f"{_join_doc_ids(yanoshin_before - official_before)}"
                )
            else:
                matched = True
    line = _official_list_line(census, status, expected_count, detail)
    if matched:
        logger.info("%s", line)
        return
    _reject_official_list(judgement, line)


def reconcile_deferred_tail(ctx: JobContext, target_date: date) -> None:
    """19:00 で翌回へ回した分を照合する。実装は翌平日 09:00 の前日集合比較だけ。

    前日は日が閉じているので分の締切は掛けない。catchup の保存件数へ差し替える
    ときは DEFERRED_TAIL_RECONCILE とこの関数の本体を置き換える。
    """
    if DEFERRED_TAIL_RECONCILE != "next_business_day_first_run":
        raise RuntimeError(
            f"繰越照合 {DEFERRED_TAIL_RECONCILE} は未実装です。"
            "catchup の保存件数に差し替える場合は reconcile_deferred_tail を置き換えてください。"
        )
    _reconcile_previous_weekday(ctx, target_date)


def _reconcile_previous_weekday(ctx: JobContext, target_date: date) -> None:
    prev = previous_weekday(target_date)
    assert_scheduled_source(ctx.args, now_jst())
    artifact, records = tdnet_yanoshin.list_disclosures(
        ctx.settings,
        prev.strftime("%Y%m%d"),
        limit=YANOSHIN_LIMIT,
        **source_request_options(ctx.args),
    )
    ctx.upload_raw(artifact, sha_map_date=prev)
    if len(records) >= YANOSHIN_LIMIT:
        raise OfficialListNotFresh(
            "tdnet_official_list status=partial count=None"
            f" expected={len(records)} skipped=0 gets=0"
            f" detail=前日 {prev.isoformat()} のやのしん一覧が上限 {YANOSHIN_LIMIT} 件に達し"
            " doc_id 集合を確定できない"
        )

    def before() -> None:
        assert_scheduled_source(ctx.args, now_jst())

    def keep(raw: RawArtifact) -> None:
        ctx.upload_raw(raw, sha_map_date=prev)

    census = tdnet_official_fallback.census_official_list(
        ctx.settings, prev, before_fetch=before, on_raw=keep
    )
    status = census.status
    detail = census.detail
    count = census.count
    official_ids = {record.doc_id for record in census.records}
    yanoshin_ids = {record.doc_id for record in records}
    confirmed = (
        status in {"confirmed", "holiday"}
        and count is not None
        and len(census.records) == count
    )
    if confirmed and official_ids == yanoshin_ids:
        logger.info(
            "%s previous_weekday=%s status=matched count=%d",
            INCIDENT_TAG,
            prev.isoformat(),
            count,
        )
        return
    if confirmed:
        status = "count_mismatch"
        detail = (
            f"{detail}; official={count} expected={len(records)}"
            f"; only_official={_join_doc_ids(official_ids - yanoshin_ids)}"
            f"; only_yanoshin={_join_doc_ids(yanoshin_ids - official_ids)}"
        )
    line = (
        f"{INCIDENT_TAG} previous_weekday={prev.isoformat()} "
        f"tdnet_official_list status={status} count={count} expected={len(records)}"
        f" skipped={census.skipped_rows} gets={census.gets} detail={detail}"
    )
    logger.info("%s", line)
    raise OfficialListNotFresh(line)


def _carry_if_first_run(ctx: JobContext, target_date: date) -> None:
    if _scheduled_slot_hour(ctx) != _FIRST_RUN_HOUR:
        return
    reconcile_deferred_tail(ctx, target_date)


def default_target_date(now: datetime) -> date:
    """9〜19時JSTの予定分が翌朝9時前に遅配されても対象日を進めない。"""
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("TDnet対象日の判定にはタイムゾーン付き実時刻が必要です")
    return (now.astimezone(JST) - timedelta(hours=9)).date()


def execute(ctx: JobContext) -> None:
    started = now_jst()
    planned_date = scheduled_target(JOB_NAME, ctx.args, started)
    target_date = planned_date if planned_date is not None else ctx.args.date or default_target_date(started)
    logger.info("TDnet対象日=%s (実起動=%s)", target_date, started.isoformat())
    batches = _collect(ctx, target_date)
    # records=0だけではparserの取りこぼしと区別できない。検証済みitems=[]だけを候補にする。
    observed_empty = (
        len(batches) == 1 and not batches[0][1]
        and json.loads(batches[0][0].local_path.read_bytes())["items"] == []
    )
    if observed_empty:
        ctx.upload_raw(batches[0][0], sha_map_date=target_date)
        # 当日一覧が空でも、recent の最新 pubdate が止まっていれば 0 件成功にしない。
        # 最新が対象日にあるのに当日 items が空なのも、窓が本当に空であることの否定。
        newest = probe_yanoshin_newest(ctx.settings, **source_request_options(ctx.args))
        judgement = judge_yanoshin_upstream(newest, started)
        shown = judgement.judgement
        if newest is not None and newest.astimezone(JST).date() == target_date:
            shown = "upstream_stopped"
        # 14400 秒以内の fresh でも、公式一覧が 0 件と確定するまで 0 件成功にしない。
        if shown == "fresh":
            _gate_official_list(ctx, target_date, [], judgement)
        line = format_yanoshin_upstream_log(judgement, judgement_name=shown)
        logger.info("%s", line)
        if shown == "upstream_stopped":
            raise YanoshinUpstreamStopped(f"yanoshin upstream stopped: {line}")
        ctx.confirm_zero_work(STATUS_OBSERVED_EMPTY)
        _carry_if_first_run(ctx, target_date)
        return

    # 非空でも recent の最新を見る。対象日に1件載ったあと上流が止まると、
    # 空一覧の判定には入らないまま古い一覧で成功していた。
    record_count = sum(len(records) for _artifact, records, _urls in batches)
    item_count = (
        sum(_require_item_count(artifact) for artifact, _records, _urls in batches)
        if record_count == 0
        else None
    )
    newest = probe_yanoshin_newest(ctx.settings, **source_request_options(ctx.args))
    judgement = judge_yanoshin_upstream(newest, started)
    stopped = _nonempty_upstream_stopped(judgement)
    shown = "upstream_stopped" if stopped else judgement.judgement
    unparsed = item_count is not None and item_count >= 1
    if shown == "fresh" and not unparsed:
        listed = [record for _artifact, batch, _urls in batches for record in batch]
        try:
            _gate_official_list(ctx, target_date, listed, judgement)
        except OfficialListNotFresh:
            for artifact, _records, _urls in batches:
                ctx.upload_raw(artifact, sha_map_date=target_date)
            raise
    line = format_yanoshin_upstream_log(judgement, judgement_name=shown)
    logger.info("%s", line)
    if stopped:
        for artifact, _records, _urls in batches:
            ctx.upload_raw(artifact, sha_map_date=target_date)
        raise YanoshinUpstreamStopped(f"yanoshin upstream stopped: {line}")
    if item_count is not None and item_count >= 1:
        # 原本に items があるのに1件も解析できていない。0件成功にも観測時点0件にもしない。
        for artifact, _records, _urls in batches:
            ctx.upload_raw(artifact, sha_map_date=target_date)
        ctx.add_failure("tdnet_list", f"items {item_count}件・解析0件")
        return

    # ① relation マップ(全件・有界)と ④ dedup マップ(対象日のみ)を1回ずつ事前ロード。
    # 毎時実行は同一日の一覧を丸ごと再処理するため、開示ごとの ① 検索・④ 検索(各1req)が
    # 累積し 30分cap を脅かす。事前マップで per-record 検索を排除する(§8.3)。失敗時は
    # per-record 検索へ degrade(all-or-nothing)。
    master_map, master_map_ok = _load_master_map(ctx)
    disc_entries, disc_map_ok = _load_map_guarded(
        lambda: upsert.load_disclosure_page_entries(
            ctx.client, ctx.settings, disclosed_date=target_date
        ),
        "④",
    )
    # ⑤ 重複検索の事前マップ（L-21）。原本ごとの 1 req を対象日 1 回にまとめる。
    # 失敗時は per-record 検索へ（upload 側の既定動作）。
    try:
        sha_map: dict[str, str] | None = file_upload.load_raw_page_map(
            ctx.client, ctx.settings, data_date=target_date
        )
    except Exception as exc:  # noqa: BLE001 - 失敗時は per-record 検索へフォールバック
        logger.warning("⑤ 事前マップ取得失敗 → per-record 検索にフォールバック: %s", exc)
        sha_map = None

    # sha_map は⑤の再 upload 防止のまま。完了判定には使わない（SHA は fetch 後）。
    proof = XbrlProofStats()
    candidate_ids = [
        record.doc_id
        for _artifact, records, urls in batches
        for record in apply_limit(records, ctx.args.limit)
        if _has_financial_xbrl(record, urls) and record.doc_id
    ]
    rows_by_doc = load_tdnet_financials_by_doc_id(ctx, candidate_ids, proof)

    disc_skipped = 0
    loop_deadline: ScheduledWindowError | None = None
    try:
        for artifact, records, xbrl_urls in batches:
            # 原本必須: 本番共通 strict (Notion⑤未保管で取得単位を中止 §8.1-4)
            raw_page_id = ctx.upload_raw(artifact, sha_map=sha_map, sha_map_date=target_date)

            # ③ の `core_stocks.id` を 1 回でまとめて解決する (§8.3 と同じ考え方)。
            # 毎時実行は同一日の一覧を丸ごと再処理するので、繁忙日（短信1,000件超）は
            # per-record SELECT が 1 回の実行で 1,000 往復になり 30 分 cap を脅かす。
            # 走査行は変わらない（どちらも code の UNIQUE 索引を引いた分だけ）。
            if ctx.cloud is not None:
                ctx.cloud.prefetch_stock_ids(
                    [
                        r.code
                        for r in apply_limit(records, ctx.args.limit)
                        if r.code and _has_financial_xbrl(r, xbrl_urls)
                    ]
                )

            for record in apply_limit(records, ctx.args.limit):
                assert_scheduled_source(ctx.args, now_jst())
                record.provenance.raw_page_id = raw_page_id
                # ① relation 解決: 事前マップ優先(miss は relation 欠落のみ=benign)、未取得時は
                # per-record 検索へ degrade。検索失敗も relation 無しで本体は書く(§3-2)。
                master_id, master_resolved = _resolve_master(
                    ctx, record.code, master_map, master_map_ok, record.doc_id
                )
                # ④ dedup を事前マップで省く。date-scoped マップは対象日のレコードにのみ信用
                # できるため、disclosed_at が対象日と一致する場合のみ page_resolved。
                disc_resolved = bool(
                    disc_map_ok and record.disclosed_at.date() == target_date
                )
                disc_entry = disc_entries.get(record.doc_id) if disc_resolved else None
                # L-20: 既存行と同値なら再 PATCH を省く（毎時 395 件 → 差分のみ）。
                # ローカル系統には書く（persist の notion 側だけを no-op にする）。
                if disc_entry is not None and upsert.disclosure_matches_page(
                    disc_entry[1], record, master_id
                ):
                    notion_write = partial(_existing_page_id, disc_entry[0])
                    disc_skipped += 1
                else:
                    notion_write = partial(
                        upsert.upsert_disclosure,
                        ctx.client, ctx.settings, record, master_id,
                        existing_page_id=disc_entry[0] if disc_entry else None,
                        page_resolved=disc_resolved,
                    )
                # ④ を Notion とローカルへ独立に書く（双方向フェールセーフ）
                assert_scheduled_io(ctx.args, now_jst())
                if ctx.persist(
                    record,
                    notion_write,
                    label=f"④{record.doc_id}",
                ):
                    ctx.add_success()
                else:
                    ctx.add_failure(record.doc_id, "④: Notion/ローカル両系統に書けず")
                    continue

                # 上場廃止/新規上場 開示は ① のライフサイクル状態へ反映 (§ Phase3)。
                # 事前①マップ由来の master_id を渡し、内部の ① 検索を省く。
                if record.doc_type in upsert.LIFECYCLE_DOC_TYPES:
                    assert_scheduled_io(ctx.args, now_jst())
                    if not ctx.persist_lifecycle(
                        record,
                        lambda rec=record, mid=master_id, mr=master_resolved: (
                            upsert.apply_disclosure_lifecycle(
                                ctx.client, ctx.settings, rec,
                                master_page_id=mid, master_resolved=mr,
                            )
                        ),
                        label=f"①lifecycle:{record.doc_id}",
                    ):
                        ctx.add_failure(
                            record.doc_id, "①ライフサイクル: Notion/ローカル両系統に書けず"
                        )

                if _has_financial_xbrl(record, xbrl_urls):
                    # ベストエフォート（mirror / per-share / forecast）の欠測では戻さない。
                    # それらを保存済み・不要とも扱わず、補填も成功計上もしない。
                    if financial_xbrl_already_complete(
                        ctx, record, rows_by_doc.get(record.doc_id, []),
                        master_id=master_id, stats=proof,
                    ):
                        proof.skip += 1
                    else:
                        proof.reprocess += 1
                        try:
                            _process_financial_xbrl(
                                ctx, record, xbrl_urls[record.doc_id],
                                master_id=master_id, master_resolved=master_resolved,
                                sha_map=sha_map, sha_map_date=target_date,
                            )
                        except (FetchError, file_upload.RawUploadError, NotionUnknownResultError):
                            raise  # 取得・原本保管が不明なまま次の開示を取得しない。
                        except Exception as exc:
                            # ③ 反映失敗は欠損として記録 (④ は成立済み。ダミーで埋めない §3-1)
                            ctx.add_failure(record.doc_id, f"短信XBRL→③失敗: {exc}")
    except ScheduledWindowError as exc:
        # 期限で当日ループが止まっても、09:00 の前日照合は飛ばさない。期限は握らない。
        loop_deadline = exc
    if candidate_ids:
        logger.info("%s", proof.log_line())
    if disc_skipped:
        logger.info("④ 同値 skip: %d 件の再 PATCH を省いた", disc_skipped)
    _carry_if_first_run(ctx, target_date)
    if loop_deadline is not None:
        raise loop_deadline


def _existing_page_id(pid: str) -> str:
    """同値 skip 時の notion 書き込み（何も書かず既存 page_id を返す）。"""
    return pid


def _load_master_map(ctx: JobContext) -> tuple[dict[str, str], bool]:
    """① マップを D1 写しから読む。無ければ Notion スキャンへ（L-20）。

    毎時 39 req のスキャンを 1 SELECT に置き換える。写しが空・表が無い
    （本番 DDL 前）・D1 未設定なら従来のスキャンへフォールバックする。
    """
    settings = ctx.settings.cloud_store
    if settings.d1_enabled():
        try:
            mapping = notion_pages.load_stock_master_map(
                D1Store(settings, writer=JOB_NAME)
            )
        except D1Error as exc:
            logger.warning("① D1 写しを読めない → Notion スキャンにフォールバック: %s", exc)
        else:
            if mapping:
                logger.info("① マップ: D1 写し %d 件（スキャンを省いた）", len(mapping))
                return mapping, True
            logger.warning("① D1 写しが空 → Notion スキャンにフォールバック")
    return _load_map_guarded(
        lambda: upsert.load_stock_master_map(ctx.client, ctx.settings), "①"
    )


def _has_financial_xbrl(record: DisclosureRecord, xbrl_urls: dict[str, str]) -> bool:
    """③ へ反映する短信 XBRL を持つ開示か。

    判定を 1 箇所に閉じる。`execute` の事前解決と実処理でこの条件が食い違うと、
    先に解決したコードと実際に使うコードがずれて per-code SELECT に落ちる
    （静かに遅くなるだけなので気付けない）。
    """
    return bool(
        record.doc_type == "短信" and record.has_xbrl and record.doc_id in xbrl_urls
    )


def _resolve_master(
    ctx: JobContext, code: str | None, master_map: dict[str, str], master_map_ok: bool, doc_id: str
) -> tuple[str | None, bool]:
    """① relation の (page_id, resolved) を返す。事前マップ優先、未取得時は per-record 検索。

    resolved=True は「マップで確定(値が None でも『① に該当なし』として確定)」を意味し、
    apply_disclosure_lifecycle/_process_financial_xbrl が per-record 検索に戻らないための旗。
    """
    if not code:
        return None, master_map_ok
    if master_map_ok:
        return master_map.get(code), True
    try:
        return upsert.find_stock_master_page(ctx.client, ctx.settings, code), False
    except Exception as exc:  # noqa: BLE001 - relation 解決失敗は本体を止めない
        logger.warning(
            "① relation 解決失敗 (master_id=None で続行 doc_id=%s): %s", doc_id, exc
        )
        return None, False


def main(argv: list[str] | None = None, *, env: dict[str, str] | None = None) -> int:
    parser = build_parser("TDnet適時開示 → ④ (+短信XBRL→③) (平日9-19時毎時)")
    add_scheduled_argument(parser)
    return run_job(JOB_NAME, execute, argv, parser=parser, env=env)


if __name__ == "__main__":
    main_exit(main())
