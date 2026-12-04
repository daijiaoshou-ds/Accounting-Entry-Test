# -*- coding: utf-8 -*-
"""会计分录测试报告：单文件 HTML 渲染器。

`report_model.build()` 产出模型，本模块只负责排版与交互；口径不在这一层。
产物是自包含的单文件：样式与脚本内联，图是 SVG，不引任何外链。脚本只做
锦上添花（目录高亮、主题、折叠、搜索、排序、核心列开关、凭证抽屉、导出、
打印），禁用后报告照样完整可读。

版式上的几件事：

- 深色优先，可切浅色；左侧目录轨带阅读进度
- 2.4 一张桑基流向图，与矩阵同源同数，可互切
- 03 表默认 13 个核心列，按钮展开全部列；列可排序、可搜索/筛选
- 点 03 表任意一行，按借方 / 贷方两栏还原整张凭证，含合计与借贷平衡检查
- 01 的检查表只给有明确阈值的检查项写「参考区间」，其余「—」
"""


from __future__ import annotations

import html
import json
import math
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import benford as benford_mod

_ASSETS = Path(__file__).with_name("assets")

# 树节点配色：(描边, 填充)。走 CSS 变量而不是写死色值——深色屏、浅色屏、打印三套
# 主题要各给一份，写死的话浅色纸上就是深底深字，一个字也读不出来。
TREE_STYLE = {
    "root":  ("var(--tr-root)", "var(--tr-root-f)"),
    "open":  ("var(--tr-open)", "var(--tr-open-f)"),
    "stop":  ("var(--tr-stop)", "var(--tr-stop-f)"),
    "rev":   ("var(--tr-rev)", "var(--tr-rev-f)"),
    "cycle": ("var(--tr-cycle)", "var(--tr-cycle-f)"),
    "again": ("var(--tr-again)", "var(--tr-again-f)"),
    "sum":   ("var(--tr-sum)", "var(--tr-sum-f)"),
    "neg":   ("var(--tr-neg)", "var(--tr-neg-f)"),
}

# 域的固定配色：全篇一致，读者记住一次就够
_DOMAIN_CLASS = {"经营": "d1", "投资": "d2", "筹资": "d3"}

# 桑基最多画多少条带子 / 多少个节点：再多就是一片糊掉的线
SANKY_LINKS = 34
SANKY_NODES = 9


def _asset(name: str) -> str:
    path = _ASSETS / name
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:  # 静默出一份没样式的报告比报错更糟
        raise FileNotFoundError(
            f"报告版式资源缺失：{path}。发布时 assets/ 必须跟着 features/ 一起走。") from exc


def _rich(text: str) -> str:
    """说明文字允许 **加粗**（只这一种标记），其余一律转义。"""
    escaped = html.escape(str(text or ""))
    escaped = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", escaped)
    return escaped.replace("\n", "<br>")


def _wan(value: Any) -> str:
    try:
        return f"{float(value) / 1e4:,.1f} 万"
    except (TypeError, ValueError):
        return "—"


def _pct(value: Any) -> float:
    try:
        return float(str(value).strip().rstrip("%"))
    except (TypeError, ValueError):
        return 0.0


def _axis(peak: float, target: int = 4) -> Tuple[float, float]:
    """刻度上限与间隔：间隔只落在 1/2/2.5/5 ×10^k 上，刻度才是好念的数。"""
    if peak <= 0:
        return 1.0, 0.25
    raw = peak / target
    magnitude = 10 ** int(math.floor(math.log10(raw)))
    step = magnitude * 10
    for multiple in (1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10):
        if raw <= magnitude * multiple:
            step = magnitude * multiple
            break
    while step * target < peak:
        step += step
    return step * target, step


# ============================================================================
# 图表（SVG，全部用 CSS 变量取色，深浅两套主题自动跟着变）
# ============================================================================

def _svg_months(months: List[Dict[str, Any]]) -> str:
    """月度发生额：柱子看钱，折线看凭证数。借贷每月相等，画的是业务节律。"""
    if not months:
        return ""
    width, height = 1000, 320
    left, right, top, bottom = 70, 60, 44, 52
    plot_w, plot_h = width - left - right, height - top - bottom
    base = height - bottom

    values = [float(m.get("debit") or 0) / 1e4 for m in months]
    counts = [int(m.get("vouchers") or 0) for m in months]
    vmax, vstep = _axis(max(values) or 1.0)
    cmax, cstep = _axis(max(counts) or 1)

    slot = min(92.0, plot_w / len(months))
    x0 = left + (plot_w - slot * len(months)) / 2
    bar_w = min(46.0, slot * 0.46)

    parts: List[str] = [
        f"<svg viewBox='0 0 {width} {height}' role='img' "
        f"aria-label='月度发生额与凭证张数'>",
        "<defs><linearGradient id='mb2' x1='0' y1='0' x2='0' y2='1'>"
        "<stop offset='0%' stop-color='var(--jade2)'/>"
        "<stop offset='100%' stop-color='var(--jade)'/></linearGradient></defs>",
    ]
    ticks = int(round(vmax / vstep))
    for index in range(ticks + 1):
        frac = index / ticks
        y = base - frac * plot_h
        parts.append(f"<line x1='{left}' y1='{y:.1f}' x2='{width - right}' "
                     f"y2='{y:.1f}' stroke='var(--line)' stroke-width='1'/>")
        parts.append(f"<text x='{left - 12}' y='{y + 4:.1f}' font-size='11' "
                     f"fill='var(--ink3)' text-anchor='end'>"
                     f"{vstep * index:,.0f}</text>")
        if cstep * index <= cmax:
            parts.append(f"<text x='{width - right + 12}' y='{y + 4:.1f}' "
                         f"font-size='11' fill='var(--gold)' text-anchor='start'>"
                         f"{cstep * index:,.0f}</text>")

    points = []
    for index, count in enumerate(counts):
        cx = x0 + slot * (index + 0.5)
        cy = base - (count / cmax) * plot_h
        points.append((cx, cy))
    if len(points) > 1:
        parts.append("<path d='M" + " L".join(f"{x:.1f} {y:.1f}" for x, y in points)
                     + "' fill='none' stroke='var(--gold)' stroke-width='1.8' "
                       "opacity='.85'/>")

    for index, value in enumerate(values):
        cx = x0 + slot * (index + 0.5)
        h = (value / vmax) * plot_h
        parts.append(f"<rect x='{cx - bar_w / 2:.1f}' y='{base - h:.1f}' "
                     f"width='{bar_w:.1f}' height='{h:.1f}' rx='4' fill='url(#mb2)'>"
                     f"<title>{html.escape(str(months[index].get('period', '')))}："
                     f"{value:,.0f} 万元 · {counts[index]:,} 张凭证</title></rect>")
        parts.append(f"<text x='{cx:.1f}' y='{base + 19:.1f}' font-size='11.5' "
                     f"fill='var(--ink3)' text-anchor='middle'>"
                     f"{html.escape(str(months[index].get('period', ''))[5:])}</text>")
    for cx, cy in points:
        parts.append(f"<circle cx='{cx:.1f}' cy='{cy:.1f}' r='3.2' "
                     f"fill='var(--bg)' stroke='var(--gold)' stroke-width='1.8'/>")

    # 图例
    ly = height - 12
    parts.append(f"<rect x='{left}' y='{ly - 9}' width='10' height='10' rx='2.5' "
                 f"fill='url(#mb2)'/>")
    parts.append(f"<text x='{left + 16}' y='{ly}' font-size='11.5' "
                 f"fill='var(--ink3)'>借方发生额（万元，左轴）</text>")
    parts.append(f"<circle cx='{left + 190}' cy='{ly - 4}' r='3.2' fill='var(--bg)' "
                 f"stroke='var(--gold)' stroke-width='1.8'/>")
    parts.append(f"<text x='{left + 200}' y='{ly}' font-size='11.5' "
                 f"fill='var(--ink3)'>凭证张数（右轴）</text>")
    parts.append("</svg>")
    return "".join(parts)


