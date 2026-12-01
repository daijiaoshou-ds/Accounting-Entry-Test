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
- `source` 非资金科目追来源（如在建工程借方）：往来走向「它形成的那一侧」；
- `sink`   非资金科目追去向（如主营业务收入贷方）：往来走向「它被兑现的那一侧」。

金额一律不出：只给「这一站在上一层构成里占多少」。两个原因——折算金额是估计不是归属，
而且树上同一科目会在多条路径出现，金额相加会翻倍。

「逆向」只在 earn/spend 判。换成在建工程当根，应付账款出现在工程链上是正常挂账，
不是方向冲突。
"""
from __future__ import annotations

from collections import deque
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
    ("在建工程", "source", "工程款是从哪挂出来的"),
]
ROOT_SIDE = {"earn": "debit", "spend": "credit", "source": "debit", "sink": "credit"}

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


def _expand(frame: pd.DataFrame, root: str, mode: str) -> List[Dict[str, Any]]:
    """返回扁平节点表（parent 是下标，-1 表示根）。"""
    cache: Dict[Tuple[str, str], List[Tuple[str, float]]] = {}

    def children(name: str, side: str) -> List[Tuple[str, float]]:
        key = (name, side)
        if key in cache:
            return cache[key]
        column = "debit" if side == "debit" else "credit"
        block = frame[(frame["subject"] == name) & (frame[column] != 0)
                      & (frame["other"] != "本年利润") & (frame["other"] != name)]
        if block.empty:
            cache[key] = []
            return cache[key]
        grouped = block.groupby("other")[column].sum()
        grouped = grouped[grouped > 0].sort_values(ascending=False)
        total = float(grouped.sum())
        if total <= 0:
            cache[key] = []
            return cache[key]
        kept, small = [], 0.0
        for other, value in grouped.items():
            share = float(value) / total
            if share >= RARE_SHARE:
                kept.append((str(other), share))
            else:
                small += share
        if small > 0:
            kept.append((f"其余 {len(grouped) - len(kept)} 个", small))
        cache[key] = kept
        return kept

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


def detect(rows: Optional[pd.DataFrame], mapping: Dict[str, str]) -> Dict[str, Any]:
    """四棵树 + 逆向清单。没有行表就返回空（这一层跳过）。"""
    empty = {"trees": [], "reversals": [], "stats": {"trees": 0, "nodes": 0}}
    if rows is None or rows.empty:
        return {"leads": [], **empty}

    frame = _frame(rows, mapping)
    trees, reversals = [], []
    for root, mode, title in ROOTS:
        if root not in set(frame["subject"]):
            continue
        nodes = _expand(frame, root, mode)
        if len(nodes) <= 1:
            continue
        trees.append({"root": root, "mode": mode, "title": title, "nodes": nodes})
        for node in nodes:
            if node["flag"] == "rev":
                reversals.append({"tree": title, "node": node["name"],
                                  "share": node["share"]})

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
