"""科目连接图谱：从若干个根科目出发，逐层展开「这个科目的对方是谁」。

这一层不判异常，只回答**账里的科目是怎么连起来的**。它和科目对矩阵的分工：

| | 科目对矩阵（3.3） | 连接图谱（2.5） |
|---|---|---|
| 看什么 | 一条边稀不稀有 | 钱从根出发，一层层流到哪 |
| 有没有阈值 | 有（σ_row / σ_col / 笔数） | **没有**，只有「清晰度」 |
| 产出 | 线索 | 画像 |

规则（清晰度 + 中转指向）：

- 清晰科目（货币资金、存货、固定资产、税费、借款、权益）和损益 → 停；
- 收钱指向的往来（应收、预收、合同资产/负债）在「追来源」时顺向，在「追去向」时逆向；
- 花钱指向的往来（应付、预付）反过来；
- 其他应收/应付两头都可能，两个方向都继续；
- 当前路径走过的科目 → 截断标环。

四种模式，因为「沿借方」只对资金科目成立：

- `earn`   银行借方起，一路沿借方：这笔钱从谁那儿来；
- `spend`  银行贷方起，一路沿贷方：这笔钱最后落到谁身上；
- `source` 非资金科目追来源（如主营业务成本借方）：往来走向「它形成的那一侧」；
- `sink`   非资金科目追去向（如主营业务收入贷方）：往来走向「它被兑现的那一侧」。

另有一棵不走「沿借贷」的树——**利润从哪里来**：从期末结转凭证的「本年利润」出发，
贷方对方是转入的收入（正）、借方对方是转出的成本费用（负），第二层再回到普通凭证
看这些损益科目的对方是谁。它回答的是"这一年赚的钱和花的钱分别从哪来"，与资金流向
那三棵是两种问题。

金额一律不出：只给「这一站在上一层构成里占多少」。两个原因——折算金额是估计不是归属，
而且树上同一科目会在多条路径出现，金额相加会翻倍。

「逆向」只在 earn/spend 判。换成主营业务成本当根，应付账款出现在成本链上是正常挂账，
不是方向冲突。
"""
from __future__ import annotations

from collections import defaultdict, deque
from typing import Any, Dict, List, Optional, Tuple

import pandas as pd

# ── 清晰度 + 中转指向 ──────────────────────────────────────────────────────
IN = {"应收账款", "应收票据", "应收股利", "应收利息", "预收账款", "合同资产", "合同负债"}
OUT = {"应付账款", "应付票据", "应付账款暂估", "应付暂估款", "预付账款", "应付利息"}
BOTH = {"其他应收款", "其他应付款"}

# 根科目 → (模式, 标题)。顺序就是报告里的顺序。
ROOTS: List[Tuple[str, str, str]] = [
    ("银行存款", "earn", "钱从哪来"),
    ("银行存款", "spend", "钱到哪去"),
    ("主营业务收入", "sink", "收入最后变成了什么"),
]
ROOT_SIDE = {"earn": "debit", "spend": "credit", "source": "debit", "sink": "credit"}

# 期末结转的落点。利润树从它出发：贷方是转入的收入（正），借方是转入的成本费用（负）
PROFIT = "本年利润"
PROFIT_TITLE = "利润从哪里来"
# 每个损益科目下最多列多少个对方科目：一页放得下，也不会把树撑成一张网
PROFIT_KIDS = 6
# 一级最多列几个损益科目（C 账有 14 个，全铺开一屏放不下）
PROFIT_ROOTS = 12

RARE_SHARE = 0.01       # 一层里占比小于它的并成「其余 N 个」
MAX_DEPTH = 4
MAX_NODES = 90


def label(subject: str) -> str:
    name = str(subject).strip()
    if name in IN:
        return "in"
    if name in OUT:
        return "out"
    if name in BOTH:
        return "both"
    return "clear"


def _next_side(mode: str, kind: str) -> str:
    if mode == "earn":
        return "debit"
    if mode == "spend":
        return "credit"
    if mode == "source":
        return "debit" if kind in ("in", "both") else "credit"
    return "credit" if kind in ("in", "both") else "debit"


def _frame(rows: pd.DataFrame, mapping: Dict[str, str]) -> pd.DataFrame:
    """行表 → 三列（本科目 / 对方科目 / 借贷）。"""
    subject = mapping.get("subject") or "一级科目"
    other = mapping.get("other") or "对方科目-一级"
    debit = mapping.get("debit") or "借方金额"
    credit = mapping.get("credit") or "贷方金额"
    return pd.DataFrame({
        "subject": rows[subject].astype(str).str.strip(),
        "other": rows[other].astype(str).str.strip(),
        "debit": pd.to_numeric(rows[debit], errors="coerce").fillna(0.0),
        "credit": pd.to_numeric(rows[credit], errors="coerce").fillna(0.0),
    })


