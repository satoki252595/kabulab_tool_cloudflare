"""XBRL tidy 形式 → FinancialSummaryRecord / yfinance info → バリュエーションの正規化。

入力 tidy 形式は docs/CONTRACTS.md の列定義
(code, doc_id, element, context_ref, period_start, period_end, instant_date,
 consolidated, unit, dimensions, value[文字列]) に従う。

不変条件 (§3-1): 値の数値化に失敗した項目・存在しない項目は None のまま。
推定・補間はしない。

実績/予想の判別は決算短信サマリ XBRL (tse-ed-t) の contextRef 規則で行う:
- contextRef に "ForecastMember" を含む → 会社予想
- "NextYear...ForecastMember" → 来期予想 (forecast_* フィールド)
- UpperMember/LowerMember は会社予想の範囲（実績・点予想に変えない）
- それ以外の CurrentYear/CurrentQuarter/CurrentAccumulated 系 → 当期実績
"""

from __future__ import annotations

import calendar
import json
import logging
import re
from datetime import date, datetime

import pandas as pd

from ..models import FinancialSummaryRecord, Provenance
from .direct_roa import direct_net_profit_roa

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# 要素マッピング (element のローカル名サフィックスで照合。先頭ほど優先)
# jppfs_cor = EDINET 財務諸表本表 / tse-ed-t = 短信サマリ / jpcrp = 有報表紙等
# ---------------------------------------------------------------------------

