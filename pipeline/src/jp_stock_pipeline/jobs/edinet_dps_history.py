"""edinet_dps_history: 有報の主要指標から年次1株配当の過去分を補充する (#703)。

既に取り込んだ EDINET 本決算の書類 (D1 `jss_financials` に doc_id がある分)
を再取得し、「主要な経営指標等の推移」の当期+過去4期の1株配当を抽出して、
出典 fact (`jss_per_share_facts`) と `jss_financials.dps_actual` の欠けを埋める。

- 原本は通常経路と同じく Notion ⑤ へ物理保管してから構造化する (SHA で
  dedup されるため、既保管の書類は再アップロードにならない)。
- `jss_financials` へは「空欄だけを埋める」+「行が無ければ配当だけの行を
  作る」に限る。既存の値は上書きしない (後年書類の Prior 値は再表示であり、
  分割後の basis が混ざり得るため。出典と文脈は fact 側に残る)。
- 前の期の期末は、当期末から1年ずつ引いて決める (CSV には期間の日付が無い)。決算期を
  変えた会社ではこれが実際の期末と合わないので、その書類だけは日付のある XBRL (type=1)
  を取り、文脈の期末日を使う。日付が読めなければ保存せず失敗にする。
- 決算期の変更は D1 の決算の行から見分けるので、2022年より前の変更は見えない。期末の
  誤りが見つかった書類は、fact の印を 'dps_history_recheck' に変えると、次の実行が
  必ず XBRL の日付で入れ直す。印が recheck のまま残った fact が、誤った期の行である。
- 処理済みの印は fact の diagnostic_reason='dps_history_backfill'。
  再実行は未処理の書類だけを対象にする (再開可能)。
- 毎日動かし、日次の取込と過去分の補完で新しく入った有報を拾う。既定の上限は
  1回300書類。提出が集中する6月 (月に約3,900書類) は、約2週間かけて追いつく。
- 処理順は会社ごとの最古書類を先に回す。1通で過去4期が伸びるのは最古の
  書類で、中間の書類はほぼ重複するため、同じ実行回数で届く会社数と
  系列の深さが最大になる。
- 本文取得で EDINET が 404 を返した書類は台帳 `edinet_dps_source_absence`
  に観測を残す。異なる JST 日で3日以上・48時間以上にわたり不在なら
  「原本の恒久不在」として対象から分け、件数と doc_id をログに出し続ける
  (ir_pdf_source_absence と同じ基準)。単一観測では終端にしない。
"""

from __future__ import annotations

import logging
from collections import defaultdict
from datetime import UTC, date, datetime

from ..cloud_store import per_share_facts, source_absence
from ..cloud_store.d1 import D1Error, D1Store
from ..collectors import edinet
from ..convert import xbrl_to_csv
from ..http import FetchError
from ..licensing import source_license
from ..models import JST, ConvertStatus, Source, now_jst
from ..notion import file_upload
from ..transform.normalize import _shift_years, extract_dps_history
from .runner import JobContext, build_parser, main_exit, run_job
from .scheduled import assert_scheduled_source, source_request_options

logger = logging.getLogger(__name__)

JOB_NAME = "edinet_dps_history"
MARKER_REASON = "dps_history_backfill"
RECHECK_REASON = "dps_history_recheck"
DEFAULT_LIMIT = 300
_LICENSE_TAG = source_license(Source.EDINET).value

_TARGETS_SQL = (
    "SELECT doc_id, code, fiscal_period_end, consolidated, disclosed_at,"
    " stock_id, data_date, raw_page_id,"
    " EXISTS (SELECT 1 FROM jss_per_share_facts f"
    "   WHERE f.doc_id = jss_financials.doc_id AND f.metric = 'dps_actual'"
    f"   AND f.diagnostic_reason = '{RECHECK_REASON}') AS recheck"
    " FROM jss_financials"
    " WHERE source = 'EDINET' AND disclosure_type = '本決算'"
    " AND doc_id IS NOT NULL AND doc_id <> ''"
    " AND NOT EXISTS (SELECT 1 FROM jss_per_share_facts f"
    "   WHERE f.doc_id = jss_financials.doc_id AND f.metric = 'dps_actual'"
    f"   AND f.diagnostic_reason = '{MARKER_REASON}')"
    f" AND NOT {source_absence.terminal_exists(source_absence.EDINET_DPS, 'jss_financials.doc_id')}"
    " GROUP BY doc_id ORDER BY disclosed_at ASC"
)

