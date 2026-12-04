# -*- coding: utf-8 -*-
"""会计分录测试 2.0 —— 阶段实现。

    link       程序   接上游清洗的业务分类（可选，options.upstream）
    read       程序   读表 + 认列名（复用 core.ledger 的共用段）
    integrity  程序   第 0 步：总体完整性（凭证号连续 / 按月借贷平衡 / 数据质量
                       / 金额首位分布背景）
    profile    程序   第 1 步：画像（业务活动 + 集中度）
    detect     程序   第 2 步：分层检验（金额孤立 / 活动内科目 / 科目对 /
                       孤儿冲销）→ 线索；开跑前先按白名单剔掉机械凭证
    review_leads AI   只复核两类关系线索（科目组合 / 活动科目）：是不是误报
    export     程序   误报留在 03 表里标 AI复核后修改=是、最终异常=否，不另开一节

为什么 AI 只复核两类：这两类判的是"关系"（科目出现在哪个活动、和谁配对），
业务上正不正常要读摘要和分录；金额孤立 / 跨期冲销 / 现金收付判的是"数量"，
是算出来的事实，AI 看不出"为什么跳"，也不该用它去补匹配器的洞。卡片里不放业务
分类、置信度、群名——AI 只看凭证本身；桶错导致的误报它会自然拒掉，诊断归上游。

为什么画像**必须**接上游：业务活动就是清洗判出来的业务桶。没有它，画像只剩
"按一级科目统计"，那是科目余额表，不是"这份账在讲什么"。所以缺业务分类时直接
报错并给出两条路（先跑清洗 / 用 --option upstream 接上），不静默降级——静默降级
的产物看起来跟正常的一样，只是内容空了，没人会发现。

为什么断言"完整性不过也继续"：不平衡、缺号本身就是**发现**，不是"不能跑"。
第 0 步的结论进表、进 facts，后面照跑；把它当闸门关掉，等于把发现藏起来。
"""

from __future__ import annotations

from typing import Dict

import pandas as pd

import journal_io
from core.ledger import expand_group_decisions, read_journal
from jobflow.stage import Ctx, ReviewRequest, StageResult

from . import activity, benford, cash, chains, detail, engine, fingerprint, integrity
from . import cards as cards_mod
from . import leads, materiality, matrix, profile, report, report_model, tree, whitewash

REQUIRES = engine.REQUIRES

# ============================================================================
# ① read
# ============================================================================

def run_read(ctx: Ctx) -> StageResult:
    return read_journal(ctx, REQUIRES)


# ============================================================================
# ② integrity（第 0 步）
# ============================================================================

def run_integrity(ctx: Ctx) -> StageResult:
    # 接上游时 read 被跳过，字段契约要在这里补一次：完整性离了日期/借贷就是空跑
    ctx.journal.require(REQUIRES)
    frame = engine.view(ctx.journal)
    report = integrity.check(frame)
    ctx.save_json("integrity.json", report)

    facts = report["quality"]
    verdict = "通过" if report["ok"] else f"{report['problems']} 项问题"
    ctx.log(f"  完整性：{verdict}，{report['warnings']} 项警告"
            f"（{len(report['months'])} 个月 / {len(report['series'])} 条凭证序列）")
    return StageResult(facts={
        "rows": facts["rows"],
        "vouchers": facts["vouchers"],
        "balanced": bool(report["ok"]),
        "problems": report["problems"],
        "warnings": report["warnings"],
        "months": len(report["months"]),
        "series": len(report["series"]),
        "empty_subject": facts["empty_subject"],
        "missing_summary": facts["missing_summary"],
    })


# ============================================================================
# ③ profile（第 1 步）
# ============================================================================

def activity_of(ctx: Ctx) -> Dict[str, str]:
    """{凭证号: 业务活动} —— 上游清洗的**最终**结论（模型 + 复核改判）。

    为什么不是 `result.parquet`：那是 clean 阶段的模型原判，复核改过的桶还没落进去。
    直接用它，同一份账在清洗的交付物里是「费用」、在画像里是「采购」——两处都自称
    是这份账的分类，谁对？所以这里把 `decisions/review_bucket.json`（link 从上游搬
    过来的）按组铺回每张凭证，和清洗导出时的口径一致。
    """
    detail_path = ctx.path("clean", "detail.parquet")
    if not detail_path.exists():
        raise ValueError(
            "这份账还没有业务分类，画像做不了。两条路："
            "① 先在同一个任务上跑一次「序时账清洗」，再回来跑这个功能；"
            "② 用 `--option upstream=<清洗任务 id>` 接着那一份的结果跑。")
    detail = ctx.load("detail.parquet", "clean")
    overrides = expand_group_decisions(detail, ctx.decisions("review_bucket"))

    out: Dict[str, str] = {}
    for vid, bucket in zip(detail["凭证号"].astype(str), detail["业务分类"].astype(str)):
        out[vid] = overrides.get(vid) or bucket
    return out


