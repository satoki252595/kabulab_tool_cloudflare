"""ops_check: 鮮度とジョブ結果を読んで SLO 違反だけを報告する。

**何も書かない。** 読んで判定し、違反があれば非ゼロで終了する。
記録は `jobs/freshness_probe.py`（別ジョブ）が行い、Issue は GitHub Actions 側が
立てる（記録・判定・通知を分ける）。

これまで「壊れても音が鳴らない」状態だった:
- 14 workflow に `if: failure()` も webhook も 0 行
- `jss_job_runs` / `jss_dataset_freshness` は器だけで 0 行
- stockStock は一部失敗を exit 0 にするので毎日 failed>0 でも緑
- kabulab-cf は failed>0 で exit 1 なので 35% が赤（どちらも情報量ゼロ）

判定は「異常だけを出す」。正常時に何も言わないのは、通知が多いと
見なくなるため（設計書 §7.6）。**この原則は自分自身にも適用する**: 毎日必ず
鳴る判定を作ったら、それは通知を殺すのと同じである。だから既知の赤は
`slo.ACCEPTED_RED` で宣言して警告に落とし、空振り検知からは診断ジョブを除く。
更新しないと決めたデータセット（`slo.NOT_REFRESHED`）は加齢を判定せず、
「判定対象外」と理由をログに出す（0 行・測れないは引き続き違反にする）。

唯一の例外が再取得計画（`--refetch-plan-out`）: 検知した欠測のうち
既存の手動 dispatch 入口で安全に埋め直せる分（`jobs/refetch_plan.py`）
を、同一 job 内の受け渡し用 JSON としてローカルファイルへ書く。
D1/R2/Notion へは従来どおり書かず、dispatch 自体もしない
（ops_check.yml のシェルが行う）。
"""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta

from ..cloud_store import slo, source_absence
from ..cloud_store.d1 import D1Error, D1Store
from ..cloud_store.r2 import R2Error, R2Store
from ..config import CloudStoreSettings
from ..collectors.tdnet_yanoshin import BASE_URL
from ..collectors.yanoshin_upstream import (
    format_yanoshin_upstream_log,
    judge_yanoshin_upstream,
)
from ..contracts.stock_code import source_code_to_ticker
from ..http import FetchError, fetch
from ..models import JST
from ..contracts.market_calendar import is_session_day, latest_session_date
from .freshness_probe import CAPACITY_DATASET
from .macro_schedule import macro_schedule
from .refetch_plan import RefetchRequest, vwap_daily_request, write_plan
from .runner import STATUS_SUCCESS, JobContext, build_parser, main_exit, run_job
from .tdnet_xbrl_gap import LOOKBACK_DAYS, load_gap

logger = logging.getLogger(__name__)

JOB_NAME = "ops_check"

# 観測ジョブ（鮮度を記録する側）。生存確認の対象。
PROBE_JOB_NAME = "freshness_probe"

# 判定に必要な4列。row_or_object_count を読まないと「0 件なのに緑」が起きる。
FRESHNESS_SQL = (
    "SELECT dataset, latest_data_date, row_or_object_count, updated_at"
    " FROM jss_dataset_freshness"
)

# 空振り検知から外すジョブ。収集を1件もしないのが正常な診断・観測ジョブたち。
#
# allowlist（収集ジョブだけを検知対象にする）にはしない。新しい収集ジョブを
# 足した人が登録を忘れると「黙って検知しない穴」が空くが、denylist の書き忘れは
# 「うるさいが安全な誤警報」で済む。安全側に倒す。
DIAGNOSTIC_JOBS: tuple[str, ...] = ("ops_check", "cloud_check", PROBE_JOB_NAME)

# 原本検証済み0件/対象外は専用の成功statusで残る。理由不明の「成功」だけを数える。
# 直近の実行で「処理ゼロの成功」が続いていないか。EDINET の 11 営業日は
# これで拾える。D1 の compound SELECT 上限を避けて 1 文にする。
#
# `AND status = ?` が無いと**失敗した実行まで「処理ゼロで成功している」と報告する**。
# 実測で `jss_job_runs` の 2 行はどちらも ops_check 自身の
# `status='失敗' processed=0` で、このまま 3 日続けば発火する状態だった。
#
# `finished_at >= ... -30 days` (L-17): 全行の ROW_NUMBER は表が育つと
# 全走査になる。`idx_jss_job (job_name, finished_at)` を効かせるため
# 直近 30 日に窓を切る。`record_job_run` の 90 日剪定と対で範囲を保つ。
IDLE_RUNS_SQL = (
    "SELECT job_name, COUNT(*) AS n FROM ("
    "  SELECT job_name, processed, status, ROW_NUMBER() OVER"
    "   (PARTITION BY job_name ORDER BY finished_at DESC) AS rn"
    "  FROM jss_job_runs WHERE job_name NOT IN ({placeholders})"
    "  AND finished_at >= strftime('%s','now','-30 days')"
    ") WHERE rn <= ? AND processed = 0 AND status = ? GROUP BY job_name"
    " HAVING COUNT(*) >= ?"
).format(placeholders=", ".join("?" for _ in DIAGNOSTIC_JOBS))

# 観測ジョブの生存確認。**status を絞らないと「毎日失敗していても生きている」を
# 返す**（runner は status に関わらず 1 行書く）。
PROBE_ALIVE_SQL = (
    "SELECT MAX(finished_at) AS last_ok FROM jss_job_runs"
    " WHERE job_name = ? AND status = ?"
)

# 連続で処理ゼロが続いたら異常とみなす本数。
IDLE_RUN_WINDOW = 5
IDLE_RUN_THRESHOLD = 3

# 観測ジョブが日次なので、2 日黙ったら止まっていると見る（祝日でも cron は動く）。
PROBE_MAX_SILENCE_HOURS = 48.0

# D1 容量の赤の閾値。D1 の 10GB 上限は**引き上げ不可**なので、残り 2GB の
# 8GB で落とす (DB 分割か R2 退避の対応を取る猶予を残す)。Cloudflare の
# GB 表記に合わせて 10 進 (1GB = 1,000,000,000 bytes) で割る。
D1_CAPACITY_RED_BYTES = 8_000_000_000

CAPACITY_SQL = "SELECT bytes FROM jss_dataset_freshness WHERE dataset = ?"

