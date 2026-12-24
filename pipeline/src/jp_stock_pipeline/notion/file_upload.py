"""⑤ 原本ファイルDBへの原本+変換版アップロード (DESIGN.md §5.2, §8.1-4)。

CONTRACTS.md「⑤ 原本アップロードの契約」の実装:

    upload_raw_artifact(client, settings, artifact: RawArtifact) -> str  # ⑤の page_id

手順:
1. ⑤ を SHA256 プロパティで query → 既存なら再アップロードしない
2. File Upload API (notion-client 未対応のため client.raw_api() 経由):
   - 20MB 以下: mode=single_part → send 1回
   - 20MB 超: mode=multi_part (part_size 10MB) → part_number 毎に send → complete
   - send の Content-Type は multipart/form-data (requests の files= 引数経由)
   - 原本 + artifact.converted_paths をすべてアップロードする
3. ⑤ へ行作成: ファイル名(title=命名規則名 §5.2)/ファイル(file_upload 添付)/
   データ種別/対象銘柄コード/対象期間/取得URL/SHA256/サイズ/変換状態/
   ソース/ライセンスタグ/データ基準日/取得日時
4. 新規・既存ともページと全添付を読み戻し、全バイト一致後だけ page_id を返す
5. 失敗時は RawUploadError を送出。呼び出し側 (ジョブ) はその取得単位の
   構造化データ書き込みを中止する (§8.1-4 原本必須の保証)

dry-run では client が操作を記録のみ行い合成ID ("dry-run-*") を返す前提で動作する。
"""

from __future__ import annotations

import contextlib
import hashlib
import io
import logging
import math
import mimetypes
import tempfile
import zipfile
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from uuid import UUID

from ..config import Settings
from ..contracts.stock_code import parse_stock_code
from ..models import RawArtifact, Source
from ..request_guard import RequestNotStartedError
from . import schema as S
from .client import NotionClient, NotionUnknownResultError
from .upsert import (
    KEY_QUERY_PAGE_SIZE,
    KEY_QUERY_SORTS,
    _oldest_page_ids,
    date_prop,
    files_prop,
    number_prop,
    oldest_page,
    real_page_id,
    relation_prop,
    select_prop,
    text_prop,
    title_prop,
    url_prop,
    validate_file_name,
)

logger = logging.getLogger(__name__)

# Notion 有料プラン: 単純アップロード上限 20MB、超過はマルチパート (§0-1, §5.2)
SINGLE_PART_LIMIT = 20 * 1024 * 1024
# マルチパートの1パートサイズ (Notion仕様: 最終パート以外は 5〜20MB)
MULTIPART_CHUNK = 10 * 1024 * 1024

# Notion File Upload API が受け付ける拡張子（実 API プローブで 200 を確認した集合）。
# これ以外（.parquet/.xbrl 等）は create が 400「extension not supported」で弾かれるため
# .zip でラップしてからアップロードする（§5.2: 変換版を⑤に併置。Notion は .zip 対応）。
# 迷ったら narrow 側に倒す: 対応拡張子を誤って包んでも .zip は必ず通る（取得側で解凍）が、
# 非対応を素通しすると 400 で取得単位ごと中止になるため。
NOTION_UPLOAD_EXTENSIONS = frozenset(
    {"csv", "txt", "json", "zip", "tsv", "xml", "pdf", "xlsx", "htm", "html", "md", "yaml"}
)


class RawUploadError(RuntimeError):
    """⑤ への原本アップロード失敗。

    呼び出し側 (ジョブ) は当該取得単位の構造化データ書き込みを中止すること
    (§8.1-4: 原本必須の保証)。
    """


class RawUploadUnknownResultError(RawUploadError, NotionUnknownResultError):
    """原本保管の結果不明。RawUploadError契約と非冪等STOP型を両方保持する。"""


def plan_upload(size_bytes: int) -> tuple[str, int]:
    """サイズからアップロードモードとパート数を決める (§5.2)。

    20MB 以下 → ("single_part", 1) / 20MB 超 → ("multi_part", ceil(size/10MB))
    """
    if size_bytes <= SINGLE_PART_LIMIT:
        return ("single_part", 1)
    return ("multi_part", math.ceil(size_bytes / MULTIPART_CHUNK))


