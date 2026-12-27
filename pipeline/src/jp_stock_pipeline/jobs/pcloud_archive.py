"""pcloud_archive: 控えを R2 から pCloud へ写し、台帳と実体を照合して目録を作り直す。

R2 に置くのは、画面・API が都度読むものと、ジョブの現在状態だけにする。原本は
取得時に pCloud へ直接入る (cloud_store/sink.py)。Notion 更新の控え（更新前の
全文と完了記録の組。scripts/mechanical-publishing/shared-writer.ts）だけは、
排他のためにいったん R2 へ書く必要があるので、完了から KEEP_DAYS 日たった組を
あとから写す。

1 回の実行で行うこと:

1. 完了済みの控えを pCloud へ保存し、SHA-1 を照合する。
2. D1 の原本台帳で pCloud 保管とされている全ファイルが、台帳どおりのサイズで
   実在するかを照合する（台帳だけ書き換わって実体が無い状態を見逃さない）。
3. 人が探せるように、目録 (CSV) と説明文を作り直す。

目録に載った控えは照合済みなので、次回は読み直さない。R2 からは何も消さない。
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import logging
import re
import time
from collections import Counter, defaultdict
from collections.abc import Iterable
from datetime import datetime, timedelta

from ..cloud_store.d1 import D1Store
from ..cloud_store.keys import SHA_PREFIX_LEN
from ..cloud_store.pcloud import PCloudError, PCloudStore
from ..cloud_store.r2 import R2Store
from ..collectors.tdnet_yanoshin import doc_id_from_document_url
from ..models import JST, Source, now_jst
from .runner import STATUS_VERIFIED_NO_CHANGE, JobContext, build_parser, main_exit, run_job

logger = logging.getLogger(__name__)

JOB_NAME = "pcloud_archive"

OPERATIONS_PREFIX = "mechanical-publishing/v1/operations/"
# 直近の控えは、更新のやり直しや調査で開くことがあるので R2 に残す。
KEEP_DAYS = 7
DEFAULT_BUDGET_MINUTES = 60.0
README_KEY = "はじめに.txt"
RECORD_CATALOG_KEY = "目録/Notion更新の控え.csv"

_PAGE = 5000
_OPERATION_KEY_RE = re.compile(
    re.escape(OPERATIONS_PREFIX) + r"([0-9a-f]{64})/(request|completed)\.json"
)
_STOCK_CODE_RE = re.compile(r"[0-9][0-9A-Z]{3}")

RECORD_KINDS = {
    "supplement-create": "銘柄マスタ補足の新規作成",
    "supplement-update": "銘柄マスタ補足の更新",
    "yutai-summary": "優待の要約の更新",
    "yutai-source-import": "優待データの取込",
}
RECORD_COLUMNS = (
    "完了日時", "種類", "銘柄コード", "銘柄名", "NotionページID",
    "置き場所", "更新前の全文のサイズ", "更新前の全文のSHA-256",
)

DATASET_NAMES = {
    ("EDINET", "csv"): "有価証券報告書などのCSV一式",
    ("EDINET", "pdf"): "有価証券報告書などのPDF",
    ("EDINET", "xbrl"): "有価証券報告書などのXBRL一式",
    ("EDINET", "documents_list"): "その日に提出された書類の一覧",
    ("EDINET", "codelist"): "EDINETコードの一覧",
    ("EDINET", "codelist-identity-derived"): "EDINETコード一覧から作った対応表",
    ("TDnet", "tdnet_xbrl"): "決算短信のXBRL一式",
    ("TDnet", "tdnet_list"): "適時開示の一覧（やのしん）",
    ("TDnet", "tdnet_official_list"): "適時開示の一覧（TDnet公式）",
    ("yfinance", "daily_prices_batch"): "株価の一括取得",
    ("yfinance", "valuation"): "株価指標",
    ("日証金", "zandaka"): "貸借取引の残高",
    ("日証金", "meigara"): "貸借銘柄の一覧",
    ("計算", "financial-master-pre"): "財務と銘柄マスタのひも付け（更新前）",
    ("計算", "financial-master-post"): "財務と銘柄マスタのひも付け（更新後）",
}
RAW_COLUMNS = (
    "日付", "銘柄コード", "銘柄名", "書類名", "データの種類", "サイズ",
    "置き場所", "変換後のファイル", "書類ID", "取得日時", "SHA-256",
)

README_TEXT = """\
kabulab のデータ保管庫（はじめに）

