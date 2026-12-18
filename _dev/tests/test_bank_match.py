# -*- coding: utf-8 -*-
"""银行流水匹配：双文件输入 / 账户配对 / 复核节点 / 导出。

不碰真账，全部现造小表（银行流水核对不需要模型，读表与匹配都是秒级）：

    ① 功能注册     两个输入角色、四阶段，复核在 match 之后
    ② 双输入       两份原件都进任务；缺流水在建任务时就报错
    ③ 主场景       匹配 3 对 → 停复核 → 指认一条（差 200）→ 导出四张表
    ④ 未达路径     同一条待办判「未达账项」→ 导出标已确认未达、事实里计数
    ⑤ 没有候选     只有一边有剩余时复核阶段自动「无需复核」，不挡路
    ⑥ 多账户配对   两份流水按文件名配到两个科目，不会一笔流水配两次
    ⑦ 账号断写     科目名里账号被空格/括号断开（「75591 85931 10503」）也要配上
    ⑧ 日期认反     老任务把「交易时间」当日期时，盖映射后要按值改回「交易日」
    ⑨ GL 聚合      一笔流水对多笔账时，差额按组算（不是逐行相减）
    ⑩ 配不上       一份都没配上（两份通用文件名）→ read 阶段直接失败
    ⑪ 账号台账     确认过的账号直接配；文件名不再盖过账号
    ⑫ 自动入账     按账号配上后写台账；人工指定优先生效
    ⑬ 单列原币     USD100 / 本币700 → 配上 USD100 流水；空白回退标本币、无法定向明确告警
    ⑭ 双列原币     原币借方/贷方各配各的方向，金额和币种不被本币覆盖

用法：
    .venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_bank_match.py
"""
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import pandas as pd  # noqa: E402

import features  # noqa: E402
import journal_io  # noqa: E402
from features.bank_match import engine  # noqa: E402
from jobflow import Job  # noqa: E402

JOURNAL_COLUMNS = ["凭证号", "记账日期", "摘要", "一级科目", "明细科目",
                   "借方金额", "贷方金额", "客商", "供应商"]
BANK_COLUMNS = ["交易日期", "交易方", "收入金额", "支出金额", "摘要", "流水号", "账号"]

fails = []


def check(cond, msg):
    if not cond:
        fails.append(msg)


def journal_rows(extra_payment: bool = True):
    rows = [
        ("记-0001", "2025-01-03", "收货款", "银行存款", "银行存款-建行442501000056",
         100000, 0, "甲", ""),
        ("记-0001", "2025-01-03", "收货款", "应收账款", "应收账款-甲", 0, 100000, "", "甲"),
        ("记-0002", "2025-01-08", "付材料", "银行存款", "银行存款-建行442501000056",
         0, 60000, "乙", ""),
        ("记-0002", "2025-01-08", "付材料", "原材料", "原材料-钢材", 60000, 0, "", "乙"),
        ("记-0003", "2025-01-15", "付工资", "银行存款", "银行存款-建行442501000056", 0, 30000, "", ""),
        ("记-0003", "2025-01-15", "付工资", "应付职工薪酬", "应付职工薪酬-工资",
         30000, 0, "", ""),
        # 账上有、流水没有
        ("记-0005", "2025-01-28", "付电费", "银行存款", "银行存款-建行442501000056", 0, 2000, "", ""),
        ("记-0005", "2025-01-28", "付电费", "管理费用", "管理费用-电费", 2000, 0, "", ""),
    ]
    if extra_payment:
        # 金额与流水差 200：引擎不配，交给 AI 复核的是一条候选
        rows[6:6] = [
            ("记-0004", "2025-01-20", "付运费", "银行存款", "银行存款-建行442501000056",
             0, 5000, "丙物流", ""),
            ("记-0004", "2025-01-20", "付运费", "销售费用", "销售费用-运费",
             5000, 0, "", "丙物流"),
        ]
    return rows


def bank_rows(with_candidate: bool = True, with_other: bool = True):
    rows = [
        ("2025-01-03", "甲", 100000, 0, "货款", "SN001", "442501000056"),
        ("2025-01-08", "乙", 0, 60000, "材料款", "SN002", "442501000056"),
        ("2025-01-15", "工资代发", 0, 30000, "工资", "SN003", "442501000056"),
    ]
    if with_candidate:
        rows.append(("2025-01-20", "丁物流", 0, 4800, "运费", "SN004", "442501000056"))
    if with_other:
        # 收入方向只有这一笔没配上，账上没有剩余候选 → 不占 AI 待办
        rows.append(("2025-01-25", "戊公司", 800, 0, "退款", "SN005", "442501000056"))
        # 账上完全没有这个月 → 流水无对应
        rows.append(("2025-02-05", "己公司", 1500, 0, "预收", "SN006", "442501000056"))
    return rows