def _svg_benford(title: str, obs: Dict[int, int], expect: Dict[int, float],
                 digits: Sequence[int], note: str = "") -> str:
    """首位数字分布：每个数字两根柱（期望 / 实际），高度都是占比。"""
    width, height = 470, 292
    left, right, top, bottom = 52, 16, 46, 52
    plot_h = height - top - bottom
    baseline = height - bottom
    total = sum(obs.values()) or 1

    values = [obs.get(d, 0) / total for d in digits]
    exps = [expect.get(d, 0.0) for d in digits]
    peak = max(max(values or [0.0]), max(exps or [0.0])) or 0.01
    ystep = 0.05 if peak * 1.12 <= 0.5 else 0.1
    ymax = math.ceil(peak * 1.06 / ystep) * ystep
    step = (width - left - right) / len(digits)
    bar = min(13.0, step * 0.26)

    parts: List[str] = [
        f"<svg viewBox='0 0 {width} {height}' role='img' "
        f"aria-label='{html.escape(title)}'>",
        f"<text x='{left - 8}' y='20' font-size='13.5' font-weight='650' "
        f"fill='var(--ink)'>{html.escape(title)}</text>",
    ]
    if note:
        parts.append(f"<text x='{width - right}' y='20' font-size='11.5' "
                     f"fill='var(--ink3)' text-anchor='end'>{html.escape(note)}</text>")

    ticks = int(round(ymax / ystep))
    for index in range(ticks + 1):
        frac = index / ticks
        y = baseline - frac * plot_h
        parts.append(f"<line x1='{left - 4}' y1='{y:.1f}' x2='{width - right}' "
                     f"y2='{y:.1f}' stroke='var(--line)' stroke-width='1'/>")
        parts.append(f"<text x='{left - 10}' y='{y + 4:.1f}' font-size='10.5' "
                     f"fill='var(--ink3)' text-anchor='end'>"
                     f"{ymax * frac * 100:.0f}%</text>")

    obs_x: List[float] = []
    exp_x: List[float] = []
    for index, digit in enumerate(digits):
        cx = left + step * (index + 0.5)
        exp_h = exps[index] / ymax * plot_h
        obs_h = values[index] / ymax * plot_h
        exp_x.append(cx - 2.5 - bar / 2)
        obs_x.append(cx + 2.5 + bar / 2)
        parts.append(
            f"<rect x='{cx - 2.5 - bar:.1f}' y='{baseline - exp_h:.1f}' "
            f"width='{bar:.1f}' height='{exp_h:.1f}' rx='2' fill='var(--gold-d)' "
            f"stroke='var(--gold)' stroke-width='1' stroke-opacity='.5'>"
            f"<title>首位 {digit} 期望 {exps[index] * 100:.1f}%</title></rect>")
        parts.append(
            f"<rect x='{cx + 2.5:.1f}' y='{baseline - obs_h:.1f}' "
            f"width='{bar:.1f}' height='{obs_h:.1f}' rx='2' fill='var(--jade)'>"
            f"<title>首位 {digit} 实际 {values[index] * 100:.1f}%</title></rect>")
        parts.append(f"<text x='{cx:.1f}' y='{baseline + 17:.1f}' font-size='11.5' "
                     f"fill='var(--ink3)' text-anchor='middle'>{digit}</text>")

    if len(digits) > 1:
        parts.append("<path d='M" + " L".join(
            f"{x:.1f} {baseline - e / ymax * plot_h:.1f}"
            for x, e in zip(exp_x, exps))
            + "' fill='none' stroke='var(--gold)' stroke-width='1.4' "
              "stroke-dasharray='3 3' opacity='.8'/>")
        parts.append("<path d='M" + " L".join(
            f"{x:.1f} {baseline - v / ymax * plot_h:.1f}"
            for x, v in zip(obs_x, values))
            + "' fill='none' stroke='var(--jade2)' stroke-width='1.6'/>")

    ly = height - 12
    parts.append(f"<rect x='{left - 4}' y='{ly - 9}' width='10' height='10' rx='2.5' "
                 f"fill='var(--gold-d)' stroke='var(--gold)' stroke-width='1' "
                 f"stroke-opacity='.5'/>")
    parts.append(f"<text x='{left + 12}' y='{ly}' font-size='11.5' "
                 f"fill='var(--ink3)'>本福特期望</text>")
    parts.append(f"<rect x='{left + 96}' y='{ly - 9}' width='10' height='10' rx='2.5' "
                 f"fill='var(--jade)'/>")
    parts.append(f"<text x='{left + 112}' y='{ly}' font-size='11.5' "
                 f"fill='var(--ink3)'>实际</text>")
    parts.append("</svg>")
    return "".join(parts)


# ============================================================================
# 2.4 桑基流向图
# ============================================================================

