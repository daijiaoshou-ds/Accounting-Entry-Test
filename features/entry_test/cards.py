# -*- coding: utf-8 -*-
"""复核卡片：AI 只看两类线索——科目组合异常、科目与业务活动不匹配。

为什么只做这两类（2026-12-03 定）：

- 这两类判的是**关系**：一个科目出现在哪个活动里、和哪个科目配在一起。业务上正不
  正常，要读摘要和分录；这是语义判断，AI 不需要"同类"做参照。
- 金额孤立、跨期冲销、现金收付判的是**数量**：同指纹金额跳没跳、本年有没有母体、
  金额过不过线。都是算出来的事实；"为什么跳"要固定资产台账/工资表，"母体在哪"
  要翻全账——那是程序（匹配器）的活，不是 AI 读语义能解决的。给 AI 母体数据等于
  让它重算一遍匹配器，更慢更不稳。

卡片里**不放**什么：

- 业务分类、置信度、群名。AI 只看凭证本身；桶错导致的误报它会自然拒掉（凭证业务
  正常），诊断和修复归上游/程序。把桶写进卡片只会浪费上下文，还会把 AI 引到
  "桶该是什么"上——那不是复核的问题。
- 母体/同类金额序列。这两类不需要"比同类"；指纹只用来把**成员按摘要模板分组**，
  看这条线索同不同质，不跨线索找对照。
- 审计程序。报告只摆风险；查什么怎么查是项目组的判断。

一条线索一张卡：

    线索        类型 · 科目（不带群名）
    为什么报    一句话，去群名
    科目/金额   金额标口径（活动科目＝该科目发生额；科目组合＝不计金额）
    成员        全部凭证，按摘要模板分组（凭证号/摘要/金额）
    样张        2 张：主模板 1 张 + 异类 1 张；分录按科目+方向聚合

取值只有两档：**误报 / 保留**。拿不准就保留，note 以「疑似：」开头。AI 不回答
"这条是不是真异常"，只回答"它是不是误报"。
"""

from __future__ import annotations

from collections import Counter
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import pandas as pd

from . import engine
from . import leads as lead_mod
from .fingerprint import normalise_summary

# 只有这两类进复核；其余三类是程序直出。
AI_TYPES = (lead_mod.KIND_PAIR, lead_mod.KIND_ACTIVITY)

# 检测器造主体时用的分隔符：活动科目 = "群 · 科目"；科目组合 = "科目 · 混进群"。
SEP = " · "

# 样张的分录最多聚合多少行；超出的写"另有 N 个科目"。
MAX_ENTRY_LINES = 12
# 成员里每条摘要截多长（摘要里的业务词在开头，太长只是噪声）。
MAX_SUMMARY = 40


def subject_of(lead: Dict[str, Any]) -> str:
    """从主体里取出**科目**，把群名丢掉。

    活动科目：``供应链 · 发出商品`` → ``发出商品``
    科目组合：``资本公积 · 混进费用`` → ``资本公积``

    群名不参与复核（AI 只看凭证），所以卡片和 key 都不带它。
    """
    text = str(lead.get("主体") or "").strip()
    parts = [part.strip() for part in text.split(SEP)]
    if len(parts) < 2:
        return text
    if str(lead.get("类型") or "") == lead_mod.KIND_ACTIVITY:
        return parts[-1]
    return parts[0]


def keyed(leads: Sequence[Dict[str, Any]]
          ) -> List[Tuple[int, Dict[str, Any], str]]:
    """给两类线索编稳定 key：``类型/科目``，同科目多条时加 ``#1/#2``。

    同一科目可能在两条活动科目线索里出现（C 账的发出商品就在两条：供应链 8 张、
    费用 1 张）。key 不带群名，所以用序号区分；序号按线索在 leads.json 里的顺序，
    同一份输入重跑得到同一组 key。其余三类不编 key（不给 AI 看）。

    **未达重要性水平的线索也编 key、也送复核**：AI 判的是"是不是误报"，不是
    "重不重要"；金额有没有过线由程序在报告里标，AI 不需要先替它筛一遍。
    """
    picked = [(index, lead) for index, lead in enumerate(leads or [])
              if str(lead.get("类型") or "") in AI_TYPES]
    counts = Counter((str(lead.get("类型") or ""), subject_of(lead))
                     for _index, lead in picked)
    seen: Counter = Counter()
    out: List[Tuple[int, Dict[str, Any], str]] = []
    for index, lead in picked:
        kind = str(lead.get("类型") or "")
        subject = subject_of(lead)
        base = f"{kind}/{subject}"
        seen[base] += 1
        key = f"{base}#{seen[base]}" if counts[(kind, subject)] > 1 else base
        out.append((index, lead, key))
    return out


