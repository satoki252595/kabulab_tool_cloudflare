"""financials_reparse: 保管済みの原本を今の読み取りで読み直し、財務の行の空欄を埋める。

財務の読み取り（`transform/normalize.py` など）を直しても、直す前に取り込んだ行は古いまま
残る。日次の取込は新しい書類だけを、抜けを埋めるジョブは原本か行の無い書類だけを処理し、
既にある行はどのジョブも見直さないため。IFRS の CF は 2026-10-26 に読めるようになったが、
それより前に取り込んだ約 2,000 行は、2 か月後も空欄のままだった。

- 対象は D1 の `jss_financials`（決算の値のある行）と `jss_financial_forecasts`。
  後年の有報から作った配当だけの行は、その期の原本が無いので対象にしない。
- 原本は台帳 `jss_raw_files` の保管先から読む。台帳に無い原本（保管先を作る前の取込）は、
  `--notion-originals` を付けたときだけ Notion ⑤ から読み、保管先へ控えを作る。
  次からは Notion を通さずに読み直せる。
- 空欄が埋まるだけの行は、日次と同じ関数で ③ と D1 を書き直す。既にある値が変わる・消える
  行は書かず、内容を出して失敗で知らせる。確かめたあと `--allow-replace` で書く。読み取りの
  不具合で、正しい値を一斉に消さないため。
- 決算期・開示種別・連結単体が行と違う、読めない、信託の書類だった行も、書かずに知らせる。
- 出典と取得日時は行のものをそのまま使う。書き込みは開示日時を比べるので、読み直しの間に
  新しい訂正が入っても巻き戻さない。
- 公開区分は出典から決まる。行の印が違えば、値がすべて原本と同じだと確かめたうえで直す。
  有報の値に替わった行に短信の印が残り、画面に出ない行があった（2026-12-26）。
- 値が同じ行には書かない。何度動かしてもよい。
"""

from __future__ import annotations

import hashlib
import io
import logging
import math
import tempfile
import time
import zipfile
from collections import Counter
from collections.abc import Callable
from concurrent.futures import Executor, ProcessPoolExecutor, ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from datetime import date, datetime
from itertools import batched
from pathlib import Path
from typing import Any

from ..cloud_store import financial_forecasts, financials, notion_pages, per_share_facts
from ..cloud_store.d1 import D1Store
from ..cloud_store.pcloud import PCloudError, PCloudStore
from ..cloud_store.r2 import R2Store
from ..convert.xbrl_to_csv import edinet_csv_zip_to_tidy, xbrl_zip_to_tidy
from ..licensing import source_license
from ..models import JST, ConvertStatus, FinancialSummaryRecord, Provenance, Source
from ..notion import schema as S
from ..notion import upsert
from ..notion.client import NotionUnknownResultError
from ..rawstore import save_raw
from ..request_guard import RequestNotStartedError
from ..transform.normalize import tidy_to_financial_record
from .edinet_dps_history import MARKER_REASON
from .runner import (
    STATUS_VERIFIED_NO_CHANGE,
    JobContext,
    apply_limit,
    build_parser,
    main_exit,
    parse_codes_arg,
    run_job,
)
from .tdnet_xbrl_backfill import in_shard, parse_shard

logger = logging.getLogger(__name__)

JOB_NAME = "financials_reparse"
DEFAULT_BUDGET_MINUTES = 330.0
BATCH_SIZE = 200
READ_WORKERS = 8
READ_ATTEMPTS = 3
MAX_ORIGINAL_BYTES = 64 * 1024 * 1024
MAX_EXPANDED_BYTES = 512 * 1024 * 1024

_T = financials.TABLE
_F = financial_forecasts.TABLE
_ORIGINAL_COLUMNS = (
    "r.r2_bucket AS original_bucket, r.r2_key AS original_key, r.datatype AS original_datatype"
)
KEY_COLUMNS = ("fiscal_period_end", "disclosure_type", "consolidated")
STATEMENT_COLUMNS = financials.COLUMNS[
    financials.COLUMNS.index("accounting_standard"):financials.COLUMNS.index("disclosed_at")
]
FORECAST_COLUMNS = financial_forecasts.COLUMNS[
    financial_forecasts.COLUMNS.index("target_period_end"):
    financial_forecasts.COLUMNS.index("disclosed_at")
]
# 値が分からないことを表す文字。空欄と同じに扱う。
_BLANKS = (None, "unknown", financials.UNKNOWN_CONSOLIDATED)

