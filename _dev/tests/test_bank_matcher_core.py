# -*- coding: utf-8 -*-
"""银行流水核对算法核心：六阶段块匹配 + 公司名相似度。

直接构造领域条目，不依赖读表 / 任务 / 模型。每个阶段至少有一个能唯一定位它的
场景，防止以后清理代码时悄悄改掉阶段顺序、方法名或占用语义。
"""
import sys
from datetime import date
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from features.bank_match.matcher.core.block_matcher import solve_block  # noqa: E402
from features.bank_match.matcher.core.global_solver import BALANCE_ONLY, cents  # noqa: E402
from features.bank_match.matcher.models.bank_statement import BankEntry  # noqa: E402
from features.bank_match.matcher.models.journal import JournalEntry  # noqa: E402
from features.bank_match.matcher.utils.name_vectorizer import NameVectorizer  # noqa: E402
from features.bank_match import engine  # noqa: E402
from features.bank_match.stages import _bank_lookup, _gl_lookup, _matched_rows  # noqa: E402

fails = []


def check(condition, message):
    if not condition:
        fails.append(message)


def gl(idx, amount, *, day=None, party="", abstract="test", voucher=None, currency="",
       source_idx=None, allocation_view="atom", parties=None):
    return JournalEntry(
        idx=idx,
        entry_date=day or date(2025, 1, 10),
        voucher_no=voucher or f"V{idx}",
        abstract=abstract,
        level1_account="银行存款",
        detail_account="建行",
        debit=amount if amount > 0 else 0.0,
        credit=-amount if amount < 0 else 0.0,
        customer_name=party,
        counterparties=list(parties) if parties is not None else ([party] if party else []),
        currency=currency,
        source_idx=source_idx,
        allocation_view=allocation_view,
    )


def bank(idx, amount, *, day=None, party="", abstract="", currency=""):
    return BankEntry(
        idx=idx,
        tx_date=day or date(2025, 1, 10),
        counter_party=party,
        income=amount if amount > 0 else 0.0,
        expense=-amount if amount < 0 else 0.0,
        abstract=abstract,
        serial_no=f"S{idx}",
        currency=currency,
    )


def methods(matches):
    return [group.method for group in matches]


