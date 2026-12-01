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
也能用浏览器的"打印成 PDF"。只有一段内联脚本，做三件锦上添花的事（目录高亮、
只看结论、打印）；脚本不参与排版，禁用后报告照样完整可读——它是发给客户、要
归档的东西，不能因为对方禁了脚本就变成白页。
"""

from __future__ import annotations

import html
import math
import re
from datetime import datetime
from typing import Any, Dict, List, Optional, Sequence, Tuple

from . import benford as benford_mod
from . import leads as lead_mod

# 结果词 → 语气
TONE = {"通过": "ok", "信息": "mute", "跳过": "mute", "警告": "warn", "问题": "bad",
        "高": "bad", "中": "warn", "低": "mute"}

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
          generated_at: Optional[str] = None) -> Dict[str, Any]:
    """把四个阶段的结果拼成报告模型。渲染器只认这个结构。"""
    leads_doc = leads_doc or {}
    quality = integrity.get("quality") or {}
    activities = profile.get("activities") or []
    months = integrity.get("months") or []
    items = leads_doc.get("leads") or []
    errors = leads_doc.get("errors") or {}
    file_name = (state.get("input") or {}).get("filename") or ""

    problems, warnings = integrity.get("problems", 0), integrity.get("warnings", 0)
    if problems:
        verdict, tone = f"完整性有 {problems} 项问题，先看第一节", "bad"
    elif warnings:
        verdict, tone = f"完整性通过，{warnings} 项警告", "warn"
    else:
        verdict, tone = "完整性通过", "ok"
    if months:
        verdict += f" · {len(months)} 个月借贷都平衡"
    verdict += f" · 线索 {len(items)} 条" if items else " · 各项检验没发现值得单列的线索"

    hits = len(lead_mod.voucher_rows(items))
    high = sum(1 for item in items if item["优先级"] == "高")
    kpis = [
        {"label": "凭证", "value": f"{quality.get('vouchers', 0):,}",
         "note": f"{quality.get('rows', 0):,} 行分录"},
        {"label": "业务活动", "value": f"{len(activities)}",
         "note": "上游清洗判出的桶"},
        {"label": "线索", "value": f"{len(items)}",
         "note": f"落在 {hits:,} 张凭证上"},
        {"label": "高优先级", "value": f"{high}",
         "note": "先看这几条" if high else "没有",
         "tone": "bad" if high else ""},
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
            _leads_intro(items, errors, leads_doc.get("whitewash") or {}),
            _amount_section(leads_doc),
            _activity_section(leads_doc),
            _pair_section(leads_doc),
            _cash_section(leads_doc),
            _abnormal_section(leads_doc),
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
        subnav.append({"href": "#mx", "label": "2.4 矩阵"})
    if (tree or {}).get("trees"):
        subnav.append({"href": "#tr", "label": "2.5 连接"})

    return {
        "id": "profile",
        "no": "02",
        "title": "画像",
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
                "note": "先看总量怎么切：业务域是桶表里定死的粗分组（经营 / 投资 / "
                        "筹资 / 非现金），跨账可比；下面的排行才是这份账自己的活动。"
                        "两个口径的金额是同一笔钱，占比因此可以直接相加。",
                "composition": activities,
            },
            {
                "heading": "2.2 总览",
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
                "heading": "2.3 集中度",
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
            {
                "heading": "2.4 科目之间的钱怎么流动",
                "anchor": "mx",
                "note": "行是产出（这笔钱从哪个科目来），列是投入（到哪个科目去）。"
                        "**只在自己的构成里比**：一列加起来是 100%，所以格子里的「24」说的是"
                        "「这一列里有 24% 来自这一行」，不是全账占比。底行可以核对每列都是 100。"
                        "同一个科目对同一个科目（银行存款 ↔ 银行存款这类内部划转）落在对角线上。",
                "matrix": grid or {},
            },
            {
                "heading": "2.5 科目之间的连接",
                "anchor": "tr",
                "note": "从几个根科目出发各长一棵树：**只沿不清晰的往来科目往下走**，"
                        "遇到清晰科目或损益就停。节点右边是**这一站在上一层构成里占多少**，"
                        "不是全账占比。不标金额——折算金额是估计不是归属，而且同一科目会在"
                        "多条路径上出现，加起来会翻倍。",
                "trees": (tree or {}).get("trees") or [],
                "labels": (tree or {}).get("labels") or {},
            },
        ],
    }


def _leads_intro(items: List[Dict[str, Any]], errors: Dict[str, str],
                 white: Dict[str, Any]) -> Dict[str, Any]:
    # 不放数字卡：条目数在封面 KPI 里，分布在导览卡里。这里再摆一遍
    # 只是让人把同一批数字读第三次。
    stats: List[Dict[str, Any]] = []
    note = ("每块各管一段，**不能互相比较**：一条金额孤立和一条跨期冲销不是同一种"
            "东西，排成一个序会给出「第 3 名比第 7 名更该查」的错觉。这一节只给每层的"
            "总览。具体是哪几行，在随报告导出的 Excel 里——那就是原账加了「业务活动 /"
            "业务群 / 是否异常 / 异常原因」等六列，筛「是」就是全部问题行；要按群对，"
            "就再筛「业务群」。"
            "金额的数字分布（本福特）不在这里：它只是整账可信度的背景，放在 1.2。")
    blocks: List[Dict[str, Any]] = [{"layer_cards": _layer_cards(items)}]
    if items:
        # 轻重分布单独一条：104 条里 26 条高优先级，这个比例决定了这一节该读多细
        blocks.append({"priority": items})
    if not items:
        blocks.append({"placeholder":
                       "各项检验都没有发现值得单列的东西。这只说明「没有显性异常」——"
                       "真正混在大流里的（高频、小额、规律化）要靠细节测试去函证、"
                       "去盘点、去对合同。"})
    if errors:
        blocks.append({"placeholder":
                       "；".join(f"{name} 没跑成（{msg}）" for name, msg in errors.items())})

    footnotes: List[str] = []
    if white.get("count"):
        detail = "、".join(f"{name} {count}" for name, count in
                           (white.get("by_reason") or {}).items())
        footnotes.append(
            f"按风险白名单放过 {white['count']} 张凭证（{detail}）。这几类凭证的金额与"
            "科目组合由记账规则决定——汇率、期末结转、集团内调拨——不携带判断信息，"
            "留在线索里只会占掉注意力；是哪几张，看 Excel 的「白名单放行」列。")

    return {
        "id": "leads",
        "no": "03",
        "title": "异常线索",
        "note": note,
        "stats": stats,
        "blocks": blocks,
        "footnotes": footnotes,
    }


def _layer_cards(items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """分层导览：一屏看清"哪一块有东西"，点了直接跳过去。"""
    def count(predicate) -> int:
        return sum(1 for item in items if predicate(item))

    return [
        {"href": "#layer_amount", "no": "3.1", "name": "金额特征孤立",
         "note": "某一张跳出同类",
         "count": count(lambda i: i["类型"] == lead_mod.KIND_AMOUNT)},
        {"href": "#layer_activity", "no": "3.2", "name": "科目与业务活动不匹配",
         "note": "这个群不该用它",
         "count": count(lambda i: i["类型"] == lead_mod.KIND_ACTIVITY)},
        {"href": "#layer_pair", "no": "3.3", "name": "罕见的科目组合",
         "note": "哪条通道不该走",
         "count": count(lambda i: i["类型"] == lead_mod.KIND_PAIR)},
        {"href": "#layer_cash", "no": "3.4", "name": "大额库存现金收付",
         "note": "抽屉里进出的钱",
         "count": count(lambda i: i["类型"] in (lead_mod.KIND_CASH_PAY, lead_mod.KIND_CASH_RECV))},
        {"href": "#layer_abnormal", "no": "3.5", "name": "跨期冲销",
         "note": "冲了却找不到被冲的",
         "count": count(lambda i: i["类型"] == lead_mod.KIND_ORPHAN)},
    ]


def _lead_block(items: List[Dict[str, Any]], where: str) -> Dict[str, Any]:
    """一节里的线索清单：一条一行。

    报告原先只给「6 条」这个数——知道有几条，不知道是哪几条；Excel 那边按行标记，
    一条线索可能落在 40 张凭证上，两边都没有「这 6 条分别是什么」。这张表是那座桥：
    主体 + 前几张凭证，把凭证号复制到 Excel 筛一下，就是这一条的全部行。
    """
    rows = []
    for item in items:
        vids = [str(vid) for vid in item["凭证"]]
        shown = "、".join(vids[:3]) + (f" 等 {len(vids)} 张" if len(vids) > 3 else "")
        rows.append([str(item["主体"]), f"{int(item['笔数']):,}",
                     _money(float(item["金额"])) if item["金额"] else "—",
                     shown or "—", str(item["优先级"])])
    return {
        "heading": f"这 {len(items)} 条分别是什么",
        "note": where,
        "table": {"columns": ["主体", "笔数", "金额", "涉及凭证（前 3 张）", "优先级"],
                  "rows": rows, "numeric": [1, 2],
                  "widths": ["28%", "7%", "15%", "40%", "10%"]},
    }


def _amount_section(leads_doc: Dict[str, Any]) -> Dict[str, Any]:
    info = (leads_doc.get("stats") or {}).get("金额孤立") or {}
    rows = [item for item in (leads_doc.get("leads") or []) if item["层"] == "个体层"
            and item["类型"] == lead_mod.KIND_AMOUNT]

    chips = [
        {"label": "指纹（同类的事）", "value": f"{info.get('fingerprints', 0):,} 类"},
        {"label": "可比对（≥6 张）", "value": f"{info.get('pairs_checked', 0):,} 类"},
        {"label": "金额跳出区间", "value": f"{info.get('jumps', 0)} 张"},
    ]
    if rows:
        top = max(rows, key=lambda x: x["金额"])
        head = (f"{len(rows)} 张凭证的金额跳出了自己这一类事的常态。最突出的一条——"
                f"「{top['主体']}」：{top['证据']}")
    else:
        head = "没有哪一张凭证的金额明显跳出它自己这一类事的区间。"

    footnotes = [
        f"只出现一次的指纹 {info.get('singletons', 0):,} 类——它们没有同类可比，"
        "这一层对它们失明（偶发业务本来就该偶发）。",
        "指纹 = 摘要去掉数字 + 科目组合（带方向）。「新增指纹」与「月度断档」不报："
        "新组合由「科目与业务活动不匹配」那一层负责；断档要先知道哪些事是月度必发的，只能靠"
        "关键词猜，误报一次就要人去翻凭证。",
    ]
    footnotes.extend(info.get("skipped") or [])

    blocks: List[Dict[str, Any]] = []
    if rows:
        blocks.append(_lead_block(rows, "同一类事的金额节律被打破的那几张。把凭证号复制到"
                                       "Excel 的「凭证字号」列里筛，就是这一条的全部行；"
                                       "「异常原因」列写的是「金额特征孤立（摘要）」。"))

    return {
        "id": "layer_amount",
        "no": "3.1",
        "title": "金额特征孤立",
        "kicker": "个体层 · 同一件事的金额节律",
        "note": "同一件事（同一套科目、同一种摘要）在一年里反复发生，金额应该在一个"
                "量级上。某一张突然跳出去，就去问它为什么。用中位数与 MAD 判，不用"
                "均值——一条 96 万就能把均值和方差一起拉走，把离群点变成「正常波动」。",
        "headline": head,
        "stats": chips,
        "blocks": blocks,
        "count": len(rows),
        "footnotes": footnotes,
    }


def _activity_section(leads_doc: Dict[str, Any]) -> Dict[str, Any]:
    info = (leads_doc.get("stats") or {}).get("活动科目") or {}
    rows = [item for item in (leads_doc.get("leads") or [])
            if item["类型"] == lead_mod.KIND_ACTIVITY]
    features = info.get("features") or {}
    flagged = info.get("flagged") or {}
    sizes = info.get("sizes") or {}
    feature_min = float(info.get("feature_min") or 0.05)

    chips = [
        {"label": "业务群", "value": f"{info.get('groups', 0)} 个"},
        {"label": "群 × 科目", "value": f"{info.get('cells', 0):,} 格"},
        {"label": "稀疏 / 跨群", "value": f"{len(rows)} 条"},
    ]

    blocks: List[Dict[str, Any]] = []
    if features or flagged:
        def shape(group: str) -> str:
            """这个群的画像那一格。样本太少的群别硬说「没有专有科目」——
            2 张凭证的筹资群谈不上画像，说成「没有」会让人以为查过了。"""
            items = features.get(group) or []
            if items:
                return "　".join(f"{name} {share}" for name, share in items)
            size = int(sizes.get(group, 0))
            if not size:
                return "本账没有这类业务"
            return (f"只有 {size:,} 张凭证，谈不上画像" if size < 10
                    else "没有占比够高的专有科目")

        blocks.append({
            "heading": "每个群靠什么科目认出来",
            "note": "**这张表是画像，不落 Excel。**左边说的是「这个群平常长什么样」，"
                    "右边说的是「这个群里哪几个科目被判定为不该出现」——后者才是 Excel 里"
                    "标了「是否异常 = 是」的那些。两边一定不重叠：特色科目是**以这个群为家**"
                    "的科目，而线索科目恰恰是**家在别处**的。只列占比 ≥"
                    f"{feature_min:.0%} 的科目（再低的是一年只登台一两次的偶发科目，"
                    "有「家」只是因为别处更不用它）。",
            "table": {
                "columns": ["业务群", "凭证", "特色科目（画像，不落 Excel）",
                            "本群进了 Excel 的科目"],
                # 按 sizes 遍历（不是 features）：本账没有的群也要占一行，
                # 否则读者看到的是一张少了一行的表，以为漏了。
                "rows": [[group, f"{int(sizes.get(group, 0)):,}", shape(group),
                          ("、".join(flagged.get(group) or []) or "无")
                          if sizes.get(group) else "—"]
                         for group in (sizes or features)],
                "widths": ["12%", "8%", "50%", "30%"],
            },
        })

    if rows:
        top = max(rows, key=lambda x: x["金额"])
        head = (f"{len(rows)} 个组合越出了这个群的常规。最大的一处是「{top['主体']}」："
                f"{_money(top['金额'])}。")
    else:
        head = "四个群里的科目都在常规范围内。"
        blocks.append({"placeholder":
                       "没有哪个群用到了明显不属于它的科目，也没有「占比极低、金额极大」的格子。"})

    if rows:
        blocks.append(_lead_block(rows, "主体写成「群 · 科目」。在 Excel 里筛「业务群 = 前半段、"
                                       "科目名称 = 后半段、是否异常 = 是」，就是这一条的全部行；"
                                       "「异常原因」列写的是「科目与业务活动不匹配（群 · 科目）」。"
                                       "也有「涉及凭证」可以直接搜——这一条落在哪几张，"
                                       "Excel 里那几张的「异常原因」就写着它。"))

    footnotes = [
        "**先分群，再比。** 业务桶太细（采购与生产制造天然相邻），所以先并成四个群。"
        "群与对抗关系写在桶表里，不随账变化；其余业务桶不进群、不参与这一层。",
        "**纵向的群内占比按桶等权。** 直接按凭证数相加，3,858 张的采购桶会压过 85 张的"
        "生产制造桶，生产成本在供应链里只剩 0.57%、被当成稀疏。先在桶内算占比、再对群内"
        "各桶取平均，每个桶的分量才一样（等权后是 9.2%）。",
        "**特色科目由点乘矩阵定。** 列剖面问「这个桶多依赖它」（周转材料在采购占 13.2%），"
        "行剖面问「它有多少落在这个桶」（周转材料 1,338 张里 1,271 张在采购）。两者相乘、"
        "按科目归一化成份额，再用**有效桶数 = 1/Σ份额²** 看它摊在几个桶上：≤2 才有家。"
        "这条自带份额下限（份额必然 ≥50%），不用另设阈值。",
        "**画像表只列群内占比 ≥5% 的科目**（5% 约等于这个群平均每 20 张凭证有 1 张用到"
        "它）。0.5% 的资本公积、0.3% 的生产成本也有「家」——那是因为别处更不用它——"
        "但把它们写成「特色科目」，读者会拿着科目名去明细里找，而明细里一行标记都没有。"
        "画像不落 Excel：Excel 只标线索，也就是这张表右边那列。",
        "**为什么两个剖面都要。** 只看量，应交税费 53.5% 落在采购（采购团量大），可销售群的"
        "使用率更高（销项税）；只看使用率，银行存款在筹资群 79%（借款、付息都过银行），"
        "可全账 28% 的凭证都在用它。两种都偏，乘起来才稳。",
        "**筹资群只收纯筹资业务**（借款、增资、利润分配、筹资费用）。利息支出不归任何群——"
        "它装的是计提利息，是机械动作，且会把租赁负债这类带经营属性的科目带进筹资群，"
        "让「筹资 vs 经营」的对抗失去意义。",
        "**两条检测。** 纵向：这个科目在群里占比 ≤1%、金额 ≥100 万（稀疏但大）。"
        "横向：它的家在别的群，而那个群与本群性质对抗（供应链↔销售，三者↔筹资）。"
        "费用群天然模糊（群内第一名只占约一半，其他群都在八成以上），它允许出现供应链、"
        "销售的科目——费用部门领料就是这种形状。",
    ]

    return {
        "id": "layer_activity",
        "no": "3.2",
        "title": "科目与业务活动不匹配",
        "kicker": "个体层 · 这个群该不该用这个科目",
        "note": "一个业务群有它本来长什么样：供应链就是原材料、周转材料，销售就是应收账款、"
                "主营业务收入。某类科目在这个群里只出现一两次、金额却很大，就是这个群的账里"
                "混进了不属于它的东西。",
        "headline": head,
        "stats": chips,
        "blocks": blocks,
        "count": len(rows),
        "footnotes": footnotes,
    }


def _pair_section(leads_doc: Dict[str, Any]) -> Dict[str, Any]:
    info = (leads_doc.get("stats") or {}).get("科目对") or {}
    rows = [item for item in (leads_doc.get("leads") or [])
            if item["类型"] == lead_mod.KIND_PAIR]

    chips = [
        {"label": "科目对（边）", "value": f"{info.get('edges', 0):,} 条"},
        {"label": "一级科目", "value": f"{info.get('subjects', 0)} 个"},
        {"label": "罕见通道", "value": f"{len(rows)} 条"},
    ]

    blocks: List[Dict[str, Any]] = []
    if rows:
        top = min(rows, key=lambda x: (x["优先级"] != "高", -x["金额"]))
        head = (f"{len(rows)} 条边符合「对一个科目是罕见通道、对另一个科目却是主要来源」。"
                f"最突出的是「{top['主体']}」，合计 {_money(top['金额'])}。")
    else:
        head = "没有哪条边的两端同时满足「罕见通道 + 主要来源」。"
        blocks.append({"placeholder":
                       "零条不代表科目对都正常，只代表没有哪条边同时踩到这两头。"})

    if info.get("matrix_preview"):
        blocks.append({
            "heading": "常见科目对（对照用）",
            "note": "先把「常规长什么样」摆出来：这些边占了绝大部分笔数，罕见边要相对它们看。",
            "table": {"columns": ["借方科目", "贷方科目", "笔数", "占借方", "占贷方"],
                      "rows": info["matrix_preview"], "numeric": [2, 3, 4],
                      "bars": {2: "auto"},
                      "widths": ["24%", "24%", "20%", "16%", "16%"]},
        })

    if rows:
        blocks.append(_lead_block(rows, "主体写成「借方 → 贷方」。Excel 的「异常原因」列会写全"
                                       "这个名字，也可以直接按凭证号搜——一条线索通常只落在"
                                       "两三张凭证上。"))

    footnotes = [
        "两条份额都是**条件概率**，不是统计显著性：σ_row = 这条边占「借方科目全部往来」的"
        "比例，σ_col = 占「贷方科目全部来源」的比例。分母是条件，所以不依赖任何独立性假设。",
        "**判据只有一条**：σ_row 低（对借方罕见）**且** σ_col 高（对贷方是主要来源）。"
        "缺一个都不行——只看前者，所有一次性往来都算；只看后者，会选出一个科目本来的用途。",
        "**两端还都要有最低样本量。**份额是比例，分母太小就恒真：借方端不到 100 笔时"
        "「罕见」没有信息量；贷方端不到 4 笔时，一条只有 1 笔的边就够冒充「主要来源」"
        "（1/4 = 25% 都不够 30%，所以 4 是下限）。序时账1 里「应付职工薪酬 → 在建工程」"
        "贷方全年只有 2 笔（都是冲销暂估工资的红字凭证），判据看着全中，其实是样本太少。",
        "结转到本年利润/利润分配、成本结转（主营业务成本 ↔ 存货类）、内部账户互转的边不进"
        f"矩阵：它们的稀有是记账规则，不是疑点（这类边 {info.get('structural_skipped', 0)} 条）。",
    ]

    return {
        "id": "layer_pair",
        "no": "3.3",
        "title": "罕见的科目组合",
        "kicker": "个体层 · 哪条通道不该走",
        "note": "逐笔看凭证看不出「这一对科目不该一起出现」，整本账的边才看得出来："
                "原材料一年动两千次从不走预计负债，而预计负债一年只登台三次、两次是"
                "给原材料当对手方。",
        "headline": head,
        "stats": chips,
        "blocks": blocks,
        "count": len(rows),
        "footnotes": footnotes,
    }


def _cash_section(leads_doc: Dict[str, Any]) -> Dict[str, Any]:
    info = (leads_doc.get("stats") or {}).get("现金") or {}
    pay = info.get("pay") or {}
    recv = info.get("recv") or {}
    rows = [item for item in (leads_doc.get("leads") or [])
            if item["类型"] in (lead_mod.KIND_CASH_PAY, lead_mod.KIND_CASH_RECV)]

    chips = [
        {"label": "付现", "value": f"{pay.get('count', 0)} 张 / {_wan(pay.get('amount', 0))}"},
        {"label": "收款（含提现）",
         "value": f"{recv.get('count', 0)} 张 / {_wan(recv.get('amount', 0))}"},
        {"label": "门槛（取低）",
         "value": f"付 {_wan(pay.get('threshold', 0))} · 收 {_wan(recv.get('threshold', 0))}"},
    ]

    blocks: List[Dict[str, Any]] = []
    if rows:
        top = max(rows, key=lambda x: x["金额"])
        over = sum(1 for item in rows if item["优先级"] == "高")
        head = (f"现金进出 {len(rows)} 张，其中 {over} 张超过门槛。最大的一笔落在"
                f"{top['主体']}：{_money(top['金额'])}。")
    else:
        head = "这份账里没有现金收付，抽屉没有动过。"
        blocks.append({"placeholder":
                       "库存现金全程没有发生额。这是好事，也说明这一层没有必要往下看。"})

    if rows:
        blocks.append(_lead_block(rows, "一张凭证一条。主体就是凭证号，复制到 Excel 的"
                                       "「凭证字号」列里筛即可；「异常原因」列写的是"
                                       "「大额库存现金支付」或「大额库存现金收款」。"))

    footnotes = [
        "识别只看一个动作：凭证里「库存现金」有没有动。**贷方 = 现金支付**（钱从抽屉出去），"
        "**借方 = 现金收款**（钱进抽屉）——这里包括从银行提现。正常企业走对公转账，"
        "提几十万现金出来本身就是问题，所以不把提现剔出去。",
        "**门槛取低**：本账该类均值 × 50%，与 **5,000 元** 硬线比，哪个低用哪个。"
        "硬线的依据是「企业很少有超过几千元的现金收支」；仍跟均值比，是因为一份账里"
        "可能有一堆两三千的收支——只看 5,000 会全放过。低于门槛的不删，只排在后面。",
        "**为什么单独一块**：它跟科目组合无关。一张凭证用现金付了 25 万，无论科目怎么配、"
        "落在哪个业务群，这件事本身就要看：票据容易缺、个税容易漏，也是账外资金最常见的出口。",
    ]

    return {
        "id": "layer_cash",
        "no": "3.4",
        "title": "大额库存现金收付",
        "kicker": "行为层 · 抽屉里进出的钱",
        "note": "银行付出去的钱有流水、有回单；现金付出去的钱只有一个签名。这一层不看科目配得对不对，"
                "只看有没有直接从抽屉里拿钱——尤其是拿给谁、拿了多少。",
        "headline": head,
        "stats": chips,
        "blocks": blocks,
        "count": len(rows),
        "footnotes": footnotes,
    }


def _abnormal_section(leads_doc: Dict[str, Any]) -> Dict[str, Any]:
    info = (leads_doc.get("stats") or {}).get("孤儿冲销") or {}
    rows = [item for item in (leads_doc.get("leads") or [])
            if item["类型"] == lead_mod.KIND_ORPHAN]

    chips = [
        {"label": "冲销凭证", "value": f"{info.get('reversals', 0)} 张"},
        {"label": "闭环（本年有母体）", "value": f"{info.get('closed', 0)} 张"},
        {"label": "跨期冲销", "value": f"{info.get('orphan', 0)} 张"},
    ]
    if rows:
        top = max(rows, key=lambda x: x["金额"])
        head = (f"{info.get('reversals', 0)} 张冲销凭证里，{info.get('closed', 0)} 张在本年"
                f"找到了等额母体、放过；{len(rows)} 张没有。最大的一张冲销"
                f" {_money(top['金额'])}。")
    else:
        head = "本年所有冲销都找到了等额母体，没有跨期冲销。"

    blocks: List[Dict[str, Any]] = []
    if not rows:
        blocks.append({"placeholder": "这一层没有出线索。"})
    else:
        blocks.append(_lead_block(rows, "一张凭证一条。主体就是凭证号，「异常原因」列写"
                                        "「跨期冲销」。"))

    footnotes = [
        "冲销只有两种：**闭环**（本期暂估 → 本期冲销，对本年没有影响，放过）与"
        "**跨期**（本期只有冲销，整年找不到等额的那笔原始分录）。跨期的含义是"
        "「被冲的那笔不在本期账上」——多半在往年。结转是否另有实提、支付，不进判据："
        "本期暂估 + 冲销已经说明它对本期没有影响。",
        f"另有 {info.get('negative_without_keyword', 0)} 张凭证有负数金额、但摘要里没有"
        "冲销字样——本层靠关键词识别冲销，看不到它们。",
    ]

    return {
        "id": "layer_abnormal",
        "no": "3.5",
        "title": "跨期冲销",
        "kicker": "核算异常 · 冲的那笔不在这个期间",
        "note": "冲销一笔暂估是常规操作，前提是被冲的那笔真的存在。这一层找的是"
                "「只有冲销、没有母体」的那种——被冲的那笔不在这个期间的账上。",
        "headline": head,
        "stats": chips,
        "blocks": blocks,
        "count": len(rows),
        "footnotes": footnotes,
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
# 3. **一屏一件���**。封面给结论与四个数，每节先给一句人话，再给图表，最后给表。
#
# 仍是单文件：样式与脚本内联，图是 SVG，不引任何外链。脚本只做三件锦上添花的事
# （目录高亮、隐藏解说、打印），禁用脚本后报告照样完整可读。

_CSS = """
:root{
  /* 换成淡雅一档的茶绿：墨不纯黑、绿不压深，纸更浅 */
  --ink:#26312b;--ink2:#5c665f;--muted:#877f72;--faint:#a9a297;
  --paper:#f7f5ef;--card:#fffefa;--line:#e9e4d8;--line2:#dcd6c8;
  /* 茶绿（主）+ 浅金（标尺）+ 灰蓝（对照） */
  --green:#3f7a61;--green2:#5b9377;--green-l:#eef5f0;
  --gold:#ab8c5b;--gold2:#c9b183;--gold-l:#f7f1e3;--blue:#6b8a9c;
  /* 语义 */
  --ok:#3f7a61;--ok-bg:#eef5f0;--ok-line:#cfe0d5;
  --warn:#96702a;--warn-bg:#faf3e2;--warn-line:#e6d6ad;
  --bad:#a8564a;--bad-bg:#fbeeea;--bad-line:#eed2c9;
  /* 业务域：都在低饱和的暖冷之间，不抢数据 */
  --d1:#4a8268;--d2:#83968c;--d3:#c2a06a;--d4:#6b8a9c;--d5:#b9af9e;
  --r:18px;--r-sm:13px;
  --shadow:0 2px 6px rgba(38,49,43,.03),0 22px 54px -34px rgba(38,49,43,.3);
  --sans:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",-apple-system,
    BlinkMacSystemFont,"Segoe UI",sans-serif;
  --mono:"SF Mono","JetBrains Mono",Consolas,"Courier New",monospace;
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;color:var(--ink);
  font:16px/1.75 var(--sans);-webkit-font-smoothing:antialiased;
  font-feature-settings:"kern" 1;text-rendering:optimizeLegibility;
  /* 纸底上两团极淡的光：一冷一暖，页面不再是一块平色 */
  background:
    radial-gradient(1100px 560px at 8% -8%,rgba(63,122,97,.05),transparent 60%),
    radial-gradient(900px 480px at 98% 2%,rgba(196,166,116,.06),transparent 56%),
    linear-gradient(180deg,#faf9f4 0%,#f4f2ea 100%);
  background-attachment:fixed}
.sheet{max-width:1180px;margin:0 auto;
  background:linear-gradient(180deg,#fffefa 0%,#fdfcf7 100%);
  box-shadow:var(--shadow);overflow:hidden}
b,strong{font-weight:650}
a{color:var(--green)}
::selection{background:var(--green-l);color:var(--green)}

/* ── 封面 ───────────────────────────────────────────────────────── */
.cover{position:relative;overflow:hidden;color:var(--ink);
  padding:54px 64px 0;border-top:4px solid var(--green);
  background:
    radial-gradient(760px 440px at 90% -18%,rgba(201,177,131,.18),transparent 62%),
    radial-gradient(620px 380px at 2% 112%,rgba(63,122,97,.12),transparent 64%),
    linear-gradient(180deg,#fdfcf8 0%,#f7f6ef 100%)}
.cover::before{content:"";position:absolute;inset:0;pointer-events:none;
  background:radial-gradient(520px 520px at 97% -12%,rgba(201,177,131,.12),transparent 66%)}
.cover-inner{position:relative;z-index:1}
.eyebrow{display:flex;align-items:center;gap:10px;font-size:11.5px;font-weight:650;
  letter-spacing:.2em;color:#8a9a8f}
.eyebrow .dot{width:5px;height:5px;border-radius:50%;background:var(--green2);
  box-shadow:0 0 0 3px rgba(91,147,119,.14)}
.cover h1{margin:20px 0 0;font-size:44px;line-height:1.16;font-weight:650;
  letter-spacing:-.035em;color:#1f2b25}
.cover .lede{margin:15px 0 0;font-size:17px;color:#6c766e;
  line-height:1.7;max-width:none}
.cover .lede b{color:var(--ink);font-weight:600}

.verdict{display:flex;align-items:center;gap:16px;margin:28px 0 0;
  padding:16px 22px 16px 18px;border-radius:16px;
  background:#f2f7f3;
  border:1px solid #dbe7de;border-left:3px solid var(--green)}
.verdict .seal{flex:0 0 38px;width:38px;height:38px;border-radius:50%;display:grid;
  place-items:center;font-size:17px;font-weight:700;line-height:1;
  background:var(--green);color:#fffefa}
.verdict b{display:block;font-size:17px;font-weight:650;color:var(--ink);line-height:1.45}
.verdict span{display:block;font-size:14px;color:#65716a}
.verdict.warn{background:#fbf5e7;border-color:#ecdfc2}
.verdict.warn .seal{background:var(--gold)}
.verdict.bad{background:#fcf0ec;border-color:#f0d8d0}
.verdict.bad .seal{background:var(--bad)}

.kpis{display:grid;grid-template-columns:repeat(4,1fr);margin:30px 0 0;
  border-top:1px solid #e3ded0}
.kpi{padding:22px 24px 24px 0;border-right:1px solid #e7e2d5}
.kpi:last-child{border-right:0;padding-right:0}
.kpi span{display:block;font-size:11.5px;letter-spacing:.1em;font-weight:600;
  color:#9b8a6d}
.kpi b{display:block;margin:9px 0 3px;font-size:40px;line-height:1.04;
  font-weight:620;letter-spacing:-.035em;font-variant-numeric:tabular-nums;
  color:#22302a}
.kpi small{display:block;font-size:12.5px;color:#8c8578}
.kpi.bad b{color:var(--bad)}

.cover-foot{position:relative;z-index:1;display:flex;justify-content:space-between;
  gap:20px;flex-wrap:wrap;margin-top:30px;padding:15px 0 17px;
  border-top:1px solid #e5e0d2;
  font-size:12.5px;color:#9a9384;letter-spacing:.01em}

/* ── 目录（吸顶） ───────────────────────────────────────────────── */
.navwrap{position:sticky;top:0;z-index:30;display:flex;align-items:stretch;
  background:rgba(248,246,240,.88);-webkit-backdrop-filter:blur(12px);
  backdrop-filter:blur(12px);border-bottom:1px solid rgba(20,32,27,.09);
  box-shadow:0 1px 0 rgba(255,255,255,.65) inset}
.toc{display:flex;align-items:stretch;gap:0;padding:0 0 0 52px;flex:1 1 auto;
  min-width:0;overflow-x:auto;scrollbar-width:none}
.toc::-webkit-scrollbar{display:none}
.toc a{position:relative;flex:0 0 auto;padding:15px 7px 13px;font-size:12.5px;
  color:var(--muted);text-decoration:none;white-space:nowrap;
  border-bottom:2px solid transparent;transition:color .15s}
.toc a b{margin-right:6px;font-weight:600;font-size:12px;color:var(--faint);
  font-variant-numeric:tabular-nums;letter-spacing:.04em}
.toc a:hover{color:var(--ink)}
.toc a.on{color:var(--green);border-bottom-color:var(--green)}
.toc a.on b{color:var(--green2)}
.toc a.sub{font-size:11.5px;color:var(--faint);padding-left:5px;padding-right:6px}
.toc a.sub.on{color:var(--green2)}
.tools{display:flex;align-items:center;gap:7px;flex:0 0 auto;padding:0 18px 0 14px;
  border-left:1px solid rgba(20,32,27,.09);background:rgba(248,246,240,.96)}
.tools button{font:inherit;font-size:12px;color:var(--ink2);cursor:pointer;
  padding:6px 11px;border:1px solid var(--line2);border-radius:999px;
  background:#fffefa;transition:.15s;white-space:nowrap;
  box-shadow:0 1px 2px rgba(20,32,27,.03)}
.tools button:hover{border-color:var(--green2);color:var(--green);background:var(--green-l)}
.tools button[aria-pressed="true"]{background:#12362b;border-color:#12362b;color:#f8f3e7}

/* ── 分节 ───────────────────────────────────────────────────────── */
main{padding:10px 64px 72px}
section{margin-top:58px;scroll-margin-top:78px}
.sec-head{display:flex;align-items:baseline;gap:16px;
  padding-bottom:15px;border-bottom:1px solid var(--line)}
/* 节号是"页边上的编号"，不是徽章：大、细、右缘贴齐，标题从它右边起。
   用 baseline 而不是 flex-end——数字的基线要和标题的基线落在同一条线上 */
.secno{flex:0 0 76px;text-align:right;font-size:44px;line-height:1;font-weight:300;
  letter-spacing:-.035em;color:#a2855a;font-variant-numeric:tabular-nums}
.sec-title{display:flex;flex-direction:column;gap:2px;min-width:0}
section h2{margin:0;font-size:26px;line-height:1.26;font-weight:650;
  letter-spacing:-.028em;color:var(--ink)}
.kicker{font-size:13px;color:var(--muted);letter-spacing:.01em}
.head-tools{margin-left:auto;display:flex;align-items:center;gap:9px;align-self:center}
.count{font-size:12.5px;color:#8b744d;background:#f7f2e8;
  border:1px solid #e5ddce;padding:5px 12px;border-radius:999px;
  font-variant-numeric:tabular-nums;white-space:nowrap}
/* 折叠：整节收起来只留标题行，页面就成了一张目录 */
.sec-head{cursor:pointer}
.sec-head:hover .sec-title h2{color:var(--green)}
.fold{display:inline-flex;align-items:center;gap:6px;font:inherit;font-size:12px;
  color:var(--muted);cursor:pointer;padding:5px 11px;border:1px solid var(--line2);
  border-radius:999px;background:var(--card);transition:.15s;white-space:nowrap}
.fold:hover{border-color:var(--green2);color:var(--green);background:var(--green-l)}
.fold .chev{width:6px;height:6px;border-right:1.5px solid currentColor;
  border-bottom:1.5px solid currentColor;transform:rotate(-135deg);
  margin-top:2px}
section.folded .fold .chev{transform:rotate(45deg);margin-top:-2px}
section.folded .sec-title h2{color:var(--ink2)}
section.folded .note{display:none}
/* 不设 max-width：ch 单位按 "0" 的宽度算，中文一行排到 2/3 就折，右边空一大块 */
.note{margin:20px 0 0;max-width:none;font-size:15.5px;line-height:1.9;color:var(--ink2);
  text-wrap:pretty}
.note b{color:var(--ink)}
h3.sub{margin:42px 0 0;font-size:15px;font-weight:650;color:var(--ink);letter-spacing:-.005em;
  display:flex;align-items:center;gap:10px}
h3.sub::before{content:"";width:14px;height:2px;border-radius:2px;
  background:linear-gradient(90deg,var(--gold2),rgba(201,168,109,0))}

/* ── 数字卡 ─────────────────────────────────────────────────────── */
.statrow{display:grid;grid-template-columns:repeat(auto-fit,minmax(184px,1fr));
  gap:14px;margin:22px 0 0}
.stat{position:relative;overflow:hidden;padding:16px 18px 17px;
  border:1px solid #e6dfd1;border-radius:var(--r-sm);
  background:linear-gradient(180deg,#fffefb 0%,#faf7f0 100%);
  box-shadow:0 5px 14px rgba(20,32,27,.035)}
.stat::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;
  background:#cfc4b0}
.stat span{display:block;font-size:12px;color:#7c7466;letter-spacing:.035em;
  font-weight:600;line-height:1.5}
.stat b{display:block;margin-top:6px;font-size:25px;line-height:1.25;font-weight:640;
  font-variant-numeric:tabular-nums;letter-spacing:-.03em;color:#17231e}
.stat.bad::before{background:var(--bad)}
.stat.bad b{color:var(--bad)}
.stat.bad{border-color:var(--bad-line);background:linear-gradient(180deg,#fffaf8,#fdf2ee)}

/* ── 结论句 ─────────────────────────────────────────────────────── */
p.head{margin:24px 0 0;padding:19px 24px 19px 22px;font-size:16.5px;line-height:1.85;
  color:#1c2a24;text-wrap:pretty;border-radius:0 14px 14px 0;
  background:linear-gradient(100deg,var(--green-l) 0%,rgba(234,245,238,.42) 46%,#fffdf8 100%);
  border-left:3px solid var(--green2)}

/* ── 表格 ───────────────────────────────────────────────────────── */
.tablewrap{margin-top:16px;border:1px solid #e7e0d3;border-radius:16px;
  overflow:hidden;background:#fffefa}
table{width:100%;border-collapse:collapse;font-size:14px;line-height:1.6;
  font-variant-numeric:tabular-nums}
table.fixed{table-layout:fixed}
thead th{background:#f7f2e8;color:#8b8375;font-size:11.5px;font-weight:650;
  letter-spacing:.06em;padding:11px 16px;border-bottom:1px solid #e7e0d3;
  white-space:nowrap;text-align:left}
td{padding:13px 16px;border-bottom:1px dashed #eee8dc;vertical-align:middle;
  text-align:left}
tbody tr:last-child td{border-bottom:0}
tbody tr{transition:background .12s}
tbody tr:hover{background:#fbf8f1}
td:first-child{font-weight:600;color:var(--ink)}
td.num,th.num{text-align:right;white-space:nowrap}
td.wrap{white-space:normal;font-weight:400;color:var(--ink2)}
.badge{display:inline-block;font-size:12px;font-weight:650;padding:3px 10px;
  border-radius:999px;line-height:1.6;white-space:nowrap;letter-spacing:.01em}
.badge.ok{background:var(--ok-bg);color:var(--ok);border:1px solid var(--ok-line)}
.badge.warn{background:var(--warn-bg);color:var(--warn);border:1px solid var(--warn-line)}
.badge.bad{background:var(--bad-bg);color:var(--bad);border:1px solid var(--bad-line)}
.badge.mute{background:#f2eee5;color:#7c7466;border:1px solid #e5ddce}

/* 占比条：数字照写，条只是让"谁大谁小"变成一眼的事 */
.barcell{display:flex;align-items:center;gap:10px;justify-content:flex-end}
.barcell .track{flex:1;min-width:34px;max-width:92px;height:7px;border-radius:999px;
  background:#f0ebe0;overflow:hidden}
.barcell .track i{display:block;height:100%;border-radius:999px;
  background:linear-gradient(90deg,#8cbaa1,#4a8268)}
.barcell em{font-style:normal;color:var(--ink2);min-width:46px;text-align:right}

/* HHI 热力：只用单一深绿，不用红绿——集中度高不等于坏 */
.heat{display:inline-block;min-width:58px;text-align:right;padding:3px 9px;
  border-radius:8px;font-variant-numeric:tabular-nums}
.heat.strong{color:#fbf7ec;font-weight:650}

/* ── 图 ─────────────────────────────────────────────────────────── */
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(400px,1fr));
  gap:16px;margin-top:20px}
.charts.single{grid-template-columns:1fr}
figure{margin:0;border:1px solid #e6dfd2;border-radius:16px;
  background:linear-gradient(180deg,#fffefa,#fdfaf3);
  padding:18px 20px 10px;
  box-shadow:0 4px 12px rgba(20,32,27,.025)}
figure svg{display:block;width:100%;height:auto}

/* ── 金额构成（域） ─────────────────────────────────────────────── */
.comp{margin-top:20px;border:1px solid #e7e0d3;border-radius:16px;
  background:#fffefa;padding:22px 24px 18px;
  box-shadow:0 4px 12px rgba(20,32,27,.025)}
.comp-bar{display:flex;width:100%;height:36px;border-radius:9px;overflow:hidden;
  gap:2px;background:#f0ebe0;box-shadow:inset 0 1px 2px rgba(20,32,27,.06)}
.comp-bar .seg{display:flex;align-items:center;justify-content:center;font-size:12.5px;
  font-weight:650;color:#fffdf8;letter-spacing:.02em;min-width:0;overflow:hidden}
.comp-bar .seg.d1{background:var(--d1)}.comp-bar .seg.d2{background:var(--d2)}
.comp-bar .seg.d3{background:var(--d3)}.comp-bar .seg.d4{background:var(--d4)}
.comp-bar .seg.d5{background:var(--d5)}
.comp-legend{display:grid;grid-template-columns:1fr 1fr;gap:0 44px;margin-top:16px}
.comp-legend .row{display:grid;grid-template-columns:11px minmax(56px,auto) 1fr auto;
  align-items:center;gap:10px;padding:9px 0;border-bottom:1px dashed #eee8dc;
  font-size:13.5px;white-space:nowrap}
.comp-legend .sw{width:10px;height:10px;border-radius:3px}
.comp-legend .nm{color:var(--ink);font-weight:600}
.comp-legend .vl{color:var(--ink2);font-variant-numeric:tabular-nums;text-align:right}
.comp-legend .pc{color:var(--muted);font-size:12.5px;text-align:right;min-width:86px;
  font-variant-numeric:tabular-nums}

/* ── 排行 ───────────────────────────────────────────────────────── */
.rank{margin-top:22px}
.rank h4{margin:0 0 12px;font-size:12px;font-weight:650;color:#9a9181;
  letter-spacing:.09em}
.rank .row{display:grid;grid-template-columns:26px 132px 1fr 132px;align-items:center;
  gap:14px;padding:9px 0;border-bottom:1px dashed #eee8dc;font-size:14px}
.rank .row:last-child{border-bottom:0}
.rank .rk{font:600 12px/1 var(--mono);color:var(--faint)}
.rank .nm{color:var(--ink);font-weight:600;white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis}
.rank .nm i{font-style:normal;font-size:11.5px;color:var(--muted);font-weight:400;
  margin-left:7px}
.rank .bar{height:9px;border-radius:999px;background:#f2eee5;overflow:hidden}
.rank .bar i{display:block;height:100%;border-radius:999px;
  background:linear-gradient(90deg,#8cbaa1,#4a8268)}
.rank .vl{text-align:right;color:var(--ink2);font-variant-numeric:tabular-nums;
  font-size:13.5px}
.rank .vl em{font-style:normal;color:var(--muted);margin-left:7px;font-size:12.5px}

/* ── 优先级分布 ─────────────────────────────────────────────────── */
.prio{margin-top:22px;border:1px solid #e7e0d3;border-radius:16px;background:#fffefa;
  padding:18px 22px;box-shadow:0 4px 12px rgba(20,32,27,.025)}
.prio-bar{display:flex;height:13px;border-radius:999px;overflow:hidden;gap:2px;
  background:#f2eee5}
.prio-bar span{display:block;height:100%}
.prio-bar .hi{background:linear-gradient(90deg,#d29383,#a8564a)}
.prio-bar .mid{background:linear-gradient(90deg,#dcc59a,#c2a06a)}
.prio-bar .lo{background:#c3b9a8}
.prio-legend{display:flex;flex-wrap:wrap;gap:22px;margin-top:12px;font-size:13px;
  color:var(--ink2)}
.prio-legend i{display:inline-block;width:9px;height:9px;border-radius:2px;
  margin-right:7px}
.prio-legend b{font-variant-numeric:tabular-nums;color:var(--ink);margin-left:5px}

/* ── 分层导览 ───────────────────────────────────────────────────── */
.layers{display:grid;grid-template-columns:repeat(auto-fit,minmax(196px,1fr));
  gap:14px;margin:22px 0 0}
.lcard{position:relative;display:block;text-decoration:none;color:inherit;
  border:1px solid #e6dfd1;border-radius:16px;padding:17px 18px 15px;
  background:linear-gradient(180deg,#fffefb 0%,#faf7f0 100%);
  box-shadow:0 5px 14px rgba(20,32,27,.035);
  transition:transform .16s ease,box-shadow .16s ease,border-color .16s ease;
  overflow:hidden}
.lcard::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;
  background:transparent;transition:background .18s}
.lcard:hover{transform:translateY(-1px);border-color:#dcd3c2;
  box-shadow:0 10px 22px rgba(20,32,27,.06)}
.lcard:hover::before{background:var(--green2)}
.lcard .no{font:600 11px/1 var(--mono);color:var(--faint);letter-spacing:.1em}
.lcard .nm{display:block;margin:8px 0 1px;font-size:14.5px;font-weight:650;color:#2c3832}
.lcard .ct{margin-top:2px;font-size:31px;font-weight:640;line-height:1.1;color:#17231e;
  font-variant-numeric:tabular-nums;letter-spacing:-.04em}
.lcard small{display:block;margin-top:4px;font-size:12px;color:#9a9181}
.lcard .mini{display:block;height:4px;border-radius:999px;background:#f0ebe0;
  margin-top:12px;overflow:hidden}
.lcard .mini i{display:block;height:100%;border-radius:999px;
  background:linear-gradient(90deg,#8cbaa1,#4a8268)}
.lcard.zero .ct{color:var(--faint)}
.lcard.zero::before{background:var(--line2)}
.lcard.zero .mini i{background:var(--line2)}

/* ── 空态、脚注、页脚 ───────────────────────────────────────────── */
.empty{margin-top:18px;padding:20px 22px;border:1px dashed var(--line2);
  border-radius:14px;background:#faf7f0;color:var(--ink2);font-size:14.5px;line-height:1.9}
ul.notes{margin:26px 0 0;padding:0;list-style:none;color:#9a9181;
  font-size:13px;line-height:1.95;max-width:none;text-wrap:pretty}
ul.notes li{position:relative;padding-left:17px;margin-top:6px}
ul.notes li::before{content:"";position:absolute;left:2px;top:.86em;width:4px;height:4px;
  border-radius:50%;background:#cfc4b0}
ul.notes b{color:#5c665f;font-weight:650}

footer{display:flex;gap:40px;flex-wrap:wrap;justify-content:space-between;
  padding:34px 64px 38px;background:#f6f4ea;border-top:1px solid #e6e1d4;
  color:#9a9384;font-size:12.5px;line-height:1.95}
footer b{display:block;color:#3d4842;font-size:13px;font-weight:650;
  margin-bottom:6px;letter-spacing:.01em}
footer div{max-width:48ch}

/* 只看结论：把解说与脚注收起来，表格和图留着 */
body.compact .note,body.compact ul.notes{display:none}

@media (max-width:980px){
  .cover{padding:36px 28px 0}
  .cover h1{font-size:31px}
  .cover .lede{font-size:15.5px}
  main{padding:8px 28px 48px}
  .toc{padding:0 20px}
  .kpis{grid-template-columns:repeat(2,1fr)}
  .kpi{padding:18px 18px 18px 0}
  .kpi:nth-child(2){border-right:0}
  .kpi:nth-child(n+3){border-top:1px solid rgba(216,198,164,.14)}
  .kpi b{font-size:33px}
  .secno{flex:0 0 52px;font-size:30px}
  section h2{font-size:22px}
  footer{padding:28px}
  .rank .row{grid-template-columns:22px 96px 1fr;row-gap:6px}
  .rank .vl{grid-column:2/4;text-align:left}
  .charts{grid-template-columns:1fr}
  .comp-legend{grid-template-columns:1fr!important;grid-template-rows:none!important;
    grid-auto-flow:row!important}
}
/* 窄屏不强压：八列的表和图挤进 430px 只会变成一片碎字，宁可横向滑动 */
@media (max-width:700px){
  .tablewrap{overflow-x:auto}
  table{min-width:640px}
  figure{overflow-x:auto}
  figure svg{min-width:520px}
  .comp-bar{height:28px}
  .comp-bar .seg{font-size:11px}
}

/* ── 2.4 科目对投入产出矩阵 ─────────────────────────────────────── */
.mx-tools{display:flex;justify-content:space-between;align-items:flex-start;gap:18px;
  margin:4px 0 12px;flex-wrap:wrap}
.mx-hint{font-size:12.5px;color:var(--muted);line-height:1.8;flex:1 1 420px}
.mxseg{display:inline-flex;border:1px solid var(--line2);border-radius:10px;
  overflow:hidden;background:var(--card);flex:0 0 auto;
  box-shadow:0 1px 2px rgba(38,49,43,.03)}
.mxseg button{border:0;background:transparent;padding:6px 14px;font:inherit;
  font-size:12.5px;color:var(--ink2);cursor:pointer;transition:.15s}
.mxseg button+button{border-left:1px solid var(--line)}
.mxseg button:hover{background:var(--green-l);color:var(--green)}
.mxseg button.on{background:var(--green);color:#fffefa}
.mx-wrap{overflow-x:auto;border:1px solid var(--line);
  border-radius:14px;background:var(--card);padding:10px 12px 12px}
/* 30px 一格：45 个科目时一格 17px、列头竖排 10px，只能看到一片点阵 */
/* 100% 宽 + 固定列宽：格子由"剩下的宽度 / 18"自己算，屏幕上撑满卡片，
   打印时自动收窄到纸内。写死 px 的话，宽屏两侧空一大条、纸上又顶破边。 */
table.mx{border-collapse:separate;border-spacing:0;min-width:0;
  table-layout:fixed;width:100%;margin:0}
/* 中文竖排只写 writing-mode，不要再 rotate(180deg)：那个变换是给西文用的，
   中文会变成字头朝下的"颠倒字" */
table.mx th.c{position:sticky;top:0;z-index:3;background:transparent;
  border-bottom:1px solid var(--line2);height:124px;vertical-align:bottom;padding:0}
/* 中文竖排用 writing-mode 就够（正立、从上往下读），不要再 rotate(180deg)。
   竖排的文本行默认贴单元格右缘，看着像串到隔壁列；用绝对定位 + 平移把它钉在列中 */
table.mx th.c span{position:absolute;bottom:7px;left:50%;transform:translateX(-50%);
  writing-mode:vertical-rl;font-weight:500;font-size:12.5px;color:#43514a;
  white-space:nowrap;letter-spacing:.04em}
table.mx th.r{position:sticky;left:0;z-index:2;background:var(--card);
  text-align:right;padding:0 11px 0 4px;height:36px;font-weight:400;
  font-size:11.5px;color:var(--ink2);white-space:nowrap;
  overflow:hidden}
table.mx th.corner{position:sticky;left:0;top:0;z-index:5;background:var(--card);
  font-size:10.5px;color:var(--faint);padding:0 12px 8px 4px;text-align:left;
  vertical-align:bottom;white-space:nowrap;overflow:hidden}
table.mx td{height:36px;
  border-right:1px solid rgba(233,228,216,.42);
  border-bottom:1px solid rgba(233,228,216,.42);text-align:center;
  color:var(--ink2);font-size:11.5px;line-height:36px;padding:0;cursor:default;
  transition:outline-color .12s}
table.mx td.zero{background:transparent;border-color:rgba(233,228,216,.28)}
table.mx td.in{color:#fffefa;font-weight:600}
table.mx td.diag{box-shadow:inset 0 0 0 1.5px rgba(171,140,91,.75)}
table.mx td.hl{outline:1.5px solid rgba(63,122,97,.55);outline-offset:-1.5px}
table.mx th.r.hl,table.mx th.c.hl{color:var(--green);font-weight:600}
table.mx tfoot td{position:sticky;bottom:0;z-index:2;background:var(--card);
  border-top:1px solid var(--line2);font-size:10.5px;color:var(--faint);
  height:26px;line-height:26px}
table.mx tfoot th{position:sticky;left:0;bottom:0;z-index:4;background:var(--card);
  border-top:1px solid var(--line2);text-align:right;padding:0 12px 0 4px;
  font-size:10.5px;color:var(--muted);font-weight:500;white-space:nowrap}

/* ── 2.5 科目连接图谱 ─────────────────────────────────────────── */
/* 四个根科目等宽：flex:1 1 0 让它们按容器均分，与文字长短无关；
   名字过长时省略号 + title 兜住，不会把卡片撑成宽窄不一 */
.tr-tabs{display:flex;flex-wrap:wrap;gap:8px;margin:2px 0 14px}
.tr-tab{flex:1 1 160px;min-width:0;
  border:1px solid var(--line2);background:var(--card);border-radius:11px;
  padding:9px 13px;text-align:left;cursor:pointer;font:inherit;color:var(--ink2);
  transition:.15s;box-shadow:0 1px 2px rgba(38,49,43,.03)}
.tr-tab b{display:block;font-size:13px;font-weight:600;letter-spacing:-.01em;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tr-tab span{display:block;font-size:10.5px;color:var(--faint);margin-top:2px;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tr-tab:hover{border-color:var(--green2);background:var(--green-l)}
.tr-tab.on{border-color:var(--green);background:#f2f7f3;
  box-shadow:inset 0 0 0 1px var(--green)}
.tr-tab.on b{color:var(--green)}
/* 树会随账套"发散"：往来科目多的账能长到一米高。把框定高、内部滚动，
   页面节奏就不会被一棵树顶乱 */
.tr-panes{position:relative;border:1px solid var(--line);border-radius:14px;
  padding:18px 16px;overflow:auto;max-height:560px;
  background:linear-gradient(180deg,#fffefa,#fdfcf7);
  scrollbar-width:thin;scrollbar-color:#cfd8cd transparent}
.tr-panes::-webkit-scrollbar{width:9px;height:9px}
.tr-panes::-webkit-scrollbar-thumb{background:#cfd8cd;border-radius:9px;
  border:2px solid #fffefa}
.tr-panes::-webkit-scrollbar-thumb:hover{background:#b6c6b9}
.tr-panes::-webkit-scrollbar-track{background:transparent}
/* 内容超过框高时，在框下补一句"框内可滚动"：不写这句，人以为图就到这儿了。
   放在框外而不是框里——浮在框内的标会被滚动条与圆角切掉，也压住节点 */
.tr-more{display:none;margin-top:8px;font-size:11.5px;color:var(--muted)}
.tr-wrap.scrollable .tr-more{display:block}
.tr-pane{display:none}
.tr-pane.on{display:block}
/* 小标题只在打印时出现：屏幕上有上方标签，不必重复 */
.tr-cap{display:none}
.tr-pane svg{margin:0 auto}
.tr-name{font-size:12.5px;fill:#2c3a33;dominant-baseline:middle}
.tr-root-name{font-size:12.5px;fill:#fffefa;font-weight:650;dominant-baseline:middle}
.tr-pct{font-size:10.5px;fill:#96907f;dominant-baseline:middle}
.tr-legend{display:flex;gap:8px 18px;flex-wrap:wrap;margin-top:12px;font-size:11.5px;
  color:var(--muted)}
.tr-legend i{display:inline-block;width:9px;height:9px;border-radius:2px;
  margin-right:6px;vertical-align:-1px}
.lg-open{background:#3f7a61}.lg-stop{background:#b9b3a5}
.lg-cycle{background:#c9b183}.lg-rev{background:#a8564a}.lg-sum{background:#dcd6c8}
@media print{
  body{background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  .sheet{box-shadow:none;max-width:none;background:#fffdf8}
  .navwrap{display:none}
  main{padding:0 0 24px}
  section{margin-top:34px}
  .lcard:hover{transform:none;box-shadow:0 5px 14px rgba(20,32,27,.035)}
  tr,figure,.lcard,.stat,.kpi,.comp,.prio{break-inside:avoid}
  section h2,h3.sub{break-after:avoid}
  .sec-body{display:block!important}
  .fold{display:none}
  table{font-size:13px}
  td{padding:11px 11px}
  thead th{padding:10px 11px}
  /* 打印宽度只有 A4 的内宽：矩阵按屏幕尺寸会顶到纸张边缘被裁，缩到 26px 一格 */
  .mx-wrap{overflow:visible}
  table.mx td,table.mx th.c{width:26px;min-width:26px;max-width:26px;height:26px;
    line-height:26px;font-size:10px}
  table.mx th.r,table.mx th.corner{min-width:118px;max-width:118px;font-size:10.5px}
  table.mx th.c{height:114px}
  .tr-panes{overflow:visible;max-height:none}
  .tr-pane{display:block!important}
  .tr-pane+.tr-pane{margin-top:16px;padding-top:14px;border-top:1px dashed var(--line)}
  .tr-cap{display:block;font-size:12px;color:var(--muted);margin-bottom:6px}
  .tr-more{display:none!important}
  @page{margin:14mm 12mm}
}
@media (prefers-reduced-motion:reduce){
  *{transition:none!important;animation:none!important;scroll-behavior:auto!important}
}

"""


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


def _html_table(table: Dict[str, Any]) -> str:
    columns: Sequence[str] = table.get("columns") or []
    rows: Sequence[Sequence[Any]] = table.get("rows") or []
    widths = table.get("widths") or []
    numeric = set(table.get("numeric") or [])
    badges = set(table.get("badges") or [])
    bars = table.get("bars") or {}          # 列索引 → 满格对应的百分比
    heats = set(table.get("heats") or [])   # 列索引 → 按 0..1 上底色
    title = table.get("title")

    def head_cell(index: int, name: str) -> str:
        scope = " scope='col'"
        return (f"<th{scope} class='num'>{html.escape(name)}</th>" if index in numeric
                else f"<th{scope}>{html.escape(name)}</th>")

    def body_cell(index: int, name: str, value: Any) -> str:
        text = html.escape(str(value if value is not None else ""))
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
        return f"<td{attr}>{text}</td>"

    colgroup = ("<colgroup>" + "".join(f"<col style='width:{w}'>" for w in widths)
                + "</colgroup>") if widths else ""
    head = "".join(head_cell(i, name) for i, name in enumerate(columns))
    body = "".join(
        "<tr>" + "".join(body_cell(i, name, row[i] if i < len(row) else "")
                         for i, name in enumerate(columns)) + "</tr>"
        for row in rows)
    klass = " class='fixed'" if widths else ""
    block = (f"<div class='tablewrap'><table{klass}>{colgroup}"
             f"<thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div>")
    return (f"<h3 class='sub'>{html.escape(title)}</h3>" if title else "") + block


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
    obs_fill, exp_fill, exp_edge = "#5b9377", "#f5ead4", "#e2d2b1"

    values = [obs.get(d, 0) / total for d in digits]
    exps = [expect.get(d, 0.0) for d in digits]
    peak = max(max(values or [0.0]), max(exps or [0.0])) or 0.01
    # 上沿抬到 10% 的整数倍：刻度就是 0/10/20/30%，不用画一半去标 17.5%
    ymax = math.ceil(peak * 1.06 * 10) / 10

    step = (width - left - right) / len(digits)
    bar = min(14.0, step * 0.3)
    parts: List[str] = [
        f"<svg viewBox='0 0 {width} {height}' role='img' "
        f"aria-label='{html.escape(title)}'>",
        f"<text x='{left - 8}' y='22' font-size='14' font-weight='650' fill='{ink}'>"
        f"{html.escape(title)}</text>",
    ]
    if note:
        parts.append(f"<text x='{width - right}' y='22' font-size='11.5' fill='{dim}' "
                     f"text-anchor='end'>{html.escape(note)}</text>")

    ticks = int(round(ymax * 10))
    for index in range(ticks + 1):
        y = baseline - (index / ticks) * plot_h
        parts.append(f"<line x1='{left - 4}' y1='{y:.1f}' x2='{width - right}' "
                     f"y2='{y:.1f}' stroke='{grid}' stroke-width='1'/>")
        parts.append(f"<text x='{left - 10}' y='{y + 4:.1f}' font-size='10.5' "
                     f"fill='{dim}' text-anchor='end'>{index * 10}%</text>")

    for index, digit in enumerate(digits):
        cx = left + step * (index + 0.5)
        exp_h = exps[index] / ymax * plot_h
        obs_h = values[index] / ymax * plot_h
        parts.append(f"<rect x='{cx - bar - 2.5:.1f}' y='{baseline - exp_h:.1f}' "
                     f"width='{bar:.1f}' height='{max(exp_h, 1.0):.1f}' rx='2' "
                     f"fill='{exp_fill}' stroke='{exp_edge}' stroke-width='.8'/>")
        parts.append(f"<rect x='{cx + 2.5:.1f}' y='{baseline - obs_h:.1f}' "
                     f"width='{bar:.1f}' height='{max(obs_h, 1.0):.1f}' rx='2' "
                     f"fill='{obs_fill}'/>")
        parts.append(f"<text x='{cx:.1f}' y='{baseline + 22}' font-size='12' "
                     f"fill='{dim}' text-anchor='middle'>{digit}</text>")

    parts.append(f"<line x1='{left - 4}' y1='{baseline}' x2='{width - right}' "
                 f"y2='{baseline}' stroke='#d6ccba' stroke-width='1.2'/>")
    # 图例画成两个小方块：只写"深色/浅色"要人去猜哪个是哪个
    ly = height - 16
    parts.append(f"<rect x='{left - 8}' y='{ly - 8}' width='10' height='10' rx='2.5' "
                 f"fill='{obs_fill}'/>")
    parts.append(f"<text x='{left + 9}' y='{ly + 1}' font-size='11.5' fill='{dim}'>实际</text>")
    parts.append(f"<rect x='{left + 52}' y='{ly - 8}' width='10' height='10' rx='2.5' "
                 f"fill='{exp_fill}' stroke='{exp_edge}' stroke-width='.8'/>")
    parts.append(f"<text x='{left + 69}' y='{ly + 1}' font-size='11.5' fill='{dim}'>"
                 f"本福特期望</text>")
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

    return (f"<div class='comp'><div class='comp-bar' role='img' "
            f"aria-label='各业务域金额占比'>{segs}</div>"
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
    return f"<div class='statrow'>{cells}</div>"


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


def _html_block(block: Dict[str, Any]) -> str:
    out: List[str] = []
    if block.get("layer_cards"):
        out.append(_html_layer_cards(block["layer_cards"]))
    if block.get("priority"):
        out.append(_html_priority(block["priority"]))
    if block.get("heading"):
        anchor = block.get("anchor")
        ident = f" id='{anchor}'" if anchor else ""
        out.append(f"<h3 class='sub'{ident}>{html.escape(block['heading'])}</h3>")
    if block.get("note"):
        out.append(f"<p class='note'>{_rich(block['note'])}</p>")
    if block.get("months"):
        out.append(f"<div class='charts single'><figure>"
                   f"{_svg_months(block['months'])}</figure></div>")
    if block.get("composition"):
        out.append(_html_composition(block["composition"]))
    if block.get("table"):
        out.append(_html_table(block["table"]))
    if block.get("charts"):
        out.append(_html_charts(block["charts"]))
    if block.get("matrix") is not None:
        out.append(_html_matrix(block["matrix"]))
    if block.get("trees") is not None:
        out.append(_html_tree(block["trees"], block.get("labels") or {}))
    if block.get("placeholder"):
        out.append(f"<div class='empty'>{_rich(block['placeholder'])}</div>")
    return "".join(out)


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
        parts.append(
            f"<rect x='{x:.1f}' y='{y:.1f}' width='{box_w:.1f}' height='{box_h}' rx='7' "
            f"fill='{fill}' stroke='{color}' stroke-width='1.4'{dash}/>")
        # 根节点是实心茶绿，字要翻白；其余节点白底深字
        name_cls = "tr-root-name" if node["flag"] == "root" else "tr-name"
        parts.append(
            f"<text x='{x + 11:.1f}' y='{float(node['y']):.1f}' class='{name_cls}' "
            f"font-weight='{weight}'>{html.escape(str(node['name']))}</text>")
        if node["flag"] != "root":
            share = float(node["share"])
            text = f"{round(share * 100)}%" if share >= 0.005 else "<1%"
            parts.append(
                f"<text x='{x + box_w - 11:.1f}' y='{float(node['y']):.1f}' "
                f"class='tr-pct' text-anchor='end'>{text}</text>")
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
    return (
        "<div class='tr-tabs'>" + "".join(tabs) + "</div>"
        + "<div class='tr-wrap'><div class='tr-panes'>" + "".join(panes) + "</div>"
        + "<div class='tr-more'>↕ 这一棵分支较多，框内可上下滚动</div></div>"
        + "<div class='tr-legend'>"
        + "<span><i class='lg-open'></i>继续展开</span>"
        + "<span><i class='lg-stop'></i>止（清晰科目 / 损益）</span>"
        + "<span><i class='lg-cycle'></i>环（回到路径上方）</span>"
        + "<span><i class='lg-rev'></i>逆向往来</span>"
        + "<span><i class='lg-sum'></i>其余科目合并</span></div>")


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
    for block in section.get("blocks") or []:
        inner.append(_html_block(block))
    if section.get("footnotes"):
        items = "".join(f"<li>{_rich(note)}</li>" for note in section["footnotes"])
        inner.append(f"<ul class='notes'>{items}</ul>")

    return (f"<section id='{sid}'><div class='sec-head'>{''.join(head)}</div>"
            f"<div class='sec-body' id='{sid}-body'>"
            f"<p class='note'>{_rich(section.get('note', ''))}</p>"
            f"{''.join(inner)}</div></section>")


_SCRIPT = """
(function(){
  var links=[].slice.call(document.querySelectorAll('.toc a[href^="#"]'));
  var sections=links.map(function(a){
    return document.getElementById(a.getAttribute('href').slice(1));
  });
  var current=null;
  function mark(){
    // 以视口上沿往下 96px 为判据：正在读的那一节，标题刚被顶到目录下方
    var line=window.scrollY+96, index=-1;
    sections.forEach(function(el,i){if(el&&el.offsetTop<=line){index=i;}});
    var next=index>=0?sections[index]:null;
    if(next===current){return;}
    current=next;
    links.forEach(function(a){a.classList.remove('on');});
    if(next){var i=sections.indexOf(next);if(i>=0){links[i].classList.add('on');}}
  }
  // 直接在 scroll 里算：全篇只有八个分节，读八次 offsetTop 的代价远小于
  // 一层节流带来的"滚到底了高亮还在上一节"。滚动事件本身已由浏览器合并。
  window.addEventListener('scroll',mark,{passive:true});
  window.addEventListener('resize',mark);
  mark();
  var compact=document.getElementById('btn-compact');
  if(compact){
    compact.addEventListener('click',function(){
      var on=document.body.classList.toggle('compact');
      compact.setAttribute('aria-pressed',on?'true':'false');
      compact.textContent=on?'显示解说':'只看结论';
    });
  }
  var print=document.getElementById('btn-print');
  if(print){print.addEventListener('click',function(){window.print();});}

  // ── 分节折叠：点标题行或按钮都能收放；目录跳转时自动展开，免得跳到一条空标题
  function foldSet(section, folded){
    var body=document.getElementById(section.id+'-body');
    var btn=section.querySelector('.fold');
    if(!body||!btn){return;}
    body.style.display=folded?'none':'';
    section.classList.toggle('folded',folded);
    btn.setAttribute('aria-expanded',folded?'false':'true');
    btn.setAttribute('title',folded?'展开这一节':'收起这一节');
    var lbl=btn.querySelector('.lbl');
    if(lbl){lbl.textContent=folded?'展开':'收起';}
  }
  [].forEach.call(document.querySelectorAll('section > .sec-head'),function(head){
    head.addEventListener('click',function(e){
      if(e.target.closest('a')){return;}
      var section=head.parentNode;
      foldSet(section,!section.classList.contains('folded'));
    });
  });
  // 按钮不另绑事件：它就在标题行里，点击冒泡上去由上面那个处理器统一收放，
  // 键盘回车触发的也是 click，一样有效
  links.forEach(function(a){
    a.addEventListener('click',function(){
      var target=document.getElementById(a.getAttribute('href').slice(1));
      if(!target){return;}
      var section=target.closest('section');
      if(section){foldSet(section,false);}
    });
  });

  // ── 2.4 矩阵：列构成 / 行构成切换（只改颜色与数字，不重排表格）
  function mxBg(v,a){
    if(a<0){return 'rgba(168,86,74,'+(0.05+0.55*Math.min(1,Math.sqrt(Math.abs(v))*1.15)).toFixed(3)+')';}
    return 'rgba(63,122,97,'+(0.02+0.66*Math.min(1,Math.sqrt(Math.max(v,0))*1.10)).toFixed(3)+')';
  }
  var mxMode='col';
  function mxPaint(){
    [].forEach.call(document.querySelectorAll('td.mx-cell'),function(td){
      if(td.dataset.c===undefined){return;}
      var v=parseFloat(mxMode==='row'?td.dataset.r:td.dataset.c)||0;
      var a=parseFloat(td.dataset.a)||0;
      td.style.background=mxBg(v,a);
      td.textContent=Math.abs(v)>=0.08?(v*100).toFixed(0):(a<0?'-':'');
      // 底色深的那格字要翻白；切到行构成后同一格可能变浅，这里必须跟着改回来
      td.classList.toggle('in', Math.abs(v)>=0.48);
    });
  }
  [].forEach.call(document.querySelectorAll('.mxseg button'),function(btn){
    btn.addEventListener('click',function(){
      [].forEach.call(document.querySelectorAll('.mxseg button'),function(b){b.classList.remove('on');});
      btn.classList.add('on'); mxMode=btn.dataset.mx; mxPaint();
    });
  });
  mxPaint();

  // ── 2.4 矩阵：鼠标落在哪一格，把那一行、那一列的标题一起点亮
  var mxTable=document.querySelector('table.mx');
  if(mxTable){
    var rowHeads=[].slice.call(mxTable.querySelectorAll('tbody th.r'));
    var colHeads=[].slice.call(mxTable.querySelectorAll('thead th.c'));
    var mxCells=[].slice.call(mxTable.querySelectorAll('td.mx-cell'));
    function mxClear(){
      mxCells.forEach(function(c){c.classList.remove('hl');});
      rowHeads.forEach(function(t){t.classList.remove('hl');});
      colHeads.forEach(function(t){t.classList.remove('hl');});
    }
    mxTable.addEventListener('mouseover',function(e){
      var td=e.target&&e.target.closest?e.target.closest('td'):null;
      if(!td||td.dataset.i===undefined){return;}
      var i=td.dataset.i, j=td.dataset.j;
      mxClear();
      mxCells.forEach(function(c){
        if(c.dataset.i===i||c.dataset.j===j){c.classList.add('hl');}
      });
      if(rowHeads[+i]){rowHeads[+i].classList.add('hl');}
      if(colHeads[+j]){colHeads[+j].classList.add('hl');}
    });
    mxTable.addEventListener('mouseleave',mxClear);
  }

  // ── 2.5 连接图谱：切换根科目
  function trSync(){
    var box=document.querySelector('.tr-panes');
    var wrap=document.querySelector('.tr-wrap');
    if(!box||!wrap){return;}
    // 只按当前可见的那一棵树判断：别的树是 display:none，撑不高容器
    var over = box.scrollHeight - box.clientHeight > 8;
    wrap.classList.toggle('scrollable', over);
    if(!over){box.scrollTop=0;return;}
    // 根节点在树的正中，长树滚到 0 会先看到一片叶子。按 SVG 的比例把根节点
    // 摆到框的中间，一进来就能看见"从哪个科目出发"
    var pane=box.querySelector('.tr-pane.on');
    var svg=pane&&pane.querySelector('svg');
    var root=pane&&pane.querySelector('.tr-root-name');
    if(!svg||!root){return;}
    var vb=svg.viewBox&&svg.viewBox.baseVal;
    var boxW=svg.getBoundingClientRect().width;
    if(!vb||!vb.width||!boxW){return;}
    var scale=boxW/vb.width;
    var y=parseFloat(root.getAttribute('y'))*scale;
    if(isFinite(y)){box.scrollTop=Math.max(0,y-box.clientHeight/2);}
  }
  [].forEach.call(document.querySelectorAll('.tr-tab'), function(btn){
    btn.addEventListener('click', function(){
      var i = btn.dataset.tr;
      [].forEach.call(document.querySelectorAll('.tr-tab'), function(b){
        b.classList.toggle('on', b === btn);
      });
      [].forEach.call(document.querySelectorAll('.tr-pane'), function(p){
        p.classList.toggle('on', p.dataset.tr === i);
      });
      trSync();
    });
  });
  window.addEventListener('resize',trSync);
  window.addEventListener('load',trSync);   // 脚本在 body 末尾执行时还没排版，量出来是 0
  trSync();
})();

"""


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
<body><div class="sheet">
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
    <button id="btn-compact" type="button" aria-pressed="false">只看结论</button>
    <button id="btn-print" type="button">打印 / 存 PDF</button>
  </span>
</nav>
<main>{body}</main>
<footer>
  <div><b>这份报告回答什么</b>本报告由程序生成。每条线索都写清了统计证据，
  结论要人来下；没有「综合得分」，也不给建议——风险摆出来，怎么查是项目组的判断。</div>
  <div><b>问题行在哪</b>Excel 是同一份账加了「业务活动 / 业务群 / 是否异常 / 异常原因 /
  最高优先级 / 白名单放行」六列，筛「是否异常 = 是」就是全部问题行；按「业务群」筛，
  就是这份报告 3.2 里的那四个群。</div>
</footer>
</div>
<script>{_SCRIPT}</script>
</body></html>"""