_CODE_HEADS_SQL = f"SELECT DISTINCT substr(code, 1, 1) AS head FROM {_T} UNION SELECT DISTINCT substr(code, 1, 1) FROM {_F}"

# 配当の過去分のジョブが後から埋めた配当は、この書類からは読めなくてよい。
_STATEMENTS_SQL = (
    f"SELECT {', '.join(f'{_T}.{c}' for c in financials.COLUMNS)}, {_ORIGINAL_COLUMNS},"
    f" EXISTS (SELECT 1 FROM {per_share_facts.TABLE} p WHERE p.code = {_T}.code"
    f"   AND p.fiscal_period_end = {_T}.fiscal_period_end"
    f"   AND p.disclosure_type = {_T}.disclosure_type AND p.consolidated = {_T}.consolidated"
    f"   AND p.metric = 'dps_actual' AND p.value = {_T}.dps_actual"
    f"   AND p.diagnostic_reason = '{MARKER_REASON}') AS dps_from_history"
    f" FROM {_T} LEFT JOIN jss_raw_files r ON r.sha256 = {_T}.raw_sha256"
    f" WHERE substr({_T}.code, 1, 1) = ? AND NOT ({financials.DIVIDEND_ONLY_SQL})"
)
_FORECASTS_SQL = (
    f"SELECT {', '.join(f'{_F}.{c}' for c in financial_forecasts.COLUMNS)}, {_ORIGINAL_COLUMNS}"
    f" FROM {_F} LEFT JOIN jss_raw_files r ON r.sha256 = {_F}.raw_sha256"
    f" WHERE substr({_F}.code, 1, 1) = ?"
)


@dataclass(frozen=True)
class Item:
    """原本 1 本と、それから作った行。"""

    code: str
    doc_id: str | None  # 2026-09-10 までの短信には無い
    raw_sha256: str
    statement: dict | None = None  # jss_financials の行
    forecast: dict | None = None  # jss_financial_forecasts の行

    @property
    def row(self) -> dict:
        row = self.statement or self.forecast
        assert row is not None
        return row

    @property
    def label(self) -> str:
        period = self.row.get("fiscal_period_end") or self.row.get("source_period_end")
        return f"{self.code} {period} {self.doc_id or '書類IDなし'}"


@dataclass(frozen=True)
class Original:
    content: bytes
    datatype: str


@dataclass(frozen=True)
class Reading:
    """原本 1 本を今の読み取りで読んだ結果。`problem` があれば行には使わない。"""

    record: FinancialSummaryRecord | None = None
    diagnostics: dict[str, dict] = field(default_factory=dict)
    problem: str | None = None


@dataclass(frozen=True)
class Verdict:
    """行と読み直した値の違い。列名 -> (今の値, 読み直した値)。"""

    statement: dict[str, tuple] = field(default_factory=dict)
    forecast: dict[str, tuple] = field(default_factory=dict)
    license_tag: dict[str, tuple] = field(default_factory=dict)
    problem: str | None = None

    @property
    def values(self) -> dict[str, tuple]:
        return {**self.statement, **{f"会社予想:{c}": v for c, v in self.forecast.items()}}

    @property
    def changes(self) -> dict[str, tuple]:
        return {**self.values, **self.license_tag}

    @property
    def replaced(self) -> dict[str, tuple]:
        """空欄ではない値が、別の値か空欄になる列。"""
        return {c: v for c, v in self.values.items() if v[0] not in _BLANKS}


