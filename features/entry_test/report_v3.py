# -*- coding: utf-8 -*-
"""会计分录测试报告 · 版式 v3「检验报告单」。

与 v1 / v2 的关系：**同一份模型，第三套版式**。report.build() 产出的模型
（封面 / kpis / sections[].blocks[]）v3 原样消费，口径一字不改；v3 只换呈现：

- 把「给这本账做体检」做成一张**检验报告单**：抬头 + 条码 + 体检者信息 +
  总检结论 + 指标带参考区间与 ↑↓ 提示 + 朱红检验章 + 签名栏。
- 2.1 金额构成画成**旭日环**（内环业务域、外环业务活动），悬停看金额与占比。
- 03 表点一行**还原这张凭证**：把同一张凭证上被标出的分录行按借贷两栏摆出来，
  合计与命中原因一起给。v1 只能横向滚，v2 的抽屉只展开这一行的列。
- 纸感单色（v1 暖纸、v2 深色）：黑白灰 + 一个青 + 一个朱红，颜色仍然只承担语义。

新增的呈现不改判定：旭日环的弧长是 composition 里的金额，矩阵底色是
matrix.cells 的 amount / col_sum，抽屉里的借贷两栏是 export.rows 的原值。

**不覆盖 v1 / v2**：to_html_v3 是独立函数，assets/report_v3.css 与
assets/report_v3.js 是独立文件；report.py、report_v2.py 与它们各自的 assets
一个字没动。要换版式只需在 stages.py 的导出阶段改调用哪一行。
"""

from __future__ import annotations

import hashlib
import html
import json
import math
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

_ASSETS = Path(__file__).with_name("assets")

# 业务域的固定配色：全篇一致，读者记住一次就够（走 CSS 变量，深浅/打印共用）
_DOMAIN_CLASS = {"经营": "d1", "投资": "d2", "筹资": "d3"}
_DOMAIN_ORDER = ("经营", "投资", "筹资")

# 1.1 的「参考区间」：这些检查项的正常值是写死的（0 缺号 / 差 0 / 四项全 0）。
# 只对这几个检查项给区间，其余一律「—」——不替没定义过阈值的东西编一个区间。
_REF_RANGE = {
    "凭证号连续": "0 个缺号",
    "月度借贷平衡": "借贷差 0.00",
    "数据质量": "空科目 / 零金额 / 无日期 / 缺摘要 均为 0",
}

# 结果词 → (样式, 提示)。词表来自 integrity.py，前端只显示不认颜色代码
_HINT = {
    "通过": ("ok", "✓ 正常"),
    "警告": ("warn", "! 关注"),
    "问题": ("bad", "✕ 异常"),
    "信息": ("mute", "—"),
    "跳过": ("mute", "未检"),
}

# 03 表的短表头：全称挂在 title 上，窄列放不下十一个字
_SHORT = {
    "是否超过重要性水平": "超重要性",
    "AI复核后修改": "AI 改判",
    "最终异常凭证": "最终异常",
}

# 03 表默认只给核心列，其余列折叠在「全部 31 列」后面
_OPTIONAL = {
    "业务群", "月份", "科目编码", "原科目", "币种", "原币金额", "审核人",
    "出纳签字人", "审核日期", "记账人", "系统名", "年度", "部门名称",
    "职员名称", "客户名称", "供应商名称", "项目名称", "业务员",
}

_KICKER = {
    "integrity": "一般检查 · 这本账能不能用",
    "profile": "专科检查 · 这本账在讲什么",
    "leads": "异常指标明细 · 命中的分录行",
}


# ============================================================================
# 小工具
# ============================================================================

def _asset(name: str) -> str:
    path = _ASSETS / name
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:  # 静默出一份没样式的报告比报错更糟
        raise FileNotFoundError(
            f"报告版式资源缺失：{path}。发布时 assets/ 必须跟着 features/ 一起走。") from exc


def _esc(text: Any) -> str:
    return html.escape(str(text if text is not None else ""))


def _rich(text: Any) -> str:
    """说明文字允许 **加粗**（只这一种标记），其余一律转义。"""
    escaped = _esc(text)
    escaped = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", escaped)
    return escaped.replace("\n", "<br>")


def _wan(value: Any) -> str:
    try:
        return f"{float(value) / 1e4:,.1f} 万"
    except (TypeError, ValueError):
        return "—"


def _num(value: Any) -> float:
    """把 "1,234.56" / "60.3%" / 数字 都读成 float；读不出来给 0。"""
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value if value is not None else "").replace(",", "").replace("%", "").strip()
    if not text:
        return 0.0
    try:
        return float(text)
    except ValueError:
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


def _compact_voucher(text: Any) -> str:
    """凭证号去掉「2025年1月-」这种月份前缀：制单日期那列已经有年月了。"""
    return re.sub(r"^\d{4}\s*年\s*\d{1,2}\s*月\s*[-－—]?\s*", "", str(text or "").strip())


def _badge_tone(column: str, text: str) -> str:
    """徽标色调：同一列的同一个词，全篇一个颜色。"""
    value = str(text or "").strip()
    if column in ("是否超过重要性水平",):
        return "warn" if value == "是" else "mute"
    if column in ("最终异常凭证",):
        return "bad" if value == "是" else "mute"
    if column in ("AI复核后修改",):
        return "warn" if value == "是" else "mute"
    if column in ("结果",):
        return {"通过": "ok", "警告": "warn", "问题": "bad",
                "信息": "info", "跳过": "mute"}.get(value, "mute")
    if value in ("通过", "正常"):
        return "ok"
    if value in ("警告", "关注"):
        return "warn"
    if value in ("问题", "异常", "是"):
        return "bad"
    return "mute"


# ============================================================================
# 抬头：条码与检验章
# ============================================================================

def _barcode(text: str) -> str:
    """一张只能看不能扫的条码：内容是文件名 + 生成时间的哈希。

    检验报告单上都有条码，这里用它当「报告编号」的视觉锚点。不冒充可扫的
    码——真要扫，扫出来的是一串哈希，没有意义。
    """
    digest = hashlib.sha1(text.encode("utf-8")).hexdigest()
    bits = bin(int(digest, 16))[2:].zfill(160)
    parts: List[str] = []
    x = 0.0
    for index, bit in enumerate(bits[:58]):
        width = 2.2 if bit == "1" else 1.0
        if index in (0, 1, 56, 57):          # 首尾各两条粗线当护线
            width = 2.2
        parts.append(f"<rect x='{x:.1f}' y='0' width='{width:.1f}' height='30'/>")
        x += width + 1.1
    return (f"<svg class='barcode' viewBox='0 0 {x:.0f} 30' role='img' "
            f"aria-label='报告编号条码（装饰，不可扫描）'>{''.join(parts)}</svg>")


