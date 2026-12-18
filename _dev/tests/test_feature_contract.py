# -*- coding: utf-8 -*-
"""功能契约测试 —— 每个功能必须声明「要什么资料 / 要什么字段 / 依赖谁」。

这条测试是**上线门槛**（AGENTS.md 的「功能契约」一节）：

    缺声明 = 契约测试不过，不许上线；新功能先写声明，再写阶段。

它刻意**不检查业务逻辑**——只看声明是否齐全、是否和功能对象对得上、门槛是不是
从声明并出来的。所以它跑得动全部功能（会 import torch，约 2s），属于"提交前
一定要跑一次"的那一类。

跑法：

    .venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_feature_contract.py
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import features  # noqa: E402
from features import declarations  # noqa: E402
from journal_io import kinds  # noqa: E402


passed = 0
failed: list[str] = []


def check(ok: bool, message: str) -> None:
    global passed
    if ok:
        passed += 1
        print(f"  ✓ {message}")
    else:
        failed.append(message)
        print(f"  ✗ {message}")


def main() -> int:
    print("=== ① 声明本身合法 ===")
    problems = declarations.validate()
    check(problems == [], f"声明有 {len(problems)} 处问题：{problems[:3]}")
    check(len(declarations.ids()) == len(set(declarations.ids())),
          "功能 id 有重复")
    for decl in declarations.all():
        check(bool(decl.name), f"{decl.id} 有中文名")
        check(bool(decl.needs), f"{decl.id} 声明了 needs")
        check(set(decl.fields) >= set(decl.needs),
              f"{decl.id} 每类资料都声明了字段")
        check(not (set(decl.upstream_required) & set(decl.upstream_optional)),
              f"{decl.id} 的硬依赖与软依赖不重叠")

    print("\n=== ② 门槛是并集，不是手写常量 ===")
    # 独立推算：把声明摊平自己算一遍，和 gate_of 对比
    for kind in kinds.all():
        required, optional = [], []
        for decl in declarations.all():
            if kind.id not in decl.needs:
                continue
            need = decl.fields[kind.id]
            required.extend(need.required)
            optional.extend(need.optional)
        gate = declarations.gate_of(kind.id)
        check(set(gate["required"]) == set(required),
              f"{kind.id} 的必须字段 == 所有相关功能 required 的并集")
        check(set(gate["optional"]) == set(optional) - set(required),
              f"{kind.id} 的可选字段 == 可选并集减去必须")
        check(not (set(gate["required"]) & set(gate["optional"])),
              f"{kind.id} 的必须与可选不重叠")

    # 锁死这次审计的结论：这 8 个字段是工作区门槛（少了就不能建工作区）
    ledger_gate = declarations.gate_of("ledger")
    check(set(ledger_gate["required"]) == {
        "voucher_id", "date", "subject_l1", "subject_l2",
        "summary", "debit", "credit", "maker",
    }, f"序时账门槛不对：{ledger_gate['required']}")
    bank_gate = declarations.gate_of("bank")
    check(set(bank_gate["required"]) == {
        "tx_date", "account", "income", "expense",
    }, f"银行流水门槛不对：{bank_gate['required']}")
    check("counterparty" in bank_gate["optional"],
          "交易方应当是可选：有些银行导出没有对方名称")
    check("currency" in bank_gate["optional"]
          and "currency" not in bank_gate["required"],
          "币种应当是银行的选填字段：多币种流水不丢信息，但不强求每份都有")
    bank_match_ledger = declarations.get("bank_match").field_of("ledger")
    for key in ("amount_orig", "debit_orig", "credit_orig", "currency"):
        check(key in bank_match_ledger.optional and key not in bank_match_ledger.required,
              f"银行流水匹配可选读取 {key} 原币信息，不作为账表门槛")

    # 任务级门槛：只跑清洗的账也得齐 8 个字段（不提供按功能降级的口子）
    cleaning = declarations.get("cleaning")
    check(set(cleaning.fields["ledger"].required) < set(ledger_gate["required"]),
          "清洗自己的必须字段是门槛的真子集（门槛更严）")
    for extra in ("maker", "subject_l2", "date"):
        check(extra not in cleaning.fields["ledger"].required
              and extra in ledger_gate["required"],
              f"「{extra}」不在清洗的必须字段里，但在序时账门槛里")

    print("\n=== ③ 依赖指向存在的功能 ===")
    ids = set(declarations.ids())
    for decl in declarations.all():
        for target in decl.accepts_upstream:
            check(target in ids, f"{decl.id} 依赖的 {target} 存在")
            check(target != decl.id, f"{decl.id} 没有依赖自己")
    check(declarations.get("bank_match").upstream_required == ("bank_merge",),
          "银行流水核对硬依赖「银行流水合并」")
    # 管线上的依赖都是"要先跑"：下游吃的是上游产物，不是可有可无
    check(declarations.get("cleaning").upstream_required == ("contra",),
          "清洗必须接在「对方科目分析」后面")
    check(declarations.get("cashflow").upstream_required == ("cleaning",),
          "现金流必须接在「序时账清洗」后面")
    check(declarations.get("entry_test").upstream_required == ("cleaning",),
          "分录测试必须接在「序时账清洗」后面")
    for fid in ("contra", "bank_merge", "cost"):
        decl = declarations.get(fid)
        check(not decl.accepts_upstream, f"{fid} 不依赖别的功能")

    print("\n=== ④ 功能对象与声明一致（不抄第二份） ===")
    loaded = features.ids()
    check(loaded == declarations.ids(),
          f"功能注册表顺序与声明一致：{loaded}")
    for decl in declarations.all():
        feature = features.get(decl.id)
        check(feature.name == decl.name,
              f"{decl.id} 的中文名一致（{feature.name} / {decl.name}）")
        check(tuple(feature.needs) == decl.needs,
              f"{decl.id} 的 needs 一致")
        check(tuple(feature.upstream_required) == decl.upstream_required,
              f"{decl.id} 的硬依赖一致")
        check(tuple(feature.upstream_optional) == decl.upstream_optional,
              f"{decl.id} 的软依赖一致")
        check(bool(feature.available) == bool(decl.available),
              f"{decl.id} 的可用状态一致")
        check(tuple(feature.requires) == decl.required,
              f"{decl.id} 的 requires 是主资料的必须字段")
        for kind in decl.needs:
            need = decl.fields[kind]
            got = feature.field_need(kind)
            check(tuple(got[0]) == tuple(need.required)
                  and tuple(got[1]) == tuple(need.optional),
                  f"{decl.id} 的 {kind} 字段声明装进了 Feature")
        # manifest 是页面与 agent 读的那一份
        man = feature.manifest()
        check(man["needs"] == list(decl.needs), f"{decl.id} manifest 带 needs")
        check(set(man["fields"]) == set(decl.fields),
              f"{decl.id} manifest 带 fields")
        check(man["upstream_required"] == list(decl.upstream_required),
              f"{decl.id} manifest 带硬依赖")
        check(man["upstream_optional"] == list(decl.upstream_optional),
              f"{decl.id} manifest 带软依赖")

    print("\n=== ⑤ 声明写错要立刻炸 ===")
    try:
        declarations.Decl(id="_bad", name="坏的", needs=("nope",),
                          fields={"_bad": declarations.FieldNeed(required=("a",))})
    except ValueError as exc:
        check("nope" in str(exc), "未知资料类型在构造时就报错")
    else:
        check(False, "未知资料类型没有报错")

    try:
        declarations.Decl(id="_bad", name="坏的", needs=("ledger",), fields={})
    except ValueError as exc:
        check("字段" in str(exc), "声明了 needs 却没给字段要报错")
    else:
        check(False, "缺字段声明没有报错")

    try:
        declarations.gate_of("nope")
    except KeyError:
        check(True, "未知资料类型的门槛要报错")
    else:
        check(False, "gate_of 对未知类型没报错")

    print("\n=== ⑥ CLI：fields 清单与 inspect 都按门槛来 ===")
    import json
    import subprocess

    python = sys.executable
    out = subprocess.run(
        [python, "-X", "utf8", str(ROOT / "journal.py"), "features"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        cwd=str(ROOT), check=False)
    text = (out.stdout or "").strip().splitlines()
    payload = json.loads(text[-1][len("RESULT "):]) if text and text[-1].startswith("RESULT ") else {}
    check(payload.get("ok") is True, "journal features 跑得通")
    kind_rows = {item["id"]: item for item in payload.get("kinds") or []}
    check(set(kind_rows) == set(kinds.ids()),
          f"features 输出带全部资料类型：{sorted(kind_rows)}")
    for kind in kinds.all():
        row = kind_rows.get(kind.id) or {}
        check(set(row.get("required") or []) == set(declarations.gate_of(kind.id)["required"]),
              f"{kind.id} 的门槛随 features 输出")
        check(sorted(row.get("features") or []) == sorted(
            declarations.features_needing(kind.id)),
              f"{kind.id} 列出用得上它的功能")

    print("\n=== ⑦ 服务端也拦：`journal prepare --gate` ===")
    import tempfile

    tmp = Path(tempfile.mkdtemp(prefix="gate_"))
    # 够跑清洗（4 个必需字段）但缺工作区门槛里的摘要 / 制单人
    weak = tmp / "缺字段账.csv"
    weak.write_text("凭证号,记账日期,一级科目,借方金额,贷方金额\n"
                    "记-0001,2025-01-03,库存现金,100,0\n", encoding="utf-8-sig")
    run = subprocess.run(
        [python, "-X", "utf8", str(ROOT / "journal.py"), "prepare", str(weak),
         "--out", str(tmp / "prepared"), "--gate"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        cwd=str(ROOT), check=False)
    text = (run.stdout or "") + (run.stderr or "")
    check(run.returncode != 0, "缺门槛字段的账被 prepare --gate 拒绝")
    check("制单人" in text or "摘要" in text, "报错点名了缺哪个必须字段")

    # 同一份账不加 --gate 仍然能配（命令行老路不被卡死）
    run2 = subprocess.run(
        [python, "-X", "utf8", str(ROOT / "journal.py"), "prepare", str(weak),
         "--out", str(tmp / "prepared2")],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        cwd=str(ROOT), check=False)
    check(run2.returncode == 0, f"不带 --gate 时不受门槛限制（{run2.stderr[-120:] if run2.returncode else 'ok'}）")

    print(f"\n通过 {passed} 项，失败 {len(failed)} 项")
    for item in failed:
        print(f"  - {item}")
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