def load_items(store: D1Store) -> list[Item]:
    """D1 の行を原本ごとにまとめる。会社予想だけの行は、数値の行が新しい開示に替わったもの。"""
    items: list[Item] = []
    for head in sorted(row["head"] for row in store.query(_CODE_HEADS_SQL)):
        forecasts = {
            (row["code"], row["doc_id"], row["raw_sha256"]): row
            for row in store.query(_FORECASTS_SQL, [head])
        }
        for row in store.query(_STATEMENTS_SQL, [head]):
            key = (row["code"], row["doc_id"], row["raw_sha256"])
            items.append(Item(*key, statement=row, forecast=forecasts.pop(key, None)))
        items.extend(Item(*key, forecast=row) for key, row in forecasts.items())
    return items


def _same(old: Any, new: Any) -> bool:
    if isinstance(old, (int, float)) and isinstance(new, (int, float)):
        return math.isclose(old, new, rel_tol=1e-9, abs_tol=1e-9)
    return old == new


def _fund_code(tidy) -> str | None:
    """提出された書類が信託・投資信託のものなら、そのファンドコード。会社の書類では「－」。"""
    values = tidy.loc[tidy["element"].str.endswith("FundCodeDEI", na=False), "value"]
    return next((v for v in values if isinstance(v, str) and v.startswith("G")), None)


def read_original(item: Item, original: Original | Exception) -> Reading:
    """原本 1 本を解析する。別プロセスで動くので、失敗は例外ではなく結果で返す。"""
    if isinstance(original, Exception):
        return Reading(problem=f"原本を読めない: {original}")
    row = item.row
    try:
        if hashlib.sha256(original.content).hexdigest() != item.raw_sha256:
            return Reading(problem="原本の SHA-256 が行と一致しない")
        with zipfile.ZipFile(io.BytesIO(original.content)) as archive:
            if sum(entry.file_size for entry in archive.infolist()) > MAX_EXPANDED_BYTES:
                return Reading(problem="原本の展開後のサイズが上限を超えた")
        parse = edinet_csv_zip_to_tidy if original.datatype == "csv" else xbrl_zip_to_tidy
        tidy = parse(original.content, item.code, item.doc_id or "")
        # REIT は短信にも自分のファンドコードを持つ。EDINET の REIT の書類は取り込んでいない。
        if row["source"] == Source.EDINET and (fund := _fund_code(tidy)) is not None:
            return Reading(problem=f"信託・投資信託の書類 ({fund})。会社の業績ではない")
        diagnostics: dict[str, dict] = {}
        record = tidy_to_financial_record(
            tidy, item.code,
            Provenance(
                source=Source(row["source"]),
                license_tag=source_license(Source(row["source"])),
                data_date=date.fromisoformat(row["data_date"]) if row.get("data_date") else None,
                fetched_at=datetime.fromtimestamp(row["fetched_at"], tz=JST),
                raw_page_id=row.get("raw_page_id"),
            ),
            # 日次の取込と同じ。有報だけは書類の種別から本決算と決まる。
            disclosure_type=(
                "本決算"
                if row["source"] == Source.EDINET and row.get("disclosure_type") == "本決算"
                else None
            ),
            disclosed_at=(
                datetime.fromtimestamp(row["disclosed_at"], tz=JST)
                if row["disclosed_at"] is not None else None
            ),
            diagnostics=diagnostics,
        )
    except Exception as exc:  # noqa: BLE001 - 1 本の失敗で残りを止めない。件数と内容を出す
        return Reading(problem=f"原本を解析できない: {type(exc).__name__}: {exc}")
    if record is None:
        return Reading(problem="今の読み取りでは決算期を決められない")
    return Reading(record=record, diagnostics=diagnostics)


def _differences(old: dict, new: dict, columns: tuple[str, ...]) -> dict[str, tuple]:
    return {c: (old.get(c), new[c]) for c in columns if not _same(old.get(c), new[c])}