def _seal() -> str:
    """朱红检验章：外圈「会计分录测试 · 检验专用章」，中间「只摆风险」。

    这句话是这份报告的立场：只出指标、不开处方。盖章的位置压在总检结论的
    右下角，和真的检验报告一个习惯。
    """
    return (
        "<svg class='seal' viewBox='0 0 200 200' role='img' "
        "aria-label='检验专用章：只摆风险'>"
        "<defs><path id='seal-arc' d='M38 122.6 A66 66 0 1 1 162 122.6'/></defs>"
        "<circle cx='100' cy='100' r='93' fill='none' stroke='currentColor' "
        "stroke-width='5'/>"
        "<circle cx='100' cy='100' r='81' fill='none' stroke='currentColor' "
        "stroke-width='1.3'/>"
        "<text class='seal-ring'><textPath href='#seal-arc' startOffset='50%' "
        "text-anchor='middle'>会计分录测试 · 检验专用章</textPath></text>"
        "<text class='seal-c' x='100' y='97' text-anchor='middle'>只摆</text>"
        "<text class='seal-c' x='100' y='136' text-anchor='middle'>风险</text>"
        "</svg>")


# ============================================================================
# 图表（SVG，全部用 CSS 变量取色）
# ============================================================================

def _svg_months(months: List[Dict[str, Any]]) -> str:
    """月度发生额：柱子看钱，折线看凭证数。借贷每月相等，画的是业务节律。"""
    if not months:
        return ""
    width, height = 1000, 300
    left, right, top, bottom = 62, 54, 34, 46
    plot_w, plot_h = width - left - right, height - top - bottom
    base = height - bottom

    values = [float(m.get("debit") or 0) / 1e4 for m in months]
    counts = [int(m.get("vouchers") or 0) for m in months]
    vmax, vstep = _axis(max(values) or 1.0)
    cmax, cstep = _axis(max(counts) or 1)

    slot = min(88.0, plot_w / len(months))
    x0 = left + (plot_w - slot * len(months)) / 2
    bar_w = min(38.0, slot * 0.42)
    peak = max(range(len(values)), key=lambda i: values[i]) if values else -1

    parts: List[str] = [
        f"<svg class='chart months' viewBox='0 0 {width} {height}' role='img' "
        f"aria-label='月度发生额与凭证张数'>"]

    ticks = int(round(vmax / vstep))
    for index in range(ticks + 1):
        frac = index / ticks
        y = base - frac * plot_h
        parts.append(f"<line class='grid' x1='{left}' y1='{y:.1f}' "
                     f"x2='{width - right}' y2='{y:.1f}'/>")
        parts.append(f"<text class='ax' x='{left - 10}' y='{y + 4:.1f}' "
                     f"text-anchor='end'>{vstep * index:,.0f}</text>")
        if cstep * index <= cmax:
            parts.append(f"<text class='ax ax2' x='{width - right + 10}' "
                         f"y='{y + 4:.1f}'>{cstep * index:,.0f}</text>")

    points = [(x0 + slot * (i + 0.5), base - (c / cmax) * plot_h)
              for i, c in enumerate(counts)]
    if len(points) > 1:
        parts.append("<path class='line' d='M"
                     + " L".join(f"{x:.1f} {y:.1f}" for x, y in points) + "'/>")

    for index, value in enumerate(values):
        cx = x0 + slot * (index + 0.5)
        h = max((value / vmax) * plot_h, 0.6)
        period = str(months[index].get("period", ""))
        tip = (f"{period}：借方 {value:,.0f} 万元 · {counts[index]:,} 张凭证 · "
               f"{int(months[index].get('rows') or 0):,} 行")
        parts.append(f"<rect class='bar{' peak' if index == peak else ''}' "
                     f"x='{cx - bar_w / 2:.1f}' y='{base - h:.1f}' "
                     f"width='{bar_w:.1f}' height='{h:.1f}' rx='3'>"
                     f"<title>{_esc(tip)}</title></rect>")
        parts.append(f"<text class='ax xlab' x='{cx:.1f}' y='{base + 19:.1f}' "
                     f"text-anchor='middle'>{_esc(period[5:])}</text>")
        if index == peak:
            parts.append(f"<text class='peaklab' x='{cx:.1f}' "
                         f"y='{base - h - 9:.1f}' text-anchor='middle'>"
                         f"{value:,.0f} 万</text>")
    for cx, cy in points:
        parts.append(f"<circle class='dot' cx='{cx:.1f}' cy='{cy:.1f}' r='3.1'/>")

    legend_y = height - 10
    parts.append(f"<rect class='bar' x='{left}' y='{legend_y - 9}' width='10' "
                 f"height='10' rx='2.5'/>")
    parts.append(f"<text class='ax' x='{left + 16}' y='{legend_y}'>"
                 f"借方发生额（万元，左轴）</text>")
    parts.append(f"<circle class='dot' cx='{left + 196}' cy='{legend_y - 4}' "
                 f"r='3.1'/>")
    parts.append(f"<text class='ax' x='{left + 206}' y='{legend_y}'>"
                 f"凭证张数（右轴）</text>")
    parts.append("</svg>")
    return "".join(parts)


