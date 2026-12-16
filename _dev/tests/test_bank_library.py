# -*- coding: utf-8 -*-
"""银行流水全局库：表头映射（签名级 + 词级）与账号台账。

    ① 签名映射      存/读/人工优先（auto 不覆盖 manual）
    ② 词级投票      同一列名投给两个字段按票数取多数；占位列（列3）不进库
    ③ 账号台账      归一化后查；auto 不静默改掉人工确认的科目
    ④ 探针用库补缺  签名命中 → 补全字段，记进 from_library
    ⑤ 学习闭环      人工改映射 → 写库 + 投词票 → 下次同表头自动参与
    ⑥ 删            库必须看得见也改得掉
    ⑦ CLI           journal bank-lib 能列能删
    ⑧ 内置种子      已知银行整行签名 → 映射；学到之后盖过种子

用法：
    .venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_bank_library.py
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import pandas as pd  # noqa: E402

import journal_io  # noqa: E402
from journal_io import AccountBook, HeaderLibrary, learn_bank_plan, plan_of, probe_bank  # noqa: E402

fails = []


def check(cond, msg):
    if not cond:
        fails.append(msg)


def write_book(path: Path, rows):
    pd.DataFrame(rows).to_excel(path, index=False, header=False)


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "lib"
        lib = HeaderLibrary(root)
        book = AccountBook(root)

        print("=== ① 表头映射：签名级 ===")
        columns = ["账务日", "账号", "对方户名", "收入", "支出"]
        signature = "|".join(columns)
        mapping = {"tx_date": "账务日", "account": "账号",
                   "counterparty": "对方户名", "income": "收入", "expense": "支出"}
        lib.remember_header(signature, columns, mapping, source="manual")
        entry = lib.header(signature)
        check(entry and entry["mapping"] == mapping,
              f"签名映射没存住：{entry}")
        # auto 不能覆盖人工确认过的
        lib.remember_header(signature, columns, {"tx_date": "日期"}, source="auto")
        check(lib.header(signature)["mapping"]["tx_date"] == "账务日",
              f"auto 覆盖了人工映射：{lib.header(signature)}")
        check(lib.header(signature)["hits"] == 2, "命中次数没累计")

        print("=== ② 词级投票 ===")
        lib.remember_word("账务日", "tx_date")
        lib.remember_word("账务日", "tx_date")
        lib.remember_word("账务日", "serial_no")
        check(lib.hint("账务日") == "tx_date", f"按票数该取 tx_date：{lib.hint('账务日')}")
        check(lib.word_hints(["账务日"], taken={"tx_date"}) == {},
              "已被占用的字段不该再给词级建议")
        lib.remember_word("列3", "tx_date")
        check(lib.hint("列3") == "", "占位列（列3）不该进库")

        print("=== ③ 账号台账 ===")
        subject = "银行存款-招行755918593110503"
        book.remember("7559 1859 3110 503", subject, bank="招商银行", source="manual")
        check(book.subject_of("755918593110503") == subject,
              f"账号没归一化就查不到：{book.subject_of('755918593110503')}")
        book.remember("755918593110503", "银行存款-别的户", source="auto")
        check(book.subject_of("755918593110503") == subject,
              f"auto 改掉了人工确认的科目：{book.get('755918593110503')}")
        check(int(book.get("755918593110503")["conflicts"]) == 1,
              "自动认出的不同科目该记冲突票")
        book.remember("755918593110503", "银行存款-新户", source="manual")
        check(book.subject_of("755918593110503") == "银行存款-新户",
              "人工确认该能改判")

        print("=== ④ 探针用库补缺 ===")
        path = Path(tmp) / "流水.xlsx"
        write_book(path, [
            columns,
            ["2025-01-03", "442501000056", "甲", 100, 0],
            ["2025-01-04", "442501000056", "乙", 0, 50],
        ])
        item = plan_of(probe_bank([{"path": str(path), "name": path.name}],
                                  library=lib))["sheets"][0]
        check(item["mapping"].get("tx_date") == "账务日",
              f"签名命中却没补上 tx_date：{item['mapping']}")
        check("tx_date" in item["from_library"],
              f"该记下哪些字段来自库：{item['from_library']}")
        check(item["include"], f"补全后该参与：{item['reason']}")

        print("=== ⑤ 学习闭环：改映射 → 写库 → 下次自动 ===")
        fresh = Path(tmp) / "lib2"
        lib2 = HeaderLibrary(fresh)
        other = Path(tmp) / "另一份.xlsx"
        write_book(other, [
            ["账务日", "银行账号", "交易方", "贷方金额", "借方金额"],
            ["2025-02-01", "755918593110503", "丙", 10, 0],
        ])
        auto_plan = plan_of(probe_bank([{"path": str(other), "name": other.name}],
                                       library=lib2))
        check(not auto_plan["sheets"][0]["include"],
              f"没映射（缺日期）时不该参与：{auto_plan['sheets'][0]['reason']}")

        manual_plan = plan_of(probe_bank(
            [{"path": str(other), "name": other.name}], library=lib2,
            options={other.name: {"mapping": {"tx_date": "账务日"}}}))
        check(manual_plan["sheets"][0]["include"],
              f"人工补了日期该参与：{manual_plan['sheets'][0]['reason']}")
        learned = learn_bank_plan(manual_plan, root=fresh)
        check(learned["headers"] == 1 and learned["words"] >= 1,
              f"学习数量不对：{learned}")
        check(lib2.hint("账务日") == "tx_date",
              f"改过的列名没投词票：{lib2.words()}")

        again = plan_of(probe_bank([{"path": str(other), "name": other.name}],
                                   library=lib2))["sheets"][0]
        check(again["include"] and again["mapping"].get("tx_date") == "账务日",
              f"学完之后该自动参与：{again['mapping']} / {again['reason']}")
        check(again["from_library"], "第二次该标明来自库")

        print("=== ⑥ 删：库看得见也改得掉 ===")
        check(lib2.forget_header(again["signature"]), "删签名失败")
        check(lib2.header(again["signature"]) is None, "删除后还能查到")
        check(lib2.forget_word("账务日"), "删词级失败")
        check(lib2.hint("账务日") == "", "删除后还有词级建议")
        check(book.forget("755918593110503"), "删账号失败")
        check(book.subject_of("755918593110503") == "", "删除后还能查到账号")

        print("=== ⑦ CLI：journal bank-lib ===")
        env = dict(os.environ, JOURNAL_BANK_LIB=str(root))
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(ROOT / "journal.py"),
             "bank-lib", "--accounts-only"],
            capture_output=True, text=True, env=env, cwd=str(ROOT))
        check(proc.returncode == 0, f"bank-lib 跑失败：{proc.stderr[-300:]}")
        line = next((row for row in proc.stdout.splitlines() if row.startswith("RESULT ")), "")
        payload = json.loads(line[len("RESULT "):]) if line else {}
        check(payload.get("root") == str(root), f"库目录不对：{payload.get('root')}")
        check(isinstance(payload.get("accounts"), list), "该返回账号台账")

        print("=== ⑧ 内置种子：新机器第一跑少确认一次 ===")
        from journal_io.bank_seed import CMB_COLUMNS
        seed_signature = "|".join(CMB_COLUMNS)
        seeded = HeaderLibrary(Path(tmp) / "lib_seed")
        check((seeded.header(seed_signature) or {}).get("source") == "seed",
              "内置种子没生效")
        check((seeded.header(seed_signature) or {}).get("mapping", {}).get("account")
              == "账号", "种子映射不对")
        seeded.remember_header(seed_signature, CMB_COLUMNS,
                               (seeded.header(seed_signature) or {})["mapping"])
        check(seeded.header(seed_signature)["source"] != "seed",
              "学到之后该盖过种子")

    print("\n" + "=" * 70)
    if fails:
        print(f"❌ {len(fails)} 项失败：")
        for item in fails:
            print(f"   - {item}")
        return 1
    print("✅ 银行流水全局库全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