ELEMENT_CANDIDATES: dict[str, tuple[str, ...]] = {
    "net_sales": (
        # 主要な経営指標の売上収益を優先する。IFRSの広い「収益」には
        # 金融収益等を含む原本があり、売上収益の定義と混ぜない。
        "RevenueIFRSSummaryOfBusinessResults",
        "Revenue2IFRSSummaryOfBusinessResults",
        "RevenuesUSGAAPSummaryOfBusinessResults",
        "NetSales",
        "NetSalesUS",
        "OperatingRevenues",
        "OperatingRevenuesUS",
        "TotalRevenuesUS",
        "OperatingRevenue",
        "Revenue",
        "RevenuesIFRS",
        "RevenueIFRS",
        "NetSalesIFRS",
        "SalesIFRS",
        # 損益計算書のいちばん上を「売上高」と呼ばない会社のぶん。鉄道・倉庫・証券・
        # 不動産・建設・REIT などは、主要な経営指標等を営業収益・完成工事高・事業収益
        # などの名前で届け出る。これらを読めず、約350社の売上高が空欄だった
        # （2026-12-25 に実測）。上の候補がある書類の値は変えないよう、必ず末尾に置く。
        # 合計 (営業収益・営業総収入) を、その一部でありうる営業収入より先に見る。
        "RevenueKeyFinancialData",
        "OperatingRevenuesIFRSKeyFinancialData",
        "OperatingRevenueIFRSSummaryOfBusinessResults",
        "NetSalesSummaryOfBusinessResults",
        "OperatingRevenue1SummaryOfBusinessResults",
        "GrossOperatingRevenueSummaryOfBusinessResults",
        "OperatingRevenue2SummaryOfBusinessResults",
        "OperatingRevenueSummaryOfBusinessResults",
        "OperatingRevenuesSummaryOfBusinessResults",
        "OperatingRevenuesKeyFinancialData",
        "OperatingBusinessRevenueKeyFinancialData",
        "BusinessRevenueSummaryOfBusinessResults",
        "BusinessRevenueKeyFinancialData",
        "NetSalesOfCompletedConstructionContractsSummaryOfBusinessResults",
        "RevenueSummaryOfBusinessResults",
        "Revenue2KeyFinancialData",
        # 短信サマリの同じ欄 (tse-ed-t)。
        "OperatingRevenuesIFRS",
        "OperatingRevenuesSE",
        "OperatingRevenuesREIT",
        "OperatingRevenuesSpecific",
        "GrossOperatingRevenues",
        "Revenue2",
        # 入れないもの: 純営業収益 (営業収益から金融費用を引いた額)、チェーン全店売上高
        # (加盟店の売上を含む)、総取扱高 (GrossSales)。銀行・保険の経常収益
        # (OrdinaryIncomeSummaryOfBusinessResults / OrdinaryRevenuesBK・IN) と
        # IFRS の保険収益は、売上高とは範囲が違うので空欄のまま残す。
    ),
    "operating_income": (
        "OperatingIncome",
        "OperatingIncomeUS",
        "OperatingProfit",
        "OperatingIncomeIFRS",
        "OperatingProfitIFRS",
        "OperatingProfitLossIFRS",
        "OperatingIncomeLossUSGAAPSummaryOfBusinessResults",
        "OperatingProfitLossIFRSKeyFinancialData",
    ),
    "ordinary_income": (
        # 税引前利益は経常利益と同義ではない。IFRSの実績/予想も代用しない。
        "OrdinaryIncome",
        "OrdinaryProfit",
        "OrdinaryProfitLoss",
        # 損益計算書を会社独自の項目名で届け出た会社は、主要な経営指標等の表から読む。
        "OrdinaryIncomeLossSummaryOfBusinessResults",
    ),
    "net_income": (
        "ProfitAttributableToOwnersOfParent",
        "ProfitAttributableToOwnersOfParentIFRS",
        "ProfitLossAttributableToOwnersOfParentIFRS",
        "ProfitLossAttributableToOwnersOfParentIFRSSummaryOfBusinessResults",
        "NetIncomeLossAttributableToOwnersOfParentUSGAAPSummaryOfBusinessResults",
        "NetIncome",
        "NetIncomeUS",
        "ProfitLossAttributableToOwnersOfParent",
        "ProfitLoss",
    ),
    # EDINET の有報/四半期報告は「主要な経営指標等の推移」の要素に
    # `...SummaryOfBusinessResults` 接尾辞が付く。これを候補に入れていなかったため
    # eps / bps / equity_ratio_pct / dps が EDINET 経由で**1件も取れていなかった**
    # （実データ 60 書類で 0%。2026-09-12 実測）。
    # 接尾辞つきは Current/Prior1〜4 の5年度ぶんが並ぶが、`_pick_value` が
    # `_is_current` で当期だけに絞り、`consolidated` 列で連結を優先するので
    # 年度・連結単体の取り違えは起きない（コンテキストを実測して確認済み）。
    "eps": (
        "NetIncomePerShare",
        "BasicEarningsPerShareIFRS",
        "BasicEarningsLossPerShare",
        "BasicEarningsPerShare",
        "BasicNetIncomePerShare",
        "BasicNetIncomePerShareUS",
        "NetIncomePerShareUS",
        "BasicEarningsLossPerShareSummaryOfBusinessResults",
        "BasicEarningsLossPerShareIFRSSummaryOfBusinessResults",
        "BasicEarningsLossPerShareIFRS",
        "BasicEarningsLossPerShareUSGAAPSummaryOfBusinessResults",
        "NetIncomePerUnitREIT",  # 1口当たり当期純利益
        # 会社独自の項目名で届け出た 1株当たり当期（中間）純利益。
        "BasicEarningsPerShareSummaryOfBusinessResults",
        "BasicEarningsLossPerShareKeyFinancialData",
        "BasicInterimFullYearEarningsOrInterimLossPerShare",
    ),
    "bps": (
        "NetAssetsPerShare",
        "BookValuePerShare",
        "EquityAttributableToOwnersOfParentPerShareIFRS",
        "NetAssetsPerShareSummaryOfBusinessResults",
        "EquityAttributableToOwnersOfParentPerShareIFRSSummaryOfBusinessResults",
        # 名称にRatioがあるが、EDINET原本は「1株当たり親会社所有者帰属持分」
        # (JPYPerShares)。自己資本比率の要素ではない。
        "EquityToAssetRatioIFRSSummaryOfBusinessResults",
        "EquityAttributableToOwnersOfParentPerShareUSGAAPSummaryOfBusinessResults",
        "ShareholdersEquityPerShareUS",
        "NetAssetsPerUnitREIT",  # 1口当たり純資産
    ),
    "equity_ratio_pct": (
        "CapitalAdequacyRatio",
        "EquityToAssetRatio",
        "RatioOfOwnersEquityToTotalAssets",
        "EquityAttributableToOwnersOfParentToTotalAssetsRatioIFRS",
        "EquityToAssetRatioSummaryOfBusinessResults",
        "RatioOfOwnersEquityToGrossAssetsIFRSSummaryOfBusinessResults",
        "EquityToAssetRatioUSGAAPSummaryOfBusinessResults",
        "ShareholdersEquityRatioUS",
    ),
    # EDINET/TDnetの原本に直接あるROEだけを使う。利益/自己資本から推計しない。
    # TDnet短信の自己資本当期純利益率もpure小数で、同じ期・連結区分を守る。
    "roe_pct": (
        "RateOfReturnOnEquitySummaryOfBusinessResults",
        "RateOfReturnOnEquityIFRSSummaryOfBusinessResults",
        "NetIncomeToShareholdersEquityRatio",
        "RateOfReturnOnEquityUSGAAPSummaryOfBusinessResults",
        "ProfitToEquityAttributableToOwnersOfParentRatioIFRS",
        "NetIncomeToShareholdersEquityRatioUS",
        "NetIncomeToUnitholdersEquityRatioREIT",
    ),
    "cf_operating": (
        "CashFlowsFromOperatingActivities",
        "NetCashProvidedByUsedInOperatingActivities",
        "CashFlowsFromUsedInOperatingActivitiesIFRS",
        "CashFlowsFromUsedInOperatingActivitiesIFRSSummaryOfBusinessResults",
        "CashFlowsFromUsedInOperatingActivitiesUSGAAPSummaryOfBusinessResults",
        "CashFlowsFromOperatingActivitiesIFRS",
        "CashFlowsFromOperatingActivitiesUS",
        # 国際基準の計算書の本表 (jpigp_cor)。第1・第3四半期の短信は、CF がここにしか無い。
        "NetCashProvidedByUsedInOperatingActivitiesIFRS",
    ),
    "cf_investing": (
        "CashFlowsFromInvestingActivities",
        # EDINET タクソノミの実名は Investing ではなく **Investment**。
        # 営業CF・財務CF が 78% 取れているのに投資CF だけ 0% だった原因
        # （2026-09-12 に実データ 60 書類で実測）。
        "NetCashProvidedByUsedInInvestmentActivities",
        "NetCashProvidedByUsedInInvestingActivities",
        "NetCashProvidedByUsedInInvestingActivitiesSummaryOfBusinessResults",
        "CashFlowsFromUsedInInvestingActivitiesIFRS",
        "CashFlowsFromUsedInInvestingActivitiesIFRSSummaryOfBusinessResults",
        "CashFlowsFromUsedInInvestingActivitiesUSGAAPSummaryOfBusinessResults",
        "CashFlowsFromInvestingActivitiesIFRS",
        "CashFlowsFromInvestingActivitiesUS",
        "NetCashProvidedByUsedInInvestingActivitiesIFRS",
    ),
    "cf_financing": (
        "CashFlowsFromFinancingActivities",
        "NetCashProvidedByUsedInFinancingActivities",
        "CashFlowsFromUsedInFinancingActivitiesIFRS",
        "CashFlowsFromUsedInFinancingActivitiesIFRSSummaryOfBusinessResults",
        "CashFlowsFromUsedInFinancingActivitiesUSGAAPSummaryOfBusinessResults",
        "CashFlowsFromFinancingActivitiesIFRS",
        "CashFlowsFromFinancingActivitiesUS",
        "NetCashProvidedByUsedInFinancingActivitiesIFRS",
    ),
    "dps": (
        "DividendPerShare",
        "DistributionsPerUnit",
        "DividendPaidPerShareSummaryOfBusinessResults",
        # REIT の1口当たり分配金。利益超過分配金があれば、それを含む額を使う。
        "DistributionsPerUnitIncludingDistributionsInExcessOfProfitREIT",
        "DistributionsPerUnitExcludingDistributionsInExcessOfProfitREIT",
    ),
}