# INC-20261008-kabulab_tool_cloudflare-ir-pdf-502
# 適時開示 PDF を Notion に残す前に TDnet 原本が消えると、ファイルプロキシは 502 になる。
# 2026-10-08 02:38 JST の実測: 公開後 37 日は 206、41 日は 404。
# ただし JPX「上場会社情報サービス」には過去分が残る（2026-12-24 実測）。40 日を過ぎた
# 未保管も `ir-pdf-backfill.yml` が埋めるので、判定は毎日取り込んでいる期間の始まり
# (IR_PDF_COVERAGE_START。scripts/sync/ir-pdf-backfill.ts の COVERAGE_START と同じ日)
# から全部を数える。以前は 40 日より古い分を数えず、約 1.9 万件の欠けが見えなかった。
# SLO は「公開から 8 日（catchup 窓 7 日 + 起動が翌早朝へずれる分）を超えて
# notion_page_id が空」。
#
# 原本の恒久不在（差替・取り下げで両経路 404）は、writer が台帳
# `ir_pdf_source_absence` に観測を残す。異なる JST 日で3日以上・48時間以上
# にわたって不在が続いた文書は「終端」として未保管の違反から分け、
# 毎日 warning で出し続ける（黙らせない）。終端までは従来どおり違反。
IR_PDF_SLO_MIN_AGE_DAYS = 8
IR_PDF_COVERAGE_START = datetime(2026, 4, 1, tzinfo=JST)
_DAY_SECONDS = 86_400
_IR_PDF_INCIDENT = "[INC-20261008-kabulab_tool_cloudflare-ir-pdf-502]"
_IR_PDF_GAP_WHERE = (
    " WHERE (notion_page_id IS NULL OR notion_page_id = '')"
    " AND pubdate >= ? AND pubdate <= ?"
)
_IR_PDF_TERMINAL_EXISTS = (
    "EXISTS (SELECT 1 FROM ir_pdf_source_absence a"
    " WHERE a.tdnet_id = ir_disclosures.tdnet_id"
    " AND a.resolved_at IS NULL AND a.observed_days >= 3"
    " AND (julianday(a.last_seen_at) - julianday(a.first_seen_at)) * 86400 >= 172800)"
)
IR_PDF_GAP_COUNT_SQL = (
    "SELECT COUNT(*) AS n FROM ir_disclosures"
    + _IR_PDF_GAP_WHERE
    + f" AND NOT {_IR_PDF_TERMINAL_EXISTS}"
)
IR_PDF_GAP_SAMPLE_SQL = (
    "SELECT tdnet_id FROM ir_disclosures"
    + _IR_PDF_GAP_WHERE
    + f" AND NOT {_IR_PDF_TERMINAL_EXISTS}"
    + " ORDER BY pubdate ASC, tdnet_id ASC LIMIT 30"
)
IR_PDF_TERMINAL_COUNT_SQL = (
    "SELECT COUNT(*) AS n FROM ir_disclosures"
    + _IR_PDF_GAP_WHERE
    + f" AND {_IR_PDF_TERMINAL_EXISTS}"
)
IR_PDF_TERMINAL_SAMPLE_SQL = (
    "SELECT tdnet_id FROM ir_disclosures"
    + _IR_PDF_GAP_WHERE
    + f" AND {_IR_PDF_TERMINAL_EXISTS}"
    + " ORDER BY pubdate ASC, tdnet_id ASC LIMIT 30"
)

# INC-20261008-kabulab_tool_cloudflare-ir-universe-gap
# TDnet 一覧にあり、取込母集団（disclosureIngestCondition と同じ述語）に入り、
# ir_disclosures に行が無い開示。行が無いので PDF の SLO には出ない。
# catchup は公開 40 日以内の欠測を挿入する。この判定は、その catchup が
# 走る前の当日分で毎日赤にしない。
# catchup は平日 20:00 JST 予定で、実際の開始はしばしば翌日 02:00-04:30 JST。
# 金曜予定は土曜朝、次は月曜予定の火曜朝。土曜の開示は月曜 23:30 の時点では
# まだ catchup を通っていない。公開から 3 日を超えた欠けだけを失敗にする。
# 40 日は src/cron/ir-catalog-tdnet.ts の TDNET_PDF_RETAIN_DAYS と同じ値。
IR_UNIVERSE_GAP_MIN_AGE_DAYS = 3
IR_UNIVERSE_GAP_RETAIN_DAYS = 40
_IR_UNIVERSE_GAP_INCIDENT = "[INC-20261008-kabulab_tool_cloudflare-ir-universe-gap]"
_TDNET_LIST_DAY_LIMIT = 8000
_TDNET_LIST_INTERVAL_S = 0.75
# instrument_type は WHERE だけ。値は SELECT しない。ETF/REIT は入れない。
# 正本は src/shared/db/active-equity.ts の disclosureIngestCondition。
_INGEST_CODE_SQL = (
    "SELECT code FROM core_stocks"
    " WHERE instrument_type = ? OR (is_active = ? AND instrument_type IS NULL)"
)
_EXISTING_TDNET_SQL = "SELECT tdnet_id FROM ir_disclosures WHERE pubdate >= ?"


# INC-20261008-kabulab_tool_cloudflare-financials-stale
# 定時マクロは予定日の1行しか書かない。Yahoo 429 でその日が欠けると、
# 次の run が新しい日を書くと MAX(date) だけでは穴が見えなくなる。
# 窓は writer の MACRO_CONTEXT_GAP_LOOKBACK_DAYS と同じ 30 暦日
# （終端日を含む。JPX と NYSE が両方開いている日だけ）。
_MACRO_GAP_INCIDENT = "[INC-20261008-kabulab_tool_cloudflare-financials-stale]"
MACRO_CONTEXT_GAP_LOOKBACK_DAYS = 30
_MACRO_DATES_SQL = (
    "SELECT date FROM swing_market_context WHERE date >= ? AND date <= ?"
)

# INC-20261107-kabulab_tool_cloudflare-sector-daily-gap
# セクター日次集計 (aggregateSectorDaily) は当日の indicators 断面だけを
# 読むため、被覆率 90% 未満でスキップした日は翌日以降も埋まらない
# (実測: 2026-10-29・2026-11-06 が恒久欠落)。writer の保持 30 日に
# 合わせ、直近 30 暦日の JPX 営業日に行が無い日を数える。
_SECTOR_DAILY_INCIDENT = "[INC-20261107-kabulab_tool_cloudflare-sector-daily-gap]"
SECTOR_DAILY_GAP_LOOKBACK_DAYS = 30
_SECTOR_DATES_SQL = (
    "SELECT DISTINCT date FROM swing_sector_daily WHERE date >= ? AND date <= ?"
)


# 小さな断面3表だけをPKで結合する。OHLCV全走査・R2列挙は行わない。
# MAXが1銘柄だけ進んだ日に、残りの凍結/未登録を見逃さない。
# 判定は VWAP 日足と同じ2段: 1取引日遅れは配信遅延で翌朝に埋まるため
# 件数のログだけ、2取引日以上の遅れ・欠落を名指しで違反にする。
# 上場から5 JPX 営業日以内で価格行がまだ無い銘柄は猶予として分ける
# (sector33 の新規上場猶予と同じ構造。長さは価格の日次周期に合わせる)。
STOCK_COVERAGE_ROWS_SQL = (
    # 上場日は core_stocks の列ではない (本番に無い列を引いて 400 になった)。
    # codelist_identity と同じく公式イベントの最新 listing episode から引く。
    "SELECT s.code,"
    " (SELECT MAX(e.effective_date) FROM universe_official_events e"
    "  WHERE e.code = s.code AND e.kind = 'listing') AS latest_listing_date,"
    " f.data_date AS price_date, f.price,"
    " i.latest_date AS indicator_date, i.latest_close,"
    " p.as_of AS momentum_date, p.source_max_date, p.bars,"
    " (SELECT MAX(date) FROM swing_market_context) AS macro_date"
    " FROM core_stocks s"
    " LEFT JOIN core_stock_financials f ON f.stock_id = s.id"
    " LEFT JOIN swing_stock_indicators i ON i.stock_id = s.id"
    " LEFT JOIN p_momentum p ON p.stock_id = s.id"
    " WHERE s.is_active = 1 AND s.instrument_type = 'equity'"
)
NEW_LISTING_GRACE_SESSIONS = 5

# 会社予想の取りこぼし検知 (#704)。予想履歴がある会社で、直近の TDnet
# 財務開示に対応する予想行が無い書類を見る。1件だけなら予想未開示
# (未定) の可能性があるため件数のログに留め、2書類連続で欠けたら
# 取込経路の異常として違反にする。
_FORECAST_GAP_SQL = (
    "SELECT f.code, f.doc_id, f.disclosed_at FROM jss_financials f"
    " WHERE f.source = 'TDnet' AND f.doc_id IS NOT NULL AND f.doc_id <> ''"
    " AND f.disclosed_at >= ?"
    " AND EXISTS (SELECT 1 FROM jss_financial_forecasts g WHERE g.code = f.code)"
    " AND NOT EXISTS (SELECT 1 FROM jss_financial_forecasts g2 WHERE g2.doc_id = f.doc_id)"
    " ORDER BY f.code, f.disclosed_at DESC"
)
FORECAST_GAP_WINDOW_DAYS = 45