def _children(frame: pd.DataFrame, name: str, side: str,
              cache: Optional[Dict[Tuple[str, str], List[Tuple[str, float]]]] = None
              ) -> List[Tuple[str, float]]:
    """这个科目在一侧（借/贷）的对方科目，按占比降序。小于 1% 的并成「其余 N 个」。"""
    key = (name, side)
    if cache is not None and key in cache:
        return cache[key]
    column = "debit" if side == "debit" else "credit"
    block = frame[(frame["subject"] == name) & (frame[column] != 0)
                  & (frame["other"] != PROFIT) & (frame["other"] != name)]
    if block.empty:
        if cache is not None:
            cache[key] = []
        return []
    grouped = block.groupby("other")[column].sum()
    grouped = grouped[grouped > 0].sort_values(ascending=False)
    total = float(grouped.sum())
    if total <= 0:
        if cache is not None:
            cache[key] = []
        return []
    kept, small = [], 0.0
    for other, value in grouped.items():
        share = float(value) / total
        if share >= RARE_SHARE:
            kept.append((str(other), share))
        else:
            small += share
    if small > 0:
        kept.append((f"其余 {len(grouped) - len(kept)} 个", small))
    if cache is not None:
        cache[key] = kept
    return kept


def _expand(frame: pd.DataFrame, root: str, mode: str) -> List[Dict[str, Any]]:
    """返回扁平节点表（parent 是下标，-1 表示根）。"""
    cache: Dict[Tuple[str, str], List[Tuple[str, float]]] = {}

    def children(name: str, side: str) -> List[Tuple[str, float]]:
        return _children(frame, name, side, cache)

    nodes: List[Dict[str, Any]] = [{
        "name": root, "depth": 0, "share": 1.0, "flag": "root", "parent": -1,
    }]
    queue = deque([(0, (root,), ROOT_SIDE[mode])])
    opened = {root}

    while queue and len(nodes) < MAX_NODES:
        index, path, side = queue.popleft()
        parent = nodes[index]
        if parent["depth"] >= MAX_DEPTH:
            continue
        for other, share in children(parent["name"], side):
            child = {"name": other, "depth": parent["depth"] + 1,
                     "share": round(share, 6), "flag": "open", "parent": index}
            nodes.append(child)
            if other.startswith("其余"):
                child["flag"] = "sum"
                continue
            if other in path:
                child["flag"] = "cycle"
                continue
            kind = label(other)
            if kind == "clear":
                child["flag"] = "stop"
                continue
            if mode in ("earn", "spend"):
                bad = (mode == "earn" and kind == "out") or (mode == "spend" and kind == "in")
                if bad:
                    child["flag"] = "rev"
                    continue
                follow = side
            else:
                follow = _next_side(mode, kind)
            if other in opened:
                child["flag"] = "again"
                continue
            opened.add(other)
            queue.append((len(nodes) - 1, path + (other,), follow))
    return _dfs(nodes)