def make_inputs(folder: Path, *, journal_extra: bool = True,
                bank_candidate: bool = True, bank_other: bool = True):
    folder.mkdir(parents=True, exist_ok=True)
    journal = folder / "序时账.xlsx"
    bank = folder / "银行流水.xlsx"
    pd.DataFrame(journal_rows(journal_extra), columns=JOURNAL_COLUMNS).to_excel(journal, index=False)
    pd.DataFrame(bank_rows(bank_candidate, bank_other), columns=BANK_COLUMNS).to_excel(bank, index=False)
    return journal, bank


def run_to_stop(job):
    return job.advance(log=lambda *_a, **_k: None)


def make_chain(journal, bank, root, *, merge_options=None, match_options=None):
    """先合并、再核对——核对只认合并结果，没有上游直接失败。

    合并只要银行流水（新的资料模型下它不读序时账）：这正是"功能和资料需求
    分开"之后的效果——只跑合并的工作区不必传账。
    """
    banks = [Path(item) for item in (bank if isinstance(bank, (list, tuple)) else [bank])]
    merge = Job.create("bank_merge", inputs={"bank": banks}, root=root,
                       options=merge_options or None)
    act = merge.advance(log=lambda *_a, **_k: None)
    if act["status"] != "done":
        raise AssertionError(f"合并没跑完：{act.get('status')} {act.get('error')}")
    options = dict(match_options or {})
    options["upstream"] = merge.id
    match = Job.create("bank_match", journal, inputs={"bank": banks},
                       root=root, options=options)
    return merge, match


def read_book(path: str):
    book = pd.ExcelFile(path)
    return {name: book.parse(name) for name in book.sheet_names}


