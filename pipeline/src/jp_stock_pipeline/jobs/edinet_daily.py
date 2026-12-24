"""edinet_daily: 当日書類一覧 → XBRL/CSV/PDF取得 → ③④⑤ (§8.2, P3。トラックA)。

- 財務系書類 (有報/訂正有報/四半期/半期) は type=5 CSV を優先取得し、
  無ければ type=1 XBRL をパース (§5.2)
- 全取得単位の原本を ⑤ へ必ずアップロード (§8.1-4)
- EDINET は commercial-ok (出典記載 §2.1)
"""

from __future__ import annotations

import hashlib
import io
import logging
import os
import re
import stat
import tempfile
import zipfile
from collections.abc import Callable
from dataclasses import asdict
from datetime import date, datetime, timedelta
from functools import partial
from pathlib import Path

from ..cloud_store import notion_pages
from ..cloud_store.d1 import D1Error, D1Store
from ..collectors import edinet, edinet_codelist
from ..convert import json_to_parquet, xbrl_to_csv
from ..http import FetchError
from ..licensing import LicenseTag, source_license
from ..models import ConvertStatus, Provenance, RawArtifact, Source, now_jst
from ..notion import file_upload, saved_edinet, upsert
from ..notion.client import NotionUnknownResultError
from ..transform import normalize
from ..transform.direct_roa import _dei
from ..transform.direct_roa_table import has_roa_table_candidate
from .runner import (
    STATUS_OBSERVED_EMPTY,
    STATUS_OUTSIDE_SCOPE,
    JobContext,
    apply_limit,
    build_parser,
    main_exit,
    run_job,
)
from .scheduled import add_scheduled_argument, assert_scheduled_io, assert_scheduled_source, scheduled_target, source_request_options

logger = logging.getLogger(__name__)

JOB_NAME = "edinet_daily"

# cron の予定時刻 (JST)。.github/workflows/edinet_daily.yml の "0 12 * * 1-5" = 21:00 JST。
# GitHub Actions のスケジュール遅延で実際の起動が翌日 JST へずれるため、起動時刻の
# JST 日付をそのまま対象日にしてはならない (2026-08-27〜09-10 の実測で +3.5h〜+9.5h
# 遅延し、11 営業日連続で「翌日」の空一覧を取得し続けた)。
SCHEDULE_HOUR_JST = 21

# 財務数値の抽出対象 (§4): 有報・四半期・半期と、それぞれの訂正報告書。
# 一覧収集だけでなく CSV/XBRL 抽出・kabuMCP 原本引渡しまで同じ経路へ通す。
FINANCIAL_DOC_TYPES = frozenset({
    edinet.DOC_TYPE_ANNUAL_REPORT,
    edinet.DOC_TYPE_ANNUAL_REPORT_AMEND,
    edinet.DOC_TYPE_QUARTERLY_REPORT,
    edinet.DOC_TYPE_QUARTERLY_REPORT_AMEND,
    edinet.DOC_TYPE_SEMIANNUAL_REPORT,
    edinet.DOC_TYPE_SEMIANNUAL_REPORT_AMEND,
})


