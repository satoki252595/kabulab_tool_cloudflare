"""短信 XBRL の取り込み漏れを D1 だけで調べる（読み取りのみ）。

再取得ジョブ (`tdnet_xbrl_backfill`) と毎日の点検 (`ops_check`) が同じ定義を
使うため、判定をここ 1 箇所に置く。

「未取得」= TDnet 一覧の写し `ir_disclosures` に XBRL 付きの短信としてあるのに、
原本台帳 `jss_raw_files` にも財務の行 `jss_financials` にも書類 ID が無いもの。
`_FORECAST_GAP_SQL` のような「取り込んだ短信の中の欠け」とは違い、取り込み自体が
無かった短信を数える（2026-11-12・13 の決算集中日に約 1,000 件が欠けたまま、
取り込んだ分だけを見る点検では気付けなかった）。
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from datetime import time as clock
from urllib.parse import urlsplit

from ..cloud_store.d1 import D1Store
from ..collectors.tdnet_yanoshin import (
    DOC_TYPE_TANSHIN,
    classify_title,
    direct_document_url,
    doc_id_from_document_url,
    normalize_company_code,
)
from ..models import JST, Source

DATATYPE = "tdnet_xbrl"
# 再取得と点検が見る期間。TDnet の開示は四半期ごとに集中するので、前の集中日から
# 次の集中日までに必ず何度も再試行できる長さにする。
LOOKBACK_DAYS = 45
_PAGE = 2000

_COMPANY_CODE_RE = re.compile(r"[0-9A-Z]{5}")
_ZIP_NAME_RE = re.compile(r"\d{18}\.zip")

_CANDIDATE_SQL = (
    "SELECT id, company_code, title, pubdate, document_url, xbrl_url FROM ir_disclosures"
    " WHERE pubdate >= ? AND pubdate < ?"
    " AND xbrl_url IS NOT NULL AND xbrl_url <> '' AND title LIKE '%短信%'"
    " AND id > ? ORDER BY id LIMIT ?"
)
_LEDGER_SQL = (
    "SELECT sha256, doc_id, scope, data_date FROM jss_raw_files"
    f" WHERE source = '{Source.TDNET.value}' AND datatype = '{DATATYPE}'"
    " AND data_date >= ? AND data_date <= ?"
    " AND sha256 > ? ORDER BY sha256 LIMIT ?"
)
_FINANCIAL_SQL = (
    "SELECT DISTINCT doc_id FROM jss_financials"
    f" WHERE source = '{Source.TDNET.value}'"
    " AND disclosed_at >= ? AND disclosed_at < ?"
    " AND doc_id > ? ORDER BY doc_id LIMIT ?"
)


@dataclass(frozen=True)
class TanshinXbrl:
    """XBRL 付きの短信 1 件（`ir_disclosures` の 1 行）。"""

    doc_id: str
    company_code: str  # TDnet の 5 文字コード（取得 URL に使う）
    code: str  # 4 文字の銘柄コード
    title: str
    disclosed_at: datetime
    source_url: str
    xbrl_name: str  # XBRL ZIP のファイル名

    @property
    def disclosed_date(self) -> date:
        return self.disclosed_at.date()


@dataclass(frozen=True)
class TanshinXbrlGap:
    listed: int  # 期間内の XBRL 付き短信
    missing: tuple[TanshinXbrl, ...]  # 新しい開示から順
    unusable: tuple[str, ...]  # 取得先を特定できない行（tdnet の id と理由）


def _day_start(day: date) -> int:
    return int(datetime.combine(day, clock.min, tzinfo=JST).timestamp())


def _paged(store: D1Store, sql: str, params: list, *, key: str, first: object) -> Iterable[dict]:
    last = first
    while True:
        rows = store.query(sql, [*params, last, _PAGE])
        yield from rows
        if len(rows) < _PAGE:
            return
        last = rows[-1][key]


def parse_listed(row: dict) -> TanshinXbrl:
    """`ir_disclosures` の 1 行を読む。取得先を特定できない行は ValueError。"""
    company_code = str(row["company_code"])
    code = normalize_company_code(company_code)
    if not _COMPANY_CODE_RE.fullmatch(company_code) or code is None:
        raise ValueError(f"銘柄コードを特定できない: {company_code!r}")
    doc_id = doc_id_from_document_url(row["document_url"])
    if doc_id is None:
        raise ValueError("書類 URL から書類 ID を取れない")
    name = urlsplit(direct_document_url(str(row["xbrl_url"]))).path.rsplit("/", 1)[-1]
    if not _ZIP_NAME_RE.fullmatch(name):
        raise ValueError("XBRL のファイル名が想定外の形")
    pubdate = row["pubdate"]
    if type(pubdate) is not int:
        raise ValueError("開示時刻が整数でない")
    return TanshinXbrl(
        doc_id=doc_id,
        company_code=company_code,
        code=code,
        title=str(row["title"]),
        disclosed_at=datetime.fromtimestamp(pubdate, tz=JST),
        source_url=direct_document_url(str(row["document_url"])),
        xbrl_name=name,
    )


def select_missing(
    listed: Iterable[TanshinXbrl], *, held: set[str], unnamed: Counter[tuple[str, str]]
) -> list[TanshinXbrl]:
    """原本も財務の行も無い短信を、新しい開示から順に返す。

    `unnamed` は書類 ID が空の台帳行の件数（銘柄コード・開示日ごと）。2026-09-10
    までの収集は書類 ID を台帳へ渡していなかった。同じ銘柄・同じ日の短信が
    その件数以内なら全て保管済みとみなす。足りないときは、どれが保管済みかを
    決められないので全て対象に残す（保存は SHA256 で重複を避けるため、保管済みの
    分は取り直しても増えず、台帳の書類 ID が埋まる）。
    """
    groups: dict[tuple[str, str], list[TanshinXbrl]] = defaultdict(list)
    for item in listed:
        if item.doc_id not in held:
            groups[(item.code, item.disclosed_date.isoformat())].append(item)
    missing = [
        item
        for key, items in groups.items()
        if unnamed[key] < len(items)
        for item in items
    ]
    return sorted(missing, key=lambda item: (item.disclosed_at, item.doc_id), reverse=True)


def load_gap(store: D1Store, since: date, until: date) -> TanshinXbrlGap:
    """開示日が since〜until（両端を含む JST 日付）の未取得の短信を調べる。"""
    if since > until:
        raise ValueError(f"期間が逆です: {since} > {until}")
    epochs = [_day_start(since), _day_start(until + timedelta(days=1))]
    listed: list[TanshinXbrl] = []
    unusable: list[str] = []
    for row in _paged(store, _CANDIDATE_SQL, epochs, key="id", first=0):
        if classify_title(str(row["title"])) != DOC_TYPE_TANSHIN:
            continue
        try:
            listed.append(parse_listed(row))
        except ValueError as exc:
            unusable.append(f"id={row['id']}: {exc}")
    held: set[str] = set()
    unnamed: Counter[tuple[str, str]] = Counter()
    dates = [since.isoformat(), until.isoformat()]
    for row in _paged(store, _LEDGER_SQL, dates, key="sha256", first=""):
        if row["doc_id"]:
            held.add(row["doc_id"])
        else:
            unnamed[(row["scope"], row["data_date"])] += 1
    held.update(
        row["doc_id"]
        for row in _paged(store, _FINANCIAL_SQL, epochs, key="doc_id", first="")
    )
    return TanshinXbrlGap(
        listed=len(listed) + len(unusable),
        missing=tuple(select_missing(listed, held=held, unnamed=unnamed)),
        unusable=tuple(unusable),
    )


__all__ = ["LOOKBACK_DAYS", "TanshinXbrl", "TanshinXbrlGap", "load_gap", "parse_listed", "select_missing"]
