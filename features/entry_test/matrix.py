# -*- coding: utf-8 -*-
"""个体层的第二块：罕见的科目组合（科目 × 科目 的连接矩阵）。

逐笔看凭证看不出"这两个科目不该一起出现"——一笔装修费挂其他应付款，单看很正常。
**整本账的连接**才看得出来：原材料一年动两千次，从不跟预计负债碰面；而预计负债一年
只登台三次，两次都跟原材料在同一张凭证里。

## 矩阵怎么建

只做一件事：数**同一张凭证里同时出现了哪些科目**。

- 行和列都是全部一级科目（结转损益、汇兑损益的凭证先剔掉）。
- 格子里是**凭证数**：有多少张凭证里同时出现了 a 和 b。
- 一张凭证内先对科目去重——同一科目在这张凭证里出现三行，只算碰过一次。
- 对角线是"含这个科目的凭证数"。

三条"不做"是这套算法的核心，都是有意的：

1. **不建边**。旧版给每行造一个"本科目→对方科目"的有向记录，再按凭证合并、
   去重、正负抵消。一行出一个视角，同一笔会被两端各写一遍，于是要额外做去重；
   红字一来方向还会翻。这些步骤全是为了修自己造出来的问题。直接数"凭证里同时
   出现谁和谁"，一张凭证只走一遍，没有重复，也不需要去重。
2. **红字不翻方向**。红字只是金额为负，不改"这两个科目在这张凭证里碰过面"这件事。
   把借方红字当贷方，是拿方向去解释符号，而矩阵根本不记方向。
3. **不记金额**。矩阵回答"连没连、连了几次"，不回答"连了多少钱"。金额是另一把
   尺子（重要性水平），混进来会让"1 张大额"和"5 张小额"没法比。

## 矩阵的性质

**对称**：a 与 b 同现，等价于 b 与 a 同现。所以 `M[a][b] == M[b][a]`，
行和等于列和。这不是巧合，是"同现"这件事本身没有方向。

对称带来一个直接的好处：只需要算上三角，另一半照抄。

归一化按**列**：`P(a|b) = M[a][b] / Σ_a M[a][b]`。列 b 的分布说的是"跟 b 连过的
科目里，各占多少"——b 越冷门，它的分布越集中，这正是"罕见组合"要的形状。
"""
from __future__ import annotations

from collections import defaultdict
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

from . import leads as lead_mod

LAYER = "个体层"

# 稀有：全年出现这么多次以内才谈得上"一条通道"
RARE_MAX = 5
# 借方端要够活跃，它的"份额极低"才有信息量（一年只动两次的科目，份额 100% 也不稀奇）
ACTIVE_MIN = 100
# 贷方端要够冷门，它的"被专享"才说明问题
COLD_MAX = 50
# 但也不能太冷：σ_col ≥ 30% 时，一条只有 1 笔的边只要贷方全年 ≤3 次就成立，
# 那等于没有判据。4 是能让"主要来源"至少由 2 笔撑起的最小值（1/4 = 25% < 30%）。
# 序时账1 的两条线索（应付职工薪酬→在建工程、应付账款→应收票据）贷方端都只有
# 2 笔，就是被这条挡下来的；全年那份账里"财务费用→资本公积"贷方 4 笔，留得住。
COLD_MIN = 4
# 对借方：这条边占它全部往来的比例要低于这个数（罕见通道）
SIGMA_ROW = 0.02
# 对贷方：这条边占它全部来源的比例要高于这个数（主要来源）
SIGMA_COL = 0.30
# 边金额下限：不到 10 万的边不进线索
MIN_EDGE_AMOUNT = 100_000.0
# 大额：边内最大单笔要在全账 P98 以上
BIG_QUANTILE = 0.98
BIG_MIN = 50_000.0

# 边级白名单：这些科目对天然稀有，不是疑点
_CLOSING = ("本年利润", "利润分配")
_COST = ("主营业务成本", "其他业务成本")
_INVENTORY = ("库存商品", "发出商品", "生产成本", "劳务成本", "合同履约成本",
              "开发成本", "消耗性生物资产", "半成品", "委托加工物资")


