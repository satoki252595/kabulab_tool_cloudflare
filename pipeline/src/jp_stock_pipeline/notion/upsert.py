"""Record dataclass → Notion プロパティ payload 構築と冪等 upsert (DESIGN.md §8.1-6)。

不変条件:
- None の値は**明示的な空値**として payload に含める（{"number": None} 等）。
  これにより update 時に前回値が残存せず、行は常に最新レコードの完全な姿になる
  （§3-1 欠損は欠損として表示 / §3-3 行の来歴と値が常に同一ソース由来 /
  §2.2 ライセンスタグと値の不整合＝personal-only 汚染の防止）
- 行は「単一ソースのスナップショット」を表す完全置換セマンティクス。
  別ソースが同一キー行を更新する場合は値・来歴・タグがまとめて置き換わる
- 全行に Provenance (ソース/ライセンスタグ/データ基準日/取得日時/原本relation/
  データ品質) を設定する (§3-3, §6.3)
- upsert は冪等: キー検索 → update or create (§8.1-6)
  キー = 銘柄コード(①) / 銘柄コード×決算期末×開示種別(③) / docID(④)
- 原本 page_id が dry-run 合成ID ("dry-run-" 始まり) の場合は relation を設定せず
  スキップする (本番DBへテストデータ・無効IDを書かない §3-6)

プロパティ名は schema.py の定数を唯一の正として import する。
"""

from __future__ import annotations

import logging
import hashlib
import io
import json
import math
import re
import unicodedata
import zipfile
from collections.abc import Callable, Iterable
from dataclasses import dataclass, replace
from datetime import date, datetime, timedelta
from uuid import UUID

from ..config import Settings
from ..contracts.stock_code import parse_stock_code
from ..models import (
    JST,
    DataQuality,
    DisclosureRecord,
    FinancialSummaryRecord,
    Provenance,
    StockMasterRecord,
    Source,
    now_jst,
)

from . import schema as S
from .client import NotionClient
from .saved_edinet import _active, _text

logger = logging.getLogger(__name__)


class FinancialRelationHold(ValueError):
    """原本で主体・期間を証明できない。数値や別主体で補わず空欄を保持する。"""

# dry-run 合成IDの接頭辞 (client.py の _record() が生成する)
DRY_RUN_ID_PREFIX = "dry-run-"

# Notion rich_text 1要素の上限は2000文字
_TEXT_LIMIT = 2000
_FILE_NAME_LIMIT = 100


# ---------------------------------------------------------------------------
# プロパティ値 payload ビルダー (file_upload.py からも import される)
# ---------------------------------------------------------------------------


def _clip(value: str) -> str:
    """rich_text 上限超過時の切り詰め (値の改変ではなく表示上の制約 §6.1)。"""
    if len(value) <= _TEXT_LIMIT:
        return value
    return value[: _TEXT_LIMIT - 10] + "…(省略)"


def title_prop(value: str) -> dict:
    return {"title": [{"type": "text", "text": {"content": _clip(str(value))}}]}


def text_prop(value: str | None) -> dict:
    """None は空 rich_text（update 時に前回値をクリアする §3-1）。"""
    if value is None:
        return {"rich_text": []}
    return {"rich_text": [{"type": "text", "text": {"content": _clip(str(value))}}]}


def number_prop(value: float | int | None) -> dict:
    return {"number": value}


def select_prop(value: str | None) -> dict:
    return {"select": {"name": str(value)} if value is not None else None}


def date_prop(value: date | datetime | None) -> dict:
    return {"date": {"start": value.isoformat()} if value is not None else None}


def url_prop(value: str | None) -> dict:
    return {"url": str(value) if value is not None and value != "" else None}


def checkbox_prop(value: bool) -> dict:
    return {"checkbox": bool(value)}


def relation_prop(page_ids: Iterable[str]) -> dict:
    return {"relation": [{"id": pid} for pid in page_ids]}


def validate_file_name(name: str) -> str:
    """添付名は短縮しない。TSと同じ保守的UTF-16上限で、HTTP前に拒否する。"""
    if len(name.encode("utf-16-le")) // 2 > _FILE_NAME_LIMIT:
        raise ValueError("Notion file attachment name exceeds 100 UTF-16 code units")
    return name


def files_prop(uploads: Iterable[tuple[str, str]]) -> dict:
    """File Upload API でアップロード済みの (file_upload_id, ファイル名) を添付する。"""
    return {
        "files": [
            {"type": "file_upload", "file_upload": {"id": fid}, "name": validate_file_name(name)}
            for fid, name in uploads
        ]
    }


def real_page_id(page_id: str | None) -> str | None:
    """dry-run 合成IDなら None を返す (本番relationに無効IDを書かない)。"""
    if page_id and not page_id.startswith(DRY_RUN_ID_PREFIX):
        return page_id
    return None


def _set(props: dict, name: str, builder, value) -> None:
    """None も明示的な空値として送信する (update 時の前回値残存防止 §3-1/§2.2)。"""
    props[name] = builder(value)


# ---------------------------------------------------------------------------
# Provenance → 共通プロパティ (§6.3)
# ---------------------------------------------------------------------------


def provenance_properties(
    prov: Provenance, *, include_raw_relation: bool = True, include_quality: bool = True
) -> dict:
    """共通プロパティ payload。⑤向けには raw relation / 品質を含めない (§6.3)。

    原本 page_id が dry-run 合成IDの場合は relation を設定せずスキップする。
    """
    props: dict = {
        S.PROP_SOURCE: select_prop(prov.source.value),
        S.PROP_LICENSE_TAG: select_prop(prov.license_tag.value),
        S.PROP_FETCHED_AT: date_prop(prov.fetched_at),
    }
    _set(props, S.PROP_DATA_DATE, date_prop, prov.data_date)
    if include_quality:
        props[S.PROP_QUALITY] = select_prop(prov.quality.value)
    if include_raw_relation:
        raw_id = real_page_id(prov.raw_page_id)
        if raw_id:
            props[S.PROP_RAW_RELATION] = relation_prop([raw_id])
    return props


# ---------------------------------------------------------------------------
# Record → プロパティ payload (§6.4)
# ---------------------------------------------------------------------------


def stock_master_properties(
    record: StockMasterRecord, *, include_lifecycle: bool = True
) -> dict:
    """① 銘柄マスタ。None 項目は明示的な空値で送信し前回値をクリア (§3-1 完全置換)。

    include_lifecycle=False のとき 状態 を payload に含めない。これは
    「開示イベント (apply_disclosure_lifecycle) が所有する」フィールドであり、月次の
    codelist 同期 (master_sync) が上書き・消去してはならない (§ Phase3 二重所有の回避)。
    名称/業種/EDINETコード/listed は codelist 所有なので常に完全置換する。
    現行履歴DB ID / 履歴シャード番号 / 履歴行数（本番DBに残る廃止済み列）は
    この payload に含めない（月次同期で既存値を消さない）。

    `市場区分` / `上場日` / `上場廃止日` の書込は 2026-09-25 に廃止した
    (本番 Notion 実測で全行空。書込元の `record.market` は常に None、
    上場日/上場廃止日は開示イベントが一度も発火せず空のまま)。
    """
    props = {
        S.MASTER_PROP_NAME: title_prop(record.name),
        S.MASTER_PROP_CODE: text_prop(record.code),
        S.MASTER_PROP_LISTED: checkbox_prop(record.listed),
        S.MASTER_PROP_LAST_UPDATED: date_prop(record.provenance.fetched_at),
        **provenance_properties(record.provenance),
    }
    _set(props, S.MASTER_PROP_SECTOR33, select_prop, record.sector33)
    _set(props, S.MASTER_PROP_EDINET_CODE, text_prop, record.edinet_code)
    if include_lifecycle:
        _set(props, S.MASTER_PROP_STATUS, select_prop, record.status)
    return props


# FinancialSummaryRecord のフィールド名 → ③ プロパティ名 (number)
_FIN_FIELD_TO_PROP: dict[str, str] = {
    "net_sales": S.FIN_PROP_NET_SALES,
    "operating_income": S.FIN_PROP_OPERATING_INCOME,
    "ordinary_income": S.FIN_PROP_ORDINARY_INCOME,
    "net_income": S.FIN_PROP_NET_INCOME,
    "eps": S.FIN_PROP_EPS,
    "bps": S.FIN_PROP_BPS,
    "roe_pct": S.FIN_PROP_ROE,
    "roa_pct": S.FIN_PROP_ROA,
    "equity_ratio_pct": S.FIN_PROP_EQUITY_RATIO,
    "cf_operating": S.FIN_PROP_CF_OPERATING,
    "cf_investing": S.FIN_PROP_CF_INVESTING,
    "cf_financing": S.FIN_PROP_CF_FINANCING,
    "dps_actual": S.FIN_PROP_DPS_ACTUAL,
    "dps_forecast": S.FIN_PROP_DPS_FORECAST,
    "forecast_net_sales": S.FIN_PROP_FC_NET_SALES,
    "forecast_operating_income": S.FIN_PROP_FC_OPERATING_INCOME,
    "forecast_ordinary_income": S.FIN_PROP_FC_ORDINARY_INCOME,
    "forecast_net_income": S.FIN_PROP_FC_NET_INCOME,
    "forecast_eps": S.FIN_PROP_FC_EPS,
}


def financial_summary_title(record: FinancialSummaryRecord) -> str:
    """③ タイトル規則 (§6.4 例: 7203 2026/03期 本決算)。"""
    pe = record.fiscal_period_end
    return f"{record.code} {pe.year}/{pe.month:02d}期 {record.disclosure_type}"


def financial_summary_properties(
    record: FinancialSummaryRecord, master_page_id: str | None = None
) -> dict:
    """③ 財務サマリ。None 項目は明示的な空値で送信し前回値をクリア (§3-1 完全置換)。"""
    props = {
        S.FIN_PROP_TITLE: title_prop(financial_summary_title(record)),
        S.FIN_PROP_CODE: text_prop(record.code),
        S.FIN_PROP_PERIOD_END: date_prop(record.fiscal_period_end),
        S.FIN_PROP_DISCLOSURE_TYPE: select_prop(record.disclosure_type),
        **provenance_properties(record.provenance),
    }
    _set(props, S.FIN_PROP_CONSOLIDATED, select_prop, record.consolidated)
    _set(props, S.FIN_PROP_STANDARD, select_prop, record.accounting_standard)
    for field_name, prop_name in _FIN_FIELD_TO_PROP.items():
        _set(props, prop_name, number_prop, getattr(record, field_name))
    _set(props, S.FIN_PROP_DISCLOSED_AT, date_prop, record.disclosed_at)
    master_id = real_page_id(master_page_id)
    if master_id:
        props[S.PROP_MASTER_RELATION] = relation_prop([master_id])
    return props


