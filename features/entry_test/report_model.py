# -*- coding: utf-8 -*-
"""会计分录测试报告：数据模型。

这里只把各阶段结果拼成渲染器认的结构，不生成 HTML。`report.py` 负责把
这份模型排成单文件报告；改版式不需要动这里的口径。

模型形状：title / file / feature / meta / generated_at / verdict / kpis /
sections[]，每节有 no / title / kicker / note / headline / stats / blocks[]。
03 表的 `table` / `print_table` / `export` 也在模型里定好：渲染器默认只上
核心列，按钮展开全列；打印单独一张十列证据表；全量随文件内嵌供导出。

几条口径上的决定：

1. **完整性只留四行**。逐月逐序列铺开十几二十行，人看到一片「通过」就翻过去了，
   真正异常的那一行反而被淹掉；异常写进「说明」里，点名到月。
2. **画像拆成两节**：总览回答「做了哪些活动、多少钱、谁记的」，集中度回答「这个
   活动是不是少数几张凭证撑起来的」。挤在一张十几列的表里，两件事互相盖住。
3. **本福特放在第一节当背景，不当线索**。它能说明「这份账的数字整体像不像自然
   长出来的」，但指不出哪一笔有问题；统计上有说服力、审计上没有指向性。
4. **线索合成一张表**。达重要性水平的、未达的、AI 改判的都在一起，靠三列标记
   区分；不静默删除，也不另开复核节。
5. **凭证明细放在 03 表里**。原账的全部列都在，读者点一行能还原整张凭证；报告
   不再把凭证明细单独印成几十页。
"""


from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List, Optional, Sequence

from . import benford as benford_mod
from . import detail as detail_mod
from . import leads as lead_mod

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

def _pct(value: Any) -> float:
    try:
        return float(str(value).strip().rstrip("%"))
    except (TypeError, ValueError):
        return 0.0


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