def _created_upload_id(resp: dict, path: Path) -> str:
    upload_id = resp.get("id")
    if not upload_id:
        raise RawUploadError(f"File Upload 作成応答に id が無い: {path.name}: {resp}")
    return upload_id


def _fallback_content_type(path: Path) -> str | None:
    """create 応答に content_type が無い場合の保険（dry-run 等）。

    通常は Notion の create 応答が推定済み content_type を返すのでそれを正本にする。
    mimetypes は OS により結果が変わり（例: Linux runner で .csv→None）、その値を
    create と send の両方に使うと「content type … not supported」/「extension not
    supported」で 400 になる事故が起きたため、推定の正本にはしない。ここは応答が
    欠ける異常時のみのフォールバックで、None なら send は 2要素タプルに退避する。
    """
    ctype, _ = mimetypes.guess_type(path.name)
    return ctype


def _create_upload(client: NotionClient, path: Path, json_body: dict) -> tuple[str, str | None]:
    """File Upload を作成し (upload_id, content_type) を返す。

    content_type は Notion が filename から推定した create 応答の値を使う。send 時の
    パート content_type をこれに一致させないと 400 (validation_error) になる。
    create 側に content_type を渡さない（=Notion に推定させる）ことで、OS 依存の
    mimetypes に左右されず create↔send が必ず一致する。
    """
    created = client.raw_api("POST", "file_uploads", json_body=json_body)
    upload_id = _created_upload_id(created, path)
    ctype = created.get("content_type") or _fallback_content_type(path)
    return upload_id, ctype


def _file_part(name: str, content: bytes, ctype: str | None) -> tuple:
    """multipart/form-data の files= 用パート。

    ctype があれば 3要素タプルで明示する（create 応答の推定値と一致させる）。
    requests は content_type 省略時 text/plain 相当を送るため、ctype 既知なら必ず付ける。
    """
    return (name, content, ctype) if ctype else (name, content)


def _upload_single(client: NotionClient, path: Path) -> str:
    upload_id, ctype = _create_upload(
        client, path, {"mode": "single_part", "filename": path.name}
    )
    # bytes で渡す: ファイルハンドルだと 429/5xx リトライ時に消費済みハンドルの
    # 再送 = 空ボディ送信になるため (multipart/form-data, requests の files= 経由)。
    content = path.read_bytes()
    client.raw_api(
        "POST",
        f"file_uploads/{upload_id}/send",
        files={"file": _file_part(path.name, content, ctype)},
    )
    return upload_id


def _upload_multipart(client: NotionClient, path: Path, n_parts: int) -> str:
    upload_id, ctype = _create_upload(
        client,
        path,
        {"mode": "multi_part", "filename": path.name, "number_of_parts": n_parts},
    )
    with path.open("rb") as fp:
        for part_number in range(1, n_parts + 1):
            chunk = fp.read(MULTIPART_CHUNK)
            client.raw_api(
                "POST",
                f"file_uploads/{upload_id}/send",
                data={"part_number": str(part_number)},
                files={"file": _file_part(path.name, chunk, ctype)},
            )
    client.raw_api("POST", f"file_uploads/{upload_id}/complete", json_body={})
    return upload_id


