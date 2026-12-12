"""ジョブから Cloudflare 正本へ書くための薄い口 (docs/CF-CANONICAL-DESIGN.md)。

**書込順序は R2 → D1 で固定する。** 逆にすると「D1 に行があるのに R2 に
オブジェクトが無い」＝索引が嘘をつく状態を作る。R2 先行なら最悪でも
「未索引オブジェクト」で、無害かつ後から突合で拾える。
"""

from __future__ import annotations

import logging
import mimetypes
from datetime import date
from typing import TYPE_CHECKING

from ..config import CloudStoreSettings
from . import financial_forecasts, financials, keys, per_share_facts
from .d1 import D1Error, D1Store
from .pcloud import PCloudError, PCloudStore
from .r2 import R2Error, R2Store

if TYPE_CHECKING:
    from ..models import FinancialSummaryRecord, RawArtifact

logger = logging.getLogger(__name__)

# pCloud へ退避する書類・ファイル系ソース (R2 容量超過を防ぐため)。
# 株価データ (yfinance 等) や日証金 (raw-required.ts が R2 を参照) は R2 に残す。
PCLOUD_RAW_SOURCES = frozenset({"edinet", "tdnet"})

# jss_raw_files の列。R2 キーと1対1で対応する索引なので、本体データは持たない。
_RAW_COLUMNS = (
    "sha256", "r2_bucket", "r2_key", "derived_key", "derived_ext",
    "source", "datatype", "scope", "doc_id", "code", "data_date", "ext",
    "size_bytes", "license_tag", "convert_status",
    "first_fetched_at", "last_fetched_at",
)

# 収集側 (edinet.py / tdnet_hourly.py) が doc_id を渡すようになる前
# (2026-09-11〜) に保存された原本は、キーの doc_id セグメントが
# `keys.DOC_ID_FALLBACK`（"_"）の「旧キー」のまま R2 にある。この日付までの
# data_date だけ旧キーを HEAD して救済し（実在すれば新キーへ PUT せず旧キー
# を索引する）、R2 のオブジェクト数を増やさない (docs/CF-CANONICAL-DESIGN.md
# §3.2)。
#
# レビュー・マージが延びても救済対象から漏れないよう、想定マージ日
# (2026-09-14 ごろ) よりかなり先の日付に余裕を持たせて設定してある。この
# 日付までは新規に保存される文書についても「新キー未実在→旧キーを HEAD」
# を1回余分に行うが、旧キーは実在しないため即座に新キーへ PUT するだけで
# R2 のオブジェクト数・バイトは増えない。増えるのは R2 Class B (HEAD) 呼出
# 回数のみで、無料枠 (1,000万回/月) に対して無視できる量 (PR #56 の
# 「コスト影響」参照)。この定数を過ぎた data_date では旧キーを HEAD しない
# ため、以後は追加コストそのものが発生しない。マージが本定数を過ぎてから
# 行われる場合は、値をマージ日以降に伸ばしてから push すること。
LEGACY_KEY_UNTIL = date(2026, 12, 31)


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

    def _use_pcloud_for(self, artifact: "RawArtifact") -> bool:
        return (
            self.settings.pcloud_enabled()
            and str(artifact.source).strip().lower() in PCLOUD_RAW_SOURCES
        )

    @property
    def d1(self) -> D1Store:
        if self._d1 is None:
            self._d1 = D1Store(self.settings, writer=self.writer)
        return self._d1

    def upsert_raw_artifact(self, artifact: "RawArtifact") -> bool | None:
        """⑤原本を R2 へ置き、D1 jss_raw_files に索引を作る。

        原本キーは SHA256 を含む immutable なので、同一内容の再取得は PUT を
        省略する（R2 にバージョニングが無いため上書き自体が起こらない設計）。

        `LEGACY_KEY_UNTIL` までの `data_date` は、doc_id 付きの新キーが無くても
        すぐには PUT せず、doc_id 無しの旧キー（收集側が doc_id を渡していな
        かった間に書かれたもの）を先に HEAD する。旧キーに実在すれば PUT を
        省略し、索引の `r2_key` にその旧キーを入れる（R2 を増やさずに doc_id
        だけ埋める。docs/CF-CANONICAL-DESIGN.md §3.2）。派生ファイルのキーは
        `derived_key(key, ...)` で作るので、`key` が旧キーに切り替われば派生も
        自動的に旧キー側の位置を指す。
        """
        if not self.enabled:
            return None
        use_pcloud = self._use_pcloud_for(artifact)
        if not use_pcloud and not self.settings.r2_enabled():
            return None
        store = self.pcloud if use_pcloud else self.raw_bucket
        bucket_label = self.pcloud.bucket_label if use_pcloud else self.settings.bucket_raw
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
                legacy_key = None
                if (
                    not use_pcloud
                    and artifact.doc_id
                    and data_date is not None
                    and data_date <= LEGACY_KEY_UNTIL
                ):
                    legacy_key = keys.raw_key(
                        source=str(artifact.source),
                        datatype=artifact.datatype,
                        scope=artifact.scope,
                        data_date=data_date,
                        sha256=artifact.sha256,
                        ext=ext,
                        doc_id=None,
                    )
                if legacy_key is not None and store.exists(legacy_key):
                    # (b) 旧キー救済: 実在するので PUT せず、以後は旧キーを正とする。
                    key = legacy_key
                else:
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
            dest = "pCloud" if use_pcloud else "R2"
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
            # R2 には原本が残っている＝トレーサビリティは失われていない。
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