def _sankey(grid: Dict[str, Any]) -> str:
    """钱从哪个科目来、到哪个科目去：左=来源，右=去向，带宽=金额。

    与矩阵**同源**：带宽就是 `cells` 里的金额，悬停给的占比就是矩阵格子里那个
    `amount / col_sum`（占去向那一列的百分比）。矩阵回答"构成是多少"，
    桑基回答"流向长什么样"，两张图读同一批数。
    """
    subjects_all = [str(name) for name in (grid.get("subjects") or [])]
    if not subjects_all:
        return ""
    count_all = len(subjects_all)
    col_all = [float(v) for v in (grid.get("col_sum") or [0.0] * count_all)]
    row_all = [float(v) for v in (grid.get("row_sum") or [0.0] * count_all)]

    # 只留往来最密的科目：桑基节点多了就是一片糊掉的线
    order = sorted(range(count_all), key=lambda k: -(row_all[k] + col_all[k]))
    keep = order[:SANKY_NODES]
    index_of = {k: pos for pos, k in enumerate(keep)}
    subjects = [subjects_all[k] for k in keep]

    links: List[Dict[str, Any]] = []
    for item in grid.get("cells") or []:
        i, j, amount = int(item[0]), int(item[1]), float(item[2])
        if i not in index_of or j not in index_of or amount <= 0 or i == j:
            continue
        links.append({"s": index_of[i], "t": index_of[j], "amt": amount,
                      "sn": subjects_all[i], "tn": subjects_all[j],
                      "share": amount / col_all[j] if col_all[j] else 0.0})
    if not links:
        return ""
    links.sort(key=lambda item: -item["amt"])
    links = links[:SANKY_LINKS]

    # 节点金额按留下的带子重算：带子被截断后，节点高度要跟画出来的带子对上
    out_sum: Dict[int, float] = {}
    in_sum: Dict[int, float] = {}
    for link in links:
        out_sum[link["s"]] = out_sum.get(link["s"], 0.0) + link["amt"]
        in_sum[link["t"]] = in_sum.get(link["t"], 0.0) + link["amt"]
    srcs = sorted(out_sum, key=lambda k: -out_sum[k])
    dsts = sorted(in_sum, key=lambda k: -in_sum[k])

    total_flow = sum(link["amt"] for link in links) or 1.0
    width = 1000
    node_w, pad = 148, 14
    left_x, right_x = 6, width - node_w - 6
    top, gap = 16, 12
    height = top * 2 + max(len(srcs), len(dsts)) * 30 + 8
    usable = height - top * 2 - max(len(srcs), len(dsts) - 1) * gap
    scale = usable / total_flow

    def layout(keys: List[int], sums: Dict[int, float]) -> Dict[int, Tuple[float, float]]:
        """返回 {节点: (y, h)}。节点高度按金额，最小 22px 免得标签塞不下。"""
        pos: Dict[int, Tuple[float, float]] = {}
        y = top
        for key in keys:
            h = max(22.0, sums[key] * scale)
            pos[key] = (y, h)
            y += h + gap
        return pos

    src_pos = layout(srcs, out_sum)
    dst_pos = layout(dsts, in_sum)
    height = max(max(y + h for y, h in src_pos.values()),
                 max(y + h for y, h in dst_pos.values())) + top

    # 带子在节点上的堆叠位置：按金额降序依次排，视觉上不交叉得那么乱
    src_off: Dict[int, float] = {k: 0.0 for k in srcs}
    dst_off: Dict[int, float] = {k: 0.0 for k in dsts}
    palette = ["var(--jade)", "var(--gold)", "var(--sky)", "var(--amber)",
               "var(--rose)", "var(--jade2)"]
    parts: List[str] = [
        f"<svg class='sk-svg' viewBox='0 0 {width} {height:.0f}' role='img' "
        f"aria-label='科目间资金流向'>",
    ]
    for link in links:
        sy, sh = src_pos[link["s"]]
        ty, th = dst_pos[link["t"]]
        h = max(1.6, link["amt"] * scale)
        y1 = sy + src_off[link["s"]] + h / 2
        y2 = ty + dst_off[link["t"]] + h / 2
        src_off[link["s"]] += h
        dst_off[link["t"]] += h
        x1, x2 = left_x + node_w, right_x
        mid = (x1 + x2) / 2
        color = palette[link["s"] % len(palette)]
        parts.append(
            f"<path class='sk-link' d='M{x1:.1f} {y1:.1f} C{mid:.1f} {y1:.1f} "
            f"{mid:.1f} {y2:.1f} {x2:.1f} {y2:.1f}' stroke='{color}' "
            f"stroke-width='{h:.1f}' stroke-opacity='.34' "
            f"data-s='{link['s']}' data-t='{link['t']}' "
            f"data-sn='{html.escape(link['sn'])}' "
            f"data-tn='{html.escape(link['tn'])}' "
            f"data-amt='{link['amt'] / 1e4:,.1f}' "
            f"data-share='{link['share'] * 100:.1f}%'/>")

    def node(key: int, x: float, pos: Dict[int, Tuple[float, float]],
             sums: Dict[int, float], side: str, anchor: str) -> str:
        y, h = pos[key]
        name = subjects[key]
        color = palette[key % len(palette)]
        count = sum(1 for link in links
                    if (link["s"] if side == "来源" else link["t"]) == key)
        tx = x + node_w - 12 if anchor == "end" else x + 12
        return (
            f"<g class='sk-node' data-k='{key}' data-nm='{html.escape(name)}' "
            f"data-side='{side}' data-amt='{sums[key] / 1e4:,.1f}' "
            f"data-cnt='{count}'>"
            f"<rect x='{x:.1f}' y='{y:.1f}' width='{node_w}' height='{h:.1f}' "
            f"rx='7' fill='var(--panel2)' stroke='{color}' stroke-width='1.4' "
            f"stroke-opacity='.75'/>"
            f"<text x='{tx:.1f}' y='{y + h / 2 - 7:.1f}' text-anchor='{anchor}'>"
            f"{html.escape(name)}</text>"
            f"<text class='amt' x='{tx:.1f}' y='{y + h / 2 + 8:.1f}' "
            f"text-anchor='{anchor}'>{sums[key] / 1e4:,.1f} 万</text></g>")

    for key in srcs:
        parts.append(node(key, left_x, src_pos, out_sum, "来源", "end"))
    for key in dsts:
        parts.append(node(key, right_x, dst_pos, in_sum, "去向", "start"))
    parts.append("</svg>")

    covered = total_flow / (sum(row_all) or 1.0)
    hint = ("<b>左=钱从哪来，右=钱到哪去</b>，带宽是金额。悬停一条带子看金额与占比，"
            "悬停一个节点只看它自己的流向。"
            f"<br>只画往来最密的 {len(subjects)} 个科目、最大的 {len(links)} 条流向，"
            f"占全部往来的 {covered * 100:.1f}%。")
    return (
        "<div class='sk-wrap'><div class='sk-tools'>"
        f"<span class='sk-hint'>{hint}</span>"
        "</div>"
        f"<div class='sk-scroll'>{''.join(parts)}</div>"
        "<div class='sk-legend'>"
        "<span><i style='background:var(--jade)'></i>来源色（带子颜色跟随来源科目）</span>"
        "<span>带宽 = 金额，不是凭证数</span>"
        "</div></div>")


# ============================================================================
# 2.4 矩阵（与流向图同口径）
# ============================================================================

def _mx_bg(value: float, amount: float) -> str:
    t = min(1.0, math.sqrt(abs(value)) * 1.15)
    if amount < 0:
        return f"rgba(240,104,95,{0.05 + 0.55 * t:.3f})"
    return f"rgba(56,198,146,{0.02 + 0.66 * min(1.0, math.sqrt(max(value, 0.0)) * 1.10):.3f})"