@contextlib.contextmanager
def _zip_wrapped(path: Path):
    """Notion 非対応拡張子のファイルを `<name>.zip` に包んだ一時ファイルを yield する。

    zip 内のエントリ名は元ファイル名そのまま（取得側は解凍して原ファイルを得る）。
    一時ディレクトリに `<name>.zip` で作るのは、アップロード時の filename を
    元名 + .zip に保つため（_upload_* は path.name を Notion へ送る）。
    """
    tmpdir = Path(tempfile.mkdtemp(prefix="notion_zip_"))
    zpath = tmpdir / f"{path.name}.zip"
    try:
        with zipfile.ZipFile(zpath, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.write(path, arcname=path.name)
        yield zpath
    finally:
        with contextlib.suppress(OSError):
            zpath.unlink(missing_ok=True)
            tmpdir.rmdir()


def _upload_dispatch(client: NotionClient, path: Path) -> str:
    """サイズで single/multi を分岐して 1 ファイルを送り file_upload id を返す。"""
    size = path.stat().st_size
    mode, n_parts = plan_upload(size)
    logger.info("アップロード %s (%d bytes, %s, %dパート)", path.name, size, mode, n_parts)
    if mode == "single_part":
        return _upload_single(client, path)
    return _upload_multipart(client, path, n_parts)


def _upload_name(path: Path) -> str:
    """upload_fileがFiles.nameへ返す最終名。upload API独自のfilename上限ではない。"""
    ext = path.suffix.lstrip(".").lower()
    name = f"{path.name}.zip" if ext and ext not in NOTION_UPLOAD_EXTENSIONS else path.name
    return validate_file_name(name)


def upload_file(client: NotionClient, path: Path) -> tuple[str, str]:
    """1ファイルをアップロードし (file_upload id, 添付ファイル名) を返す。

    Notion File Upload 非対応拡張子（.parquet 等）は .zip でラップして送るため、
    添付名が元名と変わりうる（`<name>` → `<name>.zip`）。呼び出し側は返った名前を
    ⑤ の files プロパティに使う。
    """
    _upload_name(path)
    ext = path.suffix.lstrip(".").lower()
    if ext and ext not in NOTION_UPLOAD_EXTENSIONS:
        logger.info("Notion 非対応拡張子 .%s を .zip ラップして UL: %s", ext, path.name)
        with _zip_wrapped(path) as zpath:
            return _upload_dispatch(client, zpath), zpath.name
    return _upload_dispatch(client, path), path.name


def _raw_row_properties(artifact: RawArtifact, uploads: list[tuple[str, str]]) -> dict:
    """⑤ の行プロパティ (§6.4)。共通プロパティは §6.3 の⑤向けサブセット。"""
    props = {
        S.RAW_PROP_FILENAME: title_prop(artifact.filename),
        S.RAW_PROP_FILES: files_prop(uploads),
        S.RAW_PROP_DATATYPE: text_prop(artifact.datatype),
        S.RAW_PROP_SCOPE: text_prop(artifact.scope),
        S.RAW_PROP_URL: url_prop(artifact.url),
        S.RAW_PROP_SHA256: text_prop(artifact.sha256),
        S.RAW_PROP_SIZE: number_prop(artifact.size_bytes),
        S.RAW_PROP_CONVERT_STATUS: select_prop(artifact.convert_status.value),
        # 共通プロパティ (⑤は ソース/ライセンスタグ/データ基準日/取得日時 のみ §6.3)
        S.PROP_SOURCE: select_prop(artifact.source.value),
        S.PROP_LICENSE_TAG: select_prop(artifact.license_tag.value),
        S.PROP_FETCHED_AT: date_prop(artifact.fetched_at),
    }
    if artifact.data_date is not None:
        props[S.PROP_DATA_DATE] = date_prop(artifact.data_date)
        props[S.RAW_PROP_PERIOD] = text_prop(artifact.data_date.isoformat())
    if artifact.qualified_master_page_id is not None:
        if parse_stock_code(artifact.scope) != artifact.scope:
            raise RawUploadError("⑤ 関連銘柄は正準の単一銘柄scopeだけに設定できます")
        master_id = real_page_id(artifact.qualified_master_page_id)
        if master_id is not None:
            props[S.RAW_PROP_RELATED_MASTER] = relation_prop([str(UUID(master_id))])
    return props


def find_raw_page_by_sha256(
    client: NotionClient, settings: Settings, sha256: str
) -> str | None:
    """⑤ から SHA256 で既存行を探す (重複スキップ §8.1-2)。

    同じ SHA256 の行が複数あれば最古を返す (#13。③④の原本 relation の張り先を揃える)。
    ⑤ は作成直後の重複収束をしない: キーが内容のハッシュなので重複しても値は割れず、
    収束の確認クエリは原本 1 件ごとに増える（edinet_daily は書類 1 件で最大 2 件）ため。
    """
    results = client.query_database(
        settings.db_id("raw_files"),
        filter={"property": S.RAW_PROP_SHA256, "rich_text": {"equals": sha256}},
        sorts=KEY_QUERY_SORTS,
        page_size=KEY_QUERY_PAGE_SIZE,
        max_pages=1,
    )
    page = oldest_page(results)
    return page["id"] if page else None


def load_raw_page_map(
    client: NotionClient, settings: Settings, *, data_date
) -> dict[str, str]:
    """⑤ の {SHA256: page_id} を対象日 1 回のクエリで作る（L-21）。

    原本ごとに `find_raw_page_by_sha256`（1 req/件）を打っていたのを、
    対象日の ⑤ 1 スキャンにまとめる（④ の date-scoped map と同じ手法）。
    日付はデータ基準日（`PROP_DATA_DATE` の equals）で絞る。
    同じ SHA256 の重複行は最古勝ち（`find_raw_page_by_sha256` と同じ規則）。
    """
    pages = client.query_database(
        settings.db_id("raw_files"),
        filter={
            "property": S.PROP_DATA_DATE,
            "date": {"equals": data_date.isoformat()},
        },
    )
    return _oldest_page_ids(pages, _raw_sha256_of)


def _raw_sha256_of(page: dict) -> str:
    rich = page.get("properties", {}).get(S.RAW_PROP_SHA256, {}).get("rich_text", [])
    return rich[0].get("plain_text", "").strip() if rich else ""


@dataclass(frozen=True)
class RawDay:
    """⑤ のうち、ある取得元の、あるデータ基準日の行。"""

    page_ids: dict[str, str]  # SHA256 → page_id（同じ SHA256 は最古勝ち）
    urls: frozenset[str]  # 保管済みの取得 URL


def load_raw_day(
    client: NotionClient, settings: Settings, *, source: Source, data_date: date
) -> RawDay:
    """何が保管済みかを調べるために、⑤ の 1 日分を読む。

    読み切れなければ例外にする（`strict`）。途中までの結果で比べると、
    保管済みの書類を「無い」と数えてしまう。
    """
    pages = client.query_database(
        settings.db_id("raw_files"),
        filter={
            "and": [
                {"property": S.PROP_SOURCE, "select": {"equals": source.value}},
                {"property": S.PROP_DATA_DATE, "date": {"equals": data_date.isoformat()}},
            ]
        },
        strict=True,
    )
    urls = (page.get("properties", {}).get(S.RAW_PROP_URL, {}).get("url") for page in pages)
    return RawDay(_oldest_page_ids(pages, _raw_sha256_of), frozenset(url for url in urls if url))


def _expected_attachment(path: Path, artifact: RawArtifact, original_name: str) -> tuple[str, bool, str]:
    """ローカルファイルに対応する保管済み添付名 (内名, zipラップ要否, 添付名)。"""
    ext = path.suffix.lstrip(".").lower()
    wrapped = bool(ext and ext not in NOTION_UPLOAD_EXTENSIONS)
    # SHA 冪等キーは取得日をまたぐ。旧原本の実添付名を正本にし、
    # 正規の変換版命名だけ同じ原本 stem に対応させる (値は全バイト照合)。
    if path == artifact.local_path:
        file_name = original_name
    elif path.name.startswith(f"{artifact.local_path.stem}_converted."):
        file_name = f"{Path(original_name).stem}{path.name[len(artifact.local_path.stem):]}"
    else:
        file_name = path.name
    return file_name, wrapped, f"{file_name}.zip" if wrapped else file_name


def _check_raw_files(
    client: NotionClient, page_id: str, artifact: RawArtifact, *, expected_master_id=None
) -> tuple[str, list[Path]]:
    """ページ同定と添付バイト照合。不一致・欠落したローカル path の一覧を返す。

    ページ形式・SHAプロパティ等の構造不正は従来どおり RawUploadError。
    バイト不一致だけは呼び出し側の判断 (新規=停止 / 既存=変換版の差し替え)
    に委ねるため例外にしない。
    """
    page = client.get_page(page_id)
    if page.get("object") != "page" or page.get("id") != page_id or page.get("archived") is not False:
        raise RawUploadError("⑤ 読戻しページの形式・状態が不正")
    if page.get("in_trash") is True:
        raise RawUploadError("⑤ 読戻しページがごみにある")
    props = page["properties"]
    if expected_master_id is not None:
        relation = props[S.RAW_PROP_RELATED_MASTER]
        if (relation.get("type") != "relation" or relation.get("has_more") is not False
                or relation.get("relation") != [{"id": expected_master_id}]):
            raise RawUploadError("⑤ 関連銘柄の読戻し不一致")
    title = props[S.RAW_PROP_FILENAME]
    if title.get("type") != "title" or not isinstance(title["title"], list):
        raise RawUploadError("⑤ 読戻し原本ファイル名の形式が不正")
    original_name = "".join(fragment["plain_text"] for fragment in title["title"])
    if not original_name or Path(original_name).name != original_name:
        raise RawUploadError("⑤ 読戻し原本ファイル名が不正")
    sha_prop = props[S.RAW_PROP_SHA256]
    rich = sha_prop["rich_text"]
    if sha_prop.get("type") != "rich_text" or not isinstance(rich, list):
        raise RawUploadError("⑤ 読戻し SHA プロパティの形式が不正")
    sha = "".join(fragment["plain_text"] for fragment in rich)
    size = props[S.RAW_PROP_SIZE]
    if sha != artifact.sha256 or size.get("type") != "number" or size["number"] != artifact.size_bytes:
        raise RawUploadError("⑤ 読戻し SHA・サイズ不一致")
    raw = artifact.local_path.read_bytes()
    if len(raw) != artifact.size_bytes or hashlib.sha256(raw).hexdigest() != artifact.sha256:
        raise RawUploadError("⑤ ローカル原本 SHA・サイズ不一致")
    files_prop_value = props[S.RAW_PROP_FILES]
    files = files_prop_value["files"]
    if files_prop_value.get("type") != "files" or not isinstance(files, list):
        raise RawUploadError("⑤ 読戻し添付プロパティの形式が不正")
    by_name = {f["name"]: f for f in files}
    if len(by_name) != len(files):
        raise RawUploadError("⑤ 読戻し添付名が重複")
    paths = [artifact.local_path, *artifact.converted_paths]
    mismatched: list[Path] = []
    for path in paths:
        file_name, wrapped, name = _expected_attachment(path, artifact, original_name)
        attachment = by_name.get(name)
        if attachment is None:
            mismatched.append(path)
            continue
        if attachment.get("type") != "file":
            raise RawUploadError("⑤ 読戻し添付が物理ファイルでない")
        content = client.download_file(attachment["file"]["url"])
        if wrapped:
            with zipfile.ZipFile(io.BytesIO(content)) as zf:
                if zf.namelist() != [file_name] or zf.testzip() is not None:
                    raise RawUploadError("⑤ 読戻し ZIP ラップの形式・CRC 不一致")
                content = zf.read(file_name)
        if content != path.read_bytes():
            mismatched.append(path)
    return original_name, mismatched


def _verify_raw_files(
    client: NotionClient, page_id: str, artifact: RawArtifact, *, expected_master_id=None
) -> None:
    """作成 ACK や SHA 索引だけでは保管済みとせず、原本・変換版の全実体を照合する。"""
    if client.dry_run:
        return
    _, mismatched = _check_raw_files(
        client, page_id, artifact, expected_master_id=expected_master_id)
    if mismatched:
        names = ",".join(p.name for p in mismatched)
        raise RawUploadError(f"⑤ 読戻し添付の全バイト不一致: {names}")
    logger.info("⑤ 物理読戻し全バイト一致: 添付 %d ファイル",
                1 + len(artifact.converted_paths))


def _refresh_existing_files(
    client: NotionClient, page_id: str, artifact: RawArtifact, original_name: str
) -> None:
    """既存ページの添付を現行生成物で差し替える (原本は一致確認済みの同値)。

    変換形式の変更 (列追加等) で旧変換版と現行生成物が食い違う場合の移行。
    添付名は保管時の名前を保ち、Files プロパティ全体を再アップロードで置く。
    差し替え後の全バイト再検証は呼び出し側が行う。
    """
    paths = [artifact.local_path, *artifact.converted_paths]
    for path in paths:
        _upload_name(path)  # 後半の長名で前半だけ送信済みになることを防ぐ。
    uploads: list[tuple[str, str]] = []
    with tempfile.TemporaryDirectory(prefix="raw-refresh-") as td:
        for path in paths:
            file_name, _wrapped, _name = _expected_attachment(path, artifact, original_name)
            staged = Path(td) / file_name
            staged.write_bytes(path.read_bytes())
            uploads.append(upload_file(client, staged))
    client.update_page(page_id, {S.RAW_PROP_FILES: files_prop(uploads)})


def upload_raw_artifact(
    client: NotionClient, settings: Settings, artifact: RawArtifact,
    *,
    sha_map: dict[str, str] | None = None,
    sha_map_date=None,
) -> str:
    """原本+変換版を ⑤ へアップロードし行作成、page_id を返す (契約 §8.1-2〜4)。

    - SHA256 一致の既存行があれば再アップロードしない (冪等)
    - 新規・既存とも全添付の全バイト読戻し一致後だけ page_id を返す
    - 失敗時は RawUploadError (呼び出し側は構造化書き込みを中止すること)
    - 成功時は artifact.notion_page_id を設定する

    `sha_map`（`load_raw_page_map` の結果）を渡すと、原本ごとの重複クエリを
    省く（L-21）。信用するのは `artifact.data_date == sha_map_date` の原本
    だけ（④ の date-scoped と同じ規則）。日付が違う・無い原本は従来どおり
    per-record 検索する。作った行は map へ足す（同一 run 内の再送に効く）。
    """
    try:
        # 関連銘柄の不正入力は添付送信前に拒否する。SHA既存行は関係を遡及更新しない。
        properties = _raw_row_properties(artifact, [])
        trusted = (
            sha_map is not None
            and sha_map_date is not None
            and artifact.data_date is not None
            and artifact.data_date == sha_map_date
        )
        if trusted:
            existing = (sha_map or {}).get(artifact.sha256)
        else:
            # SHA256 重複クエリの失敗も契約例外に揃える (§8.1-4。NotionRequestError 等を
            # 漏らさず、呼び出し側は RawUploadError のみ握れば取得単位を degrade できる)
            existing = find_raw_page_by_sha256(client, settings, artifact.sha256)
        if existing:
            if client.dry_run:
                artifact.notion_page_id = existing
                return existing
            original_name, mismatched = _check_raw_files(client, existing, artifact)
            if mismatched:
                if artifact.local_path in mismatched:
                    # 原本そのものの相違は改竄・破損として差し替えず停止する。
                    names = ",".join(p.name for p in mismatched)
                    raise RawUploadError(f"⑤ 読戻し添付の全バイト不一致: {names}")
                # 変換版だけの相違は変換形式の世代差。原本の一致を確認済みの
                # 上で、添付を現行生成物へ差し替えて全バイト再検証する。
                names = ",".join(p.name for p in mismatched)
                logger.warning(
                    "⑤ 既存ページの変換版が現行生成と相違。差し替えます: %s (page=%s)",
                    names, existing)
                _refresh_existing_files(client, existing, artifact, original_name)
                _verify_raw_files(client, existing, artifact)
                logger.info("⑤ 変換版を現行生成へ差し替え完了: %s", existing)
            logger.info("⑤ 重複スキップ (SHA256=%s): %s", artifact.sha256[:12], existing)
            artifact.notion_page_id = existing
            return existing

        paths = [artifact.local_path, *artifact.converted_paths]
        for path in paths:
            _upload_name(path)  # 後半の長名で前半だけ送信済みになることを防ぐ。
        uploads: list[tuple[str, str]] = []
        for path in paths:
            upload_id, uploaded_name = upload_file(client, path)
            uploads.append((upload_id, uploaded_name))
        page = client.create_page(
            parent={"database_id": settings.db_id("raw_files")},
            properties={**properties, S.RAW_PROP_FILES: files_prop(uploads)},
        )
        page_id = page.get("id")
        if not page_id:
            raise RawUploadError(f"⑤ 行作成応答に id が無い: {artifact.filename}: {page}")
        related = properties.get(S.RAW_PROP_RELATED_MASTER)
        _verify_raw_files(
            client, page_id, artifact,
            expected_master_id=related["relation"][0]["id"] if related is not None else None,
        )
    except RequestNotStartedError:
        raise
    except NotionUnknownResultError as exc:
        raise RawUploadUnknownResultError("⑤ 原本保管の結果不明。再送せず原本を保持して停止します") from exc
    except RawUploadError:
        raise
    except Exception as exc:  # 重複クエリ/アップロード/行作成のあらゆる失敗を契約例外に揃える
        raise RawUploadError(f"⑤ への原本アップロード失敗: {artifact.filename}: {exc}") from exc

    artifact.notion_page_id = page_id
    if trusted and sha_map is not None:
        sha_map[artifact.sha256] = page_id
    logger.info("⑤ 行作成: %s -> %s (添付 %d ファイル)", artifact.filename, page_id, len(uploads))
    return page_id
