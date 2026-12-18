# -*- coding: utf-8 -*-
"""银行流水核对算法核心：六阶段块匹配 + 公司名相似度。

直接构造领域条目，不依赖读表 / 任务 / 模型。每个阶段至少有一个能唯一定位它的
场景，防止以后清理代码时悄悄改掉阶段顺序、方法名或占用语义。
"""
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from features.bank_match.matcher.core.block_matcher import solve_block  # noqa: E402
from features.bank_match.matcher.models.bank_statement import BankEntry  # noqa: E402
from features.bank_match.matcher.models.journal import JournalEntry  # noqa: E402
from features.bank_match.matcher.utils.name_vectorizer import NameVectorizer  # noqa: E402

fails = []


def check(condition, message):
    if not condition:
        fails.append(message)


def gl(idx, amount, *, day=None, party="", abstract="test", voucher=None):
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
        counterparties=[party] if party else [],
    )


def bank(idx, amount, *, day=None, party="", abstract=""):
    return BankEntry(
        idx=idx,
        tx_date=day or date(2025, 1, 10),
        counter_party=party,
        income=amount if amount > 0 else 0.0,
        expense=-amount if amount < 0 else 0.0,
        abstract=abstract,
        serial_no=f"S{idx}",
    )


def methods(matches):
    return [method for _gl, _banks, method in matches]


def main() -> int:
    print("=== ① 1v1：同额同窗，直接收掉 ===")
    g1 = gl(0, 100, day=date(2025, 1, 1), party="甲")
    g2 = gl(1, 200, day=date(2025, 1, 2), party="乙")
    b1 = bank(0, 100, day=date(2025, 1, 1), party="甲")
    b2 = bank(1, 200, day=date(2025, 1, 2), party="乙")
    matches, ug, ub = solve_block([g1, g2], [b1, b2])
    check(methods(matches) == ["csr_1v1", "csr_1v1"], f"1v1 方法不对：{methods(matches)}")
    check(matches[0][1] == [b1] and matches[1][1] == [b2], f"1v1 配对对象不对：{matches}")
    check(not ug and not ub, f"1v1 不该剩未匹配：{ug} {ub}")

    print("=== ② 多笔账凑一笔流水：摘要+日期+客商同级聚合 ===")
    ga = gl(0, 2200, day=date(2025, 1, 3), party="甲", abstract="付货款", voucher="V1")
    gb = gl(1, 2500, day=date(2025, 1, 3), party="甲", abstract="付货款", voucher="V2")
    target = bank(0, 4700, day=date(2025, 1, 3), party="甲")
    matches, ug, ub = solve_block([ga, gb], [target])
    check(methods(matches) == ["gl_agg2", "gl_agg2"],
          f"两笔账应按二级聚合配给同一笔流水：{methods(matches)}")
    check(len(matches) == 2 and all(m[1] == [target] for m in matches),
          f"两条匹配结果应指向同一笔流水：{matches}")
    check(not ug and not ub, f"聚合后两边应清空：{ug} {ub}")

    print("=== ③ 多笔流水凑一笔账：动态选账、按交易方聚合 ===")
    one = gl(0, 300, day=date(2025, 1, 3), party="甲")
    x1 = bank(0, 100, day=date(2025, 1, 3), party="甲", abstract="货款")
    x2 = bank(1, 200, day=date(2025, 1, 3), party="甲", abstract="货款")
    matches, ug, ub = solve_block([one], [x1, x2])
    check(methods(matches) == ["csr_agg2"], f"两笔流水应按二级聚合：{methods(matches)}")
    check(len(matches) == 1 and {id(b) for b in matches[0][1]} == {id(x1), id(x2)},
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
    check(len({id(m[0]) for m in matches}) == 2
          and len({id(m[1][0]) for m in matches}) == 2,
          f"回溯结果不该重复占用：{matches}")
    check(not ug and not ub, f"回溯后两边应清空：{ug} {ub}")

    print("=== ⑤ 子集和 DP：双向各凑一次（3 笔以内，3=100+150+50） ===")
    dp_gl = gl(0, 300, party="甲", abstract="账")
    dp_banks = [
        bank(0, 100, party="B", abstract="b"),
        bank(1, 150, party="C", abstract="c"),
        bank(2, 50, party="D", abstract="d"),
    ]
    matches, ug, ub = solve_block([dp_gl], dp_banks)
    check(len(matches) == 1 and matches[0][2] == "dp_subset",
          f"多笔流水凑账应走 DP：{methods(matches)}")
    check(len(matches[0][1]) == 3 and abs(sum(b.amount for b in matches[0][1]) - 300) < 0.005,
          f"DP 组合金额不对：{matches}")
    check(not ug and not ub, f"DP 后两边应清空：{ug} {ub}")

    reverse_bank = bank(0, 300, party="甲", abstract="流水")
    reverse_gls = [
        gl(0, 100, party="B", abstract="b"),
        gl(1, 150, party="C", abstract="c"),
        gl(2, 50, party="D", abstract="d"),
    ]
    matches, ug, ub = solve_block(reverse_gls, [reverse_bank])
    check(len(matches) == 3 and set(methods(matches)) == {"gl_dp_subset"},
          f"多笔账凑流水应走 GL-DP：{methods(matches)}")
    check(all(m[1] == [reverse_bank] for m in matches), f"三条账应对同一笔流水：{matches}")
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
    check(len(matches) == 1 and len(matches[0][1]) == 2, f"兜底组应有两笔流水：{matches}")
    check(not ug and not ub, f"兜底后两边应清空：{ug} {ub}")

    far_bank = bank(0, 300, day=date(2025, 1, 31), party="甲")
    old_gls = [
        gl(0, 100, day=date(2025, 1, 10), party="乙", abstract="a"),
        gl(1, 200, day=date(2025, 1, 10), party="丙", abstract="b"),
    ]
    matches, ug, ub = solve_block(old_gls, [far_bank], date_window_days=0)
    check(methods(matches) == ["wild_gl_sameday", "wild_gl_sameday"],
          f"多笔账应按同日时序兜底：{methods(matches)}")
    check(all(m[1] == [far_bank] for m in matches), f"兜底结果应对同一笔流水：{matches}")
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

    print("\n" + "=" * 70)
    if fails:
        print(f"❌ {len(fails)} 项失败：")
        for item in fails:
            print(f"   - {item}")
        return 1
    print("✅ 银行流水匹配算法核心全部通过（六阶段 + 名称相似度）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