# 短信 XBRL の取り込み漏れ (tdnet_xbrl_gap)。上の予想の点検は「取り込んだ短信」
# しか見ないため、取り込み自体が無かった短信（2026-11-12・13 の約 1,000 件）に
# 気付けなかった。毎日の再取得 (tdnet_xbrl_backfill) が翌日に埋めるので、開示から
# 5 日たっても残っている分だけを違反にする。JPX に原本が無いと確認できた書類は
# 台帳で分け、件数と書類 ID を毎日 warning に出し続ける。
TANSHIN_XBRL_GAP_MIN_AGE_DAYS = 5


# INC-20261107-kabulab_tool_cloudflare-vwap-daily-coverage (#674)
# VWAP 保存日足 (R2 vwap-data の daily/{code}.json) は D1 に断面が無く、
# dataset 鮮度 (SQL 観測) では測れない。月水金だけの定時実行と fatal 途中
# 停止で 10/30〜11/5 に後方銘柄が欠けても、鮮度表は緑のままだった。
# ここでは R2 の最終書込日 (JST) を母集団と突合して欠け銘柄数を数える。
# 日足は取引日 D の夕方に D まで書かれるのが契約で、1取引日遅れは翌runの
# backfill で埋まる前提のため鳴らさない (HOLD/timeout の恒常数件で毎日
# 鳴らす判定にしない)。2取引日以上遅れ・欠落と、当日の書込 0 (run 不在)
# だけを失敗にする。件数内訳は常時ログに出す。
_VWAP_DAILY_INCIDENT = "[INC-20261107-kabulab_tool_cloudflare-vwap-daily-coverage]"
_VWAP_DAILY_PREFIX = "daily/"
# instrument_type は WHERE だけ (STOCK_COVERAGE_ROWS_SQL と同じ述語)。
_VWAP_DAILY_CODES_SQL = (
    "SELECT code FROM core_stocks"
    " WHERE is_active = 1 AND instrument_type = 'equity'"
)

# writer (ingest-daily) が記録する HOLD 継続台帳。未解決で2回以上観測された
# 銘柄は、再取得しても前進しない証拠があるため自動再取得の計画から外す。
# 5 JPX 営業日ごとに1回は計画へ戻し、配信元の回復を検知できるようにする。
_VWAP_HOLDS_SQL = (
    "SELECT code, reason_code, last_seen_at, attempts FROM vwap_daily_holds"
    " WHERE resolved_at IS NULL"
)
HOLD_RECHECK_SESSIONS = 5


def _vwap_daily_r2(settings: CloudStoreSettings) -> R2Store | None:
    """時系列バケット (vwap-data) の読み取り用 store。未設定は None。"""
    if not settings.r2_enabled():
        return None
    return R2Store(settings, settings.bucket_timeseries, writer=JOB_NAME)


def expected_stock_date(now: datetime) -> date:
    """23:30 JST完了期限の前は前取引日、以降は当取引日を要求する。"""
    local = now.astimezone(JST)
    day = local.date()
    if (local.hour, local.minute) < (23, 30):
        day -= timedelta(days=1)
    return latest_session_date(day)


def expected_macro_date(now: datetime) -> date:
    """保存期限（米東 17:00 の 60 分後）より前は前日、以降は当日を起点に日米共通の直近営業日。"""
    if now.tzinfo is None:
        raise ValueError("マクロ基準日の現在時刻にタイムゾーンがありません")
    utc = now.astimezone(UTC)
    switch = macro_schedule(utc.date())["date_switch"].astimezone(UTC)
    macro_day = utc.date() if utc >= switch else utc.date() - timedelta(days=1)
    return latest_session_date(macro_day, ("JPX", "NYSE"))


def joint_session_dates(
    end: date, lookback_days: int = MACRO_CONTEXT_GAP_LOOKBACK_DAYS
) -> list[date]:
    """終端日を含む直近 lookback_days 暦日のうち、JPX と NYSE が両方開いている日。"""
    if isinstance(lookback_days, bool) or not isinstance(lookback_days, int) or lookback_days < 1:
        raise ValueError(f"マクロ欠け日の窓が不正です: {lookback_days}")
    start = end - timedelta(days=lookback_days - 1)
    days: list[date] = []
    day = start
    while day <= end:
        if is_session_day(day, ("JPX", "NYSE")):
            days.append(day)
        day += timedelta(days=1)
    return days


def _coverage_tier(
    value_date: object, *, fresh: set[str], previous: str
) -> str:
    if isinstance(value_date, str) and value_date in fresh:
        return "fresh"
    if value_date == previous:
        return "lagging"
    return "stale"


def _check_stock_coverage(store: D1Store, problems: list[str], *, now: datetime | None = None) -> None:
    current = now or datetime.now(UTC)
    try:
        expected_day = expected_stock_date(current)
        expected_date = expected_day.isoformat()
        # contextの保存期限は米東17:00の60分後。JPX/NYSE共通取引日だけが対象。
        macro_date = expected_macro_date(current).isoformat()
        # 期限前に既に完了した当日分も受け入れる。未来の日付は受け入れない。
        today = latest_session_date(current.astimezone(JST).date()).isoformat()
        previous = latest_session_date(expected_day - timedelta(days=1)).isoformat()
        rows = store.query(STOCK_COVERAGE_ROWS_SQL)
    except (D1Error, ValueError) as exc:
        problems.append(f"株式カバレッジを判定できない: {exc}")
        return
    if not rows:
        problems.append("株式カバレッジ: active普通株の母集団を確認できない")
        return
    fresh_dates = {expected_date, today}
    features: dict[str, dict[str, list[str]]] = {
        name: {"fresh": [], "lagging": [], "stale": []}
        for name in ("prices", "indicators", "momentum")
    }
    grace: list[str] = []
    for row in rows:
        code = row.get("code")
        if not isinstance(code, str) or code == "":
            problems.append("株式カバレッジ: core_stocks.code が空の行があるため母集団を確定できない")
            return
        price = row.get("price")
        price_date = row.get("price_date") if isinstance(price, (int, float)) and price > 0 else None
        # 新規上場の猶予: 上場から5 JPX 営業日以内で価格行がまだ無い銘柄は
        # 違反に数えず、猶予中としてログと件数に出す。猶予を過ぎたら数える。
        if price_date is None:
            listed_raw = row.get("latest_listing_date")
            listed: date | None = None
            if isinstance(listed_raw, str) and listed_raw:
                try:
                    listed = date.fromisoformat(listed_raw)
                except ValueError:
                    listed = None
            if listed is not None and _jpx_sessions_between(
                listed - timedelta(days=1), expected_day
            ) <= NEW_LISTING_GRACE_SESSIONS:
                grace.append(code)
                continue
        close = row.get("latest_close")
        indicator_date = (
            row.get("indicator_date") if isinstance(close, (int, float)) and close > 0 else None
        )
        bars = row.get("bars")
        momentum_date = (
            row.get("momentum_date")
            if row.get("source_max_date") == row.get("momentum_date")
            and isinstance(bars, (int, float)) and bars > 0
            else None
        )
        for name, value_date in (
            ("prices", price_date),
            ("indicators", indicator_date),
            ("momentum", momentum_date),
        ):
            features[name][_coverage_tier(value_date, fresh=fresh_dates, previous=previous)].append(code)
    total = len(rows)
    for name, tiers in features.items():
        logger.info(
            "株式カバレッジ %s: 期待取引日=%s 当日=%d/%d 1取引日遅れ=%d 2取引日以上遅れ・欠落=%d 新規上場猶予=%d",
            name, expected_date, len(tiers["fresh"]), total,
            len(tiers["lagging"]), len(tiers["stale"]), len(grace),
        )
        if not tiers["fresh"] and total > len(grace):
            problems.append(
                f"株式カバレッジ {name}: 期待取引日 {expected_date} の更新が 0/{total} 銘柄"
                f" (当夜の定時run不在の疑い。1取引日遅れ={len(tiers['lagging'])}"
                f" 2取引日以上遅れ・欠落={len(tiers['stale'])})"
            )
        elif tiers["stale"]:
            sample = sorted(tiers["stale"])[:10]
            rest = len(tiers["stale"]) - len(sample)
            suffix = f" 他{rest}件" if rest > 0 else ""
            problems.append(
                f"株式カバレッジ {name}: 期待取引日 {expected_date} に対し"
                f"2取引日以上遅れ・欠落が {len(tiers['stale'])}/{total} 銘柄"
                f" (例={','.join(sample)}{suffix} 1取引日遅れ={len(tiers['lagging'])}"
                f" 新規上場猶予={len(grace)})"
            )
    if rows[0].get("macro_date") != macro_date:
        problems.append(f"マクロ基準日: 実保存={rows[0].get('macro_date')} 予定={macro_date}")