def check_structure():
    print("=== ⑧ 冲突关系联合选择与金额守恒 ===")
    ledger = [gl(0, 10), gl(1, 20), gl(2, 30), gl(3, 40)]
    stream = [bank(0, 30), bank(1, 70)]
    matches, ug, ub = solve_block(ledger, stream)
    check({group.key for group in matches} == {((0, 1), (0,)), ((2, 3), (1,))}
          and not ug and not ub, f"应选两组 2v1：{matches}")

    ledger = [gl(0, 100), gl(1, 60), gl(2, 75)]
    stream = [bank(0, 60), bank(1, 40), bank(2, 135)]
    matches, ug, ub = solve_block(ledger, stream)
    check({group.key for group in matches} == {((0,), (0, 1)), ((1, 2), (2,))}
          and not ug and not ub, f"错误 1v1 应让位给 1v2 和 2v1：{matches}")

    later = date(2025, 1, 20)
    ledger = [gl(0, 100, abstract="手续费"),
              gl(1, 10, day=later, abstract="归集款"),
              gl(2, 20, day=later, abstract="归集款")]
    fees = [bank(0, 10, abstract="手续费")]
    fees.extend(bank(i, 3, abstract="手续费") for i in range(1, 31))
    stream = [*fees, bank(31, 30, day=later, abstract="归集款")]
    matches, ug, ub = solve_block(ledger, stream)
    check({group.key for group in matches} == {((0,), tuple(range(31))), ((1, 2), (31,))}
          and not ug and not ub, "长批次也应参与冲突求解并收回被占用的 10 元流水")

    ledger = [gl(0, 40, party="甲"), gl(1, 60, party="甲"), gl(2, 20, party="乙")]
    stream = [bank(0, 45, party="甲"), bank(1, 55, party="甲"), bank(2, 90, party="乙")]
    matches, ug, ub = solve_block(ledger, stream)
    check(len(matches) == 1 and matches[0].key == ((0, 1), (0, 1))
          and matches[0].method == "global_nvm" and ug == ledger[-1:] and ub == stream[-1:],
          f"应找到真实 2v2，保留不平余项：{matches} {ug} {ub}")
    check(sum(map(cents, ug)) - sum(map(cents, ub))
          == sum(map(cents, ledger)) - sum(map(cents, stream)), "非平衡块差额必须守恒")
    collected = engine.collect(
        pd.DataFrame(),
        [{"account": "建行", "matches": matches,
          "unmatched_gl": ug, "unmatched_bank": ub}],
    )
    exported = _matched_rows(collected["matches"].to_dict("records"),
                             _gl_lookup(collected["gl"]),
                             _bank_lookup(pd.DataFrame([
                                 {"_idx": item.idx, "income": item.income,
                                  "expense": item.expense, "date": item.tx_date}
                                 for item in stream
                             ])))
    check(len(exported) == 2
          and {row["结构"] for row in exported} == {"2v2"}
          and {row["类型"] for row in exported} == {"匹配"}
          and sorted(row["GL金额"] for row in exported) == [40.0, 60.0]
          and sorted(row["Bank金额"] for row in exported) == [45.0, 55.0]
          and [row["差额"] for row in exported].count(0.0) == 1,
          f"导出要保留 2v2 关系组，不重复或漏掉两边金额：{exported}")

    ledger = [gl(0, 40), gl(1, 60)]
    stream = [bank(0, 45), bank(1, 55)]
    matches, ug, ub = solve_block(ledger, stream)
    check(methods(matches) == [BALANCE_ONLY] and not ug and not ub,
          f"缺业务证据的守恒余项应标为仅总额相符：{matches}")
    ledger = [gl(0, 40, party="甲", currency="USD"), gl(1, 60, party="甲", currency="美元")]
    stream = [bank(0, 45, party="甲", currency="CNY"), bank(1, 55, party="甲", currency="人民币")]
    matches, ug, ub = solve_block(ledger, stream)
    check(not matches and ug == ledger and ub == stream, "不同已知币种不能按数值合成 2v2")
    stream = [bank(0, 45, party="甲", currency="USD"), bank(1, 55, party="甲", currency="美元")]
    matches, ug, ub = solve_block(ledger, stream)
    check(methods(matches) == ["global_nvm"] and not ug and not ub, "同一币种的别名应当兼容")
    matches, ug, ub = solve_block([gl(0, 10), gl(1, 20)], [bank(0, 15)])
    check(not matches and len(ug) == 2 and len(ub) == 1, "金额不平时应保留原明细")


def check_dual_views():
    print("=== ⑨ 原始父行整体 vs 对方分摊明细 ===")
    parent = gl(-1, -250, source_idx=0, allocation_view="parent",
                parties=["A", "B"], voucher="V0")
    child_a = gl(0, -100, party="A", source_idx=0, voucher="V0")
    child_b = gl(1, -150, party="B", source_idx=0, voucher="V0")

    # 银行实际只有一笔 250：整体父行正确。旧贪心也可能把两条子分摊聚到同笔流水，
    # 新求解必须优先保留原始一行，且不能把子行当未达再报出。
    matches, ug, ub = solve_block([child_a, child_b, parent], [bank(0, -250, abstract="报销款")])
    check(len(matches) == 1 and matches[0].key == ((-1,), (0,))
          and matches[0].view == "parent" and not matches[0].ambiguous,
          f"一笔 250 应选原始父行整体，不是分摊碎片聚合：{matches}")
    check(not ug and not ub, f"选了父行整体后子行不能再报未匹配：{ug} {ub}")
    collected = engine.collect(
        pd.DataFrame(),
        [{"account": "建行", "matches": matches, "unmatched_gl": ug, "unmatched_bank": ub}],
    )
    exported = _matched_rows(
        collected["matches"].to_dict("records"),
        _gl_lookup(collected["gl"]),
        _bank_lookup(pd.DataFrame([{"_idx": 0, "income": 0.0, "expense": 250.0,
                                    "date": date(2025, 1, 10)}])),
    )
    check(len(exported) == 1 and exported[0]["口径"] == "原始父行整体"
          and exported[0]["GL金额"] == 250.0 and exported[0]["差额"] == 0.0,
          f"导出应标明父行整体口径与真实金额：{exported}")

    # 银行实际分成两笔给不同对象：拆分明细才正确，且不丢父行口径的匹配。
    stream = [bank(0, -100, party="A", abstract="货款"),
              bank(1, -150, party="B", abstract="货款")]
    matches, ug, ub = solve_block([child_a, child_b, parent], stream)
    check({group.key for group in matches} == {((0,), (0,)), ((1,), (1,))}
          and {group.view for group in matches} == {"detail"} and not ug and not ub,
          f"分别给 A/B 的两笔流水应保留分摊明细：{matches} {ug} {ub}")

    # 只认到一部分分摊时，父行整体不能冒充未配账载重复出现；剩下子行待解释。
    matches, ug, ub = solve_block(
        [child_a, child_b, parent], [bank(0, -100, party="A", abstract="货款")]
    )
    check([(row.idx, abs(row.amount)) for row in ug] == [(1, 150.0)]
          and len(ub) == 0 and matches[0].view == "detail",
          f"部分明细配上时只报剩余子行，不重复报父行：{matches} {ug} {ub}")


