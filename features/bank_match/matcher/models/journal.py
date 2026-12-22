"""序时账条目模型。

进入 `JournalEntry` 的 `debit / credit` 是**核对口径**：原币行是原币金额，本币行
和原币回退行是对方科目分析后的本币金额；`amount_basis / currency` 记来源和单位。
方向始终站在**银行存款**一侧：
- 借方（debit）是银行存款增加 → 收入侧，`amount` 为正；
- 贷方（credit）是银行存款减少 → 支出侧，`amount` 为负。
"""
from dataclasses import dataclass, field
from datetime import date
from typing import Optional, List


@dataclass
class JournalEntry:
    """序时账单条记录"""
    idx: int                          # 原始行号/索引
    entry_date: date                  # 记账日期
    voucher_no: str                   # 凭证号
    abstract: str                     # 摘要
    level1_account: str               # 一级科目
    detail_account: str               # 明细科目
    debit: float                      # 借方金额
    credit: float                     # 贷方金额
    customer_name: Optional[str] = None  # 客商名称（可选）
    counterparties: List[str] = field(default_factory=list)  # 对方科目分析后的客商列表（变形后填充）
    source_idx: Optional[int] = None      # 变形前原始银行行的 index（拆分行共享同一来源）
    amount_basis: str = ""                # original / local_fallback；直接构造时可留空
    currency: str = ""                    # 核对金额的单位：原币种，或本币
    allocation_view: str = "atom"         # atom：原本一行；parent：对方分摊前的原始父行

    @property
    def amount(self) -> float:
        """带方向金额：借方正数（收入侧），贷方负数（支出侧）。"""
        if self.debit > 0:
            return self.debit
        if self.credit > 0:
            return -self.credit
        return 0.0

    @property
    def is_debit(self) -> bool:
        """是否记在借方（银行存款增加）。"""
        return self.debit > 0

    @property
    def is_credit(self) -> bool:
        """是否记在贷方（银行存款减少）。"""
        return self.credit > 0

    @property
    def direction(self) -> Optional[str]:
        """核对用的收支方向；借贷都为零时为 None。借方优先，与拆分口径一致。"""
        if self.debit > 0:
            return "income"
        if self.credit > 0:
            return "expense"
        return None

    def __hash__(self):
        return hash(self.idx)

    def __eq__(self, other):
        if not isinstance(other, JournalEntry):
            return False
        return self.idx == other.idx