def _matrix(grid: Dict[str, Any]) -> str:
    subjects_all = [str(name) for name in (grid.get("subjects") or [])]
    if not subjects_all:
        return ("<div class='empty'>这一层没有跑成（缺上游「对方科目分析」的行表），"
                "矩阵画不出来。</div>")
    count_all = len(subjects_all)
    col_all = [float(v) for v in (grid.get("col_sum") or [0.0] * count_all)]
    row_all = [float(v) for v in (grid.get("row_sum") or [0.0] * count_all)]

    limit = 18
    order = sorted(range(count_all), key=lambda k: -(row_all[k] + col_all[k]))
    keep = order[:limit]
    dropped = count_all - len(keep)
    total_flow = sum(row_all) or 1.0
    covered = sum(row_all[k] for k in keep) / total_flow
    index_of = {k: pos for pos, k in enumerate(keep)}

    subjects = [subjects_all[k] for k in keep]
    col_sum = [col_all[k] for k in keep]
    total = len(subjects)

    cells: Dict[tuple, tuple] = {}
    for item in grid.get("cells") or []:
        i, j, amount = int(item[0]), int(item[1]), float(item[2])
        if i not in index_of or j not in index_of:
            continue
        share_col = amount / col_all[j] if col_all[j] else 0.0
        share_row = amount / row_all[i] if row_all[i] else 0.0
        cells[(index_of[i], index_of[j])] = (amount, share_col, share_row)

    head = "".join(f"<th class='c'><span>{html.escape(name)}</span></th>"
                   for name in subjects)
    body: List[str] = []
    for i, name in enumerate(subjects):
        tds: List[str] = []
        for j in range(total):
            hit = cells.get((i, j))
            if not hit:
                tds.append(f"<td class='mx-cell zero{' diag' if i == j else ''}' "
                           f"data-i='{i}' data-j='{j}'></td>")
                continue
            amount, share_col, share_row = hit
            text = (f"{share_col * 100:.0f}" if abs(share_col) >= 0.08
                    else ("-" if amount < 0 else ""))
            strong = abs(share_col) >= 0.5
            tds.append(
                f"<td class='mx-cell{' diag' if i == j else ''}"
                f"{' in' if strong else ''}' data-i='{i}' data-j='{j}'"
                f" data-c='{share_col:.6f}' data-r='{share_row:.6f}' "
                f"data-a='{amount:.2f}' data-rn='{html.escape(name)}' "
                f"data-cn='{html.escape(subjects[j])}'"
                f" style='background:{_mx_bg(share_col, amount)}'>{text}</td>")
        body.append(f"<tr><th class='r'>{html.escape(name)}</th>{''.join(tds)}</tr>")

    foot = "".join(f"<td class='mx-foot'>{'100' if col_sum[j] else '—'}</td>"
                   for j in range(total))
    tail = (f"只画往来最密的 {len(subjects)} 个科目，覆盖全部往来的 {covered * 100:.1f}%；"
            f"其余 {dropped} 个科目的格子都在 1% 以下，逐格看没有信息量。"
            if dropped else "")
    hint = ("悬停看金额与两个占比；格子里的数字是该列内的百分比，不到 8% 只给底色。"
            + (f"<br>{tail}" if tail else ""))
    return (
        "<div class='mx-tools'>"
        f"<span class='mx-hint'>{hint}</span>"
        "<span class='mxseg'>"
        "<button type='button' class='on' data-mx='col'>列构成</button>"
        "<button type='button' data-mx='row'>行构成</button></span></div>"
        f"<div class='mx-wrap'><table class='mx'>"
        f"<colgroup><col style='width:132px'>{'<col>' * total}</colgroup><thead><tr>"
        f"<th class='corner'>产出 ↓ ／ 投入 →</th>{head}</tr></thead>"
        f"<tbody>{''.join(body)}</tbody>"
        f"<tfoot><tr><th class='r'>构成之和</th>{foot}</tr></tfoot></table></div>")


# ============================================================================
# 2.5 连接树
# ============================================================================

def _svg_tree(tree: Dict[str, Any]) -> str:
    nodes = tree["nodes"]
    width = float(tree.get("width") or 600)
    height = float(tree.get("height") or 300)
    parts = [
        f"<svg viewBox='0 0 {width:.0f} {height:.0f}' width='100%' "
        f"style='max-width:{width:.0f}px;height:auto;display:block'>",
        "<g class='tr-lines'>",
    ]
    for index, node in enumerate(nodes):
        parent = node.get("parent", -1)
        if parent < 0:
            continue
        above = nodes[parent]
        stroke = TREE_STYLE.get(node["flag"], TREE_STYLE["stop"])[0]
        x1 = (float(above["x"])
              + min(142.0, max(78.0, 12.6 * len(str(above["name"])) + 56.0)))
        y1, x2, y2 = above["y"], node["x"], node["y"]
        mid = (x1 + x2) / 2
        dash = (" stroke-dasharray='3 3'"
                if node["flag"] in ("again", "sum") else "")
        parts.append(
            f"<path d='M{x1:.1f} {y1:.1f} C{mid:.1f} {y1:.1f} {mid:.1f} {y2:.1f} "
            f"{x2:.1f} {y2:.1f}' fill='none' stroke='{stroke}' stroke-width='1.4' "
            f"stroke-opacity='.5' data-i='{index}'{dash}/>")
    parts.append("</g><g class='tr-nodes'>")

    # 每个节点记下"从根到它"的整条链：悬停时把来路一起点亮
    def chain_of(index: int) -> List[int]:
        chain: List[int] = []
        cursor = index
        guard = 0
        while cursor >= 0 and guard < 64:
            chain.append(str(cursor))
            cursor = int(nodes[cursor].get("parent", -1))
            guard += 1
        return chain

    for index, node in enumerate(nodes):
        color, fill = TREE_STYLE.get(node["flag"], TREE_STYLE["stop"])
        box_w = min(142.0, max(78.0, 12.6 * len(str(node["name"])) + 56.0))
        box_h = 26.0
        x = float(node["x"])
        y = float(node["y"]) - box_h / 2
        dash = (" stroke-dasharray='3 3'"
                if node["flag"] in ("again", "sum") else "")
        weight = "600" if node["flag"] == "root" else "400"
        value = float(node["share"]) * 100
        pct = ("根节点" if node["flag"] == "root"
               else "≈0%" if abs(value) < 0.5 else f"{value:.0f}%")
        tip = (f"{node['name']}（{pct}）" if node["flag"] == "root"
               else f"{node['name']} · 占上一层 {pct}")
        parts.append(
            f"<g class='tr-node' data-i='{index}' data-nm='{html.escape(str(node['name']))}' "
            f"data-tip='{html.escape(tip)}' "
            f"data-chain='{','.join(chain_of(index))}'>")
        parts.append(
            f"<rect class='box' x='{x:.1f}' y='{y:.1f}' width='{box_w:.1f}' "
            f"height='{box_h}' rx='7' fill='{fill}' stroke='{color}' "
            f"stroke-width='1.4'{dash}/>")
        name_cls = "tr-root-name" if node["flag"] == "root" else "tr-name"
        parts.append(
            f"<text x='{x + 11:.1f}' y='{float(node['y']):.1f}' class='{name_cls}' "
            f"font-weight='{weight}'>{html.escape(str(node['name']))}</text>")
        if node["flag"] != "root":
            text = "≈0%" if abs(value) < 0.5 else f"{value:.0f}%"
            parts.append(
                f"<text x='{x + box_w - 11:.1f}' y='{float(node['y']):.1f}' "
                f"class='tr-pct' text-anchor='end'>{text}</text>")
        parts.append("</g>")
    parts.append("</g></svg>")
    return "".join(parts)


