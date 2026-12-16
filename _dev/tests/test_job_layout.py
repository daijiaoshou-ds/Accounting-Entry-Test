# -*- coding: utf-8 -*-
"""运行目录的层级：有工作区进 .tasks/<task>/jobs，没工作区进 .standalone。

钉的是三件事：

    ① 页面/命令行带 --option task=… → <jobs>/.tasks/<task>/jobs/<id>/
    ② 没有工作区 → <jobs>/.standalone/<id>/
    ③ 按 job_id 打开、列清单都能找到这两种，且目录形状是同一个

旧根布局 `<jobs>/<id>/` 只做读取兼容，不在这个测试里重造。

    .venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_job_layout.py
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TMP = Path(tempfile.mkdtemp(prefix="job-layout-"))
os.environ["JOURNAL_JOBS_DIR"] = str(TMP)
sys.path.insert(0, str(ROOT))

from jobflow import Job, scan_jobs  # noqa: E402

SOURCE = ROOT / "case" / "序时账1.xlsx"
fails: list[str] = []


def check(ok: bool, message: str) -> None:
    if not ok:
        fails.append(message)


def main() -> int:
    workspace = TMP / ".tasks" / "task_demo"
    workspace.mkdir(parents=True)
    (workspace / "task.json").write_text(
        json.dumps({"id": "task_demo", "name": "演示", "groups": []},
                   ensure_ascii=False),
        encoding="utf-8",
    )

    nested_id = "20261212_120000_abcdef"
    nested = Job.create("contra", SOURCE, options={"task": "task_demo"},
                        job_id=nested_id)
    expected = workspace / "jobs" / nested_id
    check(nested.dir == expected, f"带 task 的 job 没进工作区：{nested.dir}")
    check((expected / "state.json").is_file(), "工作区 job 没写 state.json")

    standalone_id = "20261212_120001_abcdef"
    standalone = Job.create("contra", SOURCE, job_id=standalone_id)
    expected_standalone = TMP / ".standalone" / standalone_id
    check(standalone.dir == expected_standalone,
          f"无工作区 job 没进 .standalone：{standalone.dir}")

    check(Job.open(nested_id).dir == expected, "按 id 打不开工作区 job")
    check(Job.open(standalone_id).dir == expected_standalone,
          "按 id 打不开 standalone job")
    found = {row["job_id"]: row for row in scan_jobs()}
    check(found.get(nested_id, {}).get("task") == "task_demo",
          "scan_jobs 没把工作区 job 归到 task")
    check(found.get(standalone_id, {}).get("task") is None,
          "scan_jobs 给 standalone job 编了 task")

    missing = "20261212_120002_abcdef"
    try:
        Job.create("contra", SOURCE, options={"task": "task_missing"},
                   job_id=missing)
    except ValueError as exc:
        check("工作区" in str(exc), f"不存在的 task 报错不清楚：{exc}")
    else:
        check(False, "不存在的 task 也建出了 job")
    check(not (TMP / "task_missing").exists(),
          "失败时留下了不存在的 task 目录")

    if fails:
        print("❌ " + "；".join(fails))
        return 1
    print("✅ 运行目录层级：工作区 job / standalone job / 按 id 查找")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
