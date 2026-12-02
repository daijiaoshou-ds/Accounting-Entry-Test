# -*- coding: utf-8 -*-
"""个体层的第二块：科目组合异常（科目 × 科目 的连接矩阵）。

逐笔看凭证看不出"这两个科目不该一起出现"——一笔装修费挂其他应付款，单看很正常。
**整本账的连接**才看得出来：营业外收入一年登台 16 次，没有一次跟其他非经常科目同现，
16 次全部落在采购发票里。

## 矩阵怎么建

只做一件事：数**同一张凭证里同时出现了哪些科目**。

- 行和列都是全部一级科目（结转损益、汇兑损益的凭证先剔掉）。
- 格子里是**凭证数**：有多少张凭证里同时出现了 a 和 b。
- 一张凭证内先对科目去重——同一科目在这张凭证里出现三行，只算碰过一次。
- 对角线是**自环**：同一张凭证里这个科目出现了不止一次。

三条"不做"是有意的：

1. **不建边**。旧版给每行造一个"本科目→对方科目"的有向记录，再按凭证合并、去重、
   正负抵消。同一笔会被两端各写一遍，于是要额外做去重；红字一来方向还会翻。直接数
   "凭证里同时出现谁和谁"，一张凭证只走一遍，没有重复，也不需要去重。
2. **红字不翻方向**。红字只是金额为负，不改"这两个科目在这张凭证里碰过面"这件事。
3. **不记金额**。矩阵回答"连没连、连了几次"，不回答"连了多少钱"。金额是另一把尺子
   （重要性水平），混进来会让"1 张大额"和"5 张小额"没法比。

**对称**：a 与 b 同现等价于 b 与 a 同现，`M[a][b] == M[b][a]`，只算上三角，另一半照抄。

## 怎么判：分组 + 组对风险 + 占比

**一、分组。**每个科目归到一个业务循环，九组：采购 / 存货 / 生产 / 销售 / 费用 /
资产 / 筹资 / 非经常 / 管道。**管道**是钱和税（银行存款、库存现金、应交税费）——它们
跟谁都连，单独一类才不会到处误报。

**二、组对风险。**一张 9×9 的表，说清"哪种组对出现算正常"：同组 0；管道跟经营活动
0.1（收付款、计缴税都是日常）；采购↔销售 1.0；经营↔非经常 3.0。这张表取代了旧版的
"人工坐标"——不给每个科目一个数字（"采购是 1 还是 1.5"永远争不出答案），而是给每对
循环一个风险等级，每个数都能说出理由（见 `_RISK_PAIRS`）。

**三、判据看占比，不看次数。**这是踩了两轮坑才定下来的：

    占比 = 该科目跑到对方组的凭证数 ÷ 该科目的全部凭证数

占比过半，说明**这个科目有多半的时候不住在自己该待的业务里**。营业外收入 16 张凭证
全在采购发票里（100%），它在冒充采购科目；而应付账款偶尔混进营业外凭证只占 1.3%，
它仍然是采购科目，不该报。

这是按次数排了两轮都失败之后才定下来的：次数会让高频正常边一直霸榜（应付账款—应交
税费 551 张永远第一），占比不会。它同时自带"按科目聚合"——一条线索就是一整批凭证，
不会同一件事被拆成五六条边。

三道门槛：组对风险 ≥1.5、张数 ≥5、占比 ≥50%。排序用 `风险 × ln(1+张数)`。

**与「科目与业务活动不匹配」的分工**：那一层找"科目偶尔出现在不该出现的业务活动里"
（销售业务用了应付账款 41 张，占应付账款全账 3.5%），这一层找"科目整个跑错了组"
（营业外收入 100% 不在非经常）。前者看业务活动的分布，后者看科目自己的重心。
"""
from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

from . import leads as lead_mod

LAYER = "个体层"

# ── 九个业务循环：科目 → 组 ─────────────────────────────────────────────────
# 一个科目只归一组。归错了会自己暴露：跑一遍看"占比"，哪些科目的占比高得离谱，就是
# 分组拍错了（序时账2 里预付账款 77% 的凭证落在费用组——它本来就是费用科目）。
GROUPS: Tuple[str, ...] = ("采购", "存货", "生产", "销售", "费用", "资产", "筹资", "非经常", "管道")