_EXISTING_SQL = (
    "SELECT dps_actual FROM jss_financials"
    " WHERE code = ? AND fiscal_period_end = ?"
    " AND disclosure_type = '本決算' AND consolidated = ?"
)

_FILL_SQL = (
    "UPDATE jss_financials SET dps_actual = ?"
    " WHERE code = ? AND fiscal_period_end = ?"
    " AND disclosure_type = '本決算' AND consolidated = ? AND dps_actual IS NULL"
)

_INSERT_SQL = (
    "INSERT INTO jss_financials"
    " (code, fiscal_period_end, disclosure_type, stock_id, consolidated,"
    " dps_actual, disclosed_at, doc_id, raw_sha256, source, license_tag,"
    " data_date, fetched_at, quality, raw_page_id)"
    " VALUES (?, ?, '本決算', ?, ?, ?, ?, ?, ?, 'EDINET', ?, ?, ?, '正常', ?)"
)


# 決算の値を持つ本決算の行 = その会社が実際に締めた期末。配当だけの行は数えない。
_REAL_ENDS_SQL = (
    "SELECT DISTINCT fiscal_period_end FROM jss_financials"
    " WHERE code = ? AND disclosure_type = '本決算'"
    " AND (net_sales IS NOT NULL OR net_income IS NOT NULL OR eps IS NOT NULL"
    " OR bps IS NOT NULL OR roe_pct IS NOT NULL OR equity_ratio_pct IS NOT NULL"
    " OR cf_operating IS NOT NULL OR accounting_standard IS NOT NULL)"
)
# 1年の決算期間の日数。最初の期や決算期を変えた期は、これより短いか長い。
_YEAR_DAYS = range(360, 372)
_PRIOR_YEARS = 4


def _changed_year_end(doc: dict, period_end: date, real_ends: set[date]) -> bool:
    """当期末から1年ずつ引いた日が、前の期の期末にならない会社か。"""
    start = doc.get("periodStart")
    if not start or (period_end - date.fromisoformat(start)).days + 1 not in _YEAR_DAYS:
        return True
    expected = {_shift_years(period_end, n) for n in range(_PRIOR_YEARS + 1)}
    return any(min(expected) <= end <= period_end and end not in expected for end in real_ends)


def _with_real_period_ends(tidy, history: list[dict]) -> list[dict]:
    """期末を、XBRL の文脈に書かれた日付へ置き換える。1つに決まらなければ失敗にする。"""
    out = []
    for item in history:
        rows = tidy[tidy["context_ref"].isin(item["context_refs"])]
        ends = set(rows["period_end"])
        if len(ends) != 1 or "" in ends:
            raise ValueError(f"文脈の期末日を1つに決められない: {item['context_refs']} {sorted(ends)}")
        out.append({**item, "fiscal_period_end": date.fromisoformat(ends.pop())})
    return out


def _is_source_not_found(exc: Exception) -> bool:
    """EDINET 書類本文取得が 404 Not Found を返した失敗か。

    collectors.edinet.fetch_document はエラー JSON を本文ごと FetchError に
    含める。404 以外 (通信失敗・形式不正) は不在とみなさない。
    """
    text = str(exc)
    return "書類取得エラーレスポンス" in text and (
        '"status": "404"' in text or '"status":"404"' in text
    )


def _record_absence(store: D1Store, target: dict, *, now: datetime) -> None:
    """本文404の観測を台帳へ残す。"""
    source_absence.record(
        store, source_absence.EDINET_DPS,
        doc_id=target["doc_id"], code=target["code"], now=now)


def _resolve_absence(store: D1Store, doc_id: str, *, now: datetime) -> None:
    """取得できた書類の不在観測を解消済みにする。"""
    source_absence.resolve(store, source_absence.EDINET_DPS, doc_id=doc_id, now=now)


def _prioritize_by_company(valid: list[tuple[date, dict]]) -> list[tuple[date, dict]]:
    """会社ごとの提出順位で並べ替える (最古が全社分そろってから2番目へ)。

    入力は disclosed_at 昇順前提。同順位内は入力順 (提出の古い順) を保つ。
    """
    seen: dict[str, int] = {}
    ranked: list[tuple[int, tuple[date, dict]]] = []
    for item in valid:
        code = str(item[1].get("code"))
        rank = seen.get(code, 0)
        seen[code] = rank + 1
        ranked.append((rank, item))
    ranked.sort(key=lambda pair: pair[0])
    return [item for _, item in ranked]