def run_profile(ctx: Ctx) -> StageResult:
    frame = engine.view(ctx.journal)
    vouchers = engine.vouchers(frame)
    doc = profile.build(frame, vouchers, activity_of(ctx))
    ctx.save_json("profile.json", doc)

    stats = doc["stats"]
    ctx.log(f"  画像：{stats.get('activities', 0)} 个业务活动")
    return StageResult(facts={
        "activities": stats.get("activities", 0),
        "unclassified": stats.get("unclassified", 0),
        "amount": stats.get("amount", 0),
    })


# ============================================================================
# ④ detect（第 2 步）
# ============================================================================

def _contra_rows(ctx: Ctx, skip: set, side: pd.DataFrame):
    """连接矩阵的原料。

    两样东西分开取：
    · **矩阵**只需要"凭证号 + 一级科目"，从 `side`（清洗后的凭证级明细）建，任何账
      都建得出来；
    · **画像 2.4 的流向矩阵**要"对方科目-一级"，只有上游「对方科目分析」跑过才有。

    以前两样都从 contra_rows 取，于是没接对方科目分析的账连"科目组合异常"一起没了——
    判据根本不需要那个列。
    """
    mapping = ctx.journal.schema.legacy()
    table = matrix.build_matrix(side, {"voucher_no": "vid", "subject": "subject"})

    path = ctx.path("link", "contra_rows.parquet")
    if not path.exists():
        return None, table, "没有上游对方科目行表，2.4 流向矩阵不出"
    rows = pd.read_parquet(path)
    if skip:
        rows = rows[~rows["凭证编号"].astype(str).isin(skip)]
    return rows, table, ""


def run_detect(ctx: Ctx) -> StageResult:
    """各块各跑各的，合成一张线索清单。

    为什么一块失败不拖垮全部：各块输入依赖不一样（指纹要摘要、科目对要上游的
    对方科目、孤儿冲销要负数行）。某一块在一份残缺的账上跑不动，不该让其他块的
    发现也消失。

    本福特也在这里跑，但它**只出 stats、不出线索**：它的结论是"整账数字可信度"
    的背景判断，归报告 1.2，不进异常清单、不标凭证行。
    """
    frame = engine.view(ctx.journal)
    # 白名单之前留一份：期末结转凭证会被剔掉，而「利润从哪里来」那棵树要从
    # 本年利润的结转行出发——它只能从原始视图取
    raw = frame
    bucket_of = activity_of(ctx)

    # 白名单先剔：汇兑损益、结转期末损益、资金内部往来这类凭证的金额和科目组合
    # 由规则决定，三层对它说的每句话都是废话。有上游业务分类时按业务活动判，
    # 否则退回摘要关键词。剔掉多少、为什么剔，都要写进报告。
    frame, white = whitewash.apply(frame, ctx.journal.schema.legacy(), bucket_of)
    skip = {item["凭证号"] for item in white["vouchers"]}
    vouchers = engine.vouchers(frame)

    # 重要性水平只算一次，各块共用：同一份账里三个模块各算一遍，只要有一处口径
    # 不同（比如有人拿未剔白名单的 frame 算），报告的"门槛 X 万"就对不上。
    lv = materiality.level(frame)
    runners = [("本福特", lambda: benford.detect(frame, bucket_of)),
               ("金额孤立", lambda: fingerprint.detect(frame, vouchers, bucket_of, lv)),
               ("活动科目", lambda: activity.detect(frame, bucket_of, level=lv)),
               ("现金", lambda: cash.detect(frame)),
               ("孤儿冲销", lambda: chains.detect(frame, lv))]

    errors: Dict[str, str] = {}
    side = frame[["vid", "subject"]].copy()
    rows, table, why = _contra_rows(ctx, skip, side)
    if table is None or table.empty:
        errors["科目对"] = "没有可用的科目连接"
    else:
        runners.insert(3, ("科目对", lambda: matrix.detect(
            table, rows, ctx.journal.schema.legacy(), side)))

    # 连接图谱不是异常层：它只出画像，leads 为空。没有对方科目行表时也跑——
    # 「利润从哪里来」的第一层只需要期末结转凭证，不依赖上游。
    runners.append(("连接图谱", lambda: tree.detect(
        rows, ctx.journal.schema.legacy(), raw, bucket_of)))
    if rows is None:
        ctx.log(f"  2.4/2.5 缺对方科目行表：只出利润树的第一层（{why}）")

    found = []
    stats: Dict[str, Dict] = {}
    for name, runner in runners:
        try:
            result = runner()
            found.extend(result["leads"])
            stats[name] = result["stats"]
        except Exception as error:          # 一层挂了，其余照出
            errors[name] = f"{type(error).__name__}: {error}"
            ctx.log(f"  {name} 没跑成：{errors[name]}")

    ordered = leads.sort_leads(found)
    doc = {"leads": ordered, "stats": stats, "errors": errors,
           "whitewash": white, "counts": _count_by_layer(ordered)}
    ctx.save_json("leads.json", doc)
    below = sum(1 for item in ordered if item.get("未达重要性水平"))
    ctx.log(f"  线索：{len(ordered)} 条"
            + (f"（其中 {below} 条未达重要性水平）" if below else "")
            + (f"（{len(errors)} 层未跑成）" if errors else "")
            + (f"；白名单放过 {white['count']} 张" if white["count"] else ""))
    return StageResult(facts={
        "leads": len(ordered),
        "below": below,
        "by_layer": doc["counts"],
        "orphan_reversals": (stats.get("孤儿冲销") or {}).get("orphan", 0),
        # 用了上游对方科目的直接证据：任务详情里能看出这一层到底吃到了没有
        "contra_edges": (stats.get("科目对") or {}).get("edges", 0),
        # 本福特的判读放 facts，任务详情里能直接看到，不用翻报告
        "benford": "、".join(
            f"{side} MAD {info['first']['mad']:.4f} {info['first']['verdict']}"
            for side, info in ((stats.get("本福特") or {}).get("sides") or {}).items()),
        # 现金收付：付现/收现各几张、多少钱
        "cash": {key: (stats.get("现金") or {}).get(key, {}).get("count", 0)
                 for key in ("pay", "recv")},
        "whitewash": white["count"],
        "errors": errors,
    })