GROUP: Dict[str, str] = {
    # 管道：钱和税，跟谁都能连
    "银行存款": "管道", "库存现金": "管道", "其他货币资金": "管道", "应交税费": "管道",
    # 采购：对外的钱和票
    "应付账款": "采购", "应付票据": "采购", "应付账款暂估": "采购",
    "应付暂估款": "采购", "预付账款": "采购", "材料采购过渡": "采购",
    # 存货：东西本身（含在制品与已发货未确认收入）
    "原材料": "存货", "周转材料": "存货", "委托加工物资": "存货",
    "半成品": "存货", "产成品": "存货", "库存商品": "存货", "发出商品": "存货",
    # 生产：人工与制造费用。折旧是资产的备抵，按经济性质归资产，不按"计入哪个费用"分
    "制造费用": "生产", "应付职工薪酬": "生产", "生产成本": "生产",
    # 销售
    "主营业务收入": "销售", "应收账款": "销售", "应收票据": "销售",
    "主营业务成本": "销售", "销售费用": "销售", "税金及附加": "销售", "预收账款": "销售",
    # 费用：期间费用与往来
    "管理费用": "费用", "研发费用": "费用", "财务费用": "费用",
    "其他应付款": "费用", "其他应付款暂估": "费用", "其他应收款": "费用",
    "其他业务收入": "费用", "其他业务支出": "费用", "应收利息": "费用", "应收股利": "费用",
    # 资产：长期资产、减值、投资
    "固定资产": "资产", "在建工程": "资产", "累计摊销": "资产", "长期应收款": "资产",
    "固定资产清理": "资产", "存货跌价准备": "资产", "资产减值损失": "资产",
    "交易性金融资产": "资产", "长期待摊费用": "资产", "递延所得税资产": "资产",
    "待处理财产损溢": "资产", "公允价值变动损益": "资产",
    "累计折旧": "资产", "使用权资产折旧": "资产", "使用权资产累计折旧": "资产",
    # 筹资
    "短期借款": "筹资", "长期应付款": "筹资", "应付利息": "筹资", "预计负债": "筹资",
    "租赁负债": "筹资", "资本公积": "筹资", "股本": "筹资", "库存股": "筹资", "递延收益": "筹资",
    # 非经常：营业外与投资收益
    "营业外收入": "非经常", "营业外支出": "非经常", "其他收益": "非经常",
    "投资收益": "非经常", "本年利润": "非经常",
}

# ── 组对风险：哪种跨组算正常 ───────────────────────────────────────────────
# 每条都带理由。改一个数要能说清为什么，否则就是在拟合结果。
_RISK_PAIRS: Tuple[Tuple[str, str, float, str], ...] = (
    ("管道", "采购", 0.1, "付货款：钱和货的交换"),
    ("管道", "存货", 0.1, "直接收款发货、直接付款买料"),
    ("管道", "生产", 0.1, "发工资、付折旧性支出"),
    ("管道", "销售", 0.1, "收货款、缴税"),
    ("管道", "费用", 0.1, "付费用、报销"),
    ("管道", "资产", 0.1, "买设备、收处置款"),
    ("管道", "筹资", 0.1, "借款到账、还款、分红"),
    ("管道", "非经常", 1.0, "钱直接进出营业外：罚款、捐赠、赞助"),
    ("采购", "存货", 0.2, "进料入库"),
    ("存货", "生产", 0.1, "生产领料、完工入库"),
    ("存货", "销售", 0.1, "结转销售成本"),
    ("生产", "销售", 0.2, "产成品转销售"),
    ("采购", "生产", 0.5, "采购直接进生产成本（委外加工）"),
    ("采购", "销售", 1.0, "销售业务里出现采购科目（应付账款、预付）"),
    ("采购", "费用", 0.3, "预付的广告费、服务费转销"),
    ("存货", "费用", 0.6, "研发领料、样品领用"),
    ("销售", "费用", 0.6, "销售费用与收入同张凭证"),
    # 生产 ↔ 费用 记 0：工资、折旧在制造费用与管理费用之间分摊，是本账最常见的动作
    ("采购", "资产", 0.3, "买设备挂应付账款"),
    ("存货", "资产", 0.3, "存货跌价、工程领料"),
    ("生产", "资产", 0.3, "在建工程分摊人工"),
    ("销售", "资产", 0.3, "处置资产同时确认收入"),
    ("费用", "资产", 0.3, "折旧摊销计入期间费用"),
    ("采购", "筹资", 1.5, "采购业务里出现借款、利息"),
    ("存货", "筹资", 1.5, "存货里出现借款费用（资本化）"),
    ("生产", "筹资", 1.5, "生产成本里出现利息、租赁负债"),
    ("销售", "筹资", 1.5, "销售业务里出现借款、资本公积"),
    ("费用", "筹资", 0.0, "计提利息就是 借财务费用 贷应付利息"),
    ("采购", "非经常", 3.0, "采购发票里冒出营业外收支"),
    ("存货", "非经常", 3.0, "存货凭证里冒出营业外收支"),
    ("生产", "非经常", 3.0, "生产凭证里冒出营业外收支"),
    ("销售", "非经常", 3.0, "销售凭证里冒出营业外收支"),
    ("费用", "非经常", 3.0, "期间费用里冒出营业外收支"),
    ("资产", "非经常", 0.5, "报废、处置：原值、折旧、清理一起走"),
    ("筹资", "非经常", 0.5, "债务重组、捐赠"),
    ("资产", "筹资", 0.5, "融资租入、借款买设备"),
)

