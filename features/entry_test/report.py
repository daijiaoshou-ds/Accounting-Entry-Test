# -*- coding: utf-8 -*-
"""会计分录测试报告（HTML）。

这份东西的读者是项目组：先证账能用（完整性），再讲账在讲什么（画像），最后才是
线索。顺序就是读的顺序，一屏一件事。

四条排版上的决定，都是被"看不懂"逼出来的：

1. **完整性只留四行**。逐月逐序列列十几二十行，人看到一片"通过"就翻过去了，真正
   异常的那一行反而被淹掉；异常写进「说明」里，点名到月。
2. **画像拆成两节**：总览回答"做了哪些活动、多少钱、谁记的"，集中度回答"这个
   活动是不是少数几张凭证撑起来的"。挤在一张十几列的表里，两件事互相盖住。
3. **本福特放在第一节当背景，不当线索**。它能说明"这份账的数字整体像不像自然
   长出来的"，但指不出哪一笔有问题；统计上有说服力、审计上没有指向性。所以它只
   进「总体完整性」1.2，不进异常清单、不标凭证行。
4. **线索分块报，且每块只给总览**。每块各管一段（金额、活动内的科目、科目对、
   冲销），合在一张表里会让人以为它们可比。每层只给"几条、几张、多少钱、
   最突出的是哪一件"——一条线索的证据要占三四行，几十条就把报告变成一张
   没人读完的表，具体是哪几张归 Excel。
5. **凭证明细不进 HTML**（一屏几十个凭证号没人看）。Excel 也不是"报告的附件"：
   它就是用户传进来的那份账，末尾多了「是否异常」「异常原因」几列，筛一下就是
   全部问题凭证——报告回答"该怎么看"，表格回答"是哪几行"。

报告是**自包含**的：样式内联、图是 SVG、不引任何外链，一个文件发出去就能看，
也能用浏览器的"打印成 PDF"。脚本只做锦上添花的事（目录高亮、折叠、表内搜索、
导出、回到顶部、打印）；它不参与排版，禁用后报告照样完整可读——它是发给客户、
要归档的东西，不能因为对方禁了脚本就变成白页。

样式与脚本的源码在 `assets/report.css`、`assets/report.js`，`to_html` 时内联。
"""

from __future__ import annotations

import html
import json
import math
import re
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import benford as benford_mod
from . import detail as detail_mod
from . import leads as lead_mod

# 结果词 → 语气
TONE = {"通过": "ok", "信息": "mute", "跳过": "mute", "警告": "warn", "问题": "bad",
        "高": "bad", "中": "warn", "低": "mute",
        # 03 表的三列是/否：是=该先看 / 被 AI 改过 / 最终异常，否=没到线或没改
        "是": "warn", "否": "mute"}

# 03 表的列宽（px）。原账三十几列，等比分配会让"金额"和"备注"一样宽；
# 给每个常见列一个按内容定的宽，认不出来的按名字猜，再兜底 96px。
_COLUMN_WIDTH = {
    "制单日期": 100, "月份": 58, "凭证编号": 160, "凭证号": 120, "凭证字号": 150,
    "摘要": 320, "科目编码": 110, "一级科目": 130, "科目名称": 160, "会计科目": 150,
    "借方金额": 118, "贷方金额": 118, "原币金额": 118,
    "业务群": 86, "业务分类": 100, "异常原因": 280,
    "是否超过重要性水平": 116, "AI复核后修改": 116, "最终异常凭证": 116,
    "制单人": 80, "审核人": 80, "记账人": 80, "主管签字人": 92, "出纳签字人": 92,
    "审核日期": 100, "系统名": 100, "年度": 62, "币种": 58, "备注": 160,
    "部门名称": 100, "职员名称": 90, "客户名称": 150, "供应商名称": 150,
    "项目名称": 120, "业务员": 76, "会计分录特征": 200, "置信度": 70, "判定来源": 80,
}


def _col_width(name: str) -> int:
    if name in _COLUMN_WIDTH:
        return _COLUMN_WIDTH[name]
    if "日期" in name:
        return 100
    if "金额" in name:
        return 118
    if "摘要" in name or "备注" in name:
        return 240
    if "科目" in name:
        return 150
    return 96

# 异常线索表在报告里最多显示这么多行；全量随文件内嵌，供「导出 Excel」
LEAD_TABLE_LIMIT = 200

# 打印时只留证据列：A4 内宽放不下原账三十几列，硬塞的结果是每列都被压成一条缝。
# 凭证号、摘要、科目、借贷、异常原因保留，日期/人员/部门这类核对方便但不必印的列去掉。
_PRINT_KEEP = ("异常原因", "是否超过重要性水平", "AI复核后修改", "最终异常凭证",
               "凭证编号", "凭证字号", "凭证号", "摘要",
               "一级科目", "会计科目", "科目名称", "借方金额", "贷方金额")

# 纸上各列的相对宽度。按名字给，不按顺序数：不同账套的列名可能多一个少一个，
# 归一化到 100% 后，异常原因和摘要拿到大头，是/否徽章只占一条。
_PRINT_WEIGHT = {
    "异常原因": 21, "是否超过重要性水平": 6, "AI复核后修改": 8,
    "最终异常凭证": 6, "凭证编号": 9, "凭证字号": 9, "凭证号": 9,
    "摘要": 14, "一级科目": 8, "会计科目": 8, "科目名称": 8,
    "借方金额": 10, "贷方金额": 10,
}


def _print_widths(columns: Sequence[str]) -> Dict[str, float]:
    """打印列宽：按 `_PRINT_WEIGHT` 归一化到 100%。"""
    weights = [float(_PRINT_WEIGHT.get(str(c), 8.0)) for c in columns]
    total = sum(weights) or 1.0
    return {str(c): weight / total * 100.0 for c, weight in zip(columns, weights)}

# 这些列的内容长，给最小宽度，免得被挤成一列一个字
_WIDE = {"证据", "建议程序", "说明", "判读", "主要对手方"}

def _money(value: Any) -> str:
    try:
        return f"{float(value):,.2f}"
    except (TypeError, ValueError):
        return str(value or "")


def _wan(value: Any) -> str:
    """元 → 万元，报告里的数字卡用这个口径。"""
    try:
        return f"{float(value) / 1e4:,.1f} 万"
    except (TypeError, ValueError):
        return "—"


# ============================================================================
# 报告模型
# ============================================================================

def build(state: Dict[str, Any], integrity: Dict[str, Any], profile: Dict[str, Any],
          leads_doc: Optional[Dict[str, Any]] = None,
          table=None,
          review: Optional[Dict[str, Any]] = None,
          generated_at: Optional[str] = None) -> Dict[str, Any]:
    """把各阶段的结果拼成报告模型。渲染器只认这个结构。

    `review` 是 AI 复核统计（`cards.apply` 的 stats）。传了就把复核并进 03 节：
    03 表用「AI复核后修改」「最终异常凭证」两列标出改判与最终结果，KPI/结论
    按"复核后"的口径解释——不再单独开一节。
    """
    leads_doc = leads_doc or {}
    quality = integrity.get("quality") or {}
    activities = profile.get("activities") or []
    months = integrity.get("months") or []
    items = leads_doc.get("leads") or []
    # 全部线索都进 03 节同一张表，靠「是否超过重要性水平」一列区分。KPI 的"线索"
    # 也报全部——筛不筛是读者的事，报告不预先替他分两拨。
    errors = leads_doc.get("errors") or {}
    file_name = (state.get("input") or {}).get("filename") or ""

    problems, warnings = integrity.get("problems", 0), integrity.get("warnings", 0)
    if problems:
        verdict, tone = f"完整性有 {problems} 项问题，先看第一节", "bad"
    elif warnings:
        verdict, tone = f"完整性通过，{warnings} 项警告", "warn"
    else:
        verdict, tone = "完整性通过", "ok"
    # 有问题的账别说"都平衡"：不平的那一项就在下面第三行，两句话自相矛盾
    if months and not problems:
        verdict += f" · {len(months)} 个月借贷都平衡"
    # 最终异常：超过重要性水平、且没被 AI 拒。程序直出 / 未复核的线索 AI 没拒，
    # 按原判算；误报不参与。一张凭证上任意一条达标就算这张凭证最终异常。
    final_items = [item for item in items
                   if not item.get("未达重要性水平")
                   and str(item.get("复核") or "") != "误报"]
    final_vouchers = len({str(vid) for item in final_items
                          for vid in (item.get("凭证") or [])})
    final_rows = 0
    if table is not None and "最终异常凭证" in getattr(table, "columns", []):
        final_rows = sum(1 for value in table["最终异常凭证"]
                         if str(value).strip() == "是")
    if items:
        verdict += f" · 线索 {len(items)} 条"
        if review and review.get("rejected"):
            verdict += f"（AI 改判 {review['rejected']} 条）"
        verdict += f" · 最终异常 {final_vouchers} 张凭证（{final_rows:,} 行）"
    else:
        verdict += " · 各项检验没发现值得单列的线索"

    hits = len(lead_mod.voucher_rows(items))
    lead_note = f"落在 {hits:,} 张凭证"
    if review and review.get("ai_total"):
        lead_note += f" · AI 改判 {review.get('rejected', 0)} 条"
    kpis = [
        {"label": "凭证", "value": f"{quality.get('vouchers', 0):,}",
         "note": f"{quality.get('rows', 0):,} 行分录"},
        {"label": "业务活动", "value": f"{len(activities)}",
         "note": "上游清洗判出的桶"},
        {"label": "线索", "value": f"{len(items)}", "note": lead_note},
        {"label": "最终异常凭证", "value": f"{final_vouchers}",
         "note": f"{final_rows:,} 行分录 · 超过重要性且未被 AI 拒",
         "tone": "bad" if final_vouchers else ""},
    ]

    return {
        "title": "会计分录测试报告",
        "file": file_name,
        "feature": state.get("feature_name") or "会计分录测试",
        "meta": (f"{quality.get('vouchers', 0):,} 张凭证 / {quality.get('rows', 0):,} 行"
                 + (f" · {months[0]['period']}–{months[-1]['period']}" if months else "")),
        "generated_at": generated_at or datetime.now().strftime("%Y-%m-%d %H:%M"),
        "verdict": {"tone": tone, "text": verdict},
        "kpis": kpis,
        "sections": [
            _integrity_section(integrity, leads_doc),
            _profile_section(profile, activities,
                              (leads_doc.get("stats") or {}).get("科目对", {}).get("grid") or {},
                              (leads_doc.get("stats") or {}).get("连接图谱") or {}),
            _leads_table_section(table, items, errors,
                                  leads_doc.get("whitewash") or {},
                                  (state.get("input") or {}).get("filename") or "",
                                  ((leads_doc.get("stats") or {}).get("活动科目") or {}
                                   ).get("materiality") or {},
                                  review),
        ],
    }