def disclosure_properties(
    record: DisclosureRecord, master_page_id: str | None = None
) -> dict:
    """④ 開示書類。None 項目は明示的な空値で送信し前回値をクリア (§3-1 完全置換)。"""
    props = {
        S.DISC_PROP_TITLE: title_prop(record.title),
        S.DISC_PROP_DISCLOSED_AT: date_prop(record.disclosed_at),
        S.DISC_PROP_DOC_TYPE: select_prop(record.doc_type),
        S.DISC_PROP_DOC_ID: text_prop(record.doc_id),
        S.DISC_PROP_HAS_XBRL: checkbox_prop(record.has_xbrl),
        **provenance_properties(record.provenance),
    }
    _set(props, S.DISC_PROP_CODE, text_prop, record.code)
    _set(props, S.DISC_PROP_URL, url_prop, record.source_url)
    _set(props, S.DISC_PROP_SPLIT_RATIO, text_prop, record.split_ratio)
    _set(props, S.DISC_PROP_SPLIT_FACTOR, number_prop, record.split_factor)
    _set(props, S.DISC_PROP_EFFECTIVE_DATE, date_prop, record.effective_date)
    master_id = real_page_id(master_page_id)
    if master_id:
        props[S.PROP_MASTER_RELATION] = relation_prop([master_id])
    return props


# ---------------------------------------------------------------------------
# キー filter (§8.1-6 冪等キー)
# ---------------------------------------------------------------------------


def stock_master_filter(code: str) -> dict:
    """① キー = 銘柄コード (rich_text equals)。"""
    return {"property": S.MASTER_PROP_CODE, "rich_text": {"equals": code}}


# ③ の旧開示種別。書き込み前のキー検索で、ラベル変更前の行も拾うために使う。
# 決算期末 >= 2024-06-30 の第2四半期は、以前は「2Q」で書いていた
# (transform/normalize.interim_disclosure_type)。既存行の移行 (2026-09 実施済み)
# より先にラベル変更が本番に出ても、書き手が旧行を採用して「中間」へ書き直すので、
# 同じ期が 2 行に割れない。
# 期末 >= 2024-06-30 の「2Q」は新しいコードでは作られないので、移行後も害は無い。
# normalize を import しないのは、upsert を pandas に依存させないため。
LEGACY_DISCLOSURE_TYPES: dict[str, tuple[str, ...]] = {"中間": ("2Q",)}


def _select_equals(prop: str, value: str) -> dict:
    return {"property": prop, "select": {"equals": value}}


def _consolidated_condition(consolidated: str | None) -> dict:
    """連結単体の条件。判定できなかったレコード (None) は「空」の行をキーにする。"""
    if consolidated:
        return _select_equals(S.FIN_PROP_CONSOLIDATED, consolidated)
    return {"property": S.FIN_PROP_CONSOLIDATED, "select": {"is_empty": True}}


def financial_summary_filter(
    code: str, fiscal_period_end: date, disclosure_type: str, consolidated: str | None
) -> dict:
    """③ 複合キー = 銘柄コード×決算期末×開示種別×連結単体 の and フィルタ。

    連結単体をキーに含めるのは、同じ期末・同じ開示種別の連結と単体を後勝ちで
    潰さないため（D1 `jss_financials` は PR #39 で PK に足した）。判定できなかった
    レコード (None) は「連結単体が空」の行をキーにする。D1 の '不明' に当たるが、
    Notion の select に選択肢を増やさず空で表す。
    """
    return {
        "and": [
            {"property": S.FIN_PROP_CODE, "rich_text": {"equals": code}},
            {"property": S.FIN_PROP_PERIOD_END, "date": {"equals": fiscal_period_end.isoformat()}},
            _select_equals(S.FIN_PROP_DISCLOSURE_TYPE, disclosure_type),
            _consolidated_condition(consolidated),
        ]
    }


def financial_summary_lookup_filter(
    code: str, fiscal_period_end: date, disclosure_type: str, consolidated: str | None
) -> dict:
    """③ の書き込み前のキー検索。正確なキーの行と、採用してよい旧キーの行を 1 回で引く。

    旧キーの行は 2 種類ある:
    - 連結単体が空の行: キーに連結単体が無かった頃の行。判定できたレコードが採用する。
    - 旧開示種別の行: LEGACY_DISCLOSURE_TYPES（「中間」に対する「2Q」）。
    どれに書くかは pick_financial_page が決める。リクエストは従来どおり 1 回で済む
    （Notion の複合フィルタは and → or → 条件 の 2 段までネストできる）。

    採用しなかった案: 正確なキーで検索して無ければ旧キーで再検索する。作成のたびに
    リクエストが 1 回増えるので採らない。
    """
    types = (disclosure_type, *LEGACY_DISCLOSURE_TYPES.get(disclosure_type, ()))
    if len(types) == 1:
        type_condition = _select_equals(S.FIN_PROP_DISCLOSURE_TYPE, disclosure_type)
    else:
        type_condition = {
            "or": [_select_equals(S.FIN_PROP_DISCLOSURE_TYPE, t) for t in types]
        }
    if consolidated:
        consolidated_condition = {
            "or": [_consolidated_condition(consolidated), _consolidated_condition(None)]
        }
    else:
        consolidated_condition = _consolidated_condition(None)
    return {
        "and": [
            {"property": S.FIN_PROP_CODE, "rich_text": {"equals": code}},
            {"property": S.FIN_PROP_PERIOD_END, "date": {"equals": fiscal_period_end.isoformat()}},
            type_condition,
            consolidated_condition,
        ]
    }


def disclosure_filter(doc_id: str) -> dict:
    """④ キー = 書類管理番号 (docID)。"""
    return {"property": S.DISC_PROP_DOC_ID, "rich_text": {"equals": doc_id}}


# ---------------------------------------------------------------------------
# 冪等 upsert (§8.1-6: キー検索 → update or create)
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# 同じキーの重複ページの扱い (#13)
#
# Notion の DB には一意制約が無い。別プロセスが同時に「未存在」を読むと、それぞれが
# create して同じキーのページが 2 つできる（Actions の concurrency はジョブ別で、
# edinet_daily と tdnet_hourly は ③ のキーを共有する。手動 CLI や別ホストも排他しない）。
# 共有ロック（concurrency group の共有）は採らない: GitHub は同じ group の保留中の
# 実行を後から来た実行で取り消すので、1 日 1 回の edinet_daily が毎時の tdnet_hourly に
# 取り消されうる。
#
# 代わりに次の 2 つで「重複ができても 1 つに収束する」ようにする。
# 1. 正のページを決め打つ: キー検索は created_time 昇順で取り、最古を正とする。
#    Notion の created_time は分単位に丸められるので、同じ時刻なら page id の辞書順で
#    最小のものを正とする。すべての書き手が同じ規則で選ぶので、既に重複があっても
#    更新先が書き手ごとに割れない。
# 2. 作成直後に 1 回だけ再確認する: 自分が create したときだけ同じキーで再検索し、
#    自分より正しいページがあれば、内容をそちらへ書き直してから自分が作ったページだけを
#    archive する（復元可能）。呼び出し前から存在したページは archive しない。
#    書き直しや archive に失敗しても例外にしない（重複が残るだけで、データは失わない）。
# ---------------------------------------------------------------------------

# キー検索の並び順。最古のページを先頭に置く。
KEY_QUERY_SORTS: list[dict] = [{"timestamp": "created_time", "direction": "ascending"}]
# キー検索 1 回で取る件数。同じ分に作られた重複を並べて page id で決め打つために
# 複数件取る（リクエスト回数は 1 回のまま。重複が無ければ返るのは 1 件）。
KEY_QUERY_PAGE_SIZE = 10


@dataclass(frozen=True)
class UpsertOutcome:
    """_upsert_outcome の結果。重複の収束に関する情報を呼び出し側とテストへ返す (#13)。"""

    page_id: str  # 以後使う page_id（正のページ）
    created: bool = False  # この呼び出しで create したか
    created_page_id: str | None = None  # create したページ（archive されていても入る）
    duplicate_found: bool = False  # 自分より正しい同じキーのページが見つかった
    rewritten: bool = False  # 正のページへ内容を書き直した
    archived: bool = False  # 自分が作ったページを archive した
    warning: str | None = None  # 収束できなかった理由（重複が残っている）


def _page_order_key(page: dict) -> tuple[str, str] | None:
    """正のページを決める並びのキー (created_time, 正規化した page id)。

    created_time を持たない（テストダブル等）なら None。Notion は常に返す。
    created_time は Notion が同じ書式 (ISO 8601, UTC) で返すので文字列で比べられる。
    """
    created = page.get("created_time")
    page_id = page.get("id")
    if not created or not page_id:
        return None
    return (str(created), _normalize_page_id(page_id))


def _normalize_page_id(page_id: str) -> str:
    return str(page_id).replace("-", "").lower()


def _is_older(page: dict, other: dict) -> bool:
    """page が other より正しい（古い）か。どちらかに並びのキーが無ければ True。

    キーが無いときに True を返すのは、事前マップで従来どおり「後から来た行」を
    採るため（created_time を返さないテストダブルでの挙動を変えない）。
    """
    page_key = _page_order_key(page)
    other_key = _page_order_key(other)
    if page_key is None or other_key is None:
        return True
    return page_key < other_key


def oldest_page(pages: list[dict]) -> dict | None:
    """同じキーのページ群から正のページ（最古。同じ時刻なら page id が最小）を選ぶ。

    どれかが created_time を持たなければ並びを判断できないので先頭を返す
    （クエリは created_time 昇順で頼んでいるので、先頭が最古の候補）。
    """
    if not pages:
        return None
    keys = [_page_order_key(page) for page in pages]
    if any(key is None for key in keys):
        return pages[0]
    best = min(range(len(pages)), key=lambda i: keys[i])
    return pages[best]


def _oldest_page_ids(pages: Iterable[dict], key_of) -> dict[str, str]:
    """ページ配列から {キー: 正のページの page_id} を組み立てる（事前マップ用）。

    同じキーのページが複数あれば、キー検索と同じ規則（最古）で 1 つに決める。
    事前マップと per-record 検索で更新先が食い違わないようにするため (#13)。
    """
    chosen: dict[str, dict] = {}
    for page in pages:
        key = key_of(page)
        if not key:
            continue
        current = chosen.get(key)
        if current is None or _is_older(page, current):
            chosen[key] = page
    return {key: page["id"] for key, page in chosen.items()}