def _submit_date(disclosed_at: object) -> date | None:
    if not isinstance(disclosed_at, (int, float)) or isinstance(disclosed_at, bool):
        return None
    return datetime.fromtimestamp(int(disclosed_at), tz=UTC).astimezone(JST).date()


def _fetch_tidy(ctx: JobContext, doc: dict, code: str, data_date: date | None,
                *, dated: bool = False):
    """edinet_daily._fetch_financial_tidy と同じ取得 (ROA 原表の差し替えはしない)。

    dated=True は、期間の日付を持つ XBRL を必ず取る。
    """
    assert_scheduled_source(ctx.args, now_jst())
    doc_id = doc["docID"]
    csv_flag = doc.get("csvFlag")
    if csv_flag == "1" and not dated:
        artifact = edinet.fetch_document(
            ctx.settings, doc_id, 5, code=code, data_date=data_date,
            **source_request_options(ctx.args),
        )
        parser = xbrl_to_csv.edinet_csv_zip_to_tidy
    elif csv_flag in ("0", "1"):
        artifact = edinet.fetch_document(
            ctx.settings, doc_id, 1, code=code, data_date=data_date,
            **source_request_options(ctx.args),
        )
        parser = xbrl_to_csv.xbrl_zip_to_tidy
    else:
        raise FetchError("EDINET 一覧の CSV 提供フラグが未取得・不正")
    tidy = None
    try:
        tidy = parser(artifact.local_path.read_bytes(), code, doc_id)
        xbrl_to_csv.write_tidy(tidy, artifact)
    except Exception:
        logger.exception("tidy 変換失敗 (原本は保全): doc_id=%s", doc_id)
        artifact.convert_status = ConvertStatus.FAILED
    return artifact, tidy


def _fact_rows(target: dict, history: list[dict], *, raw_sha256: str, fetched_at: int):
    base = {
        "code": target["code"],
        "disclosure_type": "本決算",
        "metric": "dps_actual",
        "doc_id": target["doc_id"],
        "split_basis": "unknown",
        "check_status": "not_checkable",
        "check_reason": None,
        "diagnostic_status": "value",
        "diagnostic_reason": MARKER_REASON,
        "disclosed_at": target["disclosed_at"],
        "raw_sha256": raw_sha256,
        "source": "EDINET",
        "license_tag": _LICENSE_TAG,
        "fetched_at": fetched_at,
    }
    rows = []
    for item in history:
        row = {
            **base,
            "fiscal_period_end": item["fiscal_period_end"].isoformat(),
            "consolidated": item["consolidated"],
            "value": item["value"],
            "element": item["element"],
            "element_scope": item["consolidated"],
            "context_refs": "|".join(item["context_refs"]),
            "source_context_kind": item["source_context_kind"],
        }
        rows.append([row[c] for c in per_share_facts.COLUMNS])
    if not rows:
        # 配当要素そのものが無い書類も処理済みの印を残す (再処理の無限ループ防止)。
        row = {
            **base,
            "fiscal_period_end": target["fiscal_period_end"],
            "consolidated": target["consolidated"],
            "value": None,
            "element": None,
            "element_scope": "不明",
            "context_refs": None,
            "source_context_kind": "current",
            "diagnostic_status": "null",
        }
        rows.append([row[c] for c in per_share_facts.COLUMNS])
    return rows


def _apply_history(store: D1Store, target: dict, history: list[dict], *,
                   raw_sha256: str, raw_page_id: str | None, fetched_at: int) -> tuple[int, int]:
    filled = inserted = 0
    for item in history:
        period = item["fiscal_period_end"].isoformat()
        params = [target["code"], period, item["consolidated"]]
        existing = store.query(_EXISTING_SQL, params)
        if existing:
            if existing[0].get("dps_actual") is None:
                store.query(_FILL_SQL, [item["value"], *params])
                filled += 1
            continue
        store.query(_INSERT_SQL, [
            target["code"], period, target["stock_id"], item["consolidated"],
            item["value"], target["disclosed_at"], target["doc_id"], raw_sha256,
            _LICENSE_TAG, target["data_date"], fetched_at, raw_page_id,
        ])
        inserted += 1
    return filled, inserted