# 連結財務諸表を作らない国際基準の会社だけが使う名前。利益も持分もすべて株主のものなので、
# 全体の額をそのまま読む。連結の書類の ProfitLossIFRS は非支配株主の分を含むので使わない。
_NON_CONSOLIDATED_IFRS_CANDIDATES: dict[str, tuple[str, ...]] = {
    "net_income": ("ProfitLossIFRS", "ProfitLossIFRSSummaryOfBusinessResults"),
    # 以下は共通の名前が無く、会社ごとの項目 (2026-12-26 時点の4社の原本で確認)。
    "bps": (
        "TotalEquityPerShareIFRSSummaryOfBusinessResults",
        "TotalEquityPerShareIFRSKeyFinancialData",
    ),
    "equity_ratio_pct": (
        "EquityToAssetRatioIFRSSummaryOfBusinessResults2",
        "EquityToAssetRatioIFRSKeyFinancialData",
    ),
    "roe_pct": (
        "RateOfReturnOnEquityIFRSSummaryOfBusinessResults2",
        "RateOfReturnOnEquity2IFRSKeyFinancialData",
    ),
}

# 比率系要素は XBRL 上は小数 (例 0.582 = 58.2%)。% への換算は単位の確定的変換
# であり推定ではない (§3-4。docstring とカタログに明示)
_RATIO_FIELDS = frozenset({"equity_ratio_pct", "roe_pct"})
_PER_SHARE_FIELDS = frozenset({"eps", "bps", "dps"})
_SUMMARY_AXES = {
    "ConsolidatedNonconsolidatedAxis": frozenset({"ConsolidatedMember", "NonConsolidatedMember"}),
    "ConsolidatedOrNonConsolidatedAxis": frozenset({"ConsolidatedMember", "NonConsolidatedMember"}),
    "ResultForecastAxis": frozenset({"ResultMember", "ForecastMember"}),
}
_SUMMARY_MEMBERS = frozenset(member for members in _SUMMARY_AXES.values() for member in members)

# 来期予想として forecast_* フィールドへ写すもの
_FORECAST_FIELDS: dict[str, str] = {
    "net_sales": "forecast_net_sales",
    "operating_income": "forecast_operating_income",
    "ordinary_income": "forecast_ordinary_income",
    "net_income": "forecast_net_income",
    "eps": "forecast_eps",
}

# 開示種別 (③ select) — tse-ed-t TypeOfCurrentPeriodDETAIL / jpdei
# TypeOfCurrentPeriodDEI (Q1/Q2/Q3/HY/FY) の値から導出。
# HY も Q2 と同じ「2Q」に寄せ、「中間」への読み替えは決算期末で行う
# (interim_disclosure_type。DEI では半期報告書かどうかを判定できない)。
PERIOD_TYPE_TO_DISCLOSURE: dict[str, str] = {
    "FY": "本決算",
    "1Q": "1Q",
    "2Q": "2Q",
    "HY": "2Q",
    "3Q": "3Q",
    "Q1": "1Q",
    "Q2": "2Q",
    "Q3": "3Q",
}

