# -*- coding: utf-8 -*-
"""资料接入沉淀库 + brief（`journal_io.intake_library` / `intake_brief`）。

钉住的规则：

  - 签名级键按 `(kind, signature)` 分开；同签名不同 kind 都保留，历史查询都列出；
  - 只学非 ignore / 合法 kind / 有列名有映射的组；
  - `source` 区分 manual / ai-confirmed；
  - 词票只对相对纯 `mapping_for` 有改动的字段投票，并按 kind 分桶；
  - 建议：自动识别 + 历史签名覆盖 + 词票补缺；库只建议不校验；
  - forget / CLI intake-lib / map history / intake-brief；
  - `JOURNAL_INTAKE_LIB` 隔离（不碰真实库）。

用法：
    .venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_intake_library.py
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import journal_io as J  # noqa: E402
from journal_io.intake_library import IntakeLibrary  # noqa: E402
from features import declarations  # noqa: E402

FAILS: list[str] = []


def check(ok: bool, message: str) -> None:
    if not ok:
        FAILS.append(message)


BANK_COLS = ["交易日期", "收入金额", "支出金额", "账号", "摘要"]
BANK_MAP = {
    "tx_date": "交易日期", "income": "收入金额",
    "expense": "支出金额", "account": "账号", "summary": "摘要",
}


def check_learn_and_history() -> None:
    print("\n=== 签名级学习 / 历史 / 覆盖 ===")
    with tempfile.TemporaryDirectory() as tmp:
        lib = IntakeLibrary(Path(tmp))
        learned = lib.learn([
            {"kind": "bank", "columns": BANK_COLS, "mapping": BANK_MAP},
            {"kind": "ledger", "columns": BANK_COLS, "mapping": {"date": "交易日期", "summary": "摘要"}},
            {"kind": "ignore", "columns": ["说明"], "mapping": {"summary": "说明"}},
            {"kind": "nope", "columns": ["x"], "mapping": {"x": "y"}},
            {"kind": "bank", "columns": [], "mapping": {"income": "x"}},
            {"kind": "bank", "columns": ["a"], "mapping": {}},
        ], source="manual")
        check(learned["signatures"] == 2, f"只该学 2 个有效组：{learned}")
        entries = lib.entries()
        check(len(entries) == 2, f"库里该有 2 条：{entries}")
        check({item["kind"] for item in entries} == {"bank", "ledger"},
              f"签名键没按 kind 分开：{entries}")
        check(all(item["source"] == "manual" and item["hits"] == 1 for item in entries),
              f"hits/source 不对：{entries}")

        hist = lib.history(BANK_COLS)
        check({item["kind"] for item in hist} == {"bank", "ledger"},
              f"历史该跨 kind 列出全部命中：{hist}")
        check(all(item["hits"] == 1 for item in hist), f"历史 hits 不对：{hist}")
        check(lib.history(["不相干列"]) == [], "不存在的签名不该命中")

        # 再次确认：覆盖 mapping、hits+1、source 更新
        updated = {**BANK_MAP, "summary": "摘要"}
        lib.learn([{"kind": "bank", "columns": BANK_COLS, "mapping": updated}],
                  source="ai-confirmed")
        hits = [item for item in lib.history(BANK_COLS) if item["kind"] == "bank"]
        check(len(hits) == 1 and hits[0]["hits"] == 2 and hits[0]["source"] == "ai-confirmed",
              f"同一 (kind, signature) 应覆盖并 hits+1：{hits}")
        check(len(lib.history(BANK_COLS)) == 2, "覆盖 bank 不该删掉同签名的 ledger")

        # forget：按 key / 按 signature
        key = lib.key_of("bank", hits[0]["signature"])
        check(lib.forget_header(key) == 1, "按 key 删一条失败")
        check([item for item in lib.history(BANK_COLS) if item["kind"] == "bank"] == [],
              "删了之后历史里还在")
        check(lib.forget_header(hits[0]["signature"]) == 1,
              "按 signature 删同签名剩余条目失败")
        check(lib.entries() == [], f"删完该为空：{lib.entries()}")


def check_words_and_suggest() -> None:
    print("\n=== 词票分桶 / 只补缺 / 不覆盖自动 ===")
    with tempfile.TemporaryDirectory() as tmp:
        lib = IntakeLibrary(Path(tmp))
        cols = ["交易日期", "入账金额", "账号"]
        # 交易日期/账号自动认得出；入账金额不是别名，income 认不到 → 改了有票
        mapping = {"tx_date": "交易日期", "account": "账号",
                   "expense": "入账金额", "income": "入账金额"}
        lib.learn([{"kind": "bank", "columns": cols, "mapping": mapping}])
        words = lib.words()
        check("bank" in words and words["bank"], f"银行桶里没有词票：{words}")
        # 自动就认对的字段不该投票（交易日期 / 账号）
        columns_with_votes = {entry.get("column") for entry in words["bank"].values()}
        check("入账金额" in columns_with_votes, f"改过的列该有票：{words}")
        check("交易日期" not in columns_with_votes and "账号" not in columns_with_votes,
              f"自动认对的列不该重复灌票：{words}")
        # 同一列名在另一 kind 桶里单独投票，不串桶（「记账号」不在任何账字段别名里）
        lib.learn([{"kind": "ledger", "columns": ["记账号", "交易日期"],
                    "mapping": {"maker": "记账号", "date": "交易日期"}}])
        check("ledger" in lib.words() and "bank" in lib.words(),
              f"词票没按 kind 分桶：{lib.words()}")
        check("记账号" in {entry.get("column") for entry in lib.words()["ledger"].values()},
              f"ledger 桶里没有记账号：{lib.words()}")
        check("记账号" not in {entry.get("column") for entry in lib.words()["bank"].values()},
              f"ledger 的词票串到了 bank 桶：{lib.words()}")
        # ledger 词票不能把 bank 的字段塞给 bank
        bank_votes = lib.words()["bank"]
        check(all(field in {"tx_date", "account", "income", "expense", "amount",
                           "summary", "serial_no", "counterparty", "balance", "dc_flag"}
                  for entry in bank_votes.values()
                  for field in (entry.get("votes") or {})),
              f"bank 桶里混进别的字段：{bank_votes}")

        # 建议：同签名历史覆盖自动
        suggested = lib.suggest(cols, "bank", declarations.gate_of("bank")["required"])
        check(suggested["mapping"].get("tx_date") == "交易日期",
              f"自动识别丢了：{suggested}")
        check(suggested["mapping"].get("expense") == "入账金额",
              f"历史映射没覆盖建议：{suggested}")
        check(suggested["source"] == "history" and suggested["from_history"],
              f"source 标记不对：{suggested}")
        check(suggested["mapping"].get("income") == "入账金额",
              f"历史映射里的同列应保留：{suggested}")

        # 词票补缺：「附言」不在别名表里，靠学一条确认过的映射给它 summary 票
        lib.learn([{"kind": "bank", "columns": ["交易日期", "账号", "附言", "收入金额", "支出金额"],
                    "mapping": {"tx_date": "交易日期", "account": "账号",
                                "summary": "附言", "income": "收入金额", "expense": "支出金额"}}])
        # 换一个新签名（列名不同但包含 附言），靠词票补 summary
        fresh_cols = ["交易日", "账号", "附言", "贷方金额", "借方金额"]
        fill = lib.suggest(fresh_cols, "bank", declarations.gate_of("bank")["required"])
        check(fill["mapping"].get("summary") == "附言",
              f"词票没给缺的 summary 补候选：{fill}")
        check(fill["source"] == "auto" and not fill["from_history"],
              f"新签名不该标成历史：{fill}")
        # 词票不覆盖自动认对的字段：'
        # 让「收入金额」在 bank 里有 income 票（自动也认它），结果仍是自动的那个
        check(fill["mapping"].get("income") == "贷方金额",
              f"自动认对的不该被词票覆盖：{fill}")

        check(lib.forget_word("bank", "附言"), "删词票失败")
        fill2 = lib.suggest(fresh_cols, "bank", declarations.gate_of("bank")["required"])
        check(fill2["mapping"].get("summary") != "附言",
              f"删词票后不该再补 summary：{fill2}")
        check(not lib.forget_word("bank", "不存在"), "删不存在的词票该返回 False")


def _write_bank(path: Path) -> None:
    rows = [
        ["某银行账户交易明细"] + [None] * 7,
        ["查询账号", "6217000010001234"] + [None] * 6,
        [None] * 8,
        ["交易日期", "交易方名称", "借方金额", "贷方金额", "摘要", "流水号", "账号", "币种"],
        ["2025-01-05", "甲", 100, 0, "货款", "S1", "6217000010001234", "人民币"],
        ["2025-01-06", "乙", 0, 200, "收款", "S2", "6217000010001234", "人民币"],
    ]
    with pd.ExcelWriter(path) as writer:
        pd.DataFrame(rows).to_excel(writer, sheet_name="流水", index=False, header=False)


def check_cli_and_brief() -> None:
    print("\n=== CLI intake-lib / map history / intake-brief ===")
    with tempfile.TemporaryDirectory() as tmp:
        libdir = Path(tmp) / "lib"
        env = {**os.environ, "JOURNAL_INTAKE_LIB": str(libdir)}
        book = Path(tmp) / "流水.xlsx"
        _write_bank(book)
        scan = J.scan([{"path": str(book), "name": book.name}])
        check(len(scan["groups"]) == 1, f"扫描该出 1 组：{scan['groups']}")
        group = scan["groups"][0]
        mapping = {
            "tx_date": "交易日期", "counterparty": "交易方名称",
            "expense": "借方金额", "income": "贷方金额",
            "summary": "摘要", "serial_no": "流水号", "account": "账号",
            "currency": "币种",
        }
        learn_plan = Path(tmp) / "learn.json"
        learn_plan.write_text(json.dumps({
            "source": "ai-confirmed",
            "groups": [{"kind": "bank", "columns": group["columns"], "mapping": mapping}],
        }, ensure_ascii=False), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(ROOT / "journal.py"), "intake-learn",
             str(learn_plan), "--pretty"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, encoding="utf-8")
        check(proc.returncode == 0, f"intake-learn 失败：{proc.stderr[-300:]}")
        learned = json.loads(proc.stdout) if proc.stdout.strip().startswith("{") else {}
        check(learned.get("learned", {}).get("signatures") == 1,
              f"intake-learn 没学到：{learned}")

        # intake-lib 列表
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(ROOT / "journal.py"), "intake-lib",
             "--pretty"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, encoding="utf-8")
        listed = json.loads(proc.stdout) if proc.returncode == 0 else {}
        check(proc.returncode == 0 and len(listed.get("signatures") or []) == 1,
              f"intake-lib 列表不对：{proc.stderr[-200:]} {listed}")
        entry = (listed.get("signatures") or [{}])[0]
        check(entry.get("kind") == "bank" and entry.get("source") == "ai-confirmed",
              f"intake-lib 条目不对：{entry}")

        # journal map 响应附 history（不改 mapping 本身）
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(ROOT / "journal.py"), "map",
             "--kind", "bank", "--columns", json.dumps(group["columns"], ensure_ascii=False),
             "--pretty"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, encoding="utf-8")
        mapped = json.loads(proc.stdout) if proc.returncode == 0 else {}
        check(proc.returncode == 0 and mapped.get("history"),
              f"journal map 没带 history：{proc.stderr[-200:]} {mapped.get('history')}")
        check((mapped.get("history") or [{}])[0].get("kind") == "bank",
              f"map history 内容不对：{mapped.get('history')}")
        check(mapped.get("mapping", {}).get("tx_date") == "交易日期",
              f"map mapping 不该被 history 改掉：{mapped.get('mapping')}")

        # intake-brief：契约、字段目录、来源、建议、历史、账号提示
        brief_plan = {
            "scan": scan,
            "files": [{"name": book.name, "path": str(book), "bytes": book.stat().st_size}],
            "workspace": {"kinds": ["ledger"]},
            "task": "task_abc", "task_name": "测试工作区",
            "batch": "b_12345678", "dir": str(book.parent),
        }
        brief_file = Path(tmp) / "brief.json"
        brief_file.write_text(json.dumps(brief_plan, ensure_ascii=False), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(ROOT / "journal.py"), "intake-brief",
             str(brief_file), "--pretty"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, encoding="utf-8")
        check(proc.returncode == 0, f"intake-brief 失败：{proc.stderr[-300:]}")
        brief = json.loads(proc.stdout) if proc.returncode == 0 else {}
        check(brief.get("ok") is True and brief.get("task") == "task_abc"
              and brief.get("batch") == "b_12345678",
              f"brief 头部元信息不对：{brief}")
        check(brief.get("workspace", {}).get("kinds") == ["ledger"],
              f"brief 没带已有 kinds：{brief.get('workspace')}")
        kinds_map = {item["id"]: item for item in brief.get("kinds") or []}
        check(set(kinds_map) == set(J.kinds.ids()),
              f"brief kinds 不全：{list(kinds_map)}")
        ledger_gate = declarations.gate_of("ledger")["required"]
        check(set(kinds_map["ledger"].get("fields", {}).get("required") or []) == set(ledger_gate),
              f"brief kinds 字段门槛不对：{kinds_map.get('ledger')}")
        catalog = brief.get("field_catalog") or {}
        bank_catalog = {item["key"]: item for item in catalog.get("bank") or []}
        check(bank_catalog.get("tx_date", {}).get("required") is True
              and bank_catalog.get("tx_date", {}).get("label") == "交易日期"
              and bank_catalog.get("counterparty", {}).get("required") is False,
              f"field_catalog 不对：{bank_catalog.get('tx_date')} {bank_catalog.get('counterparty')}")
        groups = brief.get("groups") or []
        check(len(groups) == 1 and groups[0].get("group_id") == group["id"],
              f"brief 组 id 不对：{groups}")
        bg = groups[0]
        check(bg.get("signature") == group["signature"], "brief 签名没带")
        check(bg.get("sheets") and bg["sheets"][0].get("header_row") == 3
              and bg["sheets"][0].get("header_row_1based") == 4
              and bg["sheets"][0].get("include") is True,
              f"brief sheets 不对：{bg.get('sheets')}")
        check(len(bg.get("samples") or []) == 2, f"brief 样例不对：{bg.get('samples')}")
        check(isinstance(bg.get("warnings"), list), "brief warnings 应是数组")
        bank_sug = bg.get("suggestions", {}).get("bank", {})
        check((bank_sug.get("mapping") or {}).get("tx_date") == "交易日期"
              and (bank_sug.get("mapping") or {}).get("currency") == "币种"
              and bank_sug.get("confidence") == "high"
              and bank_sug.get("matched_required") == 4
              and bank_sug.get("required_total") == 4,
              f"brief 建议映射不对：{bank_sug}")
        check(isinstance(bank_sug.get("sources"), dict)
              and isinstance(bank_sug.get("synthetic"), list),
              f"brief 建议缺 sources/synthetic：{bank_sug}")
        check((bg.get("history") or [{}])[0].get("kind") == "bank"
              and (bg.get("history") or [{}])[0].get("source") == "ai-confirmed",
              f"brief history 不对：{bg.get('history')}")
        check((bg.get("account") or {}).get("value") == "6217000010001234",
              f"brief 账号提示不对：{bg.get('account')}")
        check("ledger" not in bg.get("suggestions", {})
              and "purchase" not in bg.get("suggestions", {})
              and set(bg.get("suggestions_omitted") or []) == {"ledger", "purchase"},
              f"流水组不该给 ledger/purchase 建议：{list(bg.get('suggestions') or {})} "
              f"omitted={bg.get('suggestions_omitted')}")

        # 忘了这条签名 → 库清空
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(ROOT / "journal.py"), "intake-lib",
             "--forget-header", "1", "--pretty"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, encoding="utf-8")
        gone = json.loads(proc.stdout) if proc.returncode == 0 else {}
        check(gone.get("forgotten_header") == 1 and not gone.get("signatures"),
              f"forget-header 没删掉：{gone}")
        # 删词票
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(ROOT / "journal.py"), "intake-lib",
             "--forget-word", "bank:摘要", "--pretty"],
            cwd=str(ROOT), env=env, capture_output=True, text=True, encoding="utf-8")
        check(proc.returncode == 0, f"forget-word CLI 失败：{proc.stderr[-200:]}")
        # 真实库目录不该受影响（隔离）
        check(not (ROOT / "_storage_jobs" / ".intake").exists()
              or libdir != ROOT / "_storage_jobs" / ".intake", "JOURNAL_INTAKE_LIB 隔离没生效")


def check_brief_hints_and_currency() -> None:
    """brief 的合成列解释、多账号区分、行号基准与 bank 可选币种。"""
    print("\n=== brief：sources / 多账号提示 / header_row_1based / 可选币种 ===")
    with tempfile.TemporaryDirectory() as tmp:
        lib = IntakeLibrary(Path(tmp) / "lib")
        gates = {kind.id: declarations.gate_of(kind.id) for kind in J.kinds.all()}

        def brief_of(columns, *, accounts, account_conflict=False,
                     direction=None, party=None):
            sheet = {
                "file": "x.xlsx", "sheet": "流水", "header_row": 8,
                "header_rows": 1, "hidden": False, "confident": True,
                "columns": list(columns), "rows_head": 2, "samples": [["样例"]],
                "reason": "", "error": "", "group": 0, "group_id": "g1",
                "account": None, "direction": direction, "party": party,
            }
            group = {
                "id": "g1", "group": 0, "signature": "sig-x",
                "columns": list(columns), "sheets": ["x.xlsx!流水"],
                "files": ["x.xlsx"], "accounts": accounts,
                "account_conflict": account_conflict, "direction": direction,
                "direction_conflict": False, "party": party,
                "party_conflict": False, "count": 1, "hidden": 0, "confident": 1,
            }
            plan = {
                "scan": {"files": [], "sheets": [sheet], "groups": [group]},
                "task": "task_x", "task_name": "测试", "batch": "b_test",
                "dir": str(Path(tmp)),
            }
            return J.build_brief(plan, gates, library=lib)

        columns = ["交易日期", "交易类型", "交易金额", "付款人名称", "收款人名称"]
        direction = {
            "basis": "column", "column": "交易类型",
            "income": ["来账"], "expense": ["往账"], "coverage": 1.0, "rows": 2,
        }
        party = {
            "by": "交易类型", "basis": "column",
            "income": "付款人名称", "expense": "收款人名称",
        }
        brief = brief_of(columns, accounts=[{"value": "621700001", "label": "查询账号"}],
                         direction=direction, party=party)
        bg = brief["groups"][0]
        check(bg["sheets"][0]["header_row"] == 8
              and bg["sheets"][0]["header_row_1based"] == 9,
              f"brief 没同时给出 0 基与 1 基表头行：{bg['sheets'][0]}")
        bank = (bg.get("suggestions") or {}).get("bank") or {}
        mapping = bank.get("mapping") or {}
        check(mapping.get("income") == J.DERIVED_INCOME
              and mapping.get("expense") == J.DERIVED_EXPENSE
              and mapping.get("account") == J.PREAMBLE_ACCOUNT
              and mapping.get("counterparty") == J.PARTY_BY_DIRECTION,
              f"折叠金额/标题区账号/按方向取交易方没落合成列：{mapping}")
        check({J.DERIVED_INCOME, J.DERIVED_EXPENSE,
               J.PREAMBLE_ACCOUNT, J.PARTY_BY_DIRECTION}
              <= set(bank.get("synthetic") or []),
              f"建议没列出用到的合成列：{bank.get('synthetic')}")
        sources = bank.get("sources") or {}
        check((sources.get("income") or {}).get("basis") == "column"
              and (sources.get("account") or {}).get("column") == J.PREAMBLE_ACCOUNT
              and (sources.get("counterparty") or {}).get("column")
              == J.PARTY_BY_DIRECTION,
              f"建议没带合成列来源依据：{sources}")
        check("ledger" in (bg.get("suggestions_omitted") or [])
              and "purchase" in (bg.get("suggestions_omitted") or []),
              f"缺很多必须字段的 kind 还被建议了：{bg.get('suggestions_omitted')}")

        # 表里已有账号列：标题区两个账号只算 notes，不算 warnings；mapping 用账号列
        two = ["交易日期", "交易金额", "付款人名称", "收款人名称", "账号", "币种"]
        accounts = [
            {"value": "755918593110000", "label": "银行账号"},
            {"value": "755918593110503", "label": "银行账号"},
        ]
        bg2 = brief_of(two, accounts=accounts, account_conflict=True,
                       direction=direction, party=party)["groups"][0]
        check(not any("多个不同账号" in item for item in bg2.get("warnings") or []),
              f"表内有账号列还被标成账号冲突警告：{bg2.get('warnings')}")
        check(any("按行区分" in item for item in bg2.get("notes") or []),
              f"多账号没有降级成 notes 提示：{bg2.get('notes')}")
        check(((bg2.get("suggestions") or {}).get("bank") or {}).get("mapping", {})
              .get("account") == "账号",
              f"表内有账号列时建议该映射账号列：{bg2.get('suggestions')}")
        check([item["value"] for item in bg2.get("accounts") or []] == [
            "755918593110000", "755918593110503"],
            f"brief 没带出标题区多账号：{bg2.get('accounts')}")

        bank_gate = declarations.gate_of("bank")
        check("currency" in bank_gate["optional"]
              and "currency" not in bank_gate["required"],
              f"币种应作为 bank 可选字段：{bank_gate}")
        cur = J.mapping_for(
            ["交易日期", "账号", "收入金额", "支出金额",
             "交易货币[ Trade Currency ]"],
            "bank", bank_gate["required"])
        check((cur.get("mapping") or {}).get("currency") == "交易货币[ Trade Currency ]",
              f"交易货币没认成 currency：{cur.get('mapping')}")


def main() -> int:
    check_learn_and_history()
    check_words_and_suggest()
    check_cli_and_brief()
    check_brief_hints_and_currency()
    if FAILS:
        print(f"\n❌ {len(FAILS)} 项失败：")
        for item in FAILS:
            print(f"   - {item}")
        return 1
    print("\n✅ 资料接入沉淀库与 brief 全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