def _process_target(ctx: JobContext, store: D1Store, target: dict, doc: dict,
                    *, sha_map: dict[str, str] | None, submit_day: date) -> None:
    doc_id = target["doc_id"]
    period_end = date.fromisoformat(str(target["fiscal_period_end"]))
    real_ends = {
        date.fromisoformat(row["fiscal_period_end"])
        for row in store.query(_REAL_ENDS_SQL, [target["code"]])
    }
    dated = bool(target["recheck"]) or _changed_year_end(doc, period_end, real_ends)
    artifact, tidy = _fetch_tidy(ctx, doc, target["code"], submit_day, dated=dated)
    raw_page_id = ctx.upload_raw(artifact, sha_map=sha_map, sha_map_date=submit_day)
    if tidy is None:
        raise FetchError(f"tidy 変換失敗のため抽出できない: doc_id={doc_id}")
    history = extract_dps_history(tidy, fiscal_period_end=period_end)
    if dated:
        history = _with_real_period_ends(tidy, history)
    fetched_at = int(now_jst().timestamp())
    per_share_facts.write(store, _fact_rows(
        target, history, raw_sha256=artifact.sha256, fetched_at=fetched_at))
    filled, inserted = _apply_history(
        store, target, history,
        raw_sha256=artifact.sha256, raw_page_id=raw_page_id, fetched_at=fetched_at)
    logger.info(
        "doc_id=%s code=%s 抽出%d期 (空欄補充%d・新規行%d)%s",
        doc_id, target["code"], len(history), filled, inserted,
        " 期末は XBRL の日付" if dated else "")
    ctx.add_success(1)


def execute(ctx: JobContext) -> None:
    if ctx.settings.dry_run:
        logger.info("dry-run: 取得・書込は行わない")
        return
    store = D1Store(ctx.settings.cloud_store, writer=JOB_NAME)
    terminal_absent = source_absence.terminal_doc_ids(store, source_absence.EDINET_DPS)
    if terminal_absent:
        logger.warning(
            "原本の恒久不在として対象から分離: %d 件 (%s)",
            len(terminal_absent),
            ", ".join(terminal_absent[:10]),
        )
    targets = store.query(_TARGETS_SQL)
    limit = ctx.args.limit if ctx.args.limit is not None else DEFAULT_LIMIT
    valid: list[tuple[date, dict]] = []
    for target in targets:
        submit_day = _submit_date(target.get("disclosed_at"))
        if submit_day is None:
            ctx.add_failure(str(target.get("doc_id")), "disclosed_at が無いため提出日を確定できない")
            continue
        valid.append((submit_day, target))
    selected = _prioritize_by_company(valid)[:limit]
    logger.info("対象書類 %d / 未処理 %d 件 (上限 %d)", len(selected), len(valid), limit)
    by_day: dict[date, list[dict]] = defaultdict(list)
    for submit_day, target in selected:
        by_day[submit_day].append(target)
    for submit_day in sorted(by_day):
        try:
            sha_map = file_upload.load_raw_page_map(
                ctx.client, ctx.settings, data_date=submit_day)
        except Exception as exc:  # noqa: BLE001 - 事前マップ失敗時は per-record 検索へ
            logger.warning("⑤ 事前マップ取得失敗 → per-record 検索: %s", exc)
            sha_map = None
        assert_scheduled_source(ctx.args, now_jst())
        list_artifact, docs = edinet.list_documents(
            ctx.settings, submit_day, **source_request_options(ctx.args))
        ctx.upload_raw(list_artifact, sha_map=sha_map, sha_map_date=submit_day)
        by_id = {d.get("docID"): d for d in docs}
        for target in by_day[submit_day]:
            doc = by_id.get(target["doc_id"])
            if doc is None:
                ctx.add_failure(target["doc_id"], "提出日の一覧に対象書類が無い")
                continue
            try:
                _process_target(ctx, store, target, doc, sha_map=sha_map, submit_day=submit_day)
                _resolve_absence(store, target["doc_id"], now=now_jst())
            except (FetchError, D1Error, ValueError) as exc:
                if isinstance(exc, FetchError) and _is_source_not_found(exc):
                    _record_absence(store, target, now=now_jst())
                ctx.add_failure(target["doc_id"], str(exc))


def main(argv: list[str] | None = None, *, env: dict[str, str] | None = None) -> int:
    parser = build_parser("EDINET 有報の主要指標から年次1株配当の過去分を補充 (#703)")
    return run_job(JOB_NAME, execute, argv, parser=parser, env=env)


if __name__ == "__main__":
    main_exit(main())