# 半期報告制度 (2024-04-01 施行) で「2Q」と「中間」を切り分ける。
#
# 2024 年 4 月の金商法改正で四半期報告書 (docTypeCode 140/150) が廃止され、
# 上場会社も半期報告書 (160/170) を出すようになった。経過措置は四半期会計期間の
# 単位で、2024-04-01 より前に始まった四半期会計期間までは四半期報告書のまま。
# 第2四半期は期末の 3 か月前の翌日に始まるので、「開始日が 2024-04-01 以後」と
# 「期末が 2024-06-30 以後」は同じ意味になる（20 日締めでも 2024-06-20 期末は
# 2024-03-21 開始で四半期報告書、2024-07-20 期末は 2024-04-21 開始で半期報告書）。
#
# DEI の値 (HY / Q2) では切り分けない。ローカルの EDINET 書類一覧 258,351 件と
# 変換済み CSV を docID で突き合わせたところ (2026-09-13)、2024 年以後の
# 半期報告書 (160) の DEI は Q2 が 4,659 件、HY が 3,052 件に割れていた。
# 2024 年より前の四半期報告書 (140) にも HY が 92 件あった（銀行などの特定事業会社）。
# DEI で分けると、同じ期の EDINET 行と TDnet 行が「2Q」と「中間」に割れて
# 二重計上になる。
#
# 期末で決めれば、Notion ③ の既存行の移行 (2026-09 実施済み) にも同じ規則が
# 使える。既存行には書類種別が残っていないので、書類種別で決める規則は移行できない。
# 規則が同じなら、移行した行と後から同じ期を取り直した書き込みが必ず同じキーに
# 着地する。
DISCLOSURE_TYPE_SECOND_QUARTER = "2Q"
DISCLOSURE_TYPE_INTERIM = "中間"
INTERIM_FIRST_PERIOD_END = date(2024, 6, 30)


def interim_disclosure_type(disclosure_type: str, fiscal_period_end: date) -> str:
    """第2四半期のうち半期報告制度の期を「中間」へ読み替える。それ以外はそのまま返す。"""
    if (
        disclosure_type == DISCLOSURE_TYPE_SECOND_QUARTER
        and fiscal_period_end >= INTERIM_FIRST_PERIOD_END
    ):
        return DISCLOSURE_TYPE_INTERIM
    return disclosure_type

# 会計基準 (AccountingStandardsDEI 等の値 → ③ select。schema.py の選択肢と一致させる)
ACCOUNTING_STANDARD_MAP: dict[str, str] = {
    "Japan GAAP": "日本基準",
    "JapanGAAP": "日本基準",
    "IFRS": "IFRS",
    "US GAAP": "US-GAAP",
    "USGAAP": "US-GAAP",
}


def parse_numeric(value: str | None) -> float | None:
    """tidy の文字列値を数値化。失敗は None (§3-1。推定しない)。"""
    if value is None:
        return None
    text = str(value).strip().replace(",", "")
    if text in ("", "-", "－", "―"):
        return None
    # XBRL の三角表記 (△=負値) に対応
    negative = text.startswith(("△", "▲", "(")) and not text.startswith("(注")
    text = text.strip("△▲()")
    try:
        num = float(text)
    except ValueError:
        return None
    return -num if negative else num


def _local_name(element: str) -> str:
    return element.rsplit(":", 1)[-1]


def _element_standard(element: str) -> str:
    """要素名が示す会計基準。基準名の無い要素は、日本基準か、基準によらない項目。"""
    name = _local_name(element)
    if "IFRS" in name:
        return "IFRS"
    if "USGAAP" in name or name.endswith("US"):
        return "US-GAAP"
    return "日本基準"


def _is_forecast(context_ref: str) -> bool:
    return "Forecast" in context_ref


def _is_next_year(context_ref: str) -> bool:
    return "NextYear" in context_ref or "NextAccumulated" in context_ref


def _is_current(context_ref: str) -> bool:
    return context_ref.startswith(("Current", "Interim")) or "CurrentYear" in context_ref


def _is_actual_current(context_ref: str) -> bool:
    return (
        _is_current(context_ref)
        and not _is_forecast(context_ref)
        and "UpperMember" not in context_ref
        and "LowerMember" not in context_ref
    )


def _company_wide(row: pd.Series, field: str) -> bool:
    """事業/地域/商品等のdimensionを財務全体へ混ぜない。配当は年間だけ。"""
    allowed = _SUMMARY_MEMBERS | {"AnnualMember"} if field == "dps" else _SUMMARY_MEMBERS
    if any(part not in allowed for part in row["context_ref"].split("_")[1:]):
        return False
    dimensions = row.get("dimensions", "")
    if not dimensions:
        return True
    for axis, member in json.loads(dimensions):
        axis, member = _local_name(axis), _local_name(member)
        if field == "dps" and axis == "AnnualDividendPaymentScheduleAxis" and member == "AnnualMember":
            continue
        if member not in _SUMMARY_AXES.get(axis, ()):
            return False
    return True


