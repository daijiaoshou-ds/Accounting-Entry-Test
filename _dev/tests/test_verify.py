# -*- coding: utf-8 -*-
"""字段组校验（`journal_io.verify` + CLI `journal verify`）。

钉住的规则：

  - 契约：未知 kind / 未知字段 key / 映射到不存在的列 / 缺必须字段 → error；
  - 合成列（账号(标题区) / 收入金额(折算) / 对方名称(按方向)）允许；
  - 试读：日期/金额全解析失败 → error；部分失败 → warning；映射到同一列 → warning；
    必须字段样本全空 → warning；无数据行 → warning；
  - 采样上限：最多 3 张参与表 × 前 200 行，不读全表；
  - CLI `journal verify` 注入 features 的门槛并输出同样结构。

用法：
    .venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_verify.py
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import journal_io as J  # noqa: E402
from features import declarations  # noqa: E402
from journal_io import verify as V  # noqa: E402

FAILS: list[str] = []


def check(ok: bool, message: str) -> None:
    if not ok:
        FAILS.append(message)


LEDGER_HEADER = ["凭证号", "制单日期", "一级科目", "明细科目", "摘要",
                 "借方金额", "贷方金额", "制单人"]
LEDGER_MAPPING = {
    "voucher_id": "凭证号", "date": "制单日期", "subject_l1": "一级科目",
    "subject_l2": "明细科目", "summary": "摘要", "debit": "借方金额",
    "credit": "贷方金额", "maker": "制单人",
}


def _write(path: Path, sheets: dict) -> None:
    with pd.ExcelWriter(path) as writer:
        for name, rows in sheets.items():
            pd.DataFrame(rows).to_excel(writer, sheet_name=name,
                                        index=False, header=False)


def _ledger_row(i: int, *, day=None, debit="100", maker="张三") -> list:
    return [f"记-{i}", day if day is not None else "2025-01-05",
            "银行存款", "银行存款-建行", "收款", debit, "0", maker]


def _group(book: Path, sheet: str = "账", *, mapping=None, columns=None,
           kind: str = "ledger", header_row: int = 0, group_id: str = "g1",
           extra_sheets: list | None = None) -> dict:
    return {
        "group_id": group_id,
        "kind": kind,
        "columns": columns if columns is not None else LEDGER_HEADER,
        "mapping": LEDGER_MAPPING if mapping is None else mapping,
        "sheets": extra_sheets if extra_sheets is not None else [{
            "path": str(book), "file": book.name, "sheet": sheet,
            "header_row": header_row, "header_rows": 1, "include": True,
        }],
    }


def _requirements() -> dict:
    return {k.id: declarations.gate_of(k.id)["required"] for k in J.kinds.all()}


def _verify(groups: list, **extra) -> dict:
    return V.verify({"groups": groups, **extra}, requirements=_requirements())


def _codes(result: dict, group_index: int = 0, key: str = "errors") -> list:
    return [item.get("code") for item in result["groups"][group_index][key]]


def check_contract() -> None:
    print("\n=== 契约：kind / 字段 key / 列 / 必须字段 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "账.xlsx"
        _write(book, {"账": [LEDGER_HEADER, _ledger_row(1)]})

        missing = _verify([_group(book, mapping={
            k: v for k, v in LEDGER_MAPPING.items() if k != "maker"})])
        check(not missing["ok"], "缺必须字段应该不通过")
        item = next(e for e in missing["errors"] if e["code"] == "missing_required")
        check(item["field"] == "maker" and "制单人" in item["message"],
              f"缺必须字段报错不对：{item}")

        bad_key = _verify([_group(book, mapping={**LEDGER_MAPPING, "bogus": "凭证号"})])
        check(any(e["code"] == "unknown_field" and e.get("field") == "bogus"
                  for e in bad_key["errors"]),
              f"未知字段 key 没报出来：{bad_key['errors']}")

        bad_col = _verify([_group(book, mapping={**LEDGER_MAPPING, "summary": "不存在的列"})])
        check(any(e["code"] == "unknown_column" and "没有的列" in e["message"]
                  for e in bad_col["errors"]),
              f"映射到不存在的列没报出来：{bad_col['errors']}")

        unknown_kind = _verify([_group(book, kind="nope")])
        check(_codes(unknown_kind) == ["unknown_kind"],
              f"未知 kind 没报对：{unknown_kind}")

        no_sheets = _verify([_group(book, extra_sheets=[])])
        check("no_sheets" in _codes(no_sheets),
              f"没有参与表没报错：{no_sheets}")

        # 合成列在流水里是合法的（读表时兑现），不按「列不存在」拒
        synth_header = ["交易日期", "交易类型", "交易金额", "付款人名称", "收款人名称"]
        synth_map = {
            "tx_date": "交易日期", "account": J.PREAMBLE_ACCOUNT,
            "income": J.DERIVED_INCOME, "expense": J.DERIVED_EXPENSE,
            "counterparty": J.PARTY_BY_DIRECTION,
            "amount": "交易金额", "dc_flag": "交易类型",
        }
        synth_book = Path(tmp) / "来账往账.xlsx"
        _write(synth_book, {"流水": [
            ["某银行流水"],
            ["查询账号", "6217000010001234"],
            [],
            synth_header,
            ["2025-01-03", "来账", 1000, "甲公司", "本公司"],
            ["2025-01-04", "往账", 200, "本公司", "乙公司"],
        ]})
        synth = _verify([_group(
            synth_book, "流水", kind="bank", columns=synth_header,
            mapping=synth_map, header_row=3)], )
        # _group 默认 mapping 参数；这里 mapping 已显式给；sheet header_row 需 3
        check(synth["ok"], f"流水合成列映射该通过：{synth}")


def check_trial() -> None:
    print("\n=== 试读：日期/金额解析、重复列、空列、无数据行 ===")
    with tempfile.TemporaryDirectory() as tmp:
        # 日期部分失败 1/10（10%）→ warning；不是 error
        partial = Path(tmp) / "部分坏日期.xlsx"
        rows = [LEDGER_HEADER] + [
            _ledger_row(i, day="不是日期" if i == 0 else "2025-01-05")
            for i in range(10)
        ]
        _write(partial, {"账": rows})
        res = _verify([_group(partial)])
        check(res["ok"], f"部分日期坏不该是 error：{res['errors']}")
        check(any(w["code"] == "date_parse_low" for w in res["warnings"]),
              f"部分日期坏该有 warning：{res['warnings']}")

        # 日期全坏 → error
        all_bad = Path(tmp) / "全坏日期.xlsx"
        rows = [LEDGER_HEADER] + [_ledger_row(i, day="不是日期") for i in range(5)]
        _write(all_bad, {"账": rows})
        res = _verify([_group(all_bad)])
        check(any(e["code"] == "date_parse_fail" for e in res["errors"]),
              f"日期全坏该 error：{res}")

        # 金额全坏 → error（日期保持好）
        bad_money = Path(tmp) / "全坏金额.xlsx"
        rows = [LEDGER_HEADER] + [_ledger_row(i, debit="坏金额") for i in range(5)]
        _write(bad_money, {"账": rows})
        res = _verify([_group(bad_money)])
        check(any(e["code"] == "money_parse_fail" for e in res["errors"]),
              f"金额全坏该 error：{res}")

        # 金额部分坏 1/10 → warning
        partial_money = Path(tmp) / "部分坏金额.xlsx"
        rows = [LEDGER_HEADER] + [
            _ledger_row(i, debit="坏金额" if i == 0 else "1,000.50")
            for i in range(10)
        ]
        _write(partial_money, {"账": rows})
        res = _verify([_group(partial_money)])
        check(res["ok"] and any(w["code"] == "money_parse_low" for w in res["warnings"]),
              f"金额部分坏该 warning：{res}")

        # 必须字段样本全空 → warning（不挡）
        empty = Path(tmp) / "制单人空.xlsx"
        rows = [LEDGER_HEADER] + [_ledger_row(i, maker="") for i in range(3)]
        _write(empty, {"账": rows})
        res = _verify([_group(empty)])
        check(res["ok"] and any(w["code"] == "required_empty" and w.get("field") == "maker"
                                for w in res["warnings"]),
              f"必须字段全空该 warning：{res}")

        # 两个字段映射到同一列 → warning
        dup = Path(tmp) / "重复列.xlsx"
        _write(dup, {"账": [LEDGER_HEADER, _ledger_row(1)]})
        res = _verify([_group(dup, mapping={
            **LEDGER_MAPPING, "credit": "借方金额"})])
        check(res["ok"] and any(w["code"] == "duplicate_column" for w in res["warnings"]),
              f"重复映射列该 warning：{res}")

        # 没有数据行 → warning
        no_rows = Path(tmp) / "无数据.xlsx"
        _write(no_rows, {"账": [LEDGER_HEADER]})
        res = _verify([_group(no_rows)])
        check(any(w["code"] == "no_rows" for w in res["warnings"]),
              f"没有数据行该 warning：{res}")

        # 文件不存在 → error，且不崩
        missing_file = _group(Path(tmp) / "不存在.xlsx")
        res = _verify([missing_file])
        check(not res["ok"] and any(e["code"] == "read_failed" for e in res["errors"]),
              f"文件不存在该 error：{res}")


def check_sampling_cap() -> None:
    print("\n=== 采样上限：前 200 行 / 最多 3 张表 ===")
    with tempfile.TemporaryDirectory() as tmp:
        # 前 200 行好、后 50 行坏：默认只看 200 行 → 不报日期解析失败
        big = Path(tmp) / "长表.xlsx"
        rows = [LEDGER_HEADER]
        for i in range(200):
            rows.append(_ledger_row(i))
        for i in range(50):
            rows.append(_ledger_row(i, day="坏日期"))
        _write(big, {"账": rows})
        res = _verify([_group(big)])
        check(res["ok"] and not any(w["code"].startswith("date_parse") for w in res["warnings"]),
              f"默认采样超了 200 行或读到了坏行：{res}")
        # 传更大的 sample_rows 也只能看 200 行
        res = _verify([_group(big)], sample_rows=999)
        check(res["ok"] and not any(w["code"].startswith("date_parse") for w in res["warnings"]),
              f"sample_rows 没被夹在 200：{res}")

        # 4 张表：前 3 张好，第 4 张全坏；最多只试读 3 张
        sheets = {
            "好1": [LEDGER_HEADER, _ledger_row(1)],
            "好2": [LEDGER_HEADER, _ledger_row(2)],
            "好3": [LEDGER_HEADER, _ledger_row(3)],
            "坏4": [LEDGER_HEADER, _ledger_row(4, day="坏日期")],
        }
        four = Path(tmp) / "四张表.xlsx"
        _write(four, sheets)
        group = _group(four, extra_sheets=[
            {"path": str(four), "file": four.name, "sheet": name,
             "header_row": 0, "header_rows": 1, "include": True}
            for name in ["好1", "好2", "好3", "坏4"]
        ])
        res = _verify([group])
        check(res["ok"], f"只该试读前 3 张表，第 4 张坏不该挡：{res}")
        # sample_sheets 传更大也夹在 3
        res = _verify([group], sample_sheets=99)
        check(res["ok"], f"sample_sheets 没被夹在 3：{res}")
        # 把坏表放第一张就会报
        bad_first = Path(tmp) / "四张表坏在前.xlsx"
        _write(bad_first, {"坏": [LEDGER_HEADER, _ledger_row(0, day="坏日期")],
                           **sheets})
        group2 = _group(bad_first, extra_sheets=[
            {"path": str(bad_first), "file": bad_first.name, "sheet": name,
             "header_row": 0, "header_rows": 1, "include": True}
            for name in ["坏", "好1", "好2", "好3"]
        ])
        res = _verify([group2])
        check(not res["ok"] and any(e["code"] == "date_parse_fail" for e in res["errors"]),
              f"第一张坏表该被抓到：{res}")


def check_cli() -> None:
    print("\n=== CLI journal verify（注入门槛） ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "账.xlsx"
        _write(book, {"账": [LEDGER_HEADER, _ledger_row(1)]})
        plan = {"groups": [_group(book, mapping={
            k: v for k, v in LEDGER_MAPPING.items() if k != "maker"})]}
        plan_file = Path(tmp) / "plan.json"
        plan_file.write_text(json.dumps(plan, ensure_ascii=False), encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(ROOT / "journal.py"), "verify",
             str(plan_file), "--pretty"],
            cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8")
        value = {}
        try:
            value = json.loads(proc.stdout)
        except json.JSONDecodeError:
            pass
        check(proc.returncode == 1, f"校验不过应返回非 0：{proc.returncode} {proc.stderr[-200:]}")
        check(value.get("ok") is False, f"CLI 输出 ok 不对：{value}")
        flat = value.get("errors") or []
        check(any(e.get("code") == "missing_required"
                  and "制单人" in str(e.get("message")) for e in flat),
              f"CLI 没注入门槛：{flat}")
        group_row = (value.get("groups") or [{}])[0]
        check({"group_id", "errors", "warnings"} <= set(group_row),
              f"CLI 输出形状不全：{group_row}")


def main() -> int:
    check_contract()
    check_trial()
    check_sampling_cap()
    check_cli()
    if FAILS:
        print(f"\n❌ {len(FAILS)} 项失败：")
        for item in FAILS:
            print(f"   - {item}")
        return 1
    print("\n✅ 字段校验 + 试读全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
