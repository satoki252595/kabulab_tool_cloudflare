"""refetch_plan: ops_check が検知した欠測のうち、既存の手動 dispatch 入口で
安全に埋め直せる分だけを「再取得計画」として組み立てる（純粋関数）。

背景（2026-11-24 の ops_check 実測）: 検知は毎日できているのに、対処は
SLO 違反 Issue へのコメント蓄積だけで、欠測が翌日以降も残り続けていた
（VWAP 保存日足 4 銘柄が 2 取引日以上遅れ・最古書込 2026-11-17 など）。
既存 workflow の手動入口（`vwap-ingest.yml` の `target=daily` +
`daily_codes`）で対象を絞って再実行できる分だけを計画にする。

適時開示 PDF の Notion 未保管は当初 `backfill.yml` の `job=ir`（月範囲）
へ流したが、実測で使えないことが分かり対象から外した（2026-11-28）:
初回は成功しても未保管 3 件は解消せず、2 回目以降は月次アーカイブ鍵
`tdnet-2026-11` の入力変更で保全停止（書込 0）になる。文書単位で
保管し直せる入口ができるまで、検知のみ（Issue）に戻す。

境界（守らないと自動化が事故になる）:
- ここは計画を返すだけ。dispatch は ops_check.yml のシェルが行う。
- 対象は「再実行が冪等で、対象を銘柄へ絞れる」欠測だけ。HOLD・
  結果不明（unknown）・コード起因の失敗・全量再実行が要る欠測は
  計画に入れない（Issue で人が見る。docs/deterministic-production.md）。
- 件数の上限を超えたら計画に入れない。全母集団規模の欠測は個別の
  取りこぼしではなく系統障害なので、自動再実行で誤魔化さず人が見る。
- 上限で外したことも黙らない: 呼び出し側が理由をログに残す。
- 入口は実地で「欠測が実際に埋まる」ことを確認してから足す
  （上記 IR の失敗の教訓。dispatch できることと埋まることは別）。
"""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from pathlib import Path

# VWAP 日足の銘柄絞り再取得の上限。実測の欠測は 4〜38 銘柄規模。
# これを超える欠測は当夜 run 自体の系統障害とみなし、自動で叩かない。
MAX_VWAP_DAILY_CODES = 50


@dataclass(frozen=True)
class RefetchRequest:
    """1 件の workflow_dispatch 要求。inputs は `gh workflow run -f` に渡す。"""

    kind: str
    workflow: str
    inputs: dict[str, str]
    reason: str


def vwap_daily_request(
    stale_codes: list[str], *, expected_date: str
) -> RefetchRequest | None:
    """2 取引日以上遅れ・欠落の銘柄だけを日足再取得する計画。

    `vwap-ingest.yml` の手動 `target=daily` は `daily_codes` で対象を
    絞れる既存入口。空・上限超過・不正コードがあれば None（叩かない）。
    """
    codes = sorted(set(stale_codes))
    if not codes or len(codes) > MAX_VWAP_DAILY_CODES:
        return None
    if any(not code or "," in code or any(ch.isspace() for ch in code) for code in codes):
        return None
    return RefetchRequest(
        kind="vwap_daily",
        workflow="vwap-ingest.yml",
        inputs={"target": "daily", "daily_codes": ",".join(codes)},
        reason=(
            f"VWAP保存日足: 期待取引日 {expected_date} に対し"
            f"2取引日以上遅れ・欠落 {len(codes)} 銘柄"
        ),
    )


def write_plan(path: str, requests: list[RefetchRequest]) -> None:
    """計画を JSON で書く。ops_check.yml の dispatch ステップが読む。"""
    payload = {"requests": [asdict(request) for request in requests]}
    Path(path).write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