# ============================================================================
def main() -> int:
    tmp = Path(tempfile.mkdtemp(prefix="bank_match_"))
    # 全局映射库/账号台账指到临时目录：测试不往仓库里写库
    os.environ["JOURNAL_BANK_LIB"] = str(tmp / "bank_lib")

    print("=== ① 功能注册 ===")
    feature = features.get("bank_match")
    check(feature.stage_ids() == ["link", "read", "match", "review_unmatched", "export"],
          f"阶段链不对：{feature.stage_ids()}")
    check(feature.needs == ("ledger", "bank"), f"资料声明不对：{feature.needs}")
    check(feature.accepts_upstream == ("bank_merge",),
          f"上游声明不对：{feature.accepts_upstream}")
    roles = list(feature.needs)
    check(roles == ["ledger", "bank"], f"输入角色不对：{roles}")
    merge_feature = features.get("bank_merge")
    check(merge_feature.stage_ids() == ["read", "export"],
          f"合并阶段链不对：{merge_feature.stage_ids()}")
    print(f"  {feature.name} · {feature.stage_ids()} · {roles}")

    print("\n=== ② 双输入：缺流水在建任务时就报错 ===")
    journal, bank = make_inputs(tmp / "main")
    try:
        Job.create("bank_match", journal, root=tmp / "jobs_missing")
    except ValueError as exc:
        check("银行流水" in str(exc), f"缺输入的报错没点名缺什么：{exc}")
    else:
        check(False, "只给序时账也建出了任务")

    # 有流水、但没接「合并」：核对不该自己读原件，跑起来就该失败
    lonely = Job.create("bank_match", journal, inputs={"bank": bank},
                        root=tmp / "jobs_main")
    try:
        run_to_stop(lonely)
    except ValueError as exc:
        check("银行流水合并" in str(exc), f"缺上游的报错没说清：{exc}")
    else:
        check(False, "没接合并也把核对跑起来了")

    merge, job = make_chain(journal, bank, tmp / "jobs_main")
    entries = job.state["input"]["files"]
    check([item["role"] for item in entries] == ["ledger", "bank"], f"输入登记不对：{entries}")
    check(job.input_path("bank").is_file(), "流水副本不在任务里")
    print(f"  两份输入：{[(item['role'], item['filename']) for item in entries]}")

    print("\n=== ③ 主场景：匹配 → 复核指认 → 导出 ===")
    act = run_to_stop(job)
    check(act["status"] == "awaiting_review", f"应停在复核：{act['status']}")
    check(act["next"]["stage"] == "review_unmatched",
          f"复核节点应在 match 之后：{act['next']}")
    check(act["next"]["count"] == 1,
          f"只有一条「两边都有剩余」的流水该进待办：{act['next']['count']}")
    item = (act["next"]["items"] or [{}])[0]
    check(str(item.get("key", "")).startswith("B"), f"key 应是流水行：{item.get('key')}")
    check("记-0004" in str(item.get("候选1")), f"候选该指向差额 200 的那笔：{item}")
    check("本币" in str(item.get("候选1")) and "本币回退" in str(item.get("候选1")),
          f"候选金额应带币种和金额来源：{item.get('候选1')}")
    check("流水" in item and isinstance(item["流水"], list), f"待办该带流水明细：{item}")

    key = item["key"]
    act = job.submit({"stage": "review_unmatched",
                      "decisions": [{"key": key, "value": "配候选1",
                                     "note": "同日运费，金额差 200"}]})
    check(act["status"] == "done", f"交完应跑完：{act['status']} {act.get('error')}")
    facts = job.stage_facts("export")
    check(facts.get("ai_pairs") == 1, f"AI 指认数不对：{facts.get('ai_pairs')}")
    check(facts.get("unmatched_gl") == 1, f"未匹配序时账应剩 1 笔：{facts.get('unmatched_gl')}")
    check(facts.get("unmatched_bank") == 1, f"未匹配流水应剩 1 笔：{facts.get('unmatched_bank')}")
    check(facts.get("bank_without_gl") == 1, f"账上无对应应 1 笔：{facts.get('bank_without_gl')}")
    check(any("匹配" in line for line in facts.get("summary") or []), "缺结果摘要")

    sheets = read_book(job.outputs()["result"])
    check(list(sheets) == ["核对结果", "未达账项", "月度差异", "复核结论"],
          f"导出表不对：{list(sheets)}")
    matched = sheets["核对结果"]
    check(len(matched) == 4, f"核对结果应 4 行（3 引擎 + 1 AI）：{len(matched)}")
    ai = matched[matched["匹配方式"] == "AI指认"]
    check(len(ai) == 1 and float(ai.iloc[0]["差额"]) == 200,
          f"AI 指认行不对：{ai.to_dict('records')}")
    unsettled = sheets["未达账项"]
    kinds = " ".join(unsettled["类型"].astype(str))
    check("未达-序时账" in kinds, f"未达账项缺序时账一侧：{kinds}")
    check("未达-银行流水" in kinds and "未复核" in unsettled["复核结论"].astype(str).tolist(),
          f"未匹配流水该标未复核：{kinds}")
    check("银行流水无对应月/方向" in kinds, f"账上无对应月/方向的流水没列出：{kinds}")
    monthly = sheets["月度差异"]
    check(len(monthly) == 3, f"月度差异应 3 行（01收入/01支出/02收入）：{len(monthly)}")
    review = sheets["复核结论"]
    check(len(review) == 1 and review.iloc[0]["复核结论"] == "配候选1",
          f"复核结论没落表：{review.to_dict('records')}")
    print(f"  导出 {len(matched)} 行匹配 / {len(unsettled)} 行未达 / {len(monthly)} 行月度差异")

    print("\n=== ④ 同一条待办判「未达账项」 ===")
    journal2, bank2 = make_inputs(tmp / "unsettled")
    _, job2 = make_chain(journal2, bank2, tmp / "jobs_unsettled")
    act = run_to_stop(job2)
    key2 = act["next"]["items"][0]["key"]
    act = job2.submit({"stage": "review_unmatched",
                       "decisions": [{"key": key2, "value": "未达账项", "note": "银行已付企业未记"}]})
    check(act["status"] == "done", f"判未达后应跑完：{act['status']}")
    facts2 = job2.stage_facts("export")
    check(facts2.get("confirmed_unsettled") == 1,
          f"确认未达应有 1 条：{facts2.get('confirmed_unsettled')}")
    check(facts2.get("unmatched_gl") == 2 and facts2.get("unmatched_bank") == 2,
          f"判未达不改变未匹配数：gl={facts2.get('unmatched_gl')} bank={facts2.get('unmatched_bank')}")
    rows2 = read_book(job2.outputs()["result"])["未达账项"]
    hit = rows2[rows2["复核结论"] == "未达账项"]
    check(len(hit) == 1 and "银行已付企业未记" in str(hit.iloc[0]["说明"]),
          f"复核说明没落表：{hit.to_dict('records')}")

    print("\n=== ⑤ 没有可配对的剩余 → 复核自动跳过 ===")
    journal3, bank3 = make_inputs(tmp / "no_candidate", journal_extra=False,
                                  bank_candidate=False)
    _, job3 = make_chain(journal3, bank3, tmp / "jobs_none")
    act = run_to_stop(job3)
    check(act["status"] == "done", f"没有待办不该停：{act['status']}")
    check(job3.stage_state("review_unmatched").get("status") == "done",
          "复核阶段应正常结束（无需复核）")
    check((job3.stage_state("review_unmatched").get("note") or "") == "无需复核",
          f"应写明无需复核：{job3.stage_state('review_unmatched')}")

    print("\n=== ⑥ 多账户：按账号配对，不重复用一笔流水 ===")
    folder = tmp / "accounts"
    folder.mkdir(parents=True, exist_ok=True)
    multi_journal = folder / "序时账.xlsx"
    pd.DataFrame([
        ("记-0001", "2025-01-05", "付货款", "银行存款", "银行存款-建行442501000056", 0, 10000, "", "甲"),
        ("记-0001", "2025-01-05", "付货款", "原材料", "原材料", 10000, 0, "", "甲"),
        ("记-0002", "2025-01-06", "收货款", "银行存款", "银行存款-招行75590423", 50000, 0, "", "乙"),
        ("记-0002", "2025-01-06", "收货款", "应收账款", "应收账款-乙", 0, 50000, "", "乙"),
    ], columns=JOURNAL_COLUMNS).to_excel(multi_journal, index=False)
    ccb = folder / "建行0911流水.xlsx"
    cmb = folder / "招行0423流水.xlsx"
    pd.DataFrame([("2025-01-05", "甲", 0, 10000, "货款", "CCB1", "442501000056")],
                 columns=BANK_COLUMNS).to_excel(ccb, index=False)
    pd.DataFrame([("2025-01-06", "乙", 50000, 0, "货款", "CMB1", "75590423")],
                 columns=BANK_COLUMNS).to_excel(cmb, index=False)
    _, job4 = make_chain(multi_journal, [ccb, cmb], tmp / "jobs_multi")
    act = run_to_stop(job4)
    check(act["status"] == "done", f"多账户应直接跑完：{act['status']}")
    pairing = job4.stage_facts("read").get("pairing") or []
    by_account = {item["account"]: item["bank_rows"] for item in pairing}
    check(by_account.get("银行存款-建行442501000056") == 1
          and by_account.get("银行存款-招行75590423") == 1,
          f"每个科目只该配到自己那份流水：{by_account}")
    matched4 = read_book(job4.outputs()["result"])["核对结果"]
    check(len(matched4) == 2 and matched4["明细科目"].nunique() == 2,
          f"两个科目各配一笔：{matched4.to_dict('records')}")

    print("\n=== ⑦ 科目名里的账号被空格/括号断开 ===")
    # 真账里「招商银行深圳龙岗支行 75591 85931 10503」和流水账户
    # 「755918593110503」是同一个账号，只是科目名中间被空格断开。
    spaced = [
        "招商银行深圳龙岗支行 75591 85931 10503",
        "招商银行深圳分行（一般结算账户） 75591 85931 10702",
        "中行莲塘支行757557934714(812407018208091001)",
    ]
    table7 = pd.DataFrame({
        "_idx": [0, 1], "_file": [0, 0],
        "account": ["755918593110503", "812407018208091001"],
    })
    pairing7 = engine.pair_accounts(spaced, table7, [("0.招行流水.xlsx", None)])
    hit7 = [name for name, idxs in pairing7["map"].items() if idxs]
    check(hit7 == [spaced[0], spaced[2]],
          f"账号断写的科目没配上：{hit7}")
    check(pairing7["map"][spaced[1]] == [],
          "另一个招行账户被误配（尾号只差几位）")
    check(pairing7["unpaired_units"] == 0, "账号断写不该算配不上")

    print("\n=== ⑧ 老任务把「交易时间」当日期：按值改回「交易日」 ===")
    dated = tmp / "dated"
    dated.mkdir(parents=True, exist_ok=True)
    dated_journal = dated / "序时账.xlsx"
    pd.DataFrame([
        ("记-0001", "2025-10-09", "付货款", "银行存款", "招商银行深圳龙岗支行 75591 85931 10503", 0, 1000, "", "甲"),
        ("记-0001", "2025-10-09", "付货款", "原材料", "原材料", 1000, 0, "", "甲"),
    ], columns=JOURNAL_COLUMNS).to_excel(dated_journal, index=False)
    dated_bank = dated / "招行流水.xlsx"
    pd.DataFrame({
        "账号": ["755918593110503"],
        "交易日": ["2025-10-09"],
        "交易时间": ["17:09:29"],
        "借方金额": [1000],
        "贷方金额": [0],
        "交易方名称": ["甲"],
        "摘要": ["货款"],
    }).to_excel(dated_bank, index=False)
    merge6, job6 = make_chain(
        dated_journal, [dated_bank], tmp / "jobs_dated",
        merge_options={"bank_mapping": {"tx_date": "交易时间"}})
    act = run_to_stop(job6)
    facts6 = job6.stage_facts("read")
    mapping6 = (merge6.stage_facts("read").get("per_sheet") or [{}])[0].get("mapping") or {}
    check(mapping6.get("tx_date") == "交易日",
          f"日期列没按值纠正：{mapping6}")
    check(facts6.get("bank_bad_dates") == 0, f"纠正后不该有坏日期：{facts6.get('bank_bad_dates')}")
    check(act["status"] in ("done", "awaiting_review"), f"该能往下跑：{act['status']}")
    matched6 = read_book(job6.outputs()["result"])["核对结果"] if act["status"] == "done" else None
    if matched6 is not None:
        check(len(matched6) >= 1, "日期纠正后该配上一笔")

    print("\n=== ⑨ GL 聚合：差额按组算，不按行算 ===")
    # 真账里的样子：两笔账 2,200 + 2,500 合起来对一笔流水 4,700。
    # 行级相减会得到 -2,500 / +200（看着都像错账），组级差额才是 0。
    agg = tmp / "agg"
    agg.mkdir(parents=True, exist_ok=True)
    agg_journal = agg / "序时账.xlsx"
    pd.DataFrame([
        ("记-0001", "2025-01-03", "付货款", "银行存款", "银行存款-建行442501000056", 0, 2200, "甲", ""),
        ("记-0001", "2025-01-03", "付货款", "原材料", "原材料-钢材", 2200, 0, "", "甲"),
        ("记-0002", "2025-01-03", "付货款", "银行存款", "银行存款-建行442501000056", 0, 2500, "甲", ""),
        ("记-0002", "2025-01-03", "付货款", "原材料", "原材料-钢材", 2500, 0, "", "甲"),
    ], columns=JOURNAL_COLUMNS).to_excel(agg_journal, index=False)
    agg_bank = agg / "银行流水.xlsx"
    pd.DataFrame([("2025-01-03", "甲", 0, 4700, "货款", "SN100", "442501000056")],
                 columns=BANK_COLUMNS).to_excel(agg_bank, index=False)
    _, job7 = make_chain(agg_journal, [agg_bank], tmp / "jobs_agg")
    act = run_to_stop(job7)
    check(act["status"] == "done", f"聚合场景该直接跑完：{act['status']}")
    agg_rows = read_book(job7.outputs()["result"])["核对结果"]
    check(len(agg_rows) == 2, f"两笔账该对付一笔流水：{agg_rows.to_dict('records')}")
    check(agg_rows["匹配方式"].astype(str).str.contains("GL聚合").all(),
          f"匹配方式应是 GL 聚合：{agg_rows['匹配方式'].tolist()}")
    diffs7 = [value for value in agg_rows["差额"].tolist() if pd.notna(value)]
    check(len(diffs7) == 1 and abs(float(diffs7[0])) < 0.005,
          f"组级差额该只有一个 0.00，实际 {diffs7}")
    check(abs(float(agg_rows["GL金额"].sum()) - 4700) < 0.005,
          f"两笔 GL 金额合计该是 4,700：{agg_rows['GL金额'].tolist()}")

    print("\n=== ⑩ 一份都配不上 → read 直接失败 ===")
    generic1 = folder / "流水1.xlsx"
    generic2 = folder / "流水2.xlsx"
    pd.DataFrame([("2025-01-05", "甲", 0, 10000, "货款", "X1", "62220001")],
                 columns=BANK_COLUMNS).to_excel(generic1, index=False)
    pd.DataFrame([("2025-01-06", "乙", 50000, 0, "货款", "X2", "62220002")],
                 columns=BANK_COLUMNS).to_excel(generic2, index=False)
    _, job5 = make_chain(multi_journal, [generic1, generic2], tmp / "jobs_unpaired")
    try:
        run_to_stop(job5)
    except ValueError as exc:
        check("一份都没配上" in str(exc) and "配不到银行明细科目" in str(exc),
              f"配不上的报错该说清怎么改：{exc}")
    else:
        check(False, "一份都没配上却继续产出结果")
    check(job5.status == "failed", f"失败状态要落盘：{job5.status}")
    print(f"  失败原因：{(job5.state.get('error') or '')[:60]}…")

    print("\n=== ⑪ 账号台账：确认过一次的账号不再问 ===")
    # 科目名里没有账号（「招行基本户」），只能靠台账；账上有两个户，也没有
    # "只剩一个空科目"的消去法可走。
    book = journal_io.AccountBook()
    book.remember("755918593110503", "银行存款-招行基本户", source="manual")
    # 第三个科目没有流水：这样"只剩一个空科目"的消去法不会把未配对的那个吞掉
    accounts11 = ["银行存款-招行基本户", "银行存款-工行基本户", "银行存款-农行基本户"]
    table11 = pd.DataFrame({
        "_idx": [0, 1], "_file": [0, 0],
        "account": ["755918593110503", "6222020000000001"],
    })
    pairing11 = engine.pair_accounts(accounts11, table11, [("流水.xlsx", None)],
                                     book=book)
    check(pairing11["map"]["银行存款-招行基本户"] == [0],
          f"台账里的账号没配上：{pairing11['map']}")
    check(pairing11["tiers"].get("台账") == 1,
          f"该记成台账配对：{pairing11['tiers']}")
    check(pairing11["unpaired_units"] == 1, "另一个账号该是未配对")
    check(pairing11["pending"][0]["account"] == "6222020000000001",
          f"未配对里该有账号：{pairing11['pending']}")

    # 账号优先于文件名：工行账号 + 「招行…」文件名，不该配到招行
    table11b = pd.DataFrame({"_idx": [0], "_file": [0],
                             "account": ["6222020000000001"]})
    pairing11b = engine.pair_accounts(accounts11, table11b,
                                      [("招行基本户流水.xlsx", None)], book=book)
    check(pairing11b["unpaired_units"] == 1,
          f"文件名不该盖过账号：{pairing11b['map']}")

    print("\n=== ⑫ 自动入台账 + 人工指定 ===")
    learned_book = journal_io.AccountBook()
    table12 = pd.DataFrame({"_idx": [0], "_file": [0],
                            "account": ["442501000077"]})
    pairing12 = engine.pair_accounts(
        ["银行存款-建行442501000077", "银行存款-招行75590423"], table12,
        [("流水.xlsx", None)], book=learned_book)
    check(pairing12["tiers"].get("账号") == 1, f"该按账号配：{pairing12['tiers']}")
    check(learned_book.subject_of("442501000077") == "银行存款-建行442501000077",
          f"按账号配上后该自动入台账：{learned_book.get('442501000077')}")

    table12b = pd.DataFrame({"_idx": [0], "_file": [0],
                             "account": ["999900001234"]})
    pairing12b = engine.pair_accounts(
        ["银行存款-特殊户", "银行存款-别的户"], table12b, [("流水.xlsx", None)],
        overrides={"999900001234": "银行存款-特殊户"})
    check(pairing12b["tiers"].get("人工") == 1,
          f"人工指定没生效：{pairing12b['tiers']}")

    pairing12c = engine.pair_accounts(
        ["银行存款-别的户", "银行存款-再一个户"], table12b, [("流水.xlsx", None)],
        overrides={"999900001234": "银行存款-不存在的户"})
    check(pairing12c["bad_overrides"] and any(
        "不在序时账" in text for text in pairing12c["warnings"]),
          f"人工指到不存在的科目该报出来：{pairing12c['warnings']}")

    print("\n=== ⑬ 单列原币：USD100 / 本币700 对 USD100 流水，回退与异常都可见 ===")
    usd_dir = tmp / "usd_single"
    usd_dir.mkdir(parents=True, exist_ok=True)
    usd_journal = usd_dir / "序时账.xlsx"
    usd_bank = usd_dir / "美元流水.xlsx"
    usd_account = "银行存款-中行美元户744558071851"
    single_cols = ["凭证号", "记账日期", "摘要", "一级科目", "明细科目",
                   "借方金额", "贷方金额", "币种", "原币金额", "供应商"]
    pd.DataFrame([
        # 收款：银行本币 700、原币 100；对方金额故意不同，原币组绝不能拿它覆盖。
        ("记-USD-0001", "2025-01-03", "收货款", "银行存款", usd_account,
         700, 0, "美元", 100, ""),
        ("记-USD-0001", "2025-01-03", "收货款", "应收账款", "应收账款-客户A",
         0, 850, "美元", 110, "客户A"),
        # 付款：贷方原币仍是正数，方向只能看银行行本币在哪边。
        ("记-USD-0002", "2025-01-08", "付货款", "银行存款", usd_account,
         0, 700, "美元", 100, ""),
        ("记-USD-0002", "2025-01-08", "付货款", "应付账款", "应付账款-供应商B",
         850, 0, "美元", 110, "供应商B"),
        # 原币空白：回退本币，仍进同科目同池；本币 12.34 在美元流水里没有对应。
        ("记-USD-0003", "2025-01-12", "汇兑结转", "银行存款", usd_account,
         12.34, 0, "美元", "", ""),
        # 原币有值但本币两边都为零：明确告警，不猜方向、不制造成 0 元分录。
        ("记-USD-BAD", "2025-01-20", "方向异常", "银行存款", usd_account,
         0, 0, "美元", 50, ""),
    ], columns=single_cols).to_excel(usd_journal, index=False)
    bank_cols_usd = ["交易日期", "交易方", "收入金额", "支出金额", "摘要",
                     "流水号", "账号", "币种"]
    pd.DataFrame([
        ("2025-01-03", "客户A", 100, 0, "收货款", "USN001", "744558071851", "USD"),
        ("2025-01-08", "供应商B", 0, 100, "付货款", "USN002", "744558071851", "USD"),
    ], columns=bank_cols_usd).to_excel(usd_bank, index=False)

    _, usd_job = make_chain(usd_journal, usd_bank, tmp / "jobs_usd_single")
    act = run_to_stop(usd_job)
    check(act["status"] == "done", f"单列原币场景应跑完（只剩一边不是待办）：{act['status']} {act.get('error')}")
    usd_read = usd_job.stage_facts("read")
    usd_match = usd_job.stage_facts("match")
    usd_export = usd_job.stage_facts("export")
    mapping_usd = usd_read.get("mapping") or {}
    check(mapping_usd.get("amount_orig") == "原币金额", f"单列原币列没认到：{mapping_usd}")
    for label, facts in (("read", usd_read), ("match", usd_match), ("export", usd_export)):
        alignment = facts.get("amount_alignment") or {}
        check(alignment.get("bank_rows") == 4
              and alignment.get("original_rows") == 2
              and alignment.get("fallback_rows") == 1
              and alignment.get("unaligned_rows") == 1
              and alignment.get("original_by_currency") == {"美元": 2},
              f"{label} 阶段对齐统计不对：{alignment}")
    check(usd_read.get("alignment_warnings") and "无法对齐" in usd_read["alignment_warnings"][0]
          and "记-USD-BAD" in usd_read["alignment_warnings"][0],
          f"无法定向的原币行没有点名报出来：{usd_read.get('alignment_warnings')}")
    check(any("无法对齐" in line for line in usd_read.get("warnings") or []),
          f"read 的 warnings 没收进对齐异常：{usd_read.get('warnings')}")
    check(any("无法对齐" in line for line in usd_match.get("warnings") or [])
          and usd_match.get("matched_pairs") == 2 and usd_match.get("unmatched_gl") == 1
          and usd_match.get("unmatched_bank") == 0,
          f"USD 匹配统计不对或 match 未报异常：{usd_match}")
    check(any("无法对齐" in line for line in usd_export.get("warnings") or [])
          and any("按原币核对 2 条" in line and "本币回退 1 条" in line
                  and "无法对齐 1 条" in line for line in usd_export.get("summary") or []),
          f"导出摘要/警告没体现原币、回退、未对齐：{usd_export.get('summary')} {usd_export.get('warnings')}")

    usd_sheets = read_book(usd_job.outputs()["result"])
    usd_matched = usd_sheets["核对结果"]
    check(len(usd_matched) == 2, f"USD 应配上两笔（收入、支出各一）：{usd_matched.to_dict('records')}")
    if len(usd_matched) == 2:
        check(all(abs(float(value) - 100) < 0.005 for value in usd_matched["GL金额"]),
              f"核对结果 GL金额应取原币 100，不是本币 700 或对方金额：{usd_matched['GL金额'].tolist()}")
        check(usd_matched["GL币种"].tolist() == ["美元", "美元"]
              and usd_matched["GL金额来源"].tolist() == ["原币", "原币"],
              f"核对结果的原币币种/来源不对：{usd_matched[['GL币种', 'GL金额来源']].to_dict('records')}")
        check(usd_matched["Bank币种"].tolist() == ["USD", "USD"]
              and all(abs(float(value)) < 0.005 for value in usd_matched["差额"]),
              f"应同额 USD100、差额 0：{usd_matched[['Bank币种', '差额']].to_dict('records')}")
        check(set(usd_matched["匹配方式"]) == {"一对一"},
              f"原币应走普通一对一，不是被拆分或聚合：{usd_matched['匹配方式'].tolist()}")
        check(set(usd_matched["GL客商"]) == {"客户A", "供应商B"},
              f"原币行应只从同凭证非银行行带客商：{usd_matched['GL客商'].tolist()}")

    usd_unsettled = usd_sheets["未达账项"]
    check(len(usd_unsettled) == 1, f"只有一条原币回退的序时账未匹配：{usd_unsettled.to_dict('records')}")
    if len(usd_unsettled) == 1:
        fallback_row = usd_unsettled.iloc[0]
        check("未达-序时账" in str(fallback_row["类型"])
              and abs(float(fallback_row["收入金额"]) - 12.34) < 0.005
              and str(fallback_row["币种"]) == "本币"
              and str(fallback_row["金额来源"]) == "本币回退",
              f"回退行未达的币种/来源/金额不对：{fallback_row.to_dict()}")

    usd_monthly = usd_sheets["月度差异"]
    check("币种" in usd_monthly.columns and len(usd_monthly) == 3,
          f"USD 月度差异应按币种拆开：{usd_monthly.to_dict('records')}")
    if len(usd_monthly) == 3 and "币种" in usd_monthly.columns:
        usd_in = usd_monthly[(usd_monthly["月"] == "2025-01")
                             & (usd_monthly["收支"] == "收入")
                             & (usd_monthly["币种"] == "美元")]
        usd_out = usd_monthly[(usd_monthly["月"] == "2025-01")
                              & (usd_monthly["收支"] == "支出")
                              & (usd_monthly["币种"] == "美元")]
        local_in = usd_monthly[(usd_monthly["月"] == "2025-01")
                               & (usd_monthly["收支"] == "收入")
                               & (usd_monthly["币种"] == "本币")]
        check(len(usd_in) == 1 and abs(float(usd_in.iloc[0]["序时账金额"]) - 100) < 0.005
              and abs(float(usd_in.iloc[0]["银行流水金额"]) - 100) < 0.005
              and abs(float(usd_in.iloc[0]["差异"])) < 0.005
              and int(usd_in.iloc[0]["匹配笔数"]) == 1,
              f"美元收入组不该混入本币回退 12.34：{usd_in.to_dict('records')}")
        check(len(usd_out) == 1 and abs(float(usd_out.iloc[0]["序时账金额"]) - 100) < 0.005
              and abs(float(usd_out.iloc[0]["差异"])) < 0.005,
              f"美元支出组差异不对：{usd_out.to_dict('records')}")
        check(len(local_in) == 1 and abs(float(local_in.iloc[0]["序时账金额"]) - 12.34) < 0.005
              and abs(float(local_in.iloc[0]["银行流水金额"])) < 0.005
              and abs(float(local_in.iloc[0]["差异"]) - 12.34) < 0.005,
              f"本币回退应单列本币组：{local_in.to_dict('records')}")

    print("\n=== ⑭ 双列原币：借/贷各取原币列，USD100 收付都配上 ===")
    dual_dir = tmp / "usd_dual"
    dual_dir.mkdir(parents=True, exist_ok=True)
    dual_journal = dual_dir / "序时账.xlsx"
    dual_bank = dual_dir / "美元流水.xlsx"
    dual_cols = ["凭证号", "记账日期", "摘要", "一级科目", "明细科目",
                 "借方金额", "贷方金额", "币种", "原币借方", "原币贷方", "供应商"]
    pd.DataFrame([
        ("记-D-0001", "2025-01-03", "收美元", "银行存款", usd_account,
         700, 0, "美元", 100, 0, ""),
        ("记-D-0002", "2025-01-08", "付美元", "银行存款", usd_account,
         0, 900, "美元", 0, 100, ""),
    ], columns=dual_cols).to_excel(dual_journal, index=False)
    pd.DataFrame([
        ("2025-01-03", "境外客户", 100, 0, "收美元", "UDN001", "744558071851", "USD"),
        ("2025-01-08", "境外供应商", 0, 100, "付美元", "UDN002", "744558071851", "USD"),
    ], columns=bank_cols_usd).to_excel(dual_bank, index=False)
    _, dual_job = make_chain(dual_journal, dual_bank, tmp / "jobs_usd_dual")
    act = run_to_stop(dual_job)
    check(act["status"] == "done", f"双列原币场景应跑完：{act['status']} {act.get('error')}")
    dual_read = dual_job.stage_facts("read")
    dual_match = dual_job.stage_facts("match")
    mapping_dual = dual_read.get("mapping") or {}
    check(mapping_dual.get("debit_orig") == "原币借方"
          and mapping_dual.get("credit_orig") == "原币贷方"
          and mapping_dual.get("debit") == "借方金额"
          and mapping_dual.get("credit") == "贷方金额",
          f"双列原币映射串列了：{mapping_dual}")
    dual_align = dual_match.get("amount_alignment") or {}
    check(dual_align.get("original_rows") == 2 and dual_align.get("fallback_rows") == 0
          and dual_align.get("unaligned_rows") == 0,
          f"双列原币对齐统计不对：{dual_align}")
    check(dual_match.get("matched_pairs") == 2 and dual_match.get("unmatched_gl") == 0
          and dual_match.get("unmatched_bank") == 0,
          f"双列原币 USD100 收付应全配上：{dual_match}")
    dual_sheets = read_book(dual_job.outputs()["result"])
    dual_matched = dual_sheets["核对结果"]
    check(len(dual_matched) == 2 and set(dual_matched["Bank收支"]) == {"收入", "支出"},
          f"双列原币应一收一付：{dual_matched[['Bank收支', '差额']].to_dict('records')}")
    if len(dual_matched) == 2:
        check(all(abs(float(value) - 100) < 0.005 for value in dual_matched["GL金额"])
              and all(abs(float(value)) < 0.005 for value in dual_matched["差额"])
              and dual_matched["GL金额来源"].tolist() == ["原币", "原币"]
              and dual_matched["GL币种"].tolist() == ["美元", "美元"],
              f"双列原币导出金额/来源/差额不对：{dual_matched[['GL金额', 'GL币种', 'GL金额来源', '差额']].to_dict('records')}")
    dual_monthly = dual_sheets["月度差异"]
    check(len(dual_monthly) == 2 and dual_monthly["币种"].tolist() == ["美元", "美元"]
          and all(abs(float(value)) < 0.005 for value in dual_monthly["差异"]),
          f"双列原币月度差异应全是美元且为 0：{dual_monthly.to_dict('records')}")

    print("\n" + "=" * 70)
    if fails:
        print(f"❌ {len(fails)} 项失败：")
        for item in fails:
            print(f"   - {item}")
        return 1
    print("✅ 银行流水匹配全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