def _svg_benford(side: str, info: Dict[str, Any]) -> str:
    """金额首位分布：每个数字两根柱（期望 / 实际），偏离最大的那个数字标红。"""
    first = info.get("first") or {}
    obs_raw = first.get("obs") or {}
    obs = {int(k): int(v) for k, v in obs_raw.items()}
    digits = list(range(1, 10))
    total = sum(obs.values()) or 1
    values = [obs.get(d, 0) / total for d in digits]
    exps = [math.log10(1 + 1 / d) for d in digits]          # 本福特首位律
    gaps = [abs(v - e) for v, e in zip(values, exps)]
    worst = max(range(len(digits)), key=lambda i: gaps[i]) if gaps else -1

    width, height = 470, 286
    left, right, top, bottom = 46, 12, 52, 46
    plot_h = height - top - bottom
    baseline = height - bottom
    peak = max(max(values or [0.0]), max(exps or [0.0])) or 0.01
    ystep = 0.05 if peak * 1.12 <= 0.5 else 0.1
    ymax = math.ceil(peak * 1.06 / ystep) * ystep
    step = (width - left - right) / len(digits)
    bar = min(12.0, step * 0.26)

    verdict = str(first.get("verdict") or "")
    tone = {"接近": "ok", "可接受": "ok", "边缘": "warn", "不可接受": "bad"}.get(verdict, "mute")
    parts: List[str] = [
        f"<svg class='chart benford' viewBox='0 0 {width} {height}' role='img' "
        f"aria-label='{_esc(side)}方金额首位分布'>",
        f"<text class='bf-title' x='{left - 8}' y='20'>{_esc(side)}方金额</text>",
        f"<text class='bf-sub' x='{left - 8}' y='39'>"
        f"{int(info.get('samples') or total):,} 个金额 · MAD "
        f"{float(first.get('mad') or 0):.4f}</text>",
    ]
    # 判读徽标：右上角，和 1.1 的结果列同一套词
    badge_w = 12 + 13 * len(verdict)
    parts.append(f"<rect class='bf-badge {tone}' x='{width - right - badge_w:.0f}' "
                 f"y='7' width='{badge_w}' height='22' rx='11'/>")
    parts.append(f"<text class='bf-badge-t {tone}' x='{width - right - badge_w / 2:.1f}' "
                 f"y='22.5' text-anchor='middle'>{_esc(verdict)}</text>")

    ticks = int(round(ymax / ystep))
    for index in range(ticks + 1):
        frac = index / ticks
        y = baseline - frac * plot_h
        parts.append(f"<line class='grid' x1='{left - 4}' y1='{y:.1f}' "
                     f"x2='{width - right}' y2='{y:.1f}'/>")
        parts.append(f"<text class='ax' x='{left - 10}' y='{y + 4:.1f}' "
                     f"text-anchor='end'>{ymax * frac * 100:.0f}%</text>")

    exp_x: List[float] = []
    obs_x: List[float] = []
    for index, digit in enumerate(digits):
        cx = left + step * (index + 0.5)
        exp_h = exps[index] / ymax * plot_h
        obs_h = values[index] / ymax * plot_h
        exp_x.append(cx - 2.5 - bar / 2)
        obs_x.append(cx + 2.5 + bar / 2)
        parts.append(
            f"<rect class='bf-exp' x='{cx - 2.5 - bar:.1f}' "
            f"y='{baseline - exp_h:.1f}' width='{bar:.1f}' height='{exp_h:.1f}' "
            f"rx='2'><title>首位 {digit} 期望 {exps[index] * 100:.1f}%</title></rect>")
        parts.append(
            f"<rect class='bf-obs{' dev' if index == worst else ''}' "
            f"x='{cx + 2.5:.1f}' y='{baseline - obs_h:.1f}' width='{bar:.1f}' "
            f"height='{obs_h:.1f}' rx='2'><title>首位 {digit} 实际 "
            f"{values[index] * 100:.1f}%（期望 {exps[index] * 100:.1f}%）</title></rect>")
        parts.append(f"<text class='ax xlab{' dev' if index == worst else ''}' "
                     f"x='{cx:.1f}' y='{baseline + 17:.1f}' "
                     f"text-anchor='middle'>{digit}</text>")

    if len(digits) > 1:
        parts.append("<path class='bf-exp-line' d='M" + " L".join(
            f"{x:.1f} {baseline - e / ymax * plot_h:.1f}"
            for x, e in zip(exp_x, exps)) + "'/>")
        parts.append("<path class='bf-obs-line' d='M" + " L".join(
            f"{x:.1f} {baseline - v / ymax * plot_h:.1f}"
            for x, v in zip(obs_x, values)) + "'/>")

    legend_y = height - 8
    parts.append(f"<rect class='bf-exp' x='{left - 4}' y='{legend_y - 9}' "
                 f"width='10' height='10' rx='2'/>")
    parts.append(f"<text class='ax' x='{left + 12}' y='{legend_y}'>本福特期望</text>")
    parts.append(f"<rect class='bf-obs' x='{left + 98}' y='{legend_y - 9}' "
                 f"width='10' height='10' rx='2'/>")
    parts.append(f"<text class='ax' x='{left + 114}' y='{legend_y}'>实际</text>")
    parts.append(f"<rect class='bf-obs dev' x='{left + 156}' y='{legend_y - 9}' "
                 f"width='10' height='10' rx='2'/>")
    parts.append(f"<text class='ax' x='{left + 172}' y='{legend_y}'>"
                 f"偏离最大的首位</text>")
    parts.append("</svg>")
    return "".join(parts)


def _arc(cx: float, cy: float, r0: float, r1: float, a0: float, a1: float) -> str:
    """环形扇区：角度从 12 点方向起、顺时针为正（弧度）。"""
    def point(radius: float, angle: float) -> Tuple[float, float]:
        return cx + radius * math.sin(angle), cy - radius * math.cos(angle)

    large = 1 if (a1 - a0) > math.pi else 0
    x0, y0 = point(r1, a0)
    x1, y1 = point(r1, a1)
    x2, y2 = point(r0, a1)
    x3, y3 = point(r0, a0)
    return (f"M{x0:.2f} {y0:.2f} A{r1:.1f} {r1:.1f} 0 {large} 1 {x1:.2f} {y1:.2f} "
            f"L{x2:.2f} {y2:.2f} A{r0:.1f} {r0:.1f} 0 {large} 0 {x3:.2f} {y3:.2f} Z")