def _jpx_sessions_between(after: date, upto: date) -> int:
    """(after, upto] の JPX 営業日数。"""
    count = 0
    day = after
    while day < upto:
        day += timedelta(days=1)
        if is_session_day(day, ("JPX",)):
            count += 1
    return count


def _hold_excluded_codes(
    store: D1Store, stale: list[str], *, expected: date
) -> dict[str, list[str]]:
    """台帳で未解決・2回以上観測された HOLD を理由別に返す。

    台帳が読めない・行が不正な場合は外さない（再取得で試す側に倒し、
    理由をログに残す）。5 JPX 営業日以上空いた銘柄は再確認として戻す。
    """
    try:
        rows = store.query(_VWAP_HOLDS_SQL)
    except D1Error as exc:
        logger.warning("VWAP HOLD 台帳を読めないため再取得計画は HOLD 銘柄も含める: %s", exc)
        return {}
    stale_set = set(stale)
    excluded: dict[str, list[str]] = {}
    for row in rows:
        code = row.get("code")
        reason = row.get("reason_code")
        attempts = row.get("attempts")
        last_seen_at = row.get("last_seen_at")
        if code not in stale_set:
            continue
        if reason not in ("session", "repair"):
            continue
        if not isinstance(attempts, int) or isinstance(attempts, bool) or attempts < 2:
            continue
        if not isinstance(last_seen_at, str):
            continue
        try:
            last_seen = datetime.fromisoformat(
                last_seen_at.replace("Z", "+00:00")
            ).astimezone(JST).date()
        except ValueError:
            continue
        if _jpx_sessions_between(last_seen, expected) >= HOLD_RECHECK_SESSIONS:
            continue
        excluded.setdefault(str(reason), []).append(str(code))
    for codes in excluded.values():
        codes.sort()
    return excluded


def _check_vwap_daily_coverage(
    store: D1Store,
    r2: R2Store | None,
    problems: list[str],
    *,
    now: datetime | None = None,
    refetch: list[RefetchRequest] | None = None,
) -> None:
    """VWAP保存日足の最終書込日を母集団と突合し、欠け銘柄数を判定する。読み取りのみ。"""
    if r2 is None:
        problems.append(f"{_VWAP_DAILY_INCIDENT} R2 が未設定のため保存日足を判定できない")
        return
    current = now or datetime.now(UTC)
    try:
        expected = expected_stock_date(current)
        previous = latest_session_date(expected - timedelta(days=1))
    except ValueError as exc:
        problems.append(f"{_VWAP_DAILY_INCIDENT} 期待取引日の暦を判定できない: {exc}")
        return
    try:
        rows = store.query(_VWAP_DAILY_CODES_SQL)
    except D1Error as exc:
        problems.append(f"{_VWAP_DAILY_INCIDENT} 母集団を読めない: {exc}")
        return
    codes: set[str] = set()
    for row in rows:
        code = row.get("code")
        if not isinstance(code, str) or code == "":
            problems.append(f"{_VWAP_DAILY_INCIDENT} core_stocks.code が空の行があるため母集団を確定できない")
            return
        codes.add(code)
    if not codes:
        problems.append(f"{_VWAP_DAILY_INCIDENT} active普通株の母集団を確認できない")
        return
    try:
        objects = r2.list_objects(_VWAP_DAILY_PREFIX)
    except R2Error as exc:
        problems.append(f"{_VWAP_DAILY_INCIDENT} 保存日足を列挙できない: {exc}")
        return
    written: dict[str, date] = {}
    for obj in objects:
        key = obj.get("key")
        if not isinstance(key, str) or not key.startswith(_VWAP_DAILY_PREFIX) or not key.endswith(".json"):
            continue
        code = key[len(_VWAP_DAILY_PREFIX):-len(".json")]
        if code not in codes:
            continue  # 母集団外の凍結オブジェクト (REIT等) は数えない
        stamp = obj.get("last_modified")
        if not isinstance(stamp, datetime) or stamp.tzinfo is None:
            problems.append(
                f"{_VWAP_DAILY_INCIDENT} 保存日足 {key} の最終書込時刻が読めない"
                " (欠け銘柄数を確定できない)"
            )
            return
        written[code] = stamp.astimezone(JST).date()
    fresh = sorted(c for c in codes if written.get(c, date.min) >= expected)
    lagging = sorted(
        c for c in codes if previous <= written.get(c, date.min) < expected
    )
    stale = sorted(c for c in codes if written.get(c, date.min) < previous)
    logger.info(
        "%s VWAP保存日足: 期待取引日=%s 当日書込=%d/%d 1取引日遅れ=%d 2取引日以上遅れ・欠落=%d",
        _VWAP_DAILY_INCIDENT, expected.isoformat(), len(fresh), len(codes),
        len(lagging), len(stale),
    )
    if not fresh:
        problems.append(
            f"{_VWAP_DAILY_INCIDENT} VWAP保存日足: 期待取引日 {expected.isoformat()} の"
            f"書込が 0/{len(codes)} 銘柄 (当夜の定時run不在の疑い。"
            f"1取引日遅れ={len(lagging)} 2取引日以上遅れ・欠落={len(stale)})"
        )
        return
    if stale:
        sample = stale[:10]
        rest = len(stale) - len(sample)
        suffix = f" 他{rest}件" if rest > 0 else ""
        oldest = min((written[c] for c in stale if c in written), default=None)
        excluded_by_reason = _hold_excluded_codes(store, stale, expected=expected)
        excluded = {c for held in excluded_by_reason.values() for c in held}
        hold_note = ""
        if excluded:
            breakdown = " / ".join(
                f"{reason} {len(held)}: {','.join(held[:10])}"
                for reason, held in sorted(excluded_by_reason.items())
            )
            hold_note = f" HOLD継続で再取得対象外={len(excluded)} ({breakdown})"
        problems.append(
            f"{_VWAP_DAILY_INCIDENT} VWAP保存日足: 期待取引日 {expected.isoformat()} に対し"
            f"2取引日以上遅れ・欠落が {len(stale)}/{len(codes)} 銘柄"
            f" (例={','.join(sample)}{suffix} 最古書込={oldest} 1取引日遅れ={len(lagging)})"
            f"{hold_note}"
        )
        if refetch is not None:
            targets = [c for c in stale if c not in excluded]
            if not targets:
                logger.info("再取得計画なし: 欠測 %d 銘柄はすべて HOLD 継続", len(stale))
            else:
                request = vwap_daily_request(targets, expected_date=expected.isoformat())
                if request is not None:
                    refetch.append(request)
                    logger.info("再取得計画: %s", request.reason)
                else:
                    logger.warning(
                        "VWAP保存日足の欠測 %d 銘柄は自動再取得の上限を超えるため計画しない",
                        len(targets),
                    )