def _query_key(client: NotionClient, db_id: str, flt: dict) -> list[dict]:
    return client.query_database(
        db_id, filter=flt, sorts=KEY_QUERY_SORTS,
        page_size=KEY_QUERY_PAGE_SIZE, max_pages=1,
    )


def _find_page_full(client: NotionClient, db_id: str, flt: dict) -> dict | None:
    """キー検索で正のページ全体（properties込み）を返す。

    _find_page は id だけを返す。更新前に既存プロパティを読んで比較したい場合
    （#14: 開示日時ガード等）はこちらを使う。
    同じキーのページが複数あれば最古を返す (#13。全書き手が同じページを更新する)。
    """
    return oldest_page(_query_key(client, db_id, flt))


def _find_page(client: NotionClient, db_id: str, flt: dict) -> str | None:
    page = _find_page_full(client, db_id, flt)
    return page["id"] if page else None


def _read_date_prop(page: dict, prop_name: str) -> datetime | None:
    """page から date 型プロパティを datetime で読む。無ければ None。"""
    prop = page.get("properties", {}).get(prop_name) or {}
    date_obj = prop.get("date")
    if not date_obj or not date_obj.get("start"):
        return None
    try:
        return datetime.fromisoformat(date_obj["start"])
    except ValueError:
        return None


def _upsert(
    client: NotionClient,
    db_id: str,
    flt: dict,
    props: dict,
    *,
    existing_page_id: str | None = None,
    page_resolved: bool = False,
    rewrite_allowed: Callable[[dict], bool] | None = None,
) -> str:
    """キー検索 → update or create で冪等に書く (§8.1-6)。

    page_resolved=True のとき existing_page_id を正として per-record の検索クエリを
    省く（全銘柄ループでの 1req/銘柄 を削減 §8.3。事前に DB 全行マップを一括取得して
    渡す運用）。事前マップは **all-or-nothing** で渡すこと: 部分マップを True で渡すと
    未収録キーが create され重複行になる（§8.1-6 冪等性違反）。マップ取得に失敗した
    ときは caller が書込前に停止する。prefetchを使わない呼出しは通常のキー検索を行う。
    existing_page_id のUPDATE失敗は権限喪失と削除を区別できないため伝播し、
    新規作成へ切り替えない。確定検索/完全mapで不存在と分かったNoneだけcreateする。

    create したときだけ、同じキーで 1 回再検索して重複を収束させる
    (#13, converge_created_page)。update の経路では追加の問い合わせをしない。
    rewrite_allowed は収束時に正のページへ書き直してよいかの判定（③の開示日時ガード）。
    """
    return _upsert_outcome(
        client, db_id, flt, props,
        existing_page_id=existing_page_id, page_resolved=page_resolved,
        rewrite_allowed=rewrite_allowed,
    ).page_id


def _upsert_outcome(
    client: NotionClient,
    db_id: str,
    flt: dict,
    props: dict,
    *,
    existing_page_id: str | None = None,
    page_resolved: bool = False,
    rewrite_allowed: Callable[[dict], bool] | None = None,
) -> UpsertOutcome:
    """_upsert の本体。重複の収束結果まで返す。"""
    page_id = existing_page_id if page_resolved else _find_page(client, db_id, flt)
    if page_id:
        client.update_page(page_id, props)
        return UpsertOutcome(page_id=page_id)
    created = client.create_page(parent={"database_id": db_id}, properties=props)
    return converge_created_page(
        client, db_id, flt, created,
        rewrite_props=props, rewrite_allowed=rewrite_allowed,
    )


def converge_created_page(
    client: NotionClient,
    db_id: str,
    flt: dict,
    created: dict,
    *,
    rewrite_props: dict | None,
    rewrite_allowed: Callable[[dict], bool] | None = None,
) -> UpsertOutcome:
    """create した直後に同じキーで 1 回だけ再検索し、重複を 1 つに収束させる (#13)。

    - 自分が正（最古。同じ時刻なら page id が最小）なら何もしない。自分より新しい
      重複があっても触らない（それを作った書き手が自分で archive する）。
    - 自分より正しいページがあれば、rewrite_props をそのページへ update で書き直し、
      **この呼び出しで作ったページだけ**を archive する（復元可能）。呼び出し前から
      あったページや、他の書き手が作ったページは archive しない。
      rewrite_allowed が False を返したら書き直さない（③: 正のページの方が新しい開示）。
      rewrite_props=None なら書き直さず archive だけする（⑤: 内容が同じと分かっている）。
    - 書き直しに失敗したら archive しない（自分のページに値が残る）。archive に失敗
      したら正のページを返す。どちらも例外にせず警告ログと warning で知らせる。
    - dry-run 合成ID は何も書いていないので確認しない（追加の問い合わせもしない）。

    同時に 2 つの書き手が作ったとき、両方が互いを見れば同じ規則で同じ正を選ぶので、
    archive されるのは正でない側だけになる。
    """
    created_id = created["id"]
    base = UpsertOutcome(page_id=created_id, created=True, created_page_id=created_id)
    if real_page_id(created_id) is None:
        return base
    try:
        results = _query_key(client, db_id, flt)
    except Exception as exc:  # noqa: BLE001 - 確認できないだけ。書き込み自体は成功している
        return _converge_warning(base, f"作成直後の再確認に失敗（重複の有無は未確認）: {exc}")

    own_norm = _normalize_page_id(created_id)
    own = next(
        (page for page in results if _normalize_page_id(page.get("id", "")) == own_norm),
        created,
    )
    others = [page for page in results if _normalize_page_id(page.get("id", "")) != own_norm]
    if not others:
        return base
    pool = [own, *others]
    if any(_page_order_key(page) is None for page in pool):
        return _converge_warning(
            base, "作成直後の再確認: created_time が無く正のページを決められない"
        )
    canonical = oldest_page(pool)
    if canonical is own:
        logger.info(
            "同じキーの新しいページがある（作った側が収束させる）: db=%s 正=%s 他=%s",
            db_id, created_id, [page["id"] for page in others],
        )
        return base

    canonical_id = canonical["id"]
    rewritten = False
    if rewrite_props is not None and (rewrite_allowed is None or rewrite_allowed(canonical)):
        try:
            client.update_page(canonical_id, rewrite_props)
            rewritten = True
        except Exception as exc:  # noqa: BLE001 - 自分のページに値が残るので落とさない
            return _converge_warning(
                UpsertOutcome(
                    page_id=created_id, created=True, created_page_id=created_id,
                    duplicate_found=True,
                ),
                f"重複の収束: 正のページ {canonical_id} への書き直しに失敗。"
                f"作ったページ {created_id} を残す: {exc}",
            )
    try:
        client.archive_page(created_id)
    except Exception as exc:  # noqa: BLE001 - 値は正のページにあるので落とさない
        return _converge_warning(
            UpsertOutcome(
                page_id=canonical_id, created=True, created_page_id=created_id,
                duplicate_found=True, rewritten=rewritten,
            ),
            f"重複の収束: 作ったページ {created_id} の archive に失敗（重複が残る）: {exc}",
        )
    logger.warning(
        "同じキーのページが既にあったため、作ったページを archive して正へ寄せた: "
        "db=%s 作成=%s 正=%s 書き直し=%s",
        db_id, created_id, canonical_id, rewritten,
    )
    return UpsertOutcome(
        page_id=canonical_id, created=True, created_page_id=created_id,
        duplicate_found=True, rewritten=rewritten, archived=True,
    )


def _converge_warning(outcome: UpsertOutcome, message: str) -> UpsertOutcome:
    logger.warning("%s", message)
    return replace(outcome, warning=message)


def find_stock_master_page(client: NotionClient, settings: Settings, code: str) -> str | None:
    """① から銘柄コードで page_id を引く (③④の relation 設定用ヘルパー)。"""
    return _find_page(client, settings.db_id("stock_master"), stock_master_filter(code))


def load_stock_master_map(client: NotionClient, settings: Settings) -> dict[str, str]:
    """① 全行の {銘柄コード: page_id} を一括取得する。

    全銘柄ループでの find_stock_master_page (1req/銘柄) を置き換える (§8.3)。
    """
    return _master_map_from_pages(client.query_database(settings.db_id("stock_master")))


def _master_code_of(page: dict) -> str:
    """① ページの銘柄コードを読む（事前マップのキー）。"""
    rich = page.get("properties", {}).get(S.MASTER_PROP_CODE, {}).get("rich_text", [])
    return rich[0].get("plain_text", "").strip() if rich else ""


def _master_map_from_pages(pages: list[dict]) -> dict[str, str]:
    """① のページ配列から {銘柄コード: page_id} を組み立てる（純粋関数）。

    同じスキャン結果から EDINETコード逆引き (_edinet_map_from_pages) も作れるよう、
    取得と組み立てを分けている。
    """
    # 同じコードの重複ページはキー検索と同じ規則（最古）で 1 つに決める (#13)
    return _oldest_page_ids(pages, _master_code_of)


def _master_entries_from_pages(pages: list[dict]) -> dict[str, tuple[str, dict]]:
    """① のページ配列から {銘柄コード: (page_id, properties)} を組む（純粋関数）。

    L-19 の同値 skip 用。`_master_map_from_pages` と同じ最古勝ちで、
    page ごとの properties も保持する（比較に使う）。
    """
    chosen: dict[str, dict] = {}
    for page in pages:
        key = _master_code_of(page)
        if not key:
            continue
        current = chosen.get(key)
        if current is None or _is_older(page, current):
            chosen[key] = page
    return {
        key: (page["id"], page.get("properties", {}))
        for key, page in chosen.items()
    }


def load_stock_master_entries(
    client: NotionClient, settings: Settings
) -> dict[str, tuple[str, dict]]:
    """① 全行の {銘柄コード: (page_id, properties)} を一括取得する。

    `load_stock_master_map` の properties 付き版。master_sync の同値 skip
    （L-19）が既存行との比較に使う。余分な req は出ない（同じ 1 スキャン）。
    """
    return _master_entries_from_pages(
        client.query_database(settings.db_id("stock_master"))
    )


