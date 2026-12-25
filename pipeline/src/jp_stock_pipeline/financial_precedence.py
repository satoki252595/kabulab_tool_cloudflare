"""③財務サマリの同じ行に 2 つの書類が届いたとき、どちらの値を残すか。

③ は「銘柄 × 決算期 × 開示種別 × 連結単体」で 1 行。有価証券報告書・半期報告書（EDINET）と
決算短信（TDnet）は同じ行へ書く。Notion ③・D1・ローカル PG が同じ答えを出すように、決め方を
ここに書く。D1 とローカル PG は `replaces_sql` を使い、Notion ③ は同じ順序を
`notion.upsert.financial_overwrite_allowed` で比べる。

1. EDINET の書類を、短信より優先する。短信の訂正版は、有報と同じ日の数時間後や、何か月も
   あとに出る。開示日時だけで比べると、有報の値の入った行が短信の値に置き換わり、公開面に
   出せる値がその期から無くなる。
2. 出典が同じ書類どうしは、開示日時の新しい方（同じ日時なら、あとから届いた方）を残す。
   今の行の開示日時が分からなければ替える。

短信の訂正で数値が変わったときは、訂正有報・訂正半期報告書が届いた時点で行が替わる。
2026-12-26 の実測では、EDINET の書類よりあとに出た短信 125 件のうち、1株利益が違ったのは
1 件で、その会社は 4 日後に同じ値の訂正半期報告書を出していた。短信の 1株あたりの値と会社予想は、
書類ごとの表（`jss_per_share_facts` / `jss_financial_forecasts`）に残る。
"""

from __future__ import annotations

from .models import Source


def replaces_sql(table: str) -> str:
    """届いた行（`excluded`）で `table` の今の行を替えてよいかを表す、SQL の条件式。"""
    new, old = (f"(CASE {row}.source WHEN '{Source.EDINET.value}' THEN 1 ELSE 0 END)"
                for row in ("excluded", table))
    return (
        f"{new} > {old} OR ({new} = {old} AND"
        f" (excluded.disclosed_at >= {table}.disclosed_at OR {table}.disclosed_at IS NULL))"
    )
