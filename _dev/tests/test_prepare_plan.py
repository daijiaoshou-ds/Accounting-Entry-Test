# -*- coding: utf-8 -*-
"""配账计划：多张同表头的 sheet 拼成一份账（`journal prepare --plan`）。

钉的是"按确认过的读法读"：计划里给哪张表、第几行，就按哪一行读，不再
自己探一遍；同一组只能拼同表头的表，列名不一致要报出来而不是悄悄错位。

用法：
    venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_prepare_plan.py
"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from jobflow.prepare import read_plan  # noqa: E402

fails = []
HEAD = ["凭证号", "制单日期", "一级科目", "明细科目", "摘要",
        "借方金额", "贷方金额", "制单人"]
MAPPING = {
    "voucher_id": "凭证号", "date": "制单日期", "subject_l1": "一级科目",
    "subject_l2": "明细科目", "summary": "摘要", "debit": "借方金额",
    "credit": "贷方金额", "maker": "制单人",
}


def check(cond, msg):
    if not cond:
        fails.append(msg)


def _sheet(rows, header=None):
    return [["某某公司序时账"], ["期间：2025"], [], list(header or HEAD)] + rows


def _write(path, sheets):
    from openpyxl import Workbook
    wb = Workbook()
    first = True
    for name, rows in sheets.items():
        ws = wb.active if first else wb.create_sheet(name)
        first = False
        ws.title = name
        for row in rows:
            ws.append(row)
    wb.save(path)


def check_read_plan():
    print("\n=== 两张同表头的表拼成一份账 ===")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        book = root / "账两月.xlsx"
        _write(book, {
            "1月": _sheet([
                ["记-1", "2025-01-05", "银行存款", "银行存款-建行", "收款",
                 100, 0, "张三"],
                ["记-1", "2025-01-05", "管理费用", "管理费用-办公费", "付款",
                 0, 100, "张三"],
            ]),
            "2月": _sheet([
                ["记-2", "2025-02-05", "银行存款", "银行存款-建行", "收款",
                 200, 0, "李四"],
                ["记-2", "2025-02-05", "原材料", "原材料-钢材", "付款",
                 0, 200, "李四"],
            ]),
        })
        # 相对路径按计划文件所在目录解析：工作区里存的是相对路径也能读
        plan = {
            "kind": "ledger",
            "sheets": [
                {"file": book.name, "sheet": "1月", "header_row": 3, "header_rows": 1},
                {"file": book.name, "sheet": "2月", "header_row": 3, "header_rows": 1},
            ],
            "mapping": MAPPING,
        }
        plan_path = root / "prepare.json"
        plan_path.write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")

        journal = read_plan(plan_path)
        check(len(journal) == 4, f"该拼出 4 行，实得 {len(journal)}")
        check(list(journal.df.columns) == HEAD,
              f"原列原序该保留：{list(journal.df.columns)}")
        check(journal.schema.mapping == MAPPING,
              f"映射不对：{journal.schema.mapping}")
        check(journal.schema.sheet == "1月,2月",
              f"来源 sheet 不对：{journal.schema.sheet}")
        check(journal.schema.header_row == 3, "表头行没带过来")
        check(journal.df["凭证号"].tolist() == ["记-1", "记-1", "记-2", "记-2"],
              f"行序不对：{journal.df['凭证号'].tolist()}")

        # 计划里没确认表头行：直接报错，别拿 0 硬读
        bad = dict(plan, sheets=[{"file": book.name, "sheet": "1月"}])
        plan_path.write_text(json.dumps(bad, ensure_ascii=False), encoding="utf-8")
        try:
            read_plan(plan_path)
        except ValueError as exc:
            check("没确认表头行" in str(exc), f"报错文案不对：{exc}")
        else:
            check(False, "缺 header_row 的计划该报错")

        # 同一组拼不同表头：报错，不悄悄错位
        other = root / "多一列.xlsx"
        _write(other, {"3月": _sheet(
            [["记-3", "2025-03-05", "银行存款", "银行存款-建行", "收款",
              300, 0, "王五", ""]],
            header=HEAD + ["备注"],
        )})
        mixed = dict(plan, sheets=[
            {"file": book.name, "sheet": "1月", "header_row": 3, "header_rows": 1},
            {"file": other.name, "sheet": "3月", "header_row": 3, "header_rows": 1},
        ])
        plan_path.write_text(json.dumps(mixed, ensure_ascii=False), encoding="utf-8")
        try:
            read_plan(plan_path)
        except ValueError as exc:
            check("列名和第一张表不一致" in str(exc), f"报错文案不对：{exc}")
        else:
            check(False, "列名不一致的同组表该报错")


def check_cli_plan():
    print("\n=== journal prepare --plan ===")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        book = root / "账.xlsx"
        _write(book, {"1月": _sheet([
            ["记-1", "2025-01-05", "银行存款", "银行存款-建行", "收款",
             100, 0, "张三"],
            ["记-1", "2025-01-05", "管理费用", "管理费用-办公费", "付款",
             0, 100, "张三"],
        ])})
        plan = {"kind": "ledger", "sheets": [
            {"file": str(book), "sheet": "1月", "header_row": 3, "header_rows": 1},
        ], "mapping": MAPPING}
        plan_path = root / "prepare.json"
        plan_path.write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")
        out = root / "out"

        proc = subprocess.run(
            [str(ROOT / "venv" / "Scripts" / "python.exe"), "-X", "utf8",
             str(ROOT / "journal.py"), "prepare", "--plan", str(plan_path),
             "--out", str(out), "--gate"],
            cwd=ROOT, capture_output=True, text=True, encoding="utf-8")
        check(proc.returncode == 0, f"CLI 失败：{proc.stderr[-500:]}")
        line = next((text for text in reversed(proc.stdout.splitlines())
                     if text.startswith("RESULT ")), "")
        check(bool(line), f"CLI 没输出 RESULT：{proc.stdout[-300:]}")
        if line:
            value = json.loads(line[len("RESULT "):])
            check(value.get("ok"), f"ok 不对：{value}")
            check(value.get("rows") == 2, f"行数不对：{value.get('rows')}")
            check((out / "raw.parquet").exists(), "没落 raw.parquet")
            check((out / "schema.json").exists(), "没落 schema.json")
            check((out / "combo.json").exists(), "没落 combo.json")
            raw = pd.read_parquet(out / "raw.parquet")
            check(len(raw) == 2, f"parquet 行数不对：{len(raw)}")
            schema = json.loads((out / "schema.json").read_text(encoding="utf-8"))
            check(schema.get("sheet") == "1月", f"schema 没记 sheet：{schema}")


def main() -> int:
    check_read_plan()
    check_cli_plan()
    print("\n" + "=" * 70)
    if fails:
        print(f"❌ {len(fails)} 项失败：")
        for item in fails:
            print(f"   - {item}")
        return 1
    print("✅ 配账计划全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