def _unit_allowed(unit: str, field: str) -> bool:
    if field in _RATIO_FIELDS:
        return unit == "pure"
    if field in _PER_SHARE_FIELDS:
        # JPY/positiveInteger は REIT の1口当たり。
        return unit in ("JPY/shares", "JPYPerShares", "JPY/positiveInteger")
    return unit in ("JPY", "円")


def _pick_value(
    df: pd.DataFrame, candidates: tuple[str, ...], *, field: str,
    forecast: bool, next_year: bool = False, disclosure_type: str | None = None,
    standard: str | None = None, both_standards: bool = False,
    diagnostic: dict | None = None,
) -> float | None:
    """会社全体・円建て・適切な単位だけを選ぶ。多義的な数値は欠損にする。

    standard は書類の会計基準。その基準の名前の値があれば、ほかの基準の値は使わない。
    both_standards は、ほかの基準の業績も並んでいる書類。書類の基準の値が無ければ欠損にする。
    """
    def finish(value, reason, status="null"):
        if diagnostic is not None:
            diagnostic.update(status="value" if value is not None else status, reason=reason)
        return value

    if diagnostic is not None:
        diagnostic.update(input_rows=len(df), forecast=forecast, next_year=next_year)
    if df.empty:
        return finish(None, "no_rows_in_selected_scope")
    df = df[df["element"].map(_local_name).isin(candidates)]
    if diagnostic is not None:
        diagnostic["allowlisted_rows"] = len(df)
    if df.empty:
        return finish(None, "no_allowlisted_element_in_selected_scope")
    company = df.apply(lambda row: _company_wide(row, field), axis=1)
    unit = df["unit"].map(lambda unit: _unit_allowed(unit, field))
    if standard is not None:
        own = df["element"].map(_element_standard) == standard
        current = df["context_ref"].map(_is_actual_current)
        if both_standards or (own & company & unit & current).any():
            df, company, unit = df[own], company[own], unit[own]
        if df.empty:
            return finish(None, "only_other_accounting_standard")
    interim_instant_present = (
        not forecast and disclosure_type == "中間" and field in ("bps", "equity_ratio_pct")
        and df["context_ref"].str.startswith("InterimInstant").any()
    )
    if diagnostic is not None:
        diagnostic.update(company_wide_rows=int(company.sum()), allowed_unit_rows=int(unit.sum()))
    df = df[company & unit]
    if df.empty:
        return finish(None, "no_qualified_company_wide_unit", "hold")
    local = df["element"].map(_local_name)
    context_rows = selected_rows = 0
    for cand in candidates:
        rows = df[local == cand]
        if rows.empty:
            continue
        mask_fc = rows["context_ref"].map(_is_forecast)
        mask_ny = rows["context_ref"].map(_is_next_year)
        if forecast:
            rows = rows[mask_fc & (mask_ny if next_year else ~mask_ny)]
            # forecast_*は通期会社予想。半期予想やnilのQ2で通期を代用/消去しない。
            rows = rows[rows["context_ref"].str.startswith(("CurrentYearDuration", "NextYearDuration"))]
        else:
            rows = rows[rows["context_ref"].map(_is_actual_current)]
        context_rows += len(rows)
        if rows.empty:
            continue
        # 連結優先 ("連結" > "" > "単体")
        for consolidated in ("連結", "", "単体"):
            sel = rows[rows["consolidated"] == consolidated]
            # 四半期損益は累計を使う。単独3か月と同じ勘定でも混ぜない。
            if not forecast:
                # CSVには時点日がない。BS項目は当該期のInstantを使い、
                # 中間期末と年度末が同じ原本にあっても混ぜない。
                if interim_instant_present:
                    # 不明unit/nilで当中間期末を採れなくても年度末で埋めない。
                    sel = sel[sel["context_ref"].str.startswith("InterimInstant")]
                accumulated = sel[sel["context_ref"].str.startswith(("CurrentYTD", "CurrentAccumulated", "InterimDuration"))]
                if not accumulated.empty:
                    same_start = sel["period_start"].ne("") & sel["period_start"].isin(accumulated["period_start"])
                    sel = sel[sel.index.isin(accumulated.index) | same_start]
                # 円・期間・dimensionを確認できた財務本表を、百万円丸めの短信見出しより優先。
                statements = sel[~sel["context_ref"].str.contains("_ResultMember")]
                if not statements.empty:
                    sel = statements
            numbers = set(sel["value"].map(parse_numeric).dropna())
            selected_rows += len(sel)
            if len(numbers) == 1:
                if diagnostic is not None:
                    diagnostic.update(element=cand, consolidated=consolidated,
                                      context_refs=sorted(set(sel["context_ref"])),
                                      selected_rows=len(sel),
                                      period_ends=sorted(set(sel["period_end"]) - {""}),
                                      instant_dates=sorted(set(sel["instant_date"]) - {""}))
                return finish(numbers.pop(), "selected_single_numeric_value")
            if len(numbers) > 1:
                logger.warning("財務値が複数あり採用しない (field=%s element=%s)", field, cand)
                if diagnostic is not None:
                    diagnostic.update(element=cand, numeric_values=sorted(numbers))
                return finish(None, "multiple_numeric_values", "hold")
    if diagnostic is not None:
        diagnostic.update(context_rows=context_rows, selected_rows=selected_rows)
    if context_rows == 0:
        return finish(None, "no_qualified_context")
    if selected_rows == 0:
        return finish(None, "no_qualified_consolidation_or_period", "hold")
    return finish(None, "explicit_non_numeric_or_nil")


