"""pipeline のジョブを動かす全ワークフローが、起動に必須の秘密値を渡していること。

run_job は dry-run でない限り、Notion へ書かないジョブでも NOTION_TOKEN を求める。
渡し忘れは手元の試験では見つからず、本番の初回起動で初めて落ちる。
"""

from __future__ import annotations

import re
from pathlib import Path

WORKFLOWS = Path(__file__).resolve().parents[2] / ".github" / "workflows"
_STEP_RE = re.compile(r"^ {6}- ", re.MULTILINE)


def test_every_step_running_a_job_passes_the_notion_token() -> None:
    checked: list[str] = []
    missing: list[str] = []
    for path in sorted(WORKFLOWS.glob("*.yml")):
        for step in _STEP_RE.split(path.read_text(encoding="utf-8"))[1:]:
            for job in re.findall(r"python -m jp_stock_pipeline\.jobs\.(\w+)", step):
                checked.append(job)
                if "NOTION_TOKEN: ${{ secrets.NOTION_TOKEN }}" not in step:
                    missing.append(f"{path.name}: {job}")
    assert {"pcloud_archive", "tdnet_hourly", "ops_check"} <= set(checked)
    assert missing == []