def _count_by_layer(items) -> Dict[str, int]:
    """按层计数。未达的也计入——它们在报告里与达标线索同表，不再单独报数。"""
    out: Dict[str, int] = {}
    for item in items:
        out[item["层"]] = out.get(item["层"], 0) + 1
    return out


# ============================================================================
# ⑤ review_leads（AI）
# ============================================================================

REVIEW_VALUES = ("误报", "保留")

REVIEW_HELP = (
    "只回答一个问题：这条线索是不是误报。\n"
    "  · 业务上正常（例行结转、正常计提/调整、正常收付）→ 误报：报告里标\n"
    "    「AI复核后修改=是」「最终异常凭证=否」，仍留在 03 表里，不删除\n"
    "  · 不是误报 → 保留：最终异常按重要性水平判定\n"
    "  · 拿不准 → 保留，note 以「疑似：」开头\n"
    "队列是两类线索的全部，未达重要性水平的也送；重要性由程序标，不用你筛。\n"
    "只看凭证本身（成员 + 样张）：不用管业务分类，不用改桶，不写审计程序。\n"
    "整批处理完还有没判的 → journal submit <job> --empty --stage review_leads"
    "（弃权 = 未复核，线索仍留在报告里）。"
)


def review_leads(ctx: Ctx) -> ReviewRequest:
    """两类关系线索的复核面：科目组合异常、科目与业务活动不匹配。

    **只把这两类交给 AI**：金额孤立 / 跨期冲销 / 现金收付是数量判断，程序直出。
    这两类里**全部**线索都送，包括未达重要性水平的——AI 只判"是不是误报"，
    重不重要由程序在报告里标。已交过结论的 key 不再出现；全交完自动结束。
    """
    doc = ctx.load_json("leads.json", "detect") or {}
    frame = engine.view(ctx.journal)
    cards = cards_mod.build(frame, doc.get("leads") or [],
                            skip=ctx.decisions("review_leads"))
    limit = ctx.max_review()
    items = cards[:limit]
    return ReviewRequest(
        items=items,
        value_enum=list(REVIEW_VALUES),
        help=REVIEW_HELP,
        key_name="线索",
        truncated=len(cards) > len(items),
    )


# ============================================================================
# ⑥ export
# ============================================================================