def main() -> int:
    print("=== ① 1v1：同额同窗，直接收掉 ===")
    g1 = gl(0, 100, day=date(2025, 1, 1), party="甲")
    g2 = gl(1, 200, day=date(2025, 1, 2), party="乙")
    b1 = bank(0, 100, day=date(2025, 1, 1), party="甲")
    b2 = bank(1, 200, day=date(2025, 1, 2), party="乙")
    matches, ug, ub = solve_block([g1, g2], [b1, b2])
    check(methods(matches) == ["csr_1v1", "csr_1v1"], f"1v1 方法不对：{methods(matches)}")
    check(matches[0].bank == (b1,) and matches[1].bank == (b2,), f"1v1 配对对象不对：{matches}")
    check(not ug and not ub, f"1v1 不该剩未匹配：{ug} {ub}")

    print("=== ② 多笔账凑一笔流水：摘要+日期+客商同级聚合 ===")
    ga = gl(0, 2200, day=date(2025, 1, 3), party="甲", abstract="付货款", voucher="V1")
    gb = gl(1, 2500, day=date(2025, 1, 3), party="甲", abstract="付货款", voucher="V2")
    target = bank(0, 4700, day=date(2025, 1, 3), party="甲")
    matches, ug, ub = solve_block([ga, gb], [target])
    check(methods(matches) == ["gl_agg2"],
          f"两笔账应按二级聚合配给同一笔流水：{methods(matches)}")
    check(len(matches) == 1 and matches[0].gl == (ga, gb) and matches[0].bank == (target,),
          f"两条账应在同一组：{matches}")
    check(not ug and not ub, f"聚合后两边应清空：{ug} {ub}")

    print("=== ③ 多笔流水凑一笔账：动态选账、按交易方聚合 ===")
    one = gl(0, 300, day=date(2025, 1, 3), party="甲")
    x1 = bank(0, 100, day=date(2025, 1, 3), party="甲", abstract="货款")
    x2 = bank(1, 200, day=date(2025, 1, 3), party="甲", abstract="货款")
    matches, ug, ub = solve_block([one], [x1, x2])
    check(methods(matches) == ["csr_agg2"], f"两笔流水应按二级聚合：{methods(matches)}")
    check(len(matches) == 1 and {row.idx for row in matches[0].bank} == {x1.idx, x2.idx},
          f"聚合组应同时包含两笔流水：{matches}")
    check(not ug and not ub, f"聚合后两边应清空：{ug} {ub}")

    print("=== ④ 残差再试 1v1：同凭证同客商的多笔账不直接抢 ===")
    same1 = gl(0, 100, day=date(2025, 1, 1), party="甲", voucher="V1")
    same2 = gl(1, 100, day=date(2025, 1, 1), party="甲", voucher="V1")
    pay1 = bank(0, 100, day=date(2025, 1, 1), party="甲")
    pay2 = bank(1, 100, day=date(2025, 1, 1), party="甲")
    matches, ug, ub = solve_block([same1, same2], [pay1, pay2])
    check(methods(matches) == ["csr_1v1_backtrack", "csr_1v1_backtrack"],
          f"成组条目应留到回溯 1v1：{methods(matches)}")
    check(len({m.gl[0].idx for m in matches}) == 2
          and len({m.bank[0].idx for m in matches}) == 2,
          f"回溯结果不该重复占用：{matches}")
    check(all(group.ambiguous for group in matches), f"同分互换应标明歧义：{matches}")
    check(not ug and not ub, f"回溯后两边应清空：{ug} {ub}")

    print("=== ⑤ 子集和 DP：双向各凑一次（3 笔以内，3=100+150+50） ===")
    dp_gl = gl(0, 300, party="甲", abstract="账")
    dp_banks = [
        bank(0, 100, party="B", abstract="b"),
        bank(1, 150, party="C", abstract="c"),
        bank(2, 50, party="D", abstract="d"),
    ]
    matches, ug, ub = solve_block([dp_gl], dp_banks)
    check(methods(matches) == ["dp_subset"],
          f"多笔流水凑账应走 DP：{methods(matches)}")
    check(len(matches[0].bank) == 3 and sum(map(cents, matches[0].bank)) == 30_000,
          f"DP 组合金额不对：{matches}")
    check(not ug and not ub, f"DP 后两边应清空：{ug} {ub}")

    reverse_bank = bank(0, 300, party="甲", abstract="流水")
    reverse_gls = [
        gl(0, 100, party="B", abstract="b"),
        gl(1, 150, party="C", abstract="c"),
        gl(2, 50, party="D", abstract="d"),
    ]
    matches, ug, ub = solve_block(reverse_gls, [reverse_bank])
    check(methods(matches) == ["gl_dp_subset"],
          f"多笔账凑流水应走 GL-DP：{methods(matches)}")
    check(matches[0].gl == tuple(reverse_gls) and matches[0].bank == (reverse_bank,),
          f"三条账应对同一笔流水：{matches}")
    check(not ug and not ub, f"反向 DP 后两边应清空：{ug} {ub}")

    print("=== ⑥ 纯时间窗兜底：双向多笔凑一笔（同日） ===")
    far_gl = gl(0, 300, day=date(2025, 1, 31), party="甲", abstract="账")
    old_banks = [
        bank(0, 100, day=date(2025, 1, 10), party="乙"),
        bank(1, 200, day=date(2025, 1, 10), party="乙"),
    ]
    # 窗口设 0 天：前面所有阶段都因日期间隔拒绝，只有不受 GL 日期约束的 wild 阶段能收。
    matches, ug, ub = solve_block([far_gl], old_banks, date_window_days=0)
    check(methods(matches) == ["wild_bank_sameday"],
          f"多笔流水应按同日时序兜底：{methods(matches)}")
    check(len(matches) == 1 and len(matches[0].bank) == 2, f"兜底组应有两笔流水：{matches}")
    check(not ug and not ub, f"兜底后两边应清空：{ug} {ub}")

    far_bank = bank(0, 300, day=date(2025, 1, 31), party="甲")
    old_gls = [
        gl(0, 100, day=date(2025, 1, 10), party="乙", abstract="a"),
        gl(1, 200, day=date(2025, 1, 10), party="丙", abstract="b"),
    ]
    matches, ug, ub = solve_block(old_gls, [far_bank], date_window_days=0)
    check(methods(matches) == ["wild_gl_sameday"],
          f"多笔账应按同日时序兜底：{methods(matches)}")
    check(matches[0].gl == tuple(old_gls) and matches[0].bank == (far_bank,),
          f"兜底结果应对同一笔流水：{matches}")
    check(not ug and not ub, f"反向兜底后两边应清空：{ug} {ub}")

    print("=== ⑦ 公司名相似度：清洗、bigram、TF-IDF 余弦 ===")
    vectorizer = NameVectorizer()
    check(vectorizer._clean("深圳腾讯科技有限公司") == "深圳腾讯", "无效词清洗不对")
    check(vectorizer._bigrams("abcd") == ["ab", "bc", "cd"], "bigram 切分不对")
    vectorizer.fit(["深圳企鹅网络技术", "企鹅网络深圳", "华为技术"])
    same = vectorizer.cosine_similarity("深圳企鹅网络技术", "深圳企鹅网络技术")
    related = vectorizer.cosine_similarity("深圳企鹅网络技术", "企鹅网络深圳")
    unrelated = vectorizer.cosine_similarity("深圳企鹅网络技术", "华为技术")
    check(abs(same - 1.0) < 1e-9, f"同名相似度应为 1：{same}")
    check(0 < related < 1 and unrelated < related,
          f"相关名应高于不相关名：related={related} unrelated={unrelated}")
    check(vectorizer.cosine_similarity("", "华为") == 0.0, "空名称相似度应为 0")
    check_structure()
    check_dual_views()

    print("\n" + "=" * 70)
    if fails:
        print(f"❌ {len(fails)} 项失败：")
        for item in fails:
            print(f"   - {item}")
        return 1
    print("✅ 银行流水匹配算法核心全部通过（结构选择 + 金额守恒）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
