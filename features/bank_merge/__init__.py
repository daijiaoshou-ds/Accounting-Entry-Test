# -*- coding: utf-8 -*-
"""功能：银行流水合并（bank_merge）—— 银行流水系列的基座。

多份流水（多银行、同一银行多个月、同一文件多张 sheet）逐份读入，先按
`sheet / 表头行 / 列映射` 认清楚，再落到同一组规范列上合成一张表：

    _idx _file _source _row account date party income expense summary serial balance

**读法来自工作区的字段组**：加资料时每组已经确认了「哪些 sheet 参与 / 表头行 /
映射」，跑的时候照 `bank_groups` 出 plan（`plan_from_groups`），不再探表头。
老工作区 / 老 agent 的 `bank_options` 仍能读（`plan_from_options`）；两者都没有
（命令行直接给文件）才回退到探针。

下游功能（银行流水核对，以及以后的分析类功能）**只从这份合并结果取数**，不再
各自读 xlsx：每个都读一遍，表头、列名、日期口径迟早各认各的。

两阶段：

    read    逐份读 → 认列（人工确认的映射优先）→ 规范化 → 合并（报跨文件流水号重复）
    export  写一份可下载的 <账名>_银行流水合并.xlsx（流水 + 文件清单）

没有 AI 复核：认列错了在任务配置页改映射就行，让模型去猜列名只会多一个出错环节。
"""

from __future__ import annotations

from features.declarations import contract
from jobflow.feature import Feature
from jobflow.stage import Stage

from . import stages as s


def build() -> Feature:
    return Feature(
        **contract("bank_merge"),
        description="多份银行流水（多银行 / 多月 / 多 sheet）逐份认列后合成一张规范表，"
                    "银行流水核对与后续分析都从这张表取数",
        accept=(".xlsx", ".xls", ".xlsm", ".csv"),
        stages=(
            Stage(id="read", title="逐份读入并合并", actor="program",
                  run=s.run_read),
            Stage(id="export", title="导出合并结果", actor="program",
                  depends_on=("read",), run=s.run_export),
        ),
        exports=(
            {"key": "result", "label": "银行流水合并结果（Excel）", "stage": "export"},
        ),
    )
