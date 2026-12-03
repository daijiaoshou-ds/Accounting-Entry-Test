# -*- coding: utf-8 -*-
"""个体层：金额特征孤立。

**指纹 = 摘要 + 科目组合（带方向）**。每月计提工资的凭证都长一个样：摘要"计提工资"、
借费用/贷应付职工薪酬。指纹相同的凭证，业务上是同一件事的不同期，金额应该在一个
量级上。某一张突然跳出去，就去问它为什么。

判定用稳健 z（中位数 + MAD）：`z = 0.6745 × (x − 中位数) / MAD`，阈值 3.5。
不用均值/标准差：一条 96.8 万就能把均值和方差一起拉走，把一个离群点变成
"正常波动"。

**只在"金额由政策/合同决定"的业务里看**（`PERIODIC`）：薪酬、折旧摊销、期间费用、
利息支出。这四类的金额不是"这一单卖了多少"，而是"这个月该提多少、该付多少"。

采购、销售、生产制造、研发、长期资产购建不看：多数企业以销定产、以销定购，同一个
供应商每个月的采购额本来就随订单走，一年的发票金额跨十几倍是常态——那不是"跳变"，
是"这个月买得多"。对这类业务做金额离群检测，一份全年账能报出近百条，全是噪声
（实测：11,456 张凭证里 96 条跳变，84 条在采购）。

**这一层只报金额孤立**。指纹本来能出三个信号（跳变 / 断档 / 新增），另外两个不做：

- **新增指纹**（以前从没出现过的科目组合）在「科目对」那一块已经报了——
  新的组合必然是一对低频的边，两边说的是同一件事，各报一遍只会让人以为抓到了
  两个问题。
- **断档**（某个月该有却没有）要判"该有"，就得先知道哪些事是月度必发的。这份清单
  只能靠摘要关键词猜（计提/摊销/折旧…），猜错的代价是把"这个月真的没发生"报成
  "漏记了"；误报要人去翻凭证确认，比漏报更费时间。完整性另有一条路：抽一个月
  核对计提表。

样本量闸门：跳变要求该指纹 ≥6 张、覆盖其头尾月份的 60%——偶发的供应商入库单里
出现一笔大额不是"跳"，那只是两笔不同的货。金额下限 5,000、与中位数的差 ≥5 万，
几十块的波动在任何账上都有。

**这里的"金额"是凭证金额，不是借贷某一方的数字。** `engine.vouchers` 的定义是
`max(|借方合计|, |贷方合计|)`——正常凭证两侧相等，红字凭证两侧同为负，取绝对值
之后是这笔冲销的规模。所以一张借方 −99,544.56、贷方 −99,544.56 的冲销凭证，
这里的金额是 **99,544.56**，而不是负数、也不是把两侧相加的 −199,089。它与中位数、
与重要性水平比的都是这个量。

是否超过重要性水平由 `materiality.level()` 判，与其它层同一把尺子：没过线的照样
出线索，只是记「未达」、优先级给「低」。
"""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any, Dict, List, Optional

import numpy as np
import pandas as pd

from . import leads as lead_mod
from . import materiality

LAYER = "个体层"

# 跳变的稳健 z 阈值（Iglewicz & Hoaglin：3.5 是常用的"离群"起点）
Z_THRESHOLD = 3.5
# 金额下限：低于它的跳变不值得占一条线索
MIN_JUMP_AMOUNT = 5_000.0
# 与中位数之差的下限：不到这个数就不占一条线索
MIN_JUMP_DELTA = 50_000.0
# 跳变：要够"周期性"才谈得上离群。要求出现次数 ≥6、覆盖其头尾月份的 60%
MIN_JUMP_SAMPLES = 6
MIN_JUMP_PRESENCE = 0.60
MIN_JUMP_SPAN = 4
# 只在"金额由政策或合同定"的业务里做跳变。桶名取自 bucket_taxonomy_v10：
# 费用（父级，含能源场地/办公行政/市场销售/中介/治理五个子类）、薪酬、折旧摊销、
# 利息支出。税费不在内：增值税与附加随销售额走，报"这个月税是平时 3 倍"没有意义。
# 采购/销售/生产制造/成本结转/研发/长期资产购建/投资/筹资/往来，金额随单随项目，
# 不做。
PERIODIC = ("费用", "薪酬", "折旧摊销", "利息支出")

_DIGITS = re.compile(r"\d+")


def normalise_summary(text: Any) -> str:
    """数字 → `#`，并压掉空白。与清洗的 `_normalize_summary` 同口径。"""
    return re.sub(r"\s+", "", _DIGITS.sub("#", str(text or ""))).strip()


def fingerprint_of(subjects: List[str], summary: str) -> str:
    """指纹：归一化摘要 + 方向化的科目组合（排序后拼串，保证同组合同串）。"""
    return f"{normalise_summary(summary)}｜{'、'.join(sorted(subjects))}"


def _subject_signature(group: pd.DataFrame) -> List[str]:
    out = []
    for subject, debit, credit in zip(group["subject"], group["debit"], group["credit"]):
        name = str(subject or "").strip()
        if not name:
            continue
        if float(debit or 0) > 0.005:
            out.append(f"{name}[借]")
        elif float(credit or 0) > 0.005:
            out.append(f"{name}[贷]")
    return sorted(set(out))


def _month_range(periods: List[str]) -> List[str]:
    """实际有凭证的月份 → 连续的日历月份。

    判"周期性"要用日历月：某个月整本账没有凭证时，它在"有凭证的月份"里缺席，
    3 个月就会被当成"只覆盖了 2 个月"，是不是周期性就判错了。
    """
    if not periods:
        return []
    try:
        first = pd.Period(periods[0], freq="M")
        last = pd.Period(periods[-1], freq="M")
    except (ValueError, TypeError):
        return list(periods)
    return [str(period) for period in pd.period_range(first, last, freq="M")]