def _pick_text(df: pd.DataFrame, candidates: tuple[str, ...]) -> str | None:
    local = df["element"].map(_local_name)
    for cand in candidates:
        rows = df[local == cand]
        for _, row in rows.iterrows():
            val = str(row["value"]).strip()
            if val:
                return val
    return None


def _pick_date(df: pd.DataFrame, candidates: tuple[str, ...]) -> date | None:
    text = _pick_text(df, candidates)
    if not text:
        return None
    try:
        return datetime.strptime(text.strip()[:10], "%Y-%m-%d").date()
    except ValueError:
        return None


def _current_actual_flows(tidy: pd.DataFrame) -> pd.DataFrame:
    flow_elements = {
        element
        for field in ("net_sales", "operating_income", "ordinary_income", "net_income")
        for element in ELEMENT_CANDIDATES[field]
    }
    if tidy.empty:
        return tidy
    flows = tidy[
        tidy["element"].map(_local_name).isin(flow_elements)
        & tidy["context_ref"].map(_is_actual_current)
        & tidy["value"].map(parse_numeric).notna()
        & (tidy["unit"].isin(("JPY", "円")) | tidy["unit"].str.fullmatch(r"[A-Z]{3}"))
    ]
    if flows.empty:
        return flows
    return flows[flows.apply(lambda row: _company_wide(row, "net_sales"), axis=1)]


def derive_fiscal_period_end(tidy: pd.DataFrame) -> date | None:
    """実績損益の対象期末を優先する。TDnet の年度末 DEI は四半期末とは限らない。"""
    flows = _current_actual_flows(tidy)
    results = flows[flows["context_ref"].str.contains("_ResultMember")]
    if not results.empty:
        # 本表のCurrentYear context自体が未来期を指す原本もある。
        # 明示された短信実績期を使い、別期の本表を当該実績へ推定割当しない。
        flows = results
    ends = pd.to_datetime(flows["period_end"], errors="coerce").dropna()
    if not ends.empty:
        return ends.max().date()
    explicit = _pick_date(
        tidy,
        (
            "CurrentPeriodEndDateDEI",
            "CurrentFiscalYearEndDateDEI",
            "FiscalYearEnd",
            "FiscalYearEndDEI",
        ),
    )
    if explicit:
        return explicit
    current = tidy[tidy["context_ref"].map(_is_actual_current)]
    ends = pd.to_datetime(current["period_end"], errors="coerce").dropna()
    if ends.empty:
        return None
    return ends.max().date()


def derive_disclosure_type(tidy: pd.DataFrame) -> str | None:
    """開示種別の導出: tse-ed-t TypeOfCurrentPeriodDETAIL (FY/1Q/...) /
    jpdei TypeOfCurrentPeriodDEI (Q1/Q2/Q3/HY/FY) / QuarterlyPeriodDEI (1/2/3)。"""
    contexts = _current_actual_flows(tidy)["context_ref"]
    quarters = {
        f"{quarter}Q"
        for quarter in (1, 2, 3)
        if contexts.str.startswith(f"CurrentAccumulatedQ{quarter}Duration").any()
    }
    if len(quarters) == 1:
        return quarters.pop()
    text = _pick_text(
        tidy,
        (
            "TypeOfCurrentPeriodDETAIL",
            "TypeOfCurrentPeriodDEI",
            "QuarterlyPeriodDEI",
            "QuarterlyPeriod",
            "TypeOfCurrentPeriod",
        ),
    )
    if text is None:
        return None
    text = text.strip()
    if text in PERIOD_TYPE_TO_DISCLOSURE:
        return PERIOD_TYPE_TO_DISCLOSURE[text]
    if text in ("1", "2", "3"):  # jpdei QuarterlyPeriodDEI は四半期番号
        return f"{text}Q"
    return None


_DPS_HISTORY_CONTEXT = re.compile(
    r"^(?:CurrentYearDuration|Prior([1-4])YearDuration)(?:_|$)"
)


def _shift_years(day: date, years: int) -> date:
    """決算期末を年単位で前へ寄せる。月末の決算は月末のまま (2月末はうるう年なら29日)。"""
    last = calendar.monthrange(day.year - years, day.month)[1]
    month_end = day.day == calendar.monthrange(day.year, day.month)[1]
    return date(day.year - years, day.month, last if month_end else day.day)