def _tree(trees: List[Dict[str, Any]]) -> str:
    if not trees:
        return ("<div class='empty'>这一层没有跑成（缺上游「对方科目分析」的行表），"
                "连接图谱画不出来。</div>")
    tabs, panes = [], []
    for index, tree in enumerate(trees):
        on = " on" if index == 0 else ""
        title = str(tree["title"])
        meta = f"{tree['root']} · {len(tree['nodes']) - 1} 个连接"
        tabs.append(
            f"<button type='button' class='tr-tab{on}' data-tr='{index}' "
            f"title='{html.escape(title)}｜{html.escape(meta)}'>"
            f"<b>{html.escape(title)}</b><span>{html.escape(meta)}</span></button>")
        panes.append(
            f"<div class='tr-pane{on}' data-tr='{index}'>"
            f"<div class='tr-cap'>{html.escape(title)} · "
            f"{html.escape(str(tree['root']))}</div>{_svg_tree(tree)}</div>")
    flags = {str(node.get("flag")) for tree in trees for node in tree.get("nodes") or []}
    legend = ["<span><i class='lg-open'></i>继续展开</span>",
              "<span><i class='lg-stop'></i>止（清晰科目 / 损益）</span>",
              "<span><i class='lg-cycle'></i>环（回到路径上方）</span>",
              "<span><i class='lg-rev'></i>逆向往来</span>",
              "<span><i class='lg-sum'></i>其余科目合并</span>"]
    if "neg" in flags:
        legend.insert(3, "<span><i class='lg-neg'></i>成本费用（负）</span>")
    return (f"<div class='tr-wrap'><div class='tr-tabs'>{''.join(tabs)}</div>"
            f"<div class='tr-panes'>{''.join(panes)}</div>"
            f"<div class='tr-more'>↑ 这一棵分支多，框内可上下滚动</div>"
            f"<div class='tr-legend'>{''.join(legend)}</div></div>")


# ============================================================================
# 通用块渲染
# ============================================================================

def _compact_voucher(text: str) -> str:
    """凭证号去掉「2025年1月-」这种月份前缀：制单日期那列已经有年月了。"""
    return re.sub(r"^\d{4}\s*年\s*\d{1,2}\s*月\s*[-－—]?\s*", "", text.strip())


# 这些列的内容长，允许换行
_WIDE = {"证据", "建议程序", "说明", "判读", "主要对手方", "参考区间"}

# 1.1 的「参考区间」：只给 integrity 里定义过正常值的检查项写对照，
# 其余一律「—」。没有阈值的检查硬编一个区间，比不写更误导。
_REF_RANGE = {
    "凭证号连续": "0 个缺号",
    "月度借贷平衡": "借贷差 0.00",
    "数据质量": "空科目 / 零金额 / 无日期 / 缺摘要 均为 0",
}

# 纸上表头的短写。A4 内宽只有 700px 左右，「是否超过重要性水平」九个字在 6% 的列里
# 会被逐字拆成五行；短写只用于打印表，屏幕上仍是全名，悬停给全名。
_PRINT_SHORT = {
    "是否超过重要性水平": "超重要性",
    "AI复核后修改": "AI 改判",
    "最终异常凭证": "最终异常",
}

# 03 表默认先给核心列。其余列不是删掉，是折在「全部 N 列」后面：
# 三十多列一上来横向滚，第一眼找不到「原因 / 凭证 / 科目 / 借贷」这条主线。
_OPTIONAL = {
    "业务群", "月份", "科目编码", "原科目", "币种", "原币金额", "审核人",
    "出纳签字人", "审核日期", "记账人", "系统名", "年度", "部门名称",
    "职员名称", "客户名称", "供应商名称", "项目名称", "业务员",
}


def _with_reference(table: Dict[str, Any]) -> Dict[str, Any]:
    """1.1 的检查表补一列「参考区间」。

    只在列结构确实是「检查项 / 结果 / 数值 / 说明」时动手；区间只覆盖
    `_REF_RANGE` 里写明的三项，其余「—」。不新增「提示」列——结果列已经
    有通过/警告/问题，再翻译一遍只是重复。
    """
    columns = [str(c) for c in (table.get("columns") or [])]
    if columns[:2] != ["检查项", "结果"]:
        return table
    rows: List[List[str]] = []
    for row in table.get("rows") or []:
        name = str(row[0] if len(row) > 0 else "")
        result = str(row[1] if len(row) > 1 else "")
        value = str(row[2] if len(row) > 2 else "")
        note = str(row[3] if len(row) > 3 else "")
        rows.append([name, result, value, _REF_RANGE.get(name.strip(), "—"), note])
    out = dict(table)
    out["columns"] = ["检查项", "结果", "数值", "参考区间", "说明"]
    out["rows"] = rows
    out["badges"] = [1]
    out["widths"] = ["13%", "8%", "25%", "21%", "33%"]
    return out


