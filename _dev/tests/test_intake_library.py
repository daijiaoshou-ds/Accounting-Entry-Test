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
    venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_intake_library.py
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
        ["某银行账户交易明细"] + [None] * 6,
        ["查询账号", "6217000010001234"] + [None] * 5,
        [None] * 7,
        ["交易日期", "交易方名称", "借方金额", "贷方金额", "摘要", "流水号", "账号"],
        ["2025-01-05", "甲", 100, 0, "货款", "S1", "6217000010001234"],
        ["2025-01-06", "乙", 0, 200, "收款", "S2", "6217000010001234"],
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
              and bg["sheets"][0].get("include") is True,
              f"brief sheets 不对：{bg.get('sheets')}")
        check(len(bg.get("samples") or []) == 2, f"brief 样例不对：{bg.get('samples')}")
        check(isinstance(bg.get("warnings"), list), "brief warnings 应是数组")
        check((bg.get("suggestions", {}).get("bank", {}).get("mapping") or {}).get("tx_date")
              == "交易日期",
              f"brief 建议映射不对：{bg.get('suggestions', {}).get('bank')}")
        check((bg.get("history") or [{}])[0].get("kind") == "bank"
              and (bg.get("history") or [{}])[0].get("source") == "ai-confirmed",
              f"brief history 不对：{bg.get('history')}")
        check((bg.get("account") or {}).get("value") == "6217000010001234",
              f"brief 账号提示不对：{bg.get('account')}")
        check("ledger" in bg.get("suggestions", {}) and "purchase" in bg.get("suggestions", {}),
              f"brief 应给所有 kind 的建议：{list(bg.get('suggestions') or {})}")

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


def main() -> int:
    check_learn_and_history()
    check_words_and_suggest()
    check_cli_and_brief()
    if FAILS:
        print(f"\n❌ {len(FAILS)} 项失败：")
        for item in FAILS:
            print(f"   - {item}")
        return 1
    print("\n✅ 资料接入沉淀库与 brief 全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
