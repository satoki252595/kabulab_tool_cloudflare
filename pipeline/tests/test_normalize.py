"""normalize（tidy→③レコード / yfinance info→バリュエーション）のテスト。

tidy DataFrame は実XBRL由来フィクスチャが未取得（EDINET APIキー必須）のため、
CONTRACTS.md の列スキーマに準拠した最小構造データで**選択ロジックのみ**を検証
する（構造テストであり、市場データの捏造ではない。実XBRLでの統合検証は
フィクスチャ取得後に tests/test_xbrl_to_csv.py 経由で行われる）。
yfinance info は実フィクスチャを使用する。
"""

from __future__ import annotations

from datetime import date

import pandas as pd
import pytest

from jp_stock_pipeline.licensing import LicenseTag
from jp_stock_pipeline.models import Provenance, Source, now_jst
from jp_stock_pipeline.transform import normalize as normalize_mod
from jp_stock_pipeline.transform.normalize import (
    derive_disclosure_type,
    derive_fiscal_period_end,
    extract_dps_history,
    parse_numeric,
    tidy_to_financial_record,
)

TIDY_COLUMNS = [
    "code", "doc_id", "element", "context_ref", "period_start",
    "period_end", "instant_date", "consolidated", "unit", "dimensions", "value",
]


def tidy_frame(rows: list[dict]) -> pd.DataFrame:
    base = {c: "" for c in TIDY_COLUMNS}
    def with_fixture_unit(row):
        element = row.get("element", "").rsplit(":", 1)[-1]
        unit = "JPY"
        for field in ("eps", "bps", "dps"):
            if element in normalize_mod.ELEMENT_CANDIDATES[field]:
                unit = "JPY/shares"
        for field in ("roe_pct", "equity_ratio_pct"):
            if element in normalize_mod.ELEMENT_CANDIDATES[field]:
                unit = "pure"
        return {**base, "unit": unit, **row}
    return pd.DataFrame([with_fixture_unit(r) for r in rows], columns=TIDY_COLUMNS)


def prov() -> Provenance:
    return Provenance(
        source=Source.TDNET,
        license_tag=LicenseTag.FACTUAL_CITE,
        data_date=date(2026, 3, 31),
        fetched_at=now_jst(),
    )


class TestParseNumeric:
    @pytest.mark.parametrize(
        ("text", "expected"),
        [
            ("1234", 1234.0),
            ("1,234,567", 1234567.0),
            ("-15.5", -15.5),
            ("△123", -123.0),
            ("0.582", 0.582),
            ("", None),
            ("-", None),
            ("非数値", None),
            (None, None),
        ],
    )
    def test_cases(self, text, expected):
        assert parse_numeric(text) == expected


