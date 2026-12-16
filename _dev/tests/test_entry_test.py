# -*- coding: utf-8 -*-
"""会计分录测试 2.0 自测。

两段：

    A. 纯逻辑（毫秒级）—— 凭证号切分、缺号、按月借贷（**红字是负数，不能取 abs**）、
       HHI、孤儿冲销的两态（闭环/孤儿）、金额孤立、科目组合的三条规则、
       风险白名单、线索表与汇总表、报告
    B. 真账（约 5s）—— case/序时账1.xlsx 的行表/完整性/画像/三层检验跑得通；
       业务活动用"按科目编码前缀造的假桶"代替上游清洗（这条测试不该依赖 GPU）

为什么 B 不跑整条链：画像必须接上游清洗，而清洗要 GPU 跑几分钟。链路的验收用
命令行做一次（`journal run --feature cleaning` → `journal run --feature entry_test
--option upstream=…`），这里只守住"数字对不对"。

用法：
    .venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_entry_test.py
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import numpy as np  # noqa: E402
import json
import pandas as pd  # noqa: E402

import journal_io  # noqa: E402
from features.entry_test import benford, cash, chains, detail, engine, fingerprint  # noqa: E402
from features.entry_test import activity, integrity, matrix, materiality, whitewash  # noqa: E402
from features.entry_test import profile  # noqa: E402
from features.entry_test import report as report_html  # noqa: E402
from features.entry_test import leads as leads_mod  # noqa: E402
from features.entry_test import report_model  # noqa: E402

fails = []


def check(cond, msg):
    if not cond:
        fails.append(msg)


def frame_of(rows):
    """行表：只给测试关心的列，其余留空（与被测代码的 view() 口径一致）。"""
    frame = pd.DataFrame(rows)
    for col in ("subject", "subject_l2", "subject_code", "summary", "maker", "period"):
        if col not in frame:
            frame[col] = ""
    if "date" not in frame:
        frame["date"] = pd.NaT
    frame["amount"] = frame["debit"] + frame["credit"]
    return frame


# ============================================================================
# A. 纯逻辑
# ============================================================================

cases = {
    "2025年1月-记-0001号": ("2025年1月-记-", 1),
    "GSXSZ-001": ("GSXSZ-", 1),
    "2025年1月-转001号": ("2025年1月-转", 1),
    "40001001": ("4000", 1001),      # 纯数字：末 4 位是序号，前面是类型段
    "10001001": ("1000", 1001),
    "0001": ("", 1),                 # 短号不切，整段就是序号
}
for text, want in cases.items():
    got = integrity.split_series(text)
    check(got == want, f"凭证号切分：{text} → {got}，应为 {want}")
check(integrity.split_series("作废") is None, "没有数字段的凭证号应返回 None")

# 缺号：1、2、4 → 缺 3
gap = frame_of([
    {"vid": "记-0001", "debit": 100.0, "credit": 0.0},
    {"vid": "记-0001", "debit": 0.0, "credit": 100.0},
    {"vid": "记-0002", "debit": 50.0, "credit": 0.0},
    {"vid": "记-0002", "debit": 0.0, "credit": 50.0},
    {"vid": "记-0004", "debit": 10.0, "credit": 0.0},
    {"vid": "记-0004", "debit": 0.0, "credit": 10.0},
])
report = integrity.check(gap)
series = report["series"][0]
check(series["missing"] == [3], f"缺号应为 [3]，实际 {series['missing']}")
check(any(r["结果"] == integrity.WARN and r["检查项"] == "凭证号连续"
          for r in report["rows"]), "缺号没报成警告")

# 红字：借 100、贷 100、再借 -30 → 借合计 70、贷 100，差 -30（取 abs 就看不出来）
red = frame_of([
    {"vid": "记-0001", "debit": 100.0, "credit": 0.0, "period": "2025-01"},
    {"vid": "记-0001", "debit": 0.0, "credit": 100.0, "period": "2025-01"},
    {"vid": "记-0002", "debit": -30.0, "credit": 0.0, "period": "2025-01"},
])
month = integrity.check(red)["months"][0]
check(month["debit"] == 70.0 and month["diff"] == -30.0,
      f"红字行应按符号求和：借合计 {month['debit']}、差 {month['diff']}")
check(any(r["结果"] == integrity.BAD for r in integrity.check(red)["rows"]),
      "月度不平没报成问题")

# 两张凭证号相同但前缀不同 → 两条序列，各自不判缺号
mixed = frame_of([
    {"vid": "2025年1月-记-01", "debit": 1.0, "credit": 0.0},
    {"vid": "2025年1月-转-01", "debit": 1.0, "credit": 0.0},
])
check(len(integrity.check(mixed)["series"]) == 2, "不同凭证类型应分成两条序列")

check(profile.hhi([1]) == 1.0, "只有一家时 HHI 应为 1")
check(profile.hhi([1, 1]) == 0.5, "两家均分时 HHI 应为 0.5")
check(profile.hhi([]) == 0.0, "空集 HHI 应为 0")

buckets = {"A-1": "采购", "A-2": "采购", "A-3": "采购", "B-1": "押金保证金"}
vouchers = pd.DataFrame([
    {"vid": "A-1", "凭证号": "A-1", "期间": "2025-01", "日期": pd.Timestamp("2025-01-01"),
     "摘要": "买料", "制单人": "甲", "行数": 2, "借方合计": 900.0, "贷方合计": 900.0,
     "金额": 900.0, "科目": ["原材料", "应付账款"]},
    {"vid": "A-2", "凭证号": "A-2", "期间": "2025-01", "日期": pd.Timestamp("2025-01-02"),
     "摘要": "买料", "制单人": "乙", "行数": 2, "借方合计": 90.0, "贷方合计": 90.0,
     "金额": 90.0, "科目": ["原材料", "应付账款"]},
    {"vid": "A-3", "凭证号": "A-3", "期间": "2025-01", "日期": pd.Timestamp("2025-01-03"),
     "摘要": "买料", "制单人": "乙", "行数": 2, "借方合计": 10.0, "贷方合计": 10.0,
     "金额": 10.0, "科目": ["原材料", "银行存款"]},
    {"vid": "B-1", "凭证号": "B-1", "期间": "2025-01", "日期": pd.Timestamp("2025-01-04"),
     "摘要": "付押金", "制单人": "丙", "行数": 2, "借方合计": 500.0, "贷方合计": 500.0,
     "金额": 500.0, "科目": ["其他应收款", "银行存款"]},
])
# 行表要与凭证表对得上：金额取的是**借方发生额**（借贷相等，取一侧），
# 所以每张凭证都得有行，否则画像金额会比凭证表小
rows = pd.DataFrame([
    {"vid": "A-1", "subject": "原材料", "debit": 900.0, "credit": 0.0},
    {"vid": "A-1", "subject": "应付账款", "debit": 0.0, "credit": 900.0},
    {"vid": "A-2", "subject": "原材料", "debit": 90.0, "credit": 0.0},
    {"vid": "A-2", "subject": "应付账款", "debit": 0.0, "credit": 90.0},
    {"vid": "A-3", "subject": "原材料", "debit": 10.0, "credit": 0.0},
    {"vid": "A-3", "subject": "银行存款", "debit": 0.0, "credit": 10.0},
    {"vid": "B-1", "subject": "其他应收款", "debit": 500.0, "credit": 0.0},
    {"vid": "B-1", "subject": "银行存款", "debit": 0.0, "credit": 500.0},
])
doc = profile.build(frame_of(rows.to_dict("records")), vouchers, buckets)
check([a["业务活动"] for a in doc["activities"]] == ["采购", "押金保证金"],
      f"活动应按金额降序：{[a['业务活动'] for a in doc['activities']]}")
buy = doc["activities"][0]
check(buy["凭证"] == 3 and buy["金额"] == 1000.0, f"采购的笔数/金额不对：{buy}")
# 采购的金额是 900/1000，HHI = 0.81 + 0.0081 + 0.0001 = 0.8182 → 高度集中
check(buy["金额HHI"] > 0.8, f"金额 HHI 应该在 0.8 以上：{buy['金额HHI']}")
check(buy["判读"].startswith("金额高度集中"), f"判读文字不对：{buy['判读']}")
check("picks" not in doc, "抽凭建议按决定砍掉了，不该再出现在模型里")
check("前3张占比" not in buy, "前3张占比与 HHI 说的是同一件事，已删")

# 报告：三节齐（完整性 / 序时账画像 / 异常线索）、只给结论版、自包含
model = report_model.build({"feature_name": "会计分录测试", "input": {"filename": "小账.xlsx"}},
                         integrity.check(gap), doc, {"leads": [], "stats": {}})
html_text = report_html.to_html(model)
for name, label in (("integrity", "完整性"), ("profile", "序时账画像"), ("leads", "异常线索")):
    check(re.search(rf"id=['\"]{name}['\"]", html_text), f"报告缺{label}一节")
for gone in ("layer_amount", "layer_activity", "layer_pair", "layer_abnormal"):
    check(not re.search(rf"id=['\"]{gone}['\"]", html_text),
          f"异常线索已经合成一张表，不该再有 {gone} 这一节")
check('class="compact"' in html_text, "报告默认只给结论版：body 该常驻 compact")
check('id="btn-compact"' in html_text, "报告该有「只看结论 / 显示解说」开关")
check('aria-pressed="true"' in html_text, "报告默认该是只看结论")
check("btn-notes" not in html_text, "旧的单个解说开关已换成整体切换")
# 完整性只留四行汇总：逐月逐序列铺开就是"一片通过"，异常那行反而看不见
check(len(integrity.check(gap)["summary"]) == 4,
      f"完整性汇总应只有 4 行：{len(integrity.check(gap)['summary'])}")
check("<link" not in html_text and "src=" not in html_text,
      "报告应该是自包含的：不能引外部样式或脚本")
# 脚本只有一段内联的锦上添花（目录高亮 / 只看结论 / 打印），禁用它报告仍完整
check(html_text.count("<script") == 1, "只该有一段内联脚本")
# 样式与脚本的源码在 assets/ 里，渲染时内联。两个文件缺一个，报告就是没样式 / 没脚本；
# 发布包按目录整棵复制 features/，这里顺手钉住"文件确实在"
_assets = Path(report_html.__file__).with_name("assets")
for _name in ("report.css", "report.js"):
    _f = _assets / _name
    check(_f.exists() and _f.stat().st_size > 2000, f"缺资源文件：{_f}")
check(html_text.count("<style>") == 1, "样式该内联成一段 <style>")
check("<th>综合得分</th>" not in html_text, "报告里不该出现「综合得分」这一列")
check("都没有发现值得单列的东西" in html_text, "没有线索时该有一句明确的说明")
# 01 的参考区间：只给有阈值的检查项写正常值，没有定义的不硬编
check("参考区间" in html_text, "01 检查表缺「参考区间」列")
check("0 个缺号" in html_text, "凭证号连续的参考区间没渲染")
check("借贷差 0.00" in html_text, "月度借贷平衡的参考区间没渲染")

# 有线索时：每块各自成节、本福特只在 1.2 出图、报告里不放凭证明细（明细走 Excel）
one_lead = leads_mod.lead(layer="个体层", kind="金额孤立", subject="差旅费",
                          evidence="e", vouchers=["记-1"], count=3,
                          amount=100.0, priority="中")
benford_stats = {"sides": {
    "借方": {"samples": 1200, "total": 1200,
             "first": {"mad": 0.009, "verdict": "可接受",
                       "obs": {str(d): 1200 // 9 for d in range(1, 10)}}},
    "贷方": {"samples": 1100, "total": 1100,
             "first": {"mad": 0.004, "verdict": "接近",
                       "obs": {str(d): 1100 // 9 for d in range(1, 10)}}}},
    "found": [], "skipped": []}
# 月度节律图要有月份才画：给完整性结果补一段月度序列
integrity_rich = integrity.check(gap)
integrity_rich["months"] = [
    {"period": f"2025-{month:02d}", "debit": 1e5 * month, "credit": 1e5 * month,
     "diff": 0.0, "vouchers": 10 * month, "rows": 20 * month}
    for month in range(1, 13)]
# 2.4 的投入产出方阵：2×2 就够验证"渲染出来了、每列构成之和是 100"
small_grid = {"subjects": ["原材料", "应付账款"],
              "cells": [[0, 0, 50.0], [0, 1, 30.0], [1, 0, 20.0], [1, 1, 100.0]],
              "col_sum": [70.0, 130.0], "row_sum": [80.0, 120.0]}
# 2.5 连接图谱：一棵两层的树就够验证「画出来了、有切换、没把金额写进节点」
small_tree = {"trees": [{"root": "银行存款", "mode": "earn", "title": "钱从哪来",
                         "width": 420.0, "height": 120.0,
                         "nodes": [
                             {"name": "银行存款", "depth": 0, "share": 1.0,
                              "flag": "root", "parent": -1, "x": 12.0, "y": 40.0, "w": 90.0},
                             {"name": "应收账款", "depth": 1, "share": 0.61,
                              "flag": "open", "parent": 0, "x": 162.0, "y": 40.0, "w": 90.0},
                             {"name": "主营业务收入", "depth": 2, "share": 0.81,
                              "flag": "stop", "parent": 1, "x": 312.0, "y": 40.0, "w": 110.0},
                         ]}],
              "labels": {"in": ["应收账款"], "out": [], "both": []}}
rich_model = report_model.build(
    {"feature_name": "会计分录测试", "input": {"filename": "小账.xlsx"}},
    integrity_rich, doc,
    {"leads": [one_lead], "stats": {"本福特": benford_stats,
                                    "科目对": {"grid": small_grid},
                                    "连接图谱": small_tree},
     "counts": {"个体层": 1}})
rich_html = report_html.to_html(rich_model)
# 五张图：月度节律 + 借/贷各一张首位分布 + 2.4 的桑基 + 2.5 的连接图谱
check(rich_html.count("<svg") == 5, f"应有五张 SVG 图：{rich_html.count('<svg')}")
check("月度发生额" in rich_html, "缺月度发生额图")
check("凭证张数（右轴）" in rich_html, "月度图缺凭证数这条线")
check("<rect" in rich_html, "图里没有柱子")
check("实际" in rich_html and "本福特期望" in rich_html,
      "图缺图例，读的人不知道两根柱哪个是实际")
check("金额首位分布（背景）" in rich_html, "本福特该并进第一节当背景")
check("layer_benford" not in rich_html, "本福特不该再自成一节异常线索")
check("次位" not in rich_html.split("金额首位分布")[1][:260],
      "次位已经不做，图里不该再有次位")
check("命中的线索" not in rich_html.split("id='profile'", 1)[1]
      .split("id='leads'", 1)[0], "凭证明细不该出现在画像里")
# 2.4 科目对矩阵：4 个非空格 + 底行可核对列和为 100
check("2.4 科目流向矩阵" in rich_html, "画像里缺 2.4 科目流向矩阵")
check(rich_html.count("data-c=") == 4, f"矩阵格子数不对：{rich_html.count('data-c=')}")
check("构成之和" in rich_html, "矩阵底行缺「构成之和」")
# 流向图/矩阵切换条必须在两个 view 外面，否则切到矩阵后按钮跟着隐藏，回不去
_view_block = report_html._block_html({"matrix": small_grid}, 0)
check("<div class='views'><div class='view-switch'>" in _view_block,
      "切换条该在两个 view 外面")
_report_html = report_html.to_html(rich_model)
check("rail-prog" in _report_html and "sk-svg" in _report_html,
      "默认报告没渲染出来")
# 2.5 连接图谱
check("2.5 科目连接树" in rich_html, "画像里缺 2.5 科目连接树")
check("tr-tab" in rich_html and rich_html.count("tr-pane") >= 2, "树上没有切换标签")
check("钱从哪来" in rich_html, "树的标题没渲染")
check("61%" in rich_html, "节点上的占比没渲染")
check("占上一层" in rich_html, "树节点该有悬停提示（层级与占比）")
check(">100<" in rich_html, "底行该写 100（该列各格占比相加）")
check("2.2 业务活动总览" in rich_html, "画像缺 2.2 业务活动总览")
check("2.3 业务活动集中度" in rich_html, "画像缺 2.3 业务活动集中度")
check("blk-toggle" in rich_html, "2.1–2.5 每块都该能单独收起")
check("secno" in rich_html, "分节编号没有渲染")
check("金额构成" in rich_html and "comp-bar" in rich_html, "画像缺金额构成图")


# ⑤ Excel 标记表：四列按凭证号铺到行上（报告里不出现明细，这里才是动手那张）
keys = pd.Series(["记-1", "记-2", "记-3"])
mk = detail.marks({
    "leads": [
        {"类型": leads_mod.KIND_AMOUNT, "主体": "付尾牙奖金", "凭证": ["记-1"], "优先级": "中"},
        {"类型": leads_mod.KIND_ORPHAN, "主体": "记-1", "凭证": ["记-1"], "优先级": "高"},
        {"类型": leads_mod.KIND_ACTIVITY, "主体": "供应链 · 发出商品",
         "凭证": ["记-2"], "优先级": "低"},
    ],
    "whitewash": {"vouchers": [{"凭证号": "记-3", "放行原因": "汇兑损益"}]},
}, keys)
check(list(mk["是否异常"]) == ["是", "是", ""], f"是否异常列不对：{list(mk['是否异常'])}")
# 写「类型（主体）」：只写类型的话，报告里说 6 条、Excel 里 106 行同一个词，对不上。
# 主体就是凭证号时（跨期冲销）不重复抄一遍。
check(list(mk["异常原因"]) == ["金额特征孤立（付尾牙奖金）；跨期冲销",
                             "科目与业务活动不匹配（供应链 · 发出商品）", ""],
      f"异常原因该写清是哪一条：{list(mk['异常原因'])}")
check(list(mk["AI复核后修改"]) == ["未复核", "未复核", ""],
      f"没交复核时 AI复核后修改该是「未复核」：{list(mk['AI复核后修改'])}")
check(list(mk["最终异常凭证"]) == ["是", "是", ""],
      f"超过重要性且没被 AI 拒，该是最终异常：{list(mk['最终异常凭证'])}")
check(list(mk["白名单放行"]) == ["", "", "汇兑损益"], "白名单没标到行上")

# ⑤′ 异常线索表：只显示前 200 行，全量随文件内嵌（导出按钮拿它拼 CSV）
big = pd.DataFrame({
    "制单日期": ["2025-01-01"] * 300,
    "凭证号": [f"记-{i}" for i in range(300)],
    "摘要": ["买料"] * 300,
    "会计科目": ["原材料"] * 300,
    "借方金额": [100.0] * 300,
    "贷方金额": [0.0] * 300,
    "业务活动": ["采购"] * 300,
    "异常原因": ["跨期冲销"] * 300,
})
tbl_model = report_model.build(
    {"feature_name": "会计分录测试", "input": {"filename": "大账.xlsx"}},
    integrity.check(gap), doc, {"leads": [one_lead], "stats": {}}, big)
tbl_html = report_html.to_html(tbl_model)
# 导出用的 JSON 脚本跟着工具栏挪到了表上方，校验表体时先把它摘掉
body = re.sub(r"<script[^>]*id='leads-data'[^>]*>.*?</script>", "",
              tbl_html, flags=re.S)
check("记-199" in body, "第 200 行该显示")
check("记-200" not in body, "第 201 行不该显示（只放前 200 行）")
check("btn-export" in tbl_html and "导出 Excel" in tbl_html, "缺导出按钮")
payload = re.search(r"<script[^>]*id='leads-data'[^>]*>(.*?)</script>",
                    tbl_html, re.S).group(1)
data = json.loads(payload.replace("<\\/", "</"))
check(len(data["rows"]) == 300, f"导出该带全量 300 行：{len(data['rows'])}")
check(data["columns"][:2] == ["制单日期", "凭证号"], f"导出列不对：{data['columns']}")
check(data["name"] == "大账_异常线索.csv", f"导出文件名不对：{data['name']}")
check(data["rows"][0][4] == 100.0, "导出该保留数字，不套千分位")
# 03 表：默认核心列，按钮展开全列；每行带凭证号，抽屉才还原得回整张凭证
check("btn-cols" in tbl_html and "全部" in tbl_html, "03 表缺核心列 / 全部列开关")
check("leads-tbl" in tbl_html and "data-vid=" in tbl_html,
      "03 表缺核心列标记或凭证号锚点")

# ⑥ 科目组合异常：同现矩阵（无向、按凭证数、不记金额）+ 分组占比判据
def _rows(pairs):
    return pd.DataFrame([{"vid": vid, "subject": subj} for vid, subj in pairs])


# 四张凭证：V-1/V-2 是原材料+应付账款，V-3 是原材料+应交税费，V-4 是原材料+预计负债
mat = matrix.build_matrix(_rows([
    ("V-1", "原材料"), ("V-1", "应付账款"), ("V-1", "应付账款"),   # 同一凭证重复出现只算一次
    ("V-2", "原材料"), ("V-2", "应付账款"),
    ("V-3", "原材料"), ("V-3", "应交税费"),
    ("V-4", "原材料"), ("V-4", "预计负债"),
    ("V-5", "应付账款"), ("V-5", "应交税费"),
]), {"voucher_no": "vid", "subject": "subject"})
check(mat.loc["原材料", "应付账款"] == 2, f"同现凭证数不对：{mat.loc['原材料','应付账款']}")
check(bool((mat.values == mat.values.T).all()), "同现矩阵该对称：a 碰到 b 就是 b 碰到 a")
check(mat.loc["原材料", "原材料"] == 0, "每张凭证里原材料只出现一次，自环该是 0")
check(mat.loc["应付账款", "应付账款"] == 1, "V-1 里应付账款出现两次，自环该记 1")
check(mat.loc["预计负债", "原材料"] == 1 and mat.loc["预计负债", "预计负债"] == 0,
      "冷门科目那一行只该跟原材料连过，没有自环")

share = matrix.column_share(mat)
check(all(abs(share[col].sum() - 1.0) < 1e-9 for col in share.columns),
      "列归一化后每列合计应为 1")
check(abs(share.loc["原材料", "预计负债"] - 1.0) < 1e-9,
      f"预计负债只跟原材料连过，归一化后应为 1：{share.loc['原材料','预计负债']}")
check(abs(share.loc["原材料", "应付账款"] - 0.5) < 1e-9,
      f"应付账款的连接里一半是原材料：{share.loc['原材料','应付账款']}")
# 判据：一个科目有多大比例的凭证跑到别的组。营业外收入 6 张全在采购凭证里 → 报；
# 应付账款也有 6 张跟营业外收入同现，但它一共 20 张（30%）→ 不报。
# 银行存款—应收账款跨组，但管道↔经营 0.1 低于风险门槛 → 不报。
_v = ([(f"P-{i}", "原材料") for i in range(14)]
      + [(f"P-{i}", "应付账款") for i in range(14)]
      + [(f"N-{i}", "营业外收入") for i in range(6)]
      + [(f"N-{i}", "应付账款") for i in range(6)]
      + [(f"B-{i}", "银行存款") for i in range(10)]
      + [(f"B-{i}", "应收账款") for i in range(10)])
_side = pd.DataFrame(_v, columns=["vid", "subject"])
_m = matrix.build_matrix(_side, {"voucher_no": "vid", "subject": "subject"})
_doc = matrix.detect(_m, _side, {"voucher_no": "vid", "subject": "subject"})
_subjects = [x["主体"] for x in _doc["leads"]]
check(_subjects[0] == "营业外收入 · 混进采购", f"头名该是营业外收入：{_subjects}")
check(_doc["leads"][0]["笔数"] == 6, f"该带 6 张凭证：{_doc['leads'][0]['笔数']}")
# 6 张样本量收缩后 S=1.145，落在"中"；真实账里 16 张才是"高"（2.26）
check(_doc["leads"][0]["优先级"] == "中", f"6 张该是中优先级：{_doc['leads'][0]['优先级']}")
check("100%" in _doc["leads"][0]["证据"], f"证据里要有占比：{_doc['leads'][0]['证据']}")
# 两端占比一样（银行存款与应收账款都是 10 张）说明互相不寄生，S=0，不该报
check("应收账款 · 混进管道" not in _subjects, f"S=0 的不该报：{_subjects}")
# 只给矩阵不给凭证级明细 → 出不了线索（判定需要"这张凭证里有哪几组"）
check(matrix.detect(_m)["leads"] == [], "没有凭证级明细时不该硬报")

# ⑦ 群 × 科目：同群的稀疏不报，跨对抗群才报
act_rows = []
for index in range(1, 1001):          # 供应链：采购 1000 张原料
    act_rows.append((f"采-{index:03d}", "原材料", 1000.0, 0.0, "采购", "2025-01"))
for index in range(1, 51):            # 供应链：生产制造 50 张，生产成本是常客
    act_rows.append((f"产-{index:03d}", "生产成本", 1000.0, 0.0, "生产制造", "2025-01"))
for index in range(1, 41):            # 筹资：40 张实收资本（桶要够大才算特征）
    act_rows.append((f"权-{index:03d}", "实收资本", 1_000_000.0, 0.0, "权益筹资", "2025-01"))
act_rows.append(("采-900", "实收资本", 5_000_000.0, 0.0, "采购", "2025-01"))
# 一年只登台一次的科目：有「家」（别处更不用它），但只占采购桶 0.1%——
# 它不该被写成"供应链的特色科目"，画像表里剔掉它
act_rows.append(("采-901", "资本公积", 5_000_000.0, 0.0, "采购", "2025-01"))
act_frame = frame_of([{"vid": v, "subject": s, "debit": d, "credit": c,
                       "summary": m, "period": p} for v, s, d, c, m, p in act_rows])
buckets = {row[0]: row[4] for row in act_rows}
act_doc = activity.detect(act_frame, buckets)
check(len(act_doc["leads"]) == 1, f"该只报供应链里那笔实收资本：{[x['主体'] for x in act_doc['leads']]}")
hit = act_doc["leads"][0]
check(hit["主体"] == "供应链 · 实收资本", f"主体不对：{hit['主体']}")
check(hit["凭证"] == ["采-900"], f"凭证不对：{hit['凭证']}")
check("对抗" in hit["证据"], f"证据里该说明跨对抗群：{hit['证据']}")
# 生产成本在供应链是常规：采购 0.5%、生产制造 100%，等权平均后远高于 1%
check(all(x["主体"] != "供应链 · 生产成本" for x in act_doc["leads"]),
      "生产成本在供应链群内不该被报")
# 画像表：只留群内占比 ≥5% 的科目；进 Excel 的科目单列，两边不混
feat = act_doc["stats"]["features"]
top = [name for name, _ in feat.get("供应链") or []]
check("原材料" in top, f"原材料该是供应链的特色科目：{top}")
check("资本公积" not in top, f"0.1% 的资本公积不该当特色科目：{top}")
check(act_doc["stats"]["flagged"].get("供应链") == ["实收资本"],
      f"进 Excel 的科目该只有实收资本：{act_doc['stats']['flagged']}")
check(act_doc["stats"]["feature_min"] == activity.FEATURE_MIN, "阈值该进 stats 供报告引用")

# ⑦″ 稀疏还要"真罕见"：占比低但每月都在用的领料，不是"混进来的东西"
# 费用群 1,722 张（费用 1,500 / 薪酬 150 / 折旧摊销 72）。原材料 30 张进费用群：
# 各桶平均占比只有 0.75%，可 30/1,722 = 1.74% 的凭证用到它——常态领料，不报。
# 发出商品只 1 张进费用群：占比 0.02%、密度 0.06%，那才是错位，要报。
dense_rows = []
for index in range(1, 1001):
    dense_rows.append((f"采-{index:04d}", "原材料", 1000.0, 0.0, "采购", "2025-01"))
for index in range(1, 6):              # 发出商品在全账别处也用过（采购 5 张）
    dense_rows.append((f"采-9{index:03d}", "发出商品", 2000.0, 0.0, "采购", "2025-01"))
for index in range(1, 1501):
    dense_rows.append((f"费-{index:04d}", "管理费用", 1000.0, 0.0, "费用", "2025-01"))
for index in range(1, 151):
    dense_rows.append((f"薪-{index:04d}", "应付职工薪酬", 1000.0, 0.0, "薪酬", "2025-01"))
for index in range(1, 73):
    dense_rows.append((f"折-{index:04d}", "累计折旧", 1000.0, 0.0, "折旧摊销", "2025-01"))
for index in range(1, 31):             # 30 张领料，混在费用桶里
    dense_rows.append((f"费-{index:04d}", "原材料", 4000.0, 0.0, "费用", "2025-01"))
dense_rows.append(("费-9001", "发出商品", 20_000_000.0, 0.0, "费用", "2025-01"))
dense_buckets = {row[0]: row[4] for row in dense_rows}
dense_frame = frame_of([{"vid": v, "subject": s, "debit": d, "credit": c,
                         "summary": m, "period": p}
                        for v, s, d, c, m, p in dense_rows])
dense_doc = activity.detect(dense_frame, dense_buckets)
dense_hit = [x["主体"] for x in dense_doc["leads"]]
check("费用 · 发出商品" in dense_hit, f"只 1 张的发出商品该报：{dense_hit}")
check("费用 · 原材料" not in dense_hit,
      f"30 张常态领料不该报（占比低但密度 1.74%）：{dense_hit}")
check(all(x["主体"] != "费用 · 管理费用" for x in dense_doc["leads"]), "本群的科目不该报")

# ⑦′ 重要性水平：月均营业收入 × 0.5% × 50%；算不出来或不足 5 万，退回 5 万地板
mf = frame_of([
    {"vid": "R-1", "subject": "主营业务收入", "debit": 0.0, "credit": 60_000_000.0,
     "period": "2025-01"},
    {"vid": "R-1", "subject": "银行存款", "debit": 60_000_000.0, "credit": 0.0,
     "period": "2025-01"},
    {"vid": "R-2", "subject": "其他业务收入", "debit": 0.0, "credit": 60_000_000.0,
     "period": "2025-02"},
    {"vid": "R-2", "subject": "银行存款", "debit": 60_000_000.0, "credit": 0.0,
     "period": "2025-02"},
])
lv = materiality.level(mf)
check(abs(lv["revenue"] - 120_000_000) < 1, f"营业收入应为主营+其他贷方：{lv['revenue']}")
check(lv["months"] == 2, f"这段账该认成 2 个月：{lv['months']}")
check(abs(lv["monthly"] - 60_000_000) < 1, f"月均营业收入该是总额÷月数：{lv['monthly']}")
check(abs(lv["amount"] - 150_000) < 1,
      f"重要性应为月均营业收入 0.5% × 50%：{lv['amount']}")
check(abs(lv["high"] - 450_000) < 1, f"高优先级线应为重要性的 3 倍：{lv['high']}")

# 同一家公司导 4 个月还是 2 个月，月均口径下门槛不变；全期间口径会翻倍
mf4 = frame_of([{"vid": f"R-{i}", "subject": "主营业务收入", "debit": 0.0,
                 "credit": 60_000_000.0, "period": f"2025-0{i}"} for i in range(1, 5)]
               + [{"vid": f"R-{i}", "subject": "银行存款", "debit": 60_000_000.0,
                   "credit": 0.0, "period": f"2025-0{i}"} for i in range(1, 5)])
lv4 = materiality.level(mf4)
check(abs(lv4["amount"] - lv["amount"]) < 1,
      f"月均口径应与你导几个月无关：2 个月 {lv['amount']} vs 4 个月 {lv4['amount']}")

# 月均收入很小：算出来只有 1,250，抬到 5 万地板，并标明是被地板抬上来的
small = frame_of([
    {"vid": "S-1", "subject": "主营业务收入", "debit": 0.0, "credit": 500_000.0,
     "period": "2025-01"},
    {"vid": "S-2", "subject": "主营业务收入", "debit": 0.0, "credit": 500_000.0,
     "period": "2025-02"},
])
lvs = materiality.level(small)
check(lvs["amount"] == 50_000 and lvs["floored"],
      f"月均算出来不足 5 万时该抬到地板：{lvs}")

nr = frame_of([{"vid": f"X-{i}", "subject": "原材料", "debit": 1000.0 * (i + 1),
                "credit": 0.0} for i in range(100)])
lv2 = materiality.level(nr)
check(lv2["amount"] == 50_000 and lv2["basis"] == "硬阈值",
      f"没有收入科目时该退回 5 万硬阈值：{lv2}")

# ⑧ 大额库存现金收付：门槛 = 该类均值 × 50%，提现与收现分开
cash_rows = [
    ("现-1", "库存现金", 0.0, 253500.0, "付尾牙", "2025-01"),
    ("现-1", "管理费用", 253500.0, 0.0, "付尾牙", "2025-01"),
    ("现-2", "库存现金", 0.0, 2000.0, "付奖励", "2025-01"),
    ("现-2", "管理费用", 2000.0, 0.0, "付奖励", "2025-01"),
    ("现-3", "库存现金", 400000.0, 0.0, "提现", "2025-01"),
    ("现-3", "银行存款", 0.0, 400000.0, "提现", "2025-01"),
]
cash_frame = frame_of([{"vid": v, "subject": s, "debit": d, "credit": c,
                        "summary": m, "period": p} for v, s, d, c, m, p in cash_rows])
cash_doc = cash.detect(cash_frame)
check(len(cash_doc["leads"]) == 3, f"2 笔支付 + 1 笔收款（提现也算收款）：{len(cash_doc['leads'])}")
cash_kinds = {x["类型"] for x in cash_doc["leads"]}
check(cash_kinds == {leads_mod.KIND_CASH_PAY, leads_mod.KIND_CASH_RECV},
      f"类型不对：{cash_kinds}")
pay_high = [x for x in cash_doc["leads"] if x["类型"] == leads_mod.KIND_CASH_PAY
            and x["优先级"] == "高"]
check(len(pay_high) == 1 and pay_high[0]["金额"] == 253500.0,
      "门槛取 min(均值×50%, 5000)=5000，只有 25.35 万那条该是「高」")
# 均值一半（63,875 / 200,000）都高于硬线，两个门槛都应该落到 5,000
check(cash_doc["stats"]["pay"]["threshold"] == 5000.0,
      f"付现门槛该取硬线：{cash_doc['stats']['pay']}")
check(cash_doc["stats"]["recv"]["threshold"] == 5000.0,
      f"收现门槛该取硬线：{cash_doc['stats']['recv']}")

# 均值一半低于硬线时，应该用更低的那条
tiny = frame_of([{"vid": f"零-{i}", "subject": "库存现金", "debit": 0.0, "credit": 3000.0,
                  "summary": "零星", "period": "2025-01", } for i in range(1, 6)] +
                [{"vid": f"零-{i}", "subject": "管理费用", "debit": 3000.0, "credit": 0.0,
                  "summary": "零星", "period": "2025-01"} for i in range(1, 6)])
tiny_doc = cash.detect(tiny)
check(tiny_doc["stats"]["pay"]["threshold"] == 1500.0,
      f"5 笔 3,000 元：均值 3,000、一半 1,500，应低于硬线：{tiny_doc['stats']['pay']}")
check(all(x["优先级"] == "高" for x in tiny_doc["leads"]),
      "每笔 3,000 都超过 1,500 的门槛，应该全是「高」")


# ============================================================================
# B. 真账
# ============================================================================

BOOK = ROOT / "case" / "序时账1.xlsx"
if not BOOK.is_file():
    fails.append(f"测试账不存在：{BOOK}")
else:
    journal = journal_io.read(BOOK, requires=engine.REQUIRES)
    frame = engine.view(journal)
    vouchers = engine.vouchers(frame)

    check(len(frame) == 11604, f"行数不对：{len(frame)}")
    check(len(vouchers) == 2216, f"凭证数不对：{len(vouchers)}")
    check(str(frame["period"].iloc[0]).startswith("2025-"),
          f"期间应从日期推成 YYYY-MM：{frame['period'].iloc[0]}")

    report = integrity.check(frame)
    check(len(report["months"]) == 2, f"这份账只有两个月：{len(report['months'])}")
    check(all(m["diff"] == 0.0 for m in report["months"]),
          f"两个月的借贷都应该平：{[m['diff'] for m in report['months']]}")
    check(all(s["missing"] == [] for s in report["series"]),
          f"这份账的凭证号应该是连续的：{[s['missing'] for s in report['series']]}")
    check(len(report["series"]) == 2, f"应有两条序列（1 月/2 月）：{len(report['series'])}")
    check(report["ok"], "这份账的完整性应该通过")

    # 假桶：按科目编码前缀分，只为验证"数字守恒"，不代表真实业务分类
    code = frame["subject_code"].astype(str)
    fake = np.where(code.str.startswith("1"), "资金往来",
                    np.where(code.str.startswith("2"), "采购",
                             np.where(code.str.startswith("5"), "费用", "其他")))
    by_row = pd.Series(fake, index=frame.index)
    bucket_of = {}
    for vid, group in by_row.groupby(frame["vid"], sort=False):
        bucket_of[str(vid)] = str(group.mode().iloc[0])

    # 本福特只出背景判读，不出线索；只做首位
    bd = benford.detect(frame, bucket_of)
    check(bd["leads"] == [], f"本福特不该产线索：{len(bd['leads'])}")
    check(set(bd["stats"]["sides"]) == {"借方", "贷方"}, "借、贷两侧都该跑")
    check(all("second" not in info for info in bd["stats"]["sides"].values()),
          "次位已经不做，stats 里不该还有 second")
    check(all("first" in info for info in bd["stats"]["sides"].values()),
          "首位判读与分布该在 stats 里")

    doc = profile.build(frame, vouchers, bucket_of)
    acts = doc["activities"]
    check(len(acts) == len(set(bucket_of.values())),
          f"活动数应等于桶数：{len(acts)} vs {len(set(bucket_of.values()))}")
    shares = sum(float(a["金额占比"].rstrip("%")) for a in acts)
    check(abs(shares - 100.0) < 0.5, f"金额占比应合计 100%：{shares}")
    check(sum(a["凭证"] for a in acts) == len(vouchers), "各活动凭证数应合计等于总凭证数")
    for act in acts:
        for key in ("业务活动", "凭证", "金额", "金额HHI", "对手方HHI", "判读"):
            check(key in act, f"画像行缺「{key}」")

    # 标记表：原表列序一个不动，只在末尾加标记列；行数与账一致
    marked = detail.build(journal, {"leads": [], "whitewash": {}})["序时账"]
    baseline = journal.write_back()
    check(list(marked.columns) == list(baseline.columns)
          + ["是否异常", "是否超过重要性水平", "异常原因", "AI复核后修改",
             "最终异常凭证", "白名单放行"],
          f"标记表列不对：{list(marked.columns)}")
    check(len(marked) == len(baseline) == 11604, f"行数该与原账一致：{len(marked)}")
    check((marked["是否异常"] == "").all(), "没有线索时不该有任何行被标异常")

    # 补业务维度：业务活动/业务群插在标记列之前，逐行跟着凭证号走
    v_col = journal.schema.legacy().get("voucher_no")
    sample_vid = str(journal.typed[v_col].iloc[0]).strip()
    marked = detail.build(journal, {"leads": [], "whitewash": {}},
                          {sample_vid: ("采购", "供应链")})["序时账"]
    check(list(marked.columns) == list(baseline.columns)
          + ["业务活动", "业务群", "是否异常", "是否超过重要性水平", "异常原因",
             "AI复核后修改", "最终异常凭证", "白名单放行"],
          f"带业务维度时列序不对：{list(marked.columns)}")
    first = journal.typed[v_col].astype(str).str.strip() == sample_vid
    check((marked.loc[first.values, "业务活动"] == "采购").all(), "业务活动没铺到行上")
    check((marked.loc[first.values, "业务群"] == "供应链").all(), "业务群没铺到行上")
    # 没给业务的凭证留空，不能凭空补一个群
    others = marked.loc[~first.values, "业务群"]
    check((others == "").all(), f"没分类的行该留空：{others.unique()[:5]}")


# ============================================================================
# C. AI 复核卡片：只给两类关系线索；桶不进卡片；两档结论
# ============================================================================
from features.entry_test import cards as cards_mod  # noqa: E402

review_frame = frame_of([
    {"vid": "A-1", "subject": "主营业务成本", "debit": 100.0, "credit": 0.0,
     "summary": "结转本月销售成本2501", "period": "2025-01"},
    {"vid": "A-1", "subject": "发出商品", "debit": 0.0, "credit": 100.0,
     "summary": "结转本月销售成本2501", "period": "2025-01"},
    {"vid": "A-2", "subject": "主营业务成本", "debit": 50.0, "credit": 0.0,
     "summary": "结转本月销售成本2502", "period": "2025-02"},
    {"vid": "A-2", "subject": "发出商品", "debit": 0.0, "credit": 50.0,
     "summary": "结转本月销售成本2502", "period": "2025-02"},
    {"vid": "B-1", "subject": "管理费用", "debit": 30.0, "credit": 0.0,
     "summary": "确认本期股份支付金额", "period": "2025-01"},
    {"vid": "B-1", "subject": "资本公积", "debit": 0.0, "credit": 30.0,
     "summary": "确认本期股份支付金额", "period": "2025-01"},
])
review_leads = [
    {"类型": "科目与业务活动不匹配", "主体": "供应链 · 发出商品",
     "凭证": ["A-1", "A-2"], "笔数": 2, "金额": 150.0, "优先级": "高"},
    {"类型": "科目与业务活动不匹配", "主体": "费用 · 发出商品",
     "凭证": ["A-2"], "笔数": 1, "金额": 50.0, "优先级": "中"},
    {"类型": "科目组合异常", "主体": "资本公积 · 混进费用",
     "凭证": ["B-1"], "笔数": 1, "金额": 0.0, "优先级": "高"},
    {"类型": "跨期冲销", "主体": "C-1", "凭证": ["C-1"], "笔数": 1,
     "金额": 10.0, "优先级": "低"},
]

check(cards_mod.subject_of(review_leads[0]) == "发出商品",
      "活动科目的主体该只留科目")
check(cards_mod.subject_of(review_leads[2]) == "资本公积",
      "科目组合的主体该只留科目")
keys = [key for _index, _lead, key in cards_mod.keyed(review_leads)]
check(keys == ["科目与业务活动不匹配/发出商品#1",
               "科目与业务活动不匹配/发出商品#2",
               "科目组合异常/资本公积"],
      f"key 编错了：{keys}")
check(all("供应链" not in key and "费用" not in key for key in keys),
      f"key 里不该有群名：{keys}")

review_cards = cards_mod.build(review_frame, review_leads)
check(len(review_cards) == 3, "只有两类线索该进复核")
activity_card, pair_card = review_cards[0], review_cards[2]
for banned in ("业务分类", "置信度", "供应链", "混进费用"):
    check(banned not in json.dumps(activity_card, ensure_ascii=False)
          and banned not in json.dumps(pair_card, ensure_ascii=False),
          f"卡片里不该出现桶信息：{banned}")
check(activity_card["金额"] == 150.0 and "该科目发生额" in activity_card["金额口径"],
      "活动科目的金额口径不对")
check("金额" not in pair_card and "不计金额" in pair_card["金额口径"],
      "科目组合不该报金额")
check(any("[结转本月销售成本#] 2 张" in line for line in activity_card["成员"]),
      f"成员没按摘要模板分组：{activity_card['成员']}")
check(activity_card["样张"] == ["A-1", "A-2"],
      f"样张该只放凭证号：{activity_card['样张']}")
check(any("主营业务成本 借 100.00" in line for line in activity_card["分录"]),
      f"样张没有分录：{activity_card['分录']}")

marked, rejected, review_stats = cards_mod.apply(
    review_leads,
    {"科目与业务活动不匹配/发出商品#1": "误报",
     "科目组合异常/资本公积": "保留"},
    {"科目组合异常/资本公积": "疑似：要看协议"},
)
check(review_stats == {"ai_total": 3, "reviewed": 2, "rejected": 1, "kept": 1,
                       "suspicious": 1, "unreviewed": 1, "direct": 1},
      f"复核统计不对：{review_stats}")
check(len(rejected) == 1 and rejected[0]["科目"] == "发出商品",
      f"误报该进 rejected：{rejected}")
check(len(marked) == len(review_leads) == 4, "误报不该从清单里删掉")
check(any(item.get("复核") == "误报" for item in marked), "误报该标出来")
check(any(item.get("复核") == "疑似" for item in marked), "保留的疑似没标出来")
check(any(item.get("复核") == "未复核" for item in marked), "没交的该标未复核")
check(any(item.get("复核") == "程序直出" for item in marked), "跨期冲销该标程序直出")

# 03 表：误报留在表里，AI复核后修改=是、最终异常=否；
# A-2 上还有一条未复核的达标线索，所以最终异常仍是「是」。
review_doc = {"leads": marked, "whitewash": {}}
marked_cols = detail.marks(review_doc, ["A-1", "A-2", "B-1", "C-1"], None)
check(list(marked_cols["AI复核后修改"]) == ["是", "是", "否", "程序直出"],
      f"AI复核后修改列铺错了：{list(marked_cols['AI复核后修改'])}")
check(list(marked_cols["最终异常凭证"]) == ["否", "是", "是", "是"],
      f"最终异常列铺错了：{list(marked_cols['最终异常凭证'])}")

# 未达重要性水平：即使 AI 保留，也不进最终异常
below_doc = {"leads": [{"类型": "科目组合异常", "主体": "资本公积 · 混进费用",
                        "凭证": ["D-1"], "未达重要性水平": True,
                        "复核": "保留"}], "whitewash": {}}
below_cols = detail.marks(below_doc, ["D-1"], None)
check(list(below_cols["AI复核后修改"]) == ["否"], "未达重要性水平不该被算成 AI 修改")
check(list(below_cols["最终异常凭证"]) == ["否"], "未达重要性水平不该进最终异常")

# 没交结论 ≠ 复核后保留：表里必须写「未复核」，否则看起来像 AI 看过了
unreviewed_doc = {"leads": [{"类型": "科目组合异常",
                             "主体": "长期应付款 · 混进费用",
                             "凭证": ["E-1"], "复核": "未复核"}],
                  "whitewash": {}}
unreviewed_cols = detail.marks(unreviewed_doc, ["E-1"], None)
check(list(unreviewed_cols["AI复核后修改"]) == ["未复核"],
      f"没交结论该写未复核：{list(unreviewed_cols['AI复核后修改'])}")
check(list(unreviewed_cols["最终异常凭证"]) == ["是"],
      "未复核保持原判，超过重要性水平仍是最终异常")

# 报告 03 节：AI 复核并进表里，不再单独开 04 节
review_table = pd.DataFrame({
    "凭证号": ["A-1", "A-2", "B-1", "C-1"],
    "摘要": ["结转成本", "结转成本", "股份支付", "冲销"],
    "会计科目": ["发出商品", "发出商品", "资本公积", "其他应付款"],
    "异常原因": ["科目与业务活动不匹配（供应链 · 发出商品）"] * 2
                + ["科目组合异常（资本公积 · 混进费用）", "跨期冲销"],
    "是否超过重要性水平": ["是", "是", "是", "是"],
    "AI复核后修改": ["是", "是", "否", "否"],
    "最终异常凭证": ["否", "是", "是", "是"],
})
review = dict(review_stats)
review_model = report_model.build(
    {"feature_name": "会计分录测试", "input": {"filename": "小账.xlsx"}},
    integrity.check(gap), doc, review_doc, review_table, review=review)
review_html = report_html.to_html(review_model)
check(not re.search(r"id=['\"]review['\"]", review_html), "不该再开 04 AI 复核一节")
check("复核为误报的线索" not in review_html, "不该再有误报明细表")
check("AI复核后修改" in review_html and "最终异常凭证" in review_html,
      "03 表缺 AI 复核两列")
check("最高优先级" not in review_html, "03 表不该再显示最高优先级")
check("仅最终异常" in review_html, "表上方缺「仅最终异常」开关")
check("leads-print" in review_html and "tablewrap print-only" in review_html,
      "打印版该单独出一张十列证据表")
check("打印版只列" in review_html, "打印表缺取样说明")
check("data-col='异常原因'" in review_html, "打印表该按列名标 data-col")
check("statrow n6" in report_html._stats(
    [{"label": str(i), "value": "1"} for i in range(6)]),
      "6 张数字卡该排六列，不该 5+1")

# 凭证列按名字精确找：不能把「最终异常凭证」当成凭证号数出 2 张
_vbug = pd.DataFrame({
    "最终异常凭证": ["是", "否"],
    "凭证号": ["A-1", "A-2"],
    "异常原因": ["同因", "同因"],
    "是否超过重要性水平": ["是", "否"],
})
_vsec = report_model._leads_table_section(_vbug, [], {}, {})
check("2 张凭证" in _vsec["headline"],
      f"凭证数该按「凭证号」数出 2：{_vsec['headline']}")

# 前 200 行不能全落在一两张凭证上：每张最多 2 行，至少覆盖上百张
_big = pd.DataFrame([
    {"凭证号": f"V{v}", "异常原因": "同因", "是否超过重要性水平": "是",
     "最终异常凭证": "是", "借方金额": 1.0}
    for v in range(120) for _ in range(3)
])
_bsec = report_model._leads_table_section(_big, [], {}, {})
_print_rows = _bsec["blocks"][0]["table"]["rows"]
check(len(_print_rows) == 200, f"取样该取满 200 行：{len(_print_rows)}")
check(len({row[0] for row in _print_rows}) >= 100,
      f"200 行该覆盖上百张凭证，实际 {len({row[0] for row in _print_rows})}")

check("AI 队列 3 条" in review_html and "已复核 2 条" in review_html
      and "改判 1 条" in review_html, "03 节头的复核统计不对")
lead_stats = {s["label"]: s["value"] for s in review_model["sections"][2]["stats"]}
check(lead_stats.get("最终异常行") == "3 行",
      f"03 节统计缺最终异常行数：{lead_stats}")
check(lead_stats.get("最终异常凭证") == "3 张",
      f"03 节统计缺最终异常凭证数：{lead_stats}")
_kpis = {k["label"]: k["value"] for k in review_model["kpis"]}
check(_kpis.get("最终异常凭证") == "3",
      f"封面 KPI 该按凭证数报最终异常：{_kpis}")


# ============================================================================
if fails:
    print(f"FAIL {len(fails)}")
    for msg in fails:
        print("  ✗", msg)
    sys.exit(1)
print("PASS 会计分录测试 2.0：纯逻辑 + 报告 + 真账")