def build_matrix(rows: pd.DataFrame, mapping: Dict[str, str]) -> pd.DataFrame:
    """明细行 → 科目 × 科目的连接矩阵（凭证数，无向，对称）。

    `rows` 只要有凭证号和一列一级科目就够；`contra_rows` 里的对方科目列不用——
    同现关系由"同一张凭证里有哪些科目"直接得出，不需要先给每行指定一个对手。
    """
    v_col = mapping.get("voucher_no") or "凭证编号"
    s_col = mapping.get("subject") or "一级科目"
    for col, name in ((v_col, "凭证号"), (s_col, "一级科目")):
        if col not in rows.columns:
            raise ValueError(f"连接矩阵缺「{name}」列：{col}")

    work = pd.DataFrame({
        "vid": rows[v_col].astype(str).str.strip(),
        "subject": rows[s_col].astype(str).str.strip(),
    })
    work = work[(work["vid"] != "") & (work["subject"] != "")
                & (~work["subject"].isin(["nan", "None"]))]

    # 对角线是**自环**：同一张凭证里这个科目出现了不止一次（借一笔、贷一笔，
    # 或者拆成好几行）。不是"含这个科目的凭证数"——那样对角线和行列合计会重复
    # 计同一件事，归一化之后每个科目的分布都被自己的体量撑大。
    appear = work.groupby(["vid", "subject"]).size()
    loops = appear[appear >= 2].groupby(level=1).size().to_dict()

    # 非对角：一张凭证内先对科目去重，两两配对，一张凭证只走一遍
    pairs = work.drop_duplicates()
    counts: Dict[tuple, int] = {}
    for _vid, block in pairs.groupby("vid", sort=False):
        subjects = sorted(block["subject"].tolist())
        for left in range(len(subjects)):
            for right in range(left, len(subjects)):
                a, b = subjects[left], subjects[right]
                if a != b:
                    counts[(a, b)] = counts.get((a, b), 0) + 1
                    counts[(b, a)] = counts.get((b, a), 0) + 1
    for subject, value in loops.items():
        counts[(subject, subject)] = value

    if not counts:
        return pd.DataFrame()

    subjects = sorted({key[0] for key in counts} | {key[1] for key in counts})
    matrix = pd.DataFrame(0, index=subjects, columns=subjects, dtype="int64")
    for (a, b), value in counts.items():
        matrix.loc[a, b] = value
    # 按列和（= 行和）从大到小排，大科目在前；矩阵是对称的，排序不影响内容
    order = matrix.sum(axis=0).sort_values(ascending=False).index.tolist()
    return matrix.loc[order, order]


def column_share(matrix: pd.DataFrame) -> pd.DataFrame:
    """列归一化：`P(a|b)` = 与 b 连过的凭证里，有多少也连了 a。每列合计 1。"""
    if matrix is None or matrix.empty:
        return pd.DataFrame()
    total = matrix.sum(axis=0).replace(0, 1)
    return matrix.div(total, axis=1).astype(float)


def _hhi(values: List[float]) -> float:
    total = sum(values)
    if total <= 0:
        return 0.0
    return round(sum((v / total) ** 2 for v in values), 4)


