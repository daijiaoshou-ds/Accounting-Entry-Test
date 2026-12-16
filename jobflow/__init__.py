# -*- coding: utf-8 -*-
"""jobflow —— 程序与 AI 穿插执行的编排层。

**它解决的问题**：以前"跑到哪一步、该谁动、交什么格式"全在对话里。换个会话就丢，
重跑一条补丁要走全链，谁改了哪条没有留痕。

现在**一条功能线的一次运行**是磁盘上的一个 Run 目录。有工作区时在
`<jobs>/.tasks/<task>/jobs/<run_id>/`，没有工作区时在
`<jobs>/.standalone/<run_id>/`：

    <run_id>/
    ├── run.json                    计划（contra → cleaning …）+ 当前停在哪
    ├── source/<role>/<原文件>       这条线只存一份输入
    └── features/<功能>/            现有 Job：state/out/reviews/decisions

一个功能自己的 Job 仍是：

    <feature>/
    ├── state.json                  阶段状态 + 下一步（机器可读）
    ├── out/<stage>/…               每个程序阶段的产物
    ├── reviews/<stage>.request.json AI 的待办（带 schema）
    └── decisions/<stage>.json      AI 的结论（幂等键 + 审计）

三条规矩：

1. **`actor="ai"` 的阶段，程序不猜**：只产出 request 然后停下，`next` 里写明
   读什么、交什么、用什么 schema 校验。
2. **AI 不写产出文件**，只写 decision。产物永远由程序重放生成。
3. **哈希短路**：`stage.hash = 输入 + 映射 + 选项 + 上游阶段哈希 + 相关 decision`。
   改一条补丁只重跑下游，清洗不重算。

用法（CLI 见 `jobflow.cli`）：

    journal run 序时账.xlsx --feature cashflow
    journal inbox                         有哪些任务在等 AI
    journal next <run_id>                  下一步 + 待办（直接带条目）
    journal submit <run_id> --file decisions.json
"""

import importlib

# 对外属性按需加载：`from jobflow import config` / `from jobflow.feature import Feature`
# 只是用配置或类型，不该先把 Job / Run 以及它们带的 pandas 全部拉起来。
_LAZY = {
    "JOBS_DIR": ".config",
    "REPO_ROOT": ".config",
    "Ctx": ".stage",
    "ReviewRequest": ".stage",
    "Stage": ".stage",
    "StageResult": ".stage",
    "Job": ".job",
    "read_json": ".job",
    "Run": ".run",
    "scan_jobs": ".scan",
}


def __getattr__(name: str):
    where = _LAZY.get(name)
    if where is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    value = getattr(importlib.import_module(where, __name__), name)
    globals()[name] = value
    return value


def __dir__():
    return sorted(set(globals()) | set(__all__))

__version__ = "0.3.0"

__all__ = ["Job", "Run", "read_json", "scan_jobs", "Stage", "StageResult",
           "ReviewRequest", "Ctx", "JOBS_DIR", "REPO_ROOT", "__version__"]