def _read_text_value(properties: dict, name: str) -> str:
    """title / rich_text の plain_text を連結して読む。読めなければ ""。"""
    blocks = properties.get(name, {}).get(
        "title", properties.get(name, {}).get("rich_text", [])
    )
    if not isinstance(blocks, list):
        return ""
    return "".join(
        b.get("plain_text", "") for b in blocks if isinstance(b, dict)
    ).strip()


def _read_select_name(properties: dict, name: str) -> str | None:
    """select の選択名を読む。未選択・読めなければ None。"""
    sel = properties.get(name, {}).get("select")
    if not isinstance(sel, dict):
        return None
    return sel.get("name")


def stock_master_matches_page(
    properties: dict, record: StockMasterRecord
) -> bool:
    """① の既存行が record と同値か（L-19。月次 3,841 PATCH → 差分のみ）。

    比較するのは codelist 所有の意味フィールド（名称/コード/上場状態/
    33業種/EDINETコード）だけ。次は見ない:

    - 時刻系（最終データ更新日/取得日時/データ基準日）: 毎 run 変わるので
      見ると skip が永遠に発火しない。意味が変わった run の PATCH で更新される
    - 由来系: 認定tickerの原本relation一致は master_sync caller が別途検査する
    - ライフサイクル 3 項目: 開示が所有し master_sync は書かない

    読めない形の行は False（書く側に倒す。欠損より二重 PATCH がまし）。
    """
    want_name = _clip(record.name)
    if _read_text_value(properties, S.MASTER_PROP_NAME) != want_name:
        return False
    if _read_text_value(properties, S.MASTER_PROP_CODE) != record.code:
        return False
    if bool(properties.get(S.MASTER_PROP_LISTED, {}).get("checkbox", False)) != bool(
        record.listed
    ):
        return False
    for prop, want in ((S.MASTER_PROP_SECTOR33, record.sector33),):
        if _read_select_name(properties, prop) != want:
            return False
    want_edinet = record.edinet_code or ""
    return _read_text_value(properties, S.MASTER_PROP_EDINET_CODE) == want_edinet


def _edinet_code_of(properties: dict) -> str:
    """① ページの properties から EDINETコードを読む。無ければ ""。"""
    rich = properties.get(S.MASTER_PROP_EDINET_CODE, {}).get("rich_text", [])
    return rich[0].get("plain_text", "").strip() if rich else ""


def _edinet_map_from_pages(pages: list[dict]) -> dict[str, str]:
    """① のページ配列から {EDINETコード: 銘柄コード} を組み立てる（純粋関数）。

    大量保有報告書 (350/360) は**保有者が提出する**ため `secCode` が入らない
    (実測 992 件中 956 件が空)。対象会社は `issuerEdinetCode` にしか出ないので、
    EDINETコードから銘柄コードへ引くための逆引きが要る。
    """
    out: dict[str, str] = {}
    for page in pages:
        props = page.get("properties", {})
        code = _master_code_of(page)
        edinet_code = _edinet_code_of(props)
        if code and edinet_code:
            previous = out.get(edinet_code)
            if previous is not None and previous != code:
                raise ValueError(
                    f"① EDINETコード逆引きが競合: {edinet_code} → {previous}/{code}"
                )
            out[edinet_code] = code
    return out


def _jst_day_start(day: date) -> str:
    """JST のその日の 0:00 を、オフセット付きの ISO 8601 で返す（④ の事前マップの窓の境界）。

    ④ の開示日時は `2026-09-11T08:00:00+09:00` のように JST のオフセット付きで入る。
    ここへ日付だけ（`"2026-09-11"`）を渡すと、Notion はそれを **UTC の 0:00** として
    比べるので、**JST 0:00〜9:00 の開示が前日扱いになって窓から漏れる**。一方の呼び出し側は
    `record.disclosed_at.date()`（JST の日付）で「窓の内側」と判定して `page_resolved=True`
    を立てるので、マップに無い = 新規とみなして**検索せずに create する**。毎時の
    `tdnet_hourly` がその日に走るたびに 1 ページずつ増えていた。

    2026-09-13 の読み取り専用監査で、④ の重複 423 docID / 余分 1,312 行のうち
    366 docID / 1,253 行（95%）がこの形（実行ごとに 30 分以上あけて増える、開示日時は
    JST 08:00 / 08:30 など 9 時前）だった。同じ分に 2 ページできる競合・再送型は 40 行。
    """
    return datetime(day.year, day.month, day.day, tzinfo=JST).isoformat()


def _disclosure_doc_id_of(page: dict) -> str:
    """④ ページの書類管理番号を読む（事前マップのキー）。"""
    rich = page.get("properties", {}).get(S.DISC_PROP_DOC_ID, {}).get("rich_text", [])
    return rich[0].get("plain_text", "").strip() if rich else ""


def _query_disclosure_pages(
    client: NotionClient, settings: Settings, disclosed_date: date | None
) -> list[dict]:
    """④ を対象日スコープで 1 回スキャンする（L-20。map/entries で共有）。

    ④ は無制限に増える追記型のため、disclosed_date を渡して **その日の開示のみ** に
    絞る（JST の [d 0:00, d+1 0:00) の半開区間。境界の理由は `_jst_day_start`）。
    disclosed_date=None なら全件（小規模時のみ）。
    """
    flt = None
    if disclosed_date is not None:
        nxt = disclosed_date + timedelta(days=1)
        flt = {
            "and": [
                {"property": S.DISC_PROP_DISCLOSED_AT, "date": {"on_or_after": _jst_day_start(disclosed_date)}},
                {"property": S.DISC_PROP_DISCLOSED_AT, "date": {"before": _jst_day_start(nxt)}},
            ]
        }
    return client.query_database(settings.db_id("disclosures"), filter=flt)


def load_disclosure_page_map(
    client: NotionClient, settings: Settings, *, disclosed_date: date | None = None
) -> dict[str, str]:
    """④ の {書類管理番号(docID): page_id} を一括取得する (§8.3 per-record 検索排除)。

    開示ジョブは対象日の一覧を処理し doc_id は開示日に生成されるので、その日の
    ウィンドウに対象 doc_id の既存行が必ず入る＝date-scoped でも create/update を
    取り違えない。呼び出し側は record.disclosed_at.date() が disclosed_date と一致する
    レコードにのみ page_resolved を立てること（ウィンドウ外は per-record 検索へ
    フォールバック=重複防止）。キーは DISC_PROP_DOC_ID(rich_text)。
    """
    pages = _query_disclosure_pages(client, settings, disclosed_date)
    # 同じ docID の重複ページはキー検索と同じ規則（最古）で 1 つに決める (#13)
    return _oldest_page_ids(pages, _disclosure_doc_id_of)


def _disclosure_entries_from_pages(pages: list[dict]) -> dict[str, tuple[str, dict]]:
    """④ のページ配列から {doc_id: (page_id, properties)} を組む（純粋関数）。

    L-20 の同値 skip 用。`load_disclosure_page_map` と同じ最古勝ちで、
    page ごとの properties も保持する（比較に使う）。
    """
    chosen: dict[str, dict] = {}
    for page in pages:
        key = _disclosure_doc_id_of(page)
        if not key:
            continue
        current = chosen.get(key)
        if current is None or _is_older(page, current):
            chosen[key] = page
    return {
        key: (page["id"], page.get("properties", {}))
        for key, page in chosen.items()
    }


def load_disclosure_page_entries(
    client: NotionClient, settings: Settings, *, disclosed_date: date | None = None
) -> dict[str, tuple[str, dict]]:
    """④ の {doc_id: (page_id, properties)} を対象日スコープで一括取得する。

    `load_disclosure_page_map` の properties 付き版。同値 skip（L-20）が
    既存行との比較に使う。余分な req は出ない（同じ 1 スキャン）。
    """
    return _disclosure_entries_from_pages(
        _query_disclosure_pages(client, settings, disclosed_date)
    )


def _read_date_start(properties: dict, name: str) -> str | None:
    """date の start 文字列を読む。未設定・読めなければ None。"""
    dt = properties.get(name, {}).get("date")
    if not isinstance(dt, dict):
        return None
    start = dt.get("start")
    return start if isinstance(start, str) else None


def _read_relation_ids(properties: dict, name: str) -> list[str]:
    """relation の id 一覧を読む。読めなければ []。"""
    rel = properties.get(name, {}).get("relation", [])
    if not isinstance(rel, list):
        return []
    return [r.get("id", "") for r in rel if isinstance(r, dict)]


def _same_moment(want_iso: str, got_start: str | None) -> bool:
    """日時の同値判定。表記揺れ（+09:00 / Z）は時刻として吸収する。

    Notion が start を正規化して返しても skip が死なないようにする。
    読めなければ False（書く側に倒す）。
    """
    if got_start is None:
        return False
    if want_iso == got_start:
        return True
    try:
        return datetime.fromisoformat(want_iso) == datetime.fromisoformat(got_start)
    except ValueError:
        return False


def disclosure_matches_page(
    properties: dict, record: DisclosureRecord, master_page_id: str | None
) -> bool:
    """④ の既存行が record と同値か（L-20。毎時再 PATCH → 差分のみ）。

    比較するのは `disclosure_properties` の意味フィールド（タイトル/開示日時/
    書類種別/管理番号/XBRL有無/銘柄コード/URL/分割 3 項目）+ 2 つの relation。
    次は見ない:

    - 取得日時（fetched_at）: 毎 run 変わるので見ると skip が死ぬ
    - データ基準日・由来系（ソース/ライセンス/品質）: 同一書類では実行ごとに同一

    relation は「書きたい値があるときだけ」比べる。`master_page_id` が None の
    run は payload に relation を含めないので、既存行に relation があっても
    書き直す意味が無い（比べると毎回不一致で skip が死ぬ）。原本 relation も同じ。
    読めない形の行は False（書く側に倒す）。
    """
    if _read_text_value(properties, S.DISC_PROP_TITLE) != _clip(record.title):
        return False
    if not _same_moment(
        record.disclosed_at.isoformat(),
        _read_date_start(properties, S.DISC_PROP_DISCLOSED_AT),
    ):
        return False
    if _read_select_name(properties, S.DISC_PROP_DOC_TYPE) != record.doc_type:
        return False
    if _read_text_value(properties, S.DISC_PROP_DOC_ID) != record.doc_id:
        return False
    if bool(properties.get(S.DISC_PROP_HAS_XBRL, {}).get("checkbox", False)) != bool(
        record.has_xbrl
    ):
        return False
    if _read_text_value(properties, S.DISC_PROP_CODE) != (record.code or ""):
        return False
    got_url = properties.get(S.DISC_PROP_URL, {}).get("url")
    if (got_url or None) != (record.source_url or None):
        return False
    if _read_text_value(properties, S.DISC_PROP_SPLIT_RATIO) != (record.split_ratio or ""):
        return False
    got_factor = properties.get(S.DISC_PROP_SPLIT_FACTOR, {}).get("number")
    if (got_factor if got_factor is not None else None) != record.split_factor:
        return False
    want_effective = record.effective_date.isoformat() if record.effective_date else None
    if _read_date_start(properties, S.DISC_PROP_EFFECTIVE_DATE) != want_effective:
        return False
    if master_page_id is not None and _read_relation_ids(
        properties, S.PROP_MASTER_RELATION
    ) != [master_page_id]:
        return False
    raw_id = real_page_id(record.provenance.raw_page_id)
    if raw_id is not None and _read_relation_ids(
        properties, S.PROP_RAW_RELATION
    ) != [raw_id]:
        return False
    return True