def _svg_sunburst(items: List[Dict[str, Any]]) -> str:
    """金额构成旭日环：内环业务域，外环业务活动，弧长 = 借方发生额。"""
    if not items:
        return ""
    size = 430.0
    cx = cy = size / 2
    r_in, r_mid, r_out = 74.0, 122.0, 178.0

    groups: Dict[str, List[Dict[str, Any]]] = {}
    for item in items:
        groups.setdefault(str(item.get("域") or "其他"), []).append(item)
    domains = [d for d in _DOMAIN_ORDER if d in groups]
    domains += [d for d in groups if d not in _DOMAIN_ORDER]
    total = sum(float(i.get("金额") or 0) for i in items) or 1.0

    parts: List[str] = [
        f"<svg class='chart sunburst' viewBox='0 0 {size:.0f} {size:.0f}' "
        f"role='img' aria-label='金额构成：业务域与业务活动'>"]
    angle = 0.0
    for domain in domains:
        members = sorted(groups[domain], key=lambda i: -float(i.get("金额") or 0))
        amount = sum(float(i.get("金额") or 0) for i in members) or 0.0
        span = amount / total * math.tau
        cls = _DOMAIN_CLASS.get(domain, "d4")
        tip = (f"{domain}：{amount:,.0f} 元（{amount / total * 100:.1f}%）· "
               f"{len(members)} 个业务活动")
        parts.append(f"<path class='sb-in {cls}' "
                     f"d='{_arc(cx, cy, r_in, r_mid, angle, angle + span)}'>"
                     f"<title>{_esc(tip)}</title></path>")
        if span > 0.42:                                  # 弧够宽才放得下字
            mid = angle + span / 2
            tx = cx + (r_in + r_mid) / 2 * math.sin(mid)
            ty = cy - (r_in + r_mid) / 2 * math.cos(mid)
            parts.append(f"<text class='sb-in-t' x='{tx:.1f}' y='{ty + 4:.1f}' "
                         f"text-anchor='middle'>{_esc(domain)}</text>")
        cursor = angle
        for index, item in enumerate(members):
            value = float(item.get("金额") or 0)
            sub = value / total * math.tau
            if sub < 0.0035:                             # 太窄的扇区画出来只是一条毛边
                cursor += sub
                continue
            name = str(item.get("业务活动") or "")
            share = _num(str(item.get("金额占比") or "0").rstrip("%"))
            item_tip = (f"{name}（{domain}）：{value:,.0f} 元 · 占全账 {share:.1f}% · "
                        f"{int(item.get('凭证') or 0):,} 张凭证")
            shade = ("", " s2", " s3")[index % 3]
            parts.append(
                f"<path class='sb-out {cls}{shade}' "
                f"d='{_arc(cx, cy, r_mid + 2, r_out, cursor, cursor + sub)}'>"
                f"<title>{_esc(item_tip)}</title></path>")
            if sub > 0.16:                               # ≥2.6% 才标百分比
                mid = cursor + sub / 2
                tx = cx + (r_mid + r_out) / 2 * math.sin(mid)
                ty = cy - (r_mid + r_out) / 2 * math.cos(mid)
                deg = math.degrees(mid)
                if 90 < deg < 270:
                    deg -= 180
                parts.append(f"<text class='sb-out-t' x='{tx:.1f}' y='{ty + 4:.1f}' "
                             f"text-anchor='middle' "
                             f"transform='rotate({deg:.1f} {tx:.1f} {ty:.1f})'>"
                             f"{value / total * 100:.0f}%</text>")
            cursor += sub
        angle += span

    parts.append(f"<text class='sb-c1' x='{cx:.1f}' y='{cy - 6:.1f}' "
                 f"text-anchor='middle'>借方发生额</text>")
    parts.append(f"<text class='sb-c2' x='{cx:.1f}' y='{cy + 18:.1f}' "
                 f"text-anchor='middle'>{_wan(total)}</text>")
    parts.append("</svg>")
    return "".join(parts)


def _sunburst_legend(items: List[Dict[str, Any]]) -> str:
    """旭日环旁边的读法：三个域各一行，再给金额最大的几个活动。"""
    groups: Dict[str, List[Dict[str, Any]]] = {}
    for item in items:
        groups.setdefault(str(item.get("域") or "其他"), []).append(item)
    domains = [d for d in _DOMAIN_ORDER if d in groups]
    domains += [d for d in groups if d not in _DOMAIN_ORDER]
    total = sum(float(i.get("金额") or 0) for i in items) or 1.0

    domain_rows: List[str] = []
    for domain in domains:
        members = groups[domain]
        amount = sum(float(i.get("金额") or 0) for i in members)
        cls = _DOMAIN_CLASS.get(domain, "d4")
        domain_rows.append(
            f"<li class='lg-domain'><i class='sw {cls}'></i>"
            f"<b>{_esc(domain)}</b>"
            f"<span class='lg-n'>{len(members)} 个活动</span>"
            f"<span class='lg-a'>{amount:,.0f}</span>"
            f"<span class='lg-p'>{amount / total * 100:.1f}%</span></li>")
    top_rows: List[str] = []
    for item in sorted(items, key=lambda i: -float(i.get("金额") or 0))[:6]:
        cls = _DOMAIN_CLASS.get(str(item.get("域") or ""), "d4")
        top_rows.append(
            f"<li><i class='sw sm {cls}'></i>"
            f"<b>{_esc(str(item.get('业务活动') or ''))}</b>"
            f"<span class='lg-n'>{_esc(str(item.get('域') or ''))}</span>"
            f"<span class='lg-a'>{float(item.get('金额') or 0):,.0f}</span>"
            f"<span class='lg-p'>{_esc(str(item.get('金额占比') or ''))}</span></li>")
    return ("<div class='sb-legend'>"
            "<div class='sb-lg-h'>业务域</div>"
            f"<ul class='lg-list'>{''.join(domain_rows)}</ul>"
            "<div class='sb-lg-h'>金额最大的活动</div>"
            f"<ul class='lg-list'>{''.join(top_rows)}</ul>"
            "<p class='sb-tip'>弧长 = 借方发生额；外环同域的活动用同一色的深浅区分。"
            "悬停看金额与占比。</p></div>")


def _matrix(grid: Dict[str, Any]) -> str:
    """科目流向矩阵：行是产出、列是投入，底色是「这一列里有多少来自这一行」。"""
    subjects_all = [str(name) for name in (grid.get("subjects") or [])]
    if not subjects_all:
        return ("<div class='empty'>这一层没有跑成（缺上游「对方科目分析」的行表），"
                "矩阵画不出来。</div>")
    count_all = len(subjects_all)
    col_all = [float(v) for v in (grid.get("col_sum") or [0.0] * count_all)]
    row_all = [float(v) for v in (grid.get("row_sum") or [0.0] * count_all)]

    limit = 16
    order = sorted(range(count_all), key=lambda k: -(row_all[k] + col_all[k]))
    keep = order[:limit]
    dropped = count_all - len(keep)
    total_flow = sum(row_all) or 1.0
    covered = sum(row_all[k] for k in keep) / total_flow
    index_of = {k: pos for pos, k in enumerate(keep)}

    subjects = [subjects_all[k] for k in keep]
    col_sum = [col_all[k] for k in keep]
    total = len(subjects)

    cells: Dict[Tuple[int, int], Tuple[float, float, float]] = {}
    for item in grid.get("cells") or []:
        i, j, amount = int(item[0]), int(item[1]), float(item[2])
        if i not in index_of or j not in index_of:
            continue
        share_col = amount / col_all[j] if col_all[j] else 0.0
        share_row = amount / row_all[i] if row_all[i] else 0.0
        cells[(index_of[i], index_of[j])] = (amount, share_col, share_row)

    head = "".join(f"<th class='c'><span>{_esc(name)}</span></th>" for name in subjects)
    body: List[str] = []
    for i, name in enumerate(subjects):
        tds: List[str] = []
        for j in range(total):
            hit = cells.get((i, j))
            diag = " diag" if i == j else ""
            if not hit:
                tds.append(f"<td class='mx-cell zero{diag}' data-i='{i}' data-j='{j}'></td>")
                continue
            amount, share_col, share_row = hit
            text = (f"{share_col * 100:.0f}" if abs(share_col) >= 0.08
                    else ("−" if amount < 0 else ""))
            level = 0.0 if amount < 0 else min(1.0, math.sqrt(max(share_col, 0.0)) * 1.08)
            tds.append(
                f"<td class='mx-cell{diag}{' in' if abs(share_col) >= 0.5 else ''}"
                f"{' neg' if amount < 0 else ''}' data-i='{i}' data-j='{j}'"
                f" data-c='{share_col:.6f}' data-r='{share_row:.6f}'"
                f" data-a='{amount:.2f}' data-rn='{_esc(name)}'"
                f" data-cn='{_esc(subjects[j])}'"
                f" style='--lv:{level:.3f}'>{text}</td>")
        body.append(f"<tr><th class='r'>{_esc(name)}</th>{''.join(tds)}</tr>")

    foot = "".join(f"<td class='mx-foot'>{'100' if col_sum[j] else '—'}</td>"
                   for j in range(total))
    tail = (f"只画往来最密的 {len(subjects)} 个科目，覆盖全部往来的 {covered * 100:.1f}%；"
            f"其余 {dropped} 个科目的格子都在 1% 以下，逐格看没有信息量。"
            if dropped else "")
    hint = ("格子里的数字是<b>这一列里</b>来自这一行的百分比（不到 8% 只给底色），"
            "底行可以核对每列都是 100。悬停看金额与两个占比。"
            + (f"<br>{tail}" if tail else ""))
    return ("<div class='mx-hint'>" + hint + "</div>"
            f"<div class='mx-wrap'><table class='mx'>"
            f"<colgroup><col style='width:128px'>{'<col>' * total}</colgroup><thead><tr>"
            f"<th class='corner'>产出 ↓ ／ 投入 →</th>{head}</tr></thead>"
            f"<tbody>{''.join(body)}</tbody>"
            f"<tfoot><tr><th class='r'>构成之和</th>{foot}</tr></tfoot></table></div>")


