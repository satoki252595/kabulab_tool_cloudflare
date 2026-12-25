"""有報・半期報告書と短信が同じ行へ書くとき、どちらの書類の値が残るか。

以前は開示日時だけで比べていた。有報と同じ日の数時間後や、何か月もあとに訂正短信が出ると、
有報の値の入った行が短信の値に置き換わり、公開面からその期の売上高が消えた。逆に、短信の行が
有報の値に替わっても短信の印が残り、やはり公開面に出なかった。
Notion ③・D1・ローカル PG が、届いた順番によらず同じ書類の値を残すことを固定する。数値は合成値。
"""

from __future__ import annotations

from datetime import datetime, timedelta
from itertools import permutations

import pytest

from test_cloud_financials import FakeStore, _write
from test_local_store import _fin, _FinancialsDb
from test_notion_create_race import FakeNotion, net_sales_of, select_of, settings

from jp_stock_pipeline.licensing import source_license
from jp_stock_pipeline.models import JST, Source
from jp_stock_pipeline.notion import schema as S
from jp_stock_pipeline.notion import upsert

FILED_AT = datetime(2026, 6, 25, 15, 0, tzinfo=JST)


def _document(source: Source, hours: int, net_sales: float):
    return _fin(
        source=source, license_tag=source_license(source),
        disclosed_at=FILED_AT + timedelta(hours=hours), net_sales=net_sales,
    )


SUMMARY = _document(Source.TDNET, -1000, 1.0)
FILED = _document(Source.EDINET, 0, 2.0)
SUMMARY_CORRECTION = _document(Source.TDNET, 3, 3.0)
FILED_CORRECTION = _document(Source.EDINET, 100, 4.0)


def _d1(records) -> tuple:
    store = FakeStore()
    for record in records:
        _write(store, record)
    (row,) = store.fin_rows()
    return row["net_sales"], row["source"], row["license_tag"]


def _postgres(records) -> tuple:
    db = _FinancialsDb()
    for record in records:
        db.write(record)
    row = db.row()
    return row["net_sales"], row["source"], row["license_tag"]


def _notion(records) -> tuple:
    fake = FakeNotion()
    for record in records:
        upsert.upsert_financial_summary(fake, settings(), record)
    (page,) = fake.active("db-fin")
    return net_sales_of(page), select_of(page, S.PROP_SOURCE), select_of(page, S.PROP_LICENSE_TAG)


@pytest.mark.parametrize("store", [_d1, _postgres, _notion])
@pytest.mark.parametrize(("documents", "kept"), [
    ((SUMMARY, FILED), FILED),
    ((FILED, SUMMARY_CORRECTION), FILED),
    ((SUMMARY, FILED, SUMMARY_CORRECTION), FILED),
    ((SUMMARY, FILED, SUMMARY_CORRECTION, FILED_CORRECTION), FILED_CORRECTION),
    ((SUMMARY, SUMMARY_CORRECTION), SUMMARY_CORRECTION),
    ((FILED, FILED_CORRECTION), FILED_CORRECTION),
])
def test_the_same_document_is_kept_in_any_order(store, documents, kept) -> None:
    expected = (kept.net_sales, kept.provenance.source.value, kept.provenance.license_tag.value)
    assert {store(order) for order in permutations(documents)} == {expected}