ここには、画面や API が直接は読まない「元のファイル」と「更新の控え」を置いています。
画面と API が読むデータ（株価、信用残・空売り、品貸料率、自社株買いのPDF）は
Cloudflare R2 にあり、ここにはありません。

■ 探し方
「目録」フォルダの CSV を Excel などで開き、銘柄コード・銘柄名・日付で探してください。
「置き場所」の列が、このフォルダから見たファイルの場所です。

■ フォルダの意味
目録/                 何がどこにあるかの一覧（自動で作り直されます）
raw/edinet/           EDINET から取得した有価証券報告書など（CSV・PDF・XBRL）と提出一覧
raw/tdnet/            TDnet の決算短信XBRLと適時開示の一覧
raw/yfinance/         以前 yfinance から取得した株価と株価指標（今は取得していません）
raw/_/zandaka/        日証金の貸借取引残高（「_」は日証金と計算結果のフォルダ名です）
raw/_/meigara/        日証金の貸借銘柄一覧
raw/_/financial-master-pre/ , financial-master-post/
                      Notion で財務と銘柄マスタをひも付けたときの更新前・更新後の控え
derived/              raw と同じ場所分けで、読みやすく変換したファイル（CSV など）
mechanical-publishing/v1/operations/
                      Notion のページを自動更新する直前の全文（request.json）と完了記録（completed.json）
r2-snapshots/2026-12-12/
                      2026-12-12 に R2 から移したときの一括ファイル（中身は raw と derived に展開済み）

■ フォルダ名の並び
raw/取得元/データの種類/年/日付/銘柄コード/書類ID/内容の識別子.拡張子
日付が分からないものは nodate に入っています。