def _copy_kabumcp_csv(artifact: RawArtifact, doc_id: str, cache_dir: Path) -> str:
    """永続化済み type5 原本を既存 kabuMCP パーサへ渡す。既存ファイルは上書きしない。"""
    if not re.fullmatch(r"S[0-9A-Z]{7}", doc_id):
        raise ValueError("不正な EDINET docID")
    if (
        artifact.source != Source.EDINET
        or artifact.datatype != "csv"
        or artifact.license_tag != LicenseTag.COMMERCIAL_OK
    ):
        raise ValueError("EDINET / csv / commercial-ok の原本のみ連携可能")
    if artifact.url != f"{edinet.EDINET_API_BASE}/documents/{doc_id}?type=5":
        raise ValueError("原本 URL と docID / type=5 が一致しない")
    data = artifact.local_path.read_bytes()
    if hashlib.sha256(data).hexdigest() != artifact.sha256:
        raise ValueError("原本 SHA-256 不一致")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if not any(n.lower().endswith(".csv") for n in archive.namelist()):
            raise ValueError("CSV を含まない ZIP")
        if archive.testzip() is not None:
            raise ValueError("ZIP CRC 不一致")

    cache_dir.mkdir(parents=True, exist_ok=True)
    target = cache_dir / f"{doc_id}.zip"
    # 同じディレクトリの一時ファイルを hard-link で公開。rename/replace と異なり、
    # 競合した既存ファイルを上書きしない。途中までの ZIP も読者へ見せない。
    with tempfile.NamedTemporaryFile(dir=cache_dir, prefix=f".{doc_id}-", delete=False) as tmp:
        temporary = Path(tmp.name)
        try:
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
            try:
                os.link(temporary, target)
            except FileExistsError:
                # symlink/FIFO 等を追わず、通常ファイルだけ照合する。
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                with os.fdopen(os.open(target, flags), "rb") as existing:
                    if not stat.S_ISREG(os.fstat(existing.fileno()).st_mode):
                        raise ValueError("既存キャッシュが通常ファイルでない")
                    if hashlib.file_digest(existing, "sha256").hexdigest() != artifact.sha256:
                        raise ValueError("同じ docID の既存キャッシュと内容が異なる（上書き拒否）")
                return "unchanged"
            return "created"
        finally:
            temporary.unlink()


def _export_kabumcp_cache(ctx: JobContext, artifact: RawArtifact, doc_id: str) -> None:
    cache_dir = getattr(ctx.args, "kabumcp_cache_dir", None)
    if cache_dir is None:
        return
    if ctx.settings.dry_run:
        logger.info("kabuMCP cache dry-run: 書込スキップ doc_id=%s", doc_id)
        return
    if artifact.datatype == "xbrl":
        # 任意 cache-export の正式対象外。合法 skip として情報記録のみ
        # (失敗計上しない — exit 非0 の根拠にしない)。
        logger.info("kabuMCP cache skip: type1 原本は連携対象外 doc_id=%s", doc_id)
        return
    try:
        result = _copy_kabumcp_csv(artifact, doc_id, cache_dir)
        logger.info("kabuMCP cache %s: doc_id=%s", result, doc_id)
    except Exception as exc:  # noqa: BLE001 - 保存済みの Notion/ローカルは巻き戻さない
        ctx.add_failure(f"kabumcp:{doc_id}", f"キャッシュ連携失敗: {exc}")


def _fetch_financial_tidy(
    ctx: JobContext, doc_id: str, code: str, data_date: date | None, csv_flag: object
):
    """一覧の CSV 提供フラグに従い type=5 または type=1 を取得する。

    tidy 変換の失敗では原本を失わない: convert_status=失敗 を記録して
    原本はそのまま ⑤ アップロードに進める (§5.2「変換失敗時も原本保存は成立」)。
    """
    assert_scheduled_source(ctx.args, now_jst())
    if csv_flag == "1":
        artifact = edinet.fetch_document(
            ctx.settings, doc_id, 5, code=code, data_date=data_date, **source_request_options(ctx.args)
        )
        parser = xbrl_to_csv.edinet_csv_zip_to_tidy
    elif csv_flag == "0":
        artifact = edinet.fetch_document(
            ctx.settings, doc_id, 1, code=code, data_date=data_date, **source_request_options(ctx.args)
        )
        parser = xbrl_to_csv.xbrl_zip_to_tidy
    else:
        raise FetchError("EDINET 一覧の CSV 提供フラグが未取得・不正")

    tidy = None
    try:
        tidy = parser(artifact.local_path.read_bytes(), code, doc_id)
        xbrl_to_csv.write_tidy(tidy, artifact)
    except Exception:
        logger.exception(
            "tidy 変換失敗 (原本は保全し ⑤ へ。③ 反映はスキップ §5.2): doc_id=%s", doc_id
        )
        artifact.convert_status = ConvertStatus.FAILED
        # 本物の変換失敗は欠損として計上する (exit 非0 の根拠 §3-2)。
        # 原本保存は続ける (return は変えない)。
        ctx.add_failure(doc_id, "tidy 変換失敗 (原本は保全)")
    return artifact, tidy