def run_export(ctx: Ctx) -> StageResult:
    """一份 HTML。**不再出 Excel。**

    AI 复核的结论在这里落地：**不另开一节**，全部线索（含误报）都进 03 表；
    误报标「AI复核后修改=是」「最终异常凭证=否」，读者按列筛，不静默删除。
    """
    report_integrity = ctx.load_json("integrity.json", "integrity") or {}
    report_profile = ctx.load_json("profile.json", "profile") or {}
    raw_leads = ctx.load_json("leads.json", "detect") or {}

    decisions = ctx.decisions("review_leads")
    decision_doc = ctx.job.decision_doc("review_leads") or {}
    notes = {str(key): str((value or {}).get("note") or "")
             for key, value in (decision_doc.get("items") or {}).items()
             if isinstance(value, dict)}
    marked, _rejected, review_stats = cards_mod.apply(
        raw_leads.get("leads") or [], decisions, notes)
    report_leads = dict(raw_leads)
    report_leads["leads"] = marked
    report_leads["counts"] = _count_by_layer(marked)
    review = dict(review_stats)

    # 业务活动：报告里"业务活动"那列要它；拿不到就留空，不影响其余各列
    try:
        groups = activity.config()
        biz = {vid: (act, activity.group_of(act, groups) or "")
               for vid, act in activity_of(ctx).items()}
    except Exception:
        biz = {}

    table = detail.leads_table(ctx.journal, report_leads, biz)
    model = report_model.build(ctx.job.state, report_integrity, report_profile,
                               report_leads, table, review=review)

    activities = report_profile.get("activities") or []
    top = activities[0] if activities else {}
    lead_items = report_leads.get("leads") or []
    below_n = sum(1 for item in lead_items if item.get("未达重要性水平"))
    final_items = [item for item in lead_items
                   if not item.get("未达重要性水平")
                   and str(item.get("复核") or "") != "误报"]
    final_vouchers = len({str(vid) for item in final_items
                          for vid in (item.get("凭证") or [])})

    stem = ctx.job.state["input"]["filename"].rsplit(".", 1)[0]
    out_dir = ctx.job.dir / "out" / "export"
    out_dir.mkdir(parents=True, exist_ok=True)
    html_path = out_dir / f"{stem}_会计分录测试.html"
    html_path.write_text(report.to_html(model), encoding="utf-8")

    layers = report_leads.get("counts") or {}
    review_line = (f"复核：AI 复核 {review_stats['reviewed']} 条"
                   f"（改判 {review_stats['rejected']} / 保留 {review_stats['kept']}"
                   + (f"，其中疑似 {review_stats['suspicious']}"
                      if review_stats["suspicious"] else "")
                   + f"）；程序直出 {review_stats['direct']} 条"
                   + (f"；未复核 {review_stats['unreviewed']} 条"
                      if review_stats["unreviewed"] else ""))
    summary = [
        f"完整性：{'通过' if report_integrity.get('ok') else
                   str(report_integrity.get('problems', 0)) + ' 项问题'}"
        f"（{report_integrity.get('warnings', 0)} 项警告）",
        f"画像：{len(activities)} 个业务活动"
        + (f"，金额最大的是「{top.get('业务活动')}」（占 {top.get('金额占比')}）"
           if top else ""),
        (f"线索：{len(lead_items)} 条（" + "、".join(f"{k} {v}" for k, v in layers.items()) + "）"
         + (f"，其中 {below_n} 条未达重要性水平" if below_n else "")
         + f"；最终异常 {final_vouchers} 张凭证"
         if lead_items else "线索：三层都没发现"),
        review_line,
        f"异常线索表：{len(table):,} 行分录"
        "（报告取样 200 行：最终异常优先、每张凭证最多 2 行；可导出全量）",
    ]

    artifacts = {"result": str(html_path)}
    return StageResult(
        artifacts=artifacts,
        facts={
            "rows": int((report_integrity.get("quality") or {}).get("rows", 0)),
            "vouchers": int((report_integrity.get("quality") or {}).get("vouchers", 0)),
            "activities": len(activities),
            "problems": report_integrity.get("problems", 0),
            "warnings": report_integrity.get("warnings", 0),
            "leads": len(lead_items),
            "below": below_n,
            "by_layer": layers,
            # 有多少张凭证被标了：一眼看出问题落在多少张凭证上
            "flagged_vouchers": len({vid for item in lead_items for vid in item["凭证"]}),
            "review": review_stats,
            "bytes": html_path.stat().st_size,
            "summary": summary,
            "files": artifacts,
        })