def judge(item: Item, reading: Reading) -> Verdict:
    """今の行と読み直した値を比べる。書いてよいかは `Verdict.replaced` で決める。"""
    if reading.record is None:
        return Verdict(problem=reading.problem)
    statement: dict[str, tuple] = {}
    license_tag: dict[str, tuple] = {}
    if item.statement is not None:
        read = dict(zip(financials.COLUMNS, financials.record_to_row(
            reading.record, stock_id=None, doc_id=item.doc_id, raw_sha256=item.raw_sha256,
        ), strict=True))
        if key := _differences(item.statement, read, KEY_COLUMNS):
            return Verdict(problem=f"決算期・開示種別・連結単体が行と違う: {_describe(key)}")
        statement = _differences(item.statement, read, STATEMENT_COLUMNS)
        license_tag = _differences(item.statement, read, ("license_tag",))
        if keeps_history_dividend(item, reading.record):
            statement.pop("dps_actual", None)

    forecast: dict[str, tuple] = {}
    # 会社予想は短信にしか無い。書類を特定できない古い短信の分は、取り直しのジョブが入れる。
    if reading.record.provenance.source is Source.TDNET and item.doc_id:
        rows = financial_forecasts.build_rows(
            reading.record, reading.diagnostics, doc_id=item.doc_id, raw_sha256=item.raw_sha256,
        )
        if rows:
            forecast = _differences(
                item.forecast or {},
                dict(zip(financial_forecasts.COLUMNS, rows[0], strict=True)), FORECAST_COLUMNS,
            )
        elif item.forecast is not None:
            return Verdict(problem="会社予想の行があるが、今の読み取りでは予想の項目が無い")
    return Verdict(statement=statement, forecast=forecast, license_tag=license_tag)


def keeps_history_dividend(item: Item, record: FinancialSummaryRecord) -> bool:
    """配当の過去分のジョブが埋めた値で、この書類には配当が無い。消さずに残す。"""
    return bool(
        item.statement is not None
        and item.statement["dps_from_history"] and record.dps_actual is None
    )


def _describe(changes: dict[str, tuple]) -> str:
    return " / ".join(f"{c} {old!r}→{new!r}" for c, (old, new) in changes.items())


class Originals:
    """台帳の保管先（pCloud か R2）から原本を読む。"""

    def __init__(self, settings) -> None:
        self._settings = settings
        self._stores: dict[str, PCloudStore | R2Store] = {}

    def _store(self, bucket: str) -> PCloudStore | R2Store:
        if bucket not in self._stores:
            if bucket.startswith("pcloud:"):
                store = PCloudStore(self._settings, writer=JOB_NAME)
                if store.bucket_label != bucket:
                    raise ValueError(f"設定と違う pCloud の保管先: {bucket}")
                self._stores[bucket] = store
            else:
                self._stores[bucket] = R2Store(self._settings, bucket, writer=JOB_NAME)
        return self._stores[bucket]

    def read_bytes(self, bucket: str, key: str) -> bytes:
        """台帳の場所から 1 本を読む。pCloud の一時的な失敗は、間隔を空けて読み直す。"""
        store = self._store(bucket)
        for attempt in range(1, READ_ATTEMPTS + 1):
            try:
                content = store.get_bytes(key)
            except PCloudError:
                if attempt == READ_ATTEMPTS:
                    raise
                time.sleep(2 ** attempt)
            else:
                if content is None:
                    raise ValueError("台帳の場所に原本が無い")
                return content
        raise AssertionError("到達しない")

    def read(self, item: Item) -> Original:
        row = item.row
        content = self.read_bytes(row["original_bucket"], row["original_key"])
        return Original(content, row["original_datatype"])


def _text(props: dict, name: str, kind: str = "rich_text") -> str:
    return "".join(part["plain_text"] for part in props[name][kind])