■ お願い
ファイルの移動や名前の変更をすると、台帳（データベース）と場所が合わなくなります。
毎週の点検が知らせるので、必要なときは台帳も一緒に直してください。
"""


def _csv_bytes(columns: tuple[str, ...], rows: Iterable[dict]) -> bytes:
    """Excel が文字化けせずに開ける CSV（BOM 付き UTF-8）。"""
    buffer = io.StringIO()
    writer = csv.DictWriter(buffer, fieldnames=columns, lineterminator="\r\n")
    writer.writeheader()
    writer.writerows(rows)
    return buffer.getvalue().encode("utf-8-sig")


def _read_csv(pcloud: PCloudStore, key: str, columns: tuple[str, ...]) -> dict[str, dict]:
    """前回の目録を「置き場所」で引けるようにする。まだ無ければ空。"""
    body = pcloud.get_bytes(key)
    if body is None:
        return {}
    reader = csv.DictReader(io.StringIO(body.decode("utf-8-sig"), newline=""))
    if tuple(reader.fieldnames or ()) != columns:
        raise ValueError(f"目録の列が想定と違う: {key} {reader.fieldnames}")
    return {row["置き場所"]: row for row in reader}


# ---------------------------------------------------------------------------
# 1. 完了済みの控え
# ---------------------------------------------------------------------------

def _plain_text(prop: dict, kind: str) -> str:
    return "".join(part["plain_text"] for part in prop[kind])


def record_row(operation: str, request: bytes, completed: bytes) -> dict:
    """控え 1 組の目録行。完了記録と中身が対応しなければ ValueError。"""
    done = json.loads(completed)
    digest = hashlib.sha256(request).hexdigest()
    if done["snapshotSha256"] != digest:
        raise ValueError(f"控えの中身が完了記録の SHA-256 と一致しない: {operation}")
    if done["kind"] not in RECORD_KINDS:
        raise ValueError(f"知らない種類の控え: {done['kind']!r} ({operation})")
    code = name = page_id = ""
    if done["kind"] == "supplement-update":
        page = json.loads(request)["page"]
        code = _plain_text(page["properties"]["銘柄コード"], "rich_text")
        name = _plain_text(page["properties"]["銘柄名"], "title")
        page_id = page["id"]
    finished = datetime.fromisoformat(done["at"].replace("Z", "+00:00")).astimezone(JST)
    return {
        "完了日時": finished.strftime("%Y-%m-%d %H:%M:%S"),
        "種類": RECORD_KINDS[done["kind"]],
        "銘柄コード": code,
        "銘柄名": name,
        "NotionページID": page_id,
        "置き場所": f"{OPERATIONS_PREFIX}{operation}/",
        "更新前の全文のサイズ": len(request),
        "更新前の全文のSHA-256": digest,
    }


def finished_operations(objects: Iterable[dict], *, before: datetime) -> tuple[list[str], int]:
    """before までに完了した控えの ID（古い順）と、完了記録が無い控えの数。"""
    found: dict[str, dict[str, datetime]] = defaultdict(dict)
    for entry in objects:
        match = _OPERATION_KEY_RE.fullmatch(entry["key"])
        if match is None:
            raise ValueError(f"控えのフォルダに想定外のファイルがある: {entry['key']}")
        found[match.group(1)][match.group(2)] = entry["last_modified"]
    finished = {
        operation: parts["completed"]
        for operation, parts in found.items()
        if set(parts) == {"request", "completed"} and parts["completed"] < before
    }
    unfinished = sum(1 for parts in found.values() if set(parts) != {"request", "completed"})
    return sorted(finished, key=lambda operation: (finished[operation], operation)), unfinished


def _copy_verified(pcloud: PCloudStore, key: str, body: bytes) -> None:
    saved = pcloud.sha1(key)
    if saved is None:
        pcloud.put_bytes(key, body, content_type="application/json")  # 保存時に SHA-1 を照合する
    elif saved != hashlib.sha1(body).hexdigest():
        raise PCloudError(f"pCloud に中身の違う同名ファイルがある。上書きしない: {key}")


def archive_records(
    ctx: JobContext, r2: R2Store, pcloud: PCloudStore, *, deadline: float
) -> None:
    before = now_jst() - timedelta(days=KEEP_DAYS)
    finished, unfinished = finished_operations(r2.list_objects(OPERATIONS_PREFIX), before=before)
    rows = _read_csv(pcloud, RECORD_CATALOG_KEY, RECORD_COLUMNS)
    pending = [op for op in finished if f"{OPERATIONS_PREFIX}{op}/" not in rows]
    if ctx.args.limit is not None:
        pending = pending[: ctx.args.limit]
    logger.info(
        "Notion更新の控え: 完了から%d日たった %d 組のうち未保管 %d 組（完了記録なし %d 組は R2 に残す）",
        KEEP_DAYS, len(finished), len(pending), unfinished,
    )
    if ctx.settings.dry_run:
        return
    added = 0
    for position, operation in enumerate(pending):
        if time.monotonic() >= deadline:
            logger.info("時間切れ。残り %d 組は次回へ", len(pending) - position)
            break
        bodies = {}
        for name in ("request", "completed"):
            body = r2.get_bytes(f"{OPERATIONS_PREFIX}{operation}/{name}.json")
            if body is None:
                raise RuntimeError(f"一覧にあった控えを R2 から読めない: {operation}/{name}.json")
            bodies[name] = body
        row = record_row(operation, bodies["request"], bodies["completed"])
        for name, body in bodies.items():
            _copy_verified(pcloud, f"{OPERATIONS_PREFIX}{operation}/{name}.json", body)
        rows[row["置き場所"]] = row
        added += 1
        ctx.add_success()
    if added:
        ordered = sorted(rows.values(), key=lambda row: (row["完了日時"], row["置き場所"]))
        pcloud.put_bytes(
            RECORD_CATALOG_KEY, _csv_bytes(RECORD_COLUMNS, ordered), content_type="text/csv"
        )
    files = pcloud.list_files(OPERATIONS_PREFIX)
    for place, row in rows.items():
        if (
            files.get(f"{place}request.json") != int(row["更新前の全文のサイズ"])
            or f"{place}completed.json" not in files
        ):
            ctx.add_failure(place, "目録にある控えが pCloud に無い、またはサイズが違う")
    logger.info("Notion更新の控え: 今回 %d 組を保管。目録は %d 組", added, len(rows))


# ---------------------------------------------------------------------------
# 2. 台帳と実体の照合  3. 原本の目録
# ---------------------------------------------------------------------------

_LEDGER_SQL = (
    "SELECT sha256, r2_key, derived_key, source, datatype, doc_id, code, data_date,"
    " size_bytes, first_fetched_at FROM jss_raw_files"
    " WHERE r2_bucket = ? AND sha256 > ? ORDER BY sha256 LIMIT ?"
)
_TITLE_SQL = (
    "SELECT id, title, document_url FROM ir_disclosures"
    " WHERE xbrl_url IS NOT NULL AND id > ? ORDER BY id LIMIT ?"
)


def load_ledger(store: D1Store, label: str) -> list[dict]:
    rows: list[dict] = []
    last = ""
    while True:
        page = store.query(_LEDGER_SQL, [label, last, _PAGE])
        rows.extend(page)
        if len(page) < _PAGE:
            return rows
        last = page[-1]["sha256"]


def missing_files(ledger: Iterable[dict], files: dict[str, int]) -> list[str]:
    """台帳にあるのに、pCloud に無い（またはサイズが違う）ファイル。"""
    missing = []
    for row in ledger:
        if files.get(row["r2_key"]) != row["size_bytes"]:
            missing.append(row["r2_key"])
        if row["derived_key"] and row["derived_key"] not in files:
            missing.append(row["derived_key"])
    return missing


def _original(key: str) -> str:
    """`raw/` と `derived/` で共通の部分（変換ファイルは原本と同じ木構造に置く）。"""
    folder, _, name = key.split("/", 1)[1].rpartition("/")
    return f"{folder}/{name.partition('.')[0]}"


def unlisted_files(ledger: Iterable[dict], files: Iterable[str]) -> tuple[int, int, int]:
    """台帳から辿れないファイルを数える: (原本, そのうち同じ中身が台帳にあるもの, 変換ファイル)。

    台帳は1つの原本に変換ファイルを1つしか書けない。CSV と Parquet の両方を作る原本では
    片方が必ず台帳に出ないので、変換ファイルは原本が台帳にあれば辿れるものとして数えない。
    """
    rows = list(ledger)
    listed = {row["r2_key"] for row in rows}
    originals = {_original(key) for key in listed}
    contents = {row["sha256"][:SHA_PREFIX_LEN] for row in rows}
    raw = duplicated = derived = 0
    for key in files:
        if key.startswith("derived/"):
            derived += _original(key) not in originals
        elif key not in listed:
            raw += 1
            duplicated += _original(key).rpartition("/")[2] in contents
    return raw, duplicated, derived


def _tdnet_titles(store: D1Store) -> dict[str, str]:
    titles: dict[str, str] = {}
    last = 0
    while True:
        page = store.query(_TITLE_SQL, [last, _PAGE])
        for row in page:
            doc_id = doc_id_from_document_url(row["document_url"])
            if doc_id is not None:
                titles[doc_id] = row["title"]
        if len(page) < _PAGE:
            return titles
        last = page[-1]["id"]


def _edinet_titles(pcloud: PCloudStore, ledger: list[dict], days: set[str]) -> dict[str, str]:
    """提出日の一覧の原本から、書類 ID → 書類名を引く。"""
    titles: dict[str, str] = {}
    for row in ledger:
        if row["datatype"] != "documents_list" or row["data_date"] not in days:
            continue
        body = pcloud.get_bytes(row["r2_key"])
        if body is None:
            raise PCloudError(f"提出一覧の原本が無い: {row['r2_key']}")
        for item in json.loads(body)["results"]:
            if item["docDescription"]:
                titles[item["docID"]] = item["docDescription"]
    return titles


def raw_row(row: dict, *, name: str, title: str) -> dict:
    code = row["code"] or ""
    dataset = (row["source"], row["datatype"])
    fetched = datetime.fromtimestamp(row["first_fetched_at"], tz=JST)
    return {
        "日付": row["data_date"] or "",
        "銘柄コード": code if _STOCK_CODE_RE.fullmatch(code) else "",
        "銘柄名": name,
        "書類名": title,
        "データの種類": DATASET_NAMES[dataset] if dataset in DATASET_NAMES else row["datatype"],
        "サイズ": row["size_bytes"],
        "置き場所": row["r2_key"],
        "変換後のファイル": row["derived_key"] or "",
        "書類ID": row["doc_id"] or "",
        "取得日時": fetched.strftime("%Y-%m-%d %H:%M:%S"),
        "SHA-256": row["sha256"],
    }


def rebuild_raw_catalogs(ctx: JobContext, pcloud: PCloudStore, store: D1Store) -> None:
    ledger = load_ledger(store, pcloud.bucket_label)
    files = {**pcloud.list_files("raw"), **pcloud.list_files("derived")}
    missing = missing_files(ledger, files)
    for key in missing:
        ctx.add_failure(key, "台帳にあるファイルが pCloud に無い、またはサイズが違う")
    raw, duplicated, derived = unlisted_files(ledger, files)
    logger.info(
        "原本の照合: 台帳 %d 件 / 不一致 %d 件 / 台帳に無い原本 %d 件（うち中身が台帳の別の行と同じもの %d 件）"
        " / 原本が台帳に無い変換ファイル %d 件",
        len(ledger), len(missing), raw, duplicated, derived,
    )
    if ctx.settings.dry_run:
        return
    absent = set(missing)
    names = {row["code"]: row["name"] for row in store.query("SELECT code, name FROM core_stocks")}
    by_source: dict[str, list[dict]] = defaultdict(list)
    for row in ledger:
        if row["r2_key"] not in absent:
            by_source[row["source"]].append(row)
    for source, rows in sorted(by_source.items()):
        key = f"目録/{source}.csv"
        previous = _read_csv(pcloud, key, RAW_COLUMNS)
        new = [row for row in rows if row["r2_key"] not in previous]
        documents = [row for row in new if row["doc_id"]]
        titles: dict[str, str] = {}
        if source == Source.EDINET.value and documents:
            titles = _edinet_titles(pcloud, rows, {row["data_date"] for row in documents})
        elif source == Source.TDNET.value and documents:
            titles = _tdnet_titles(store)
        catalog = [
            raw_row(
                row,
                name=names.get(row["code"], ""),
                title=previous[row["r2_key"]]["書類名"] if row["r2_key"] in previous
                else titles.get(row["doc_id"], ""),
            )
            for row in rows
        ]
        catalog.sort(key=lambda item: (item["日付"], item["銘柄コード"], item["置き場所"]))
        pcloud.put_bytes(key, _csv_bytes(RAW_COLUMNS, catalog), content_type="text/csv")
        kinds = Counter(item["データの種類"] for item in catalog)
        logger.info("目録 %s: %d 件 %s", key, len(catalog), dict(kinds))
        ctx.add_success(len(new))
    pcloud.put_bytes(README_KEY, README_TEXT.encode("utf-8-sig"), content_type="text/plain")


def execute(ctx: JobContext) -> None:
    settings = ctx.settings.cloud_store
    if not (settings.r2_enabled() and settings.d1_enabled() and settings.pcloud_enabled()):
        raise RuntimeError("R2・D1・pCloud の設定がすべて必要です")
    r2 = R2Store(settings, settings.bucket_raw, writer=JOB_NAME)
    pcloud = PCloudStore(settings, writer=JOB_NAME, timeout=300.0)
    archive_records(ctx, r2, pcloud, deadline=time.monotonic() + ctx.args.budget_min * 60)
    rebuild_raw_catalogs(ctx, pcloud, D1Store(settings, writer=JOB_NAME))
    if ctx.processed == 0 and ctx.failed == 0:
        ctx.confirm_zero_work(STATUS_VERIFIED_NO_CHANGE)


def main(argv: list[str] | None = None, *, env: dict[str, str] | None = None) -> int:
    parser = build_parser("控えを pCloud へ写し、台帳と実体を照合して目録を作り直す")
    parser.add_argument(
        "--budget-min", type=float, default=DEFAULT_BUDGET_MINUTES,
        help="控えの保管で新しい組に進む時間の上限（分）",
    )
    return run_job(JOB_NAME, execute, argv, parser=parser, env=env)


if __name__ == "__main__":
    main_exit(main())
