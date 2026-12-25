"""データセットごとの鮮度 SLO（docs/TARGET-ARCHITECTURE.md §7.1）。

設計書 3 本を `鮮度|SLO|許容遅延|freshness|staleness` で検索しても**閾値が
1 つも定義されていなかった**。定義が無いので「33 日古い」が異常かどうかを
誰も判定できず、優待が 81.5 日止まっていても気づけなかった。

閾値は「実測値 + 余裕」で置いた仮値であり、業務上の根拠は無い。
運用しながら締めていく前提で、根拠は各行のコメントに残す。

## 何を基準に加齢を測るか（ここが最も間違えやすい）

**取得時刻ではなく、データ基準日で測る。** 取得時刻で測ると壊れても緑になる。
実例: `jss_supply_latest` は `data_date=2026-09-10` なのに `fetched_at` は
`2026-09-11T14:58Z`（実測 21.7h）。日証金が同じスナップショットを返し続けても
`supply_daily.py` が `fetched_at = now_jst()` を**全行に塗り直す**ので、
取得時刻基準なら永遠に緑になる。SLO の note 自身が「取り逃すと埋まらない」と
書いている失敗モードがこれ。

## なぜ営業日で加齢するか

収集ジョブの cron は平日のみ（edinet_daily `0 12 * * 1-5` /
supply_daily `17 3 * * 1-5` / tdnet_hourly `0 0-10 * * 1-5`）。
暦時間の 30h/48h をそのまま当てると、土曜に jsf_supply が黄、日曜〜月曜が赤、
日足断面 / edinet / tdnet も日曜〜月曜が黄〜赤になる。**週 3 日鳴る通知は
見なくなる通知**で、`jobs/ops_check.py` 冒頭のコメント自身が警戒している状態。
だから日次データセットは土日を差し引いて加齢する。

## 現物市場の公式休業日

株式断面・日証金はJS schedulerと同じJPX公式年次一覧で加齢する。
未収録年は推測せず停止する。EDINET/TDnetの提出日は市場休場と同義では
ないため、従来の平日加齢を保つ。2026/27の出典は共有JSONに固定する。
ただし年末年始の 12/31〜1/3 はどちらにも新しい提出が無いのが正常なので、
提出物も加齢しない（加齢すると平日の 12/31・1/1 を数えて、毎年 4 日続けて
誤報になる）。1/4 以降に止まっていれば従来どおり気づく。
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta

from ..models import JST
from ..contracts.market_calendar import is_session_day

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class FreshnessSlo:
    """1 データセットの鮮度目標。時間単位。

    `business_days` と `lag_days` は**明示フィールド**にしてある。データセット名から
    「日次っぽいから営業日」と暗黙に決めると、新しいデータセットを足した人が
    どちらで測られるか分からなくなる。
    """

    dataset: str
    green_hours: float
    yellow_hours: float
    note: str
    # True: 土日を差し引いて加齢する（平日 cron の日次データセット）
    # False: 暦日で加齢する（月次データセット。土日で止まっても閾値が日単位なので影響が無い）
    business_days: bool = False
    # 一次ソース自体の公表遅延（営業日）。データ基準日にこれを足した時点を
    # 「あるべき到着時刻」とみなす。0 は当日公表。
    lag_days: int = 0
    market: str | None = None

    def judge(self, age_hours: float | None) -> str:
        """green / yellow / red / unknown のいずれかを返す。"""
        if age_hours is None:
            return "unknown"
        if age_hours <= self.green_hours:
            return "green"
        if age_hours <= self.yellow_hours:
            return "yellow"
        return "red"


_DAY = 24.0

# 2026-09-12 の実測を踏まえた初期値。
SLOS: tuple[FreshnessSlo, ...] = (
    FreshnessSlo(
        "d1_core_stock_financials", 30, 48,
        "日次。stock-syncは当営業日18:00 JST開始・23:30完了期限。"
        "当日のEODを当日中に書く（lag_days=0）。JPX公式休業日は加齢しない",
        business_days=True,
        market="JPX",
    ),
    FreshnessSlo(
        "tdnet_disclosures", 30, 48,
        "日次。実測 約11h",
        business_days=True,
    ),
    FreshnessSlo(
        "edinet_documents", 30, 48,
        "日次。実測 約11h。11営業日の空振りを検知できなかった対象",
        business_days=True,
    ),
    FreshnessSlo(
        "jsf_supply", 30, 48,
        "日次。実測 0.5日。日証金は最新スナップショットのみで取り逃すと埋まらない。"
        "貸借残は翌営業日 11 時頃の公表なので data_date は常に T-1（lag_days=1）",
        business_days=True,
        lag_days=1,
        market="JPX",
    ),
    FreshnessSlo(
        "core_stocks", 40 * _DAY, 45 * _DAY,
        "月次。実測 33.0日。JPX の 404 で 1 ヶ月止まっていた",
    ),
    FreshnessSlo(
        "financials", 48, 7 * _DAY,
        "提出から。writer 稼働前は 0 行 = red（judge_observation の (a)）。"
        "閾値は仮値で、決算提出が薄い時期に 7 営業日空くかは未実測。"
        "空くなら閾値を緩める（受容宣言に戻すのではなく）",
        business_days=True,
    ),
    FreshnessSlo(
        "financial_forecasts", 48, 7 * _DAY,
        "開示日から。予想要素のある TDnet 短信だけが行になるため "
        "financials より疎で、閾値は同じ仮値（薄い時期の間隔は未実測）。"
        "0 行は red（writer 未稼働か表未作成）。取得時刻ではなく開示日で"
        "測るので、バックフィルが古い開示を入れても偽の緑にならない",
        business_days=True,
    ),
    FreshnessSlo(
        "yutai_benefits", 14 * _DAY, 30 * _DAY,
        "読んでいない優待の開示が最長で何日残っているか。2週間で警告、30日で赤。"
        "pnpm yutai:disclosure で読めば戻る（手順は .claude/skills/yutai-disclosure-update）",
    ),
)

SLO_BY_DATASET: dict[str, FreshnessSlo] = {s.dataset: s for s in SLOS}

# 「赤だと分かっていて、今は直せない」データセット（**いつか直す**赤）。
#
# 既知の赤を毎日 exit 1 にすると Issue にコメントが積まれ、(1) 通知を見なくなる
# (2) 新しい赤が埋もれる の二重の害がある。だから「宣言済み」として警告に落とす。
#
# 現在の受容宣言は空。優待も、読んでいない開示の古さで通常判定する。
#
# **`financials` は 2026-09-13 に外した。** writer（`cloud_store/financials.py`）が
# 出来たので、`jss_financials` が 0 行のままなら**それは本物の赤**である
# （writer が動いていない・PK 移行が未適用で ON CONFLICT が失敗している等）。
# 受容したままにすると、実装した writer が黙って死んでいても「受容済み」として
# 沈黙する。これは潰したかった状態そのもの（11 営業日連続 processed=0 で「成功」）。
# 移行 + 初回の edinet_daily / tdnet_hourly が回るまでは red が出るが、それは
# 「まだ入っていない」を正しく報告している。
#
# **理由の文字列を必須にしてある**。理由が無い受容は「消音」と区別できず、
# 誰も外せなくなるため。受容期限（いつまで）は入れない: いつまで受容するかは
# 投資判断の問題でユーザにしか決められないので、勝手な日付を置くと
# 「期限が来たのでまた鳴る」だけになる。代わりに**何が決まれば外せるか**を書く。
ACCEPTED_RED: dict[str, str] = {}

# 更新しないと明示したデータセットだけ加齢判定から除く。現在は該当なし。
# 観測・0行・不明の検知は続け、理由なしやSLOSとの重複は許さない。
NOT_REFRESHED: dict[str, str] = {}


def validate_declarations(
    slos: dict[str, FreshnessSlo],
    accepted_red: dict[str, str],
    not_refreshed: dict[str, str],
) -> None:
    """判定・受容・除外の宣言が互いに矛盾していないか。矛盾していれば ValueError。

    import 時に 1 回だけ呼ぶ。テストで検査するより前に、矛盾した宣言では
    ops_check が起動しないようにする（黙って片方が勝つと、どちらの意図で
    判定されたかがログから読めない）。
    """
    both = sorted(set(accepted_red) & set(not_refreshed))
    if both:
        raise ValueError(
            f"ACCEPTED_RED と NOT_REFRESHED の両方に入っている: {both}"
            "（「いつか直す赤」と「更新しない」は両立しない。どちらかに決める）"
        )
    judged_and_exempt = sorted(set(slos) & set(not_refreshed))
    if judged_and_exempt:
        raise ValueError(
            f"SLOS に閾値があるのに NOT_REFRESHED にも入っている: {judged_and_exempt}"
        )
    unknown_red = sorted(set(accepted_red) - set(slos))
    if unknown_red:
        raise ValueError(f"SLOS に無いデータセットを ACCEPTED_RED で受容している: {unknown_red}")
    for name, declared in (("ACCEPTED_RED", accepted_red), ("NOT_REFRESHED", not_refreshed)):
        for dataset, reason in declared.items():
            if not str(reason or "").strip():
                raise ValueError(f"{name}[{dataset!r}] に理由が無い（理由の無い宣言は消音と区別できない）")


validate_declarations(SLO_BY_DATASET, ACCEPTED_RED, NOT_REFRESHED)

# 判定しないデータセットの判定結果。green / yellow / red / unknown のどれとも
# 混ぜない（green に倒すと「新鮮」と読まれ、unknown に倒すと毎日鳴る）。
VERDICT_NOT_REFRESHED = "not_refreshed"


def age_hours(updated_at_epoch: int | None, *, now: datetime | None = None) -> float | None:
    """epoch 秒からの経過時間（暦時間）。None は unknown。

    互換のために残している素朴な版。鮮度判定には `judge_observation` を使うこと
    （こちらは営業日もデータ基準日も考慮しない）。
    """
    if not updated_at_epoch:
        return None
    current = now or datetime.now(UTC)
    return (current.timestamp() - updated_at_epoch) / 3600.0


def judge(dataset: str, updated_at_epoch: int | None, *, now: datetime | None = None) -> str:
    """取得時刻だけで判定する素朴な版（暦時間）。

    新規の呼び出しは `judge_observation` を使うこと。こちらは取得時刻を信じるので
    「壊れた writer が now を塗り直す」ケースで偽の緑を出す。
    """
    slo = SLO_BY_DATASET.get(dataset)
    if slo is None:
        return "unknown"
    return slo.judge(age_hours(updated_at_epoch, now=now))


# --- 加齢の計算 -----------------------------------------------------------


# 適時開示も EDINET も受付が無い日（月, 日）。market を持たない提出物だけに使う。
_YEAR_END_CLOSED = frozenset({(12, 31), (1, 1), (1, 2), (1, 3)})


def _is_aging_day(day: date, market: str | None) -> bool:
    """加齢に数える日か。市場データは公式の営業日、提出物は年末年始を除く平日。"""
    if market is not None:
        return is_session_day(day, (market,))
    return day.weekday() < 5 and (day.month, day.day) not in _YEAR_END_CLOSED


def _add_business_days(start: date, days: int, market: str | None = None) -> date:
    """営業日（`_is_aging_day`）で days 日進める。days=0 はそのまま返す。"""
    day = start
    remaining = days
    while remaining > 0:
        day += timedelta(days=1)
        if _is_aging_day(day, market):
            remaining -= 1
    return day


def elapsed_hours(base: datetime, now: datetime, *, business_days: bool, market: str | None = None) -> float:
    """base から now までの経過時間。business_days なら加齢に数える日の実区間だけ数える。

    JST の日付境界で区切り、開始日・終了日も実際に重なる時間だけ計上する。
    日曜の原本を観測した場合や、取得時刻が日中の場合も同じ計算を使う。
    """
    if not business_days:
        return max(0.0, (now - base).total_seconds() / 3600.0)
    cursor, end = base.astimezone(JST), now.astimezone(JST)
    hours = 0.0
    while cursor < end:
        next_midnight = (cursor + timedelta(days=1)).replace(
            hour=0, minute=0, second=0, microsecond=0
        )
        stop = min(end, next_midnight)
        if _is_aging_day(cursor.date(), market):
            hours += (stop - cursor).total_seconds() / 3600.0
        cursor = stop
    return hours


def _parse_data_date(value: date | str | None) -> date | None:
    """データ基準日を date にする。不正な値を取得時刻へ置換しない。"""
    if value is None or value == "":
        return None
    if isinstance(value, date):
        return value
    try:
        return date.fromisoformat(str(value))
    except ValueError as exc:
        raise ValueError(f"データ基準日が不正: {value!r}") from exc


def _base_datetime(
    lag_days: int, latest_data_date: date | str | None, source_epoch: int | None, market: str | None = None
) -> datetime | None:
    """加齢の起点（「あるべき到着時刻」）を決める。

    データ基準日があればそれ + lag_days 営業日の 00:00 JST。無ければ取得時刻。
    どちらも無ければ None（unknown）。
    """
    data_date = _parse_data_date(latest_data_date)
    if data_date is not None:
        due = _add_business_days(data_date, lag_days, market)
        return datetime(due.year, due.month, due.day, tzinfo=JST)
    if source_epoch:
        return datetime.fromtimestamp(float(source_epoch), tz=UTC)
    return None


def observation_age_hours(
    dataset: str,
    *,
    latest_data_date: date | str | None,
    source_epoch: int | None,
    now: datetime | None = None,
) -> float | None:
    """判定に使う加齢時間。人向けメッセージ用に切り出してある。

    `NOT_REFRESHED` のデータセットも**暦時間で**返す（判定はしないが、ログで
    「何日止まっているか」が見えるのは有用なので）。定義に無いものは None。
    """
    slo = SLO_BY_DATASET.get(dataset)
    if slo is not None:
        lag_days, business_days, market = slo.lag_days, slo.business_days, slo.market
    elif dataset in NOT_REFRESHED:
        lag_days, business_days, market = 0, False, None
    else:
        return None
    # 日付列が無い2表だけは観測SQLが返す時刻で測る。日次の欠損日付はunknown。
    if latest_data_date in (None, "") and dataset not in ("core_stocks", "yutai_benefits"):
        return None
    base = _base_datetime(lag_days, latest_data_date, source_epoch, market)
    if base is None:
        return None
    return elapsed_hours(base, now or datetime.now(UTC), business_days=business_days, market=market)


def judge_observation(
    dataset: str,
    *,
    latest_data_date: date | str | None,
    source_epoch: int | None,
    row_count: int | None,
    now: datetime | None = None,
) -> str:
    """観測結果から鮮度を判定する。green / yellow / red / unknown / not_refreshed。

    優先順（この順序が仕様。入れ替えると偽の緑・偽の unknown が出る）:
      (0) SLOS にも NOT_REFRESHED にも無い → unknown（知らないものを緑にしない）。
      (a) row_count == 0 → **red**。測った結果ゼロ件は「分からない」ではなく異常。
          NOT_REFRESHED でも red（更新しないことと、消えてよいことは違う）。
      (b) row_count is None → unknown。そもそも測れていない。NOT_REFRESHED でも同じ。
      (c) NOT_REFRESHED → `VERDICT_NOT_REFRESHED`。加齢で判定しない。
      (d) データ基準日があればその加齢で判定（取得時刻は信じない）。
      (e) 基準日の列が無い表だけ取得時刻の加齢で判定。
    """
    slo = SLO_BY_DATASET.get(dataset)
    exempt = dataset in NOT_REFRESHED
    if slo is None and not exempt:
        return "unknown"
    if row_count == 0:
        return "red"
    if row_count is None:
        return "unknown"
    if slo is None:
        return VERDICT_NOT_REFRESHED
    return slo.judge(
        observation_age_hours(
            dataset,
            latest_data_date=latest_data_date,
            source_epoch=source_epoch,
            now=now,
        )
    )
