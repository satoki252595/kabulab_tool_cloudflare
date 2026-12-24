"""ジョブから Cloudflare 正本へ書くための薄い口 (docs/CF-CANONICAL-DESIGN.md)。

**書込順序は原本の保管先 (R2 / pCloud) → D1 で固定する。** 逆にすると「D1 に
行があるのに実体が無い」＝索引が嘘をつく状態を作る。保管先行なら最悪でも
「未索引ファイル」で、無害かつ後から突合で拾える。
"""

from __future__ import annotations

import logging
import mimetypes
from typing import TYPE_CHECKING

from ..config import CloudStoreSettings
from ..models import Source
from . import financial_forecasts, financials, keys, per_share_facts
from .d1 import D1Error, D1Store
from .pcloud import PCloudError, PCloudStore
from .r2 import R2Error, R2Store

if TYPE_CHECKING:
    from ..models import FinancialSummaryRecord, RawArtifact

logger = logging.getLogger(__name__)

# R2 に置く原本 = 画面・API が都度読むものだけ。ここに無い原本はすべて pCloud へ置く。
# 日証金の品貸料率は services/jss-api/src/shared/shina.ts が R2 から直接読む。
R2_RAW_DATASETS = frozenset({(Source.JSF.value, "shina")})

# jss_raw_files の列。R2 キーと1対1で対応する索引なので、本体データは持たない。
_RAW_COLUMNS = (
    "sha256", "r2_bucket", "r2_key", "derived_key", "derived_ext",
    "source", "datatype", "scope", "doc_id", "code", "data_date", "ext",
    "size_bytes", "license_tag", "convert_status",
    "first_fetched_at", "last_fetched_at",
)


def _content_type(path) -> str:
    guessed, _ = mimetypes.guess_type(str(path))
    return guessed or "application/octet-stream"