def _check_macro_context_gaps(
    store: D1Store, problems: list[str], *, now: datetime | None = None
) -> None:
    """窓の中の日米共通営業日で、行が無い日を数える。MAX 比較は別関数のまま。"""
    current = now or datetime.now(UTC)
    try:
        end = expected_macro_date(current)
        expected = joint_session_dates(end)
    except ValueError as exc:
        problems.append(f"{_MACRO_GAP_INCIDENT} マクロ欠け日の暦を判定できない: {exc}")
        return
    if not expected:
        problems.append(f"{_MACRO_GAP_INCIDENT} マクロ欠け日の窓が空です: {end.isoformat()}")
        return
    start = expected[0]
    try:
        rows = store.query(_MACRO_DATES_SQL, [start.isoformat(), end.isoformat()])
    except D1Error as exc:
        problems.append(
            f"{_MACRO_GAP_INCIDENT} swing_market_context の窓内日付を読めない: {exc}"
        )
        return
    present: set[str] = set()
    for row in rows:
        value = row.get("date")
        if not isinstance(value, str) or value == "":
            problems.append(f"{_MACRO_GAP_INCIDENT} swing_market_context.date を読めない")
            return
        present.add(value)
    missing = [day.isoformat() for day in expected if day.isoformat() not in present]
    if not missing:
        logger.info(
            "%s マクロ欠け日: 窓%s〜%sの日米共通営業日 %d 日は全て行がある",
            _MACRO_GAP_INCIDENT, start.isoformat(), end.isoformat(), len(expected),
        )
        return
    listed = ",".join(missing)
    problems.append(
        f"{_MACRO_GAP_INCIDENT} マクロ欠け日: 窓{start.isoformat()}〜{end.isoformat()}"
        f"の日米共通営業日 {len(expected)} 日のうち {len(missing)} 日が"
        f" swing_market_context に無い ({listed})"
    )


def _check_sector_daily_gaps(
    store: D1Store, problems: list[str], *, now: datetime | None = None
) -> None:
    """直近30暦日のJPX営業日で、swing_sector_daily に行が無い日を数える。読み取りのみ。"""
    current = now or datetime.now(UTC)
    try:
        end = expected_stock_date(current)
    except ValueError as exc:
        problems.append(f"{_SECTOR_DAILY_INCIDENT} セクター欠け日の暦を判定できない: {exc}")
        return
    start = end - timedelta(days=SECTOR_DAILY_GAP_LOOKBACK_DAYS - 1)
    expected: list[date] = []
    day = start
    while day <= end:
        if is_session_day(day, ("JPX",)):
            expected.append(day)
        day += timedelta(days=1)
    if not expected:
        problems.append(f"{_SECTOR_DAILY_INCIDENT} セクター欠け日の窓が空です: {end.isoformat()}")
        return
    try:
        rows = store.query(_SECTOR_DATES_SQL, [start.isoformat(), end.isoformat()])
    except D1Error as exc:
        problems.append(
            f"{_SECTOR_DAILY_INCIDENT} swing_sector_daily の窓内日付を読めない: {exc}"
        )
        return
    present: set[str] = set()
    for row in rows:
        value = row.get("date")
        if not isinstance(value, str) or value == "":
            problems.append(f"{_SECTOR_DAILY_INCIDENT} swing_sector_daily.date を読めない")
            return
        present.add(value)
    missing = [d.isoformat() for d in expected if d.isoformat() not in present]
    if not missing:
        logger.info(
            "%s セクター欠け日: 窓%s〜%sのJPX営業日 %d 日は全て行がある",
            _SECTOR_DAILY_INCIDENT, start.isoformat(), end.isoformat(), len(expected),
        )
        return
    problems.append(
        f"{_SECTOR_DAILY_INCIDENT} セクター欠け日: 窓{start.isoformat()}〜{end.isoformat()}"
        f"のJPX営業日 {len(expected)} 日のうち {len(missing)} 日が"
        f" swing_sector_daily に無い ({','.join(missing)})"
    )


@dataclass(frozen=True)
class TdnetListItem:
    """一覧の1開示。tdnet_id は yanoshin の id（ir_disclosures.tdnet_id）。"""

    tdnet_id: str
    ticker: str | None
    disclosed_at: datetime


def ir_pdf_gap_bounds(now_epoch: int) -> list[int]:
    """pubdate の閉区間 [取込期間の始まり, now-8日] を返す。"""
    return [
        int(IR_PDF_COVERAGE_START.timestamp()),
        now_epoch - IR_PDF_SLO_MIN_AGE_DAYS * _DAY_SECONDS,
    ]


def _check_freshness(ctx: JobContext, store: D1Store, problems: list[str]) -> None:
    """鮮度表を判定する。宣言済みの赤は警告に落とす。"""
    try:
        rows = store.query(FRESHNESS_SQL)
    except D1Error as exc:
        ctx.add_failure("freshness", f"鮮度表を読めない: {exc}")
        return

    if not rows:
        # 空を「問題なし」と読ませない。器はあるのに writer が動いていない状態。
        ctx.add_failure(
            "freshness",
            "jss_dataset_freshness が空。freshness_probe を先に走らせること"
            f"（`python -m jp_stock_pipeline.jobs.{PROBE_JOB_NAME}`）。"
            "それでも空なら記録する writer が動いていない",
        )
        return

    for row in rows:
        dataset = str(row.get("dataset") or "")
        if dataset == CAPACITY_DATASET:
            # 容量行は加齢判定の対象外。測った瞬間が as_of なので「古い」に
            # 意味が無く、素直に判定すると未知データセット = unknown で毎日鳴る。
            # 容量の判定は _check_capacity が bytes_ で行う。
            logger.info("%s: 容量行のため鮮度判定をスキップ", dataset)
            continue
        latest_data_date = row.get("latest_data_date")
        source_epoch = row.get("updated_at")
        row_count = row.get("row_or_object_count")
        verdict = slo.judge_observation(
            dataset,
            latest_data_date=latest_data_date,
            source_epoch=source_epoch,
            row_count=row_count,
        )
        age = slo.observation_age_hours(
            dataset, latest_data_date=latest_data_date, source_epoch=source_epoch
        )
        age_txt = f"{age / 24:.1f}日" if age is not None else "不明"
        basis = f"基準日 {latest_data_date}" if latest_data_date else "取得時刻"
        line = f"{dataset}: {verdict} ({basis}から {age_txt} / {row_count} 行)"

        exempt_reason = slo.NOT_REFRESHED.get(dataset)
        if verdict == slo.VERDICT_NOT_REFRESHED:
            # 更新しないデータセット。件数と止まっている日数は出すが判定しない。
            # info にするのは、毎日必ず出る warning は読まれなくなるから
            # （`ACCEPTED_RED` の赤は「いつか直す」ので warning のまま）。
            logger.info(
                "%s: 判定対象外 (%sから %s / %s 行) ← 理由: %s",
                dataset, basis, age_txt, row_count, exempt_reason,
            )
            continue
        if exempt_reason is not None:
            # 判定対象外でも 0 行（red）と測れない（unknown）は通す。
            # 更新しないことと、再取得不能な資産が消えてよいことは違う。
            line = f"{line} ← 判定対象外のデータセットだが加齢と無関係な異常"
            problems.append(line)
            logger.warning("%s（判定対象外の理由: %s）", line, exempt_reason)
            continue

        reason = slo.ACCEPTED_RED.get(dataset)
        if reason is not None and verdict == "red":
            # 宣言済みの赤。ログには出すが終了コードは落とさない。
            logger.warning("%s ← 受容済み: %s", line, reason)
            continue
        if reason is not None and verdict in ("green", "yellow"):
            # 直った。宣言を外せることを報告する（失敗にはしない）。
            logger.warning(
                "%s ← slo.ACCEPTED_RED から %s の宣言を外せる（受容理由: %s）",
                line, dataset, reason,
            )
            continue
        if verdict in ("red", "yellow", "unknown"):
            # unknown は宣言済みでも通す。「直った」ではなく「測れていない」ため。
            problems.append(line)
            logger.warning("%s", line)
            continue
        logger.info("%s", line)

    # SLO を定義している、または判定対象外として観測を続けると宣言しているのに
    # 鮮度表に載っていないデータセット。判定対象外を外すと、観測が止まって
    # 「0 行になった」を検知する手段が消えても静かなままになる。
    expected = set(slo.SLO_BY_DATASET) | set(slo.NOT_REFRESHED)
    missing = sorted(expected - {str(r.get("dataset") or "") for r in rows})
    if missing:
        problems.append(f"鮮度が記録されていないデータセット: {missing}")


