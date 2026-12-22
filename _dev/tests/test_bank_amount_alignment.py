# -*- coding: utf-8 -*-
"""银行核对的原币对齐与对方科目分群（不依赖模型 / Excel）。

钉住四件事：
    1. 单列原币按本币借/贷定方向，双列原币按原币自己的列取值；空白/零回退。
    2. 原币符号、精度、来源、币种、原始行号不被改写；无法定向的行明确记异常。
    3. 原币群一行对一行原始银行行、只带客商；本币群照常拆分，混合凭证不串群。
    4. 引擎真的拿原币金额去配原币流水，而不是拿本币或对方科目金额。
"""
from __future__ import annotations

import sys
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from features.bank_match.matcher.core.amount_alignment import (  # noqa: E402
    BASIS_LOCAL_FALLBACK,
    BASIS_ORIGINAL,
    BASIS_UNALIGNED,
    CURRENCY_LOCAL,
    align_bank_amounts,
)
from features.bank_match.matcher.core.counterparty import (  # noqa: E402
    transform_journal_df,
    transform_journal_with_parents,
)
from features.bank_match.matcher.core.matcher import ReconciliationEngine  # noqa: E402

fails = []


def check(condition, message):
    if not condition:
        fails.append(message)


def row(level1="银行存款", *, debit=0, credit=0, orig=None, orig_debit=None,
        orig_credit=None, currency="USD", voucher="V1", detail="银行存款-美元户",
        party="", date="2025-01-10", abstract="测试", **extra):
    base = {
        "entry_date": date, "voucher_no": voucher, "abstract": abstract,
        "level1_account": level1, "detail_account": detail,
        "debit": debit, "credit": credit, "customer_name": party,
        "currency": currency,
    }
    if orig is not None or "amount_orig" in extra:
        base["amount_orig"] = orig
    if orig_debit is not None or orig_credit is not None or any(
            key in extra for key in ("debit_orig", "credit_orig")):
        base["debit_orig"] = orig_debit
        base["credit_orig"] = orig_credit
    base.update(extra)
    return base


def make_frame(rows, *, single=False, dual=False):
    columns = ["entry_date", "voucher_no", "abstract", "level1_account",
               "detail_account", "debit", "credit", "customer_name"]
    if any("currency" in item for item in rows):
        columns.append("currency")
    if single:
        columns.append("amount_orig")
    if dual:
        columns.extend(["debit_orig", "credit_orig"])
    return pd.DataFrame([{key: item.get(key) for key in columns} for item in rows],
                        columns=columns)


