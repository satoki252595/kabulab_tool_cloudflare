"""EDINET sector33 のみ同期する cadence ジョブ (sector33-only)。

再利用する既存部品: collector (`fetch_codelist`) + strict parser
(`parse_codelist`) + 共有候補検査 (`inspect_codelist_candidates`) +
`run_job` + `plan_sector33_updates` / `build_sector33_updates`。
原本 custody は薄い TS CLI (`scripts/sync/edinet-codelist-archive.ts`) を
subprocess で呼ぶ 1 経路のみ。`ctx.upload_raw` / local / R2 原本 SDK は呼ばない。
順序は [完全性 gate] → [custody] → [target gate] → [write]。
壊れた世代は custody しない。

不変条件:
- D1 へ書くのは `sector33` 列の差分だけ (`updated_at` 他は不変。builder が担保)。
- pre-write STOP (書込 0): qualified 対象の code/issuer 重複・不正正規化・
  曖昧 sector。銘柄名での join はしない。
- 合法欠損 (listed 行の空/`00000` ticker) は typed HOLD 診断で継続する。
  これを全 raw invalid STOP にして run を止める矛盾は作らない。
- source/sector 未知は確証済みの既値を NULL 消去せず保持する。current active
  の sector33 不足が残れば partial (exit 1) → moneyflow は進まない。
- D1 設定は必須。想定外の local 設定は `run_job` 前の typed config STOP。
  `--codes` は引数解析で拒否し、`--limit` も部分 scope を作るため受けない (config STOP)。
- `--archive-only` は物理 custody 後に終了し、業種 DML はしない。
  共通 runner の D1 実行記録は通常どおり残す。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import subprocess
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from ..cloud_store import core_stocks
from ..cloud_store.d1 import D1Error, D1Store
from ..collectors import codelist_identity, edinet_codelist
from ..collectors.edinet_codelist import (
    _COL_EDINET_CODE,
    _COL_LISTED,
    _COL_SECTOR,
    _COL_SEC_CODE,
    _LISTED_VALUE,
    _read_codelist_rows,
    inspect_codelist_candidates,
    is_valid_edinet_code,
)
from ..config import Settings, load_settings
from ..contracts.sector33 import TSE_SECTOR33_NAMES, normalize_sector33
from ..contracts.stock_code import parse_stock_code, source_code_to_ticker
from .runner import STATUS_VERIFIED_NO_CHANGE, JobContext, build_parser, main_exit, run_job
from .scheduled import ScheduledWindowError, assert_scheduled_io, assert_scheduled_source, native_job_started_at, source_request_options

logger = logging.getLogger(__name__)

JOB_NAME = "sector33_sync"

# instrument_type の equity リテラル。正本は TS
# `src/shared/jpx/instrument-type.ts` の INSTRUMENT_TYPE_EQUITY。
# 述語 (WHERE bind) にだけ使い、値は select しない (D-13-6)。
_INSTRUMENT_EQUITY = "equity"

# active-equity current と認定identity/owner世代を同じ1文で読む。
ACTIVE_SNAPSHOT_SQL = codelist_identity.ACTIVE_SNAPSHOT_SQL
ACTIVE_SNAPSHOT_PARAMS = [1, _INSTRUMENT_EQUITY]

ARCHIVE_SERVICE = "universe"
ARCHIVE_CLI = Path("scripts/sync/edinet-codelist-archive.ts")
TSX_BIN = Path("node_modules/.bin/tsx")
ARCHIVE_TIMEOUT_SECS = 600
# 新規上場銘柄が EDINET コードリストへ収載されるまでの猶予 (日)。
# 収載前の銘柄は提出者業種を確定できず、gap 失敗にすると後続の同期
# (market context 等) まで止まる。猶予を過ぎたら従来どおり失敗にする。
NEW_LISTING_GRACE_DAYS = 60

# 合法欠損の ticker 原値 (strip 後)。空は parser に見えないため scan が拾う。
# `00000` は record (`0000`) になるため共有検査が HOLD する (二重診断を避け
# るため scan では黙って飛ばす)。実在する (2026-09-30 実測で各 1 行)。

# 既知の非 33 業種 (`contracts/sector33.py` の決定事項)。
_KNOWN_UNMAPPED_SECTOR = "外国法人・組合"

# 診断 taxonomy (全種別をテストで cover する。増減は意図的に行うこと)。
DIAG_KINDS = frozenset(
    {
        "legal-missing-ticker",
        "invalid-ticker",
        "dup-ticker-stop",
        "dup-issuer-stop",
        "invalid-issuer-stop",
        "renormalize-stop",
        "ambiguous-sector-stop",
        "unmapped-sector-nontarget",
        "blank-issuer-hold",
        "sector33-gap",
        "archive-failure",
        "config-stop",
        "invalid-current-stop",
    }
)


class SectorConfigError(Exception):
    """`run_job` 前の typed config STOP (exit 2)。"""


class SectorPrewriteStop(Exception):
    """書込前の typed STOP (書込 0。runner が exit 1 へ写す)。"""

    def __init__(self, kind: str, detail: str) -> None:
        super().__init__(detail)
        self.kind = kind


@dataclass(frozen=True)
class SectorHold:
    """継続する typed HOLD/INFO 診断 (失敗計数に入れない)。"""

    kind: str
    detail: str


@dataclass
class SectorReport:
    """`execute` の機械可読な要約 (`run_job` は戻り値を使わない)。"""

    holds: list[SectorHold] = field(default_factory=list)
    written: int = 0
    planned: int = 0
    gaps: list[str] = field(default_factory=list)
    # 新規上場直後でコードリスト未収載のため猶予中の gap (失敗にしない)。
    pending_new_listings: list[str] = field(default_factory=list)
    archive_page_id: str | None = None
    stopped: str | None = None


def _repo_root() -> Path:
    # jobs/sector33_sync.py -> jobs -> jp_stock_pipeline -> src -> pipeline -> root
    return Path(__file__).resolve().parents[4]


def _run_archive_cli(cmd: list[str], timeout_s: int = ARCHIVE_TIMEOUT_SECS):
    """TS CLI 呼び出しの薄い包み (テストで差し替える seam)。"""
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_s)


def check_sector_config(settings: Settings, args: argparse.Namespace) -> None:
    """D1 必須 + 想定外 local 拒否 + 部分 scope 拒否。NG は typed STOP。"""
    if not settings.cloud_store.d1_enabled():
        raise SectorConfigError("D1 設定が必須 (CF_ACCOUNT_ID/CF_API_TOKEN/CF_D1_DATABASE_ID)")
    local = settings.local_store
    if any([local.host, local.user, local.password, local.api_key, local.lan_host]):
        raise SectorConfigError("想定外の local 設定がある (本ジョブは D1 のみ)")
    if args.limit is not None:
        raise SectorConfigError("--limit は受けない (部分 scope では重複/欠落判定が崩れる)")
    if args.codes:
        raise SectorConfigError("--codes は受けない (部分 scope では重複/欠落判定が崩れる)")


def _scan_listed_rows(zip_bytes: bytes, current: list[dict] | None = None) -> tuple[list[dict], list[SectorHold]]:
    """実 reader で生行を読み、ticker 欠損の合法/不正を分類する。

    parser と同じ検証済み行 (`_read_codelist_rows`)・同じ正規化
    (`source_code_to_ticker`) を使う。空原値は parser に見えないため
    ここで HOLD する。`00000` 原値は共有検査が record (`0000`) 側で
    HOLD するためここでは黙って飛ばす (二重診断を避ける)。
    戻りは (admitted 行, HOLD/INFO 診断)。admitted 行は
    `{ticker, raw, edinet, sector, line}`。
    """
    resolved = codelist_identity.resolve_blank_tickers(zip_bytes, current)
    _, idx, rows = _read_codelist_rows(zip_bytes)
    admitted: list[dict] = []
    holds: list[SectorHold] = []
    for lineno, row in rows:
        if row[idx[_COL_LISTED]].strip() != _LISTED_VALUE:
            continue
        raw = row[idx[_COL_SEC_CODE]].strip()
        if raw == "" and lineno not in resolved:
            holds.append(SectorHold("legal-missing-ticker", f"line {lineno}: 空"))
            continue
        if raw == "00000":
            continue  # 共有検査が `0000` record 側で HOLD する
        ticker = resolved[lineno] if lineno in resolved else source_code_to_ticker(raw)
        if ticker is None:
            holds.append(SectorHold("invalid-ticker", f"line {lineno}: {raw!r}"))
            continue
        admitted.append(
            {
                "ticker": ticker,
                "raw": raw,
                "edinet": row[idx[_COL_EDINET_CODE]].strip(),
                "sector": row[idx[_COL_SECTOR]].strip(),
                "line": lineno,
                "identity_origin": "certified" if lineno in resolved else "literal",
            }
        )
    return admitted, holds


def _validate_current_snapshot(current: list[dict]) -> None:
    """active-equity snapshot の完全性 gate。不正は typed STOP (書込 0)。

    空 snapshot・非 dict 行・code/sector33 欠落・非正準 code・phantom・
    sector33 非 str/非 None・code 重複は identity 未確定として通さない。
    code は標準 `parse_stock_code` の正準形と一文字ずつ一致が必須
    (5 桁 source 形・trim 差・表記揺れは正準でないため STOP)。
    重複は正準 ID で見る。`0000` は標準 helper が通す phantom のため
    明示除外する。sector33 は str/None の構造型のみ許す (dict/list は
    後段で hash 不能・数値は DB 形として不正)。未知文字列・None は
    retain + gap のまま (NULL 消去しない方針は維持)。
    """
    if not current:
        raise SectorPrewriteStop(
            "invalid-current-stop", "current active snapshot が空 (identity 未確定)"
        )
    seen: set[str] = set()
    for index, row in enumerate(current):
        if not isinstance(row, dict) or "code" not in row or "sector33" not in row:
            raise SectorPrewriteStop(
                "invalid-current-stop", f"snapshot {index} 行目が不完全 (code/sector33 欠落)"
            )
        code = row.get("code")
        canon = parse_stock_code(code)
        if canon is None or canon != code:
            raise SectorPrewriteStop(
                "invalid-current-stop", f"snapshot {index} 行目の code が正準形ではない: {code!r}"
            )
        if canon == "0000":
            raise SectorPrewriteStop(
                "invalid-current-stop", f"snapshot {index} 行目が phantom code: {code!r}"
            )
        sector = row.get("sector33")
        if sector is not None and not isinstance(sector, str):
            raise SectorPrewriteStop(
                "invalid-current-stop",
                f"snapshot {index} 行目の sector33 が str/None ではない: {type(sector).__name__}",
            )
        if canon in seen:
            raise SectorPrewriteStop(
                "invalid-current-stop", f"snapshot の code 重複: {canon!r}"
            )
        seen.add(canon)


def _verify_normalization(admitted: list[dict]) -> None:
    """admitted 全行の正規化を再検証する。不正は STOP (絶対に通さない)。"""
    for row in admitted:
        if row.get("identity_origin") == "certified" and row["raw"] == "":
            continue  # 同じ共有resolverが現在owner/原本bindingを検証済み
        again = source_code_to_ticker(row["raw"])
        if again is None or again != row["ticker"]:
            raise SectorPrewriteStop(
                "renormalize-stop",
                f"line {row['line']}: {row['raw']!r} の再正規化が {again!r} "
                f"(admitted {row['ticker']!r} と不一致)",
            )


def _qualify_targets(
    admitted: list[dict], active: set[str]
) -> tuple[list[tuple[str, str]], list[SectorHold]]:
    """active 対象の sector 適格化。戻りは (qualified (ticker, raw sector), 診断)。

    qualified sector 入力は literal 有効 EDINET id 必須。blank issuer は
    共有検査の HOLD 済みとして gap 候補に保持する (NULL 消去しない)。
    不正 nonempty issuer は STOP。非空白で写像不能な sector を持つ target
    も STOP。空白 sector・不在は gap 候補として保持する。name join はしない。
    """
    qualified: list[tuple[str, str]] = []
    holds: list[SectorHold] = []
    by_ticker = {row["ticker"]: row for row in admitted}
    for ticker in sorted(active):
        row = by_ticker.get(ticker)
        if row is None:
            continue  # 不在は gap 候補 (保持)。STOP しない。
        if not row["edinet"]:
            continue  # blank issuer: 共有 HOLD 済み。gap 候補として保持。
        if not is_valid_edinet_code(row["edinet"]):
            raise SectorPrewriteStop(
                "invalid-issuer-stop",
                f"{ticker}: 不正 EDINET {row['edinet']!r} (line {row['line']})",
            )
        sector = row["sector"]
        if not sector:
            continue  # 空白 sector は gap 候補 (保持)。STOP しない。
        if normalize_sector33(sector) is None:
            raise SectorPrewriteStop(
                "ambiguous-sector-stop", f"{ticker}: {sector!r} (line {row['line']})"
            )
        qualified.append((ticker, sector))
    for row in admitted:
        if row["ticker"] in active:
            continue
        if row["sector"] and normalize_sector33(row["sector"]) is None:
            holds.append(
                SectorHold(
                    "unmapped-sector-nontarget",
                    f"{row['ticker']}: {row['sector']!r} (line {row['line']})",
                )
            )
    return qualified, holds


def _generation_key(asof: str, manifest: dict[str, object]) -> str:
    """保管世代 key を不変の capture metadata から派生させる。

    入力は実際の fetch で固定された値のみ (asOf/zipSha256/zipBytes/
    requestedAt/completedAt/listedRecords/sourceUrl/response)。本文内の `"key"`
    自記は digest 対象外 (循環回避)。record 時の `now()` 採番はしない
    (再実行で別 key になる冪等破壊のため禁止)。同一 capture は同一 key、
    1 バイトでも違えば別 key になる。旧 `edinet-codelist-{asof}` 形とは
    衝突しないため既存 pin を保全する。失敗時に別 key を発明する逃げ
    経路は持たない (単発 CLI 呼び・失敗は archive-failure STOP)。
    """
    capture = {k: v for k, v in manifest.items() if k != "key"}
    canonical = json.dumps(capture, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:12]
    return f"edinet-codelist-{asof}-{digest}"


def execute(ctx: JobContext) -> SectorReport:
    """sector33-only 同期。戻りは機械可読な要約。"""
    now = datetime.now(timezone.utc)
    start = native_job_started_at(ctx.args, now)
    if start is not None:
        # 元のmonthly jobの360分を共有する。子CLI開始や現在時刻で延長しない。
        hard = start + timedelta(minutes=355)
        ctx.args._scheduled_source_deadline = hard - timedelta(minutes=10)
        ctx.args._scheduled_window = (start, hard)
        if now >= ctx.args._scheduled_source_deadline:
            raise ScheduledWindowError("業種取得の時間予算が無いため開始しません（未完）")
    report = SectorReport()
    if getattr(ctx.args, "date", None) is not None:
        logger.warning("--date は無視する (基準日は常に source のメタ行)")
    if not ctx.settings.cloud_store.d1_enabled():
        ctx.add_failure("sector33-config", "D1 設定が必須")
        report.stopped = "config-stop"
        return report
    try:
        assert_scheduled_source(ctx.args, datetime.now(timezone.utc))
        requested_at = datetime.now(timezone.utc)
        captured: dict[str, object] = {}
        artifact = edinet_codelist.fetch_codelist(
            ctx.settings,
            on_response=lambda resp: captured.update(
                {"response": edinet_codelist.response_metadata(resp)}
            ),
            **source_request_options(ctx.args),
        )
        completed_at = datetime.now(timezone.utc)
    except Exception as exc:
        ctx.add_failure("sector33-fetch", f"取得失敗: {exc}")
        report.stopped = "fetch-failure"
        return report
    zip_bytes = artifact.local_path.read_bytes()
    store = D1Store(ctx.settings.cloud_store, writer=JOB_NAME)
    try:
        assert_scheduled_io(ctx.args, datetime.now(timezone.utc))
        current = store.query(ACTIVE_SNAPSHOT_SQL, list(ACTIVE_SNAPSHOT_PARAMS))
    except D1Error as exc:
        ctx.add_failure("sector33-read", f"現在値を読めない: {exc}")
        report.stopped = "read-failure"
        return report
    try:
        records = edinet_codelist.parse_codelist(zip_bytes, current=current)
    except ValueError as exc:
        ctx.add_failure("sector33-parse", f"parse 失敗: {exc}")
        report.stopped = "parse-failure"
        return report
    if not records or records[0].provenance.data_date is None:
        ctx.add_failure("sector33-asof", "基準日不明 (空またはメタ行なし)")
        report.stopped = "asof-unknown"
        return report
    asof = records[0].provenance.data_date.isoformat()
    # 完全性 gate は保管より前 (壊れた世代を custody しない)。共有検査 +
    # scan/一致/再正規化のいずれも read-only。
    try:
        inspected = inspect_codelist_candidates(records)
    except edinet_codelist.CodelistInspectError as exc:
        ctx.add_failure(f"sector33-prewrite-{exc.kind}", str(exc))
        report.stopped = exc.kind
        return report
    report.holds.extend(SectorHold(h.kind, h.detail) for h in inspected.holds)
    admitted, scan_holds = _scan_listed_rows(zip_bytes, current=current)
    report.holds.extend(scan_holds)
    # scan と parser の一致 pin。parser 側にだけ居る code は
    # 合法欠損由来の phantom (`00000`→`0000`) のみ許す。
    phantom = {r.code for r in records} - {a["ticker"] for a in admitted}
    if phantom - {"0000"}:
        ctx.add_failure("sector33-agreement", f"scan/parser 不一致: {sorted(phantom)}")
        report.stopped = "agreement-stop"
        return report
    try:
        _verify_normalization(admitted)
    except SectorPrewriteStop as exc:
        ctx.add_failure(f"sector33-prewrite-{exc.kind}", str(exc))
        report.stopped = exc.kind
        return report
    manifest: dict[str, object] = {
        "asOf": asof,
        "zipSha256": hashlib.sha256(zip_bytes).hexdigest(),
        "zipBytes": len(zip_bytes),
        "requestedAt": requested_at.isoformat(),
        "completedAt": completed_at.isoformat(),
        "listedRecords": len(records),
        "sourceUrl": edinet_codelist.CODELIST_URL,
        # 同一 Response 由来の不変 metadata (status/最終 URL/安全 header)。
        # capture 時に固定され、世代 key の digest に入る。
        "response": captured["response"],
    }
    resolved = codelist_identity.resolve_blank_tickers(zip_bytes, current)
    if resolved:
        manifest["identityBindings"] = codelist_identity.binding_lineage(resolved, current)
    key = _generation_key(asof, manifest)
    manifest["key"] = key  # 自記 (digest 対象外。照合は CLI/double が key 一致で行う)
    manifest_path = artifact.local_path.parent / f"{artifact.local_path.stem}-sector33-manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")

    if not ctx.settings.dry_run:
        root = _repo_root()
        cmd = [
            str(root / TSX_BIN),
            str(root / ARCHIVE_CLI),
            f"--key={key}",
            f"--source={edinet_codelist.CODELIST_URL}",
            f"--zip={artifact.local_path}",
            f"--manifest={manifest_path}",
            f"--service={ARCHIVE_SERVICE}",
            f"--as-of={asof}",
            f"--completed-at={completed_at.isoformat()}",
        ]
        if start is not None:
            cmd.append(f"--job-started-at={ctx.args.job_started_at}")
        try:
            assert_scheduled_io(ctx.args, datetime.now(timezone.utc))
            proc = _run_archive_cli(cmd)
        except Exception as exc:
            ctx.add_failure("sector33-archive", f"archive CLI 失敗: {exc}")
            report.stopped = "archive-failure"
            return report
        verified = False
        page_id: str | None = None
        if proc.returncode == 0:
            try:
                result = json.loads((proc.stdout or "").strip().splitlines()[-1])
                verified = result.get("ok") is True and result.get("verified") is True
                page_id = result.get("pageId")
            except (ValueError, IndexError, AttributeError):
                verified = False
        if not verified or not page_id:
            reason = (proc.stderr or "").strip().splitlines()[-1] if proc.stderr else "unverified"
            ctx.add_failure("sector33-archive", f"保管未検証: {reason[:200]}")
            report.stopped = "archive-failure"
            return report
        report.archive_page_id = page_id
    else:
        logger.info("dry-run: archive CLI と D1 書込を省く (fetch/parse/gate/plan のみ)")

    if ctx.args.archive_only:
        logger.info("archive-only: 業種更新を省く (archive_page_id=%s)", report.archive_page_id)
        return report

    try:
        _validate_current_snapshot(current)
    except SectorPrewriteStop as exc:
        ctx.add_failure(f"sector33-prewrite-{exc.kind}", str(exc))
        report.stopped = exc.kind
        return report
    active = {str(r.get("code") or "") for r in current}
    try:
        qualified, qholds = _qualify_targets(admitted, active)
        report.holds.extend(qholds)
    except SectorPrewriteStop as exc:
        ctx.add_failure(f"sector33-prewrite-{exc.kind}", str(exc))
        report.stopped = exc.kind
        return report

    changes = core_stocks.plan_sector33_updates(current, qualified)
    certified = {a["ticker"] for a in admitted if a.get("identity_origin") == "certified"}
    guarded = {k: v for k, v in changes.items() if k in certified}
    statements = core_stocks.build_sector33_updates({k: v for k, v in changes.items() if k not in guarded})
    statements += [codelist_identity.certified_update(k, v, date.fromisoformat(asof))
                   for k, v in guarded.items()]
    report.planned = len(changes)
    if ctx.settings.dry_run:
        logger.info("dry-run: %d 行の差分を書かない (%d 文)", len(changes), len(statements))
        return report
    written = 0
    for sql, params in statements:
        try:
            assert_scheduled_io(ctx.args, datetime.now(timezone.utc))
            result = store.query(sql, params)
            if "RETURNING code" in sql and result != [{"code": params[1]}]:
                raise D1Error("認定identityがUPDATE時に変化 (書込0)")
        except D1Error as exc:
            ctx.add_failure("sector33-update", f"UPDATE 失敗 ({written}/{len(changes)} 行): {exc}")
            report.stopped = "update-failure"
            return report
        written += 1 if "RETURNING code" in sql else len(params) - 1
    report.written = written
    current_invalid = {
        str(r.get("code") or "")
        for r in current
        if r.get("sector33") not in TSE_SECTOR33_NAMES
    }
    gaps = sorted(c for c in current_invalid if c not in changes)
    # 書いた値は全て正規 33 名 (qualified のみ。builder backstop と同一語彙)
    # のため、changes に居れば解消済み。未有効な現値 (NULL・空・33 業種外)
    # は NULL 書換えせず保持したまま gap に載せ partial にする。
    report.gaps = gaps
    # 新規上場直後は EDINET コードリスト自体に未収載で、提出者業種を
    # 確定できない。収載までの猶予中は失敗にせず pending として残す
    # (実例: 657A。猶予切れ・収載済みなのに未確定は従来どおり失敗)。
    listed_codes = {r.code for r in records}
    by_code = {str(r.get("code") or ""): r for r in current}
    asof_date = date.fromisoformat(asof)
    pending_new: list[str] = []
    hard_gaps: list[str] = []
    for code in gaps:
        listed_raw = (by_code.get(code) or {}).get("latest_listing_date")
        listed_date = None
        if isinstance(listed_raw, str) and listed_raw:
            try:
                listed_date = date.fromisoformat(listed_raw)
            except ValueError:
                listed_date = None
        if (code not in listed_codes and listed_date is not None
                and 0 <= (asof_date - listed_date).days <= NEW_LISTING_GRACE_DAYS):
            pending_new.append(code)
        else:
            hard_gaps.append(code)
    report.pending_new_listings = pending_new
    if pending_new:
        logger.warning(
            "新規上場でEDINETコードリスト未収載のため業種未確定 (猶予%d日・失敗にしない): %s",
            NEW_LISTING_GRACE_DAYS, ",".join(pending_new))
    if hard_gaps:
        sample = ",".join(hard_gaps[:10])
        ctx.add_failure("sector33-gap", f"{len(hard_gaps)} 件の不足が残る: {sample}")
    if written > 0:
        ctx.add_success(written)
    elif (
        report.planned == 0
        and not hard_gaps
        and qualified
        and report.archive_page_id
        and not ctx.settings.dry_run
        and not getattr(ctx.args, "archive_only", False)
    ):
        # 原本照合と断面検証を終えて差分が本当に0件のときだけ検証済み0件にする。
        # 条件を満たさない0件は素の「成功」のまま残し、空振り検知の対象にする。
        ctx.confirm_zero_work(STATUS_VERIFIED_NO_CHANGE)
        logger.info("差分なしを確認済み (対象 %d 件・差分 0 件)", len(qualified))
    return report


def main(argv: list[str] | None = None, *, env: dict[str, str] | None = None) -> int:
    """D1 必須 + 想定外 local 拒否を `run_job` の前に typed STOP (exit 2)。"""
    parser = build_parser("EDINET sector33 のみ同期 (cadence)")
    parser.add_argument("--job-started-at", default=None, help="元Actions jobのJobs API実開始UTC時計（360分の予算を共有）")
    parser.add_argument("--archive-only", action="store_true", help="原本の物理照合後に終了し、業種を更新しない")
    args = parser.parse_args(argv)
    try:
        check_sector_config(load_settings(env=env), args)
    except SectorConfigError as exc:
        logger.error("config STOP: %s", exc)
        return 2
    return run_job("sector33_archive" if args.archive_only else JOB_NAME, execute, argv, parser=parser, env=env)


if __name__ == "__main__":
    main_exit(main())