def _resolve_master_id(
    ctx: JobContext, code: str, master_map: dict[str, str], master_map_ok: bool, doc_id: str
) -> str | None:
    """① relation の page_id を解決する。事前マップ優先、未取得時は per-record 検索。

    マップ miss は relation 欠落のみ(④ 行は書ける。重複は起きない)なので degrade。
    検索失敗も relation 無しで本体は書く(§3-2 双方向フェールセーフ)。
    """
    if not code:
        return None
    if master_map_ok:
        return master_map.get(code)
    try:
        return upsert.find_stock_master_page(ctx.client, ctx.settings, code)
    except Exception as exc:  # noqa: BLE001 - relation 解決失敗は本体を止めない
        logger.warning(
            "① relation 解決失敗 (master_id=None で続行 doc_id=%s): %s", doc_id, exc
        )
        return None


def _roa_table_original(
    ctx: JobContext, doc: dict, artifact: RawArtifact, tidy, *, sha_map, target_date
):
    """平坦CSVが直接値を持たない適格な年次表だけ、同一有報全type1へ切り替える。

    CSVは呼出前に⑤へ物理保管済み。保存type1検索失敗/異原本/既存値不一致はHOLDし、
    別値による補完や他年度表の復元はしない。原本は失敗時も⑤へ保全する。
    """
    if (
        artifact.datatype != "csv"
        or doc.get("csvFlag") != "1"
        or tidy is None
        or doc.get("docTypeCode") not in ("120", "130")
        or not has_roa_table_candidate(tidy)
    ):
        return artifact, tidy
    prov = Provenance(
        source=Source.EDINET,
        license_tag=source_license(Source.EDINET),
        data_date=artifact.data_date,
        fetched_at=artifact.fetched_at,
    )
    before = normalize.tidy_to_financial_record(
        tidy, artifact.scope, prov, disclosure_type="本決算"
    )
    if before is None or before.consolidated != "連結":
        raise ValueError("候補ROA表の年次・連結資格を確定できない")
    if before.roa_pct is not None:
        return artifact, tidy  # CSVで直接値を読める場合は追加type1取得をしない。
    issuer = doc.get("edinetCode")
    if (
        not isinstance(issuer, str)
        or not re.fullmatch(r"E[0-9]{5}", issuer)
        or _dei(tidy, "EDINETCodeDEI") != issuer
    ):
        raise ValueError("候補ROA表の提出主体が一覧と一致しない")
    native_code = _dei(tidy, "SecurityCodeDEI")
    if native_code != artifact.scope + "0" and not (
        native_code == "00000" and doc.get("secCode") in (None, "00000")
    ):
        raise ValueError("候補ROA表のnative証券コードが一覧の同定と一致しない")
    doc_id = doc["docID"]
    full = saved_edinet.read_saved_type1(
        ctx.client, ctx.settings, doc_id, artifact.scope, artifact.data_date,
        edinet_code=issuer, fiscal_period_end=before.fiscal_period_end,
    )
    if full is None:
        assert_scheduled_source(ctx.args, now_jst())
        full = edinet.fetch_document(
            ctx.settings, doc_id, 1, code=artifact.scope, data_date=artifact.data_date, **source_request_options(ctx.args)
        )
    if full.size_bytes > saved_edinet.MAX_ZIP_BYTES:
        ctx.upload_raw(full, sha_map=sha_map, sha_map_date=target_date)
        raise ValueError("候補ROA表のtype1が5MiB予算を超えたため原本保全してHOLD")
    try:
        full_tidy = xbrl_to_csv.xbrl_zip_to_tidy(
            full.local_path.read_bytes(), artifact.scope, doc_id
        )
        xbrl_to_csv.write_tidy(full_tidy, full)
    except Exception:
        full.convert_status = ConvertStatus.FAILED
        ctx.upload_raw(full, sha_map=sha_map, sha_map_date=target_date)
        raise
    mismatch = next((name for name in (
        "EDINETCodeDEI",
        "SecurityCodeDEI",
        "CurrentPeriodEndDateDEI",
        "CurrentFiscalYearEndDateDEI",
        "TypeOfCurrentPeriodDEI",
        "WhetherConsolidatedFinancialStatementsArePreparedDEI",
    ) if (original := _dei(tidy, name)) is None or _dei(full_tidy, name) != original), None)
    # 同じ6DEIの確認結果だけを使用。未確認原本も従来どおり保全するが銘柄を結ばない。
    if mismatch is None:
        full.qualified_master_page_id = artifact.qualified_master_page_id
    full.notion_page_id = ctx.upload_raw(full, sha_map=sha_map, sha_map_date=target_date)
    if mismatch is not None:
        raise ValueError("候補ROA表type1とCSVのnative DEIが一致しない: " + mismatch)
    after = normalize.tidy_to_financial_record(
        full_tidy, artifact.scope, prov, disclosure_type="本決算"
    )
    if after is None or after.roa_pct is None:
        raise ValueError("候補ROA表の当期純利益実績値を直接確認できない")
    old_values, new_values = asdict(before), asdict(after)
    changed = [
        k
        for k in old_values
        if k not in ("roa_pct", "provenance") and old_values[k] != new_values[k]
    ]
    if changed:
        raise ValueError("候補ROA表type1で既存財務値が変わるためHOLD: " + ",".join(changed))
    _export_kabumcp_cache(ctx, artifact, doc_id)  # 同文書のCSV連携を失わない。
    logger.info("候補ROA表の同一type1原本を採用: docID=%s 既存財務値不変", doc_id)
    return full, full_tidy


