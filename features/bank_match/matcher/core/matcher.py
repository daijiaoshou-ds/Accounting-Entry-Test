"""匹配编排：一份序时账只准备一次，按银行存款明细科目逐户核对。

matcher 只接收标准列（列名固定、日期已由 `journal_io` 解析）：

    序时账  entry_date, voucher_no, abstract, level1_account, detail_account,
            debit, credit, customer_name
            （可选：currency、单列 amount_orig 或双列 debit_orig/credit_orig）
    流水    tx_date, counter_party, income, expense, abstract, serial_no

一次核对的流向：

    原始银行行对齐核对金额 → 按来源分群做对方科目分析并保留被拆父行整体视图
    → 清洗为 JournalEntry / BankEntry → 按明细科目分账
    → 当前科目流水清洗 + 公司名向量化
    → 按 (年-月, 收支方向) 分块 → `solve_block` 在父行/分摊明细间选择关系组
    → 汇总该科目的 matches / unmatched_gl / unmatched_bank

缺少流水的块不调用块匹配，直接将该块账全部记为未匹配；流水的月份/方向在账上没有
对应块时不会进入 `ReconciliationResult`，由上层用「全部流水 − 已出现流水」补出。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, List

import pandas as pd

from features.bank_match.matcher.core.block_matcher import solve_block
from features.bank_match.matcher.core.cleaner import (
    clean_bank,
    clean_journal,
    split_by_detail_account,
    split_by_month_and_direction,
)
from features.bank_match.matcher.core.counterparty import transform_journal_with_parents
from features.bank_match.matcher.core.global_solver import MatchGroup
from features.bank_match.matcher.utils.name_vectorizer import NameVectorizer


@dataclass
class ReconciliationResult:
    """一个银行存款明细科目的核对结果。"""

    matches: List[MatchGroup] = field(default_factory=list)
    unmatched_gl: List[Any] = field(default_factory=list)
    unmatched_bank: List[Any] = field(default_factory=list)


class ReconciliationEngine:
    """银行流水匹配引擎（无状态配置 + 一次准备后的序时账）。"""

    def __init__(
        self,
        journal_df: pd.DataFrame,
        *,
        tol: float = 0.01,
        date_window_days: int = 31,
        dynamic_greedy: bool = True,
    ):
        self.tol = tol
        self.date_window_days = date_window_days
        self.dynamic_greedy = dynamic_greedy

        transformed, parent_frame, self.counterparty_stats = (
            transform_journal_with_parents(journal_df)
        )
        self.journal_entries, self.journal_errors = clean_journal(transformed)
        if not parent_frame.empty:
            # 父行是同一批原始银行行的整体视图，用负数序号与明细 idx 隔离，避免
            # 下游把两种口径当成两条不同的账载。source_idx 仍指向同一原始行。
            parent_frame.index = [-1 - i for i in range(len(parent_frame))]
            parent_entries, _parent_errors = clean_journal(parent_frame)
        else:
            parent_entries = []
        # 向量化语料及分户都含两种口径；旧的分摊明细仍全部保留。
        self.parent_entries = parent_entries
        self.journal_entries = [*self.journal_entries, *parent_entries]
        self._journal_by_account = split_by_detail_account(self.journal_entries)
        self.bank_errors: List[dict] = []

    def match_account(self, detail_account: str, bank_df: pd.DataFrame) -> ReconciliationResult:
        """用当前科目的银行流水核对指定明细科目。

        向量化器在这里拟合：语料 = 全账银行存款分录的客商 + **当前科目**银行流水
        的交易方。随后每个 `(年, 月, 收支方向)` 块独立选择关系，不同块之间
        不会互相占用或配对。
        """
        result = ReconciliationResult()
        gl_entries = self._journal_by_account.get(detail_account, [])
        if not gl_entries:
            return result

        bank_entries, self.bank_errors = clean_bank(bank_df)

        all_names: List[str] = []
        for entry in self.journal_entries:
            if entry.counterparties:
                all_names.extend(entry.counterparties)
            elif entry.customer_name:
                all_names.append(entry.customer_name)
        for bank in bank_entries:
            if bank.counter_party:
                all_names.append(bank.counter_party)
        vectorizer = NameVectorizer()
        vectorizer.fit(all_names)

        gl_by_month_dir = split_by_month_and_direction(gl_entries)
        bank_by_month_dir = split_by_month_and_direction(bank_entries)
        month_keys = sorted(
            gl_by_month_dir.keys(),
            key=lambda key: (key[0][0], key[0][1], key[1]),
        )
        for key in month_keys:
            gl_month = gl_by_month_dir[key]
            bank_month = bank_by_month_dir.get(key, [])
            if not bank_month:
                result.unmatched_gl.extend(gl_month)
                continue
            matches, unmatched_gl, unmatched_bank = solve_block(
                gl_month,
                bank_month,
                self.tol,
                self.date_window_days,
                dynamic_greedy=self.dynamic_greedy,
                vectorizer=vectorizer,
            )
            result.matches.extend(matches)
            result.unmatched_gl.extend(unmatched_gl)
            result.unmatched_bank.extend(unmatched_bank)
        return result