def robust_z(values: List[float], target: float) -> float:
    """稳健 z：中位数 + MAD。MAD 为 0（金额都一样）时退化成"偏离即异常"。"""
    data = np.asarray(values, dtype=float)
    if data.size < 2:
        return 0.0
    median = float(np.median(data))
    mad = float(np.median(np.abs(data - median)))
    if mad <= 0:
        return 99.0 if abs(target - median) > 1e-6 else 0.0
    return 0.6745 * (target - median) / mad


def detect(frame: pd.DataFrame, vouchers: pd.DataFrame,
           bucket_of: Optional[Dict[str, str]] = None,
           level: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """跑金额孤立。返回 {leads, stats}。

    `bucket_of` 是 {凭证号: 业务活动}。给了就只在 `PERIODIC` 那几类里做——采购、
    销售按月随订单走，金额本来就没有"常态"，进去只会制造噪声。不给（老调用、
    测试）就跑全量，行为与以前一致。

    `level` 是重要性水平（`materiality.level`）：**只决定「是否超过重要性水平」**，
    不决定线索存不存在。跳变成立但金额没到线的照样出，记「低」。
    """
    if frame.empty or vouchers.empty:
        return {"leads": [], "stats": {"fingerprints": 0, "jumps": 0}}

    level = level or materiality.level(frame)
    threshold = float(level.get("amount") or 0.0)
    high = float(level.get("high") or 0.0)

    # 白名单内的凭证号。用集合而不是在循环里查 dict：11,456 张凭证要过一遍
    scope = None
    if bucket_of:
        scope = {str(vid).strip() for vid, act in bucket_of.items()
                 if str(act or "").strip() in PERIODIC}
    skipped_scope = 0

    signatures = {str(vid): _subject_signature(group)
                  for vid, group in frame.groupby("vid", sort=False)}
    groups: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    missing_summary = 0
    for row in vouchers.itertuples(index=False):
        vid = str(getattr(row, "vid"))
        if scope is not None and vid not in scope:
            skipped_scope += 1
            continue
        summary = str(getattr(row, "摘要") or "")
        if not summary.strip():
            missing_summary += 1
        groups[fingerprint_of(signatures.get(vid, []), summary)].append({
            "vid": vid,
            "amount": abs(float(getattr(row, "金额") or 0)),
            "period": str(getattr(row, "期间") or ""),
            # 原始摘要留着当"主体名"：归一化后的 `#年#月份货款` 在报告里没法读，
            # 归一化只用于分组。
            "summary": summary.strip(),
        })

    periods = _month_range(sorted({str(p) for p in vouchers["期间"]
                                   if str(p or "").strip()}))

    out: List[Dict[str, Any]] = []
    stats = {"fingerprints": len(groups), "jumps": 0, "singletons": 0, "skipped": []}

    for key, items in groups.items():
        if len(items) == 1:
            stats["singletons"] += 1
            continue
        if len(items) < MIN_JUMP_SAMPLES:
            continue
        seen = sorted({item["period"] for item in items if item["period"]})
        span = [p for p in periods if seen and seen[0] <= p <= seen[-1]]
        if not span or len(span) < MIN_JUMP_SPAN:
            continue
        if len(seen) / len(span) < MIN_JUMP_PRESENCE:
            continue

        values = [item["amount"] for item in items]
        worst = max(items, key=lambda item: item["amount"])
        z = robust_z(values, worst["amount"])
        median = float(np.median(values))
        delta = worst["amount"] - median
        if z < Z_THRESHOLD or worst["amount"] < MIN_JUMP_AMOUNT or delta < MIN_JUMP_DELTA:
            continue

        stats["jumps"] += 1
        named = next((item["summary"] for item in items if item["summary"]), "")
        below = worst["amount"] < threshold
        out.append(lead_mod.lead(
            layer=LAYER, kind=lead_mod.KIND_AMOUNT,
            # 主体用凭证号而不是摘要：摘要动辄二三十字，报告「异常原因」列会变成
            # "金额特征孤立（[冲销2024.12.31 记-1105号凭证]计提中利劳务外包…）"。
            # 摘要本来就在表里那一列，理由写在证据里。
            subject=str(worst["vid"]),
            evidence=(f"{named[:24]}：同类 {len(items)} 张、金额中位数 {median:,.2f}；"
                      f"{worst['period'] or '某一期'} 这张 {worst['amount']:,.2f}，"
                      f"是中位数的 {worst['amount'] / median:.1f} 倍。"),
            vouchers=[worst["vid"]],
            count=1, amount=worst["amount"],
            priority=("高" if worst["amount"] >= high else ("低" if below else "中")),
            below=below,
        ))

    if missing_summary:
        stats["skipped"].append(
            f"{missing_summary} 张凭证没有摘要，算不出指纹，这一层看不到它们")
    stats["pairs_checked"] = sum(1 for items in groups.values()
                                 if len(items) >= MIN_JUMP_SAMPLES)
    # 口径写进统计：看了哪几类、因此放掉多少张——报告与复核都要能追溯
    stats["scope"] = list(PERIODIC)
    stats["skipped_scope"] = skipped_scope
    stats["materiality"] = level
    stats["kept"] = sum(1 for item in out if not item.get("未达重要性水平"))
    stats["below"] = sum(1 for item in out if item.get("未达重要性水平"))
    return {"leads": out, "stats": stats}