def load_issuer_codelist(ctx: JobContext, not_before: date) -> RawArtifact:
    """通常の保存loader→明示不足時だけ公式1 ZIP→共通物理archive。"""
    artifact = saved_edinet.read_saved_codelist(ctx.client, ctx.settings, not_before=not_before)
    if artifact is None:
        assert_scheduled_source(ctx.args, now_jst())
        artifact = edinet_codelist.fetch_codelist(ctx.settings, **source_request_options(ctx.args))
        artifact.notion_page_id = ctx.upload_raw(artifact)
    if artifact.notion_page_id is None:
        raise ValueError("公式銘柄表の物理原本が未資格")
    return artifact


def _process_document(
    ctx: JobContext,
    doc: dict,
    list_page_id: str,
    *,
    master_map: dict[str, str] | None = None,
    master_map_ok: bool = False,
    edinet_map: dict[str, str] | None = None,
    disc_map: dict[str, tuple[str, dict]] | None = None,
    disc_map_ok: bool = False,
    target_date: date | None = None,
    sha_map: dict[str, str] | None = None,
    codelist_loader: Callable[[date], RawArtifact] | None = None,
) -> str | None:
    master_map = master_map or {}
    disc_map = disc_map or {}
    doc_id = doc["docID"]
    resolved = edinet.resolve_company_code(doc, edinet_map if edinet_map is not None else {})
    if (
        resolved is None
        and doc.get("secCode") in (None, "00000")
        and doc.get("docTypeCode") in ("120", "130")
    ):
        if codelist_loader is not None and edinet.company_edinet_code(doc) is not None:
            submitted = edinet._parse_submit_datetime(doc["submitDateTime"]).date()
            catalog = codelist_loader(submitted)
            catalog_bytes = catalog.local_path.read_bytes()
            if (len(catalog_bytes) != catalog.size_bytes
                    or hashlib.sha256(catalog_bytes).hexdigest() != catalog.sha256):
                raise ValueError("公式銘柄表の分類前bytes/SHAが不一致")
            classification = edinet_codelist.classify_issuer_listing(
                catalog_bytes,
                edinet_code=doc.get("edinetCode"),
                corporate_number=doc.get("JCN"),
                not_before=submitted,
                observed_on=now_jst().date(),
            )
            if classification.status == "excluded_nonlisted":
                logger.info(
                    "excluded_nonlisted: docID=%s issuer=%s JCN=%s asOf=%s "
                    "sourceSHA=%s archivePage=%s sourceLine=%s (body取得/財務書込0)",
                    doc_id,
                    doc["edinetCode"],
                    doc["JCN"],
                    classification.as_of,
                    catalog.sha256,
                    catalog.notion_page_id,
                    classification.line,
                )
                return "excluded_nonlisted"
            raise ValueError("NULL証券コードの年次書類は未解決: " + classification.reason)
        # 原本を取る前に停止。未観測の提出者を別銘柄へ補完しない。
        raise ValueError("NULL証券コードの年次書類を①マスタで一意に特定できない")
    code = resolved if resolved is not None else ""
    # 既存①mapと原一覧のliteral証券コードが結ぶ個社だけ。逆引き/未解決を推測しない。
    raw_master_id = (
        master_map.get(code)
        if master_map_ok and doc.get("secCode") not in (None, "00000") else None
    )
    doc_type_code = str(doc.get("docTypeCode") or "")
    submit = doc.get("submitDateTime") or ""
    data_date: date | None = None
    if submit:
        try:
            data_date = datetime.strptime(submit[:10], "%Y-%m-%d").date()
        except ValueError:
            data_date = None

    doc_raw_page: str | None = None
    tidy = None
    tidy_artifact: RawArtifact | None = None

    # 財務系: CSV/XBRL → tidy 変換版付き原本を ⑤ へ (変換失敗でも原本は上げる §5.2)
    # 実解析原本 (Type5 CSV / 無ければ実 Type1 ZIP) の Notion ⑤ 物理保管が
    # ③④ 構造化保存の前提条件。本番共通 strict のため Notion 未保管はこの場で
    # 送出され、PDF/構造化保存より前に書類単位を中止する (§8.1-4)。
    if doc_type_code in FINANCIAL_DOC_TYPES:
        tidy_artifact, tidy = _fetch_financial_tidy(ctx, doc_id, code, data_date, doc.get("csvFlag"))
        tidy_artifact.qualified_master_page_id = raw_master_id
        doc_raw_page = ctx.upload_raw(tidy_artifact, sha_map=sha_map, sha_map_date=target_date)
        tidy_artifact.notion_page_id = doc_raw_page
        tidy_artifact, tidy = _roa_table_original(
            ctx, doc, tidy_artifact, tidy, sha_map=sha_map, target_date=target_date
        )
        doc_raw_page = tidy_artifact.notion_page_id

    # 一覧に未提供と明示された PDF は要求しない。通信・保管失敗は続行しない。
    pdf_flag = doc.get("pdfFlag")
    if pdf_flag == "1":
        assert_scheduled_source(ctx.args, now_jst())
        pdf_artifact = edinet.fetch_document(
            ctx.settings, doc_id, 2, code=code, data_date=data_date, **source_request_options(ctx.args)
        )
        pdf_artifact.qualified_master_page_id = raw_master_id
        json_to_parquet.convert_artifact(pdf_artifact, "pdf")
        pdf_page = ctx.upload_raw(pdf_artifact, sha_map=sha_map, sha_map_date=target_date)
        if doc_type_code not in FINANCIAL_DOC_TYPES:
            # 財務系の ④ 原本ポインタは実解析原本 (tidy) のみに限る。PDF は
            # 別目的の原本として ⑤ へ残すが、財務系 ④ の指し先にしない
            # (一覧/PDF による実 ZIP 代替の不可 §8.1-4)。
            doc_raw_page = doc_raw_page or pdf_page
    elif pdf_flag == "0":
        logger.info("PDF 未提供 (一覧 pdfFlag=0): doc_id=%s", doc_id)
    else:
        raise FetchError("EDINET 一覧の PDF 提供フラグが未取得・不正")

    # ④ 開示書類 upsert (キー=docID)。原本は書類自身 → 無ければ一覧原本
    # (財務系以外のみ。一覧/PDF は実 ZIP の代用にしない)。
    record = edinet.to_disclosure_record(doc, raw_page_id=doc_raw_page or list_page_id)
    if doc.get("secCode") is None and doc.get("docTypeCode") in ("120", "130"):
        record.code = resolved  # マスタからの明示識別。raw secCode は NULL のまま。
    # ① relation 解決。事前マップがあれば per-record 検索を省く(§8.3)。マップ miss は
    # relation 欠落のみ(重複は起きない)なので benign degrade。マップ未取得時は従来の
    # per-record 検索へフォールバック。
    master_id = _resolve_master_id(
        ctx, record.code, master_map, master_map_ok, doc_id
    )
    # ④ dedup を事前マップで省く。date-scoped マップは対象日のレコードにのみ信用できる
    # ため、disclosed_at が対象日と一致する場合のみ page_resolved（範囲外は per-record
    # 検索＝重複防止）。
    disc_resolved = bool(
        disc_map_ok and target_date is not None
        and record.disclosed_at.date() == target_date
    )
    disc_entry = disc_map.get(doc_id) if disc_resolved else None
    existing_pid = disc_entry[0] if disc_entry else None
    existing_props = disc_entry[1] if disc_entry else None
    # L-20: 既存行と同値なら再 PATCH を省く（tdnet_hourly と同じ）。
    # ローカル系統には書く（persist の notion 側だけを no-op にする）。
    if existing_props is not None and upsert.disclosure_matches_page(
        existing_props, record, master_id
    ):
        notion_write = partial(_existing_page_id, existing_pid)
    else:
        notion_write = partial(
            upsert.upsert_disclosure,
            ctx.client, ctx.settings, record, master_id,
            existing_page_id=existing_pid, page_resolved=disc_resolved,
        )
    # ④ を Notion とローカルへ独立に書く（双方向フェールセーフ）
    assert_scheduled_io(ctx.args, now_jst())
    if not ctx.persist(
        record,
        notion_write,
        label=f"④{doc_id}",
    ):
        raise RuntimeError(f"④ を Notion/ローカル両系統に書けず: {doc_id}")

    # ⑧ XBRL 全ファクト（定性 textBlock 含む）をローカル専用ストアへミラー（§7.1）。
    # Notion ③ は要約のみのため、有報の非構造化情報はここに保持する。ベストエフォート。
    if tidy is not None and tidy_artifact is not None:
        assert_scheduled_io(ctx.args, now_jst())
        ctx.mirror_xbrl_facts(tidy, tidy_artifact)

    # ③ 財務サマリ (有報は既定で本決算、四半期は tidy の DEI から導出)。
    # 信託・投資信託の決算は、原本と ④ だけを残し、会社の業績にはしない。
    if (
        tidy is not None and tidy_artifact is not None and code
        and not edinet.is_fund_document(doc)
    ):
        prov = Provenance(
            source=Source.EDINET,
            license_tag=source_license(Source.EDINET),  # commercial-ok (§2.1)
            data_date=data_date,
            fetched_at=tidy_artifact.fetched_at,
            raw_page_id=tidy_artifact.notion_page_id,
        )
        diagnostics: dict[str, dict] = {}
        fin = normalize.tidy_to_financial_record(
            tidy, code, prov,
            disclosure_type="本決算" if doc_type_code in ("120", "130") else None,
            disclosed_at=record.disclosed_at,
            diagnostics=diagnostics,
        )
        # `fin is not None` は明示ガードにする。`if fin is not None and not
        # ctx.persist(...)` の形だと、Cloudflare への書き込みを「raise の次の行」に
        # 足すと到達不能になり、外側インデントに足すと fin=None を踏む。
        if fin is not None:
            assert_scheduled_io(ctx.args, now_jst())
            if not ctx.persist(
                fin,
                lambda: upsert.upsert_financial_summary(
                    ctx.client, ctx.settings, fin, master_id
                ),
                label=f"③{doc_id}",
            ):
                raise RuntimeError(f"③ を Notion/ローカル両系統に書けず: {doc_id}")
            # Cloudflare 正本 (D1 jss_financials)。器だけあって 0 行だった表への
            # 唯一の writer。⑤原本とは raw_sha256 で結ぶ。
            assert_scheduled_io(ctx.args, now_jst())
            ctx.cloud_financial_summary(
                fin, doc_id=doc_id, raw_sha256=tidy_artifact.sha256
            )
            # 1株当たり指標の出典 fact (#651)。③本体とは独立のベストエフォート。
            assert_scheduled_io(ctx.args, now_jst())
            ctx.cloud_per_share_facts(
                fin, diagnostics, doc_id=doc_id, raw_sha256=tidy_artifact.sha256
            )

    if tidy_artifact is not None:
        _export_kabumcp_cache(ctx, tidy_artifact, doc_id)