def _svg_tree(tree: Dict[str, Any]) -> str:
    """连接树：几何由上游算好（x / y / w），这里只画连线与节点。"""
    nodes = tree.get("nodes") or []
    width = float(tree.get("width") or 600)
    height = float(tree.get("height") or 300)
    parts: List[str] = [
        f"<svg class='chart tree' viewBox='0 0 {width:.0f} {height:.0f}' "
        f"style='max-width:{width * 1.5:.0f}px' "
        f"role='img' aria-label='{_esc(str(tree.get('title') or '科目连接树'))}'>",
        "<g class='tr-lines'>",
    ]

    def box_w(node: Dict[str, Any]) -> float:
        return min(142.0, max(78.0, 12.6 * len(str(node.get("name") or "")) + 56.0))

    for index, node in enumerate(nodes):
        parent = int(node.get("parent", -1))
        if parent < 0:
            continue
        above = nodes[parent]
        x1 = float(above["x"]) + box_w(above)
        y1, x2, y2 = float(above["y"]), float(node["x"]), float(node["y"])
        mid = (x1 + x2) / 2
        flag = str(node.get("flag") or "stop")
        dash = " dash" if flag in ("again", "sum") else ""
        parts.append(
            f"<path class='tr-link f-{flag}{dash}' data-i='{index}' "
            f"d='M{x1:.1f} {y1:.1f} C{mid:.1f} {y1:.1f} {mid:.1f} {y2:.1f} "
            f"{x2:.1f} {y2:.1f}'/>")
    parts.append("</g><g class='tr-nodes'>")

    def chain_of(index: int) -> List[str]:
        chain: List[str] = []
        cursor = index
        guard = 0
        while cursor >= 0 and guard < 64:
            chain.append(str(cursor))
            cursor = int(nodes[cursor].get("parent", -1))
            guard += 1
        return chain

    for index, node in enumerate(nodes):
        flag = str(node.get("flag") or "stop")
        w = box_w(node)
        x = float(node["x"])
        y = float(node["y"]) - 13.0
        value = float(node.get("share") or 0) * 100
        pct = ("根节点" if flag == "root"
               else "≈0%" if abs(value) < 0.5 else f"{value:.0f}%")
        name = str(node.get("name") or "")
        tip = (f"{name}（{pct}）" if flag == "root" else f"{name} · 占上一层 {pct}")
        dash = " dash" if flag in ("again", "sum") else ""
        parts.append(
            f"<g class='tr-node f-{flag}' data-i='{index}' data-nm='{_esc(name)}' "
            f"data-tip='{_esc(tip)}' data-chain='{','.join(chain_of(index))}'>")
        parts.append(f"<rect class='tr-box{dash}' x='{x:.1f}' y='{y:.1f}' "
                     f"width='{w:.1f}' height='26' rx='7'/>")
        parts.append(f"<text class='tr-name' x='{x + 11:.1f}' "
                     f"y='{float(node['y']):.1f}'>{_esc(name)}</text>")
        if flag != "root":
            text = "≈0%" if abs(value) < 0.5 else f"{value:.0f}%"
            parts.append(f"<text class='tr-pct' x='{x + w - 11:.1f}' "
                         f"y='{float(node['y']):.1f}' text-anchor='end'>{text}</text>")
        parts.append("</g>")
    parts.append("</g></svg>")
    return "".join(parts)


def _tree(trees: List[Dict[str, Any]], labels: Dict[str, Any]) -> str:
    if not trees:
        return ("<div class='empty'>这一层没有跑成（缺上游「对方科目分析」的行表），"
                "连接图谱画不出来。</div>")
    tabs: List[str] = []
    panes: List[str] = []
    for index, tree in enumerate(trees):
        on = " on" if index == 0 else ""
        title = str(tree.get("title") or "")
        meta = f"{tree.get('root')} · {len(tree.get('nodes') or []) - 1} 个连接"
        tabs.append(f"<button type='button' class='tr-tab{on}' data-tr='{index}' "
                    f"title='{_esc(title)}｜{_esc(meta)}'>"
                    f"<b>{_esc(title)}</b><span>{_esc(meta)}</span></button>")
        panes.append(f"<div class='tr-pane{on}' data-tr='{index}'>"
                     f"<div class='tr-cap'>{_esc(title)} · "
                     f"{_esc(str(tree.get('root') or ''))}</div>{_svg_tree(tree)}</div>")
    flags = {str(node.get("flag")) for tree in trees
             for node in (tree.get("nodes") or [])}
    legend = ["<span><i class='lg-open'></i>继续展开</span>",
              "<span><i class='lg-stop'></i>止（清晰科目 / 损益）</span>",
              "<span><i class='lg-cycle'></i>环（回到路径上方）</span>",
              "<span><i class='lg-rev'></i>逆向往来</span>",
              "<span><i class='lg-sum'></i>其余科目合并</span>"]
    if "neg" in flags:
        legend.insert(3, "<span><i class='lg-neg'></i>成本费用（负）</span>")
    return (f"<div class='tr-wrap'><div class='tr-tabs'>{''.join(tabs)}</div>"
            f"<div class='tr-panes'>{''.join(panes)}</div>"
            f"<div class='tr-legend'>{''.join(legend)}</div>"
            f"<p class='tr-more'>悬停任一节点，把从根到它的整条来路点亮；"
            f"节点右边是它在上一层构成里占多少，不是全账占比。</p></div>")