def _table_html(table: Dict[str, Any]) -> str:
    """按模型里的表定义渲染。bars / heats / bar_scale / screen_only /
    print_only / dense 全部认；核心列折叠只作用于 03 表。"""
    columns = [str(c) for c in (table.get("columns") or [])]
    rows = table.get("rows") or []
    if not columns:
        return ""
    widths = table.get("widths") or []
    numeric = set(table.get("numeric") or [])
    badges = set(table.get("badges") or [])
    bars = {int(k): v for k, v in (table.get("bars") or {}).items()}
    heats = set(table.get("heats") or [])
    dense = bool(table.get("dense"))
    max_h = table.get("max_h")
    is_leads = table.get("id") == "leads-table"
    optional = _OPTIONAL if is_leads else set()

    def attr_value(value: Any) -> str:
        return html.escape(str(value)).replace("'", "&#39;")

    def px(value: Any) -> float:
        text = str(value or "").strip()
        return float(text[:-2]) if text.endswith("px") else 0.0

    # "auto" = 拿这一列最大值当满格；同一张表几列都画条时共用一把尺子
    full = table.get("bar_scale")
    if full in (None, "auto") and bars:
        full = max((_pct(row[col]) or 0.0
                    for row in rows for col in bars if col < len(row)),
                   default=0.0) or 100.0

    print_only = bool(table.get("print_only"))

    def head_class(index: int, name: str) -> str:
        return " ".join(part for part in (
            "num" if index in numeric else "",
            "opt" if name in optional else "",
        ) if part)

    head = "".join(
        f"<th scope='col' class='{head_class(i, name)}' "
        f"data-col='{attr_value(name)}'"
        + (f" title='{html.escape(name)}'" if print_only and name in _PRINT_SHORT
           else "")
        + f">{html.escape(_PRINT_SHORT.get(name, name) if print_only else name)}</th>"
        for i, name in enumerate(columns))

    vid_at = next((i for i, name in enumerate(columns)
                   if name in ("凭证编号", "凭证字号", "凭证号", "凭证号码")), -1) \
        if is_leads else -1

    body: List[str] = []
    for row in rows:
        cells = []
        for i, name in enumerate(columns):
            raw = row[i] if i < len(row) else ""
            text = html.escape(str(raw if raw is not None else ""))
            if name in ("凭证号", "凭证编号", "凭证字号") and text:
                text = html.escape(_compact_voucher(str(raw)))
            classes: List[str] = []
            if i in numeric:
                classes.append("num")
            if name in _WIDE:
                classes.append("wrap")
            if name in optional:
                classes.append("opt")

            if i in badges:
                tone = {"是": "warn", "否": "mute", "通过": "ok", "警告": "warn",
                        "问题": "bad", "信息": "mute", "跳过": "mute",
                        "高": "bad", "中": "warn", "低": "mute"}.get(
                            str(raw or "").strip(), "mute")
                text = f"<span class='badge {tone}'>{text}</span>"
            elif i in bars:
                pct = _pct(raw)
                width = 0.0 if not pct else max(0.0, min(100.0, pct / float(full) * 100))
                text = (f"<div class='barcell'><span class='track'>"
                        f"<i style='width:{width:.1f}%'></i></span>"
                        f"<em>{text}</em></div>")
            elif i in heats:
                try:
                    level = max(0.0, min(1.0, float(raw)))
                except (TypeError, ValueError):
                    level = 0.0
                alpha = 0.06 + 0.52 * level
                strong = " strong" if level >= 0.55 else ""
                text = (f"<span class='heat{strong}' "
                        f"style='background:rgba(56,198,146,{alpha:.3f})'>{text}</span>")

            attr = f" class='{' '.join(classes)}'" if classes else ""
            attr += f" data-col='{attr_value(name)}'"
            tip = (f" title='{html.escape(str(raw))}'"
                   if dense and len(str(raw or "").strip()) > 6 else "")
            if dense and not text.startswith("<"):
                text = f"<span class='cl'>{text}</span>"
            cells.append(f"<td{attr}{tip}>{text}</td>")
        row_attr = (f" data-vid='{attr_value(row[vid_at])}'"
                    if vid_at >= 0 and vid_at < len(row) else "")
        body.append(f"<tr{row_attr}>" + "".join(cells) + "</tr>")

    colgroup = ("<colgroup>"
                + "".join(f"<col data-col='{attr_value(c)}'"
                          + (f" class='opt'" if c in optional else "")
                          + f" style='width:{w}'>"
                          for c, w in zip(columns, widths))
                + "</colgroup>") if widths else ""
    classes = [name for name, on in (("fixed", widths), ("dense", dense)) if on]
    if is_leads:
        classes.append("leads-tbl")
    klass = f" class='{' '.join(classes)}'" if classes else ""
    ident = f" id='{table['id']}'" if table.get("id") else ""
    style = f" style='min-width:{table['min_w']}'" if table.get("min_w") else ""
    # 核心列折叠后 min-width 也得跟着缩，否则收起了 18 列还是一片横向空白。
    # 同时在标签上留两档宽度，交给脚本在切换时改 style。
    if is_leads and widths:
        all_w = sum(px(w) for w in widths)
        core_w = sum(px(w) for c, w in zip(columns, widths) if c not in optional)
        if all_w and core_w:
            style = (f" style='min-width:{core_w + 24:.0f}px'"
                     f" data-min-core='{core_w + 24:.0f}px'"
                     f" data-min-all='{all_w + 24:.0f}px'")
    wrap = "tablewrap" + (" scroll" if max_h else "")
    if table.get("print_only"):
        wrap += " print-only"
    if table.get("screen_only"):
        wrap += " screen-only"
    wrap_style = f" style='max-height:{max_h}'" if max_h else ""
    block = (f"<div class='{wrap}'{wrap_style}><table{ident}{klass}{style}>"
             f"{colgroup}<thead><tr>{head}</tr></thead>"
             f"<tbody>{''.join(body)}</tbody></table></div>")
    if max_h:
        block = f"<div class='scrollbox'>{block}<div class='scroll-hint'></div></div>"
    note = (f"<p class='print-note'>{html.escape(str(table['print_note']))}</p>"
            if table.get("print_note") else "")
    return note + block


def _stats(stats: List[Dict[str, Any]]) -> str:
    if not stats:
        return ""
    cells = "".join(
        f"<div class='stat{' ' + str(item['tone']) if item.get('tone') else ''}'>"
        f"<span>{html.escape(str(item.get('label', '')))}</span>"
        f"<b>{html.escape(str(item.get('value', '')))}</b></div>" for item in stats)
    extra = " n6" if len(stats) == 6 else ""
    return f"<div class='statrow{extra}'>{cells}</div>"


def _composition(activities: List[Dict[str, Any]]) -> str:
    domains: Dict[str, Dict[str, Any]] = {}
    for item in activities:
        name = str(item.get("域") or "其他")
        row = domains.setdefault(name, {"域": name, "金额": 0.0, "活动": 0})
        row["金额"] += float(item.get("金额") or 0)
        row["活动"] += 1
    rows = sorted(domains.values(), key=lambda r: -r["金额"])
    if not rows:
        return ""
    total = sum(r["金额"] for r in rows) or 1.0
    for row in rows:
        row["占比"] = row["金额"] / total * 100
        row["cls"] = _DOMAIN_CLASS.get(row["域"], "d5")

    segs = "".join(
        f"<span class='seg {r['cls']}' style='width:{r['占比']:.2f}%' "
        f"title='{html.escape(r['域'])} {r['占比']:.1f}%'>"
        f"{r['占比']:.0f}%</span>" if r["占比"] >= 8 else
        f"<span class='seg {r['cls']}' style='width:{r['占比']:.2f}%' "
        f"title='{html.escape(r['域'])} {r['占比']:.1f}%'></span>" for r in rows)
    legend = "".join(
        f"<div class='row'><span class='sw' style='background:var(--{r['cls']})'></span>"
        f"<span class='nm'>{html.escape(r['域'])}</span>"
        f"<span class='vl'>{r['金额'] / 1e4:,.0f} 万</span>"
        f"<span class='pc'>{r['占比']:.1f}% · {r['活动']} 个</span></div>"
        for r in rows)
    top = activities[:8]
    peak = float(top[0].get("金额") or 1) if top else 1.0
    ranking = "".join(
        f"<div class='row'><span class='rk'>{index:02d}</span>"
        f"<span class='nm'>{html.escape(str(item.get('业务活动', '')))}"
        f"<i>{html.escape(str(item.get('域') or '—'))}</i></span>"
        f"<span class='bar'><i style='width:"
        f"{float(item.get('金额') or 0) / peak * 100:.1f}%'></i></span>"
        f"<span class='vl'>{float(item.get('金额') or 0) / 1e4:,.0f} 万"
        f"<em>{html.escape(str(item.get('金额占比', '')))}</em></span></div>"
        for index, item in enumerate(top, 1))
    aria = "；".join(f"{r['域']} {r['占比']:.1f}%" for r in rows)
    return (f"<div class='comp'><div class='comp-bar' role='img' "
            f"aria-label='各业务域金额占比：{html.escape(aria)}'>{segs}</div>"
            f"<div class='comp-legend' style='grid-auto-flow:column;"
            f"grid-template-rows:repeat({(len(rows) + 1) // 2},auto)'>{legend}</div>"
            f"</div>"
            f"<div class='rank'><h4>金额前 {len(top)} 的活动"
            f"（共 {len(activities)} 个）</h4>{ranking}</div>")