def upsert_stock_master(
    client: NotionClient,
    settings: Settings,
    record: StockMasterRecord,
    *,
    include_lifecycle: bool = True,
    existing_page_id: str | None = None,
    page_resolved: bool = False,
) -> str:
    """① 銘柄マスタへ冪等 upsert (キー=銘柄コード)。page_id を返す。

    master_sync(codelist 同期) は include_lifecycle=False で呼び、開示・消失が
    所有する 状態/上場日/上場廃止日 を上書きしない (§ Phase3 二重所有の回避)。

    全銘柄ループでは load_stock_master_map で得た {code: page_id} を
    existing_page_id に渡し page_resolved=True にすると per-record 検索を省ける
    (§8.3)。事前マップは all-or-nothing で渡すこと (_upsert 参照)。
    """
    return _upsert(
        client,
        settings.db_id("stock_master"),
        stock_master_filter(record.code),
        stock_master_properties(record, include_lifecycle=include_lifecycle),
        existing_page_id=existing_page_id,
        page_resolved=page_resolved,
    )


# ① の状態 select 値 (schema.LISTING_STATUS_OPTIONS と一致)
STATUS_LISTED = "上場"
STATUS_DELISTED = "上場廃止"
# 一次開示で ① ライフサイクルを更新する「書類種別」(DOC_TYPES の値。状態名前空間
# とは独立。文字列の一致に依存せず doc_type として明示する § namespace 分離)
LIFECYCLE_DOC_TYPES: frozenset[str] = frozenset({"上場廃止", "新規上場"})


def apply_disclosure_lifecycle(
    client: NotionClient,
    settings: Settings,
    record: DisclosureRecord,
    *,
    master_page_id: str | None = None,
    master_resolved: bool = False,
) -> str | None:
    """上場廃止/新規上場 開示を ① のライフサイクル状態へ反映する (§ Phase3)。

    master_resolved=True のとき master_page_id を ① の page_id として使い、内部の
    find_stock_master_page(① per-record 検索)を省く (§8.3。開示ジョブが ① マップを
    事前ロードして渡す)。master_resolved=True かつ master_page_id=None は「① に該当
    銘柄なし」を意味し、従来同様 None を返して何もしない（事前マップが正なので
    per-record 検索へは戻らない）。

    - 上場廃止(発表): 状態=上場廃止。**listed は触らない**: 効力発生まで売買は
      継続するため取得も継続する (§3-1 取得可能なデータを自動で止めない)。
      コードリスト不在だけで listed=False にはしない。
      有効な上場廃止による取得停止は、この Python 経路では未実装。
    - 新規上場: 状態=上場。listed は codelist 同期が所有するため触らない。

    状態(select)は確定値なので常に設定する。① に該当銘柄が無ければ何もしない
    (None を返す)。部分更新。

    2026-09-25: 上場日/上場廃止日 (effective_date) の書込は廃止した
    (`MASTER_PROP_LISTING_DATE`/`MASTER_PROP_DELISTING_DATE` を削除。本番
    Notion 実測で全行空 — この関数は発火していたが、対象開示 (上場廃止/
    新規上場) が実運用でまだ一度も来ていなかった)。`record.effective_date`
    は現在この関数では使わない。
    """
    if record.doc_type not in LIFECYCLE_DOC_TYPES or not record.code:
        return None
    page_id = master_page_id if master_resolved else find_stock_master_page(
        client, settings, record.code
    )
    if not page_id:
        return None
    status = STATUS_DELISTED if record.doc_type == STATUS_DELISTED else STATUS_LISTED
    client.update_page(page_id, {S.MASTER_PROP_STATUS: select_prop(status)})
    return page_id


def _select_name(page: dict, prop: str) -> str | None:
    value = (page.get("properties", {}).get(prop) or {}).get("select") or {}
    return value.get("name") or None


def pick_financial_page(
    pages: list[dict], disclosure_type: str, consolidated: str | None
) -> dict | None:
    """③ のキー検索結果 (financial_summary_lookup_filter) から書き込み先を 1 つ選ぶ。

    優先順:
    1. 正確なキーの行
    2. 旧開示種別（「中間」に対する「2Q」）で、連結単体が合う行
    3. 連結単体が空の行
    4. 旧開示種別で、連結単体が空の行
    連結単体が合うことを開示種別より優先する。「2Q」→「中間」は同じ期の呼び名を
    変えただけだが、連結単体が空の行はどちらの測定範囲の値か分からないため。
    同じ順位に複数あれば最古を正とする (#13)。
    """
    if not pages:
        return None

    def rank(page: dict) -> tuple[bool, bool]:
        return (
            _select_name(page, S.FIN_PROP_CONSOLIDATED) != (consolidated or None),
            _select_name(page, S.FIN_PROP_DISCLOSURE_TYPE) != disclosure_type,
        )

    best = min(rank(page) for page in pages)
    return oldest_page([page for page in pages if rank(page) == best])


def _prop_shape_ok(properties: dict, name: str, kind: str) -> bool:
    """所有 payload プロパティの存在+型/形状の検査（L-22 同値判定の前提）。

    欠落・未知の型は False（書く側に倒す）。`.get` で None へ畳んで同値に
    しない。これが無いと、欠けた行が「全部 None のレコード」と誤って一致する。
    実 API は全プロパティを明示形（null 含む）で返すので、通常行は通る。
    """
    prop = properties.get(name)
    if not isinstance(prop, dict) or kind not in prop:
        return False
    inner = prop[kind]
    if kind in ("title", "rich_text"):
        return isinstance(inner, list)
    if kind == "select":
        return inner is None or (isinstance(inner, dict) and "name" in inner)
    if kind == "date":
        return inner is None or (
            isinstance(inner, dict) and isinstance(inner.get("start"), str)
        )
    if kind == "relation":
        return isinstance(inner, list)
    if kind == "number":
        return inner is None or (
            isinstance(inner, (int, float)) and not isinstance(inner, bool)
        )
    return False


def _relation_complete(properties: dict, name: str) -> bool:
    """relation が打ち切られていないか。has_more 付きは比較対象外（False へ）。"""
    prop = properties.get(name)
    return isinstance(prop, dict) and prop.get("has_more") is not True


def _read_relation_ids_checked(properties: dict, name: str) -> list[str] | None:
    """relation id 一覧。形が違えば None（書く側に倒す）。

    共有の `_read_relation_ids` は読めない要素を落として畳むが、同値判定では
    畳んだ結果の一致を同値としない（欠落のマスク防止）。
    """
    prop = properties.get(name)
    if not isinstance(prop, dict) or not isinstance(prop.get("relation"), list):
        return None
    ids: list[str] = []
    for item in prop["relation"]:
        if not isinstance(item, dict) or not isinstance(item.get("id"), str):
            return None
        ids.append(item["id"])
    return ids


def financial_summary_matches_page(
    properties: dict, record: FinancialSummaryRecord, master_page_id: str | None
) -> bool:
    """③ の既存行が record と同値か（L-22。日次再実行の同値 PATCH → 差分のみ）。

    比較するのは `financial_summary_properties` の意味フィールド（タイトル/
    銘柄コード/決算期末/開示種別/連結単体/会計基準/数値 19 項目/開示日/
    データ基準日/ソース/ライセンス/品質）+ payload にある relation。
    取得日時だけは見ない（毎 run 変わるので見ると skip が死ぬ）。

    所有する全プロパティは存在+型/形状を先に検査し、欠落・未知の型・
    has_more 付き relation は False（書く側に倒す）。欠けた値を None へ
    畳んで同値にしない。

    relation は「payload にあるときだけ」比べる。`master_page_id` が None や
    dry-run 合成ID の run は payload に relation を含めないので、既存行に
    relation があっても書き直す意味が無い。原本 relation も同じ。
    page_id のダッシュ有無・大文字小文字の差は正規化して吸収する。

    数値は None と 0 を区別する（欠損の上書き消去・復活を見逃さない §3-1）。
    int/float の型差は数値として吸収する。
    """
    if not isinstance(properties, dict):
        return False
    if _read_text_value(properties, S.FIN_PROP_TITLE) != _clip(
        financial_summary_title(record)
    ) or not _prop_shape_ok(properties, S.FIN_PROP_TITLE, "title"):
        return False
    if _read_text_value(properties, S.FIN_PROP_CODE) != record.code or not _prop_shape_ok(
        properties, S.FIN_PROP_CODE, "rich_text"
    ):
        return False
    if (
        _read_date_start(properties, S.FIN_PROP_PERIOD_END)
        != record.fiscal_period_end.isoformat()
        or not _prop_shape_ok(properties, S.FIN_PROP_PERIOD_END, "date")
    ):
        return False
    if _read_select_name(properties, S.FIN_PROP_DISCLOSURE_TYPE) != record.disclosure_type or (
        not _prop_shape_ok(properties, S.FIN_PROP_DISCLOSURE_TYPE, "select")
    ):
        return False
    if _read_select_name(properties, S.FIN_PROP_CONSOLIDATED) != (
        record.consolidated or None
    ) or not _prop_shape_ok(properties, S.FIN_PROP_CONSOLIDATED, "select"):
        return False
    if _read_select_name(properties, S.FIN_PROP_STANDARD) != (
        record.accounting_standard or None
    ) or not _prop_shape_ok(properties, S.FIN_PROP_STANDARD, "select"):
        return False
    for field_name, prop_name in _FIN_FIELD_TO_PROP.items():
        if not _prop_shape_ok(properties, prop_name, "number"):
            return False
        got = properties[prop_name]["number"]
        want = getattr(record, field_name)
        if want is None:
            if got is not None:
                return False
            continue
        if got is None or got != want:
            return False
    if record.disclosed_at is None:
        if _read_date_start(properties, S.FIN_PROP_DISCLOSED_AT) is not None or (
            not _prop_shape_ok(properties, S.FIN_PROP_DISCLOSED_AT, "date")
        ):
            return False
    elif not _same_moment(
        record.disclosed_at.isoformat(),
        _read_date_start(properties, S.FIN_PROP_DISCLOSED_AT),
    ) or not _prop_shape_ok(properties, S.FIN_PROP_DISCLOSED_AT, "date"):
        return False
    prov = record.provenance
    if _read_select_name(properties, S.PROP_SOURCE) != prov.source.value or not _prop_shape_ok(
        properties, S.PROP_SOURCE, "select"
    ):
        return False
    if _read_select_name(properties, S.PROP_LICENSE_TAG) != prov.license_tag.value or (
        not _prop_shape_ok(properties, S.PROP_LICENSE_TAG, "select")
    ):
        return False
    if _read_select_name(properties, S.PROP_QUALITY) != prov.quality.value or (
        not _prop_shape_ok(properties, S.PROP_QUALITY, "select")
    ):
        return False
    want_data_date = prov.data_date.isoformat() if prov.data_date else None
    if _read_date_start(properties, S.PROP_DATA_DATE) != want_data_date or not _prop_shape_ok(
        properties, S.PROP_DATA_DATE, "date"
    ):
        return False
    want_master = real_page_id(master_page_id)
    if want_master is not None:
        got_master = _read_relation_ids_checked(properties, S.PROP_MASTER_RELATION)
        if (
            got_master is None
            or not _relation_complete(properties, S.PROP_MASTER_RELATION)
            or [_normalize_page_id(pid) for pid in got_master]
            != [_normalize_page_id(want_master)]
        ):
            return False
    raw_id = real_page_id(prov.raw_page_id)
    if raw_id is not None:
        got_raw = _read_relation_ids_checked(properties, S.PROP_RAW_RELATION)
        if (
            got_raw is None
            or not _relation_complete(properties, S.PROP_RAW_RELATION)
            or [_normalize_page_id(pid) for pid in got_raw] != [_normalize_page_id(raw_id)]
        ):
            return False
    return True