RISK: Dict[str, Dict[str, float]] = {a: {b: 0.0 for b in GROUPS} for a in GROUPS}
for _a, _b, _w, _why in _RISK_PAIRS:
    RISK[_a][_b] = _w
    RISK[_b][_a] = _w
del _a, _b, _w, _why

# 组对风险下限：低于它的组对不进线索（管道↔经营 0.1、同组 0 都在这里被挡）
MIN_RISK = 1.5
# 至少这么多张凭证才谈得上"这个科目常去那个组"
MIN_VOUCHERS = 5
# 该科目有多大比例的凭证跑到了对方组。过半才谈得上"这个科目不住在自己组里"；
# 应付账款偶尔混进营业外凭证只占 1.3%，它是采购科目，不该报。
OUT_SHARE = 0.50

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


def detect(matrix: Optional[pd.DataFrame],
           rows: Optional[pd.DataFrame] = None,
           mapping: Optional[Dict[str, str]] = None,
           side: Optional[pd.DataFrame] = None) -> Dict[str, Any]:
    """连接矩阵 → 科目组合异常的线索；顺带把画像 2.4 的**科目流向矩阵**算出来。

    两张表没有关系，别混：

    · **连接矩阵**（`matrix`）服务于"科目组合异常"：无向、按凭证数、不记金额；
    · **流向矩阵**（`_grid`）服务于画像 2.4：有向、按金额，回答"钱从哪个科目流到
      哪个科目"，是给人看这份账长什么样的，不参与任何判定。

    判定需要**凭证级**的信息（"这张凭证里有哪些组"），所以必须给 `rows`；只给矩阵
    只能算出分布统计，出不了线索。
    """
    grid = _grid(rows, mapping or {}) if rows is not None else {}
    work = _voucher_side(side if side is not None else rows, mapping or {})

    if matrix is None or matrix.empty:
        stats: Dict[str, Any] = {"subjects": 0, "cells": 0, "connections": 0}
        if grid:
            stats["grid"] = grid
        return {"leads": [], "stats": stats}

    values = matrix.to_numpy()
    cells = int((values > 0).sum())
    off = int(cells - len(matrix.index))
    column_total = matrix.sum(axis=0)
    share = column_share(matrix)
    peak = share.max(axis=0)

    stats: Dict[str, Any] = {
        "subjects": int(len(matrix.index)),
        "cells": cells,
        "off_diagonal": off,
        "density": round(off / max(len(matrix.index) * (len(matrix.index) - 1), 1), 3),
        "connections": int(values.sum()),
        "column_total": int(column_total.sum()),
        "peak": {name: round(float(peak[name]), 3) for name in matrix.index[:10]},
        "top": [[name, f"{int(column_total[name]):,}", f"{peak[name]:.0%}"]
                for name in matrix.index[:12]],
        "groups": dict(sorted({g: sum(1 for n in matrix.index if GROUP.get(n) == g)
                               for g in GROUPS}.items(), key=lambda kv: -kv[1])),
    }
    if grid:
        stats["grid"] = grid

    if work is None or work.empty:
        stats["skipped"] = "没有凭证级明细，只出统计不出线索"
        return {"leads": [], "stats": stats}

    # ── 1. 每张凭证涉及哪些组 ────────────────────────────────────────────
    work = work.assign(group=[GROUP.get(s) for s in work["subject"]])
    unmapped = _unmapped(work["subject"])
    work = work.dropna(subset=["group"])
    if work.empty:
        stats["skipped"] = "所有科目都没有归组"
        return {"leads": [], "stats": stats}

    groups_of = work.groupby("vid")["group"].apply(frozenset)
    total = work.groupby("subject")["vid"].nunique()

    # ── 2. 科目 s、它的组 g、对方组 o：一张凭证只算一次 ──────────────────
    pairs: List[Tuple[str, str, str]] = []
    for vid, present in groups_of.items():
        if len(present) < 2:
            continue                     # 只有一组参与，谈不上跨组
        for own in present:
            for other in present - {own}:
                pairs.append((str(vid), own, other))
    if not pairs:
        stats["skipped"] = "所有凭证都只涉及一个组"
        return {"leads": [], "stats": stats}

    frame = pd.DataFrame(pairs, columns=["vid", "group", "other"])
    # 挂回具体科目：这张凭证里属于该组的科目
    frame = frame.merge(work[["vid", "subject", "group"]], on=["vid", "group"], how="inner")
    hits = (frame.groupby(["subject", "group", "other"])["vid"]
            .nunique().rename("vouchers").reset_index())
    # 凭证清单：交付时按凭证分发，只给统计量等于没交
    vids_of: Dict[Tuple[str, str, str], List[str]] = {}
    for r in frame.itertuples(index=False):
        vids_of.setdefault((r.subject, r.group, r.other), []).append(str(r.vid))

    # ── 3. 该科目有多大比例的凭证跑到了对方组 ────────────────────────────
    hits["total"] = [int(total.get(x, 0)) for x in hits["subject"]]
    hits["share"] = hits["vouchers"] / hits["total"].replace(0, 1)
    hits["risk"] = [RISK[a][b] for a, b in zip(hits["group"], hits["other"])]
    hits["score"] = hits["risk"] * np.log1p(hits["vouchers"])

    kept = hits[(hits["risk"] >= MIN_RISK) & (hits["vouchers"] >= MIN_VOUCHERS)
                & (hits["share"] >= OUT_SHARE)].sort_values(
                    ["score", "vouchers"], ascending=False)

    # ── 4. 出一个科目只留最重的那一条（同一批凭证会同时撞上几个组）──────────
    leads: List[Dict[str, Any]] = []
    seen: set = set()
    for row in kept.itertuples(index=False):
        if row.subject in seen:
            continue
        seen.add(row.subject)
        group, other = str(row.group), str(row.other)
        same = [n for n in GROUP if GROUP[n] == other and n != row.subject]
        evidence = (
            f"这个科目全年 {int(row.total)} 张凭证，有 {int(row.vouchers)} 张"
            f"（{row.share:.0%}）跟「{other}」一起出现，只有 {int(row.total) - int(row.vouchers)} 张"
            f"单独落在「{group}」。"
            + (f"「{other}」是：" + "、".join(same[:6]) + "。" if same else ""))
        vids = sorted(set(vids_of.get((row.subject, group, other), [])))
        leads.append(lead_mod.lead(
            layer=LAYER, kind=lead_mod.KIND_PAIR,
            subject=f"{row.subject} · 混进{other}",
            vouchers=vids, count=len(vids), amount=0.0,
            priority="高" if row.risk >= 3.0 else "中",
            evidence=evidence))

    stats["judged"] = "占比 ≥{:.0%}、风险 ≥{:.1f}、张数 ≥{}".format(OUT_SHARE, MIN_RISK, MIN_VOUCHERS)
    stats["unmapped"] = unmapped
    stats["risk_table"] = {a: {b: v for b, v in RISK[a].items() if v > 0} for a in GROUPS}
    if unmapped:
        stats["note"] = f"{len(unmapped)} 个科目未归组，不参与判定"
    return {"leads": leads, "stats": stats}