def check_alignment():
    print("=== ① 只有本币：原值直通，归本币群 ===")
    frame = make_frame([row(debit=700, currency=""), row(debit=0, credit=60, currency="")])
    out, stats = align_bank_amounts(frame)
    check(out["match_debit"].tolist() == [700.0, 0.0], f"本币核对借方不对：{out}")
    check(out["match_credit"].tolist() == [0.0, 60.0], f"本币核对贷方不对：{out}")
    check(out["amount_basis"].tolist() == [BASIS_LOCAL_FALLBACK] * 2,
          f"本币行应归本币群：{out['amount_basis'].tolist()}")
    check(out["match_currency"].tolist() == [CURRENCY_LOCAL] * 2,
          f"本币行的核对单位应标本币：{out['match_currency'].tolist()}")
    check(out["debit"].tolist() == [700, 0] and out["credit"].tolist() == [0, 60],
          "对齐不该改写原始本币借/贷列")
    check(stats["bank_rows"] == 2 and stats["original_rows"] == 0
          and stats["fallback_rows"] == 2 and stats["unaligned_rows"] == 0,
          f"本币统计不对：{stats}")

    print("=== ② 单列原币：方向只看原始本币借/贷，不正负猜方向 ===")
    single = make_frame([
        row(debit=700, orig=100, currency="美元"),                    # 借方行
        row(credit=700, orig=100, currency="美元"),                   # 贷方行（原币仍正）
        row(debit=700, orig=0, currency="美元"),                      # 原币零 → 本币
        row(credit=700, orig=None, currency="美元"),                  # 原币空 → 本币
        row(debit=700, orig="1,000.50", currency="美元"),              # 千分位可解析，不四舍五入
        row(debit=700, orig=-25, currency="美元"),                    # 原始负号保留
        row(debit=50, orig=10, currency=""),                         # 没写币种，不伪造币种
        row(level1="应收账款", credit=700, orig=999, currency="美元"),  # 非银行行不参与对齐
    ], single=True)
    out, stats = align_bank_amounts(single)
    b = out.iloc[:7]
    check(b["amount_basis"].tolist() == [BASIS_ORIGINAL] * 2 + [BASIS_LOCAL_FALLBACK] * 2
          + [BASIS_ORIGINAL] * 3,
          f"单列原币来源判错：{b['amount_basis'].tolist()}")
    check(out.at[0, "match_debit"] == 100 and out.at[0, "match_credit"] == 0,
          f"借方行原币落位错：{out.iloc[0].to_dict()}")
    check(out.at[1, "match_debit"] == 0 and out.at[1, "match_credit"] == 100,
          f"贷方行不能按原币正号猜成借方：{out.iloc[1].to_dict()}")
    check(out.at[2, "match_debit"] == 700 and out.at[3, "match_credit"] == 700
          and out.at[2, "match_currency"] == CURRENCY_LOCAL
          and out.at[3, "match_currency"] == CURRENCY_LOCAL,
          "原币为 0/空应回退本币")
    check(out.at[4, "match_debit"] == 1000.5, f"原币精度或千分位解析错：{out.at[4, 'match_debit']}")
    check(out.at[5, "match_debit"] == -25, "原始原币负号被改掉了")
    check(out.at[6, "match_currency"] == "原币", "原币币种空白时应明确标原币，不能编一个币种")
    check(out.at[7, "amount_basis"] == "" and out.at[7, "match_credit"] == 700,
          f"非银行行不该被原币改写：{out.iloc[7].to_dict()}")
    check(stats["bank_rows"] == 7 and stats["original_rows"] == 5
          and stats["fallback_rows"] == 2
          and stats["original_by_currency"] == {"美元": 4, "原币": 1},
          f"单列原币统计不对：{stats}")

    print("=== ③ 单列原币无法定向：不猜方向，逐行报异常 ===")
    broken = make_frame([
        row(debit=0, credit=0, orig=50, currency="美元", voucher="V-EMPTY"),
        row(debit=100, credit=100, orig=60, currency="美元", voucher="V-BOTH"),
        row(debit=700, orig=70, currency="美元", voucher="V-OK"),
        row(level1="应收账款", debit=0, credit=0, orig=80, currency="美元"),
    ], single=True)
    out, stats = align_bank_amounts(broken)
    check(out["amount_basis"].tolist()[:3] == [BASIS_UNALIGNED, BASIS_UNALIGNED, BASIS_ORIGINAL],
          f"无法定向的来源标记不对：{out['amount_basis'].tolist()}")
    check(out["match_debit"].tolist()[:2] == [0.0, 0.0]
          and out["match_credit"].tolist()[:2] == [0.0, 0.0],
          "无法定向的行不能猜一个金额或方向")
    issues = stats["issues"]
    check(stats["unaligned_rows"] == 2 and len(issues) == 2,
          f"无法定向应记两条异常：{stats}")
    check([item["voucher_no"] for item in issues] == ["V-EMPTY", "V-BOTH"]
          and [item["source_idx"] for item in issues] == [0, 1]
          and "均为空或零" in issues[0]["reason"] and "同时有值" in issues[1]["reason"],
          f"异常缺行号/凭证/原因：{issues}")
    check(stats["original_rows"] == 1 and stats["fallback_rows"] == 0,
          f"其他正常行不该被异常连累：{stats}")

    print("=== ④ 双列原币：原币自己的借/贷列决定方向和金额 ===")
    dual = make_frame([
        row(debit=700, orig_debit=100, orig_credit=0, currency="美元"),
        row(credit=700, orig_debit=None, orig_credit="100.50", currency="美元"),
        row(debit=700, orig_debit=0, orig_credit=pd.NA, currency="美元"),
        row(credit=700, orig_debit=None, orig_credit=None, currency="美元"),
        row(credit=700, orig_debit=100, orig_credit=5, currency="美元"),
        row(level1="应付账款", debit=700, orig_debit=888, orig_credit=0, currency="美元"),
    ], dual=True)
    out, stats = align_bank_amounts(dual)
    check(out["amount_basis"].tolist()[:5] == [BASIS_ORIGINAL] * 2
          + [BASIS_LOCAL_FALLBACK] * 2 + [BASIS_ORIGINAL],
          f"双列原币来源判错：{out['amount_basis'].tolist()}")
    check((out.at[0, "match_debit"], out.at[0, "match_credit"]) == (100, 0),
          f"双列原币借方不对：{out.iloc[0].to_dict()}")
    check((out.at[1, "match_debit"], out.at[1, "match_credit"]) == (0, 100.5),
          f"双列原币贷方不对：{out.iloc[1].to_dict()}")
    check((out.at[2, "match_debit"], out.at[2, "match_credit"]) == (700, 0)
          and out.at[2, "match_currency"] == CURRENCY_LOCAL
          and (out.at[3, "match_debit"], out.at[3, "match_credit"]) == (0, 700),
          "双列原币两侧都空/零应回退本币借/贷")
    check((out.at[4, "match_debit"], out.at[4, "match_credit"]) == (100, 5),
          "双列原币同时有值应原样保留两边，不擅自相减或取绝对值")
    check(out.at[5, "amount_basis"] == "" and out.at[5, "match_debit"] == 700,
          "双列结构下非银行行也不参与对齐")
    check(stats["bank_rows"] == 5 and stats["original_rows"] == 3
          and stats["fallback_rows"] == 2 and stats["unaligned_rows"] == 0,
          f"双列原币统计不对：{stats}")

    print("=== ⑤ 列形不明确：单列与双列同时出现直接拒绝 ===")
    conflict = make_frame([row(debit=700, orig=100, currency="美元")], single=True)
    conflict["debit_orig"] = 100.0
    try:
        align_bank_amounts(conflict)
    except ValueError as exc:
        check("单列" in str(exc) and "双列" in str(exc), f"列形冲突的报错不清楚：{exc}")
    else:
        check(False, "单列与双列原币同时存在时不该悄悄挑一套")

    print("=== ⑥ 来源列：原始 index、非零小数、零元行都能追溯 ===")
    sparse = make_frame([row(debit=1.2345, orig=0, currency="美元"),
                         row(debit=0, credit=0, orig=None, currency="美元")], single=True)
    sparse.index = [17, 29]
    out, stats = align_bank_amounts(sparse)
    check(out["source_idx"].tolist() == [17, 29], f"原始行号丢了：{out['source_idx'].tolist()}")
    check(out.at[17, "match_debit"] == 1.2345 and out.at[17, "match_currency"] == CURRENCY_LOCAL,
          "回退行不该按参考汇率改写或舍入本币金额")
    check(out.at[29, "amount_basis"] == BASIS_LOCAL_FALLBACK
          and out.at[29, "match_debit"] == 0 and out.at[29, "match_credit"] == 0,
          "零元本币行应留在本币群且不伪造原币")