# ============================================================================
# 凭证级信息
# ============================================================================

def _text(value: Any) -> str:
    return "" if value is None else str(value).strip()


def _meta(frame: pd.DataFrame) -> Dict[str, Dict[str, Any]]:
    """{凭证号: {摘要, 金额}}。金额口径与检测器一致：max(|借合计|, |贷合计|)。"""
    if frame is None or frame.empty:
        return {}
    vouchers = engine.vouchers(frame)
    out: Dict[str, Dict[str, Any]] = {}
    for row in vouchers.itertuples(index=False):
        vid = _text(getattr(row, "vid"))
        if not vid:
            continue
        out[vid] = {
            "摘要": _text(getattr(row, "摘要")),
            "金额": abs(float(getattr(row, "金额") or 0.0)),
        }
    return out


def _subject_amounts(frame: pd.DataFrame) -> Dict[Tuple[str, str], float]:
    """{(凭证号, 科目): 该科目在这张凭证上的借贷合计}。

    成员那一列要跟线索的「金额」对得上：活动科目的线索金额是该科目的发生额，
    不是凭证总额。一张「预计负债 借 -201 万 / 合同负债 借 201 万」的调整凭证
    凭证总额是 0，按凭证总额显示成员金额会变成 0.00——看不出这张凭证在干什么。
    """
    if frame is None or frame.empty:
        return {}
    work = frame.assign(_abs=frame["debit"].abs() + frame["credit"].abs())
    work["subject"] = work["subject"].astype(str).str.strip()
    out: Dict[Tuple[str, str], float] = {}
    for (vid, subject), total in work.groupby(["vid", "subject"])["_abs"].sum().items():
        out[(str(vid), str(subject))] = float(total)
    return out


def _entries(group: pd.DataFrame) -> List[str]:
    """一张凭证 → 按「科目 + 方向」聚合的分录行。

    红字保留负号（冲销凭证两侧同为负，取绝对值就看不出是冲销）；同科目同方向
    多行合并成一行，40 行的凭证通常落到 5–8 行。
    """
    totals: Dict[Tuple[str, str], List[Any]] = {}
    order: List[Tuple[str, str]] = []
    for row in group.itertuples(index=False):
        subject = _text(getattr(row, "subject")) or "（空科目）"
        debit = float(getattr(row, "debit") or 0.0)
        credit = float(getattr(row, "credit") or 0.0)
        if abs(debit) > 0.005:
            key, value = (subject, "借"), debit
        elif abs(credit) > 0.005:
            key, value = (subject, "贷"), credit
        else:
            continue
        if key not in totals:
            totals[key] = [0.0, 0]
            order.append(key)
        totals[key][0] += value
        totals[key][1] += 1

    lines: List[str] = []
    for key in order[:MAX_ENTRY_LINES]:
        total, count = totals[key]
        text = f"{key[0]} {key[1]} {total:,.2f}"
        if count > 1:
            text += f"（{count} 笔）"
        lines.append(text)
    if len(order) > MAX_ENTRY_LINES:
        lines.append(f"……另有 {len(order) - MAX_ENTRY_LINES} 个科目")
    return lines


def _group_members(vids: List[str],
                   meta: Dict[str, Dict[str, Any]],
                   subject: str,
                   subject_amounts: Optional[Dict[Tuple[str, str], float]] = None
                   ) -> List[Tuple[str, List[Tuple[str, Dict[str, Any]]]]]:
    """按摘要模板（数字 → #）把成员分组，组内保持线索里的凭证顺序。"""
    groups: Dict[str, List[Tuple[str, Dict[str, Any]]]] = {}
    order: List[str] = []
    for vid in vids:
        info = dict(meta.get(vid, {}))
        # 活动科目的成员金额用"该科目在这张凭证上的发生额"，不是凭证总额：
        # 一张只有一借一贷的重分类凭证，凭证总额可以是 0。
        amount = (subject_amounts or {}).get((vid, subject))
        if amount is not None:
            info["金额"] = amount
        info.setdefault("金额", 0.0)
        template = normalise_summary(info.get("摘要", "")) or "（无摘要）"
        if template not in groups:
            groups[template] = []
            order.append(template)
        groups[template].append((vid, info))
    # 组按张数、再按金额排：主模板先出来，异类一眼看到
    def weight(template: str) -> Tuple[int, float]:
        rows = groups[template]
        return (-len(rows), -sum(float(info.get("金额") or 0.0)
                                 for _vid, info in rows))
    return [(template, groups[template])
            for template in sorted(order, key=weight)]