def _check_probe_alive(store: D1Store, problems: list[str]) -> None:
    """観測ジョブが実際に成功しているかを見る。"""
    try:
        rows = store.query(PROBE_ALIVE_SQL, [PROBE_JOB_NAME, STATUS_SUCCESS])
    except D1Error as exc:
        logger.warning("観測ジョブの生存を確認できない: %s", exc)
        return
    last_ok = rows[0].get("last_ok") if rows else None
    if not last_ok:
        problems.append(
            f"{PROBE_JOB_NAME} が一度も成功していない（鮮度表の値が凍結している疑い）"
        )
        return
    age = slo.age_hours(int(last_ok))
    if age is not None and age > PROBE_MAX_SILENCE_HOURS:
        problems.append(
            f"{PROBE_JOB_NAME} の最後の成功から {age / 24:.1f}日"
            f"（上限 {PROBE_MAX_SILENCE_HOURS / 24:.0f}日）。観測が止まっている"
        )


def _check_idle_runs(store: D1Store, problems: list[str]) -> None:
    """処理ゼロの「成功」が続いているジョブを拾う。"""
    params = [*DIAGNOSTIC_JOBS, IDLE_RUN_WINDOW, STATUS_SUCCESS, IDLE_RUN_THRESHOLD]
    try:
        idle = store.query(IDLE_RUNS_SQL, params)
    except D1Error as exc:
        logger.warning("ジョブ履歴を読めない: %s", exc)
        return
    for row in idle:
        problems.append(
            f"{row['job_name']}: 直近 {IDLE_RUN_WINDOW} 回中 {row['n']} 回が"
            " 処理ゼロで成功している（空振りの疑い）"
        )


def _check_capacity(store: D1Store, problems: list[str]) -> None:
    """D1 全体の容量を判定する。読み取りのみ。"""
    try:
        rows = store.query(CAPACITY_SQL, [CAPACITY_DATASET])
    except D1Error as exc:
        logger.warning("容量行を読めない: %s", exc)
        return
    size = rows[0].get("bytes") if rows else None
    if not isinstance(size, int) or isinstance(size, bool):
        # 行が無い・bytes が NULL・型が変のいずれも警告に留める。観測ジョブが
        # 同じ workflow で直前に走っており、測れなければ観測側が既に赤なので、
        # ここで落とすと同一原因で二重に鳴る (単独実行時のみ警告が出る)。
        logger.warning("D1 容量が記録されていない (bytes=%r)", size)
        return
    gb = size / 1_000_000_000
    if size >= D1_CAPACITY_RED_BYTES:
        problems.append(
            f"D1 容量 {gb:.1f}GB/10GB (上限・引き上げ不可)。"
            "DB 分割か R2 退避の対応が必要"
        )
        return
    logger.info("D1 容量 %.1fGB/10GB", gb)


def _log_ir_pdf_terminal(store: D1Store, bounds: list[int]) -> None:
    """終端（原本の恒久不在）を違反とは別に毎日 warning で出す。"""
    try:
        counted = store.query(IR_PDF_TERMINAL_COUNT_SQL, bounds)
    except D1Error as exc:
        logger.warning("%s 原本不在の終端件数を読めない: %s", _IR_PDF_INCIDENT, exc)
        return
    raw_n = counted[0].get("n") if counted else None
    if not isinstance(raw_n, int) or isinstance(raw_n, bool) or raw_n == 0:
        return
    try:
        sample = store.query(IR_PDF_TERMINAL_SAMPLE_SQL, bounds)
    except D1Error as exc:
        logger.warning("%s 原本不在の終端 %d 件の tdnetId を読めない: %s", _IR_PDF_INCIDENT, raw_n, exc)
        return
    ids = [str(row.get("tdnet_id")) for row in sample]
    rest = raw_n - len(ids)
    suffix = f" 他{rest}件" if rest > 0 else ""
    logger.warning(
        "%s 原本の恒久不在として終端記録済み %d 件 (tdnetId=%s%s)",
        _IR_PDF_INCIDENT, raw_n, ",".join(ids), suffix,
    )


def _check_ir_pdf_archive(
    store: D1Store, problems: list[str], *, now_epoch: int | None = None
) -> None:
    """公開から一定日数たっても Notion 未保管の適時開示を数える。読み取りのみ。"""
    now = int(datetime.now(UTC).timestamp()) if now_epoch is None else now_epoch
    bounds = ir_pdf_gap_bounds(now)
    try:
        counted = store.query(IR_PDF_GAP_COUNT_SQL, bounds)
    except D1Error as exc:
        problems.append(
            f"{_IR_PDF_INCIDENT} ir_disclosures の notion_page_id 充足を読めない: {exc}"
        )
        return
    raw_n = counted[0].get("n") if counted else None
    if not isinstance(raw_n, int) or isinstance(raw_n, bool):
        problems.append(
            f"{_IR_PDF_INCIDENT} notion_page_id の欠測件数を読めない (n={raw_n!r})"
        )
        return
    if raw_n == 0:
        logger.info(
            "適時開示 PDF の Notion 保管: %s 以降で公開から %d 日を超えた未保管は 0 件",
            IR_PDF_COVERAGE_START.date(),
            IR_PDF_SLO_MIN_AGE_DAYS,
        )
        _log_ir_pdf_terminal(store, bounds)
        return
    try:
        sample = store.query(IR_PDF_GAP_SAMPLE_SQL, bounds)
    except D1Error as exc:
        problems.append(
            f"{_IR_PDF_INCIDENT} 未保管 {raw_n} 件の tdnetId を読めない: {exc}"
        )
        return
    ids: list[str] = []
    for row in sample:
        tdnet_id = row.get("tdnet_id")
        if not isinstance(tdnet_id, str) or tdnet_id == "":
            problems.append(
                f"{_IR_PDF_INCIDENT} 未保管 {raw_n} 件のうち tdnet_id が空の行がある"
            )
            return
        ids.append(tdnet_id)
    rest = raw_n - len(ids)
    suffix = f" 他{rest}件" if rest > 0 else ""
    problems.append(
        f"{_IR_PDF_INCIDENT} {IR_PDF_COVERAGE_START.date()} 以降の公開で"
        f"{IR_PDF_SLO_MIN_AGE_DAYS}日を超えても notion_page_id が NULL の適時開示が"
        f" {raw_n} 件 (tdnetId={','.join(ids)}{suffix})"
    )
    _log_ir_pdf_terminal(store, bounds)