def check_grouping():
    print("=== ⑦ 纯本币拆分回归：应付 A 100 / B 150，银行 250 仍拆两行 ===")
    local_rows = [
        row(debit=0, credit=250, currency="", voucher="V1", party="", detail="银行存款-建行"),
        row(level1="应付账款", debit=100, credit=0, orig=None, currency="", voucher="V1",
            detail="应付账款-A", party="A"),
        row(level1="应付账款", debit=150, credit=0, orig=None, currency="", voucher="V1",
            detail="应付账款-B", party="B"),
    ]
    raw = make_frame(local_rows[:1] + [{k: v for k, v in item.items() if k != "amount_orig"}
                                        for item in local_rows[1:]])
    out, stats = transform_journal_df(raw)
    check(len(out) == 2, f"纯本币应拆成两行：{out.to_dict('records')}")
    check(out["credit"].astype(float).tolist() == [100.0, 150.0]
          and out["customer_name"].tolist() == ["A", "B"],
          f"纯本币拆分金额/客商变了：{out[['credit', 'customer_name']].to_dict('records')}")
    check(out["amount_basis"].tolist() == [BASIS_LOCAL_FALLBACK] * 2
          and out["currency"].tolist() == [CURRENCY_LOCAL] * 2,
          "纯本币拆分应全部归本币群")
    check(out["source_idx"].tolist() == [0, 0],
          f"拆出来的多行应共享原始银行行来源：{out['source_idx'].tolist()}")
    check(stats["simple_count"] == 1 and stats["amount_alignment"]["fallback_rows"] == 1,
          f"纯本币对方分析统计不对：{stats}")

    print("=== ⑧ 同一例子银行行带原币 50：只产出一条原币 50，带 A、B 两个客商 ===")
    orig_rows = [dict(local_rows[0], amount_orig=50, currency="USD"),
                 local_rows[1], local_rows[2]]
    out, stats = transform_journal_df(make_frame(orig_rows, single=True))
    check(len(out) == 1, f"原币行不能按对方金额拆分：{out.to_dict('records')}")
    one = out.iloc[0]
    check(float(one["debit"]) == 0 and float(one["credit"]) == 50,
          f"原币 50 没原样保留：{one.to_dict()}")
    check(one["customer_name"] == "A，B", f"原币行应带同凭证非银行行的客商并集：{one['customer_name']!r}")
    check(one["amount_basis"] == BASIS_ORIGINAL and one["currency"] == "USD",
          f"原币来源/币种标错：{one[['amount_basis', 'currency']].to_dict()}")
    check(int(one["source_idx"]) == 0, f"原币行没保留原始序号：{one['source_idx']}")
    check(stats["simple_count"] == 0 and stats["complex_count"] == 0
          and stats["amount_alignment"]["original_rows"] == 1,
          f"原币群不该走本币拆分统计：{stats}")

    print("=== ⑨ 原币行的对方只有本币且为负（结息情形）：银行原币不被覆盖 ===")
    interest = make_frame([
        row(debit=95.85, orig=13.36, currency="美元", voucher="记-1101", detail="银行存款-待核查"),
        row(level1="财务费用", debit=-95.85, credit=0, currency="美元",
            voucher="记-1101", detail="财务费用-手续费", party="银行结息"),
    ], single=True)
    out, _stats = transform_journal_df(interest)
    check(len(out) == 1 and float(out.iloc[0]["debit"]) == 13.36
          and float(out.iloc[0]["credit"]) == 0,
          f"对方的本币负数改写了银行原币：{out.to_dict('records')}")
    check(out.iloc[0]["currency"] == "美元" and out.iloc[0]["amount_basis"] == BASIS_ORIGINAL
          and out.iloc[0]["customer_name"] == "银行结息",
          f"结息原币来源或客商线索不对：{out.iloc[0].to_dict()}")

    print("=== ⑩ 原币空白回退：归本币群照旧拆，核对单位标本币 ===")
    fallback_rows = [
        row(debit=700, orig=None, currency="美元", voucher="VF", detail="银行存款-待核查"),
        row(level1="财务费用", credit=300, currency="美元", voucher="VF",
            detail="财务费用-甲", party="甲银行"),
        row(level1="财务费用", credit=400, currency="美元", voucher="VF",
            detail="财务费用-乙", party="乙银行"),
    ]
    out, stats = transform_journal_df(make_frame(fallback_rows, single=True))
    check(len(out) == 2 and out["debit"].astype(float).tolist() == [300.0, 400.0]
          and out["customer_name"].tolist() == ["甲银行", "乙银行"],
          f"原币空白的本币回退行应照旧拆：{out[['debit', 'customer_name']].to_dict('records')}")
    check(out["amount_basis"].tolist() == [BASIS_LOCAL_FALLBACK] * 2
          and out["currency"].tolist() == [CURRENCY_LOCAL] * 2
          and out["source_idx"].tolist() == [0, 0],
          f"回退行来源/币种/原始行号不对：{out[['amount_basis', 'currency', 'source_idx']].to_dict('records')}")
    check(stats["simple_count"] == 1 and stats["amount_alignment"]["fallback_rows"] == 1,
          f"回退行应按原逻辑统计：{stats}")

    print("=== ⑪ 混合凭证：按银行行分群，原币一条 + 本币照旧拆，互不当模板 ===")
    mixed = make_frame([
        row(debit=700, orig=125, currency="美元", voucher="VM", detail="银行存款-外币户"),
        row(debit=350, orig=None, currency="美元", voucher="VM", detail="银行存款-外币户"),
        row(level1="应收账款", debit=200, currency="美元", voucher="VM",
            detail="应收账款-A", party="A"),
        row(level1="应收账款", debit=150, currency="美元", voucher="VM",
            detail="应收账款-B", party="B"),
    ], single=True)
    out, stats = transform_journal_df(mixed)
    orig = out[out["amount_basis"] == BASIS_ORIGINAL]
    local = out[out["amount_basis"] == BASIS_LOCAL_FALLBACK]
    check(len(orig) == 1 and int(orig.iloc[0]["source_idx"]) == 0
          and float(orig.iloc[0]["debit"]) == 125 and float(orig.iloc[0]["credit"]) == 0
          and orig.iloc[0]["currency"] == "美元" and orig.iloc[0]["customer_name"] == "A，B",
          f"混合凭证原币群不对：{orig.to_dict('records')}")
    check(len(local) == 2 and local["source_idx"].tolist() == [1, 1]
          and local["debit"].astype(float).tolist() == [200.0, 150.0]
          and local["customer_name"].tolist() == ["A", "B"]
          and local["currency"].tolist() == [CURRENCY_LOCAL] * 2,
          f"本币群被原币行干扰了：{local[['source_idx', 'debit', 'customer_name', 'currency']].to_dict('records')}")
    check(stats["simple_count"] == 1 and stats["amount_alignment"]["original_rows"] == 1
          and stats["amount_alignment"]["fallback_rows"] == 1,
          f"混合凭证分群统计不对：{stats}")
    check(int(out.iloc[0]["source_idx"]) == 0 and out["source_idx"].tolist() == [0, 1, 1],
          f"两群汇回后应按原始银行行顺序：{out['source_idx'].tolist()}")
    check(len(out) == 3 and out.loc[out["amount_basis"] == BASIS_ORIGINAL, "source_idx"].nunique() == 1,
          "原币行必须恰好出现一次，本币行只有自己那群参与拆分")

    print("=== ⑫ 同凭证只有原币银行行（多个外币户互转）：各保留一条，不丢不重 ===")
    transfer = make_frame([
        row(debit=100, orig=100, currency="美元", voucher="VT", detail="银行存款-外币A"),
        row(credit=40, orig=40, currency="欧元", voucher="VT", detail="银行存款-外币B"),
    ], single=True)
    out, stats = transform_journal_df(transfer)
    check(len(out) == 2 and out["source_idx"].tolist() == [0, 1],
          f"没有非银行对方行时原币行应一对一保留：{out.to_dict('records')}")
    check(out["debit"].astype(float).tolist() == [100.0, 0.0]
          and out["credit"].astype(float).tolist() == [0.0, 40.0]
          and out["currency"].tolist() == ["美元", "欧元"]
          and out["customer_name"].fillna("").tolist() == ["", ""],
          f"多原币户互转的金额/单位/空客商不对：{out.to_dict('records')}")
    check(stats["amount_alignment"]["original_rows"] == 2
          and stats["amount_alignment"]["fallback_rows"] == 0,
          f"互转分群统计不对：{stats}")

    print("=== ⑬ 双列原币分群：银行贷方用原币贷方，空白回退不拆原币 ===")
    dual_rows = [
        row(credit=700, orig_debit=0, orig_credit=100, currency="美元",
            voucher="VD1", detail="银行存款-美元户"),
        row(level1="应付账款", debit=200, currency="美元", voucher="VD1",
            detail="应付账款-A", party="A"),
        row(level1="应付账款", debit=500, currency="美元", voucher="VD1",
            detail="应付账款-B", party="B"),
    ]
    out, stats = transform_journal_df(make_frame(dual_rows, dual=True))
    check(len(out) == 1 and float(out.iloc[0]["credit"]) == 100
          and float(out.iloc[0]["debit"]) == 0 and out.iloc[0]["amount_basis"] == BASIS_ORIGINAL,
          f"双列原币贷方被拆分或用成本币：{out.to_dict('records')}")
    check(out.iloc[0]["customer_name"] == "A，B" and out.iloc[0]["currency"] == "美元",
          f"双列原币客商/币种不对：{out.iloc[0].to_dict()}")
    check(stats["simple_count"] == 0 and stats["amount_alignment"]["original_rows"] == 1,
          f"双列原币不该走本币拆分：{stats}")

    print("=== ⑭ 无法定向的银行行不进入任何一群，不制造 0 元假分录 ===")
    bad = make_frame([
        row(debit=0, credit=0, orig=50, currency="美元", voucher="VB", detail="银行存款-美元户"),
        row(level1="应收账款", credit=700, currency="美元", voucher="VB",
            detail="应收账款-A", party="A"),
    ], single=True)
    out, stats = transform_journal_df(bad)
    check(len(out) == 0, f"无法定向的原币行被当成本币模板产出了假分录：{out.to_dict('records')}")
    check(stats["amount_alignment"]["unaligned_rows"] == 1
          and len(stats["amount_alignment"]["issues"]) == 1,
          f"未对齐行必须留在异常清单：{stats}")

    print("=== ⑭-补 对方只有红字负数：纯本币沿用原路径，混合凭证不让本币行被抹零 ===")
    red_local = make_frame([
        row(debit=1459220, credit=0, currency="", voucher="VL-1248", detail="银行存款-基本户"),
        row(level1="财务费用", debit=-21640, credit=0, currency="", voucher="VL-1248",
            detail="财务费用-汇兑损失"),
    ])
    out, stats = transform_journal_df(red_local)
    # 纯本币账（含纯回退）不走新的分群保护：简单模板的既有输出原样保留。
    check(len(out) == 1 and float(out.iloc[0]["debit"]) == 0
          and float(out.iloc[0]["credit"]) == 0 and out.iloc[0]["amount_basis"] == BASIS_LOCAL_FALLBACK,
          f"纯本币路径的原输出被改动了：{out.to_dict('records')}")
    check(stats["simple_count"] == 1 and stats["complex_count"] == 0,
          f"纯本币凭证仍应计入原简单模板分支：{stats}")

    mixed_fx = make_frame([
        row(debit=1459220, credit=0, orig=0, currency="", voucher="VM-FX", detail="银行存款-基本户"),
        row(level1="财务费用", debit=-21640, credit=0, currency="", voucher="VM-FX",
            detail="财务费用-汇兑损失"),
        row(debit=0, credit=1437580, orig=200000, currency="美元", voucher="VM-FX",
            detail="银行存款-美元户"),
    ], single=True)
    out, stats = transform_journal_df(mixed_fx)
    local = out[out["amount_basis"] == BASIS_LOCAL_FALLBACK]
    orig = out[out["amount_basis"] == BASIS_ORIGINAL]
    check(len(local) == 1 and float(local.iloc[0]["debit"]) == 1459220
          and float(local.iloc[0]["credit"]) == 0 and int(local.iloc[0]["source_idx"]) == 0
          and local.iloc[0]["currency"] == CURRENCY_LOCAL,
          f"结汇混合凭证的本币基本户被原币户挤出后金额丢失：{local.to_dict('records')}")
    check(len(orig) == 1 and float(orig.iloc[0]["debit"]) == 0
          and float(orig.iloc[0]["credit"]) == 200000 and int(orig.iloc[0]["source_idx"]) == 2
          and orig.iloc[0]["currency"] == "美元",
          f"结汇混合凭证的原币美元户金额/方向不对：{orig.to_dict('records')}")
    check(len(out) == 2 and out["source_idx"].astype(int).tolist() == [0, 2]
          and stats["complex_count"] == 1 and stats["simple_count"] == 0,
          f"同一结汇凭证应保留本币、原币两条银行行：{out[['source_idx', 'debit', 'credit', 'amount_basis']].to_dict('records')} {stats}")