def upsert_financial_summary(
    client: NotionClient,
    settings: Settings,
    record: FinancialSummaryRecord,
    master_page_id: str | None = None,
) -> str:
    """③ 財務サマリへ冪等 upsert (複合キー=銘柄コード×決算期末×開示種別×連結単体)。

    **旧キーの行の採用**: 正確なキーの行が無ければ、連結単体が空の行や、ラベル変更前の
    「2Q」の行（今回が「中間」のとき）を採用して書き込む（pick_financial_page）。
    ③ は完全置換なので、採用した行の連結単体・開示種別・タイトルも今回の値に替わる。
    キーを変えても既存行を重複させないため。作成後の重複確認 (#13) は正確なキーで行う。

    **どちらの書類の値を残すか (#14)**: EDINET の書類を短信より優先し、同じ出典どうしは
    新しい開示を残す（`financial_precedence`）。残す側が既存行なら書かず、その行を返す。

    **同値スキップ (L-22)**: 開示日時ガードを通過した既存行が今回のレコードと
    同値（取得日時だけの差を除く）なら PATCH せず既存 page_id を返す。日次再
    実行の同値 PATCH を 0 にする。旧キー採用の行・訂正の新旧が違う行は一致し
    ないので従来どおり書く。create 競合の収束時も正のページが同値なら書き直
    さない。保証するのは Notion ③ の PATCH 0 であり、日次再 dispatch 全体の
    sender 0 ではない（ローカル系統・D1 jss_financials への書込は呼び出し側が
    続ける）。
    """
    db_id = settings.db_id("financials")
    key = (record.code, record.fiscal_period_end, record.disclosure_type, record.consolidated)
    flt = financial_summary_filter(*key)
    existing = pick_financial_page(
        _query_key(client, db_id, financial_summary_lookup_filter(*key)),
        record.disclosure_type, record.consolidated,
    )
    if existing is not None and (
        _select_name(existing, S.FIN_PROP_DISCLOSURE_TYPE) != record.disclosure_type
        or _select_name(existing, S.FIN_PROP_CONSOLIDATED) != (record.consolidated or None)
    ):
        logger.info(
            "③ 財務サマリ: 旧キーの行を採用して新しいキーで書き直す: page=%s 旧=(%s, %s) "
            "新=(%s, %s) %s %s",
            existing.get("id"),
            _select_name(existing, S.FIN_PROP_DISCLOSURE_TYPE),
            _select_name(existing, S.FIN_PROP_CONSOLIDATED),
            record.disclosure_type, record.consolidated, record.code, record.fiscal_period_end,
        )
    if existing is not None and not financial_overwrite_allowed(existing, record):
        return existing["id"]
    if existing is not None and financial_summary_matches_page(
        existing.get("properties", {}), record, master_page_id
    ):
        # 同値 skip (L-22)。旧キー採用の行はキー項目が違うので一致せず、
        # 従来どおり書き直しに進む。取得日時だけの差は送らない。
        logger.info(
            "③ 財務サマリ: 同値のため PATCH を省く: page=%s %s %s %s",
            existing.get("id"), record.code, record.fiscal_period_end,
            record.disclosure_type,
        )
        return existing["id"]
    # existing は直前の _find_page_full で確定済み（prefetch マップ経由ではない
    # just-in-time の単発検索）なので、None の場合も含め page_resolved=True で渡し、
    # _upsert 内での _find_page 再クエリ（二重問い合わせ）を避ける。
    # create 後の重複収束 (#13) で正のページへ書き直すときも同じ順序で比べる
    # （同時に作られた別の書き手のページの方を残すべきなら、巻き戻さない）。
    return _upsert(
        client,
        db_id,
        flt,
        financial_summary_properties(record, master_page_id),
        existing_page_id=existing["id"] if existing else None,
        page_resolved=True,
        rewrite_allowed=lambda page: financial_overwrite_allowed(page, record)
        and not financial_summary_matches_page(
            page.get("properties", {}), record, master_page_id
        ),
    )


def financial_overwrite_allowed(existing: dict, record: FinancialSummaryRecord) -> bool:
    """③ の既存ページを record で上書きしてよいか（`financial_precedence` と同じ順序）。

    出典が EDINET と短信に分かれるときは、EDINET の側を残す。同じ出典どうしは、既存の
    開示日が record より新しければ False。どちらかが不明、または比較できない
    （tz aware/naive 混在等）なら推測でブロックせず True（§3-1）。
    """
    held = _select_name(existing, S.PROP_SOURCE)
    filed = record.provenance.source is Source.EDINET
    if held is not None and (held == Source.EDINET.value) != filed:
        if not filed:
            logger.info(
                "③ 財務サマリ: 有報・半期報告書の値があるため短信では上書きしない: %s %s %s",
                record.code, record.fiscal_period_end, record.disclosure_type,
            )
        return filed
    if record.disclosed_at is None:
        return True
    existing_disclosed_at = _read_date_prop(existing, S.FIN_PROP_DISCLOSED_AT)
    if existing_disclosed_at is None:
        return True
    try:
        is_older = existing_disclosed_at > record.disclosed_at
    except TypeError:
        # tz aware/naive 混在等で比較不能。安全側＝上書き許可のまま進む。
        logger.warning(
            "③ 財務サマリ: 開示日の比較に失敗（型不一致）。上書きを許可して継続: "
            "%s %s %s 既存=%r 今回=%r",
            record.code, record.fiscal_period_end, record.disclosure_type,
            existing_disclosed_at, record.disclosed_at,
        )
        return True
    if is_older:
        logger.info(
            "③ 財務サマリ: 既存(開示日=%s)より古い報告(開示日=%s)のため上書きしない: "
            "%s %s %s",
            existing_disclosed_at, record.disclosed_at,
            record.code, record.fiscal_period_end, record.disclosure_type,
        )
        return False
    return True


def upsert_disclosure(
    client: NotionClient,
    settings: Settings,
    record: DisclosureRecord,
    master_page_id: str | None = None,
    *,
    existing_page_id: str | None = None,
    page_resolved: bool = False,
) -> str:
    """④ 開示書類へ冪等 upsert (キー=書類管理番号 docID)。

    開示ジョブのループでは load_disclosure_page_map(disclosed_date=対象日) で得た
    {doc_id: page_id} を existing_page_id に渡し page_resolved=True で per-record 検索を
    省ける (§8.3)。all-or-nothing で渡すこと (_upsert 参照)。master_page_id は ① relation。
    """
    return _upsert(
        client,
        settings.db_id("disclosures"),
        disclosure_filter(record.doc_id),
        disclosure_properties(record, master_page_id),
        existing_page_id=existing_page_id,
        page_resolved=page_resolved,
    )


def _relation_require(condition: bool, reason: str) -> None:
    if not condition:
        raise FinancialRelationHold(reason)


def _financial_relation_image(page: dict, database_id: str) -> dict:
    """全プロパティと不変page属性。CASでは別途 last_edited_time も比較する。"""
    props = _active(page, database_id)
    UUID(page["id"])
    _relation_require(page.get("in_trash") is False, "全PREのtrash状態が不明")
    for prop in props.values():
        _relation_require(isinstance(prop, dict) and prop.get("has_more") is not True
                          and isinstance(prop.get("type"), str) and prop["type"] in prop,
                          "全PREのpropertyが不完全/未知")
        kind = prop["type"]
        if kind in ("title", "rich_text"):
            parts = prop[kind]
            _relation_require(isinstance(parts, list) and all(
                isinstance(part, dict) and part.get("type") == "text"
                and isinstance(part.get("plain_text"), str)
                and isinstance(part.get("text"), dict)
                and part["plain_text"] == part["text"].get("content") for part in parts
            ), "全PREのtext fragmentが不完全")
        elif kind == "relation":
            ids = _read_relation_ids_checked({"value": prop}, "value")
            _relation_require(ids is not None, "全PREのrelation形状が不完全")
            for page_id in ids:
                UUID(page_id)
    return {key: page[key] for key in ("id", "parent", "created_time", "archived")} | {
        "in_trash": page["in_trash"], "properties": props,
    }


def _financial_relation_json(value: dict) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
                      allow_nan=False).encode("utf-8")