def read_from_notion(ctx: JobContext, item: Item) -> Original:
    """Notion ⑤ の原本を読み、保管先に控えを作る。"""
    row = item.row
    props = ctx.client.get_page(row["raw_page_id"])["properties"]
    if (
        props[S.PROP_SOURCE]["select"]["name"] != row["source"]
        or _text(props, S.RAW_PROP_SCOPE) != item.code
        or _text(props, S.RAW_PROP_SHA256) != item.raw_sha256
    ):
        raise ValueError("Notion ⑤ の出典・銘柄・SHA-256 が行と一致しない")
    name = _text(props, S.RAW_PROP_FILENAME, "title")
    files = [
        f for f in props[S.RAW_PROP_FILES]["files"] if f["name"] == name and f["type"] == "file"
    ]
    if len(files) != 1:
        raise ValueError("Notion ⑤ の原本ファイルが 1 つに決まらない")
    content = ctx.client.download_file(files[0]["file"]["url"], max_bytes=MAX_ORIGINAL_BYTES)
    if hashlib.sha256(content).hexdigest() != item.raw_sha256:
        raise ValueError("Notion ⑤ の原本の SHA-256 が行と一致しない")
    datatype = _text(props, S.RAW_PROP_DATATYPE)
    # 書類 ID の無い古い短信は、番号ごと取り直すジョブが別に保管する。
    if item.doc_id and not ctx.settings.dry_run:
        with tempfile.TemporaryDirectory() as folder:
            artifact = save_raw(
                content, source=Source(row["source"]), datatype=datatype, scope=item.code,
                data_date=date.fromisoformat(row["data_date"]), url=props[S.RAW_PROP_URL]["url"],
                ext=name.rpartition(".")[2], license_tag=source_license(Source(row["source"])),
                base_dir=Path(folder), doc_id=item.doc_id,
            )
            artifact.fetched_at = datetime.fromtimestamp(row["fetched_at"], tz=JST)
            artifact.convert_status = ConvertStatus(
                props[S.RAW_PROP_CONVERT_STATUS]["select"]["name"])
            ctx.cloud_raw_artifact(artifact)
    return Original(content, datatype)


@dataclass
class Run:
    """1 回の実行。読む・比べる・書くを、まとまりごとに進める。"""

    ctx: JobContext
    pool: Executor  # 解析用
    master_map: dict[str, str]
    deadline: float
    counts: Counter = field(default_factory=Counter)
    columns: Counter = field(default_factory=Counter)  # 空欄が埋まった列

    def process(self, items: list[Item], read: Callable[[Item], Original]) -> None:
        with ThreadPoolExecutor(READ_WORKERS) as threads:
            for batch in batched(items, BATCH_SIZE):
                if time.monotonic() >= self.deadline:
                    self.counts["時間切れ"] += len(batch)
                    continue
                originals = list(threads.map(lambda item: _attempt(read, item), batch))
                if len(batch) == BATCH_SIZE and all(
                    isinstance(original, Exception) for original in originals
                ):
                    raise RuntimeError(f"原本を続けて読めない: {originals[0]}")
                readings = self.pool.map(read_original, batch, originals, chunksize=8)
                for item, reading in zip(batch, readings, strict=True):
                    self.settle(item, reading)
                logger.info("読み直し %d 件: %s", self.counts.total(), dict(self.counts))

    def settle(self, item: Item, reading: Reading) -> None:
        verdict = judge(item, reading)
        if verdict.problem is not None:
            self.counts["要確認"] += 1
            self.ctx.add_failure(item.label, verdict.problem)
            return
        if not verdict.changes:
            self.counts["同じ"] += 1
            return
        if verdict.replaced and not self.ctx.args.allow_replace:
            self.counts["値が変わる"] += 1
            self.ctx.add_failure(item.label, f"既にある値が変わる: {_describe(verdict.changes)}")
            return
        kind = (
            "値を替えた" if verdict.replaced
            else "空欄を埋めた" if verdict.values else "公開区分を直した"
        )
        if verdict.replaced or self.ctx.settings.dry_run:
            logger.info("%s: %s: %s", kind, item.label, _describe(verdict.changes))
        self.columns.update(verdict.changes.keys())
        self.counts[kind] += 1
        if self.ctx.settings.dry_run:
            return
        try:
            self.write(item, reading, verdict)
        except (NotionUnknownResultError, RequestNotStartedError):
            raise  # 書けたか分からないまま、次の行へ進まない
        except Exception as exc:  # noqa: BLE001 - 1 行の失敗で残りを止めない
            self.ctx.add_failure(item.label, f"書き直しに失敗: {exc}")
            return
        self.ctx.add_success()

    def write(self, item: Item, reading: Reading, verdict: Verdict) -> None:
        """日次の取込と同じ関数で書く。③ に書けなければ D1 も替えず、次の回に残す。"""
        ctx, record = self.ctx, reading.record
        assert record is not None
        document = {"doc_id": item.doc_id, "raw_sha256": item.raw_sha256}
        if verdict.statement or verdict.license_tag:
            if not ctx.persist(
                record,
                lambda: upsert.upsert_financial_summary(
                    ctx.client, ctx.settings, record, self.master_map.get(item.code)),
                label=f"③{item.label}",
            ):
                raise RuntimeError("③ に書けない")
            assert item.statement is not None
            stored = (
                replace(record, dps_actual=item.statement["dps_actual"])
                if keeps_history_dividend(item, record) else record
            )
            ctx.cloud_financial_summary(stored, **document)
            if item.doc_id:
                ctx.cloud_per_share_facts(record, reading.diagnostics, **document)
        if verdict.forecast:
            ctx.cloud_financial_forecast(record, reading.diagnostics, **document)


