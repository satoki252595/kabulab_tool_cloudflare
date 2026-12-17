"""pCloud HTTP JSON API クライアント (書類・ファイル系原本のアーカイブ先)。

Cloudflare R2 の容量超過を防ぐため、EDINET / TDnet 等の書類・ZIP・派生ファイルを
pCloud の専用ルート (既定: ``/kabulab-archive``) 配下へ保存する。

ルール2 (フォールバック禁止):
- 認証失敗・予期せぬ API エラー・ネットワーク障害は黙って握りつぶさず `PCloudError` を送出する。
- `exists()` は pCloud の明示的な not-found コード (2002 / 2005 / 2055) のみ `False` を返す。
  2002 は「親ディレクトリの構成要素が存在しない」で、親が無い以上ファイルも
  存在しないことが確定するため not-found と同義 (2026-12-14〜17 に新規日付
  フォルダ配下の stat が全件このコードで失敗し TDnet/EDINET 原本保存が止まった)。
"""

from __future__ import annotations

import logging
import posixpath
import time
from typing import TYPE_CHECKING, Any

import requests

if TYPE_CHECKING:
    from ..config import CloudStoreSettings

logger = logging.getLogger(__name__)

# pCloud API の「ファイル/ディレクトリが存在しない」エラーコード
# https://docs.pcloud.com/errors/
# 2002: A component of parent directory does not exist (親が無いので対象も無い)
# 2005: Directory does not exist / 2055: File not found 相当
_PCLOUD_NOT_FOUND_CODES = frozenset({2002, 2005, 2055})

# 一時障害としてリトライする HTTP ステータス
_RETRYABLE_STATUS = frozenset({429, 500, 502, 503, 504})


class PCloudError(RuntimeError):
    """pCloud API 通信・応答の異常。"""


def _normalize_root(root: str) -> str:
    cleaned = "/" + root.strip().strip("/")
    if cleaned == "/":
        raise ValueError("pcloud_archive_root はルート直下ではなく専用フォルダを指定してください")
    return cleaned


def _normalize_key(key: str) -> str:
    cleaned = key.strip().lstrip("/")
    if not cleaned or ".." in cleaned.split("/"):
        raise ValueError(f"不正な pCloud キー: {key!r}")
    return cleaned


class PCloudStore:
    """pCloud への immutable ファイル保存クライアント。"""

    def __init__(
        self,
        settings: CloudStoreSettings,
        *,
        writer: str,
        session: requests.Session | None = None,
        timeout: float = 60.0,
        max_attempts: int = 3,
    ) -> None:
        if not settings.pcloud_enabled():
            raise PCloudError("pCloud 設定が不足しています (PCLOUD_API_HOST / PCLOUD_ACCESS_TOKEN)")
        assert settings.pcloud_api_host is not None
        assert settings.pcloud_access_token is not None
        self.host = settings.pcloud_api_host.strip().removeprefix("https://").removeprefix("http://").rstrip("/")
        self._token = settings.pcloud_access_token.strip()
        self.root = _normalize_root(settings.pcloud_archive_root)
        self.writer = writer
        self.timeout = timeout
        self.max_attempts = max(1, max_attempts)
        self._session = session or requests.Session()
        self._ensured_folders: set[str] = set()

    @property
    def base_url(self) -> str:
        return f"https://{self.host}"

    @property
    def bucket_label(self) -> str:
        """D1 `jss_raw_files.r2_bucket` に記録する保存先識別子。"""
        return f"pcloud:{self.root}"

    def full_path(self, key: str) -> str:
        return posixpath.join(self.root, _normalize_key(key))

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self._token}",
            "User-Agent": f"kabulab-pipeline/{self.writer}",
        }

    def _request_json(
        self,
        method: str,
        endpoint: str,
        *,
        params: dict[str, Any] | None = None,
        files: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        url = f"{self.base_url}/{endpoint.lstrip('/')}"
        last_exc: Exception | None = None
        for attempt in range(1, self.max_attempts + 1):
            try:
                resp = self._session.request(
                    method,
                    url,
                    params=params,
                    files=files,
                    headers=self._headers(),
                    timeout=self.timeout,
                )
            except requests.RequestException as exc:
                last_exc = exc
                if attempt < self.max_attempts:
                    time.sleep(0.5 * (2 ** (attempt - 1)))
                    continue
                raise PCloudError(f"pCloud {endpoint} 通信失敗: {exc}") from exc

            if resp.status_code in _RETRYABLE_STATUS and attempt < self.max_attempts:
                time.sleep(0.5 * (2 ** (attempt - 1)))
                continue
            if resp.status_code >= 400:
                raise PCloudError(f"pCloud {endpoint} HTTP {resp.status_code}: {resp.text[:200]}")

            try:
                payload = resp.json()
            except ValueError as exc:
                raise PCloudError(f"pCloud {endpoint} 非JSON応答: {resp.text[:200]}") from exc
            if not isinstance(payload, dict) or "result" not in payload:
                raise PCloudError(f"pCloud {endpoint} 想定外の応答構造: {str(payload)[:200]}")
            return payload

        raise PCloudError(f"pCloud {endpoint} リトライ上限超過: {last_exc}")

    def exists(self, key: str) -> bool:
        """ファイルが pCloud 上に実在するか確認する。"""
        path = self.full_path(key)
        payload = self._request_json("GET", "stat", params={"path": path})
        code = payload.get("result")
        if code == 0:
            return True
        if code in _PCLOUD_NOT_FOUND_CODES:
            return False
        raise PCloudError(f"pCloud stat エラー ({path}): code={code} error={payload.get('error')}")

    def ensure_folder(self, folder_path: str) -> None:
        """親ディレクトリを含めて pCloud 上に作成する (作成済みパスはキャッシュ)。"""
        normalized = "/" + folder_path.strip().strip("/")
        if normalized == "/" or normalized in self._ensured_folders:
            return
        parts = [p for p in normalized.split("/") if p]
        current = ""
        for part in parts:
            current = f"{current}/{part}"
            if current in self._ensured_folders:
                continue
            payload = self._request_json(
                "GET", "createfolderifnotexists", params={"path": current}
            )
            code = payload.get("result")
            if code != 0:
                raise PCloudError(
                    f"pCloud createfolderifnotexists エラー ({current}): "
                    f"code={code} error={payload.get('error')}"
                )
            self._ensured_folders.add(current)

    def put_bytes(
        self,
        key: str,
        data: bytes,
        *,
        content_type: str = "application/octet-stream",
    ) -> None:
        """バイト列を pCloud へアップロードする。"""
        path = self.full_path(key)
        parent = posixpath.dirname(path)
        filename = posixpath.basename(path)
        if not filename:
            raise ValueError(f"ファイル名が空です: {key!r}")
        self.ensure_folder(parent)
        payload = self._request_json(
            "POST",
            "uploadfile",
            params={"path": parent, "filename": filename, "nopartial": 1},
            files={"file": (filename, data, content_type)},
        )
        code = payload.get("result")
        if code != 0:
            raise PCloudError(
                f"pCloud uploadfile エラー ({path}): code={code} error={payload.get('error')}"
            )
        metadata = payload.get("metadata")
        if not isinstance(metadata, list) or not metadata:
            raise PCloudError(f"pCloud uploadfile 応答に metadata がありません ({path})")


__all__ = ["PCloudError", "PCloudStore"]