def _charts_html(charts: List[Dict[str, Any]]) -> str:
    if not charts:
        return ""
    figures = []
    for chart in charts:
        side = str(chart.get("side") or "")
        data = chart.get("data") or {}
        first = data.get("first") or {}
        obs = {int(k): int(v) for k, v in (first.get("obs") or {}).items()}
        total = sum(obs.values()) or 1
        expect = {d: math.log10(1 + 1 / d) for d in range(1, 10)}
        note = f"MAD {float(first.get('mad', 0)):.4f} · {first.get('verdict', '')}"
        figures.append(
            f"<figure>{_svg_benford(f'{side} · 首位', obs, expect, range(1, 10), note)}"
            f"<figcaption>{side}金额 {int(data.get('samples') or total):,} 笔"
            f"（≥10 元，取绝对值）</figcaption></figure>")
    cls = "charts single" if len(figures) == 1 else "charts"
    return f"<div class='{cls}'>{''.join(figures)}</div>"


def _block_html(block: Dict[str, Any], seq: int, sid: str = "") -> str:
    pieces: List[str] = []
    if block.get("note"):
        pieces.append(f"<p class='note'>{_rich(block['note'])}</p>")
    if block.get("stats"):
        pieces.append(_stats(block["stats"]))
    if block.get("months"):
        pieces.append(f"<figure>{_svg_months(block['months'])}"
                      f"<figcaption>借贷两侧每月都相等（不平衡的月份进不了这张图），"
                      f"所以只画一侧：柱子看钱在哪几个月堆起来，折线看凭证在几月变碎。"
                      f"</figcaption></figure>")
    if block.get("charts"):
        pieces.append(_charts_html(block["charts"]))
    if block.get("composition"):
        pieces.append(_composition(block["composition"]))
    if block.get("matrix"):
        # 桑基与矩阵同源：同一块里两张图，读者按习惯挑。
        # 切换条必须在两个 view 外面——放进去会随当前 view 一起 display:none，
        # 切到矩阵后按钮消失，就回不到流向图了。
        pieces.append(
            "<div class='views'>"
            "<div class='view-switch'><span class='sk-seg'>"
            "<button type='button' class='on' data-view='sk'>流向图</button>"
            "<button type='button' data-view='mx'>矩阵</button>"
            "</span></div>"
            f"<div class='view on' data-view='sk'>{_sankey(block['matrix'])}</div>"
            f"<div class='view' data-view='mx'>{_matrix(block['matrix'])}</div>"
            "</div>")
    if block.get("trees"):
        pieces.append(_tree(block["trees"]))
    # 有 segments 的块（03 表）自己带工具条与滚动框，下面那支会渲染第二遍
    if block.get("table") and not block.get("segments"):
        pieces.append(_table_html(_with_reference(block["table"])))
    if block.get("print_table"):
        pieces.append(_table_html(block["print_table"]))
    if block.get("segments"):
        segs = "".join(
            f"<button type='button' class='sbtn{' on' if s.get('on') else ''}' "
            f"data-leads-filter='{html.escape(str(s.get('value', '')))}'>"
            f"{html.escape(str(s.get('label', '')))}</button>"
            for s in block["segments"])
        table = block.get("table") or {}
        exp = block.get("export") or {}
        cols = [str(c) for c in (table.get("columns") or [])]
        opt_count = sum(1 for c in cols if c in _OPTIONAL)
        core_count = len(cols) - opt_count
        shown = int(table.get("shown", len(table.get("rows") or [])))
        total = int(exp.get("total") or shown)
        hint = (f"表内 {shown:,} 行 / 全量 {total:,} 行；默认 {core_count} 个核心列，"
                f"点「全部 {len(cols)} 列」展开其余 {opt_count} 列。"
                f"<b>点任意一行</b>按借贷还原整张凭证。")
        pieces.append(
            "<div class='tblbar'>"
            f"<span class='seg'>{segs}</span>"
            "<button id='btn-export' class='exp' type='button'>↓ 导出 Excel</button>"
            f"<span class='tblbar-hint'>{hint}</span>"
            "<button id='btn-cols' class='cols' type='button' aria-pressed='false'>"
            f"全部 {len(cols)} 列</button>"
            "<label class='search'><span>⌕</span>"
            "<input id='lead-search' type='search' "
            "placeholder='搜摘要 / 科目 / 凭证号（含隐藏列）'></label>"
            "<span id='lead-count' class='tblbar-count'></span></div>"
            # 屏幕先给核心列，其余折在按钮后面；纸上仍是十列证据表：
            # A4 内宽放不下三十几列。哪个上屏哪个上纸由模型里的
            # screen_only / print_only 说了算。
            + _table_html(table))
        if exp:
            payload = {"columns": exp.get("columns") or [],
                       "rows": exp.get("rows") or [],
                       "name": exp.get("name") or "异常线索.csv",
                       "total": total, "shown": shown}
            pieces.append("<script type='application/json' id='leads-data'>"
                          + json.dumps(payload, ensure_ascii=False, default=str)
                          .replace("</", "<\\/") + "</script>")
    if block.get("placeholder"):
        pieces.append(f"<div class='empty'>{_rich(block['placeholder'])}</div>")
    if not pieces:
        return ""
    heading = block.get("heading")
    if not heading:
        return "".join(pieces)
    # 块 id 要带节前缀：01 与 02 各有一个 blk0，重了 getElementById 只认第一个
    anchor = str(block.get("anchor") or f"{sid}-blk{seq}")
    return (f"<div class='blk' id='{html.escape(anchor)}'>"
            f"<div class='blk-h'><h3 class='sub'>{html.escape(str(heading))}</h3>"
            "<button class='fold blk-toggle' type='button' aria-expanded='true' "
            "title='收起这一块'><span class='lbl'>收起</span>"
            "<i class='chev'></i></button></div>"
            f"<div class='blk-body'>{''.join(pieces)}</div></div>")


