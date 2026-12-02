# -*- coding: utf-8 -*-
r"""个体层的第二块：科目组合异常（"寄生"的科目）。

逐笔看凭证看不出"这个科目不该在这儿"——一笔装修费挂其他应付款，单看很正常。
**整本账的出场分布**才看得出来：营业外收入一年登台 16 次，16 次全在采购发票里，
一次都没跟其他非经常科目同现——它在采购发票里"寄生"。

## 矩阵怎么建

只数一件事：**同一张凭证里同时出现了哪些科目**。

- 行与列都是全部一级科目（结转损益、汇兑损益、资金内部往来的凭证先剔掉）。
- 格子里是**凭证数** $M_{ij}=|V(i)\cap V(j)|$，一张凭证内先对科目去重。
- 对角线是自环（同一凭证里该科目出现不止一次）。
- **对称**：$M_{ij}=M_{ji}$，只算上三角，另一半照抄。

不建边、红字不翻方向、不记金额——这三条是上一版踩坑后退回来的（旧版给每行造有向记录，
同一笔会被两端各写一遍，于是要额外去重；红字一翻方向又乱了；金额混进来会让"1 张大额"
和"5 张小额"没法比）。

## 怎么判：一个对称的寄生指数

$$S_{ij}=R(g_i,g_j)\cdot\left|\frac{M_{ij}}{d_i}-\frac{M_{ij}}{d_j}\right|\cdot\frac{M_{ij}}{M_{ij}+k}$$

$d_i$ 是含科目 $i$ 的凭证数（不是矩阵行和——行和会把一张多科目凭证重复计数）。

三项各有分工，**交换 $i,j$ 都不变**，所以 $S$ 严格对称：

| 项 | 作用 |
|---|---|
| $R(g_i,g_j)$ | 组对先验：哪种跨组算正常（9×9 表，见 `_RISK_PAIRS`） |
| $\left|M/d_i-M/d_j\right|$ | **寄生指数**：一端 100%、一端 1.3% 时差 0.987——"谁住在谁家"本身就是信号，而且不破坏对称 |
| $M/(M+k)$ | 样本量收缩：2 张压到 0.29，16 张保留 0.76。防"3 张凭证的边"靠小分母冲榜 |

**没有硬阈值**。$R$、张数、占比三个门槛全部取消，排序取前 `TOP_EDGES` 条边，再按
"主角"（占比高的那一端）折叠成一条线索——同一件事被拆成五六条边是上一版的毛病。

### 为什么不是上次那三个阈值

上一版是 `R ≥ 1.5 且 张数 ≥ 5 且 占比 ≥ 50%`，三个数都是看着结果挑的。代价很实在：

- `R ≥ 1.5` 把「采购↔销售 = 1.0」整类砍掉，序时账2 的「销售 · 应付账款 41 张 974 万」
  跟着消失；
- `占比 ≥ 50%` 砍掉了「财务费用 → 资本公积 4 笔 261 万」（占财务费用全账 1.2%）。

现在这两类改由样本量收缩和寄生指数处理，不再靠砍。

### 试过但不用的量

| 试法 | 结果 | 原因 |
|---|---|---|
| 二次型 $M_{ij}(x_i-x_j)^2$ + 人工坐标 | top 是「应付账款—应交税费 551 张」 | 高频边霸榜（$551\times9>16\times81$） |
| Fiedler 向量 / 谱嵌入 | top 是「银行存款—应收账款」 | 把最常规科目推到极值端（$\lambda_2/\lambda_{max}=0.0004$） |
| 低秩重构残差 | 落在存货流转的正常链条上 | 残差大不等于异常 |
| 泊松显著性（实际 vs 度数期望） | 「应收账款—主营业务收入 171 张，18 倍」 | 借贷必相等，独立性假设不成立 |
| 对称几何平均 $\ln(1+M)/\sqrt{\ln d_i\ln d_j}$ | 2 张的边几乎追平 16 张的 | 分母只反映科目体积，不反映这条边的样本量 |
| Wilson 下界取 min | 16/520 的边被压到 0.036 | 一端是大科目就把整条边压死 |

**这一层抓不到「两端都是大科目」的错配**（销售业务用了应付账款 41 张，两端各占 6.4% 和
2.9%，差值太小）。那类线索归「科目与业务活动不匹配」（§5.7），两层分工。
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

from . import leads as lead_mod

LAYER = "个体层"

# ── 十个业务循环：科目 → 组 ─────────────────────────────────────────────────
# 筹资拆成"债务筹资"和"权益"：应付利息跟财务费用结对是计提利息（天经地义），
# 资本公积跟财务费用结对才是异常。混在一组里，R 设 0 会漏掉资本公积、设 1.5 会
# 误报应付利息——一组一个权重装不下两种性质。
GROUPS: Tuple[str, ...] = ("采购", "存货", "生产", "销售", "费用",
                           "资产", "债务筹资", "权益", "非经常", "管道")

GROUP: Dict[str, str] = {
    # 管道：钱和税，跟谁都能连
    "银行存款": "管道", "库存现金": "管道", "其他货币资金": "管道", "应交税费": "管道",
    # 采购：对外的钱和票
    "应付账款": "采购", "应付票据": "采购", "应付账款暂估": "采购",
    "应付暂估款": "采购", "预付账款": "采购", "材料采购过渡": "采购",
    # 存货：东西本身（含在制品与已发货未确认收入）
    "原材料": "存货", "周转材料": "存货", "委托加工物资": "存货",
    "半成品": "存货", "产成品": "存货", "库存商品": "存货", "发出商品": "存货",
    # 主营业务成本是"已售存货的成本"，跟着存货走。放销售组的话，采购侧的运输费、
    # 报关费（直接计入主营业务成本）会被判成"销售用了采购科目"
    "主营业务成本": "存货",
    # 生产：人工与制造费用
    "制造费用": "生产", "应付职工薪酬": "生产", "生产成本": "生产",
    # 销售
    "主营业务收入": "销售", "应收账款": "销售", "应收票据": "销售",
    "销售费用": "销售", "税金及附加": "销售", "预收账款": "销售",
    # 费用：期间费用与往来。预计负债是预提的质保/诉讼费用，跟着费用走
    "管理费用": "费用", "研发费用": "费用", "财务费用": "费用",
    "其他应付款": "费用", "其他应付款暂估": "费用", "其他应收款": "费用",
    "其他业务收入": "费用", "其他业务支出": "费用", "应收利息": "费用",
    "应收股利": "费用", "预计负债": "费用",
    # 资产：长期资产、备抵、减值、投资
    "固定资产": "资产", "在建工程": "资产", "累计摊销": "资产", "长期应收款": "资产",
    "固定资产清理": "资产", "存货跌价准备": "资产", "资产减值损失": "资产",
    "交易性金融资产": "资产", "长期待摊费用": "资产", "递延所得税资产": "资产",
    "待处理财产损溢": "资产", "公允价值变动损益": "资产",
    "累计折旧": "资产", "使用权资产折旧": "资产", "使用权资产累计折旧": "资产",
    # 债务筹资：借钱形成的负债
    "短期借款": "债务筹资", "长期应付款": "债务筹资", "应付利息": "债务筹资",
    "租赁负债": "债务筹资",
    # 权益：股东的钱
    "资本公积": "权益", "股本": "权益", "库存股": "权益", "实收资本": "权益",
    # 非经常：营业外与投资收益。递延收益是政府补助的递延，跟着非经常走
    "营业外收入": "非经常", "营业外支出": "非经常", "其他收益": "非经常",
    "投资收益": "非经常", "本年利润": "非经常", "递延收益": "非经常",
}

# ── 组对风险 10×10（对称）。每条带理由；改一个数要能说清为什么 ──────────────
_RISK_PAIRS: Tuple[Tuple[str, str, float, str], ...] = (
    ("管道", "采购", 0.1, "付货款"),
    ("管道", "存货", 0.1, "直接收款发货、直接付款买料"),
    ("管道", "生产", 0.1, "发工资、付折旧性支出"),
    ("管道", "销售", 0.1, "收货款、缴税"),
    ("管道", "费用", 0.1, "付费用、报销"),
    ("管道", "资产", 0.1, "买设备、收处置款"),
    ("管道", "债务筹资", 0.1, "借款到账、还款、付息"),
    ("管道", "权益", 0.1, "股东出资到账、分红"),
    ("管道", "非经常", 0.5, "钱直接进出非经常：手续费返还、补贴（正常）与罚款、捐赠（可疑）都在这里"),
    ("采购", "存货", 0.2, "进料入库"),
    ("存货", "生产", 0.1, "生产领料、完工入库"),
    ("存货", "销售", 0.1, "结转销售成本"),
    ("生产", "销售", 0.2, "产成品转销售"),
    ("采购", "生产", 0.5, "采购直接进生产成本（委外加工）"),
    ("采购", "销售", 1.0, "销售业务里出现采购科目"),
    ("采购", "费用", 0.3, "预付的广告费、服务费转销"),
    ("存货", "费用", 0.4, "研发领料、样品领用"),
    ("销售", "费用", 0.2, "出口收汇的手续费与汇兑损益计入财务费用、费用分摊"),
    ("生产", "费用", 0.0, "工资、折旧在制造费用与管理费用之间分摊，本账最常见的动作"),
    ("采购", "资产", 0.3, "买设备挂应付账款"),
    ("存货", "资产", 0.3, "存货跌价、工程领料"),
    ("生产", "资产", 0.3, "在建工程分摊人工"),
    ("销售", "资产", 0.3, "处置资产同时确认收入"),
    ("费用", "资产", 0.3, "折旧摊销计入期间费用"),
    ("采购", "债务筹资", 1.5, "采购业务里出现借款"),
    ("存货", "债务筹资", 1.5, "存货里出现借款费用（资本化）"),
    ("生产", "债务筹资", 1.5, "生产成本里出现租赁负债、利息"),
    ("销售", "债务筹资", 1.5, "销售业务里出现借款"),
    ("采购", "权益", 1.5, "采购业务里出现股本、资本公积"),
    ("存货", "权益", 1.5, "存货凭证里出现权益科目"),
    ("生产", "权益", 1.5, "生产凭证里出现权益科目"),
    ("销售", "权益", 1.5, "销售业务里出现资本公积"),
    ("债务筹资", "费用", 0.0, "计提利息就是 借财务费用 贷应付利息"),
    ("权益", "费用", 1.5, "财务费用贷记资本公积（股东借款利息）"),
    ("采购", "非经常", 3.0, "采购发票里冒出营业外收支"),
    ("存货", "非经常", 3.0, "存货凭证里冒出营业外收支"),
    ("生产", "非经常", 3.0, "生产凭证里冒出营业外收支"),
    ("销售", "非经常", 3.0, "销售凭证里冒出营业外收支"),
    ("费用", "非经常", 3.0, "期间费用里冒出营业外收支"),
    ("资产", "非经常", 0.5, "报废、处置：原值、折旧、清理一起走"),
    ("债务筹资", "非经常", 0.5, "债务重组、捐赠"),
    ("权益", "非经常", 0.5, "股东捐赠"),
    ("资产", "债务筹资", 0.5, "融资租入、借款买设备"),
    ("资产", "权益", 0.5, "股东投入资产"),
    ("债务筹资", "权益", 0.5, "债转股"),
)

RISK: Dict[str, Dict[str, float]] = {a: {b: 0.0 for b in GROUPS} for a in GROUPS}
_covered = set()
for _a, _b, _w, _why in _RISK_PAIRS:
    RISK[_a][_b] = _w
    RISK[_b][_a] = _w
    _covered.add(frozenset((_a, _b)))
del _a, _b, _w, _why

# 组对风险必须**显式定义全**。默认值 0 有二义：是「确认这种跨组正常」，还是「忘了填」——
# 分不清就会悄悄漏掉一组关系，而且漏掉的那组永远不会报出任何线索。
_missing = [f"{a}–{b}" for i, a in enumerate(GROUPS) for b in GROUPS[i + 1:]
            if frozenset((a, b)) not in _covered]
if _missing:
    raise ValueError(f"组对风险没定义全，缺 {len(_missing)} 组：{_missing}")
del _covered, _missing

# 样本量收缩的强度：k=5 时 2 张压到 0.29、5 张 0.50、16 张 0.76
SMOOTH_K = 5.0
# 排序截断：取寄生指数最高的这么多条**边**（不是线索），折叠后才是线索数。
# 这是"看前几条"，不是判定阈值——没有"低于多少不报"这回事。
TOP_EDGES = 10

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


def _voucher_side(rows: pd.DataFrame, mapping: Dict[str, str]) -> Optional[pd.DataFrame]:
    """明细行 → （凭证号, 科目）去重表。列名依次试 mapping、中文默认、清洗后的 vid/subject。"""
    if rows is None or rows.empty:
        return None
    v_col = mapping.get("voucher_no") or ""
    s_col = mapping.get("subject") or ""
    for v, s in ((v_col, s_col), ("凭证编号", "一级科目"), ("vid", "subject")):
        if v and s and v in rows.columns and s in rows.columns:
            v_col, s_col = v, s
            break
    else:
        return None
    work = pd.DataFrame({
        "vid": rows[v_col].astype(str).str.strip(),
        "subject": rows[s_col].astype(str).str.strip(),
    })
    return work[(work["vid"] != "") & (work["subject"] != "")
                & (~work["subject"].isin(["nan", "None"]))].drop_duplicates()


def _unmapped(subjects) -> List[str]:
    return sorted({s for s in subjects if s not in GROUP})


def _voucher_side(rows: pd.DataFrame, mapping: Dict[str, str]) -> Optional[pd.DataFrame]:
    """明细行 → （凭证号, 科目）去重表。列名依次试 mapping、中文默认、清洗后的 vid/subject。"""
    if rows is None or rows.empty:
        return None
    v_col = mapping.get("voucher_no") or ""
    s_col = mapping.get("subject") or ""
    for v, sub in ((v_col, s_col), ("凭证编号", "一级科目"), ("vid", "subject")):
        if v and sub and v in rows.columns and sub in rows.columns:
            v_col, s_col = v, sub
            break
    else:
        return None
    work = pd.DataFrame({
        "vid": rows[v_col].astype(str).str.strip(),
        "subject": rows[s_col].astype(str).str.strip(),
    })
    return work[(work["vid"] != "") & (work["subject"] != "")
                & (~work["subject"].isin(["nan", "None"]))].drop_duplicates()


def detect(matrix: Optional[pd.DataFrame],
           rows: Optional[pd.DataFrame] = None,
           mapping: Optional[Dict[str, str]] = None,
           side: Optional[pd.DataFrame] = None) -> Dict[str, Any]:
    """连接矩阵 → 科目组合异常的线索；顺带把画像 2.4 的**科目流向矩阵**算出来。

    两张表没有关系，别混：

    · **连接矩阵**（`matrix`）服务于本层：无向、按凭证数、不记金额；
    · **流向矩阵**（`_grid`）服务于画像 2.4：有向、按金额，回答"钱从哪个科目流到
      哪个科目"，是给人看这份账长什么样的，不参与任何判定。
    """
    grid = _grid(rows, mapping or {}) if rows is not None else {}
    work = _voucher_side(side if side is not None else rows, mapping or {})

    if matrix is None or matrix.empty:
        stats: Dict[str, Any] = {"subjects": 0, "cells": 0, "connections": 0}
        if grid:
            stats["grid"] = grid
        return {"leads": [], "stats": stats}

    values = matrix.to_numpy()
    names = list(matrix.index)
    cells = int((values > 0).sum())
    # 对角线是自环，不一定非零；拿 "cells - 科目数" 当非对角格数会把自环也算进去
    diag_hits = int((np.diag(values) > 0).sum())
    off = int(cells - diag_hits)
    column_total = matrix.sum(axis=0)
    share = column_share(matrix)
    peak = share.max(axis=0)

    stats: Dict[str, Any] = {
        "subjects": int(len(names)),
        "cells": cells,
        "diagonal": diag_hits,
        "off_diagonal": off,
        "edges": off // 2,
        "density": round((off / 2) / max(len(names) * (len(names) - 1) / 2, 1), 3),
        "connections": int(values.sum()),
        "column_total": int(column_total.sum()),
        "peak": {name: round(float(peak[name]), 3) for name in names[:10]},
        "top": [[name, f"{int(column_total[name]):,}", f"{peak[name]:.0%}"]
                for name in names[:12]],
        "groups": {g: sum(1 for n in names if GROUP.get(n) == g) for g in GROUPS},
        "formula": "S = R × |M/d_i − M/d_j| × M/(M+k)，k={:g}".format(SMOOTH_K),
    }
    if grid:
        stats["grid"] = grid

    if work is None or work.empty:
        stats["skipped"] = "没有凭证级明细，只出统计不出线索"
        return {"leads": [], "stats": stats}

    unmapped = sorted({s for s in work["subject"].unique() if s not in GROUP})
    # d_i = 含该科目的凭证数。不是矩阵行和——行和会把多科目凭证重复计数
    degree = work.groupby("subject")["vid"].nunique().to_dict()

    upper = np.triu_indices(len(names), 1)
    counts = values[upper]
    keep_mask = counts > 0
    if not keep_mask.any():
        stats["skipped"] = "矩阵里没有非对角连接"
        return {"leads": [], "stats": stats}

    left = np.array([names[i] for i in upper[0]])[keep_mask]
    right = np.array([names[i] for i in upper[1]])[keep_mask]
    n_edge = counts[keep_mask].astype(float)
    # 两端至少有一边归过组才谈得上"跨组"
    known = np.array([a in GROUP and b in GROUP for a, b in zip(left, right)])
    left, right, n_edge = left[known], right[known], n_edge[known]
    if len(n_edge) == 0:
        stats["skipped"] = "所有科目都没有归组"
        return {"leads": [], "stats": stats}

    d_i = np.array([degree.get(s, 0) for s in left], dtype=float)
    d_j = np.array([degree.get(s, 0) for s in right], dtype=float)
    sh_i = n_edge / np.maximum(d_i, 1)
    sh_j = n_edge / np.maximum(d_j, 1)
    risk = np.array([RISK[GROUP[a]][GROUP[b]] for a, b in zip(left, right)])
    # 形态分：这条边"多像寄生"，与 R 无关，落在 [0,1]
    form = np.abs(sh_i - sh_j) * (n_edge / (n_edge + SMOOTH_K))
    score = risk * form

    frame = pd.DataFrame({"a": left, "b": right, "n": n_edge.astype(int),
                          "ga": [GROUP[a] for a in left], "gb": [GROUP[b] for b in right],
                          "dis": [degree.get(s, 0) for s in left],
                          "djs": [degree.get(s, 0) for s in right],
                          "shi": sh_i, "shj": sh_j, "risk": risk,
                          "form": form, "score": score})
    # S=0 的边不进候选：两端占比一样（说明它们本来就同一类），没有"谁寄生谁"
    frame = frame[frame["score"] > 0]
    if frame.empty:
        stats["skipped"] = "没有一边寄生另一边的组合"
        return {"leads": [], "stats": stats}
    frame = frame.sort_values(["score", "n"], ascending=False).head(TOP_EDGES)

    # 折叠：主角 = 占比高的那一端。同一批凭证会同时撞上几个科目/几个组，
    # 不折叠的话「营业外收入」一件事会被报成四五条。
    leads: List[Dict[str, Any]] = []
    for host, block in frame.groupby(
            frame.apply(lambda r: r["a"] if r["shi"] >= r["shj"] else r["b"], axis=1),
            sort=False):
        block = block.sort_values("score", ascending=False)
        first = block.iloc[0]
        host_share = max(first["shi"], first["shj"])
        host_group = GROUP.get(host, "")
        peers = []
        for row in block.itertuples(index=False):
            peer = row.b if row.a == host else row.a
            if peer == host:
                continue
            peers.append((peer, int(row.n), GROUP.get(peer, ""), float(row.score)))
        peers.sort(key=lambda x: -x[3])
        # 主线索引取的对方组：折叠组里得分最高那条的另一端
        main_group = peers[0][2] if peers else ""
        # 分档看"形态分"，不看 S 的绝对值：S = R × 形态，而后两项都 ≤1，所以 S < R。
        # 按 S 切 1.5 / 0.5，等于让 R 一个人决定谁能进"高"——R=1.0 的边（销售用了
        # 应付账款那类）永远进不去。分档只看"多像寄生"，R 只做"够不够格"的门槛。
        top_form = float(first["form"])
        top_risk = float(first["risk"])
        priority = ("高" if (top_risk >= 1.0 and top_form >= 0.5)
                    else "中" if (top_risk >= 1.0 and top_form >= 0.3) else "低")

        # 凭证：含主角、且至少含一个对方科目（"它跑到别人地盘上"的那些）
        host_vids = set(work.loc[work["subject"] == host, "vid"])
        vids: set = set()
        for peer, _n, _g, _sc in peers:
            vids |= host_vids & set(work.loc[work["subject"] == peer, "vid"])
        vids = sorted(vids)

        peer_text = "、".join(f"{p} {n} 张（{g}）" for p, n, g, _sc in peers[:6])
        host_degree = int(degree.get(host, 0))
        evidence = (
            f"这个科目在矩阵里 {host_degree} 张凭证，其中 {round(host_share * host_degree)} 张"
            f"（{host_share:.0%}）跟别的组一起出现：{peer_text}。"
            + (f"归组「{host_group}」，但它在自己组里的凭证只占 {1 - host_share:.0%}。"
               if host_share >= 0.5 else ""))

        leads.append(lead_mod.lead(
            layer=LAYER, kind=lead_mod.KIND_PAIR,
            subject=f"{host} · 混进{main_group}" if main_group else f"{host} · 跨组",
            vouchers=vids, count=len(vids), amount=0.0, priority=priority,
            evidence=evidence, scope=[host]))

    stats["edges_scored"] = int(len(frame))
    stats["unmapped"] = unmapped
    if unmapped:
        stats["note"] = f"{len(unmapped)} 个科目未归组，不参与判定"
    return {"leads": leads, "stats": stats}