def _attempt(read: Callable[[Item], Original], item: Item) -> Original | Exception:
    try:
        return read(item)
    except (NotionUnknownResultError, RequestNotStartedError):
        raise
    except Exception as exc:  # noqa: BLE001 - 1 本の失敗で残りを止めない。judge が数える
        return exc


def execute(ctx: JobContext) -> None:
    deadline = time.monotonic() + ctx.args.budget_min * 60
    store = D1Store(ctx.settings.cloud_store, writer=JOB_NAME)
    codes = parse_codes_arg(ctx.args)
    items = apply_limit([
        item for item in load_items(store)
        if in_shard(item.code, ctx.args.shard) and (codes is None or item.code in codes)
    ], ctx.args.limit)
    held = [item for item in items if item.row["original_key"]]
    # 会社予想だけの行には、Notion ⑤ の場所が残っていない。
    notion_only = [item for item in items if not item.row["original_key"] and item.statement]
    lost = len(items) - len(held) - len(notion_only)
    logger.info(
        "分担 %d/%d: 原本 %d 本（うち Notion だけにあるもの %d、場所の分からないもの %d）",
        *ctx.args.shard, len(items), len(notion_only), lost,
    )
    with ProcessPoolExecutor() as pool:
        run = Run(ctx, pool, notion_pages.load_stock_master_map(store), deadline)
        run.process(held, Originals(ctx.settings.cloud_store).read)
        if ctx.args.notion_originals:
            run.process(notion_only, lambda item: read_from_notion(ctx, item))
        elif notion_only:
            logger.warning(
                "原本の控えが無く、読み直していない行: %d（--notion-originals で読む）", len(notion_only))
    logger.info("結果: %s / 変えた列: %s", dict(run.counts), dict(run.columns.most_common()))
    if run.counts["時間切れ"]:
        ctx.add_failure("時間切れ", f"時間の上限で {run.counts['時間切れ']} 本を読めなかった")
    if not run.columns and ctx.failed == 0:
        ctx.confirm_zero_work(STATUS_VERIFIED_NO_CHANGE)


def main(argv: list[str] | None = None, *, env: dict[str, str] | None = None) -> int:
    parser = build_parser(
        "保管済みの原本を今の読み取りで読み直し、財務の行の空欄を埋める", supports_codes=True)
    parser.add_argument(
        "--notion-originals", action="store_true",
        help="保管先に控えの無い原本を Notion ⑤ から読み、控えも作る",
    )
    parser.add_argument(
        "--allow-replace", action="store_true",
        help="既にある値が変わる・消える行も書く。内容を確かめてから付ける",
    )
    parser.add_argument(
        "--shard", type=parse_shard, default=(1, 1), metavar="N/M", help="会社ごとの分担",
    )
    parser.add_argument(
        "--budget-min", type=float, default=DEFAULT_BUDGET_MINUTES,
        help="新しいまとまりへ進む時間の上限（分）",
    )
    return run_job(JOB_NAME, execute, argv, parser=parser, env=env)


if __name__ == "__main__":
    main_exit(main())