def _member_lines(groups: List[Tuple[str, List[Tuple[str, Dict[str, Any]]]]]
                  ) -> List[str]:
    lines: List[str] = []
    for template, rows in groups:
        label = template[:MAX_SUMMARY] + ("…" if len(template) > MAX_SUMMARY else "")
        lines.append(f"[{label}] {len(rows)} 张")
        for vid, info in rows:
            summary = _text(info.get("摘要"))[:MAX_SUMMARY]
            lines.append(f"  {vid}  {float(info.get('金额') or 0.0):,.2f}  {summary}")
    return lines


def _samples(groups: List[Tuple[str, List[Tuple[str, Dict[str, Any]]]]]
             ) -> List[str]:
    """样张：主模板里金额最大的一张 + 异类里金额最大的一张。

    1:1 的线索（只有一张凭证）只给一张。异类指的是摘要模板不同的凭证——活动科目
    里"7 张结转成本 + 1 张调整"就是靠这个被看见的。
    """
    if not groups:
        return []
    primary = groups[0][1]
    first = max(primary, key=lambda item: float(item[1].get("金额") or 0.0))[0]
    others = [row for _template, rows in groups[1:] for row in rows]
    pool = others or [row for row in primary if row[0] != first]
    if not pool:
        return [first]
    second = max(pool, key=lambda item: float(item[1].get("金额") or 0.0))[0]
    return [first, second]


def _entry_blocks(samples: List[str],
                  by_vid: Dict[str, pd.DataFrame],
                  meta: Dict[str, Dict[str, Any]]) -> List[str]:
    """样张的分录：每张一个【凭证号】标题 + 聚合后的分录行。

    为什么把标题也塞进「分录」：插件只把 `分录` 当完整分录块输出；`样张` 只放
    凭证号（它会在「张数」那一行里列前三个）。这样 AI 在 `journal_next` 里能读全
    分录，不用再翻 request.json。
    """
    lines: List[str] = []
    for vid in samples:
        info = meta.get(vid, {})
        summary = _text(info.get("摘要"))
        lines.append(f"【{vid}】{summary[:60]}")
        group = by_vid.get(vid)
        if group is None:
            lines.append("  （这张凭证没有进复核视图）")
            continue
        for entry in _entries(group):
            lines.append(f"  {entry}")
    return lines


# ============================================================================
# 卡片
# ============================================================================

def _why(lead: Dict[str, Any], count: int, amount: float) -> str:
    """程序为什么报这条线索——**去掉群名**，只留"哪类异常、几张、多少钱"。"""
    kind = str(lead.get("类型") or "")
    if kind == lead_mod.KIND_ACTIVITY:
        return (f"程序判这个科目在这批凭证里出现得异常少"
                f"（{count} 张，金额 {amount:,.2f}）。")
    return f"程序判这个科目和这些科目一起出现得异常（{count} 张）。"


def card_of(lead: Dict[str, Any], key: str,
            meta: Dict[str, Dict[str, Any]],
            by_vid: Dict[str, pd.DataFrame],
            subject_amounts: Optional[Dict[Tuple[str, str], float]] = None
            ) -> Dict[str, Any]:
    """一条线索 → 一张卡。字段名与插件/CLI 的渲染约定对齐。"""
    kind = str(lead.get("类型") or "")
    subject = subject_of(lead)
    vids = [_text(vid) for vid in (lead.get("凭证") or []) if _text(vid)]
    amount = float(lead.get("金额") or 0.0)
    groups = _group_members(vids, meta, subject, subject_amounts)
    samples = _samples(groups)

    card: Dict[str, Any] = {
        "key": key,
        "线索": f"{kind} · {subject}",
        "为什么要看": _why(lead, len(vids), amount),
        "科目": subject,
        "张数": len(vids),
        "优先级": str(lead.get("优先级") or ""),
        "金额口径": ("该科目发生额（借+贷）" if kind == lead_mod.KIND_ACTIVITY
                     else "不计金额（按组出现）"),
        "成员": _member_lines(groups),
        # 样张只放凭证号：插件会在「张数」那一行列前三个；完整分录放「分录」。
        "样张": samples,
        "分录": _entry_blocks(samples, by_vid, meta),
    }
    if kind == lead_mod.KIND_ACTIVITY:
        card["金额"] = round(amount, 2)
    if lead.get("未达重要性水平"):
        card["未达重要性水平"] = "是"
    return card