def check_engine():
    print("=== ⑮ 引擎真拿原币配原币流水：本币 700 / 原币 100 对流水 100 ===")
    raw = make_frame([row(debit=700, orig=100, currency="美元", voucher="V-USD")], single=True)
    matcher = ReconciliationEngine(raw)
    bank = pd.DataFrame([{
        "tx_date": "2025-01-10", "counter_party": "境外客户", "income": 100.0, "expense": 0.0,
        "abstract": "货款", "serial_no": "USD-1",
    }])
    result = matcher.match_account("银行存款-美元户", bank)
    check(len(result.matches) == 1 and not result.unmatched_gl and not result.unmatched_bank,
          f"原币 100 没配上原币流水 100：{result.matches} / {result.unmatched_gl} / {result.unmatched_bank}")
    if result.matches:
        group = result.matches[0]
        gl, method = group.gl[0], group.method
        check(abs(gl.amount - 100.0) < 1e-9 and method == "csr_1v1",
              f"匹配用的不是原币金额：amount={gl.amount} method={method}")
        check(gl.currency == "美元" and gl.amount_basis == BASIS_ORIGINAL and gl.source_idx == 0,
              f"领域条目没带对来源：{gl}")
    stats = matcher.counterparty_stats["amount_alignment"]
    check(stats["original_rows"] == 1 and stats["fallback_rows"] == 0,
          f"引擎内对齐统计不对：{stats}")

    print("=== ⑯ 双列原币端到端：贷方原币 100 对支出流水 100，不能用本币 700 ===")
    dual_raw = make_frame([
        row(credit=700, orig_debit=0, orig_credit=100, currency="美元", voucher="V-DUAL"),
    ], dual=True)
    dual_matcher = ReconciliationEngine(dual_raw)
    expense = pd.DataFrame([{
        "tx_date": "2025-01-10", "counter_party": "境外供应商", "income": 0.0, "expense": 100.0,
        "abstract": "付款", "serial_no": "USD-2",
    }])
    result = dual_matcher.match_account("银行存款-美元户", expense)
    check(len(result.matches) == 1 and not result.unmatched_gl and not result.unmatched_bank,
          f"双列原币贷方 100 没配上支出流水 100：{result.matches}")
    if result.matches:
        gl = result.matches[0].gl[0]
        check(abs(gl.amount + 100.0) < 1e-9 and gl.currency == "美元"
              and gl.amount_basis == BASIS_ORIGINAL,
              f"双列原币贷方核对金额/方向不对：{gl.amount} {gl.currency} {gl.amount_basis}")

    print("=== ⑰ 回退行仍进同池：原币为空按本币 88 对同方向流水 88，来源仍可辨 ===")
    fallback_raw = make_frame([row(debit=700, orig=None, currency="美元", voucher="V-FB")], single=True)
    fb_matcher = ReconciliationEngine(fallback_raw)
    result = fb_matcher.match_account("银行存款-美元户", pd.DataFrame([{
        "tx_date": "2025-01-10", "counter_party": "汇兑", "income": 700.0, "expense": 0.0,
        "abstract": "回退", "serial_no": "FB-1",
    }]))
    check(len(result.matches) == 1, f"回退行应照旧参与本币金额匹配：{result.matches}")
    if result.matches:
        gl = result.matches[0].gl[0]
        check(abs(gl.amount - 700.0) < 1e-9 and gl.amount_basis == BASIS_LOCAL_FALLBACK
              and gl.currency == CURRENCY_LOCAL,
              f"回退行的核对金额/来源不对：{gl}")