def _grid(rows: pd.DataFrame, mapping: Dict[str, str]) -> Dict[str, Any]:
    """投入产出方阵：行 = 产出（钱从哪来），列 = 投入（钱到哪去）。

    与边表的区别：边表是「借 → 贷」，只能表示一边借一边贷；借方对借方
    （原材料借方 ↔ 库存商品借方）在边表里没有位置。这里不区分借贷方向，
    只问「钱从哪个科目流到哪个科目」，所以任意科目对都能落进方阵，自环
    落在对角线上。

    只取**借方行**构建：每笔借方都完整列出了它的对方科目，而贷方行在一贷
    多借时只写了一个对方（实测两端口径有 149 格不一致，全是这种情形）。
    借方行的金额是配对金额，同一科目各行之恒等于它的借方发生额，直接累加
    即可，不需要按凭证分摊。
    """
    src_col, dst_col = "对方科目-一级", mapping.get("subject") or "一级科目"
    amt_col = mapping.get("debit") or "借方金额"
    if src_col not in rows.columns or amt_col not in rows.columns:
        return {}

    work = pd.DataFrame({
        "src": rows[src_col].astype(str).str.strip(),
        "dst": rows[dst_col].astype(str).str.strip(),
        "amt": pd.to_numeric(rows[amt_col], errors="coerce").fillna(0.0),
    })
    work = work[(work["amt"] != 0) & (work["src"] != "") & (work["dst"] != "")
                & (~work["src"].isin(["nan"])) & (~work["dst"].isin(["nan"]))]
    if work.empty:
        return {}

    matrix = work.groupby(["src", "dst"])["amt"].sum()
    col_sum = matrix.groupby(level=1).sum()
    row_sum = matrix.groupby(level=0).sum()
    # 按「投入额」（列合计 = 该科目借方发生额）从大到小排，大科目在前
    subjects = sorted(set(matrix.index.get_level_values(0)) | set(matrix.index.get_level_values(1)),
                      key=lambda name: -abs(float(col_sum.get(name, 0.0))))
    position = {name: index for index, name in enumerate(subjects)}
    cells = [[position[src], position[dst], round(float(value), 2)]
             for (src, dst), value in matrix.items()]

    def _sums(series) -> List[float]:
        return [round(float(series.get(name, 0.0)), 2) for name in subjects]

    return {"subjects": subjects, "cells": cells,
            "col_sum": _sums(col_sum), "row_sum": _sums(row_sum)}


def detect(matrix: Optional[pd.DataFrame],
           rows: Optional[pd.DataFrame] = None,
           mapping: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """连接矩阵 → 统计；顺带把画像 2.4 的**科目流向矩阵**算出来。

    这两张表没有关系，别混：
    · **连接矩阵**（`matrix`）服务于"罕见科目组合"：无向、按凭证数、不记金额；
    · **流向矩阵**（`_grid`）服务于画像 2.4：有向、按金额，回答"钱从哪个科目流到
      哪个科目"，是给人看这份账长什么样的，不参与任何判定。
    所以这里的 `rows` 只喂给 `_grid`，跟判定无关；不给就不出 2.4。

    **线索这一版还是空的。**判据还没定：对称矩阵上"罕见"该怎么量（连接的稀有？
    归一化后的孤立？两个方向的比值？）是下一个问题，先不拿旧判据套新数据——
    旧判据的方向感来自有向边和金额，换到这里就变味了。
    """
    grid = _grid(rows, mapping or {}) if rows is not None else {}

    if matrix is None or matrix.empty:
        stats = {"subjects": 0, "cells": 0, "connections": 0}
        if grid:
            stats["grid"] = grid
        return {"leads": [], "stats": stats}

    values = matrix.to_numpy()
    column_total = matrix.sum(axis=0)
    diagonal = {name: int(matrix.loc[name, name]) for name in matrix.index}
    cells = int((values > 0).sum())
    off = int(cells - len(matrix.index))

    # 归一化后每列的最大值：越接近 1，说明这个科目的连接越集中在少数几个科目上
    share = column_share(matrix)
    peak = share.max(axis=0)

    top = [[name, f"{int(column_total[name]):,}", f"{peak[name]:.0%}"]
           for name in matrix.index[:12]]

    return {
        "leads": [],
        "stats": {
            "subjects": int(len(matrix.index)),
            "cells": cells,
            "off_diagonal": off,
            "density": round(off / max(len(matrix.index) * (len(matrix.index) - 1), 1), 3),
            "connections": int(values.sum()),
            "column_total": int(column_total.sum()),
            "diagonal": dict(sorted(diagonal.items(), key=lambda kv: -kv[1])[:5]),
            "peak": {name: round(float(peak[name]), 3) for name in matrix.index[:10]},
            "top": top,
            "judged": "矩阵已建好，判据待定",
            **({"grid": grid} if grid else {}),
        },
    }