class CloudSink:
    """R2 と D1 への書き込み。設定が無ければ全メソッドが None を返して何もしない。

    戻り値の意味は local_store.sink と揃える:
    True=書けた / False=書こうとして失敗 / None=無効（対象外）。
    """

    def __init__(
        self, settings: CloudStoreSettings, *, writer: str, dry_run: bool = False
    ) -> None:
        self.settings = settings
        self.writer = writer
        self.dry_run = dry_run
        self._raw_bucket: R2Store | None = None
        self._pcloud: PCloudStore | None = None
        self._d1: D1Store | None = None
        # 1 ジョブ実行内の core_stocks.code -> id の解決結果。同じ銘柄が同日に
        # 複数の書類を出すのは普通なので、同じ SELECT を繰り返さない。
        self._stock_ids: dict[str, int | None] = {}

    @property
    def enabled(self) -> bool:
        return self.settings.enabled() and not self.dry_run

    @property
    def raw_bucket(self) -> R2Store:
        if self._raw_bucket is None:
            self._raw_bucket = R2Store(
                self.settings, self.settings.bucket_raw, writer=self.writer
            )
        return self._raw_bucket

    @property
    def pcloud(self) -> PCloudStore:
        if self._pcloud is None:
            self._pcloud = PCloudStore(self.settings, writer=self.writer)
        return self._pcloud

    @property
    def d1(self) -> D1Store:
        if self._d1 is None:
            self._d1 = D1Store(self.settings, writer=self.writer)
        return self._d1

    def upsert_raw_artifact(self, artifact: "RawArtifact") -> bool | None:
        """⑤原本を保管先 (R2_RAW_DATASETS は R2、それ以外は pCloud) へ置き、
        D1 jss_raw_files に索引を作る。

        保管先の設定が無いときに別の保管先へ黙って書かない（False を返す）。
        原本キーは SHA256 を含む immutable なので、同一内容の再取得は PUT を
        省略する。
        """
        if not self.enabled:
            return None
        if not (self.settings.r2_enabled() or self.settings.pcloud_enabled()):
            return None  # D1 だけの設定。原本の保管先を持たない実行
        in_r2 = (str(artifact.source), artifact.datatype) in R2_RAW_DATASETS
        dest = "R2" if in_r2 else "pCloud"
        if not (self.settings.r2_enabled() if in_r2 else self.settings.pcloud_enabled()):
            logger.warning("%s の設定が無いため⑤原本を保存できない: %s", dest, artifact.filename)
            return False
        store = self.raw_bucket if in_r2 else self.pcloud
        bucket_label = self.settings.bucket_raw if in_r2 else self.pcloud.bucket_label
        try:
            data_date = artifact.data_date
            ext = artifact.local_path.suffix.lstrip(".") or "bin"
            key = keys.raw_key(
                source=str(artifact.source),
                datatype=artifact.datatype,
                scope=artifact.scope,
                data_date=data_date,
                sha256=artifact.sha256,
                ext=ext,
                doc_id=artifact.doc_id,
            )
            if not store.exists(key):
                store.put_bytes(
                    key,
                    artifact.local_path.read_bytes(),
                    content_type=_content_type(artifact.local_path),
                )
            derived_key = derived_ext = None
            for converted in artifact.converted_paths:
                suffix = converted.suffix.lstrip(".")
                dkey = keys.derived_key(key, suffix=suffix)
                if not store.exists(dkey):
                    store.put_bytes(
                        dkey, converted.read_bytes(), content_type=_content_type(converted)
                    )
                # 索引に載せるのは代表1件（複数変換版がある場合は最初のもの）。
                if derived_key is None:
                    derived_key, derived_ext = dkey, suffix
        except (R2Error, PCloudError, OSError) as exc:
            logger.warning("%s ⑤原本の保存に失敗: %s: %s", dest, artifact.filename, exc)
            return False

        if not self.settings.d1_enabled():
            # 原本ストレージには残った。索引だけ後から作れるので False にはしない。
            logger.info("D1 未設定のため jss_raw_files の索引は作らない: %s", key)
            return True
        epoch = int(artifact.fetched_at.timestamp())
        try:
            self.d1.upsert(
                "jss_raw_files",
                list(_RAW_COLUMNS),
                [[
                    artifact.sha256, bucket_label, key, derived_key, derived_ext,
                    str(artifact.source), artifact.datatype, artifact.scope,
                    artifact.doc_id,
                    artifact.scope if artifact.scope != "ALL" else None,
                    None if data_date is None else data_date.isoformat(), ext, artifact.size_bytes,
                    artifact.license_tag.value, artifact.convert_status.value,
                    epoch, epoch,
                ]],
                conflict=["sha256"],
                # ⑤は同SHAを初回のmetadataで保持する。後日の再取得でその
                # data_date（未知のNULLを含む）と初回時計を塗り替えない。
                keep=["first_fetched_at", "data_date"],
            )
        except D1Error as exc:
            # 原本は保管先に残っている＝トレーサビリティは失われていない。
            logger.warning("D1 jss_raw_files への索引作成に失敗: %s: %s", key, exc)
            return False
        return True


    def prefetch_stock_ids(self, codes: list[str]) -> int | None:
        """③ の書込で使う `core_stocks.id` をまとめて先に解決しておく。

        任意の最適化。失敗しても per-code 解決へ落ちるだけなので、ここは
        例外を外へ出さない（呼び出し側にエラー処理を書かせない）。
        """
        if not self.enabled or not self.settings.d1_enabled():
            return None
        try:
            return financials.prefetch_stock_ids(
                self.d1, codes, cache=self._stock_ids
            )
        except D1Error as exc:
            logger.warning("core_stocks.id の一括解決に失敗（個別解決へ）: %s", exc)
            return None

    def upsert_financial_summary(
        self,
        record: "FinancialSummaryRecord",
        *,
        doc_id: str | None,
        raw_sha256: str | None,
    ) -> bool | None:
        """③財務サマリを D1 `jss_financials` へ upsert する。

        `raw_sha256` は ⑤原本索引 `jss_raw_files.sha256`（PK）への結合キー。
        歴史的なNotion保管だけの原本にはR2索引が無いので、原本SHA付きの実
        `provenance.raw_page_id` も保存する。未知はNULLで、R2 keyやPDF IDを推測しない。

        `core_stocks.id` の解決も**この try の中**に入れてある。外に出すと
        SELECT の失敗が例外としてここを素通りし、このクラスが宣言している
        「True=書けた / False=失敗 / None=対象外」の契約が破れる。
        """
        if not self.enabled:
            return None
        if not self.settings.d1_enabled():
            return None
        try:
            stock_id = financials.resolve_stock_id(
                self.d1, record.code, cache=self._stock_ids
            )
            financials.write(
                self.d1,
                [
                    financials.record_to_row(
                        record,
                        stock_id=stock_id,
                        doc_id=doc_id,
                        raw_sha256=raw_sha256,
                    )
                ],
            )
        except D1Error as exc:
            # 移行前の本番は PK に consolidated が無く、ON CONFLICT が一致する
            # UNIQUE を見つけられずここに来る。**黙って後勝ちさせない**ための
            # 失敗なので、メッセージに移行の要否が読めるようにしておく。
            logger.warning(
                "D1 %s への ③ 書き込みに失敗: %s %s: %s",
                financials.TABLE, record.code, record.fiscal_period_end, exc,
            )
            return False
        return True

    def upsert_per_share_facts(
        self,
        record: "FinancialSummaryRecord",
        diagnostics: dict[str, dict],
        *,
        doc_id: str | None,
        raw_sha256: str | None,
    ) -> bool | None:
        """1株当たり指標の出典 fact を D1 `jss_per_share_facts` へ書く (#651)。

        ③財務サマリ本体とは独立のベストエフォート。fact 書込の失敗で
        ③の成功を巻き戻さない (呼び出し側の `_cloud` が cloud_failed に
        計上する)。doc_id が無い場合は書類を特定できないため書かない。
        """
        if not self.enabled:
            return None
        if not self.settings.d1_enabled():
            return None
        try:
            rows = per_share_facts.build_rows(
                record, diagnostics, doc_id=doc_id, raw_sha256=raw_sha256
            )
            per_share_facts.write(self.d1, rows)
        except D1Error as exc:
            logger.warning(
                "D1 %s への fact 書き込みに失敗: %s %s: %s",
                per_share_facts.TABLE, record.code, doc_id, exc,
            )
            return False
        return True

    def upsert_financial_forecast(
        self,
        record: "FinancialSummaryRecord",
        diagnostics: dict[str, dict],
        *,
        doc_id: str | None,
        raw_sha256: str | None,
    ) -> bool | None:
        """会社予想を D1 `jss_financial_forecasts` へ書く (#652)。

        ③本体とは独立のベストエフォート。予想要素が書類に無い場合は
        正常な 0 行 (True)。書くのは tdnet_hourly だけ — EDINET の
        ③上書きで予想が消える構造 (#648) をここで断つ。
        """
        if not self.enabled:
            return None
        if not self.settings.d1_enabled():
            return None
        try:
            rows = financial_forecasts.build_rows(
                record, diagnostics, doc_id=doc_id, raw_sha256=raw_sha256
            )
            financial_forecasts.write(self.d1, rows)
        except D1Error as exc:
            logger.warning(
                "D1 %s への予想書き込みに失敗: %s %s: %s",
                financial_forecasts.TABLE, record.code, doc_id, exc,
            )
            return False
        return True


__all__ = ["CloudSink"]