def _financial_relation_native(client, settings, pre: dict, master: dict,
                               record: StockMasterRecord) -> tuple[dict, dict]:
    """既保存原本の全SHA/sizeと既converterのnative DEIだけ。財務値の再計算0。"""
    from ..convert.xbrl_to_csv import edinet_csv_zip_to_tidy, xbrl_zip_to_tidy  # noqa: PLC0415
    from ..licensing import LicenseTag  # noqa: PLC0415
    from ..transform.direct_roa import _dei  # noqa: PLC0415
    from ..transform.normalize import PERIOD_TYPE_TO_DISCLOSURE, interim_disclosure_type  # noqa: PLC0415

    fp, mp = pre["properties"], master["properties"]
    def legal(value):
        return re.sub(r"\s+", "", unicodedata.normalize("NFKC", value))
    _relation_require(
        parse_stock_code(record.code) == record.code and record.code != "0000"
        and isinstance(record.edinet_code, str) and bool(re.fullmatch(r"E[0-9]{5}", record.edinet_code))
        and _text(mp[S.MASTER_PROP_CODE], "rich_text") == record.code
        and _text(mp[S.MASTER_PROP_EDINET_CODE], "rich_text") == record.edinet_code
        and legal(_text(mp[S.MASTER_PROP_NAME], "title")) == legal(record.name),
        "fresh一意masterと正常コードリストの法定主体が不一致",
    )
    raw_ids = _read_relation_ids_checked(fp, S.PROP_RAW_RELATION)
    _relation_require(_relation_complete(fp, S.PROP_RAW_RELATION)
                      and raw_ids is not None and len(raw_ids) == 1, "原本relationが非一意/未完")
    raw = client.get_page(raw_ids[0])
    _relation_require(UUID(raw["id"]) == UUID(raw_ids[0]), "原本GETのpage IDが不一致")
    rp = _active(raw, settings.db_id("raw_files"))
    source = _read_select_name(fp, S.PROP_SOURCE)
    license_tag = LicenseTag(_read_select_name(fp, S.PROP_LICENSE_TAG))
    datatype = _text(rp[S.RAW_PROP_DATATYPE], "rich_text")
    # SHA冪等reuseでは原本は初回時計、財務は再取得時計。等値/順序を捏造しない。
    for properties in (fp, rp):
        value = _read_date_start(properties, S.PROP_FETCHED_AT)
        _relation_require(value is not None, "源取得時計が未提供")
        try:
            clock = datetime.fromisoformat(value)
        except ValueError as exc:
            raise FinancialRelationHold("源取得時計の形式が不正") from exc
        _relation_require(clock.tzinfo is not None and clock <= now_jst(), "源取得時計が無timezone/未来")
    _relation_require(
        source in (Source.EDINET.value, Source.TDNET.value)
        and _read_select_name(rp, S.PROP_SOURCE) == source
        and _read_select_name(rp, S.PROP_LICENSE_TAG) == license_tag.value
        and _text(rp[S.RAW_PROP_SCOPE], "rich_text") == record.code
        and _read_date_start(fp, S.PROP_DATA_DATE) is not None
        and _read_date_start(rp, S.PROP_DATA_DATE) == _read_date_start(fp, S.PROP_DATA_DATE)
        and ((source == Source.EDINET.value and datatype in ("csv", "xbrl"))
             or (source == Source.TDNET.value and datatype == "tdnet_xbrl")),
        "原本と財務の主体/source/型/ライセンス/源時計が不一致",
    )
    digest, size = _text(rp[S.RAW_PROP_SHA256], "rich_text"), rp[S.RAW_PROP_SIZE]["number"]
    filename = _text(rp[S.RAW_PROP_FILENAME], "title")
    _relation_require(bool(re.fullmatch(r"[a-f0-9]{64}", digest)) and type(size) is int
                      and 0 < size <= 64 * 1024 * 1024 and filename.endswith(".zip"),
                      "原本SHA/size/ZIP名が不正")
    files = [f for f in rp[S.RAW_PROP_FILES]["files"] if f.get("name") == filename]
    _relation_require(len(files) == 1 and files[0].get("type") == "file", "原本物理添付が非一意")
    content = client.download_file(files[0]["file"]["url"], max_bytes=size)
    _relation_require(len(content) == size and hashlib.sha256(content).hexdigest() == digest,
                      "原本全SHA/sizeが不一致")
    with zipfile.ZipFile(io.BytesIO(content)) as archive:
        _relation_require(sum(f.file_size for f in archive.infolist()) <= 128 * 1024 * 1024,
                          "原本ZIP展開上限超過")
    converter = edinet_csv_zip_to_tidy if datatype == "csv" else xbrl_zip_to_tidy
    tidy = converter(content, record.code, raw["id"])
    native = {name: _dei(tidy, name) for name in (
        "EDINETCodeDEI", "SecurityCodeDEI", "FilerNameInJapaneseDEI", "CurrentPeriodEndDateDEI",
        "TypeOfCurrentPeriodDEI", "WhetherConsolidatedFinancialStatementsArePreparedDEI",
    )}
    period = _read_date_start(fp, S.FIN_PROP_PERIOD_END)
    _relation_require(
        native["EDINETCodeDEI"] == record.edinet_code
        and native["SecurityCodeDEI"] == record.code + "0"
        and native["FilerNameInJapaneseDEI"] is not None
        and legal(native["FilerNameInJapaneseDEI"]) == legal(record.name)
        and period is not None and native["CurrentPeriodEndDateDEI"] == period
        and native["TypeOfCurrentPeriodDEI"] in PERIOD_TYPE_TO_DISCLOSURE,
        "原本native EDINET/証券コード/法定名/期末が不一致または未提供",
    )
    disclosure = interim_disclosure_type(PERIOD_TYPE_TO_DISCLOSURE[native["TypeOfCurrentPeriodDEI"]],
                                        date.fromisoformat(period))
    _relation_require(disclosure == _read_select_name(fp, S.FIN_PROP_DISCLOSURE_TYPE)
                      and _read_select_name(fp, S.FIN_PROP_CONSOLIDATED) in ("連結", "単体")
                      and native["WhetherConsolidatedFinancialStatementsArePreparedDEI"] == (
                          "true" if _read_select_name(fp, S.FIN_PROP_CONSOLIDATED) == "連結" else "false"
                      ), "原本native開示種別/連結単体が不一致")
    # 期限付きURLを保存しない。CAS用の原本identityは添付名/型と全SHAへ固定。
    identity = {key: value for key, value in rp.items() if key != S.RAW_PROP_FILES}
    identity[S.RAW_PROP_FILES] = [{"name": f["name"], "type": f["type"]}
                                 for f in rp[S.RAW_PROP_FILES]["files"]]
    return {"page_id": raw["id"], "properties": identity}, native


def repair_financial_master_relation(client, settings, record: StockMasterRecord, page: dict,
                                     *, raw_bucket, archive: Callable) -> str:
    """空の③主relationだけ。stable R2 pendingは別run/hostからも再PATCHを禁止する。"""
    _relation_require(parse_stock_code(record.code) == record.code and record.code != "0000"
                      and isinstance(record.edinet_code, str)
                      and bool(re.fullmatch(r"E[0-9]{5}", record.edinet_code)),
                      "relation対象の銘柄/EDINETコードが未資格")
    db = settings.db_id("financials")
    page_id = str(UUID(page["id"]))
    pre = client.get_page(page_id)
    _relation_require(UUID(pre["id"]) == UUID(page_id), "財務GETのpage IDが不一致")
    image = _financial_relation_image(pre, db)
    fp = image["properties"]
    for name in _FIN_FIELD_TO_PROP.values():
        _relation_require(_prop_shape_ok(fp, name, "number") and (
            fp[name]["number"] is None or math.isfinite(fp[name]["number"])
        ), "財務全数値の既存形状が不明")
    _relation_require(_text(fp[S.FIN_PROP_CODE], "rich_text") == record.code
                      and _relation_complete(fp, S.PROP_MASTER_RELATION), "財務scope/relation形状が不明")
    links = _read_relation_ids_checked(fp, S.PROP_MASTER_RELATION)
    key = f"financial-master-relations/{page_id}.json"
    _relation_require(raw_bucket is not None or settings.dry_run, "CloudStore無し: durable UNKNOWN保護不可")
    previous, found = (None, False) if raw_bucket is None else raw_bucket.get_json(key)
    if found:
        if (isinstance(previous, dict) and previous.get("status") == "completed"
                and previous.get("financial_page_id") == page_id
                and previous.get("code") == record.code
                and links == [previous.get("master_page_id")]):
            return "already_linked"
        raise RuntimeError(f"{record.code}: 既存relation操作が未完/現値不一致。再PATCH禁止")
    _relation_require(links == [], "主relationが既に非空。上書きしない")
    masters = client.query_database(settings.db_id("stock_master"),
                                    filter=stock_master_filter(record.code), strict=True)
    _relation_require(len(masters) == 1, "fresh銘柄マスタが非一意/不在")
    master = masters[0]
    master_image = _financial_relation_image(master, settings.db_id("stock_master"))
    master_id = str(UUID(master["id"]))
    raw_identity, native = _financial_relation_native(client, settings, pre, master, record)
    if settings.dry_run:
        return "planned"
    pending = {"version": 1, "status": "pending", "financial_page_id": page_id,
               "master_page_id": master_id, "code": record.code, "pre": image,
               "pre_sha256": hashlib.sha256(_financial_relation_json(image)).hexdigest(),
               "raw": raw_identity, "native": native, "started_at": now_jst().isoformat()}
    etag = raw_bucket.put_json_conditional(key, pending)

    return _finish_financial_master_relation(
        client, settings, pre, image, master, master_image, raw_identity, pending,
        key, etag, raw_bucket=raw_bucket, archive=archive, pre_payload=pending,
    )