def check_parent_view():
    print("=== ⑱ 父行整体与分摊明细同时保留，由引擎按银行实际选取 ===")
    local_rows = [
        row(debit=0, credit=1459220, currency="", voucher="V-P", detail="银行存款-基本户"),
        row(level1="管理费用", debit=1000000, credit=0, orig=None, currency="",
            voucher="V-P", detail="管理费用-A", party="A"),
        row(level1="管理费用", debit=459220, credit=0, orig=None, currency="",
            voucher="V-P", detail="管理费用-B", party="B"),
    ]
    raw = make_frame(local_rows[:1] + [
        {key: value for key, value in item.items() if key != "amount_orig"}
        for item in local_rows[1:]
    ])
    children, parents, stats = transform_journal_with_parents(raw)
    check(len(children) == 2 and children["credit"].astype(float).tolist() == [1000000.0, 459220.0]
          and children["source_idx"].astype(int).tolist() == [0, 0],
          f"分摊明细输出不能改变：{children.to_dict('records')}")
    check(len(parents) == 1 and float(parents.iloc[0]["credit"]) == 1459220.0
          and parents.iloc[0]["customer_name"] == "A，B"
          and parents.iloc[0]["allocation_view"] == "parent"
          and stats.get("parent_view_rows") == 1,
          f"拆改金额后必须保留原始父行整体：{parents.to_dict('records')} {stats}")

    matcher = ReconciliationEngine(raw)
    one = pd.DataFrame([{
        "tx_date": "2025-01-10", "counter_party": "张彩香", "income": 0.0,
        "expense": 1459220.0, "abstract": "报销款", "serial_no": "P-1",
    }])
    result = matcher.match_account("银行存款-基本户", one)
    check(len(result.matches) == 1 and result.matches[0].view == "parent"
          and result.matches[0].gl[0].idx < 0
          and abs(result.matches[0].gl[0].amount + 1459220.0) < 0.005
          and not result.unmatched_gl and not result.unmatched_bank,
          f"银行只有一笔时应用父行整体，不拿子分摊拼：{result.matches} {result.unmatched_gl}")

    two = pd.DataFrame([
        {"tx_date": "2025-01-10", "counter_party": "A", "income": 0.0,
         "expense": 1000000.0, "abstract": "货款", "serial_no": "P-A"},
        {"tx_date": "2025-01-10", "counter_party": "B", "income": 0.0,
         "expense": 459220.0, "abstract": "货款", "serial_no": "P-B"},
    ])
    result = matcher.match_account("银行存款-基本户", two)
    check(len(result.matches) == 2 and {group.view for group in result.matches} == {"detail"}
          and {group.gl[0].idx for group in result.matches} == {0, 1}
          and not result.unmatched_gl and not result.unmatched_bank,
          f"银行确有两笔不同对象时仍应使用分摊明细：{result.matches} {result.unmatched_gl}")


def main() -> int:
    check_alignment()
    check_grouping()
    check_engine()
    check_parent_view()
    print("\n" + "=" * 70)
    if fails:
        print(f"❌ {len(fails)} 项失败：")
        for item in fails:
            print(f"   - {item}")
        return 1
    print("✅ 原币金额对齐、分群对方科目分析与引擎接入全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