def default_target_date(now: datetime) -> date:
    """既定の対象日 = cron の予定日 (起動時刻の JST 日付ではない)。

    予定は毎営業日 SCHEDULE_HOUR_JST 時 (JST)。したがって、それより前に始まった
    実行は「前日の予定分が遅延したもの」であり、対象日は前日である。この規則は
    予定時刻から 24 時間未満の遅延をすべて正しい日へ吸収する (§3-2 欠損を作らない)。
    """
    if now.hour >= SCHEDULE_HOUR_JST:
        return now.date()
    return now.date() - timedelta(days=1)


def execute(ctx: JobContext) -> None:
    started = now_jst()
    planned_date = scheduled_target(JOB_NAME, ctx.args, started)
    target_date = planned_date if planned_date is not None else ctx.args.date or default_target_date(started)
    logger.info(
        "対象日 %s (起動 %s JST / 指定=%s)",
        target_date.isoformat(), started.isoformat(timespec="seconds"),
        "あり" if ctx.args.date else "なし",
    )

    # ⑤ 重複検索の事前マップ（L-21）。原本ごとの 1 req を対象日 1 回にまとめる。
    # 失敗時は per-record 検索へ（upload 側の既定動作）。
    try:
        sha_map: dict[str, str] | None = file_upload.load_raw_page_map(
            ctx.client, ctx.settings, data_date=target_date
        )
    except Exception as exc:  # noqa: BLE001 - 失敗時は per-record 検索へフォールバック
        logger.warning("⑤ 事前マップ取得失敗 → per-record 検索にフォールバック: %s", exc)
        sha_map = None

    # 1-4. 書類一覧取得・原本⑤UL（本番共通 strict: Notion⑤未保管で中止 §8.1-4）
    assert_scheduled_source(ctx.args, now_jst())
    list_artifact, docs = edinet.list_documents(ctx.settings, target_date, **source_request_options(ctx.args))
    json_to_parquet.convert_artifact(list_artifact, "json")
    list_page_id = ctx.upload_raw(list_artifact, sha_map=sha_map, sha_map_date=target_date)

    # 大量保有報告書(350/360)は保有者が提出するため secCode が入らない。実測で
    # 992件中956件(96%)が空で、secCode だけで絞ると ほぼ全て取りこぼしていた。
    # 対象会社は issuerEdinetCode から ① の EDINETコード逆引きで解決する。
    target_documents = [d for d in docs if edinet.is_target_document(d)]
    targets = [d for d in target_documents if edinet.has_identifiable_company(d)]
    targets = apply_limit(targets, ctx.args.limit)
    selection_complete = len(targets) == len(target_documents)
    logger.info("対象書類 %d / 一覧 %d 件", len(targets), len(docs))

    if not docs:
        # 原本保管後、この観測時点の空一覧を記録する。日全体の確定ではない。
        ctx.confirm_zero_work(STATUS_OBSERVED_EMPTY)
        logger.warning(
            "EDINET 検証済み空一覧: date=%s count=0（この観測時点の提出書類なし）",
            target_date.isoformat(),
        )
        return

    if not target_documents:
        ctx.confirm_zero_work(STATUS_OUTSIDE_SCOPE)
        return

    # ① relation マップ(全件・有界)と ④ dedup マップ(対象日のみ)を1回ずつ事前ロード。
    # 書類ごとの ① 検索・④ 検索(各1req)を排除する(§8.3。繁忙日=有報集中の timeout 対策)。
    # 取得失敗時は per-record 検索へ degrade(all-or-nothing)。
    # ① は1回のスキャンで {コード: page_id} と {EDINETコード: コード} の両方を作る
    # （大量保有報告書の対象会社解決に後者が要る。追加の API 呼び出しは発生しない）。
    master_map, edinet_map, master_map_ok = _load_master_maps(ctx)
    logger.info("① マップ: 銘柄 %d 件 / EDINETコード逆引き %d 件", len(master_map), len(edinet_map))
    disc_map, disc_map_ok = _load_map_guarded(
        lambda: upsert.load_disclosure_page_entries(
            ctx.client, ctx.settings, disclosed_date=target_date
        ),
        "④",
    )

    codelist: RawArtifact | None = None
    codelist_error: Exception | None = None
    codelist_attempted = False

    def load_codelist(submitted: date) -> RawArtifact:
        # 1 run 1回だけ。保管・読取結果不明で次の書類から再送しない。
        nonlocal codelist, codelist_error, codelist_attempted
        if not codelist_attempted:
            codelist_attempted = True
            try:
                codelist = load_issuer_codelist(ctx, max(submitted, target_date))
            except Exception as exc:
                codelist_error = exc
                raise
        if codelist_error is not None:
            raise codelist_error
        if codelist is None or codelist.notion_page_id is None:
            raise ValueError("公式銘柄表の物理原本が未資格")
        return codelist

    excluded_nonlisted = 0
    for doc in targets:
        assert_scheduled_source(ctx.args, now_jst())
        try:
            outcome = _process_document(
                ctx, doc, list_page_id,
                master_map=master_map, master_map_ok=master_map_ok,
                edinet_map=edinet_map,
                disc_map=disc_map, disc_map_ok=disc_map_ok, target_date=target_date,
                sha_map=sha_map,
                codelist_loader=load_codelist,
            )
            if outcome == "excluded_nonlisted":
                excluded_nonlisted += 1
                continue  # 財務保存の成功件数には数えない。
            ctx.add_success()
        except (FetchError, file_upload.RawUploadError, NotionUnknownResultError):
            raise  # 取得・原本保管が不明なまま次の書類を取得しない。
        except Exception as exc:
            ctx.add_failure(doc.get("docID", "?"), f"書類処理失敗: {exc}")

    logger.info("EDINET 母集団外: excluded_nonlisted=%d (取得一覧の原本は保管済み)", excluded_nonlisted)
    if targets and selection_complete and excluded_nonlisted == len(targets):
        ctx.confirm_zero_work(STATUS_OUTSIDE_SCOPE)