def _finish_financial_master_relation(client, settings, pre, image, master, master_image,
                                      raw_identity, pending, key, etag, *, raw_bucket, archive, pre_payload):
    """正常claimと既知PRE拒否reconcileで同じCAS/PATCH/fullPOSTを使う。"""
    from ..licensing import LicenseTag  # noqa: PLC0415
    from ..rawstore import save_raw  # noqa: PLC0415

    db, page_id, master_id = settings.db_id("financials"), pending["financial_page_id"], pending["master_page_id"]
    fp = image["properties"]
    def claimed_image(page, database_id):
        try:
            return _financial_relation_image(page, database_id)
        except FinancialRelationHold as exc:
            raise RuntimeError("claim後のCAS/POSTが不完全。pending保持・run停止") from exc

    def physical(value, phase):
        artifact = save_raw(
            _financial_relation_json(value), source=Source.CALC,
            datatype=f"financial-master-{phase}", scope=pending["code"], data_date=now_jst().date(),
            url="", ext="json", license_tag=LicenseTag(_read_select_name(fp, S.PROP_LICENSE_TAG)),
            base_dir=settings.raw_data_dir,
        )
        archived_id = archive(artifact)
        if real_page_id(archived_id) is None:
            raise RuntimeError("relation PRE/POSTの物理⑤保管が未完。pending保持")
        return {"page_id": archived_id, "sha256": artifact.sha256, "bytes": artifact.size_bytes}

    pre_archive = physical(pre_payload, "pre")
    current = client.get_page(page_id)
    current_master = client.query_database(settings.db_id("stock_master"),
                                          filter=stock_master_filter(pending["code"]), strict=True)
    if (claimed_image(current, db) != image
            or current["last_edited_time"] != pre["last_edited_time"]
            or len(current_master) != 1
            or claimed_image(current_master[0], settings.db_id("stock_master")) != master_image
            or current_master[0]["last_edited_time"] != master["last_edited_time"]):
        raise RuntimeError("relation PRE後に財務/主体が変更。pending保持・再PATCH禁止")
    current_raw = client.get_page(raw_identity["page_id"])
    current_raw_props = _active(current_raw, settings.db_id("raw_files"))
    current_raw_image = {k: v for k, v in current_raw_props.items() if k != S.RAW_PROP_FILES}
    current_raw_image[S.RAW_PROP_FILES] = [{"name": f["name"], "type": f["type"]}
                                        for f in current_raw_props[S.RAW_PROP_FILES]["files"]]
    if (UUID(current_raw["id"]) != UUID(raw_identity["page_id"])
            or current_raw_image != raw_identity["properties"]):
        raise RuntimeError("relation PRE後に原本identityが変更。pending保持・再PATCH禁止")
    # raw_api PATCHは既存の non-retry-safe mutation。transport unknownはpendingのまま伝播。
    client.raw_api("PATCH", f"pages/{page_id}", json_body={
        "properties": {S.PROP_MASTER_RELATION: relation_prop([master_id])},
    })
    post = client.get_page(page_id)
    post_image = claimed_image(post, db)
    post_props = post_image["properties"]
    if (_read_relation_ids_checked(post_props, S.PROP_MASTER_RELATION) != [master_id]
            or not _relation_complete(post_props, S.PROP_MASTER_RELATION)
            or {k: v for k, v in post_props.items() if k != S.PROP_MASTER_RELATION}
            != {k: v for k, v in fp.items() if k != S.PROP_MASTER_RELATION}
            or {k: v for k, v in post_image.items() if k != "properties"}
            != {k: v for k, v in image.items() if k != "properties"}):
        raise RuntimeError("relation fullPOST不一致。pending保持・再PATCH禁止")
    completed = {**pending, "status": "completed", "pre_archive": pre_archive,
                 "post": post_image, "post_sha256": hashlib.sha256(_financial_relation_json(post_image)).hexdigest(),
                 "finished_at": now_jst().isoformat()}
    completed["post_archive"] = physical(completed, "post")
    raw_bucket.put_json_conditional(key, completed, etag=etag)
    if raw_bucket.get_json(key) != (completed, True):
        raise RuntimeError("relation completed永続readback不一致。再PATCH禁止")
    return "repaired"



def reconcile_financial_master_pre_rejection(client, settings, proof: dict, *, raw_bucket,
                                             archive: Callable) -> str:
    """明示した既知URL400の旧controlだけを一回CAS消費し、正常tailへ進む。"""
    from ..licensing import LicenseTag  # noqa: PLC0415

    if settings.dry_run or raw_bucket is None:
        raise ValueError("reconcileは実CloudStore/明示証跡が必要")
    code, page_id, key = proof["code"], proof["financialPageId"], proof["controlKey"]
    pending, body, etag = raw_bucket.get_json_with_etag(key, max_bytes=1024 * 1024)
    if (hashlib.sha256(body).hexdigest() != proof["oldPendingSha256"]
            or pending != proof["oldPending"]
            or _financial_relation_json(pending) != body):
        raise RuntimeError("旧control原bytesが不一致/消費済み。reconcile再入禁止")
    pre = client.get_page(page_id)
    image = _financial_relation_image(pre, settings.db_id("financials"))
    if image != pending["pre"] or UUID(pre["id"]) != UUID(page_id):
        raise RuntimeError("旧金融fullPREが変化。reconcile禁止")
    masters = client.query_database(settings.db_id("stock_master"),
                                    filter=stock_master_filter(code), strict=True)
    if len(masters) != 1:
        raise RuntimeError("reconcile fresh masterが不在/非一意")
    master = masters[0]
    master_image = _financial_relation_image(master, settings.db_id("stock_master"))
    mp = master_image["properties"]
    master_raw_ids = _read_relation_ids_checked(mp, S.PROP_RAW_RELATION)
    _relation_require(master_raw_ids is not None and len(master_raw_ids) == 1,
                      "fresh masterの元Provenanceが不完全")
    fetched_at = datetime.fromisoformat(_read_date_start(mp, S.PROP_FETCHED_AT))
    _relation_require(fetched_at.tzinfo is not None and fetched_at <= now_jst(),
                      "fresh masterの源時計が未資格")
    data_date = _read_date_start(mp, S.PROP_DATA_DATE)
    _relation_require(type(mp[S.MASTER_PROP_LISTED]["checkbox"]) is bool,
                      "fresh masterの上場状態が不明")
    record = StockMasterRecord(
        code=_text(mp[S.MASTER_PROP_CODE], "rich_text"),
        name=_text(mp[S.MASTER_PROP_NAME], "title"),
        edinet_code=_text(mp[S.MASTER_PROP_EDINET_CODE], "rich_text"),
        listed=mp[S.MASTER_PROP_LISTED]["checkbox"],
        provenance=Provenance(
            source=Source(_read_select_name(mp, S.PROP_SOURCE)),
            license_tag=LicenseTag(_read_select_name(mp, S.PROP_LICENSE_TAG)),
            data_date=None if data_date is None else date.fromisoformat(data_date),
            fetched_at=fetched_at, raw_page_id=master_raw_ids[0],
            quality=DataQuality(_read_select_name(mp, S.PROP_QUALITY)),
        ),
    )
    raw_identity, native = _financial_relation_native(client, settings, pre, master, record)
    if (record.code != code or UUID(master["id"]) != UUID(pending["master_page_id"])
            or raw_identity != pending["raw"] or native != pending["native"]):
        raise RuntimeError("旧主体/native/原本が不一致。reconcile禁止")
    consumed = {**pending, "reconcile": {
        "proof_sha256": proof["proofSha256"], "old_pending_sha256": proof["oldPendingSha256"],
        "started_at": now_jst().isoformat(),
    }}
    # ACK後だけtailへ進む。R2 CAS unknownはoperator STOP（不適用なら旧SHAが残り得る）。
    new_etag = raw_bucket.put_json_conditional(key, consumed, etag=etag)
    return _finish_financial_master_relation(
        client, settings, pre, image, master, master_image, raw_identity, consumed,
        key, new_etag, raw_bucket=raw_bucket, archive=archive, pre_payload=pending,
    )


def sync_financial_master_relations(client, settings, records: list[StockMasterRecord],
                                    *, raw_bucket, archive: Callable, on_hold: Callable) -> dict:
    """月次の選択コードだけ×empty filter。新master以外も次月に再確認する。"""
    if not records:
        return {"examined": 0, "repaired": 0, "held": 0, "planned": 0, "already_linked": 0}
    by_code = {record.code: record for record in records}
    if len(by_code) != len(records) or any(
        parse_stock_code(code) != code or code == "0000" for code in by_code
    ):
        raise ValueError("relation同期の選択コードが非正準/重複")
    if settings.dry_run:
        logger.info("dry-run: ③主relationの実資格/保管/PATCHは未実施")
        return {"examined": 0, "repaired": 0, "held": 0, "planned": 0, "already_linked": 0}
    names = (S.FIN_PROP_CODE, S.FIN_PROP_PERIOD_END, S.FIN_PROP_DISCLOSURE_TYPE,
             S.FIN_PROP_CONSOLIDATED, S.PROP_RAW_RELATION, S.PROP_MASTER_RELATION, S.PROP_SOURCE)
    schema = client.retrieve_database(settings.db_id("financials"))["properties"]
    projection = [schema[name]["id"] for name in names]
    counts = {"examined": 0, "repaired": 0, "held": 0, "planned": 0, "already_linked": 0}
    codes, seen = list(by_code), set()
    for offset in range(0, len(codes), 50):
        chunk = codes[offset:offset + 50]
        # 一chunkを全paginationしてからPATCH。empty集合を変更しつつcursorを進めない。
        pages = client.query_database(settings.db_id("financials"), filter={"and": [
            {"or": [{"property": S.FIN_PROP_CODE, "rich_text": {"equals": code}} for code in chunk]},
            {"property": S.PROP_MASTER_RELATION, "relation": {"is_empty": True}},
        ]}, filter_properties=projection, strict=True)
        for page in pages:
            props = _active(page, settings.db_id("financials"))
            code = _text(props[S.FIN_PROP_CODE], "rich_text")
            if (page["id"] in seen or code not in chunk
                    or _read_relation_ids_checked(props, S.PROP_MASTER_RELATION) != []
                    or not _relation_complete(props, S.PROP_MASTER_RELATION)):
                raise ValueError("財務empty queryの重複/範囲/形状が不正")
            seen.add(page["id"])
        for page in pages:
            code = _text(page["properties"][S.FIN_PROP_CODE], "rich_text")
            counts["examined"] += 1
            try:
                outcome = repair_financial_master_relation(client, settings, by_code[code], page,
                                                           raw_bucket=raw_bucket, archive=archive)
            except FinancialRelationHold as exc:
                counts["held"] += 1
                on_hold(code, f"③主relation HOLD: {exc}")
            else:
                counts[outcome] += 1
    logger.info("③主relation: %s", counts)
    return counts


# ⑥時系列エクスポート・⑦収集ジョブログは廃止した。
# ⑥の配布物は作らない。⑦の実行履歴は D1 jss_job_runs に一本化した
# (jobs/runner.py が safe_record_job_run で書く)。