class TestSelectionLogic:
    def test_us_gaap_tdnet_elements_are_actual_without_substituting_pretax(self):
        # 6301 2026/06期の原本要素・値。IncomeBeforeIncomeTaxesUSは経常利益ではない。
        context = "CurrentAccumulatedQ1Duration_ConsolidatedMember_ResultMember"
        tidy = tidy_frame([
            {"element": "NetSalesUS", "context_ref": context, "consolidated": "連結", "period_end": "2026-06-30", "value": "1043143000000"},
            {"element": "OperatingIncomeUS", "context_ref": context, "consolidated": "連結", "period_end": "2026-06-30", "value": "151553000000"},
            {"element": "NetIncomeUS", "context_ref": context, "consolidated": "連結", "period_end": "2026-06-30", "value": "96153000000"},
            {"element": "NetIncomePerShareUS", "context_ref": context, "consolidated": "連結", "period_end": "2026-06-30", "value": "107.2"},
            {"element": "IncomeBeforeIncomeTaxesUS", "context_ref": context, "consolidated": "連結", "period_end": "2026-06-30", "value": "140036000000"},
        ])
        record = tidy_to_financial_record(tidy, "6301", prov())
        assert record is not None
        assert record.fiscal_period_end == date(2026, 6, 30)
        assert record.disclosure_type == "1Q"
        assert record.net_sales == 1_043_143_000_000
        assert record.operating_income == 151_553_000_000
        assert record.net_income == 96_153_000_000
        assert record.eps == 107.2
        assert record.ordinary_income is None

    @pytest.mark.parametrize("ratio,expected", [("0.1779", 17.79), ("1.2", 120.0), ("-0.3", -30.0)])
    def test_direct_edinet_roe_uses_scope_and_fraction_unit(self, ratio, expected):
        # 0.1779は8154 FY2026連結原本。高ROEと赤字の構造ケースも検証する。
        tidy = tidy_frame([
            {"element": "NetSales", "context_ref": "CurrentYearDuration", "consolidated": "連結", "period_end": "2026-03-31", "value": "1000"},
            {"element": "RateOfReturnOnEquitySummaryOfBusinessResults", "context_ref": "CurrentYearDuration", "consolidated": "連結", "value": ratio},
            {"element": "RateOfReturnOnEquitySummaryOfBusinessResults", "context_ref": "CurrentYearDuration_NonConsolidatedMember", "consolidated": "単体", "value": "0.2951"},
        ])
        record = tidy_to_financial_record(tidy, "8154", prov())
        assert record is not None
        assert record.roe_pct == pytest.approx(expected)

    @pytest.mark.parametrize("revenue_element,income_element,revenue,income", [
        ("RevenueIFRSSummaryOfBusinessResults", "ProfitLossAttributableToOwnersOfParentIFRSSummaryOfBusinessResults", "5937000000", "841000000"),
        ("Revenue2IFRSSummaryOfBusinessResults", "ProfitLossAttributableToOwnersOfParentIFRSSummaryOfBusinessResults", "17734000000", "7467000000"),
        ("RevenuesUSGAAPSummaryOfBusinessResults", "NetIncomeLossAttributableToOwnersOfParentUSGAAPSummaryOfBusinessResults", "625860000000", "41364000000"),
    ])
    def test_ifrs_and_us_gaap_summary_elements(self, revenue_element, income_element, revenue, income):
        # Notion⑤でSHA照合済みの7198/4819/4901、2022/06期原本の実在要素と値。
        tidy = tidy_frame([
            {"element": revenue_element, "context_ref": "CurrentYTDDuration", "consolidated": "連結", "unit": "円", "value": revenue},
            {"element": income_element, "context_ref": "CurrentYTDDuration", "consolidated": "連結", "unit": "円", "value": income},
            {"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": "2022-06-30"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov(), disclosure_type="1Q")
        assert record is not None
        assert record.consolidated == "連結"
        assert record.net_sales == float(revenue)
        assert record.net_income == float(income)
        assert record.operating_income is None  # 事業利益/税引前利益で穴埋めしない

    def test_consolidated_record_does_not_mix_parent_aliases(self):
        tidy = tidy_frame([
            {"element": "NetSales", "context_ref": "CurrentYearDuration_NonConsolidatedMember", "consolidated": "単体", "value": "500", "period_end": "2026-03-31"},
            {"element": "RevenueIFRSSummaryOfBusinessResults", "context_ref": "CurrentYearDuration", "consolidated": "連結", "value": "1000", "period_end": "2026-03-31"},
            {"element": "NetIncome", "context_ref": "CurrentYearDuration_NonConsolidatedMember", "consolidated": "単体", "value": "100"},
            {"element": "ProfitLossAttributableToOwnersOfParentIFRS", "context_ref": "CurrentYearDuration", "consolidated": "連結", "value": "200"},
            {"element": "CashFlowsFromOperatingActivities", "context_ref": "CurrentYearDuration_NonConsolidatedMember", "consolidated": "単体", "value": "300"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov())
        assert record is not None
        assert record.net_sales == 1000.0
        assert record.net_income == 200.0
        assert record.cf_operating is None

    def test_ifrs_headline_revenue_is_not_replaced_by_broader_income(self):
        # 8253の2022/06期原本: 売上収益と広い収益は別の勘定項目。
        tidy = tidy_frame([
            {"element": "RevenueIFRSSummaryOfBusinessResults", "context_ref": "CurrentYTDDuration", "consolidated": "連結", "value": "77802000000"},
            {"element": "Revenue2IFRS", "context_ref": "CurrentYTDDuration", "consolidated": "連結", "value": "91842000000"},
            {"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": "2022-06-30"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov(), disclosure_type="1Q")
        assert record is not None
        assert record.net_sales == 77_802_000_000

    def test_actual_vs_forecast_contexts(self):
        tidy = tidy_frame([
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentYearDuration_ConsolidatedMember_ResultMember", "consolidated": "連結", "value": "1000", "period_end": "2026-03-31"},
            {"element": "tse-ed-t:NetSales", "context_ref": "NextYearDuration_ConsolidatedMember_ForecastMember", "consolidated": "連結", "value": "1100"},
            {"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": "2026-03-31"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov())
        assert record is not None
        assert record.net_sales == 1000.0  # 実績は Forecast コンテキストを拾わない
        assert record.forecast_net_sales == 1100.0  # 来期予想

    def test_future_annual_result_does_not_become_quarter_actual_dividend(self):
        tidy = tidy_frame([
            {"element": "NetSales", "context_ref": "CurrentAccumulatedQ1Duration_ConsolidatedMember_ResultMember", "consolidated": "連結", "value": "1000", "period_end": "2026-06-30"},
            {"element": "DividendPerShare", "context_ref": "CurrentYearDuration_AnnualMember_ResultMember", "consolidated": "単体", "value": "100", "period_end": "2027-03-31"},
            {"element": "DividendPerShare", "context_ref": "CurrentYearDuration_AnnualMember_ForecastMember", "consolidated": "単体", "value": "120", "period_end": "2027-03-31"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov())
        assert record is not None
        assert record.dps_actual is None
        assert record.dps_forecast == 120

    def test_zero_next_year_forecast_is_not_replaced_by_current_forecast(self):
        tidy = tidy_frame([
            {"element": "NetSales", "context_ref": "CurrentYearDuration_ConsolidatedMember_ResultMember", "consolidated": "連結", "value": "1000", "period_end": "2026-03-31"},
            {"element": "NetSales", "context_ref": "NextYearDuration_ConsolidatedMember_ForecastMember", "consolidated": "連結", "value": "0"},
            {"element": "NetSales", "context_ref": "CurrentYearDuration_ConsolidatedMember_ForecastMember", "consolidated": "連結", "value": "100"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov())
        assert record is not None
        assert record.forecast_net_sales == 0

    def test_forecast_range_is_not_actual(self):
        tidy = tidy_frame([
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentYearDuration_ConsolidatedMember_UpperMember", "consolidated": "連結", "value": "1200", "period_end": "2027-03-31"},
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentYearDuration_ConsolidatedMember_LowerMember", "consolidated": "連結", "value": "900", "period_end": "2027-03-31"},
            {"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": "2026-06-30"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov())
        assert record is not None
        assert record.net_sales is None
        assert record.forecast_net_sales is None  # 範囲の上限/下限を点予想へ変えない

    def test_consolidated_preferred_over_parent(self):
        tidy = tidy_frame([
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentYearDuration", "consolidated": "単体", "value": "500", "period_end": "2026-03-31"},
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentYearDuration", "consolidated": "連結", "value": "800", "period_end": "2026-03-31"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov())
        assert record.net_sales == 800.0
        assert record.consolidated == "連結"

    def test_parent_actual_is_not_consolidated_by_fiscal_metadata(self):
        tidy = tidy_frame([
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentAccumulatedQ1Duration_NonConsolidatedMember_ResultMember", "consolidated": "単体", "value": "500", "period_end": "2026-06-30"},
            {"element": "tse-ed-t:CashDividendsPerShare", "context_ref": "CurrentYearDuration", "consolidated": "連結", "value": "10", "period_end": "2027-03-31"},
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentYearDuration_ConsolidatedMember_ForecastMember", "consolidated": "連結", "value": "2000", "period_end": "2027-03-31"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov())
        assert record is not None
        assert record.fiscal_period_end == date(2026, 6, 30)
        assert record.disclosure_type == "1Q"
        assert record.net_sales == 500.0
        assert record.consolidated == "単体"

    def test_edinet_interim_actual_is_not_dropped_or_replaced_by_prior(self):
        tidy = tidy_frame([
            {"element": "jppfs_cor:NetSales", "context_ref": "Prior1InterimDuration_NonConsolidatedMember", "consolidated": "単体", "value": "1000"},
            {"element": "jppfs_cor:NetSales", "context_ref": "InterimDuration_NonConsolidatedMember", "consolidated": "単体", "value": "500"},
            {"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": "2026-06-30"},
            {"element": "jpdei_cor:TypeOfCurrentPeriodDEI", "context_ref": "FilingDateInstant", "value": "HY"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov())
        assert record is not None
        assert record.net_sales == 500.0
        assert record.consolidated == "単体"
        assert record.fiscal_period_end == date(2026, 6, 30)
        assert record.disclosure_type == "中間"

    def test_ratio_decimal_converted_to_pct(self):
        tidy = tidy_frame([
            {"element": "tse-ed-t:CapitalAdequacyRatio", "context_ref": "CurrentYearInstant", "consolidated": "連結", "value": "0.582", "instant_date": "2026-03-31"},
            {"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": "2026-03-31"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov())
        assert record.equity_ratio_pct == pytest.approx(58.2)

    def test_unparseable_value_stays_none(self):
        tidy = tidy_frame([
            {"element": "tse-ed-t:OperatingIncome", "context_ref": "CurrentYearDuration", "consolidated": "連結", "value": "未定", "period_end": "2026-03-31"},
            {"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": "2026-03-31"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov())
        assert record.operating_income is None  # 推定しない §3-1

    def test_no_period_end_returns_none(self):
        tidy = tidy_frame([
            {"element": "tse-ed-t:NetSales", "context_ref": "SomeContext", "value": "1000"},
        ])
        assert tidy_to_financial_record(tidy, "7203", prov()) is None

    def test_empty_returns_none(self):
        assert tidy_to_financial_record(tidy_frame([]), "7203", prov()) is None


def test_損益計算書が独自の項目名でも経常利益を指標の表から読む() -> None:
    """独自の項目名は読めないが、主要な経営指標等の表には公式の項目名で必ず載る。"""
    now = {"context_ref": "CurrentYearDuration", "consolidated": "連結"}
    before = {"context_ref": "Prior1YearDuration", "consolidated": "連結"}
    summary = "OrdinaryIncomeLossSummaryOfBusinessResults"
    rows = [
        {"element": "NetIncome", "value": "7"} | now,
        {"element": "CurrentPeriodEndDateDEI", "value": "2026-03-31"},
        {"element": "OrdinaryProfitPL", "value": "50"} | now,
        {"element": summary, "value": "40"} | before,
        {"element": summary, "value": "50"} | now,
    ]
    assert tidy_to_financial_record(tidy_frame(rows), "1001", prov()).ordinary_income == 50.0


@pytest.mark.parametrize("element", [
    "BasicEarningsPerShareSummaryOfBusinessResults",
    "BasicEarningsLossPerShareKeyFinancialData",
    "BasicInterimFullYearEarningsOrInterimLossPerShare",
])
def test_会社独自の項目名の1株利益を読む(element) -> None:
    now = {"context_ref": "CurrentYearDuration", "consolidated": "連結"}
    before = {"context_ref": "Prior1YearDuration", "consolidated": "連結"}
    own = f"jpcrp030000-asr_E00001-000:{element}"
    rows = [
        {"element": "NetIncome", "value": "7"} | now,
        {"element": "CurrentPeriodEndDateDEI", "value": "2026-03-31"},
        {"element": own, "value": "40.5"} | before,
        {"element": own, "value": "-50.5"} | now,
    ]
    assert tidy_to_financial_record(tidy_frame(rows), "1001", prov()).eps == -50.5
    # 公式の項目名があれば、そちらを使う。
    rows.append({"element": "BasicEarningsLossPerShareSummaryOfBusinessResults", "value": "9"} | now)
    assert tidy_to_financial_record(tidy_frame(rows), "1001", prov()).eps == 9.0


class TestRevenueUnderOtherNames:
    """損益計算書のいちばん上を「売上高」と呼ばない会社 (鉄道・証券・建設・REIT など)。"""

    ANNUAL = {"context_ref": "CurrentYearDuration", "consolidated": "連結"}

    def _record(self, *rows: dict):
        profit = {"element": "NetIncome", "value": "7"} | self.ANNUAL
        period_end = {"element": "CurrentPeriodEndDateDEI", "value": "2026-03-31"}
        return tidy_to_financial_record(tidy_frame([profit, period_end, *rows]), "1001", prov())

    @pytest.mark.parametrize("element", [
        "OperatingRevenue1SummaryOfBusinessResults",  # 営業収益
        "OperatingRevenue2SummaryOfBusinessResults",  # 営業収入
        "GrossOperatingRevenueSummaryOfBusinessResults",  # 営業総収入
        "NetSalesSummaryOfBusinessResults",
        "NetSalesOfCompletedConstructionContractsSummaryOfBusinessResults",  # 完成工事高
        "BusinessRevenueKeyFinancialData",  # 事業収益
        "OperatingRevenuesIFRSKeyFinancialData",
        "OperatingRevenuesSE",
        "OperatingRevenuesREIT",
        "OperatingRevenuesSpecific",
    ])
    def test_営業収益などを売上高として読む(self, element):
        assert self._record({"element": element, "value": "100"} | self.ANNUAL).net_sales == 100.0

    @pytest.mark.parametrize("element", [
        "OrdinaryIncomeSummaryOfBusinessResults",  # 銀行・保険の経常収益
        "OrdinaryRevenuesBK",
        "InsuranceRevenueIFRSKeyFinancialData",
        "NetOperatingRevenueSummaryOfBusinessResults",  # 純営業収益
        "WholeChainStoreSalesSummaryOfBusinessResults",  # 加盟店の売上を含む
        "GrossSalesKeyFinancialData",  # 総取扱高
    ])
    def test_範囲の違う金額は売上高にしない(self, element):
        assert self._record({"element": element, "value": "100"} | self.ANNUAL).net_sales is None

    def test_売上高のある書類の値は変えず合計を営業収入より優先する(self):
        gross = {"element": "OperatingRevenue1SummaryOfBusinessResults", "value": "120"} | self.ANNUAL
        part = {"element": "OperatingRevenue2SummaryOfBusinessResults", "value": "20"} | self.ANNUAL
        sales = {"element": "jppfs_cor:NetSales", "value": "100"} | self.ANNUAL
        assert self._record(part, gross).net_sales == 120.0
        assert self._record(part, gross, sales).net_sales == 100.0

    def test_親会社だけの営業収益を連結の売上高にしない(self):
        """銀行持株会社は、連結を経常収益、単体を営業収益で届け出る。"""
        record = self._record(
            {"element": "OrdinaryIncomeSummaryOfBusinessResults", "value": "900"} | self.ANNUAL,
            {"element": "OperatingRevenue1SummaryOfBusinessResults", "value": "50",
             "context_ref": "CurrentYearDuration_NonConsolidatedMember", "consolidated": "単体"},
        )
        assert (record.consolidated, record.net_sales, record.net_income) == ("連結", None, 7.0)

    @pytest.mark.parametrize(("field", "element", "value", "expected"), [
        ("operating_income", "OperatingIncomeLossUSGAAPSummaryOfBusinessResults", "9", 9.0),
        ("eps", "BasicEarningsLossPerShareUSGAAPSummaryOfBusinessResults", "12.3", 12.3),
        ("bps", "EquityAttributableToOwnersOfParentPerShareUSGAAPSummaryOfBusinessResults", "456", 456.0),
        ("bps", "ShareholdersEquityPerShareUS", "456", 456.0),
        ("equity_ratio_pct", "EquityToAssetRatioUSGAAPSummaryOfBusinessResults", "0.5", 50.0),
        ("equity_ratio_pct", "ShareholdersEquityRatioUS", "0.5", 50.0),
        ("roe_pct", "RateOfReturnOnEquityUSGAAPSummaryOfBusinessResults", "0.25", 25.0),
        ("roe_pct", "ProfitToEquityAttributableToOwnersOfParentRatioIFRS", "0.25", 25.0),
        ("cf_operating", "CashFlowsFromUsedInOperatingActivitiesUSGAAPSummaryOfBusinessResults", "5", 5.0),
        ("cf_investing", "CashFlowsFromUsedInInvestingActivitiesUSGAAPSummaryOfBusinessResults", "-5", -5.0),
        ("cf_financing", "CashFlowsFromUsedInFinancingActivitiesUSGAAPSummaryOfBusinessResults", "5", 5.0),
        ("cf_operating", "CashFlowsFromOperatingActivitiesIFRS", "5", 5.0),
        ("cf_investing", "CashFlowsFromInvestingActivitiesIFRS", "-5", -5.0),
        ("cf_financing", "CashFlowsFromFinancingActivitiesIFRS", "5", 5.0),
        ("roe_pct", "NetIncomeToShareholdersEquityRatioUS", "0.25", 25.0),
        ("cf_operating", "CashFlowsFromOperatingActivitiesUS", "5", 5.0),
        ("cf_investing", "CashFlowsFromInvestingActivitiesUS", "-5", -5.0),
        ("cf_financing", "CashFlowsFromFinancingActivitiesUS", "5", 5.0),
    ])
    def test_米国基準とIFRSの有報や短信の項目を読む(self, field, element, value, expected):
        assert getattr(self._record({"element": element, "value": value} | self.ANNUAL), field) == expected

    def test_REITの1口当たりの値を読む(self):
        scope = {"consolidated": "単体", "period_end": "2026-08-31", "instant_date": ""}
        actual = scope | {"context_ref": "CurrentYearDuration_NonConsolidatedMember_ResultMember"}
        per_unit = actual | {"unit": "JPY/positiveInteger"}
        rows = [
            {"element": "OperatingRevenuesREIT", "value": "1000"} | actual,
            {"element": "NetIncomePerUnitREIT", "value": "3000"} | per_unit,
            {"element": "NetIncomeToUnitholdersEquityRatioREIT", "value": "0.03"} | actual,
            {"element": "NetAssetsPerUnitREIT", "value": "110000", "period_end": "",
             "instant_date": "2026-08-31", "unit": "JPY/positiveInteger", "consolidated": "単体",
             "context_ref": "CurrentYearInstant_NonConsolidatedMember_ResultMember"},
            {"element": "DistributionsPerUnitExcludingDistributionsInExcessOfProfitREIT",
             "value": "3000"} | per_unit,
        ]
        record = tidy_to_financial_record(tidy_frame(rows), "1001", prov())
        assert (record.net_sales, record.eps, record.bps, record.roe_pct, record.dps_actual) == (
            1000.0, 3000.0, 110000.0, 3.0, 3000.0
        )
        rows.append({"element": "DistributionsPerUnitIncludingDistributionsInExcessOfProfitREIT",
                     "value": "3300"} | per_unit)
        assert tidy_to_financial_record(tidy_frame(rows), "1001", prov()).dps_actual == 3300.0

    def test_会社予想も同じ名前で読む(self):
        record = self._record({
            "element": "OperatingRevenuesIFRS", "value": "300", "consolidated": "連結",
            "context_ref": "NextYearDuration_ConsolidatedMember_ForecastMember",
        })
        assert (record.net_sales, record.forecast_net_sales) == (None, 300.0)


class TestSummaryOfBusinessResultsElements:
    """EDINET の「主要な経営指標等の推移」由来の要素を拾えること。

    2026-09-12 に手元の EDINET CSV 原本 120 書類で実測したところ、
    `eps` / `bps` / `equity_ratio_pct` / `dps` は **1件も取れていなかった**
    （抽出率 0%）。EDINET は当該節の要素に `...SummaryOfBusinessResults`
    接尾辞を付けるが、候補にそれが1つも無かったため。
    投資CF も 0% で、原因は綴り違い（EDINET の実名は `Investing` ではなく
    **`Investment`**）。営業CF・財務CF は 78% 取れていたので気づきにくかった。

    接尾辞つきの要素は Current / Prior1〜4 の **5年度ぶん**が並び、さらに
    連結と `_NonConsolidatedMember` が両方出る。当期・連結を選べていないと
    4年前の値や単体の値を静かに拾うので、その選択をここで固定する。
    （実データのコンテキストを確認して作った構造テスト。値は架空）
    """

    def _five_years(self, element: str, *, instant: bool) -> list[dict]:
        """実データと同じ形: 5年度 × (連結 / 単体) を並べる。"""
        kind = "Instant" if instant else "Duration"
        rows = []
        for year, value in ((0, "100"), (1, "91"), (2, "92"), (3, "93"), (4, "94")):
            prefix = "CurrentYear" if year == 0 else f"Prior{year}Year"
            dates = (
                {"instant_date": "2026-03-31", "period_end": "2026-03-31"}
                if instant
                else {"period_end": "2026-03-31"}
            ) if year == 0 else {}
            rows.append(
                {
                    "element": f"jpcrp_cor:{element}",
                    "context_ref": f"{prefix}{kind}",
                    "consolidated": "連結",
                    "value": value,
                    **dates,
                }
            )
            rows.append(
                {
                    "element": f"jpcrp_cor:{element}",
                    "context_ref": f"{prefix}{kind}_NonConsolidatedMember",
                    "consolidated": "単体",
                    "value": f"-{value}",
                    **dates,
                }
            )
        return rows

    def test_eps_は当期連結を選ぶ(self) -> None:
        tidy = tidy_frame(
            self._five_years("BasicEarningsLossPerShareSummaryOfBusinessResults", instant=False)
        )
        rec = tidy_to_financial_record(tidy, "7203", prov())
        assert rec.eps == 100.0

    def test_bps_は当期連結を選ぶ(self) -> None:
        tidy = tidy_frame(
            self._five_years("NetAssetsPerShareSummaryOfBusinessResults", instant=True)
        )
        rec = tidy_to_financial_record(tidy, "7203", prov())
        assert rec.bps == 100.0

    def test_自己資本比率は小数を_パーセント_へ換算する(self) -> None:
        tidy = tidy_frame(
            [
                {
                    "element": "jpcrp_cor:EquityToAssetRatioSummaryOfBusinessResults",
                    "context_ref": "CurrentYearInstant",
                    "consolidated": "連結",
                    "value": "0.725",
                    "instant_date": "2026-03-31",
                    "period_end": "2026-03-31",
                },
                {
                    "element": "jpcrp_cor:EquityToAssetRatioSummaryOfBusinessResults",
                    "context_ref": "Prior4YearInstant",
                    "consolidated": "連結",
                    "value": "0.111",
                },
            ]
        )
        rec = tidy_to_financial_record(tidy, "7203", prov())
        assert rec.equity_ratio_pct == pytest.approx(72.5)

    def test_投資CF_は_Investment_綴りで拾う(self) -> None:
        """EDINET の実名は Investing ではなく Investment。"""
        tidy = tidy_frame(
            [
                {
                    "element": "jppfs_cor:NetCashProvidedByUsedInInvestmentActivities",
                    "context_ref": "CurrentYearDuration",
                    "consolidated": "連結",
                    "value": "-2392000000",
                    "period_end": "2026-03-31",
                },
                {
                    "element": "jppfs_cor:NetCashProvidedByUsedInInvestmentActivities",
                    "context_ref": "Prior1YearDuration",
                    "consolidated": "連結",
                    "value": "-1",
                },
            ]
        )
        rec = tidy_to_financial_record(tidy, "7203", prov())
        assert rec.cf_investing == -2392000000.0

    def test_接尾辞なしの要素を優先する(self) -> None:
        """本表の値があるなら「主要な経営指標等の推移」より本表を採る。"""
        tidy = tidy_frame(
            [
                {
                    "element": "tse-ed-t:BasicEarningsPerShare",
                    "context_ref": "CurrentYearDuration",
                    "consolidated": "連結",
                    "value": "37.8",
                    "period_end": "2026-03-31",
                },
                {
                    "element": "jpcrp_cor:BasicEarningsLossPerShareSummaryOfBusinessResults",
                    "context_ref": "CurrentYearDuration",
                    "consolidated": "連結",
                    "value": "999",
                },
            ]
        )
        rec = tidy_to_financial_record(tidy, "7203", prov())
        assert rec.eps == 37.8

    def test_当期が無ければ過去年度で埋めない(self) -> None:
        """Prior しか無いときに 4 年前の値を拾わないこと（§3-1 推定禁止）。"""
        tidy = tidy_frame(
            [
                # レコード自体は成立させる（当期の売上はある）
                {
                    "element": "jppfs_cor:NetSales",
                    "context_ref": "CurrentYearDuration",
                    "consolidated": "連結",
                    "value": "1000",
                    "period_end": "2026-03-31",
                },
                # EPS は前期ぶんしか無い
                {
                    "element": "jpcrp_cor:BasicEarningsLossPerShareSummaryOfBusinessResults",
                    "context_ref": "Prior1YearDuration",
                    "consolidated": "連結",
                    "value": "91",
                },
            ]
        )
        rec = tidy_to_financial_record(tidy, "7203", prov())
        assert rec is not None
        assert rec.net_sales == 1000.0
        assert rec.eps is None


class TestOneAccountingStandardPerRow:
    """同じ期の業績が2つの会計基準で並ぶ書類から、書類の基準の値だけを読む。値はすべて架空。"""

    IFRS_VALUES = {
        "RevenueIFRSSummaryOfBusinessResults": "1000",
        "OperatingProfitLossIFRS": "120",
        "ProfitLossAttributableToOwnersOfParentIFRS": "80",
        "BasicEarningsLossPerShareIFRSSummaryOfBusinessResults": "8.0",
        "EquityToAssetRatioIFRSSummaryOfBusinessResults": "60.0",
        "RateOfReturnOnEquityIFRSSummaryOfBusinessResults": "0.13",
        "RatioOfOwnersEquityToGrossAssetsIFRSSummaryOfBusinessResults": "0.30",
        "CashFlowsFromUsedInInvestingActivitiesIFRSSummaryOfBusinessResults": "-55",
    }
    JAPAN_VALUES = {
        "NetSalesSummaryOfBusinessResults": "990",
        "OrdinaryIncomeLossSummaryOfBusinessResults": "70",
        "ProfitLossAttributableToOwnersOfParentSummaryOfBusinessResults": "-6",
        "BasicEarningsLossPerShareSummaryOfBusinessResults": "-0.6",
        "NetAssetsPerShareSummaryOfBusinessResults": "50.0",
        "RateOfReturnOnEquitySummaryOfBusinessResults": "-0.01",
        "EquityToAssetRatioSummaryOfBusinessResults": "0.25",
        "NetCashProvidedByUsedInInvestingActivitiesSummaryOfBusinessResults": "-50",
    }

    @staticmethod
    def _read(standard, *sets, consolidated="連結", context="CurrentYearDuration", dtype="本決算", units=None):
        rows = [{"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": "2026-09-30"}]
        if standard:
            rows.append({"element": "jpdei_cor:AccountingStandardsDEI", "context_ref": "FilingDateInstant", "value": standard})
        for element, value in {k: v for values in sets for k, v in values.items()}.items():
            unit = (units or {}).get(element)
            rows.append({
                "element": element, "context_ref": context, "consolidated": consolidated, "value": value,
                **({"unit": unit} if unit else {}),
            })
        record = tidy_to_financial_record(tidy_frame(rows), "1000", prov(), disclosure_type=dtype)
        assert record is not None
        return record

    def test_国際基準へ移った年の有報は国際基準の値だけを読む(self):
        record = self._read("IFRS", self.JAPAN_VALUES, self.IFRS_VALUES)
        assert (record.net_sales, record.operating_income, record.net_income) == (1000, 120, 80)
        assert (record.eps, record.bps, record.cf_investing) == (8.0, 60.0, -55)
        assert (record.roe_pct, record.equity_ratio_pct) == (pytest.approx(13), pytest.approx(30))
        assert record.ordinary_income is None  # 国際基準に経常利益は無い

    @pytest.mark.parametrize("missing", [{}, {"RateOfReturnOnEquityIFRSSummaryOfBusinessResults": "－"}])
    def test_国際基準の値が無い項目を日本基準の値で埋めない(self, missing):
        ifrs = {k: v for k, v in self.IFRS_VALUES.items() if not k.startswith("RateOfReturn")} | missing
        record = self._read("IFRS", self.JAPAN_VALUES, ifrs)
        assert record.eps == 8.0
        assert record.roe_pct is None

    @pytest.mark.parametrize("standard", ["Japan GAAP", None])
    def test_日本基準の書類と基準の分からない書類(self, standard):
        record = self._read(standard, self.JAPAN_VALUES, self.IFRS_VALUES)
        # 基準の分かる書類はその基準でそろえる。分からない書類は、これまでの優先順のまま。
        assert (record.net_sales, record.eps, record.ordinary_income) == (
            (990, -0.6, 70) if standard else (1000, -0.6, 70))

    def test_もう一方の基準が並ばない書類は_基準名の無い項目も読む(self):
        # 外貨で決算を作る会社は、円に直した売上高だけを基準名の無い項目で届け出る。
        record = self._read(
            "IFRS", {**self.IFRS_VALUES, "RevenueKeyFinancialData": "150000"},
            units={"RevenueIFRSSummaryOfBusinessResults": "USD"},
        )
        assert (record.net_sales, record.eps) == (150000, 8.0)

    def test_連結財務諸表を作らない国際基準の会社(self):
        values = {
            "RevenueIFRS": "500", "OperatingProfitLossIFRS": "60", "ProfitLossIFRS": "40",
            "BasicEarningsLossPerShareIFRS": "4.0",
            "TotalEquityPerShareIFRSSummaryOfBusinessResults": "30.0",
            "EquityToAssetRatioIFRSKeyFinancialData": "0.7",
            "RateOfReturnOnEquityIFRSSummaryOfBusinessResults2": "0.14",
        }
        japan = {"NetSales": "498", "OperatingIncome": "55", "OrdinaryIncome": "54", "ProfitLoss": "35",
                 "EquityToAssetRatioSummaryOfBusinessResults": "0.8"}
        record = self._read(
            "IFRS", japan, values, consolidated="単体", context="InterimDuration_NonConsolidatedMember", dtype="2Q",
            units={"TotalEquityPerShareIFRSSummaryOfBusinessResults": "JPYPerShares",
                   "EquityToAssetRatioIFRSKeyFinancialData": "pure",
                   "RateOfReturnOnEquityIFRSSummaryOfBusinessResults2": "pure"},
        )
        assert (record.consolidated, record.disclosure_type) == ("単体", "中間")
        assert (record.net_sales, record.operating_income, record.net_income, record.eps) == (500, 60, 40, 4.0)
        assert (record.bps, record.ordinary_income) == (30.0, None)
        assert (record.roe_pct, record.equity_ratio_pct) == (pytest.approx(14), pytest.approx(70))

    def test_連結では非支配株主を含む利益を親会社の利益にしない(self):
        ifrs = {k: v for k, v in self.IFRS_VALUES.items() if not k.startswith("ProfitLoss")}
        assert self._read("IFRS", ifrs, {"ProfitLossIFRS": "90"}).net_income is None

    def test_四半期の国際基準のCFを計算書の本表から読む(self):
        record = self._read("IFRS", {
            "jpigp_cor:RevenueIFRS": "300",
            "jpigp_cor:NetCashProvidedByUsedInOperatingActivitiesIFRS": "20",
            "jpigp_cor:NetCashProvidedByUsedInInvestingActivitiesIFRS": "-15",
            "jpigp_cor:NetCashProvidedByUsedInFinancingActivitiesIFRS": "-3",
        }, context="CurrentYTDDuration", dtype="1Q")
        assert (record.cf_operating, record.cf_investing, record.cf_financing) == (20, -15, -3)


class TestDerivations:
    @pytest.mark.parametrize("context_ref", [
        "CurrentAccumulatedQ1Duration_ConsolidatedMember_ResultMember",
        "CurrentYearDuration_NonConsolidatedMember_ResultMember",
    ])
    def test_actual_flow_period_precedes_fiscal_year_dei(self, context_ref):
        # 四半期累計やREITの実績期末と、DEI/年間配当の年度末が異なる原本の形。
        tidy = tidy_frame([
            {"element": "tse-ed-t:NetSales", "context_ref": context_ref, "period_end": "2026-06-30", "value": "1000"},
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentYearDuration_ConsolidatedMember_ForecastMember", "period_end": "2027-03-31", "value": "4000"},
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentYearDuration_ConsolidatedMember_UpperMember", "period_end": "2027-03-31", "value": "4500"},
            {"element": "tse-ed-t:CashDividendsPerShare", "context_ref": "CurrentYearDuration_AnnualMember_NonConsolidatedMember_ResultMember", "period_end": "2027-03-31", "value": "10"},
            {"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": "2027-03-31"},
            {"element": "tse-ed-t:FiscalYearEnd", "context_ref": "FilingDateInstant", "value": "2027-03-31"},
        ])
        assert derive_fiscal_period_end(tidy) == date(2026, 6, 30)

    def test_period_end_from_dei(self):
        tidy = tidy_frame([
            {"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": "2026-03-31"},
        ])
        assert derive_fiscal_period_end(tidy) == date(2026, 3, 31)

    def test_period_end_fallback_to_context_max(self):
        tidy = tidy_frame([
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentYearDuration", "period_end": "2026-03-31", "value": "1"},
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentYearDuration_Q1", "period_end": "2025-06-30", "value": "1"},
        ])
        assert derive_fiscal_period_end(tidy) == date(2026, 3, 31)

    @pytest.mark.parametrize(
        ("value", "expected"),
        # HY も 2Q に寄せる。「中間」への読み替えは決算期末で行う (TestInterimDisclosureType)
        [("FY", "本決算"), ("1Q", "1Q"), ("2Q", "2Q"), ("3Q", "3Q"), ("HY", "2Q"), ("Q2", "2Q")],
    )
    def test_disclosure_type(self, value, expected):
        tidy = tidy_frame([
            {"element": "tse-ed-t:TypeOfCurrentPeriodDETAIL", "context_ref": "FilingDateInstant", "value": value},
        ])
        assert derive_disclosure_type(tidy) == expected

    def test_disclosure_type_override(self):
        tidy = tidy_frame([
            {"element": "tse-ed-t:NetSales", "context_ref": "CurrentYearDuration", "consolidated": "連結", "value": "1", "period_end": "2026-03-31"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov(), disclosure_type="修正")
        assert record.disclosure_type == "修正"


class TestInterimDisclosureType:
    """半期報告制度 (2024-04): 決算期末が 2024-06-30 以後の第2四半期は「中間」。"""

    @pytest.mark.parametrize(
        ("period_end", "expected"),
        [
            (date(2024, 6, 30), "中間"),  # 2024-04-01 開始 → 半期報告書
            (date(2024, 7, 20), "中間"),  # 20 日締め: 2024-04-21 開始
            (date(2026, 1, 31), "中間"),
            (date(2024, 6, 20), "2Q"),  # 20 日締め: 2024-03-21 開始 → 経過措置で四半期報告書
            (date(2024, 5, 31), "2Q"),
            (date(2023, 9, 30), "2Q"),
        ],
    )
    def test_second_quarter_by_period_end(self, period_end, expected):
        assert normalize_mod.interim_disclosure_type("2Q", period_end) == expected

    @pytest.mark.parametrize("dtype", ["本決算", "1Q", "3Q", "修正", "予想", "中間"])
    def test_other_types_are_unchanged(self, dtype):
        assert normalize_mod.interim_disclosure_type(dtype, date(2025, 9, 30)) == dtype

    @pytest.mark.parametrize(
        ("dei", "period_end", "expected"),
        [
            # 2024 年以後の半期報告書 (160) の DEI は Q2 のことも HY のこともある
            # （ローカルの EDINET 一覧との突合で Q2 4,659 件 / HY 3,052 件）
            ("Q2", "2024-09-30", "中間"),
            ("HY", "2026-01-31", "中間"),
            # 2024 年より前の四半期報告書 (140) にも HY がある（特定事業会社。92 件）
            ("HY", "2023-09-30", "2Q"),
            ("Q2", "2022-07-31", "2Q"),
        ],
    )
    def test_record_follows_the_period_not_the_dei(self, dei, period_end, expected):
        tidy = tidy_frame([
            {"element": "jpdei_cor:TypeOfCurrentPeriodDEI", "context_ref": "FilingDateInstant", "value": dei},
            {"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": period_end},
            {"element": "jppfs_cor:NetSales", "context_ref": "CurrentYTDDuration", "consolidated": "連結", "value": "1", "period_end": period_end},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov())
        assert record.disclosure_type == expected

    def test_explicit_annual_override_is_kept(self):
        tidy = tidy_frame([
            {"element": "jpdei_cor:CurrentPeriodEndDateDEI", "context_ref": "FilingDateInstant", "value": "2025-03-31"},
            {"element": "jppfs_cor:NetSales", "context_ref": "CurrentYearDuration", "consolidated": "連結", "value": "1", "period_end": "2025-03-31"},
        ])
        record = tidy_to_financial_record(tidy, "7203", prov(), disclosure_type="本決算")
        assert record.disclosure_type == "本決算"


class TestExtractDpsHistory:
    ELEMENT = "jpcrp_cor:DividendPaidPerShareSummaryOfBusinessResults"

    def _row(self, context: str, value: str, consolidated: str = "単体") -> dict:
        return {
            "element": self.ELEMENT,
            "context_ref": context,
            "consolidated": consolidated,
            "value": value,
        }

    def test_当期と過去4期を期末から寄せて抽出する(self):
        tidy = tidy_frame([
            self._row("CurrentYearDuration_NonConsolidatedMember", "24"),
            self._row("Prior1YearDuration_NonConsolidatedMember", "22"),
            self._row("Prior2YearDuration_NonConsolidatedMember", "20"),
            self._row("Prior3YearDuration_NonConsolidatedMember", "20"),
            self._row("Prior4YearDuration_NonConsolidatedMember", "18"),
        ])
        history = extract_dps_history(tidy, fiscal_period_end=date(2026, 3, 31))
        assert [(h["fiscal_period_end"].isoformat(), h["value"], h["source_context_kind"]) for h in history] == [
            ("2026-03-31", 24.0, "current"),
            ("2025-03-31", 22.0, "prior_restated"),
            ("2024-03-31", 20.0, "prior_restated"),
            ("2023-03-31", 20.0, "prior_restated"),
            ("2022-03-31", 18.0, "prior_restated"),
        ]

    def test_多値と区分不明と予想は採らない(self):
        tidy = tidy_frame([
            self._row("CurrentYearDuration_NonConsolidatedMember", "24"),
            self._row("CurrentYearDuration_NonConsolidatedMember", "25"),
            self._row("Prior1YearDuration", "22", consolidated=""),
            self._row("Prior2YearDuration_ForecastMember", "99"),
        ])
        assert extract_dps_history(tidy, fiscal_period_end=date(2026, 3, 31)) == []

    def test_2月29日期末は前年を2月28日に寄せる(self):
        tidy = tidy_frame([self._row("Prior1YearDuration_NonConsolidatedMember", "10")])
        history = extract_dps_history(tidy, fiscal_period_end=date(2024, 2, 29))
        assert history[0]["fiscal_period_end"] == date(2023, 2, 28)

    @pytest.mark.parametrize(("end", "expected"), [
        (date(2025, 2, 28), [date(2024, 2, 29), date(2021, 2, 28)]),  # 2月末決算
        (date(2024, 2, 29), [date(2023, 2, 28), date(2020, 2, 29)]),
        (date(2025, 2, 20), [date(2024, 2, 20), date(2021, 2, 20)]),  # 20日締めはそのまま
    ])
    def test_うるう年の2月末決算は29日に寄せる(self, end, expected):
        tidy = tidy_frame([
            self._row("Prior1YearDuration_NonConsolidatedMember", "10"),
            self._row("Prior4YearDuration_NonConsolidatedMember", "7"),
        ])
        history = extract_dps_history(tidy, fiscal_period_end=end)
        assert [h["fiscal_period_end"] for h in history] == expected
