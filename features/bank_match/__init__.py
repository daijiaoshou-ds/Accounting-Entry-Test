# -*- coding: utf-8 -*-
"""功能：银行流水匹配（bank_match）。

四阶段：读两份表 → 逐科目匹配 → 复核未匹配（AI）→ 写回导出。

和账务四功能最大的不同：**它要两份输入**（序时账 + 银行流水）。输入的"要几份、
什么角色"由 `journal_io.contracts` 的 bank 域声明，jobflow 按角色把文件复制进
任务（`ctx.input("bank")`），页面按角色渲染两个上传槽；这个功能自己不再拼路径。

理论见 `docs/design/bank/theory.md` 与 `Modify.md`：匹配本身是确定性的
（1v1 → 双向聚合漏斗 → 回溯/DP → 时序兜底），AI 只在**匹配完还剩下、且程序
给出了候选**的地方判断"是不是同一笔、还是未达账项"。因为剩下的才是真正需要
业务判断的：金额相近但交易方不同（第三方代收付）、记错金额、跨期未达。
"""

from __future__ import annotations

from core.ledger import prepared_signature
from jobflow.feature import Feature
from jobflow.stage import Stage

from . import stages as s


def build() -> Feature:
    return Feature(
        id="bank_match",
        name="银行流水匹配",
        description="序时账 + 银行流水按「银行存款-XX」明细科目核对：精确/聚合/DP "
                    "匹配后，把剩余可配对项交 AI 复核（未达账项 / 指认候选）",
        requires=s.REQUIRES,
        accept=(".xlsx", ".xls", ".xlsm", ".csv"),
        stages=(
            Stage(id="read", title="载入序时账与银行流水", actor="program",
                  run=s.run_read, hash_extra=prepared_signature),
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