def _unwrap_tdnet_item(item: object) -> dict | None:
    if not isinstance(item, dict):
        return None
    inner = item.get("Tdnet")
    if isinstance(inner, dict):
        return inner
    return item


def parse_tdnet_list_item(raw: object) -> TdnetListItem | None:
    """必須項目が読めなければ None。コード不正は ticker=None（欠測には数えない）。"""
    body = _unwrap_tdnet_item(raw)
    if body is None:
        return None
    tdnet_id = body.get("id")
    pubdate = body.get("pubdate")
    company_code = body.get("company_code")
    if not isinstance(tdnet_id, str) or tdnet_id == "":
        return None
    if not isinstance(pubdate, str) or not isinstance(company_code, str) or company_code == "":
        return None
    try:
        disclosed_at = datetime.strptime(pubdate, "%Y-%m-%d %H:%M:%S").replace(tzinfo=JST)
    except ValueError:
        return None
    return TdnetListItem(
        tdnet_id=tdnet_id,
        ticker=source_code_to_ticker(company_code),
        disclosed_at=disclosed_at,
    )


def universe_listing_gaps(
    items: list[TdnetListItem],
    universe_codes: set[str],
    existing_tdnet_ids: set[str],
    *,
    now: datetime,
    min_age_days: int = IR_UNIVERSE_GAP_MIN_AGE_DAYS,
    retain_days: int = IR_UNIVERSE_GAP_RETAIN_DAYS,
) -> list[str]:
    """母集団内・保持窓内・D1 に無い tdnet id。公開が古い順。"""
    if now.tzinfo is None:
        raise ValueError("TDnet欠測判定の現在時刻にタイムゾーンがありません")
    newest = now - timedelta(days=min_age_days)
    oldest = now - timedelta(days=retain_days)
    chosen: dict[str, datetime] = {}
    for item in items:
        if item.ticker is None or item.ticker not in universe_codes:
            continue
        if item.disclosed_at < oldest or item.disclosed_at > newest:
            continue
        if item.tdnet_id in existing_tdnet_ids:
            continue
        prev = chosen.get(item.tdnet_id)
        if prev is None or item.disclosed_at < prev:
            chosen[item.tdnet_id] = item.disclosed_at
    return [tdnet_id for tdnet_id, _pub in sorted(chosen.items(), key=lambda pair: (pair[1], pair[0]))]


def fetch_tdnet_window_listings(now: datetime) -> tuple[list[TdnetListItem], int]:
    """公開40日の一覧を読む。原本は保存しない（ops_check は何も書かない）。

    1日でも上限到達・JSON 不正なら、欠測0とはせず FetchError。
    必須項目が読めない行は件数だけ返し、0件成功にしない。
    """
    if now.tzinfo is None:
        raise ValueError("TDnet一覧の現在時刻にタイムゾーンがありません")
    now_jst = now.astimezone(JST)
    start = (now_jst - timedelta(days=IR_UNIVERSE_GAP_RETAIN_DAYS)).date()
    end = now_jst.date()
    items: list[TdnetListItem] = []
    unreadable = 0
    day = start
    first = True
    while day <= end:
        if not first:
            time.sleep(_TDNET_LIST_INTERVAL_S)
        first = False
        ymd = day.strftime("%Y%m%d")
        url = f"{BASE_URL}/{ymd}.json"
        resp = fetch(url, params={"limit": _TDNET_LIST_DAY_LIMIT}, timeout=30)
        try:
            payload = json.loads(resp.content)
        except ValueError as exc:
            raise FetchError(f"TDnet一覧が JSON でない: {ymd}") from exc
        if not isinstance(payload, dict) or not isinstance(payload.get("items"), list):
            raise FetchError(f"TDnet一覧の items が配列でない: {ymd}")
        # 1 日の items:[] は構造として妥当（休場日は 0 件が正常）。
        # 窓全体の最新 pubdate はループの後で判定し、欠測 0 件の成功にはしない。
        raw_items = payload["items"]
        if len(raw_items) >= _TDNET_LIST_DAY_LIMIT:
            raise FetchError(
                f"TDnet一覧が上限({_TDNET_LIST_DAY_LIMIT})に到達: {ymd} count={len(raw_items)}"
            )
        for raw in raw_items:
            parsed = parse_tdnet_list_item(raw)
            if parsed is None:
                unreadable += 1
                continue
            items.append(parsed)
        day += timedelta(days=1)
    newest = max((item.disclosed_at for item in items), default=None)
    judgement = judge_yanoshin_upstream(newest, now_jst)
    logger.info("%s", format_yanoshin_upstream_log(judgement))
    return items, unreadable


def load_ingest_universe_codes(store: D1Store) -> set[str]:
    """disclosureIngestCondition と同じ母集団の証券コード。定義は広げない。"""
    rows = store.query(_INGEST_CODE_SQL, ["equity", 0])
    codes: set[str] = set()
    for row in rows:
        code = row.get("code")
        if not isinstance(code, str) or code == "":
            raise D1Error("core_stocks.code が空の行があるため母集団を確定できない")
        codes.add(code)
    return codes


def load_existing_tdnet_ids(store: D1Store, since_epoch: int) -> set[str]:
    rows = store.query(_EXISTING_TDNET_SQL, [since_epoch])
    ids: set[str] = set()
    for row in rows:
        tdnet_id = row.get("tdnet_id")
        if not isinstance(tdnet_id, str) or tdnet_id == "":
            raise D1Error("ir_disclosures.tdnet_id が空の行があるため欠測を確定できない")
        ids.add(tdnet_id)
    return ids


def _check_forecast_gap(store: D1Store, problems: list[str], *, now: datetime | None = None) -> None:
    """予想履歴のある会社で、直近の財務開示に対応する予想行が無い状態を見る。"""
    current = now or datetime.now(UTC)
    since_epoch = int(current.timestamp()) - FORECAST_GAP_WINDOW_DAYS * _DAY_SECONDS
    try:
        rows = store.query(_FORECAST_GAP_SQL, [since_epoch])
    except D1Error as exc:
        problems.append(f"会社予想の欠けを判定できない: {exc}")
        return
    by_code: dict[str, list[str]] = {}
    for row in rows:
        code = row.get("code")
        doc_id = row.get("doc_id")
        if not isinstance(code, str) or not isinstance(doc_id, str):
            problems.append("会社予想の欠け: code/doc_id が不正な行があるため確定できない")
            return
        by_code.setdefault(code, []).append(doc_id)
    repeated = sorted(code for code, docs in by_code.items() if len(docs) >= 2)
    single = len(by_code) - len(repeated)
    logger.info(
        "会社予想の欠け: 直近%d日で予想行が無い財務開示は %d 社 (連続欠け %d 社・単発 %d 社)",
        FORECAST_GAP_WINDOW_DAYS, len(by_code), len(repeated), single,
    )
    if repeated:
        sample = repeated[:10]
        rest = len(repeated) - len(sample)
        suffix = f" 他{rest}件" if rest > 0 else ""
        problems.append(
            f"会社予想: 予想履歴がある会社で直近の財務開示に対応する予想行が"
            f"2書類連続で無い {len(repeated)} 社 (例={','.join(sample)}{suffix})"
        )


