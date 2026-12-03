# -*- coding: utf-8 -*-
"""重要性水平：一条线索"要不要占一个位置"的量纲。

前几版这条线是拍出来的：纵向上写死 100 万，横向干脆不看金额，跨期冲销只按金额分
优先级、一条都不筛。同一个数在三处各有一套逻辑，换一份账就全失准——100 万在
两千万的账里是全部，在二十亿的账里是零头。

改成审计上现成的尺子，但**按月度口径**：

```
重要性水平 = 月均营业收入 × 0.5% × 50%
```

- 营业收入取「主营业务收入 + 其他业务收入」的**贷方发生额**。不是贷减借——期末
  结转会把收入全额借记转出，借贷相减恒等于 0；贷方发生额才是这段期间真的确认了
  多少，红字冲销已经在贷方里以负数抵减。
- 0.5% 是整体重要性的收入基础档（实务区间 0.5%–1%），再乘 50% 得到**实际执行的
  重要性**：整体重要性定一个数，执行时按它的 50%–75% 压一档，给未发现错报留余量。
- **除月数**是因为账是逐月做的：一张凭证影响的是当月报表，不是全年。不除月数，
  导出的期间越长门槛越大——同一家公司，导 6 个月是 50 万、导 12 个月是 100 万，
  而每个月要看的凭证一点没变。实测：一份 10 个月的账，全期间口径算出 84.9 万，
  月均口径是 8.49 万，差一个数量级。
- 除月数还有一个好处：**口径与导出期间长度无关**。同一家公司导 9 个月还是 12 个月，
  月均收入基本相同，门槛也就基本相同；全期间口径会随导出的月份数线性漂移。
- 取不到营业收入（账上没这两个科目，或者贷方合计为 0）时退回**硬阈值 5 万**；
  月均收入很小、算出来不足 5 万的，也抬到 5 万。这是地板，不是替代品：几千块的
  门槛等于每条都超标，那一列就没有区分度了。

返回的不只是一个数，还把"依据什么、多少收入、几个月"一起带出去：报告要写
「重要性水平 8.5 万（月均营业收入 3,394.3 万 × 0.5% × 50%）」，读者才能自己判断
这个尺度合不合他的项目。

**重要性水平不是一道闸门，是一条分界线。** 低于它的线索不删，「是否超过重要性水平」
记「否」：金额 9.9 万与 10 万之间的差别，是"差一点点"与"刚够"，不该决定一条线索
存不存在。分界线只决定这一列填什么，不决定它进不进表。

**这套检验没有分数，所以没有"衰减"可做。** 每个模块输出的是一条线索（有 / 没有），
不是 0–100 的异常分。给线索乘衰减系数的前提是先有分；没有分，系数只能退回排序，
而单账内按金额排序与按系数排序是同一个序——多出来的那一列不提供信息，只会让人
误读成"这条线索的可信度被打折了"。

所以低于 M 的线索只做一件事：「是否超过重要性水平」记「否」。读者按这一列筛，
自己决定要不要看差一点点的那批。科目组合异常（§7）的判据是结构比例，金额根本不
参与；跨期冲销、活动不匹配的判据是"性质对不对"，金额只决定这一列的真假。
"""

from __future__ import annotations

from typing import Any, Dict

import pandas as pd

# 收入基础的整体重要性：营业收入的 0.5%（实务常用 0.5%–1%，取低档更保守）
RATE = 0.005
# 实际执行的重要性 = 整体重要性 × 50%（审计惯例 50%–75%，取低档）
EXECUTION = 0.5
# 算营业收入用的科目（一级科目名）
REVENUE_SUBJECTS = ("主营业务收入", "其他业务收入")
# 地板：取不到收入，或者月均口径算出来比它还小，都用这个数。
# 宁可简陋，也不能把阈值算成 0——那等于每条都超标
FALLBACK_AMOUNT = 50_000.0
# 超过重要性这么多倍算"高优先级"。3 倍是工作习惯，不是准则
HIGH_MULTIPLE = 3.0


def revenue(frame: pd.DataFrame) -> float:
    """营业收入 = 主营 + 其他业务收入的贷方发生额。"""
    names = frame["subject"].astype(str).str.strip()
    mask = names.isin(REVENUE_SUBJECTS)
    if not bool(mask.any()):
        return 0.0
    return float(frame.loc[mask, "credit"].sum())


def months_of(frame: pd.DataFrame) -> int:
    """这段账覆盖几个日历月。只认 `YYYY-MM`（engine.view 已经把期间归一成这个形状）。

    认不出来（空账、期间列是"1 月"这种文本）时返回 0，由调用方退回硬阈值——
    宁可给一个粗的门槛，也不要拿一个猜出来的月份数去除。
    """
    if "period" not in frame.columns:
        return 0
    text = frame["period"].astype(str).str.strip()
    text = text[text.str.fullmatch(r"\d{4}-\d{2}")]
    return int(text.nunique())


def level(frame: pd.DataFrame) -> Dict[str, Any]:
    """重要性水平。返回 {basis, revenue, months, monthly, rate, execution, amount, high}。"""
    rev = revenue(frame)
    months = months_of(frame)
    if rev > 0 and months > 0:
        monthly = rev / months
        raw = monthly * RATE * EXECUTION
        amount = max(raw, FALLBACK_AMOUNT)
        return {"basis": "月均营业收入", "revenue": rev, "months": months,
                "monthly": monthly, "rate": RATE, "execution": EXECUTION,
                "amount": amount, "high": amount * HIGH_MULTIPLE,
                # 被地板抬上来的：读者要知道"5 万是地板"而不是"月均收入只有这么点"
                "floored": bool(raw < FALLBACK_AMOUNT)}

    # 没有收入科目 / 认不出月份：退回硬阈值，别把阈值当 0
    return {"basis": "硬阈值", "revenue": rev, "months": months, "monthly": 0.0,
            "rate": 0.0, "execution": 0.0, "amount": FALLBACK_AMOUNT,
            "high": FALLBACK_AMOUNT * HIGH_MULTIPLE, "floored": True}


def describe(info: Dict[str, Any]) -> str:
    """一句人能读的依据，报告里直接用。"""
    if info.get("monthly"):
        tail = f" × {info['execution']:.0%}" if info.get("execution") else ""
        text = (f"{info['amount'] / 1e4:,.1f} 万"
                f"（月均营业收入 {info['monthly'] / 1e4:,.1f} 万"
                f" × {info['rate']:.1%}{tail}")
        if info.get("floored"):
            text += f"；不足 {FALLBACK_AMOUNT / 1e4:,.0f} 万，按下限"
        return text + "）"
    return f"{info['amount'] / 1e4:,.1f} 万（{info.get('basis', '')}）"