def _dfs(nodes: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """BFS 建出来的表按先序重排：父节点后面紧跟它的子树，报告才好按顺序画。"""
    kids: Dict[int, List[int]] = {i: [] for i in range(len(nodes))}
    for index, node in enumerate(nodes[1:], start=1):
        kids[node["parent"]].append(index)

    ordered: List[Dict[str, Any]] = []

    def walk(index: int, parent: int) -> None:
        slot = len(ordered)
        node = dict(nodes[index])
        node["parent"] = parent
        ordered.append(node)
        for child in kids[index]:
            walk(child, slot)

    walk(0, -1)
    return ordered


def _profit_tree(raw: Optional[pd.DataFrame],
                 contra: Optional[pd.DataFrame],
                 bucket_of: Optional[Dict[str, str]] = None) -> Optional[Dict[str, Any]]:
    """利润从哪里来：期间损益结转凭证里，每个损益科目转了多少，再展开一层。

    **不看"本年利润的对方科目"**：这类凭证的写法是「借 收入 / 贷 成本费用 + 贷
    本年利润」，成本费用不是本年利润的对方科目，而是与它并列的贷方。所以直接按
    凭证里每个损益科目的净额算：借方为正（收入类转出），贷方为负（成本费用转出），
    `Σ 净额 = 本年利润贷方 − 借方`，可以自校验。

    只取业务活动为「期末结转」的凭证：本年利润还出现在「本年利润→利润分配」那类
    凭证里，混进来会把应收账款、利润分配当成损益科目。

    第二层回到普通凭证：这个收入靠什么确认（应收账款 / 银行存款）、这笔成本从哪个
    科目结转过来（库存商品）、这笔费用付给了谁（应付职工薪酬 / 银行存款）。那层靠
    「对方科目分析」的行表，没接上游的账只有第一层。
    """
    if raw is None or raw.empty:
        return None
    block = pd.DataFrame({
        "vid": raw["vid"].astype(str),
        "subject": raw["subject"].astype(str).str.strip(),
        "debit": pd.to_numeric(raw["debit"], errors="coerce").fillna(0.0),
        "credit": pd.to_numeric(raw["credit"], errors="coerce").fillna(0.0),
    })
    if bucket_of:
        close_vids = {str(vid).strip() for vid, act in bucket_of.items()
                      if str(act or "").strip() == "期末结转"}
    else:
        close_vids = set(block.loc[block["subject"] == PROFIT, "vid"])
    if not close_vids:
        return None

    layer: Dict[str, float] = defaultdict(float)
    for _vid, group in block[block["vid"].isin(close_vids)].groupby("vid", sort=False):
        rest = group[group["subject"] != PROFIT]
        if rest.empty:
            continue
        sums = rest.groupby("subject").agg(d=("debit", "sum"), c=("credit", "sum"))
        for name, row in sums.iterrows():
            value = float(row["d"]) - float(row["c"])
            if abs(value) > 0.005:
                layer[str(name)] += value

    total = sum(abs(value) for value in layer.values())
    if total <= 0:
        return None

    nodes: List[Dict[str, Any]] = [{
        "name": PROFIT, "depth": 0, "share": 1.0, "flag": "root", "parent": -1,
    }]
    # 收入在前、成本费用在后：同一棵树里先读"赚的"，再读"花的"
    ranked = sorted(layer.items(), key=lambda kv: (kv[1] < 0, -abs(kv[1])))[:PROFIT_ROOTS]
    for name, amount in ranked:
        index = len(nodes)
        nodes.append({
            "name": name, "depth": 1, "share": round(amount / total, 6),
            "flag": "open" if amount > 0 else "neg", "parent": 0,
        })
        if contra is None or abs(amount) / total < 0.01:
            # 占比 1% 以下的损益科目不展开：它的对方科目基本只有一条，
            # 展开只会把树撑长，不增加信息
            continue
        side = "credit" if amount > 0 else "debit"
        for other, share in _children(contra, name, side)[:PROFIT_KIDS]:
            nodes.append({
                "name": other, "depth": 2, "share": round(share, 6),
                "flag": "stop", "parent": index,
            })
    if len(nodes) <= 1:
        return None
    return {"root": PROFIT, "mode": "profit", "title": PROFIT_TITLE, "nodes": nodes}


def detect(rows: Optional[pd.DataFrame], mapping: Dict[str, str],
           raw: Optional[pd.DataFrame] = None,
           bucket_of: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    """三棵资金/收入树 + 利润树 + 逆向清单。没有行表就只剩利润树的第一层。"""
    empty = {"trees": [], "reversals": [], "stats": {"trees": 0, "nodes": 0}}
    contra = None if rows is None or rows.empty else _frame(rows, mapping)

    trees, reversals = [], []
    for root, mode, title in ROOTS:
        if contra is None or root not in set(contra["subject"]):
            continue
        nodes = _expand(contra, root, mode)
        if len(nodes) <= 1:
            continue
        trees.append({"root": root, "mode": mode, "title": title, "nodes": nodes})
        for node in nodes:
            if node["flag"] == "rev":
                reversals.append({"tree": title, "node": node["name"],
                                  "share": node["share"]})

    profit = _profit_tree(raw, contra, bucket_of)
    if profit:
        trees.append(profit)

    if not trees:
        return {"leads": [], **empty}

    _layout(trees)
    stats = {
        "count": len(trees),
        "nodes": sum(len(t["nodes"]) - 1 for t in trees),
        "reversals": len(reversals),
        "trees": trees,
        "labels": {"in": sorted(IN), "out": sorted(OUT), "both": sorted(BOTH)},
    }
    leads = []
    return {"leads": leads, "trees": trees, "reversals": reversals, "stats": stats}


GAP_X = 150.0
GAP_Y = 40.0


def _layout(trees: List[Dict[str, Any]]) -> None:
    """叶子占槽、内部节点取子节点中点。坐标直接写回节点，报告只负责画。"""
    for tree in trees:
        nodes = tree["nodes"]
        for node in nodes:
            # 12.6px/字 + 56（左内距 11、百分比位 30、右内距 15）：
            # 字号从 11.5 涨到 12.5 后，原来按 11.8 算的宽度会让"…61%"两个数字贴到框上
            node["w"] = max(78.0, 12.6 * len(node["name"]) + 56.0)
        kids: Dict[int, List[int]] = {i: [] for i in range(len(nodes))}
        for index, node in enumerate(nodes[1:], start=1):
            kids[node["parent"]].append(index)

        def place(index: int, top: float) -> float:
            node = nodes[index]
            node["x"] = 12 + node["depth"] * GAP_X
            if not kids[index]:
                node["y"] = top + GAP_Y / 2
                return top + GAP_Y
            cursor = top
            for child in kids[index]:
                cursor = place(child, cursor)
            node["y"] = (nodes[kids[index][0]]["y"] + nodes[kids[index][-1]]["y"]) / 2
            return cursor

        height = place(0, 8.0)
        tree["width"] = 24 + max(n["depth"] for n in nodes) * GAP_X + max(n["w"] for n in nodes)
        tree["height"] = height + 8