def _check_tanshin_xbrl_gap(
    store: D1Store, problems: list[str], *, now: datetime | None = None
) -> None:
    """XBRL があるのに一度も取り込めていない短信を数える。読み取りのみ。"""
    today = (now or datetime.now(UTC)).astimezone(JST).date()
    since = today - timedelta(days=LOOKBACK_DAYS)
    until = today - timedelta(days=TANSHIN_XBRL_GAP_MIN_AGE_DAYS)
    try:
        gap = load_gap(store, since, until)
        absent = source_absence.terminal_doc_ids(store, source_absence.TDNET_XBRL)
    except D1Error as exc:
        problems.append(f"短信XBRL: 取り込み漏れを判定できない: {exc}")
        return
    if absent:
        logger.warning(
            "短信XBRL: JPX に原本が無いと確認済み %d 件 (doc_id=%s)",
            len(absent), ",".join(absent[:10]),
        )
    missing = [item.doc_id for item in gap.missing if item.doc_id not in set(absent)]
    logger.info(
        "短信XBRL: %s〜%s の一覧 %d 件のうち未取得 %d 件", since, until, gap.listed, len(missing)
    )
    if gap.unusable:
        problems.append(
            f"短信XBRL: 取得先を特定できない開示 {len(gap.unusable)} 件 ({gap.unusable[0]})"
        )
    if missing:
        rest = len(missing) - 10
        suffix = f" 他{rest}件" if rest > 0 else ""
        problems.append(
            f"短信XBRL: 開示から{TANSHIN_XBRL_GAP_MIN_AGE_DAYS}日たっても取り込めていない短信が"
            f" {len(missing)} 件 (doc_id={','.join(missing[:10])}{suffix})"
        )


def _check_ir_universe_gap(
    store: D1Store,
    problems: list[str],
    *,
    now: datetime | None = None,
    listings: tuple[list[TdnetListItem], int] | None = None,
) -> None:
    """一覧にあって D1 に行が無い母集団内の開示を数える。読み取りのみ。"""
    moment = datetime.now(UTC) if now is None else now
    if moment.tzinfo is None:
        problems.append(f"{_IR_UNIVERSE_GAP_INCIDENT} 判定時刻にタイムゾーンが無い")
        return
    try:
        listed, unreadable = (
            listings if listings is not None else fetch_tdnet_window_listings(moment)
        )
    except FetchError as exc:
        problems.append(f"{_IR_UNIVERSE_GAP_INCIDENT} TDnet一覧を読めない: {exc}")
        return
    if unreadable > 0:
        problems.append(
            f"{_IR_UNIVERSE_GAP_INCIDENT} TDnet一覧の必須項目が読めない開示が"
            f" {unreadable} 件（欠測件数を0とは扱わない）"
        )
    try:
        universe = load_ingest_universe_codes(store)
        since = int((moment - timedelta(days=IR_UNIVERSE_GAP_RETAIN_DAYS)).timestamp())
        existing = load_existing_tdnet_ids(store, since)
    except D1Error as exc:
        problems.append(
            f"{_IR_UNIVERSE_GAP_INCIDENT} 母集団または ir_disclosures を読めない: {exc}"
        )
        return
    gaps = universe_listing_gaps(listed, universe, existing, now=moment)
    if not gaps:
        if unreadable == 0:
            newest = max((item.disclosed_at for item in listed), default=None)
            judgement = judge_yanoshin_upstream(newest, moment)
            line = format_yanoshin_upstream_log(judgement)
            logger.info("%s", line)
            if judgement.judgement == "upstream_stopped":
                problems.append(
                    f"{_IR_UNIVERSE_GAP_INCIDENT} upstream stopped / cannot judge: {line}"
                )
                return
            logger.info(
                "適時開示の D1 行: 公開から %d〜%d 日で一覧にあり母集団内の欠測は 0 件",
                IR_UNIVERSE_GAP_MIN_AGE_DAYS,
                IR_UNIVERSE_GAP_RETAIN_DAYS,
            )
        return
    sample = gaps[:30]
    rest = len(gaps) - len(sample)
    suffix = f" 他{rest}件" if rest > 0 else ""
    problems.append(
        f"{_IR_UNIVERSE_GAP_INCIDENT} 公開から{IR_UNIVERSE_GAP_MIN_AGE_DAYS}日を超え"
        f"{IR_UNIVERSE_GAP_RETAIN_DAYS}日以内で、TDnet一覧にあり母集団内だが"
        f" ir_disclosures に行が無い適時開示が {len(gaps)} 件"
        f" (tdnetId={','.join(sample)}{suffix})"
    )


def execute(ctx: JobContext) -> None:
    # `ctx.cloud` は runner が `if not settings.dry_run:` の中でしか作らないため
    # 参照すると --dry-run が必ず即失敗する。設定から直接 D1Store を組む
    # （cloud_check.py と同じ形）。読み取りしかしないので dry-run でも安全。
    settings = ctx.settings.cloud_store
    if not settings.d1_enabled():
        ctx.add_failure("d1", "D1 が未設定。鮮度を判定できない")
        return
    store = D1Store(settings, writer=JOB_NAME)

    problems: list[str] = []
    logger.info("Mac日次receiptの監視は対象外（定期廃止・月次手動へ変更。実行成功は判定しない）")
    _check_freshness(ctx, store, problems)
    if ctx.failed:
        # 鮮度表そのものが読めない/空 → それ以上の判定は意味がない
        for problem in problems:
            ctx.add_failure("slo", problem)
        return
    refetch: list[RefetchRequest] = []
    _check_probe_alive(store, problems)
    _check_idle_runs(store, problems)
    _check_capacity(store, problems)
    _check_stock_coverage(store, problems)
    _check_forecast_gap(store, problems)
    _check_tanshin_xbrl_gap(store, problems)
    _check_vwap_daily_coverage(store, _vwap_daily_r2(settings), problems, refetch=refetch)
    _check_macro_context_gaps(store, problems)
    _check_sector_daily_gaps(store, problems)
    _check_ir_pdf_archive(store, problems)
    _check_ir_universe_gap(store, problems)

    plan_out = getattr(ctx.args, "refetch_plan_out", None)
    if plan_out:
        # 欠測が無くても空の計画を書く。「ファイルが無い = 判定できなかった」
        # と「計画 0 件」を dispatch 側で区別するため。
        write_plan(plan_out, refetch)
        logger.info("再取得計画を %s へ書いた (%d 件)", plan_out, len(refetch))

    if problems:
        for p in problems:
            ctx.add_failure("slo", p)
        return
    logger.info(
        "SLO 違反なし（宣言済みの赤 %d 件は警告のみ・判定対象外 %d 件: %s）",
        len(slo.ACCEPTED_RED), len(slo.NOT_REFRESHED), sorted(slo.NOT_REFRESHED),
    )
    ctx.add_success()


def main(argv: list[str] | None = None, *, env: dict[str, str] | None = None) -> int:
    parser = build_parser("鮮度とジョブ結果の SLO 判定（読み取りのみ）")
    parser.add_argument(
        "--refetch-plan-out",
        default=None,
        help="安全に再取得できる欠測の計画 JSON の書込先（ops_check.yml の dispatch 用）",
    )
    return run_job(JOB_NAME, execute, argv, parser=parser, env=env)


if __name__ == "__main__":
    main_exit(main())
