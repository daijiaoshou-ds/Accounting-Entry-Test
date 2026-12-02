# -*- coding: utf-8 -*-
"""重要性水平：一条线索"要不要占一个位置"的量纲。

前几版这条线是拍出来的：纵向上写死 100 万，横向干脆不看金额，跨期冲销只按金额分
优先级、一条都不筛。同一个数在三处各有一套逻辑，换一份账就全失准——100 万在
两千万的账里是全部，在二十亿的账里是零头。

改成审计上现成的尺子：**重要性水平 = 营业收入 × 0.5%**。

- 营业收入取「主营业务收入 + 其他业务收入」的**贷方发生额**。不是贷减借——期末
  结转会把收入全额借记转出，借贷相减恒等于 0；贷方发生额才是这一年真的确认了多少。
  红字冲销已经在贷方里以负数抵减，不用另做处理。
- 0.5% 是收入基础的常用档（实务区间 0.5%–1%）。取低档意味着阈值更低、报得更多，
  宁可多占一个位置，不可漏。
- 取不到营业收入（账上没这两个科目，或者贷方合计为 0）时，退回「全账借方金额的
  P98」并在结果里标明依据——不能因为缺科目就把阈值当 0，那等于全报。

返回的不只是一个数，还把"依据什么、多少收入、几个点"一起带出去：报告要写
「重要性水平 31.7 万（营业收入 6,348.5 万 × 0.5%）」，读者才能自己判断这个尺度
合不合他的项目。
"""

from __future__ import annotations

from typing import Any, Dict

import numpy as np
import pandas as pd

# 收入基础的重要性：营业收入的 0.5%（实务常用 0.5%–1%，取低档更保守）
RATE = 0.005
# 算营业收入用的科目（一级科目名）
REVENUE_SUBJECTS = ("主营业务收入", "其他业务收入")
# 取不到收入时的退路：全账借方金额的分位
FALLBACK_QUANTILE = 98
# 超过重要性这么多倍算"高优先级"。3 倍是工作习惯，不是准则
HIGH_MULTIPLE = 3.0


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
        amount = rev * RATE
        return {"basis": "营业收入", "revenue": rev, "rate": RATE,
                "amount": amount, "high": amount * HIGH_MULTIPLE}

    # 没有收入科目：退回全账借方金额的分位数，别把阈值当 0
    values = frame["debit"].abs()
    values = values[values > 0]
    amount = float(np.percentile(values, FALLBACK_QUANTILE)) if len(values) else 0.0
    return {"basis": f"全账借方金额 P{FALLBACK_QUANTILE}", "revenue": 0.0,
            "rate": 0.0, "amount": amount, "high": amount * HIGH_MULTIPLE}


def describe(info: Dict[str, Any]) -> str:
    """一句人能读的依据，报告里直接用。"""
    if info.get("revenue"):
        return (f"{info['amount'] / 1e4:,.1f} 万"
                f"（营业收入 {info['revenue'] / 1e4:,.1f} 万 × {info['rate']:.1%}）")
    return f"{info['amount'] / 1e4:,.1f} 万（{info.get('basis', '')}）"