# ============================================================================
# 通用表
# ============================================================================

def _table(table: Dict[str, Any], cls: str = "") -> str:
    columns = [str(c) for c in (table.get("columns") or [])]
    rows = table.get("rows") or []
    if not columns:
        return ""
    numeric = set(table.get("numeric") or [])
    badges = set(table.get("badges") or [])
    bars = table.get("bars") or {}
    heats = set(table.get("heats") or [])
    widths = table.get("widths") or []
    scale = float(table.get("bar_scale") or 100.0) or 100.0

    classes = ["tbl"]
    if table.get("dense"):
        classes.append("dense")
    if table.get("print_only"):
        classes.append("print-only")
    if table.get("screen_only"):
        classes.append("screen-only")
    if cls:
        classes.append(cls)

    colgroup = ""
    if widths:
        colgroup = "<colgroup>" + "".join(
            f"<col style='width:{_esc(w)}'>" for w in widths) + "</colgroup>"

    head = "".join(
        f"<th class='{'num' if i in numeric else ''}' data-i='{i}'>"
        f"{_esc(_SHORT.get(name, name))}</th>"
        for i, name in enumerate(columns))

    body: List[str] = []
    for row in rows:
        tds: List[str] = []
        for i, name in enumerate(columns):
            raw = row[i] if i < len(row) else ""
            text = str(raw if raw is not None else "")
            cell_cls: List[str] = []
            if i in numeric:
                cell_cls.append("num")
            inner = _esc(text)
            if i in badges:
                tone = _badge_tone(name, text)
                inner = f"<span class='badge {tone}'>{_esc(text)}</span>"
            elif i in bars:
                frac = max(0.0, min(1.0, _num(text) / scale))
                inner = (f"<span class='cellbar'><i style='width:{frac * 100:.1f}%'></i>"
                         f"<b>{_esc(text)}</b></span>")
            elif i in heats:
                level = max(0.0, min(1.0, _num(text)))
                cell_cls.append("heat")
                inner = f"<span class='heatcell' style='--lv:{level:.3f}'>{_esc(text)}</span>"
            attrs = f" class='{' '.join(cell_cls)}'" if cell_cls else ""
            tds.append(f"<td{attrs}>{inner}</td>")
        body.append(f"<tr>{''.join(tds)}</tr>")

    return (f"<div class='tbl-wrap'><table class='{' '.join(classes)}'>"
            f"{colgroup}<thead><tr>{head}</tr></thead>"
            f"<tbody>{''.join(body)}</tbody></table></div>")


def _leads_block(block: Dict[str, Any]) -> str:
    """03 的线索表：分段筛选 + 搜索 + 排序 + 核心列/全列 + 点行还原凭证 + 导出。"""
    table = block.get("table") or {}
    export = block.get("export") or {}
    segments = block.get("segments") or []
    columns = [str(c) for c in (table.get("columns") or [])]
    rows = table.get("rows") or []
    if not columns or not rows:
        return ""
    numeric = set(table.get("numeric") or [])
    index = {name: i for i, name in enumerate(columns)}
    over_at = index.get("是否超过重要性水平", -1)
    final_at = index.get("最终异常凭证", -1)
    voucher_at = index.get("凭证编号", -1)

    head: List[str] = []
    for i, name in enumerate(columns):
        cls = ["sortable"]
        if i in numeric:
            cls.append("num")
        if i == 0:
            cls.append("sticky")
        if name in _OPTIONAL:
            cls.append("opt")
        head.append(f"<th class='{' '.join(cls)}' data-i='{i}' "
                    f"data-num='{1 if i in numeric else 0}' title='{_esc(name)}'>"
                    f"{_esc(_SHORT.get(name, name))}<i class='sort'></i></th>")

    body: List[str] = []
    for row in rows:
        over = str(row[over_at]) if over_at >= 0 else ""
        final = str(row[final_at]) if final_at >= 0 else ""
        vid = str(row[voucher_at]) if voucher_at >= 0 else ""
        cells: List[str] = []
        for i, name in enumerate(columns):
            raw = row[i] if i < len(row) else ""
            text = str(raw if raw is not None else "")
            cls: List[str] = []
            if i == 0:
                cls.append("sticky")
            if i in numeric:
                cls.append("num")
            if name in _OPTIONAL:
                cls.append("opt")
            shown = text
            title = ""
            if name in ("凭证编号", "凭证号", "凭证字号") and text:
                shown = _compact_voucher(text)
                title = text
            if name in ("是否超过重要性水平", "AI复核后修改", "最终异常凭证"):
                inner = (f"<span class='badge {_badge_tone(name, text)}'>"
                         f"{_esc(text)}</span>")
            else:
                inner = _esc(shown)
            attrs = f" class='{' '.join(cls)}'" if cls else ""
            if title:
                attrs += f" title='{_esc(title)}'"
            elif len(text) > 16:        # 窄列里会被截断的长文本：悬停给全文
                attrs += f" title='{_esc(text)}'"
            cells.append(f"<td{attrs}>{inner}</td>")
        body.append(f"<tr data-over='{_esc(over)}' data-final='{_esc(final)}' "
                    f"data-vid='{_esc(vid)}'>{''.join(cells)}</tr>")

    seg_html = "".join(
        f"<button type='button' class='seg{' on' if s.get('on') else ''}' "
        f"data-leads-filter='{_esc(s.get('value'))}'>{_esc(s.get('label'))}</button>"
        for s in segments)
    total = int(export.get("total") or len(rows))
    shown = int(export.get("shown") or len(rows))
    opt_count = sum(1 for name in columns if name in _OPTIONAL)
    core_count = len(columns) - opt_count

    payload = json.dumps({
        "columns": columns,
        "rows": export.get("rows") or [],
        "name": export.get("name") or "异常线索.csv",
        "total": total,
        "shown": shown,
    }, ensure_ascii=False, default=str).replace("</", "<\\/")

    print_table = block.get("print_table") or {}
    print_html = ""
    if print_table.get("columns"):
        print_html = (_table(print_table, "leads-print")
                      + (f"<p class='print-note'>{_rich(print_table.get('print_note'))}</p>"
                         if print_table.get("print_note") else ""))

    return (
        "<div class='leads'>"
        "<div class='tblbar'>"
        f"<div class='segs'>{seg_html}</div>"
        "<label class='search'><span>⌕</span>"
        "<input id='lead-search' type='search' "
        f"placeholder='{_esc((table.get('filter') or {}).get('placeholder') or '搜索')}'>"
        "</label>"
        f"<span id='lead-count' class='count'>表内 {shown:,} 行 / 全量 {total:,} 行</span>"
        "<span class='grow'></span>"
        f"<button type='button' id='btn-cols' class='ghost' aria-pressed='false'>"
        f"全部 {len(columns)} 列</button>"
        "<button type='button' id='btn-export' class='ghost'>导出 CSV</button>"
        "<button type='button' id='btn-print' class='ghost'>打印</button>"
        "</div>"
        f"<div class='tbl-wrap leads-wrap' "
        f"style='max-height:{_esc(table.get('max_h') or '520px')}'>"
        f"<table id='leads-table' class='tbl dense leads-tbl'>"
        f"<thead><tr>{''.join(head)}</tr></thead>"
        f"<tbody>{''.join(body)}</tbody></table></div>"
        f"<p class='leads-hint'>默认给 {core_count} 个核心列"
        f"（点「全部 {len(columns)} 列」展开其余 {opt_count} 列）；"
        f"<b>点任意一行</b>把这张凭证被标出的分录按借贷两栏还原。"
        f"表内 {shown:,} 行是取样（最终异常优先、每张凭证最多 2 行），"
        f"导出 CSV 含全部 {total:,} 行。</p>"
        f"{print_html}"
        f"<script id='leads-data' type='application/json'>{payload}</script>"
        "</div>")


