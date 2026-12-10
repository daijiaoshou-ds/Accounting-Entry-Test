# -*- coding: utf-8 -*-
"""功能：银行流水匹配（bank_match）。

五阶段：接合并结果 → 读序时账 → 逐科目匹配 → 复核未匹配（AI）→ 写回导出。

**流水不读原件**：银行流水一律来自「银行流水合并」的规范表（`link` 阶段搬进来）。
多头读原件的话，表头/列名/日期口径各认各的，同一笔流水在不同功能里会算出不同
结果；合并做成基座之后，核对与以后的分析只认那一组规范列。

和账务四功能最大的不同：**它要两份资料**（序时账 + 银行流水）。声明在
`features/declarations.py`（`needs=("ledger", "bank")`），jobflow 按资料类型
把文件复制进任务（`ctx.input("bank")`），页面按资料卡渲染两份；这个功能自己
不再拼路径。硬依赖「银行流水合并」：没跑完不能起跑。

理论见 `docs/design/bank/theory.md` 与 `Modify.md`：匹配本身是确定性的
（1v1 → 双向聚合漏斗 → 回溯/DP → 时序兜底），AI 只在**匹配完还剩下、且程序
给出了候选**的地方判断"是不是同一笔、还是未达账项"。因为剩下的才是真正需要
业务判断的：金额相近但交易方不同（第三方代收付）、记错金额、跨期未达。
"""

from __future__ import annotations

from core.ledger import prepared_signature
from features.declarations import contract
from jobflow.feature import Feature
from jobflow.stage import Stage

from . import stages as s


def build() -> Feature:
    return Feature(
        **contract("bank_match"),
        description="接「银行流水合并」的规范表，按「银行存款-XX」明细科目核对："
                    "精确/聚合/DP 匹配后，把剩余可配对项交 AI 复核（未达账项 / 指认候选）",
        accept=(".xlsx", ".xls", ".xlsm", ".csv"),
        stages=(
            Stage(id="link", title="接入银行流水合并结果", actor="program",
                  run=s.run_link, hash_extra=s.upstream_signature),
            Stage(id="read", title="载入序时账与合并流水", actor="program",
                  depends_on=("link",), run=s.run_read,
                  hash_extra=prepared_signature),
            Stage(id="match", title="按明细科目匹配", actor="program",
                  depends_on=("read",), run=s.run_match),
            Stage(id="review_unmatched", title="复核未匹配项（未达 / 候选配对）",
                  actor="ai", depends_on=("match",), review=s.review_unmatched,
                  help=s.REVIEW_HELP),
            Stage(id="export", title="写回并导出", actor="program",
                  depends_on=("match", "review_unmatched"), run=s.run_export),
        ),
        exports=(
            {"key": "result", "label": "银行流水核对结果（Excel/CSV）", "stage": "export"},
        ),
    )