def extract_dps_history(
    tidy: pd.DataFrame, *, fiscal_period_end: date
) -> list[dict]:
    """有報「主要な経営指標等の推移」から年次1株配当の系列を抽出する (#703)。

    当期 (CurrentYearDuration) と Prior1〜4 の文脈だけを対象にし、期は
    書類自身の決算期末から年単位で寄せて確定させる (CSV の期間列は空)。
    既存の会社全体・単位の資格 (`_company_wide` / `_unit_allowed`) を守り、
    同じ (期・連結区分) に複数の異なる数値があればその期は採らない。
    連結区分を確定できない行 ("" 等) は混ぜない。推定・補間はしない。
    """
    if tidy.empty:
        return []
    candidates = ELEMENT_CANDIDATES["dps"]
    df = tidy[tidy["element"].map(_local_name).isin(candidates)]
    if df.empty:
        return []
    company = df.apply(lambda row: _company_wide(row, "dps"), axis=1)
    unit = df["unit"].map(lambda u: _unit_allowed(u, "dps"))
    df = df[company & unit]
    if df.empty:
        return []
    grouped: dict[tuple[int, str], list[pd.Series]] = {}
    for _, row in df.iterrows():
        context_ref = str(row["context_ref"])
        if _is_forecast(context_ref):
            continue
        matched = _DPS_HISTORY_CONTEXT.match(context_ref)
        if matched is None:
            continue
        offset = int(matched.group(1)) if matched.group(1) else 0
        consolidated = row["consolidated"]
        if consolidated not in ("連結", "単体"):
            continue
        grouped.setdefault((offset, consolidated), []).append(row)
    history: list[dict] = []
    for (offset, consolidated), rows in sorted(grouped.items()):
        picked: tuple[float, str, list[str]] | None = None
        for cand in candidates:
            selected = [r for r in rows if _local_name(str(r["element"])) == cand]
            if not selected:
                continue
            numbers = {parse_numeric(r["value"]) for r in selected}
            numbers.discard(None)
            if len(numbers) == 1:
                picked = (
                    float(numbers.pop()),
                    cand,
                    sorted({str(r["context_ref"]) for r in selected}),
                )
                break
            if len(numbers) > 1:
                break
        if picked is None:
            continue
        value, element, context_refs = picked
        history.append(
            {
                "fiscal_period_end": _shift_years(fiscal_period_end, offset),
                "consolidated": consolidated,
                "value": value,
                "element": element,
                "context_refs": context_refs,
                "source_context_kind": "current" if offset == 0 else "prior_restated",
            }
        )
    return history


def derive_accounting_standard(tidy: pd.DataFrame) -> str | None:
    text = _pick_text(tidy, ("AccountingStandardsDEI", "AccountingStandards"))
    if text is None:
        return None
    return ACCOUNTING_STANDARD_MAP.get(text.strip(), text.strip())