def _integrity_section(integrity: Dict[str, Any],
                       leads_doc: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    rows = integrity.get("summary") or []
    months = integrity.get("months") or []
    benford = ((leads_doc or {}).get("stats") or {}).get("本福特") or {}
    sides = benford.get("sides") or {}
    found = benford.get("found") or []

    blocks: List[Dict[str, Any]] = [{
        "heading": "1.1 借贷与凭证编号",
        "table": {"columns": ["检查项", "结果", "数值", "说明"],
                  "rows": [[r.get("检查项", ""), r.get("结果", ""), r.get("数值", ""),
                            r.get("说明", "")] for r in rows],
                  "badges": [1],
                  "widths": ["14%", "9%", "30%", "47%"]},
        # 月度节律图：四行汇总证明"账是平的"，图回答"钱是哪几个月进来的"。
        # 两件事都属"总体印象"，放同一块里读，不用翻到画像去拼。
        "months": months,
    }]

    if sides:
        marks = "，".join(
            f"{name} {info['first']['mad']:.4f}（{info['first']['verdict']}）"
            for name, info in sides.items())
        note = (f"首位数字的实际分布与期望的差距（MAD）：{marks}。"
                "档位是 ≤0.006 接近、≤0.012 可接受、≤0.015 边缘、再高不可接受。")
        if found:
            top = max(found, key=lambda item: item["mad"])
            note += (f" 偏离主要来自「{top['top_name']}」：它贡献的{top['side']}首位"
                     f" {top['digit']} 比该有的多 {top['excess']:,.0f} 笔，"
                     f"剔掉这块整账回落到 {benford_mod.verdict(top['rest_mad'])}"
                     f"（MAD {top['rest_mad']:.4f}）。")
        elif max(info["first"]["mad"] for info in sides.values()) <= benford_mod.FIRST_MAD[1]:
            note += " 两侧都在正常区间，这一项不用往下看。"
        else:
            note += " 偏离不集中在哪一类业务上，找不到单一来源。"
        blocks.append({
            "heading": "1.2 金额首位分布（背景）",
            "note": note,
            "charts": [{"side": side, "data": info} for side, info in sides.items()],
        })
    else:
        blocks.append({
            "heading": "1.2 金额首位分布（背景）",
            "placeholder": "；".join(benford.get("skipped") or ["样本不足，本福特没跑。"]),
        })

    return {
        "id": "integrity",
        "no": "01",
        "title": "总体完整性",
        "note": "1.1 证的是总量守恒，不是明细正确——借贷同错的串户不破坏平衡。"
                "这一节过不了，后面的画像与检验都建在流沙上；过了也不代表账没问题。"
                "1.2 是背景检查：这份账的金额数字像不像自然长出来的。",
        "blocks": blocks,
        "footnotes": [
            "本福特只用来判断「这份账的数字整体可不可信」，**不产生线索**：它指不出"
            "哪一笔有问题，只能说明某类业务的金额形态偏了。所以它不进异常清单，"
            "Excel 里也不会因为本福特标任何一行。",
            "**只做首位，不做次位。** 次位本来是查凑整，但整数报销、整万转账、"
            "按天计息让次位 0 天然偏高，几乎每份账都会「边缘」，报出来全是噪声。",
            "借、贷分开跑（收款与付款是两种业务），只取 ≥10 元的金额并取绝对值——"
            "关心的是「金额长什么样」，不是方向。",
        ],
    }


def _profile_section(profile: Dict[str, Any],
                     activities: List[Dict[str, Any]],
                     grid: Optional[Dict[str, Any]] = None,
                     tree: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    stats = profile.get("stats") or {}
    overview: List[List[str]] = []
    concentrate: List[List[str]] = []
    for item in activities:
        overview.append([
            str(item.get("业务活动", "")), str(item.get("域", "")),
            f"{item.get('凭证', 0):,}", str(item.get("笔数占比", "")),
            # 活动级金额取整：审计看到"元"就够了，两位小数只是占宽度
            f"{float(item.get('金额', 0) or 0):,.0f}", str(item.get("金额占比", "")),
            str(item.get("主要制单人", "")), str(item.get("该人占比", "")),
        ])
        amount_hhi = float(item.get("金额HHI") or 0)
        counter_hhi = float(item.get("对手方HHI") or 0)
        concentrate.append([
            str(item.get("业务活动", "")),
            f"{amount_hhi:.3f}", f"{counter_hhi:.3f}",
            str(item.get("主要对手方", "")), str(item.get("判读", "")),
        ])

    # 2.4 / 2.5 是这一节里最"要动手看"的两块，单独给目录入口，省得在长表里翻
    subnav: List[Dict[str, str]] = []
    if grid:
        subnav.append({"href": "#mx", "label": "2.4 流向矩阵"})
    if (tree or {}).get("trees"):
        subnav.append({"href": "#tr", "label": "2.5 连接树"})

    return {
        "id": "profile",
        "no": "02",
        "title": "序时账画像",
        "subnav": subnav,
        "note": "回答三个问题：这份账都做了哪些经济活动、这些活动的钱怎么分布、"
                "记录是谁做的。业务活动来自上游「序时账清洗」的业务分类——同一份账"
                "只有一套分类。",
        # 不放数字卡：凭证数、业务活动数已经在封面的 KPI 里了，这里再摆一遍
        # 只是让人多读一行同样的数。
        "stats": [],
        "blocks": [
            {
                "heading": "2.1 金额构成",
                "note": "先看总量怎么切：业务域是桶表里定死的粗分组（经营 / 投资 / 筹资），跨账可比；"
                        "下面的排行才是这份账自己的活动。金额取借方发生额（借贷相等，取一侧）。",
                "composition": activities,
            },
            {
                "heading": "2.2 业务活动总览",
                "note": "哪些活动、多少笔、多少钱、谁记的账。按金额从大到小排。",
                "table": {"columns": ["业务活动", "域", "凭证", "笔数占比", "金额",
                                      "金额占比", "主要制单人", "该人占比"],
                          "rows": overview, "numeric": [2, 3, 4, 5, 7],
                          # 两列占比画条：25 行数字里谁大谁小，读表要一行行比，
                          # 画成条是"扫一眼"的事
                          # 两列占比共用一个标尺：笔数占比与金额占比要能直接比长短
                          "bars": {3: "auto", 5: "auto"},
                          "bar_scale": max([(_pct(str(i.get("笔数占比", ""))) or 0.0)
                                            for i in activities]
                                           + [(_pct(str(i.get("金额占比", ""))) or 0.0)
                                              for i in activities] or [100.0]) or 100.0,
                          "widths": ["16%", "9%", "6%", "11%", "18%", "14%", "16%", "9%"]},
            },
            {
                "heading": "2.3 业务活动集中度",
                "note": "HHI = Σ 份额²（0–1，越大越集中）。金额那一列说的是「这个"
                        "活动是不是少数几张凭证撑起来的」（0.25 以上算高度集中）；"
                        "对手方那一列说的是「这个活动的钱主要往来于几个科目」。"
                        "它不下结论，只告诉你抽样必须盖住谁。",
                "table": {"columns": ["业务活动", "金额HHI", "对手方HHI",
                                      "主要对手方", "判读"],
                          # HHI 用底色深浅表示强度，不用红绿：高集中不等于坏
                          # （利润分配 1.000 是正常的），上语义色会把"数据"说成"结论"
                          "rows": concentrate, "numeric": [1, 2],
                          "heats": [1, 2],
                          "widths": ["15%", "11%", "12%", "34%", "28%"]},
            },
        ]
        # 2.4 / 2.5 要上游「对方科目分析」的行表；没接就没有这两块，不摆空壳
        + ([{
            "heading": "2.4 科目流向矩阵",
            "anchor": "mx",
            "note": "行是产出（这笔钱从哪个科目来），列是投入（到哪个科目去）。"
                    "**只在自己的构成里比**：一列加起来是 100%，所以格子里的「24」说的是"
                    "「这一列里有 24% 来自这一行」，不是全账占比。底行可以核对每列都是 100。"
                    "同一个科目对同一个科目（银行存款 ↔ 银行存款这类内部划转）落在对角线上。",
            "matrix": grid,
        }] if grid else [])
        + ([{
            "heading": "2.5 科目连接树",
            "anchor": "tr",
            "note": "从几个根科目出发各长一棵树：**只沿不清晰的往来科目往下走**，"
                    "遇到清晰科目或损益就停。节点右边是**这一站在上一层构成里占多少**，"
                    "不是全账占比。不标金额——折算金额是估计不是归属，而且同一科目会在"
                    "多条路径上出现，加起来会翻倍。",
            "trees": tree["trees"],
            "labels": (tree or {}).get("labels") or {},
        }] if (tree or {}).get("trees") else []),
    }


def _sample_leads(table, limit: int, v_col: str):
    """取前 `limit` 行，但先让样本"散开"。

    原账顺序下，一张大凭证就能塞满前 200 行（序时账1 有一张 96 行的厂房租赁凭证）：
    读者翻两页全是同一张凭证、同一个原因，会以为线索只有这一类。这里先按
    「最终异常 → 超重要性水平 → 金额」降序，再对每张凭证最多取两行；
    200 行因此能覆盖上百张凭证、二三十种原因。全量仍在导出的 CSV 里。

    不引 pandas：报告层只依赖 DataFrame 的列与 itertuples，排序键用 Python 算，
    省得为一个取样函数把 pandas 拖进渲染模块。
    """
    if table is None or len(table) <= limit:
        return table

    columns = [str(c) for c in table.columns]
    final_at = columns.index("最终异常凭证") if "最终异常凭证" in columns else -1
    over_at = columns.index("是否超过重要性水平") if "是否超过重要性水平" in columns else -1
    amount_cols = [i for i, name in enumerate(columns) if "金额" in name]
    voucher_at = columns.index(v_col) if v_col in columns else -1

    def amount(row) -> float:
        values = []
        for index in amount_cols:
            try:
                values.append(abs(float(row[index])))
            except (TypeError, ValueError):
                continue
        return max(values) if values else 0.0

    rows = list(enumerate(table.itertuples(index=False, name=None)))

    def sort_key(pair):
        index, row = pair
        final = 1 if final_at >= 0 and str(row[final_at]).strip() == "是" else 0
        over = 1 if over_at >= 0 and str(row[over_at]).strip() == "是" else 0
        return (-final, -over, -amount(row), index)

    rows.sort(key=sort_key)

    picked: List[int] = []
    per_voucher: Dict[str, int] = {}
    for index, row in rows:
        if voucher_at >= 0:
            voucher = str(row[voucher_at])
            if per_voucher.get(voucher, 0) >= 2:
                continue
            per_voucher[voucher] = per_voucher.get(voucher, 0) + 1
        picked.append(index)
        if len(picked) >= limit:
            break

    # 凭证很少、每张又只有一两行时，上面的规则可能取不满；按同一顺序补齐
    if len(picked) < limit:
        chosen = set(picked)
        for index, _row in rows:
            if index in chosen:
                continue
            picked.append(index)
            chosen.add(index)
            if len(picked) >= limit:
                break
    return table.iloc[picked]


def _leads_table_section(table, items: List[Dict[str, Any]],
                         errors: Dict[str, str],
                         white: Dict[str, Any],
                         name: str = "",
                         mat: Optional[Dict[str, Any]] = None,
                         review: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """03 异常线索：**一张表，原账的全部列**。

    **不挑列。** 以前只留九列（日期/凭证号/摘要/科目/借贷/业务活动/异常原因），
    读者想核"制单人是谁""审核了吗""哪个部门"就得回原表搜。现在原样搬过来，
    宽了就横向滚——审计员核对一笔分录时看的就是这些列。

    **不分区、不另开复核节。** 达重要性水平的与未达的、AI 改判的与保留的都在同一
    张表里：`是否超过重要性水平`、`AI复核后修改`、`最终异常凭证` 三列各自回答一个
    问题，表上方给「全部 / 仅超重要性水平 / 仅最终异常」三个开关，读者自己收窄。

    报告只在表里放 200 行（几千行的表没人读，还把文件撑大），但取样不是硬截：
    按最终异常 / 超重要性水平 / 金额降序，每张凭证最多两行，避免 200 行全落在
    一两张大凭证上。全量随文件内嵌，点「导出 Excel」拿到 CSV。打印另出一张十列
    证据表，不把 30 多列硬塞进 A4。"""
    columns = list(table.columns) if table is not None else list(detail_mod.TABLE_COLUMNS)
    total = int(len(table)) if table is not None else 0

    # 凭证列按名字找。不能写 `"凭证" in c`：表里「最终异常凭证」也是「凭证」，
    # 它只有 是/否，`nunique()` 会数出 2，报告就写「落在 2 张凭证上」。
    v_col = next((c for c in ("凭证编号", "凭证字号", "凭证号", "凭证号码")
                  if c in columns), "")
    if not v_col:
        v_col = next((c for c in columns
                      if "凭证" in str(c) and "异常" not in str(c)), "")
    vids = int(table[v_col].nunique()) if total and v_col else 0
    over_col = "是否超过重要性水平"

    def cell(value: Any) -> str:
        if isinstance(value, float):
            return "" if value == 0 else f"{value:,.2f}"
        return str(value if value is not None else "")

    shown: List[List[str]] = []
    raw: List[List[Any]] = []
    if total:
        sample = _sample_leads(table, LEAD_TABLE_LIMIT, v_col)
        shown = [[cell(value) for value in row]
                 for row in sample.itertuples(index=False)]
        raw = [[(value if not isinstance(value, float) else round(float(value), 2))
                for value in row] for row in table.itertuples(index=False)]

    mat = mat or {}

    def yes_rows(column: str) -> int:
        """全量里这一列值为「是」的行数。统计全量，不是前 200 行。"""
        if not total or column not in columns:
            return 0
        idx = columns.index(column)
        return sum(1 for row in raw if str(row[idx]).strip() == "是")

    over_rows = yes_rows(over_col)
    final_rows = yes_rows("最终异常凭证")
    final_vouchers = len({
        str(vid) for item in items
        if not item.get("未达重要性水平")
        and str(item.get("复核") or "") != "误报"
        for vid in (item.get("凭证") or [])
    })

    if total:
        head = (f"{len(items)} 条线索，涉及 {vids:,} 张凭证、{total:,} 行分录；"
                f"其中最终异常凭证 {final_vouchers:,} 张（{final_rows:,} 行）。"
                f"超重要性水平 {over_rows:,} 行。")
        if total > len(shown):
            head += (f"表内取 {len(shown):,} 行：按最终异常、超重要性水平、金额降序，"
                     "每张凭证最多 2 行；全量可导出。")
        if review and review.get("ai_total"):
            head += (f"AI 队列 {review.get('ai_total', 0)} 条，已复核 "
                     f"{review.get('reviewed', 0)} 条，改判 {review.get('rejected', 0)} 条；"
                     "改判的仍列在表里（AI复核后修改=是、最终异常凭证=否），"
                     "不静默删除。最终异常 = 超过重要性水平且未被 AI 拒掉。")
            if review.get("unreviewed"):
                head += f"另有 {review['unreviewed']} 条未复核（保持原判）。"
        else:
            head += "本次没有 AI 复核结论；最终异常按重要性水平判定。"
        head += "表中「是否超过重要性水平」为否的，是性质成立但金额没到线的。"
        if mat.get("amount"):
            if mat.get("monthly"):
                tail = (f" × {mat['execution']:.0%}" if mat.get("execution") else "")
                basis = (f"（月均营业收入 {mat['monthly'] / 1e4:,.1f} 万"
                         f" = {mat['revenue'] / 1e4:,.1f} 万 ÷ {mat['months']} 个月，"
                         f"× {mat['rate']:.1%}{tail}")
                if mat.get("floored"):
                    basis += "；不足 5 万按下限"
                basis += "）"
            else:
                basis = "（硬阈值）"
            head += f"重要性水平 {mat['amount'] / 1e4:,.1f} 万{basis}"
    elif items:
        head = f"{len(items)} 条线索，但都没有落在分录行上。"
    else:
        head = "各项检验都没有发现值得单列的东西。"

    stats = [
        {"label": "线索", "value": f"{len(items)} 条"},
        {"label": "涉及凭证", "value": f"{vids:,} 张"},
        {"label": "最终异常凭证", "value": f"{final_vouchers:,} 张"},
        {"label": "最终异常行", "value": f"{final_rows:,} 行"},
        {"label": "AI 改判", "value": f"{int((review or {}).get('rejected') or 0)} 条"},
    ]
    if mat.get("amount"):
        stats.append({"label": "重要性水平",
                      "value": f"{mat['amount'] / 1e4:,.1f} 万"})

    # 列宽按名字给：原账三十几列，等比分配会让"金额"和"备注"一样宽
    widths = [f"{_col_width(str(c))}px" for c in columns]
    numeric = [i for i, c in enumerate(columns) if "金额" in str(c)]
    badges = [columns.index(c) for c in (over_col, "最终异常凭证")
              if c in columns]
    print_keep = [c for c in _PRINT_KEEP if c in columns]
    print_widths = _print_widths(print_keep)
    print_note = (f"打印版只列 {len(print_keep)} 个证据列，印表内 {len(shown):,} 行")
    if total > len(shown):
        print_note += "（取样：最终异常优先、每张凭证最多 2 行）"
    print_note += "；全量见导出的 CSV。"

    # 纸上单独一张十列表：不在同一张 30 列宽表上用 display:none 裁列——隐藏的
    # <col> 仍占着屏幕宽度，打印列宽不可控；干脆两张表，屏幕一张、纸一张。
    # 两张表各自有 colgroup，互不影响。
    print_rows: List[List[Any]] = []
    if total:
        for row in sample.itertuples(index=False):
            print_rows.append([cell(row[columns.index(c)]) for c in print_keep])

    blocks: List[Dict[str, Any]] = []
    if total:
        blocks.append({
            "segments": [
                {"label": "全部", "value": "all", "on": True},
                {"label": "仅超重要性水平", "value": "over"},
                {"label": "仅最终异常", "value": "final"},
            ],
            # 这张表是"逐行读"的，不是"扫一眼"的：行高压到 30px、表头吸顶、
            # 框高封顶 520px（约 16 行），剩下的在框内滚——200 行铺开有 6000px，
            # 谁都不会一路滚到底再滚回来找导出按钮
            "table": {"id": "leads-table", "columns": columns, "rows": shown,
                      "numeric": numeric, "badges": badges,
                      "widths": widths,
                      "dense": True, "max_h": "520px",
                      "min_w": f"{sum(_col_width(str(c)) for c in columns) + 24}px",
                      "screen_only": True,
                      "filter": {"placeholder": "搜摘要 / 科目 / 凭证号"}},
            "print_table": ({
                "id": "leads-print", "columns": print_keep, "rows": print_rows,
                "widths": [f"{print_widths[c]:.2f}%" for c in print_keep],
                "numeric": [i for i, c in enumerate(print_keep) if "金额" in c],
                "badges": [i for i, c in enumerate(print_keep)
                           if c in (over_col, "AI复核后修改", "最终异常凭证")],
                "dense": True, "print_only": True, "print_note": print_note,
            } if print_keep else {}),
            "export": {"columns": columns, "rows": raw, "total": total,
                       "shown": len(shown),
                       "name": (name.rsplit(".", 1)[0] + "_异常线索.csv") if name
                       else "异常线索.csv"},
        })
    else:
        if not items:
            blocks.append({"placeholder":
                           "没有哪一行被标成异常。这只说明「没有显性异常」——真正混在大流里的"
                           "（高频、小额、规律化）要靠细节测试去函证、去盘点、去对合同。"})

    if errors:
        blocks.append({"placeholder":
                       "；".join(f"{name} 没跑成（{msg}）" for name, msg in errors.items())})

    notes: List[str] = []
    if white.get("count"):
        notes.append(f"按风险白名单放过 {white['count']} 张凭证："
                     + "、".join(f"{name} {count}" for name, count in
                                 (white.get("by_reason") or {}).items())
                     + "。这些凭证的金额与科目组合由记账规则决定，不携带判断信息。")
    if review and review.get("ai_total"):
        note = (f"AI 复核只回答「是不是误报」：已复核 {review.get('reviewed', 0)} 条，"
                f"改判 {review.get('rejected', 0)} 条、保留 {review.get('kept', 0)} 条")
        if review.get("suspicious"):
            note += f"（其中疑似 {review['suspicious']} 条）"
        note += (f"；程序直出 {review.get('direct', 0)} 条。改判的仍列在表里，"
                 "没有从异常表里删掉；金额孤立、跨期冲销、现金收付本身就不进 AI 复核。")
        notes.append(note)
    else:
        notes.append("本次没有 AI 复核结论：「AI复核后修改」均为否，"
                     "「最终异常凭证」按重要性水平判定。")

    return {
        "id": "leads",
        "no": "03",
        "title": "异常线索",
        "kicker": "命中的分录行；AI 复核结果并进本表",
        "note": ("最终异常 = 超过重要性水平且未被 AI 拒；AI 改判的线索保留在表里，"
                 "标「AI复核后修改=是」「最终异常凭证=否」。「AI复核后修改=未复核」"
                 "是没交结论（保持原判），不是复核后保留；=程序直出 是金额 / 跨期 / "
                 "现金三类，本来就不进 AI 队列。一张凭证有多条线索时，任一条被改判"
                 "就记「是」，最终异常仍看有没有没被拒的达标线索。"),
        "headline": head,
        "stats": stats,
        "blocks": blocks,
        "count": None,
        "footnotes": notes,
    }


# ============================================================================
# HTML
# ============================================================================
#
# 版式是"审计卷宗"的样子：浅茶纸封面 + 暖纸内页 + 浅金标尺。三条规矩：
#
# 1. **字号按"在投影上读"给**。原账里的人名、金额是要对着屏幕念的，正文 16px 起，
#    表格 14px，注释 15px；小字只出现在标签上（11–12.5px），且不承载结论。
# 2. **颜色只承担语义**。浅金 = 路标（节号、当前项），茶绿 = 数据，红绿黄只给
#    通过/警告/问题。业务域用五个固定色，全篇一致，读者记住一次就够。
# 3. **一屏一件**。封面给结论与四个数，每节先给一句人话，再给图表，最后给表。
#
# 仍是单文件：样式与脚本在 `to_html` 里内联，图是 SVG，不引任何外链。脚本只做
# 锦上添花的事（目录高亮、折叠、表内搜索、导出、回到顶部、打印），禁用后报告
# 照样完整可读。

# 样式与脚本放在 `assets/` 里，不写成 Python 字符串：它们是 CSS / JS，编辑器要能
# 高亮、要能单独打开看；更要紧的是，普通三引号会把 JS 里的 `\n`、`\r` 展开成真
# 换行——正则 `/[",\n\r]/` 就是这么断成三行、整段脚本 `Invalid regular expression`
# 的，一个监听器都装不上。raw string 能躲，但没人保证下次记得写 r。
#
# 产物仍是单文件。发布时 `features/` 按目录整棵复制（见 build_dsh_auditor），
# 所以 assets/ 会跟着走；真丢了就**报错**，不要静默出一份没样式的报告。
_ASSETS = Path(__file__).with_name("assets")


def _asset(name: str) -> str:
    path = _ASSETS / name
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise RuntimeError(
            f"报告模板资源缺失：{path}\n"
            "打包时 features/ 要整个目录带走（build_dsh_auditor.copy_engine 已经是"
            "整棵复制的，不要改成只挑 *.py）。") from None


_CSS = _asset("report.css")
_SCRIPT = _asset("report.js")


def _pct(value: Any) -> Optional[float]:
    """'26.5%' → 26.5。读不出来返回 None（那一格就不画条）。"""
    text = str(value or "").strip().rstrip("%").replace(",", "")
    try:
        return float(text)
    except ValueError:
        return None


def _wan_value(value: Any) -> float:
    try:
        return float(value) / 1e4
    except (TypeError, ValueError):
        return 0.0


def _compact_voucher(text: str) -> str:
    """凭证号去掉「2025年1月-」这种月份前缀。

    制单日期那一列已经有年月，凭证号再带一遍，一列 80px 就只够放前缀。
    只在表里短写，导出 CSV 仍是原值。
    """
    return re.sub(r"^\d{4}\s*年\s*\d{1,2}\s*月\s*[-－—]?\s*", "", text.strip())


def _html_table(table: Dict[str, Any]) -> str:
    columns: Sequence[str] = table.get("columns") or []
    rows: Sequence[Sequence[Any]] = table.get("rows") or []
    widths = table.get("widths") or []
    numeric = set(table.get("numeric") or [])
    badges = set(table.get("badges") or [])
    bars = table.get("bars") or {}          # 列索引 → 满格对应的百分比
    heats = set(table.get("heats") or [])   # 列索引 → 按 0..1 上底色
    title = table.get("title")
    # 每个格子带 data-col：打印表要靠列名挑 nowrap / 字号，不按 nth-child 数
    print_note = table.get("print_note") or ""

    def attr_value(value: Any) -> str:
        return html.escape(str(value)).replace("'", "&#39;")

    def head_cell(index: int, name: str) -> str:
        scope = " scope='col'"
        attr = " class='num'" if index in numeric else ""
        return (f"<th{scope}{attr} data-col='{attr_value(name)}'>"
                f"{html.escape(name)}</th>")

    def body_cell(index: int, name: str, value: Any) -> str:
        text = html.escape(str(value if value is not None else ""))
        if name in ("凭证号", "凭证编号", "凭证字号") and text:
            text = html.escape(_compact_voucher(str(value)))
        classes: List[str] = []
        if index in numeric:
            classes.append("num")
        if name in _WIDE:
            classes.append("wrap")

        if index in badges:
            tone = TONE.get(str(value or ""), "mute")
            text = f"<span class='badge {tone}'>{text}</span>"
        elif index in bars:
            pct = _pct(value)
            # "auto" = 拿这一列的最大值当满格。写死 100 的话，25 个活动里最大的
            # 那个也才 26%，所有条都会缩成一小截，"谁大谁小"又看不出来了。
            full = table.get("bar_scale") or bars[index]
            if full == "auto":
                # 同一张表里几列都画条时，标尺必须共用一个：各列各自铺满的话，
                # "48.9% 的条"和"26.5% 的条"会长得一样长，比不画还误导。
                full = max((_pct(row[col]) or 0.0
                            for row in rows for col in bars if col < len(row)),
                           default=0.0) or 100.0
            width = 0.0 if pct is None else max(0.0, min(100.0, pct / float(full) * 100))
            text = (f"<div class='barcell'><span class='track'>"
                    f"<i style='width:{width:.1f}%'></i></span><em>{text}</em></div>")
        elif index in heats:
            try:
                level = max(0.0, min(1.0, float(value)))
            except (TypeError, ValueError):
                level = 0.0
            # 0.04 起步，保证最浅的一格也能看出"有值"；0.55 封顶，再深压不住字
            alpha = 0.045 + 0.5 * level
            strong = " strong" if level >= 0.55 else ""
            # 底色包在 span 上，不加在 td 上：`.heat` 是 inline-block，套到 td
            # 头上会把单元格从 table-cell 变成行内块，整张表会塌掉。
            text = (f"<span class='heat{strong}' "
                    f"style='background:rgba(63,122,97,{alpha:.3f})'>{text}</span>")
        attr = f" class='{' '.join(classes)}'" if classes else ""
        attr += f" data-col='{attr_value(name)}'"
        # 密集表每行都压成单行，摘要这类长文本会被截；把原文挂到 title 上，
        # 鼠标停一下能看全，比让行高忽高忽低强
        tip = ""
        if dense and len(str(value or "").strip()) > 6:
            tip = f" title='{html.escape(str(value))}'"
        # 真包一层 span：屏幕上单行截断，打印时改成最多两行——
        # 直接对 td 做多行截断会把 table-cell 变成块级盒子，整张表会塌
        if dense and not text.startswith("<"):
            text = f"<span class='cl'>{text}</span>"
        return f"<td{attr}{tip}>{text}</td>"

    dense = bool(table.get("dense"))
    max_h = table.get("max_h")
    min_w = table.get("min_w")

    def col_tag(name: str, width: str) -> str:
        return (f"<col data-col='{attr_value(name)}' "
                f"style='width:{width}'>")

    colgroup = ("<colgroup>"
                + "".join(col_tag(c, w) for c, w in zip(columns, widths))
                + "</colgroup>") if widths else ""
    head = "".join(head_cell(i, name) for i, name in enumerate(columns))
    body = "".join(
        "<tr>" + "".join(body_cell(i, name, row[i] if i < len(row) else "")
                         for i, name in enumerate(columns)) + "</tr>"
        for row in rows)
    classes = [name for name, on in (("fixed", widths), ("dense", dense),
                                     ("screen-only", table.get("screen_only"))) if on]
    klass = f" class='{' '.join(classes)}'" if classes else ""
    ident = f" id='{table['id']}'" if table.get("id") else ""
    style = f" style='min-width:{min_w}'" if min_w else ""
    wrap = "tablewrap" + (" scroll" if max_h else "")
    if table.get("print_only"):
        wrap += " print-only"
    if table.get("screen_only"):
        wrap += " screen-only"
    wrap_style = f" style='max-height:{max_h}'" if max_h else ""
    block = (f"<div class='{wrap}'{wrap_style}><table{ident}{klass}{style}>{colgroup}"
             f"<thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div>")
    if max_h:
        # 溢出提示放在框外：放框里会被滚动条与圆角切掉（矩阵/树那两处踩过）
        block = f"<div class='scrollbox'>{block}<div class='scroll-hint'></div></div>"
    note = f"<p class='print-note'>{html.escape(print_note)}</p>" if print_note else ""
    return ((f"<h3 class='sub'>{html.escape(title)}</h3>" if title else "")
            + note + block)


def _axis(peak: float, target: int = 4) -> Tuple[float, float]:
    """返回 (刻度上限, 刻度间隔)。间隔只落在 1/2/2.5/5 ×10^k 上。

    按比例定上限会让刻度变成 12,500 / 37,500 这种读不出来的数；先定一个"整"的
    间隔、再把上限抬到它的整数倍，刻度就都是好念的数。
    """
    if peak <= 0:
        return 1.0, 0.25
    raw = peak / target
    magnitude = 10 ** int(math.floor(math.log10(raw)))
    step = magnitude * 10
    # 倍率给得细一点（含 1.25/1.5）：只有 1/2/5 的话，峰值 50,607 会被抬到
    # 80,000 的上限，柱子在图里只占六成高，斜率全被浪费掉了
    for multiple in (1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10):
        if raw <= magnitude * multiple:
            step = magnitude * multiple
            break
    while step * target < peak:
        step += step
    return step * target, step


def _svg_months(months: List[Dict[str, Any]]) -> str:
    """月度发生额：柱子看钱，折线看凭证数。

    借贷两侧每月都相等（不平衡的月份进不了这张图），所以两根柱是同一根——
    这里画的是**业务节律**：钱在几月堆起来、凭证在几月变碎。双轴容易误读，
    但柱和线各自有自己的刻度标签，且一粗一细，读起来不会串。
    """
    if not months:
        return ""
    width, height = 1000, 330
    left, right, top, bottom = 66, 58, 46, 58
    plot_w = width - left - right
    plot_h = height - top - bottom
    base = height - bottom

    values = [_wan_value(m.get("debit")) for m in months]
    counts = [int(m.get("vouchers") or 0) for m in months]
    vmax, vstep = _axis(max(values) or 1.0)
    cmax, cstep = _axis(max(counts) or 1)

    # 只有两三个月时不要把这几个槽位撑满整幅：柱子相隔半米远，读起来像两张图
    slot = min(92.0, plot_w / len(months))
    x0 = left + (plot_w - slot * len(months)) / 2
    bar_w = min(46.0, slot * 0.46)
    grid = "#eee9dc"
    ink, muted, data, accent = "#5c665f", "#a9a297", "#4a8268", "#b8975e"

    parts: List[str] = [
        f"<svg viewBox='0 0 {width} {height}' role='img' "
        f"aria-label='月度发生额与凭证数'>",
        "<defs><linearGradient id='mb' x1='0' y1='0' x2='0' y2='1'>"
        f"<stop offset='0%' stop-color='#9cc4ad'/><stop offset='100%' "
        f"stop-color='#4a8268'/></linearGradient></defs>",
        f"<text x='0' y='14' font-size='14' font-weight='650' fill='{ink}'>"
        f"月度发生额与凭证张数</text>",
        f"<text x='0' y='32' font-size='11.5' fill='{muted}'>单位：万元 / 张</text>",
    ]

    ticks = int(round(vmax / vstep))
    for index in range(ticks + 1):
        frac = index / ticks
        y = base - frac * plot_h
        parts.append(f"<line x1='{left}' y1='{y:.1f}' x2='{width - right}' "
                     f"y2='{y:.1f}' stroke='{grid}' stroke-width='1'/>")
        parts.append(f"<text x='{left - 12}' y='{y + 4:.1f}' font-size='11' "
                     f"fill='{muted}' text-anchor='end'>{vstep * index:,.0f}</text>")
        if cstep * index <= cmax:
            parts.append(f"<text x='{width - right + 12}' y='{y + 4:.1f}' font-size='11' "
                         f"fill='{accent}' text-anchor='start'>"
                         f"{cstep * index:,.0f}</text>")

    # 折线先画，柱子压在上层会盖住线尾；反过来说，线要在柱前面才看得见走势
    points = []
    for index, count in enumerate(counts):
        cx = x0 + slot * (index + 0.5)
        cy = base - (count / cmax) * plot_h * 0.94
        points.append((cx, cy))
    path = " ".join(f"{x:.1f},{y:.1f}" for x, y in points)
    parts.append(f"<polyline points='{path}' fill='none' stroke='{accent}' "
                 f"stroke-width='2' stroke-linejoin='round' stroke-linecap='round' "
                 f"opacity='.85'/>")

    for index, month in enumerate(months):
        cx = x0 + slot * (index + 0.5)
        value = values[index]
        bar_h = value / vmax * plot_h
        tip = (f"{month.get('period')}　借方 {value:,.0f} 万　"
               f"{counts[index]:,} 张凭证")
        parts.append(f"<g><title>{html.escape(tip)}</title>"
                     f"<rect x='{cx - bar_w / 2:.1f}' y='{base - bar_h:.1f}' "
                     f"width='{bar_w:.1f}' height='{max(bar_h, 1.0):.1f}' rx='4' "
                     f"fill='url(#mb)'/></g>")
        label = str(month.get("period") or "")
        parts.append(f"<text x='{cx:.1f}' y='{base + 20}' font-size='11.5' "
                     f"fill='{muted}' text-anchor='middle'>{html.escape(label[-2:])}月</text>")
        parts.append(f"<circle cx='{points[index][0]:.1f}' cy='{points[index][1]:.1f}' "
                     f"r='3.4' fill='#fffefa' stroke='{accent}' stroke-width='2'/>")

    # 只给最高的那根标数：标满一排数字，读者又要逐个比较
    top_index = max(range(len(values)), key=lambda i: values[i])
    top_x = x0 + slot * (top_index + 0.5)
    top_y = base - values[top_index] / vmax * plot_h
    parts.append(f"<text x='{top_x:.1f}' y='{top_y - 9:.1f}' font-size='12' "
                 f"font-weight='650' fill='{data}' text-anchor='middle'>"
                 f"{values[top_index]:,.0f}</text>")

    parts.append(f"<line x1='{left}' y1='{base}' x2='{width - right}' y2='{base}' "
                 f"stroke='#d8cfbc' stroke-width='1.2'/>")

    ly = height - 14
    parts.append(f"<rect x='{left}' y='{ly - 8}' width='10' height='10' rx='2.5' "
                 f"fill='url(#mb)'/>")
    parts.append(f"<text x='{left + 17}' y='{ly + 1}' font-size='11.5' fill='{muted}'>"
                 f"借方发生额</text>")
    parts.append(f"<circle cx='{left + 108}' cy='{ly - 3}' r='3.4' fill='#fffdf8' "
                 f"stroke='{accent}' stroke-width='2'/>")
    parts.append(f"<text x='{left + 118}' y='{ly + 1}' font-size='11.5' fill='{muted}'>"
                 f"凭证张数（右轴）</text>")
    parts.append("</svg>")
    return "".join(parts)


def _svg_chart(title: str, obs: Dict[int, int], expect: Dict[int, float],
               digits: Sequence[int], note: str = "") -> str:
    """一个数字分布图：每个数字两根柱（实际/期望），高度都是占比。

    自己画 SVG 不引图表库，是为了让报告保持单文件：外链一个 echarts，报告离开
    网络就废了，而报告是要发给客户、要归档的。
    """
    # 尺寸按"两列并排时一格多宽"来定（1180 页宽 → 每格约 520）：
    # 画 470 再让它 scale 上去，字号会被放大成大字报；正好画成实际宽度，
    # 文字就是设计时的字号。
    width, height = 470, 300
    left, right, top, bottom = 52, 16, 54, 56
    plot_h = height - top - bottom
    baseline = height - bottom
    total = sum(obs.values()) or 1

    ink, dim, grid = "#26312b", "#a9a297", "#eee9dc"
    obs_fill, obs_line = "#5b9377", "#3f7a61"
    exp_fill, exp_edge, exp_line = "#f5ead4", "#e2d2b1", "#ab8c5b"
    card = "#fffefa"

    values = [obs.get(d, 0) / total for d in digits]
    exps = [expect.get(d, 0.0) for d in digits]
    peak = max(max(values or [0.0]), max(exps or [0.0])) or 0.01
    # 刻度取 5% 一档：峰值 30% 抬到 35% 就够，按 10% 抬会到 40%，
    # 上面四分之一全是空的，柱子被压矮一截
    ystep = 0.05 if peak * 1.12 <= 0.5 else 0.1
    ymax = math.ceil(peak * 1.06 / ystep) * ystep

    step = (width - left - right) / len(digits)
    # 每个数字两根柱，所以单根窄一些；两根之间的缝固定 5px
    bar = min(13.0, step * 0.26)
    parts: List[str] = [
        f"<svg viewBox='0 0 {width} {height}' role='img' "
        f"aria-label='{html.escape(title)}'>",
        f"<text x='{left - 8}' y='22' font-size='14' font-weight='650' fill='{ink}'>"
        f"{html.escape(title)}</text>",
    ]
    if note:
        parts.append(f"<text x='{width - right}' y='22' font-size='11.5' fill='{dim}' "
                     f"text-anchor='end'>{html.escape(note)}</text>")

    ticks = int(round(ymax / ystep))
    for index in range(ticks + 1):
        frac = index / ticks
        y = baseline - frac * plot_h
        parts.append(f"<line x1='{left - 4}' y1='{y:.1f}' x2='{width - right}' "
                     f"y2='{y:.1f}' stroke='{grid}' stroke-width='1'/>")
        parts.append(f"<text x='{left - 10}' y='{y + 4:.1f}' font-size='10.5' "
                     f"fill='{dim}' text-anchor='end'>{ymax * frac * 100:.0f}%</text>")

    # 两组柱：期望在左、实际在右。柱心坐标也留着给折线用——
    # 折线走各自那一组柱的顶，形状才对得上自己那条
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
            f"width='{bar:.1f}' height='{max(exp_h, 1.0):.1f}' rx='2' "
            f"fill='{exp_fill}' stroke='{exp_edge}' stroke-width='.8'/>")
        # 悬停给出两个数：图上只能看出"高了还是低了"，差多少还得有数字
        parts.append(
            f"<rect x='{cx + 2.5:.1f}' y='{baseline - obs_h:.1f}' "
            f"width='{bar:.1f}' height='{max(obs_h, 1.0):.1f}' rx='2' "
            f"fill='{obs_fill}'><title>数字 {digit}：实际 {values[index] * 100:.1f}%，"
            f"期望 {exps[index] * 100:.1f}%</title></rect>")
        parts.append(f"<text x='{cx:.1f}' y='{baseline + 22}' font-size='12' "
                     f"fill='{dim}' text-anchor='middle'>{digit}</text>")

    # 两条折线：各自的柱顶连起来。柱是"这个数字多少"，线是"整串数字的形状"——
    # 偏离本福特的地方，在线上是一个鼓包，柱子要一格一格看才比得出来
    series = ((exp_x, exps, exp_line, "4 3", card),
              (obs_x, values, obs_line, "", obs_line))
    for xs, ys, stroke, dash, dot_fill in series:
        pts = [(x, baseline - y / ymax * plot_h) for x, y in zip(xs, ys)]
        if len(pts) > 1:
            path = " ".join(f"{x:.1f},{y:.1f}" for x, y in pts)
            extra = f" stroke-dasharray='{dash}'" if dash else ""
            parts.append(f"<polyline points='{path}' fill='none' stroke='{stroke}' "
                         f"stroke-width='2' stroke-linejoin='round' "
                         f"stroke-linecap='round'{extra}/>")
        for x, y in pts:
            parts.append(f"<circle cx='{x:.1f}' cy='{y:.1f}' r='2.6' fill='{dot_fill}' "
                         f"stroke='{stroke}' stroke-width='1.6'/>")

    parts.append(f"<line x1='{left - 4}' y1='{baseline}' x2='{width - right}' "
                 f"y2='{baseline}' stroke='#d6ccba' stroke-width='1.2'/>")
    # 图例：一小块柱 + 一条带点的线，和上面的画法一一对应
    ly = height - 16
    for offset, (fill, edge, stroke, label) in enumerate((
            (exp_fill, exp_edge, exp_line, "本福特期望"),
            (obs_fill, obs_fill, obs_line, "实际"))):
        lx = left - 6 + offset * 126
        parts.append(f"<rect x='{lx}' y='{ly - 5}' width='9' height='9' rx='2' "
                     f"fill='{fill}' stroke='{edge}' stroke-width='.9'/>")
        parts.append(f"<line x1='{lx - 3}' y1='{ly - 8}' x2='{lx + 12}' y2='{ly - 8}' "
                     f"stroke='{stroke}' stroke-width='1.8' stroke-linecap='round'/>")
        parts.append(f"<circle cx='{lx + 4.5}' cy='{ly - 8}' r='2.2' fill='{card}' "
                     f"stroke='{stroke}' stroke-width='1.4'/>")
        parts.append(f"<text x='{lx + 18}' y='{ly + 2}' font-size='11.5' fill='{dim}'>"
                     f"{label}</text>")
    parts.append("</svg>")
    return "".join(parts)


def _html_charts(charts: List[Dict[str, Any]]) -> str:
    """每侧一张首位分布图。次位不做，所以这里没有第二条分支。"""
    figures: List[str] = []
    for chart in charts:
        side = chart.get("side") or ""
        data = chart.get("data") or {}
        block = data.get("first") or {}
        obs = {int(k): int(v) for k, v in (block.get("obs") or {}).items()}
        note = f"MAD {block.get('mad')} · {block.get('verdict')}"
        svg = _svg_chart(f"{side} · 首位", obs, benford_mod.FIRST_EXPECT,
                         list(range(1, 10)), note)
        # 标题在 SVG 里，figure 里不要再写一遍（会变成两行一模一样的字）
        figures.append(f"<figure>{svg}</figure>")
    return f"<div class='charts'>{''.join(figures)}</div>"


_DOMAIN_CLASS = {"经营": "d1", "投资": "d2", "筹资": "d3", "非现金": "d4"}


def _domain_rows(activities: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """按业务域把活动并起来：总量级的"钱从哪来、往哪去"。

    域比业务桶粗，正好是一个屏幕能说完的粒度；25 个桶全画成饼，谁也认不出。
    """
    buckets: Dict[str, Dict[str, Any]] = {}
    for item in activities:
        key = str(item.get("域") or "未标注")
        row = buckets.setdefault(key, {"域": key, "金额": 0.0, "凭证": 0, "活动": 0})
        row["金额"] += float(item.get("金额") or 0)
        row["凭证"] += int(item.get("凭证") or 0)
        row["活动"] += 1
    total = sum(row["金额"] for row in buckets.values()) or 1.0
    rows = sorted(buckets.values(), key=lambda r: -r["金额"])
    for row in rows:
        row["占比"] = row["金额"] / total * 100
        row["cls"] = _DOMAIN_CLASS.get(row["域"], "d5")
    return rows


def _html_composition(activities: List[Dict[str, Any]]) -> str:
    rows = _domain_rows(activities)
    if not rows:
        return ""
    total = sum(row["金额"] for row in rows) or 1.0

    segs = "".join(
        f"<span class='seg {row['cls']}' style='width:{row['占比']:.2f}%' "
        f"title='{html.escape(row['域'])} {row['占比']:.1f}%'>"
        f"{row['占比']:.0f}%</span>" if row["占比"] >= 8 else
        f"<span class='seg {row['cls']}' style='width:{row['占比']:.2f}%' "
        f"title='{html.escape(row['域'])} {row['占比']:.1f}%'></span>"
        for row in rows)

    legend = "".join(
        f"<div class='row'><span class='sw' style='background:var(--{row['cls']})'></span>"
        f"<span class='nm'>{html.escape(row['域'])}</span>"
        f"<span class='vl'>{row['金额'] / 1e4:,.0f} 万</span>"
        f"<span class='pc'>{row['占比']:.1f}% · {row['活动']} 个</span></div>"
        for row in rows)

    # 排行只取前 8：第 9 名往下都是零头，排出来只是让表更长
    top = activities[:8]
    peak = float(top[0].get("金额") or 1) if top else 1.0
    ranking = "".join(
        f"<div class='row'><span class='rk'>{index:02d}</span>"
        f"<span class='nm'>{html.escape(str(item.get('业务活动', '')))}"
        f"<i>{html.escape(str(item.get('域') or '—'))}</i></span>"
        f"<span class='bar'><i style='width:{float(item.get('金额') or 0) / peak * 100:.1f}%'>"
        f"</i></span>"
        f"<span class='vl'>{float(item.get('金额') or 0) / 1e4:,.0f} 万"
        f"<em>{html.escape(str(item.get('金额占比', '')))}</em></span></div>"
        for index, item in enumerate(top, 1))

    # 1% 出头的段只有十几像素，条里写不下字是正常的：数字在图例里，
    # 悬停有 title；整条给一句完整的 aria-label，读屏用户也能拿到全部分布。
    aria = "；".join(f"{row['域']} {row['占比']:.1f}%" for row in rows)
    return (f"<div class='comp'><div class='comp-bar' role='img' "
            f"aria-label='各业务域金额占比：{html.escape(aria)}'>{segs}</div>"
            # 图例按列先填：两列并排时，人要竖着读完一列再读下一列，
            # 所以排序也得竖着来，横着填会让"第二大的"跑到右上角去。
            f"<div class='comp-legend' style='grid-auto-flow:column;"
            f"grid-template-rows:repeat({(len(rows) + 1) // 2},auto)'>{legend}</div></div>"
            f"<div class='rank'><h4>金额前 {len(top)} 的活动（共 {len(activities)} 个）</h4>"
            f"{ranking}</div>")


def _html_priority(items: List[Dict[str, Any]]) -> str:
    """优先级分布：一条横条 + 三个数。几十条线索的轻重，比逐条读快得多。"""
    if not items:
        return ""
    counts = {"高": 0, "中": 0, "低": 0}
    for item in items:
        key = str(item.get("优先级") or "")
        if key in counts:
            counts[key] += 1
    total = sum(counts.values()) or 1
    bars = "".join(
        f"<span class='{cls}' style='width:{counts[name] / total * 100:.2f}%' "
        f"title='{name} {counts[name]} 条'></span>"
        for name, cls in (("高", "hi"), ("中", "mid"), ("低", "lo")) if counts[name])
    legend = "".join(
        f"<span><i style='background:var(--{color})'></i>{name}优先级"
        f"<b>{counts[name]}</b> 条</span>"
        for name, color in (("高", "bad"), ("中", "warn"), ("低", "d5"))
        if counts[name])
    return (f"<div class='prio'><div class='prio-bar' role='img' "
            f"aria-label='线索优先级分布'>{bars}</div>"
            f"<div class='prio-legend'>{legend}</div></div>")


def _rich(text: str) -> str:
    """说明文字允许 **加粗**（只这一种标记，其余一律转义）。

    先转义再替换：反过来做，用户数据里的 `<` 会变成标签。
    """
    escaped = html.escape(str(text or ""))
    escaped = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", escaped)
    return escaped.replace("\n", "<br>")


def _html_stats(stats: List[Dict[str, Any]]) -> str:
    if not stats:
        return ""
    cells = "".join(
        f"<div class='stat{' ' + str(item['tone']) if item.get('tone') else ''}'>"
        f"<span>{html.escape(str(item.get('label', '')))}</span>"
        f"<b>{html.escape(str(item.get('value', '')))}</b></div>" for item in stats)
    # 6 张卡在 auto-fit 下会排成 5+1，「重要性水平」孤零零掉到第二行。
    # 恰好 6 张时钉成六列；窄屏由 CSS 降成 3×2 / 2×3。
    extra = " n6" if len(stats) == 6 else ""
    return f"<div class='statrow{extra}'>{cells}</div>"


def _html_layer_cards(cards: List[Dict[str, Any]]) -> str:
    """分层导览：一屏看清"哪一块有东西"，点了直接跳过去。

    每张卡上带一条小横条，长度按"本层条数 / 最多那一层"给——五个数字并排时，
    人还是得比大小；画成条就是一眼的事。
    """
    peak = max([int(card.get("count") or 0) for card in cards] or [1]) or 1
    items = "".join(
        f"<a class='lcard{' zero' if not card.get('count') else ''}' "
        f"href='{html.escape(str(card.get('href', '#')))}'>"
        f"<span class='no'>{html.escape(str(card.get('no', '')))}</span>"
        f"<span class='nm'>{html.escape(str(card.get('name', '')))}</span>"
        f"<span class='ct'>{card.get('count', 0)}</span>"
        f"<small>{html.escape(str(card.get('note', '')))}</small>"
        f"<span class='mini'><i style='width:"
        f"{int(card.get('count') or 0) / peak * 100:.1f}%'></i></span></a>"
        for card in cards)
    return f"<div class='layers'>{items}</div>"


def _html_block(block: Dict[str, Any], sid: str = "", seq: int = 0) -> str:
    """一个内容块（2.1、2.2 这种小节）。带 heading 的块可以单独收起。

    块级折叠是给画像那四张长表用的：2.4 的矩阵、2.5 的树动辄上千像素高，
    读到 2.3 时已经把 2.2 的表翻过去了，收起来才能一屏看见"这一节有几块"。
    """
    pieces: List[str] = []
    if block.get("layer_cards"):
        pieces.append(_html_layer_cards(block["layer_cards"]))
    if block.get("priority"):
        pieces.append(_html_priority(block["priority"]))
    if block.get("note"):
        pieces.append(f"<p class='note'>{_rich(block['note'])}</p>")
    if block.get("months"):
        pieces.append(f"<div class='charts single'><figure>"
                      f"{_svg_months(block['months'])}</figure></div>")
    if block.get("composition"):
        pieces.append(_html_composition(block["composition"]))
    # 导出按钮和搜索框放在表**上方**：表有几百行，按钮压到表底等于让人先滚到底
    bar: List[str] = []
    if block.get("segments"):
        bar.append(_html_segments(block["segments"]))
    if block.get("export"):
        bar.append(_html_export(block["export"]))
    if (block.get("table") or {}).get("filter"):
        bar.append(_html_filter((block.get("table") or {}).get("filter")))
    if bar:
        pieces.append(f"<div class='tblbar'>{''.join(bar)}</div>")
    if block.get("table"):
        pieces.append(_html_table(block["table"]))
    if block.get("print_table"):
        pieces.append(_html_table(block["print_table"]))
    if block.get("charts"):
        pieces.append(_html_charts(block["charts"]))
    if block.get("matrix") is not None:
        pieces.append(_html_matrix(block["matrix"]))
    if block.get("trees") is not None:
        pieces.append(_html_tree(block["trees"], block.get("labels") or {}))
    if block.get("placeholder"):
        pieces.append(f"<div class='empty'>{_rich(block['placeholder'])}</div>")

    heading = str(block.get("heading") or "")
    if not heading:
        return "".join(pieces)
    anchor = block.get("anchor")
    ident = f" id='{anchor}'" if anchor else ""
    body_id = f"{sid}-bk{seq}" if sid else f"bk{seq}"
    # 两张并排的图（1.2）在纸上要整块换页：只让它"别断开"不够——上面 1.1 占掉半页，
    # 两张图会被拆到两页、中间空一大块
    cls = "blk blk-charts" if block.get("charts") else "blk"
    # 默认收起的块：未达重要性水平那张表，读者不点开就不占正文篇幅
    folded = bool(block.get("collapsed"))
    if folded:
        cls += " closed"
    return (f"<div class='{cls}'{ident}><div class='blk-h'>"
            f"<h3 class='sub'>{html.escape(heading)}</h3>"
            f"<button class='fold blk-toggle' type='button' "
            f"aria-expanded='{'false' if folded else 'true'}' "
            f"aria-controls='{body_id}' title='{'展开这一块' if folded else '收起这一块'}'>"
            f"<span class='chev' aria-hidden='true'></span>"
            f"<span class='lbl'>{'展开' if folded else '收起'}</span></button></div>"
            f"<div class='blk-body' id='{body_id}'>{''.join(pieces)}</div></div>")


def _html_segments(items: List[Dict[str, Any]]) -> str:
    """表上方的小开关：全部 / 仅超重要性水平 / 仅最终异常。默认「全部」，先给全貌再让人收窄。"""
    buttons = "".join(
        f"<button class='sbtn{' on' if item.get('on') else ''}' type='button' "
        f"data-leads-filter='{html.escape(str(item.get('value') or ''))}' "
        f"aria-pressed='{'true' if item.get('on') else 'false'}'>"
        f"{html.escape(str(item.get('label') or ''))}</button>"
        for item in items)
    return f"<div class='seg' role='group' aria-label='按重要性与最终异常筛选'>{buttons}</div>"


def _html_export(data: Dict[str, Any]) -> str:
    """「导出 Excel」：全量数据内嵌成 JSON，点一下在本地拼 CSV 下载。

    不引 SheetJS 之类的库（报告必须自包含，一个文件发出去就能看）；CSV 用 BOM
    存成 utf-8，Excel 双击打开不会乱码。`</` 转义一次，防止科目摘要里出现
    `</script>` 把脚本提前闭合。
    """
    payload = json.dumps({"name": data.get("name") or "异常线索.csv",
                          "columns": data["columns"], "rows": data["rows"]},
                         ensure_ascii=False).replace("</", "<\\/")
    total, shown = int(data.get("total") or 0), int(data.get("shown") or 0)
    hint = (f"表里只放了前 {shown:,} 行，导出拿全部 {total:,} 行。"
            if total > shown else f"共 {total:,} 行，导出即全部。")
    return (f"<button id='btn-export' class='exp' type='button'>"
            f"<span aria-hidden='true'>⤓</span> 导出 Excel</button>"
            f"<span class='tblbar-hint'>{html.escape(hint)}</span>"
            f"<script id='leads-data' type='application/json'>{payload}</script>")


def _html_filter(conf: Dict[str, Any]) -> str:
    """表内搜索：几百行里找「预付账款」「2025-01-31」，滚动条是找不动的。"""
    return (f"<label class='search'><span aria-hidden='true'>⌕</span>"
            f"<input id='lead-search' type='search' autocomplete='off' "
            f"placeholder='{html.escape(str(conf.get("placeholder") or "在表里搜"))}' "
            f"aria-label='在表里搜索'></label>"
            f"<span class='tblbar-count' id='lead-count'></span>")


def _mx_bg(value: float, amount: float) -> str:
    """矩阵底色：绿=正、赭红=负。用 sqrt 压一下，否则 20% 与 40% 深浅几乎看不出来。"""
    if amount < 0:
        alpha = 0.05 + 0.62 * min(1.0, (abs(value) ** 0.5) * 1.15)
        return f"rgba(168,86,74,{alpha:.3f})"
    alpha = 0.02 + 0.72 * min(1.0, (max(value, 0.0) ** 0.5) * 1.10)
    return f"rgba(63,122,97,{alpha:.3f})"


def _html_matrix(grid: Dict[str, Any]) -> str:
    """2.4 的方阵：行=产出、列=投入。

    **只画往来金额最大的 18 个科目**。全量 45×45 时一格只有 17px、列头竖排 10px，
    读的人只能看到一片点阵；砍到 18 个之后每格 30px、字号能到 11.5px，一眼能顺着
    一行看过去。砍掉的尾巴写清楚覆盖了多少，不让人以为这就是全部。
    """
    subjects_all = [str(name) for name in (grid.get("subjects") or [])]
    if not subjects_all:
        return "<div class='empty'>这一层没有跑成（缺上游「对方科目分析」的行表），矩阵画不出来。</div>"
    count_all = len(subjects_all)
    col_all = [float(v) for v in (grid.get("col_sum") or [0.0] * count_all)]
    row_all = [float(v) for v in (grid.get("row_sum") or [0.0] * count_all)]

    # 按"进 + 出"排序取前 N：只留下来往最密的科目，尾巴本来就只剩零星小格子
    limit = 18
    order = sorted(range(count_all), key=lambda k: -(row_all[k] + col_all[k]))
    keep = order[:limit]
    dropped = count_all - len(keep)
    total_flow = sum(row_all) or 1.0
    covered = sum(row_all[k] for k in keep) / total_flow
    index_of = {k: pos for pos, k in enumerate(keep)}

    subjects = [subjects_all[k] for k in keep]
    col_sum = [col_all[k] for k in keep]
    row_sum = [row_all[k] for k in keep]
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
                tds.append(f"<td class='mx-cell zero{' diag' if i == j else ''}'"
                           f" data-i='{i}' data-j='{j}'></td>")
                continue
            amount, share_col, share_row = hit
            text = f"{share_col * 100:.0f}" if abs(share_col) >= 0.08 else ("-" if amount < 0 else "")
            # 底色深到一定程度就把字翻白，否则深绿底上的深灰字等于没写
            strong = abs(share_col) >= 0.48
            tds.append(
                f"<td class='mx-cell{' diag' if i == j else ''}{' in' if strong else ''}'"
                f" data-i='{i}' data-j='{j}'"
                f" data-c='{share_col:.6f}' data-r='{share_row:.6f}' data-a='{amount:.2f}'"
                f" style='background:{_mx_bg(share_col, amount)}'"
                f" title='{html.escape(name)} → {html.escape(subjects[j])}：{amount / 1e4:,.1f} 万'>"
                f"{text}</td>")
        body.append(f"<tr><th class='r'>{html.escape(name)}</th>{''.join(tds)}</tr>")

    # 底行只放"构成之和"：每格恒为 100（该列各格占比相加），没有投入的列是 —
    foot = "".join(
        f"<td class='mx-foot'>{'100' if col_sum[j] else '—'}</td>" for j in range(total))

    tail = (f"只画往来最密的 {len(subjects)} 个科目，覆盖全部往来的 {covered * 100:.1f}%；"
            f"其余 {dropped} 个科目的格子都在 1% 以下，逐格看没有信息量。"
            if dropped else "")
    hint = ("悬停看金额与占比；格子里的数字是该列（或该行）内的百分比，不到 8% 只给底色。"
            + (f"<br>{tail}" if tail else ""))

    return (
        "<div class='mx-tools'>"
        f"<span class='mx-hint'>{hint}</span>"
        "<span class='mxseg'>"
        "<button type='button' class='on' data-mx='col'>列构成</button>"
        "<button type='button' data-mx='row'>行构成</button></span></div>"
        # 固定列宽：第一列（行标题）132px，其余 18 列均分剩下的宽度
        f"<div class='mx-wrap'><table class='mx'>"
        f"<colgroup><col style='width:132px'>"
        f"{'<col>' * total}</colgroup><thead><tr>"
        f"<th class='corner'>产出 ↓ ／ 投入 →</th>{head}</tr></thead>"
        f"<tbody>{''.join(body)}</tbody>"
        f"<tfoot><tr><th class='r'>构成之和</th>{foot}</tr></tfoot></table></div>")


TREE_STYLE = {
    "root":  ("#3f7a61", "#3f7a61"),
    "open":  ("#5b9377", "#ffffff"),
    "stop":  ("#b6b0a2", "#ffffff"),
    "rev":   ("#a8564a", "#fdf3f1"),
    "cycle": ("#c9b183", "#fdf9ef"),
    "again": ("#b6b0a2", "#fbf9f4"),
    "sum":   ("#dcd6c8", "#ffffff"),
    # 利润树里"转出去的成本费用"：与逆向同色，但语义是负号，不是方向冲突
    "neg":   ("#a8564a", "#fdf3f1"),
}


def _svg_tree(tree: Dict[str, Any]) -> str:
    """一棵树画成 SVG：节点是矩形，连线是三次贝塞尔。"""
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
        x1 = float(above["x"]) + min(142.0, max(78.0, 12.6 * len(str(above["name"])) + 56.0))
        y1 = above["y"]
        x2 = node["x"]
        y2 = node["y"]
        mid = (x1 + x2) / 2
        dash = " stroke-dasharray='3 3'" if node["flag"] in ("again", "sum") else ""
        parts.append(
            f"<path d='M{x1:.1f} {y1:.1f} C{mid:.1f} {y1:.1f} {mid:.1f} {y2:.1f} "
            f"{x2:.1f} {y2:.1f}' fill='none' stroke='{stroke}' stroke-width='1.4' "
            f"opacity='.62'{dash}/>")
    parts.append("</g><g class='tr-nodes'>")
    for node in nodes:
        color, fill = TREE_STYLE.get(node["flag"], TREE_STYLE["stop"])
        # 宽度在渲染时按当前字号重算：树节点是早先阶段算好的，里面的 w 是
        # 11.5px 时代的尺寸；字号一改，名字就会顶到百分比上。
        box_w = min(142.0, max(78.0, 12.6 * len(str(node["name"])) + 56.0))
        box_h = 26.0
        x = float(node["x"])
        y = float(node["y"]) - box_h / 2
        dash = " stroke-dasharray='3 3'" if node["flag"] in ("again", "sum") else ""
        weight = "600" if node["flag"] == "root" else "400"
        # 树节点上没有金额，也不该有：share 是"这一站在上一层构成里占多少"，
        # 折算金额是估计不是归属，同一科目还会在多条路径上重复。悬停只补
        # 层级与占比，别让人以为能从这里读出钱。
        value = float(node["share"]) * 100
        pct = ("根节点" if node["flag"] == "root"
               else "≈0%" if abs(value) < 0.5 else f"{value:.0f}%")
        tip = (f"{node['name']}（{pct}）" if node["flag"] == "root"
               else f"{node['name']} · 占上一层 {pct}")
        parts.append(f"<g><title>{html.escape(tip)}</title>")
        parts.append(
            f"<rect x='{x:.1f}' y='{y:.1f}' width='{box_w:.1f}' height='{box_h}' rx='7' "
            f"fill='{fill}' stroke='{color}' stroke-width='1.4'{dash}/>")
        # 根节点是实心茶绿，字要翻白；其余节点白底深字
        name_cls = "tr-root-name" if node["flag"] == "root" else "tr-name"
        parts.append(
            f"<text x='{x + 11:.1f}' y='{float(node['y']):.1f}' class='{name_cls}' "
            f"font-weight='{weight}'>{html.escape(str(node['name']))}</text>")
        if node["flag"] != "root":
            # 利润树的成本费用是负数：百分比带符号，读者一眼看出"这是花出去的"
            text = "≈0%" if abs(value) < 0.5 else f"{value:.0f}%"
            parts.append(
                f"<text x='{x + box_w - 11:.1f}' y='{float(node['y']):.1f}' "
                f"class='tr-pct' text-anchor='end'>{text}</text>")
        parts.append("</g>")
    parts.append("</g></svg>")
    return "".join(parts)


def _html_tree(trees: List[Dict[str, Any]], labels: Dict[str, Any]) -> str:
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
            f"<b>{html.escape(title)}</b>"
            f"<span>{html.escape(meta)}</span></button>")
        panes.append(
            f"<div class='tr-pane{on}' data-tr='{index}'>"
            f"<div class='tr-cap'>{html.escape(str(tree['title']))} · "
            f"{html.escape(str(tree['root']))}</div>"
            f"{_svg_tree(tree)}</div>")
    # 图例按实际出现的标记给：利润树才有"成本费用（负）"那一项
    flags = {str(node.get("flag")) for tree in trees for node in tree.get("nodes") or []}
    legend = ["<span><i class='lg-open'></i>继续展开</span>",
              "<span><i class='lg-stop'></i>止（清晰科目 / 损益）</span>",
              "<span><i class='lg-cycle'></i>环（回到路径上方）</span>",
              "<span><i class='lg-rev'></i>逆向往来</span>",
              "<span><i class='lg-sum'></i>其余科目合并</span>"]
    if "neg" in flags:
        legend.insert(1, "<span><i class='lg-neg'></i>成本费用（负）</span>")
    return (
        "<div class='tr-tabs'>" + "".join(tabs) + "</div>"
        + "<div class='tr-wrap'><div class='tr-panes'>" + "".join(panes) + "</div>"
        + "<div class='tr-more'>↕ 这一棵分支较多，框内可上下滚动</div></div>"
        + "<div class='tr-legend'>" + "".join(legend) + "</div>")


def _section_html(section: Dict[str, Any]) -> str:
    sid = section["id"]
    number = section.get("no") or ""
    kicker = section.get("kicker") or ""
    count = section.get("count")

    # 节号单独成列（大号细体），标题与副标题竖着叠在右边：
    # 编号横着挤在标题前面时，长短不一的「3.1」「01」会把标题推得忽左忽右
    head = [f"<span class='secno'>{html.escape(number)}</span>"] if number else []
    sub = f"<span class='kicker'>{html.escape(kicker)}</span>" if kicker else ""
    head.append(f"<div class='sec-title'>"
                f"<h2>{html.escape(str(section.get('title', '')))}</h2>{sub}</div>")
    tools = [f"<span class='count'>{count} 条线索</span>"] if count is not None else []
    # 折叠按钮放在标题行最右：整节收起后，标题 + 条数仍在，页面就是一张目录
    tools.append(
        f"<button class='fold' type='button' aria-expanded='true' "
        f"aria-controls='{sid}-body' title='收起这一节'>"
        f"<span class='chev' aria-hidden='true'></span>"
        f"<span class='lbl'>收起</span></button>")
    head.append(f"<div class='head-tools'>{''.join(tools)}</div>")

    inner = [_html_stats(section.get("stats") or [])]
    if section.get("headline"):
        inner.append(f"<p class='head'>{_rich(section['headline'])}</p>")
    for seq, block in enumerate(section.get("blocks") or []):
        inner.append(_html_block(block, sid, seq))
    if section.get("footnotes"):
        items = "".join(f"<li>{_rich(note)}</li>" for note in section["footnotes"])
        inner.append(f"<ul class='notes'>{items}</ul>")

    return (f"<section id='{sid}'><div class='sec-head'>{''.join(head)}</div>"
            f"<div class='sec-body' id='{sid}-body'>"
            f"<p class='note'>{_rich(section.get('note', ''))}</p>"
            f"{''.join(inner)}</div></section>")


# 必须用 raw string：脚本里的 \n、\r 是给 JS 的转义序列，普通字符串会把它们
# 变成真的换行，正则 /[",\n\r]/ 当场断成两行，整段 JS 语法报错、一个监听器都装不上。


def to_html(model: Dict[str, Any]) -> str:
    sections = model.get("sections") or []
    body = "".join(_section_html(section) for section in sections)

    toc_parts: List[str] = []
    for section in sections:
        toc_parts.append(
            f"<a href='#{section['id']}'><b>{html.escape(str(section.get('no') or ''))}</b>"
            f"{html.escape(str(section.get('title', '')))}</a>")
        for item in section.get("subnav") or []:
            toc_parts.append(
                f"<a class='sub' href='{html.escape(item['href'])}'>"
                f"{html.escape(item['label'])}</a>")
    toc = "".join(toc_parts)

    kpis = "".join(
        f"<div class='kpi{' ' + str(kpi['tone']) if kpi.get('tone') else ''}'>"
        f"<span>{html.escape(str(kpi.get('label', '')))}</span>"
        f"<b>{html.escape(str(kpi.get('value', '')))}</b>"
        f"<small>{html.escape(str(kpi.get('note', '')))}</small></div>"
        for kpi in (model.get("kpis") or []))

    verdict = model["verdict"]
    tone = verdict.get("tone") or "ok"
    headline, _, detail = str(verdict.get("text") or "").partition(" · ")
    mark = "✓" if tone == "ok" else "!"

    return f"""<!doctype html>
<html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{html.escape(model["title"])} · {html.escape(model["file"])}</title>
<style>{_CSS}</style></head>
<body class="compact"><div class="sheet">
<header class="cover"><div class="cover-inner">
  <div class="eyebrow"><i class="dot"></i>{html.escape(model["feature"])} · 审计程序</div>
  <h1>{html.escape(model["title"])}</h1>
  <p class="lede"><b>{html.escape(model["file"])}</b> · {html.escape(model["meta"])}</p>
  <div class="verdict {tone}">
    <span class="seal" aria-hidden="true">{mark}</span>
    <div><b>{html.escape(headline)}</b><span>{html.escape(detail)}</span></div>
  </div>
  <div class="kpis">{kpis}</div>
  <div class="cover-foot">
    <span>生成于 {html.escape(model["generated_at"])}</span>
    <span>结论由项目组判断 · 报告只列风险与证据</span>
  </div>
</div></header>
<nav class="navwrap" aria-label="报告目录">
  <div class="toc">{toc}</div>
  <span class="tools">
    <button id="btn-notes" type="button" aria-pressed="false"
            title="显示每节的判据与统计口径">显示解说</button>
    <button id="btn-print" type="button">打印 / 存 PDF</button>
  </span>
</nav>
<main>{body}</main>
<button id="btn-top" type="button" aria-label="回到顶部" title="回到顶部">↑</button>
<footer>
  <div><b>这份报告只给结论</b>判据、阈值、为什么这么取，在技术报告里；
  点顶部「显示解说」可展开每节的口径。结论要人来下，没有「综合得分」，也不给建议。</div>
  <div><b>行数多的时候</b>异常线索表只显示 200 行：最终异常优先、每张凭证最多 2 行，
  导出后看全量。</div>
</footer>
</div>
<script>{_SCRIPT}</script>
</body></html>"""
