"""取得元に原本が無かった (404) 書類の観測台帳。

1 回の 404 では「無い」と決めない。異なる JST 日で 3 日以上・48 時間以上に
わたって無いままの書類だけを「原本の恒久不在」として対象から分ける
（適時開示 PDF の `ir_pdf_source_absence` と同じ基準）。分けた書類も件数と
書類 ID はログに出し続ける。取得できたら解消を記録し、対象へ戻す。

表の列は doc_id / code / first_seen_at / last_seen_at / last_seen_date /
observed_days / resolved_at で共通（定義は src/shared/db/core-schema.ts）。
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime

from .d1 import D1Store

logger = logging.getLogger(__name__)

EDINET_DPS = "edinet_dps_source_absence"
TDNET_XBRL = "tdnet_xbrl_source_absence"
_TABLES = frozenset({EDINET_DPS, TDNET_XBRL})


def _table(name: str) -> str:
    if name not in _TABLES:
        raise ValueError(f"原本不在の台帳ではない表: {name!r}")
    return name


def _terminal_condition(alias: str) -> str:
    """恒久不在とみなす条件（SQL の述語）。"""
    return (
        f"{alias}.resolved_at IS NULL AND {alias}.observed_days >= 3"
        f" AND (julianday({alias}.last_seen_at) - julianday({alias}.first_seen_at))"
        " * 86400 >= 172800"
    )


def terminal_exists(table: str, doc_id_column: str) -> str:
    """`doc_id_column` の書類が恒久不在なら真になる EXISTS 述語。"""
    return (
        f"EXISTS (SELECT 1 FROM {_table(table)} a"
        f" WHERE a.doc_id = {doc_id_column} AND {_terminal_condition('a')})"
    )


def terminal_doc_ids(store: D1Store, table: str) -> list[str]:
    """恒久不在とみなした書類 ID。"""
    rows = store.query(
        f"SELECT a.doc_id FROM {_table(table)} a"
        f" WHERE {_terminal_condition('a')} ORDER BY a.doc_id"
    )
    return [str(row["doc_id"]) for row in rows]


def open_doc_ids(store: D1Store, table: str) -> set[str]:
    """不在を観測したまま、まだ取得できていない書類 ID（恒久不在を含む）。"""
    rows = store.query(f"SELECT doc_id FROM {_table(table)} WHERE resolved_at IS NULL")
    return {str(row["doc_id"]) for row in rows}


def record(store: D1Store, table: str, *, doc_id: str, code: str, now: datetime) -> None:
    """404 の観測を残す。同じ JST 日の再観測は 1 日として数える。

    台帳は運用メタデータなので、記録の失敗はログに残して本処理を止めない。
    """
    seen_at = now.astimezone(UTC).isoformat()
    try:
        store.query(
            f"INSERT INTO {_table(table)}"
            " (doc_id, code, first_seen_at, last_seen_at, last_seen_date, observed_days, resolved_at)"
            " VALUES (?, ?, ?, ?, ?, 1, NULL)"
            " ON CONFLICT(doc_id) DO UPDATE SET"
            " observed_days = observed_days"
            " + CASE WHEN last_seen_date <> excluded.last_seen_date THEN 1 ELSE 0 END,"
            " last_seen_at = excluded.last_seen_at,"
            " last_seen_date = excluded.last_seen_date,"
            " resolved_at = NULL",
            [doc_id, code, seen_at, seen_at, now.date().isoformat()],
        )
    except Exception:  # noqa: BLE001 - 台帳は運用メタデータ
        logger.exception("原本不在の台帳記録に失敗: doc_id=%s", doc_id)


def resolve(store: D1Store, table: str, *, doc_id: str, now: datetime) -> None:
    """取得できた書類の不在観測を解消済みにする。失敗はログのみ。"""
    try:
        store.query(
            f"UPDATE {_table(table)} SET resolved_at = ?"
            " WHERE doc_id = ? AND resolved_at IS NULL",
            [now.astimezone(UTC).isoformat(), doc_id],
        )
    except Exception:  # noqa: BLE001 - 台帳は運用メタデータ
        logger.exception("原本不在の解消記録に失敗: doc_id=%s", doc_id)


__all__ = [
    "EDINET_DPS", "TDNET_XBRL", "open_doc_ids", "record", "resolve",
    "terminal_doc_ids", "terminal_exists",
]
