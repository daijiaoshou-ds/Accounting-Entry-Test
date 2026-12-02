# -*- coding: utf-8 -*-
"""重要性水平：一条线索"要不要占一个位置"的量纲。

前几版这条线是拍出来的：纵向上写死 100 万，横向干脆不看金额，跨期冲销只按金额分
优先级、一条都不筛。同一个数在三处各有一套逻辑，换一份账就全失准——100 万在
两千万的账里是全部，在二十亿的账里是零头。

改成审计上现成的尺子：**重要性水平 = 营业收入 × 0.5%**。

- 营业收入取「主营业务收入 + 其他业务收入」的**贷方发生额**。不是贷减借——期末
  结转会把收入全额借记转出，借贷相减恒等于 0；贷方发生额才是这一年真的确认了多少。
  红字冲销已经在贷方里以负数抵减，不用另做处理。
- 0.5% 是整体重要性的常用档（收入基础，实务区间 0.5%–1%）。再乘 50% 得到**实际
  执行的重要性**——审计上就是这么做的：整体重要性定一个数，执行时按它的 50%–75%
  压一档，给未发现错报留余量。压得低意味着报得更多，宁可多占一个位置，不可漏。
- 取不到营业收入（账上没这两个科目，或者贷方合计为 0）时，退回**硬阈值 5 万**。
  这是最后一道防线：不能因为缺科目就把阈值当 0，那等于全报。

返回的不只是一个数，还把"依据什么、多少收入、几个点"一起带出去：报告要写
「重要性水平 31.7 万（营业收入 6,348.5 万 × 0.5%）」，读者才能自己判断这个尺度
合不合他的项目。

**重要性水平不是一道闸门，是一条分界线。** 低于它的线索不删，收进报告的
「未达重要性水平」折叠区：金额 9.9 万与 10 万之间的差别，是"差一点点"与"刚够"，
不该决定一条线索存不存在。分界线只决定它出现在正文还是折叠区。

**`weight()` 是给读报告的人看的，不是给判据用的。** 它把"够没够 M"这个二值判断
翻译成"离 M 还有多远"：≥M 为 1，低于 M 按 `e^{k(x-1)}` 衰减。它只用于折叠区的
排序与"金额权重"这一列，**不乘进任何模块的得分**——科目组合异常（§7）的判据是
结构比例，乘金额权重等于把显微镜拆了；跨期冲销、活动不匹配的判据是"性质对不对"，
金额只决定轻重，不决定有没有。
"""

from __future__ import annotations

import math
from typing import Any, Dict

import pandas as pd

# 收入基础的整体重要性：营业收入的 0.5%（实务常用 0.5%–1%，取低档更保守）
RATE = 0.005
# 实际执行的重要性 = 整体重要性 × 50%（审计惯例 50%–75%，取低档）
EXECUTION = 0.5
# 算营业收入用的科目（一级科目名）
REVENUE_SUBJECTS = ("主营业务收入", "其他业务收入")
# 取不到收入时的退路：硬阈值。宁可简陋，也不能把阈值算成 0
FALLBACK_AMOUNT = 50_000.0
# 超过重要性这么多倍算"高优先级"。3 倍是工作习惯，不是准则
HIGH_MULTIPLE = 3.0

# 金额权重的两个业务锚点：金额降到重要性水平的 70% 时，权重仍保留 20%。
# 70% 是"卡线"的位置（差三成就是差一点点），20% 是"还值得看一眼"的最低保留度。
# k 由这两个锚点反解，不写死 5.36——改锚点，k 自己跟着变。
P_ANCHOR = 0.70
Q_ANCHOR = 0.20
K = -math.log(Q_ANCHOR) / (1.0 - P_ANCHOR)


def revenue(frame: pd.DataFrame) -> float:
    """营业收入 = 主营 + 其他业务收入的贷方发生额。"""
    names = frame["subject"].astype(str).str.strip()
    mask = names.isin(REVENUE_SUBJECTS)
    if not bool(mask.any()):
        return 0.0
    return float(frame.loc[mask, "credit"].sum())


def level(frame: pd.DataFrame) -> Dict[str, Any]:
    """重要性水平。返回 {basis, revenue, rate, amount, high}。"""
    rev = revenue(frame)
    if rev > 0:
        amount = rev * RATE * EXECUTION
        return {"basis": "营业收入", "revenue": rev, "rate": RATE,
                "execution": EXECUTION, "amount": amount,
                "high": amount * HIGH_MULTIPLE}

    # 没有收入科目：退回硬阈值，别把阈值当 0
    return {"basis": "硬阈值", "revenue": 0.0, "rate": 0.0, "execution": 0.0,
            "amount": FALLBACK_AMOUNT, "high": FALLBACK_AMOUNT * HIGH_MULTIPLE}


def describe(info: Dict[str, Any]) -> str:
    """一句人能读的依据，报告里直接用。"""
    if info.get("revenue"):
        tail = f" × {info['execution']:.0%}" if info.get("execution") else ""
        return (f"{info['amount'] / 1e4:,.1f} 万"
                f"（营业收入 {info['revenue'] / 1e4:,.1f} 万 × {info['rate']:.1%}{tail}）")
    return f"{info['amount'] / 1e4:,.1f} 万（{info.get('basis', '')}）"


def weight(amount: float, m: float) -> float:
    """金额权重 α：金额够 M 为 1，不够按 `e^{k(金额/M−1)}` 衰减。

    只回答"离重要性水平还有多远"，不回答"这条线索要不要"。返回 0~1 之间的数：
    99% 的金额拿 94.7%，70% 拿 20%（锚点），30% 拿 2.4%，几万块的杂账接近于 0。
    """
    m = float(m or 0.0)
    amount = abs(float(amount or 0.0))
    if m <= 0:
        return 1.0
    if amount >= m:
        return 1.0
    return math.exp(K * (amount / m - 1.0))