def _existing_page_id(pid: str) -> str:
    """同値 skip 時の notion 書き込み（何も書かず既存 page_id を返す）。"""
    return pid


def _load_master_maps(
    ctx: JobContext,
) -> tuple[dict[str, str], dict[str, str], bool]:
    """① マップ 2 種を D1 写しから読む。無ければ Notion スキャンへ（L-20）。

    EDINET 逆引きも D1 区画 `stock_master_by_edinet` から読む。どちらか一方
    でも空なら両方スキャンで取り直す（1 回のスキャンで両方作れるため）。
    """
    settings = ctx.settings.cloud_store
    if settings.d1_enabled():
        try:
            store = D1Store(settings, writer=JOB_NAME)
            stock = notion_pages.load_stock_master_map(store)
            by_edinet = notion_pages.load_edinet_code_map(store)
        except D1Error as exc:
            logger.warning("① D1 写しを読めない → Notion スキャンにフォールバック: %s", exc)
        else:
            if stock and by_edinet:
                logger.info(
                    "① マップ: D1 写し stock %d 件 / edinet逆引き %d 件（スキャンを省いた）",
                    len(stock), len(by_edinet),
                )
                return stock, by_edinet, True
            logger.warning("① D1 写しが空 → Notion スキャンにフォールバック")
    master_pages: list[dict] = []

    def _load_master() -> dict[str, str]:
        master_pages.clear()
        master_pages.extend(ctx.client.query_database(ctx.settings.db_id("stock_master")))
        return upsert._master_map_from_pages(master_pages)

    master_map, master_map_ok = _load_map_guarded(_load_master, "①")
    edinet_map = upsert._edinet_map_from_pages(master_pages) if master_map_ok else {}
    return master_map, edinet_map, master_map_ok


def _load_map_guarded(loader, label: str):
    """事前マップを all-or-nothing でロードする。失敗時は ({}, False) で per-record へ。"""
    try:
        return loader(), True
    except Exception as exc:  # noqa: BLE001 - 失敗時は per-record 検索へフォールバック
        logger.warning("%s 事前マップ取得失敗 → per-record 検索にフォールバック: %s", label, exc)
        return {}, False


def main(argv: list[str] | None = None, *, env: dict[str, str] | None = None) -> int:
    parser = build_parser("EDINET当日書類 → ③④⑤ (毎営業日21:00 JST)")
    add_scheduled_argument(parser)
    parser.add_argument(
        "--kabumcp-cache-dir", type=Path, default=None,
        help="永続化済み type5 CSV ZIP を kabuMCP 用キャッシュへ追加（既定OFF・上書き禁止）",
    )
    return run_job(JOB_NAME, execute, argv, parser=parser, env=env)


if __name__ == "__main__":
    main_exit(main())