def tidy_to_financial_record(
    tidy: pd.DataFrame,
    code: str,
    provenance: Provenance,
    *,
    disclosure_type: str | None = None,
    disclosed_at: datetime | None = None,
    diagnostics: dict[str, dict] | None = None,
) -> FinancialSummaryRecord | None:
    """tidy DataFrame から ③ 財務サマリの1レコードを構築する。

    決算期末が導出できない場合は None を返す（複合キーが成立しないため。
    値を推定して埋めることはしない §3-1）。
    disclosure_type 引数は呼び出し側が開示種別を確定できる場合の上書き
    （例: ④ の classify 結果が「修正」）。
    """
    def trace(field):
        if diagnostics is None:
            return None
        result = {}
        diagnostics[field] = result
        return result

    key_trace = trace("_record")
    if tidy.empty:
        if key_trace is not None:
            key_trace.update(status="hold", reason="empty_tidy")
        return None
    fiscal_period_end = derive_fiscal_period_end(tidy)
    if fiscal_period_end is None:
        if key_trace is not None:
            key_trace.update(status="hold", reason="fiscal_period_unresolved")
        logger.warning("決算期末を導出できないため③レコードを生成しない (code=%s)", code)
        return None
    dtype = interim_disclosure_type(
        disclosure_type or derive_disclosure_type(tidy) or "本決算", fiscal_period_end
    )

    # 実績の連結区分を先に確定し、別区分の要素名が優先されても混ぜない。
    # IFRSの連結利益と、日本基準名の単体NetIncomeが同じ原本にある場合もある。
    consolidated = None
    actual_flows = _current_actual_flows(tidy)
    period = fiscal_period_end.isoformat()
    actual_flows = actual_flows[actual_flows["period_end"].isin(("", period))]
    if not actual_flows.empty:
        cons_values = set(actual_flows["consolidated"].unique())
        if "連結" in cons_values:
            consolidated = "連結"
        elif cons_values == {"単体"}:
            consolidated = "単体"
    scoped = tidy[tidy["consolidated"] == consolidated] if consolidated is not None else tidy
    # CSVは期間列が空。日付を持つTDnetでは当該実績期だけを使う。
    # 年間配当のResultMemberが未来年度末でも、四半期実績へ混ぜない。
    actual = scoped[
        scoped["period_end"].isin(("", period)) & scoped["instant_date"].isin(("", period))
    ]
    if key_trace is not None:
        key_trace.update(status="value" if consolidated is not None else "hold",
                         reason="key_selected" if consolidated is not None else "consolidation_unresolved",
                         fiscal_period_end=period, disclosure_type=dtype, consolidated=consolidated,
                         source_rows=len(tidy), consolidated_rows=len(scoped), actual_rows=len(actual))

    # 国際基準へ移った年の有報には、同じ期の業績が国際基準と日本基準の両方で並ぶ。連結財務諸表を
    # 作らない国際基準の会社は毎期そうなる。書類の会計基準の値だけを使い、1行に混ぜない。
    # 経常利益は日本基準にしか無いので、あれば日本基準の業績も並んでいると分かる。
    accounting_standard = derive_accounting_standard(tidy)
    standard = (
        accounting_standard if accounting_standard in ACCOUNTING_STANDARD_MAP.values() else None
    )
    both_standards = standard in ("IFRS", "US-GAAP") and _pick_value(
        actual, ELEMENT_CANDIDATES["ordinary_income"], field="ordinary_income", forecast=False,
        disclosure_type=dtype,
    ) is not None

    values: dict[str, float | None] = {}
    for field, candidates in ELEMENT_CANDIDATES.items():
        if field == "dps":
            continue
        if standard == "IFRS" and consolidated == "単体":
            candidates += _NON_CONSOLIDATED_IFRS_CANDIDATES.get(field, ())
        num = _pick_value(actual, candidates, field=field, forecast=False, disclosure_type=dtype,
                          standard=standard, both_standards=both_standards,
                          diagnostic=trace(field))
        if num is not None and field in _RATIO_FIELDS:
            num *= 100.0  # pure比率だけを%へ確定変換。perShare等の誤unitを採らない。
        values[field] = num

    # 来期の通期予想があれば全forecast_*を同じ対象年度へ揃える。
    # 未知unit/多値/nil/項目欠損を当期予想で埋めず、予想期間を混ぜない。
    forecast_elements = {element for field in _FORECAST_FIELDS for element in ELEMENT_CANDIDATES[field]}
    next_year_present = not tidy[
        tidy["context_ref"].str.startswith("NextYearDuration")
        & tidy["element"].map(_local_name).isin(forecast_elements)
    ].empty
    for src_field, dst_field in _FORECAST_FIELDS.items():
        values[dst_field] = _pick_value(
            scoped, ELEMENT_CANDIDATES[src_field], field=src_field, forecast=True,
            next_year=next_year_present,
            diagnostic=trace(dst_field),
        )

    # 1株配当は発行会社の値なので連結区分で除外せず、実績の対象期だけ守る。
    issuer_actual = tidy[tidy["period_end"].isin(("", period)) & tidy["instant_date"].isin(("", period))]
    dps_actual = _pick_value(issuer_actual, ELEMENT_CANDIDATES["dps"], field="dps", forecast=False,
                             diagnostic=trace("dps_actual"))
    next_dps_present = not tidy[
        tidy["context_ref"].str.startswith("NextYearDuration")
        & tidy["element"].map(_local_name).isin(ELEMENT_CANDIDATES["dps"])
    ].empty
    dps_forecast = _pick_value(tidy, ELEMENT_CANDIDATES["dps"], field="dps", forecast=True,
                               next_year=next_dps_present, diagnostic=trace("dps_forecast"))

    return FinancialSummaryRecord(
        code=code,
        fiscal_period_end=fiscal_period_end,
        disclosure_type=dtype,
        provenance=provenance,
        consolidated=consolidated,
        accounting_standard=accounting_standard,
        net_sales=values["net_sales"],
        operating_income=values["operating_income"],
        ordinary_income=values["ordinary_income"],
        net_income=values["net_income"],
        eps=values["eps"],
        bps=values["bps"],
        roe_pct=values["roe_pct"],
        roa_pct=direct_net_profit_roa(tidy, fiscal_period_end, dtype, consolidated,
                                      diagnostic=trace("roa_pct")),
        equity_ratio_pct=values["equity_ratio_pct"],
        cf_operating=values["cf_operating"],
        cf_investing=values["cf_investing"],
        cf_financing=values["cf_financing"],
        dps_actual=dps_actual,
        dps_forecast=dps_forecast,
        forecast_net_sales=values["forecast_net_sales"],
        forecast_operating_income=values["forecast_operating_income"],
        forecast_ordinary_income=values["forecast_ordinary_income"],
        forecast_net_income=values["forecast_net_income"],
        forecast_eps=values["forecast_eps"],
        disclosed_at=disclosed_at,
    )


# yfinance info → バリュエーションは L-13 で削除した（prices_daily 廃止で
# 呼び出し元なし。日足断面は kabulab-cf の daily.ts が D1 へ書く）。