def _section_html(section: Dict[str, Any]) -> str:
    sid = html.escape(str(section.get("id") or ""))
    number = str(section.get("no") or "")
    body: List[str] = []
    if section.get("headline"):
        body.append(f"<p class='head'>{_rich(section['headline'])}</p>")
    if section.get("note"):
        body.append(f"<p class='note'>{_rich(section['note'])}</p>")
    if section.get("stats"):
        body.append(_stats(section["stats"]))
    for index, block in enumerate(section.get("blocks") or []):
        body.append(_block_html(block, index, sid))
    if section.get("footnotes"):
        items = "".join(f"<li>{_rich(str(note))}</li>"
                        for note in section["footnotes"])
        body.append(f"<ul class='notes'>{items}</ul>")

    tools = []
    if section.get("count") is not None:
        tools.append(f"<span class='count'>{section['count']} 条线索</span>")
    tools.append("<button class='fold' type='button' aria-expanded='true' "
                 "title='收起这一节'><span class='lbl'>收起</span>"
                 "<i class='chev'></i></button>")
    kicker = (f"<div class='kicker'>{html.escape(str(section['kicker']))}</div>"
              if section.get("kicker") else "")
    return (f"<section id='{sid}'><div class='sec-head'>"
            f"<span class='secno'>{html.escape(number)}</span>"
            f"<div class='sec-title'><h2>{html.escape(str(section.get('title', '')))}"
            f"</h2>{kicker}</div>"
            f"<div class='head-tools'>{''.join(tools)}</div></div>"
            f"<div class='sec-body' id='{sid}-body'>{''.join(body)}</div></section>")


def _toc(model: Dict[str, Any]) -> str:
    items = []
    for section in model.get("sections") or []:
        sid = html.escape(str(section.get("id") or ""))
        items.append(f"<a href='#{sid}'><b>{html.escape(str(section.get('no') or ''))}"
                     f"</b><span>{html.escape(str(section.get('title') or ''))}"
                     f"</span></a>")
        for sub in section.get("subnav") or []:
            items.append(f"<a class='sub' href='{html.escape(str(sub.get('href', '#')))}'>"
                         f"<b>·</b><span>{html.escape(str(sub.get('label') or ''))}"
                         f"</span></a>")
    return "".join(items)


# ============================================================================
# 出口
# ============================================================================

def to_html(model: Dict[str, Any]) -> str:
    """把 `report_model.build()` 的模型渲染成单文件 HTML。"""
    css = _asset("report.css")
    script = _asset("report.js")

    verdict = model.get("verdict") or {}
    tone = str(verdict.get("tone") or "ok")
    headline, _, detail = str(verdict.get("text") or "").partition(" · ")
    mark = "✓" if tone == "ok" else "!"

    kpis = "".join(
        f"<div class='kpi{' ' + str(k.get('tone')) if k.get('tone') else ''}'>"
        f"<span>{html.escape(str(k.get('label', '')))}</span>"
        f"<b>{html.escape(str(k.get('value', '')))}</b>"
        f"<small>{html.escape(str(k.get('note', '')))}</small></div>"
        for k in (model.get("kpis") or []))

    body = "".join(_section_html(section) for section in (model.get("sections") or []))
    toc = _toc(model)
    title = html.escape(str(model.get("title") or "会计分录测试报告"))
    file = html.escape(str(model.get("file") or ""))

    return f"""<!doctype html>
<html lang="zh" data-theme="dark"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{title} · {file}</title>
<style>{css}</style></head>
<body class="compact"><div class="app">

<aside class="rail" aria-label="报告目录">
  <div class="rail-brand">
    <div class="mark">审</div>
    <div><b>{html.escape(str(model.get("feature") or "会计分录测试"))}</b>
      <span>审计程序 · 报告</span></div>
  </div>
  <div class="rail-prog">
    <div class="track"><i id="rail-prog-bar"></i></div>
    <span id="rail-prog-txt">0%</span>
  </div>
  <nav class="toc">{toc}</nav>
  <div class="rail-tools">
    <button id="btn-cmdk" class="tbtn" type="button" title="命令面板（Ctrl/⌘+K）">
      <i class="ic">⌘</i><span>命令</span><kbd>⌘K</kbd></button>
    <button id="btn-theme" class="tbtn" type="button" aria-pressed="false"
      title="切换深色 / 浅色"><i class="ic">◐</i><span>浅色</span></button>
    <button id="btn-compact" class="tbtn" type="button" aria-pressed="true"
      title="只看结论 / 显示解说"><i class="ic">¶</i><span>显示解说</span></button>
    <button id="btn-print" class="tbtn" type="button" title="打印 / 存 PDF">
      <i class="ic">⎙</i><span>打印</span></button>
  </div>
</aside>

<main>
<header class="hero">
  <div class="eyebrow"><i></i>{html.escape(str(model.get("feature") or "会计分录测试"))} · 审计程序</div>
  <h1>{title}</h1>
  <p class="lede"><b>{file}</b> · {html.escape(str(model.get("meta") or ""))}</p>
  <div class="verdict {tone}">
    <span class="seal" aria-hidden="true">{mark}</span>
    <div><b>{html.escape(headline)}</b><span>{html.escape(detail)}</span></div>
  </div>
  <div class="kpis">{kpis}</div>
  <div class="hero-foot">
    <span>生成于 {html.escape(str(model.get("generated_at") or ""))}</span>
    <span>结论由项目组判断 · 报告只列风险与证据</span>
  </div>
</header>

{body}

<footer>
  <div><b>这份报告只给结论</b>判据、阈值、为什么这么取，在技术报告里；
  这里只列「是什么、在哪几行」。结论要人来下，没有「综合得分」，也不给建议。</div>
  <div><b>操作</b>Ctrl/⌘+K 打开命令面板；点 03 表任意一行看整张凭证；
  右上角可切深浅色与「只看结论」。</div>
</footer>
</main>
</div>

<div class="drawer" id="drawer" aria-hidden="true" role="dialog"
  aria-labelledby="drawer-title">
  <div class="veil"></div>
  <div class="panel">
    <header>
      <div><div class="d-kicker">凭证还原</div>
        <b id="drawer-title">分录明细</b><span id="drawer-sub"></span></div>
      <button class="x" type="button" aria-label="关闭">✕</button>
    </header>
    <div class="body" id="drawer-body"></div>
  </div>
</div>

<div class="cmdk" id="cmdk" aria-hidden="true" role="dialog" aria-label="命令面板">
  <div class="veil"></div>
  <div class="box">
    <div class="in"><span>⌕</span>
      <input type="text" placeholder="跳到某一节 / 切换主题 / 打印 / 导出…"
        autocomplete="off" spellcheck="false"></div>
    <div class="list"></div>
    <div class="foot"><span><kbd>↑↓</kbd>选择</span><span><kbd>↵</kbd>执行</span>
      <span><kbd>Esc</kbd>关闭</span></div>
  </div>
</div>

<div class="tip" id="tip" role="tooltip"></div>
<button id="btn-top" type="button" aria-label="回到顶部" title="回到顶部">↑</button>
<script>{script}</script>
</body></html>"""