# ============================================================================
# 块 / 节
# ============================================================================

def _with_reference(table: Dict[str, Any]) -> Dict[str, Any]:
    """1.1 的检查表补两列：参考区间与提示。

    区间只给 integrity.py 里定义过正常值的检查项（0 缺号 / 差 0 / 四项全 0），
    其余写「—」——不替没定义过阈值的东西编一个区间。提示列只是把「结果」那一列
    换成检验报告的说法（正常 / 关注 / 异常），不改判定。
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
        _tone, hint = _HINT.get(result, ("mute", "—"))
        rows.append([name, result, value, _REF_RANGE.get(name, "—"), hint, note])
    out = dict(table)
    out["columns"] = ["检查项", "结果", "数值", "参考区间", "提示", "说明"]
    out["rows"] = rows
    out["badges"] = [1, 4]
    out["numeric"] = []
    out["widths"] = ["12%", "8%", "23%", "19%", "8%", "30%"]
    return out


def _block_html(block: Dict[str, Any]) -> str:
    pieces: List[str] = []
    heading = str(block.get("heading") or "")
    anchor = str(block.get("anchor") or "")
    attrs = f" id='{_esc(anchor)}'" if anchor else ""

    if block.get("segments") or block.get("export"):
        pieces.append(_leads_block(block))
    if block.get("table"):
        pieces.append(_table(_with_reference(block["table"])))
    if block.get("months"):
        pieces.append(f"<figure class='fig'>{_svg_months(block['months'])}"
                      f"<figcaption>借贷两侧每月都相等（不平衡的月份进不了这张图），"
                      f"所以只画一侧：柱子看钱在哪几个月堆起来，"
                      f"折线看凭证在几月变碎。</figcaption></figure>")
    if block.get("charts"):
        cards = "".join(
            f"<div class='bf-card'>{_svg_benford(str(c.get('side') or ''), c.get('data') or {})}</div>"
            for c in block["charts"])
        pieces.append(f"<div class='bf-grid'>{cards}</div>")
    if block.get("composition"):
        items = block["composition"]
        pieces.append(f"<div class='sb-wrap'>{_svg_sunburst(items)}"
                      f"{_sunburst_legend(items)}</div>")
    if block.get("matrix"):
        pieces.append(_matrix(block["matrix"]))
    if block.get("trees"):
        pieces.append(_tree(block["trees"], block.get("labels") or {}))
    if block.get("placeholder"):
        pieces.append(f"<div class='empty'>{_rich(block['placeholder'])}</div>")

    note = (f"<p class='blk-note'>{_rich(block['note'])}</p>"
            if block.get("note") else "")
    return (f"<div class='blk'{attrs}>"
            f"<div class='blk-h'><h3>{_esc(heading)}</h3>"
            f"<button type='button' class='fold' aria-expanded='true'>收起</button></div>"
            f"{note}<div class='blk-body'>{''.join(pieces)}</div></div>")


def _section_html(section: Dict[str, Any]) -> str:
    sid = str(section.get("id") or "")
    no = str(section.get("no") or "")
    kicker = _KICKER.get(sid, "")
    stats = section.get("stats") or []
    stats_html = ""
    if stats:
        items = "".join(f"<div class='mini'><span>{_esc(s.get('label'))}</span>"
                        f"<b>{_esc(s.get('value'))}</b></div>" for s in stats)
        stats_html = f"<div class='minis'>{items}</div>"

    subnav = section.get("subnav") or []
    sub_html = ""
    if subnav:
        links = "".join(f"<a href='{_esc(item.get('href'))}'>{_esc(item.get('label'))}</a>"
                        for item in subnav)
        sub_html = f"<nav class='subnav'>{links}</nav>"

    headline = (f"<p class='headline'>{_rich(section['headline'])}</p>"
                if section.get("headline") else "")
    blocks = "".join(_block_html(block) for block in (section.get("blocks") or []))
    notes = section.get("footnotes") or []
    foot = ""
    if notes:
        items = "".join(f"<li>{_rich(note)}</li>" for note in notes)
        foot = f"<div class='sec-foot'><div class='sec-foot-h'>备注</div><ol>{items}</ol></div>"

    return (f"<section class='sec' id='s-{_esc(sid)}'>"
            f"<header class='sec-head'><div class='sec-no'>{_esc(no)}</div>"
            f"<div class='sec-tt'>"
            + (f"<div class='kicker'>{_esc(kicker)}</div>" if kicker else "")
            + f"<h2>{_esc(section.get('title') or '')}</h2>"
            + (f"<p class='sec-note'>{_rich(section['note'])}</p>"
               if section.get("note") else "")
            + f"{sub_html}{stats_html}{headline}</div></header>"
            f"<div class='sec-body'>{blocks}</div>{foot}</section>")


# ============================================================================
# 封面：抬头 + 体检者信息 + 总检结论 + 核心指标 + 检验章
# ============================================================================

def _period(model: Dict[str, Any]) -> str:
    months: List[Dict[str, Any]] = []
    for section in model.get("sections") or []:
        for block in section.get("blocks") or []:
            if block.get("months"):
                months = block["months"]
                break
        if months:
            break
    if not months:
        return "—"
    return f"{months[0].get('period')} – {months[-1].get('period')}（{len(months)} 个月）"


def _cover(model: Dict[str, Any]) -> str:
    file_name = str(model.get("file") or "")
    generated = str(model.get("generated_at") or "")
    digest = hashlib.sha1((file_name + generated).encode("utf-8")).hexdigest()
    serial = "ET-" + re.sub(r"\D", "", generated)[:12] + "-" + digest[:4].upper()

    meta = str(model.get("meta") or "")
    scale = meta.split(" · ")[0] if meta else "—"
    verdict = model.get("verdict") or {}
    tone = str(verdict.get("tone") or "ok")
    kpis = model.get("kpis") or []
    kpi_html = "".join(
        f"<div class='kpi{' bad' if k.get('tone') == 'bad' else ''}'>"
        f"<span>{_esc(k.get('label'))}</span>"
        f"<b>{_esc(k.get('value'))}</b>"
        f"<small>{_esc(k.get('note'))}</small></div>" for k in kpis)

    fields = [
        ("姓名", file_name or "（未命名账套）"),
        ("体检编号", serial),
        ("体检日期", generated or "—"),
        ("期间", _period(model)),
        ("送检", scale),
        ("科室", "会计分录测试科"),
        ("主检", "程序直出 + AI 复核"),
        ("报告性质", "只摆风险，不给建议"),
    ]
    info = "".join(f"<div class='fld'><span>{_esc(k)}</span><b>{_esc(v)}</b></div>"
                   for k, v in fields)

    return (
        "<header class='cover'>"
        "<div class='masthead'>"
        "<div class='mast-l'>"
        "<div class='org'>会计分录测试 · 检验报告单</div>"
        "<div class='org-sub'>ENTRY TEST · 序时账分录异常检验 · 版式 v3</div>"
        "</div>"
        f"<div class='mast-r'>{_barcode(file_name + generated)}"
        f"<div class='serial'>{_esc(serial)}</div></div>"
        "</div>"
        f"<div class='info'>{info}</div>"
        f"<div class='verdict {tone}'>"
        "<div class='v-mark'>总检</div>"
        f"<div class='v-text'><b>{_rich(verdict.get('text'))}</b>"
        "<span>结论只摆事实：判据与阈值在技术报告里；查什么、怎么查由项目组判断。</span>"
        "</div>"
        f"{_seal()}"
        "</div>"
        "<div class='kpis-h'>核心指标</div>"
        f"<div class='kpis'>{kpi_html}</div>"
        "<ul class='notice'>"
        "<li><b>只摆风险，不给建议。</b>每条线索自带统计量，"
        "「为什么可疑」是能读的；没有综合得分，也不开处方。</li>"
        "<li><b>口径与 v1 / v2 一致。</b>同一份模型、同一批数，只换呈现。</li>"
        "<li><b>点 03 表任意一行</b>，把这张凭证被标出的分录按借贷两栏还原。</li>"
        "</ul>"
        "</header>")


def _nav(sections: Sequence[Dict[str, Any]]) -> str:
    links = "".join(
        f"<a href='#s-{_esc(s.get('id'))}'>"
        f"<b>{_esc(s.get('no'))}</b><span>{_esc(s.get('title'))}</span></a>"
        for s in sections)
    return (f"<nav class='toc'><div class='toc-in'>{links}</div>"
            f"<div class='toc-tools'>"
            f"<button type='button' id='btn-top' class='ghost'>回到顶部</button>"
            f"</div><i class='prog' id='toc-prog'></i></nav>")


def _footer(model: Dict[str, Any]) -> str:
    generated = str(model.get("generated_at") or "")
    return (
        "<footer class='foot'>"
        "<div class='signs'>"
        "<div class='sign'><span>主检</span><i></i><b>程序直出</b></div>"
        "<div class='sign'><span>复核</span><i></i><b>AI 复核</b></div>"
        "<div class='sign'><span>签发</span><i></i><b>项目组</b></div>"
        f"<div class='sign'><span>报告日期</span><i></i><b>{_esc(generated)}</b></div>"
        "</div>"
        "<p class='fine'>本报告只出指标、不开处方：判据、阈值与为什么这么取，"
        "在技术报告里；这里只列「是什么、在哪几行」。结论要人来下。</p>"
        "<p class='fine'>金额口径：借方发生额（借贷相等，取一侧）；"
        "占比按各表自己的分母算，跨表不可直接相加。"
        "本福特只作背景判断，不产生线索。</p>"
        "</footer>")


def _drawer() -> str:
    return (
        "<div class='drawer' id='drawer' aria-hidden='true' role='dialog' "
        "aria-labelledby='drawer-title'>"
        "<div class='veil'></div>"
        "<div class='panel'>"
        "<header><div><div class='d-kicker'>凭证还原</div>"
        "<b id='drawer-title'>分录明细</b>"
        "<span id='drawer-sub'></span></div>"
        "<button class='x' type='button' aria-label='关闭'>✕</button></header>"
        "<div class='body' id='drawer-body'></div></div></div>"
        "<div class='tip' id='tip' role='tooltip' aria-hidden='true'></div>")


# ============================================================================
# HTML
# ============================================================================

def to_html_v3(model: Dict[str, Any]) -> str:
    """把 report.build() 的模型渲染成 v3 单文件 HTML。

    样式与脚本在 assets/ 里、渲染时内联：产物仍是单文件，不引任何外链。
    图与表全部由 Python 渲染成 HTML/SVG，脚本只做锦上添花（目录高亮、折叠、
    悬停提示、03 表的搜索/筛选/排序/凭证还原、导出、打印），禁用后报告照样完整可读。
    """
    sections = model.get("sections") or []
    css = _asset("report_v3.css")
    js = _asset("report_v3.js")
    title = f"{model.get('title') or '会计分录测试报告'} · {model.get('file') or ''}".strip()
    body = (_cover(model) + _nav(sections)
            + "".join(_section_html(section) for section in sections)
            + _footer(model) + _drawer())
    return (
        "<!doctype html>\n<html lang='zh-CN'>\n<head>\n"
        "<meta charset='utf-8'>\n"
        "<meta name='viewport' content='width=device-width,initial-scale=1'>\n"
        f"<title>{_esc(title)}</title>\n<style>\n{css}\n</style>\n</head>\n"
        f"<body>\n<div class='sheet'>\n{body}\n</div>\n<script>\n{js}\n</script>\n"
        "</body>\n</html>\n")