def build(frame: pd.DataFrame, leads: Sequence[Dict[str, Any]],
          skip: Optional[Iterable[str]] = None) -> List[Dict[str, Any]]:
    """把两类线索做成卡片；`skip` 是已经交过结论的 key。

    队列是这两类的**全部**线索，包括未达重要性水平的：报告里再按重要性筛，
    不在这里替 AI 筛。
    """
    pairs = keyed(leads)
    if not pairs:
        return []
    wanted = {str(key) for key in (skip or ())}
    pairs = [(index, lead, key) for index, lead, key in pairs if key not in wanted]
    if not pairs:
        return []

    meta = _meta(frame)
    subject_amounts = _subject_amounts(frame)
    sample_vids = set()
    for _index, lead, _key in pairs:
        sample_vids.update(_text(vid) for vid in (lead.get("凭证") or []))
    sub = frame[frame["vid"].astype(str).isin(sample_vids)] if sample_vids else frame.iloc[0:0]
    by_vid = {str(vid): group for vid, group in sub.groupby("vid", sort=False)}

    return [card_of(lead, key, meta, by_vid, subject_amounts)
            for _index, lead, key in pairs]


# ============================================================================
# 结论 → 报告
# ============================================================================

def apply(leads: Sequence[Dict[str, Any]],
          decisions: Optional[Dict[str, str]] = None,
          notes: Optional[Dict[str, str]] = None
          ) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]], Dict[str, int]]:
    """把两档结论铺回线索清单。

    - ``误报``：**不删除**，标 ``复核=误报``，仍留在清单里——报告 03 表用
      「AI复核后修改=是」「最终异常凭证=否」把它标出来；
    - ``保留``：标 ``复核=保留``；note 以「疑似」开头时标 ``疑似``；
    - 没交：标 ``未复核``（保持原判，不当成确认）；
    - 程序直出的三类：标 ``程序直出``，不参与 AI 复核。

    返回 (marked, rejected, stats)。`marked` 是**全部**线索（含误报），
    报告和明细都从它铺；`rejected` 只用于计数与排查，不再单独成节。
    """
    decisions = {str(k): str(v or "").strip()
                 for k, v in (decisions or {}).items()}
    notes = {str(k): str(v or "").strip() for k, v in (notes or {}).items()}

    marked: List[Dict[str, Any]] = []
    rejected: List[Dict[str, Any]] = []
    stats = {"ai_total": 0, "reviewed": 0, "rejected": 0, "kept": 0,
             "suspicious": 0, "unreviewed": 0, "direct": 0}
    key_of = {index: key for index, _lead, key in keyed(leads)}

    for index, lead in enumerate(leads or []):
        kind = str(lead.get("类型") or "")
        item = dict(lead)
        key = key_of.get(index)
        if key is None:
            item["复核"] = "程序直出"
            stats["direct"] += 1
            marked.append(item)
            continue

        stats["ai_total"] += 1
        if key not in decisions:
            item["复核"] = "未复核"
            stats["unreviewed"] += 1
            marked.append(item)
            continue

        stats["reviewed"] += 1
        note = notes.get(key, "")
        if decisions[key] == "误报":
            stats["rejected"] += 1
            item["复核"] = "误报"
            rejected.append({
                "类型": kind,
                "科目": subject_of(lead),
                "张数": len(lead.get("凭证") or []),
                "金额": (float(lead.get("金额") or 0.0)
                         if kind == lead_mod.KIND_ACTIVITY else 0.0),
                "复核依据": note,
            })
            marked.append(item)
            continue

        status = "疑似" if note.startswith("疑似") else "保留"
        item["复核"] = status
        stats["kept"] += 1
        if status == "疑似":
            stats["suspicious"] += 1
        marked.append(item)

    return marked, rejected, stats
