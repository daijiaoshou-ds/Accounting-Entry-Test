# -*- coding: utf-8 -*-
"""资料接入 v8 · P0：扫描全部 Sheet + 按完整列名分组。

钉的是结构，不是实现：

- 12 个月的流水是**一种**表头，只该配一次；
- 一份文件里可以同时有账、流水、说明页，按完整列名分成不同的组；
- 表头可以不在第一行；改表头行会重新分组；
- CSV 的标题行只有 1 格，也不能让读表直接抛；
- 坏文件 / 空表逐条报，不中断整批；
- `mapping_for` 是纯函数，账和流水各用各的字段空间。

用法：
    .venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_intake.py
"""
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

fails = []


def check(cond, msg):
    if not cond:
        fails.append(msg)


# ============================================================================
# 夹具
# ============================================================================

LEDGER_HEADER = ["凭证号", "制单日期", "一级科目", "明细科目", "摘要",
                 "借方金额", "贷方金额", "制单人"]
LEDGER_ROWS = [
    ["记-1", "2025-01-05", "银行存款", "银行存款-建行", "收款", 100, 0, "张三"],
    ["记-1", "2025-01-05", "管理费用", "管理费用-办公费", "付款", 0, 100, "张三"],
]

BANK_HEADER = ["交易日期", "交易方名称", "借方金额", "贷方金额", "摘要",
               "流水号", "账号"]
BANK_ROWS = [
    ["2025-01-05", "甲", 100, 0, "货款", "S1", "442501000056"],
    ["2025-01-06", "乙", 0, 5000, "收款", "S2", "442501000056"],
]
BANK_MAP = {
    "tx_date": "交易日期", "counterparty": "交易方名称",
    "expense": "借方金额", "income": "贷方金额", "account": "账号",
}


def _bank_sheet(month: str = "2025-01") -> list:
    """表头在第 4 行（0 基 3）的流水：上面是标题、账户信息、空行。"""
    return [
        ["中国建设银行账户交易明细"] + [None] * 6,
        [f"账号：442501000056", "户名：某公司", f"期间：{month}"] + [None] * 4,
        [None] * 7,
        BANK_HEADER,
        *BANK_ROWS,
    ]


def _ledger_sheet() -> list:
    return [
        ["某某公司序时账"],
        ["期间：2025-01"],
        [None] * 8,
        LEDGER_HEADER,
        *LEDGER_ROWS,
    ]


def _write(path: Path, sheets: dict) -> None:
    with pd.ExcelWriter(path) as writer:
        for name, rows in sheets.items():
            pd.DataFrame(rows).to_excel(writer, sheet_name=name,
                                        index=False, header=False)


def _sheet(result: dict, name: str) -> dict:
    return next(item for item in result["sheets"] if item["sheet"] == name)


# ============================================================================
# ① 12 个月 = 一种表头 = 一个组
# ============================================================================

def check_twelve_months():
    print("\n=== 12 个月流水：一种表头，一个组 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "12个月.xlsx"
        _write(book, {f"{month}月": _bank_sheet(f"2025-{month:02d}")
                      for month in range(1, 13)})

        result = J.scan([book])
        check(len(result["groups"]) == 1,
              f"12 个月该只有 1 组，实得 {len(result['groups'])}")
        group = result["groups"][0]
        check(group["count"] == 12, f"组里该有 12 张表：{group['count']}")
        check(group["columns"] == BANK_HEADER,
              f"组的列名该按第一张表保留原序：{group['columns']}")
        check(len(group["sheets"]) == 12, f"sheet 清单不对：{group['sheets']}")
        check([item["value"] for item in group["accounts"]] == ["442501000056"],
              f"组里该带表头区找到的账号：{group['accounts']}")
        check(result["files"][0]["groups"] == 1,
              f"文件级组数不对：{result['files'][0]}")

        for item in result["sheets"]:
            check(item["header_row"] == 3,
                  f"{item['sheet']} 表头行不对：{item['header_row']}")
            check((item.get("account") or {}).get("value") == "442501000056",
                  f"{item['sheet']} 表头区账号没认出来：{item.get('account')}")
            check(item["columns"] == BANK_HEADER,
                  f"{item['sheet']} 列名不对：{item['columns']}")
            check(item["confident"], f"{item['sheet']} 表头该是有把握的")
            check(item["group"] == 0 and item["group_id"] == group["id"],
                  f"{item['sheet']} 没归到唯一的组")
            check(len(item["samples"]) == 2,
                  f"{item['sheet']} 该给两行样例：{item['samples']}")

        again = J.scan([book])
        check(again["groups"][0]["id"] == group["id"],
              "同一份文件两次扫描的组 id 该稳定")


# ============================================================================
# ② 一份文件里混着账、流水、说明页
# ============================================================================

def check_mixed_file():
    print("\n=== 混类型文件：账 + 流水 + 说明 → 3 组 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "混排.xlsx"
        _write(book, {
            "说明": [["本文件说明"], ["含序时账和银行流水"]],
            "序时账": _ledger_sheet(),
            "流水": _bank_sheet(),
            "空白": [],
        })

        result = J.scan([book])
        check(len(result["groups"]) == 3,
              f"该分出 3 组，实得 {len(result['groups'])}："
              f"{[g['columns'] for g in result['groups']]}")

        ledger = _sheet(result, "序时账")
        bank = _sheet(result, "流水")
        note = _sheet(result, "说明")
        blank = _sheet(result, "空白")

        check(ledger["header_row"] == 3,
              f"账的表头行不对：{ledger['header_row']}")
        check(ledger["columns"] == LEDGER_HEADER,
              f"账的列名不对：{ledger['columns']}")
        check(bank["header_row"] == 3,
              f"流水的表头行不对：{bank['header_row']}")
        check(bank["columns"] == BANK_HEADER,
              f"流水的列名不对：{bank['columns']}")
        check(ledger["group"] != bank["group"],
              "账和流水不该被并成一组")
        check(note["group"] >= 0 and not note["confident"],
              f"说明页该单独成组且标没把握：{note['group']} {note['confident']}")
        check(blank["group"] == -1 and blank["columns"] == []
              and blank["reason"] == "空表",
              f"空表不该进组：{blank}")


# ============================================================================
# ③ 封面在第一张的账：封面单独一组，明细的表头照常找到
# ============================================================================

def check_cover_first():
    print("\n=== 封面第一张：封面不被并进账 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "带封面.xlsx"
        _write(book, {
            "封面": [["某某公司序时账"], ["期间：2025-01"]],
            "明细": _ledger_sheet(),
        })

        result = J.scan([book])
        check(len(result["groups"]) == 2,
              f"该分出 2 组，实得 {len(result['groups'])}")
        cover = _sheet(result, "封面")
        detail = _sheet(result, "明细")
        check(detail["header_row"] == 3,
              f"明细表头行不对：{detail['header_row']}")
        check(detail["columns"] == LEDGER_HEADER,
              f"明细列名不对：{detail['columns']}")
        check(cover["group"] != detail["group"],
              "封面不该和账并成一组")
        check(not cover["confident"], "封面该标成没把握")


# ============================================================================
# ④ 表头在第 5 行（0 基 4）
# ============================================================================

def check_header_row_4():
    print("\n=== 表头在第 5 行 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "抬头长.xlsx"
        _write(book, {"明细": [
            ["招商银行交易明细"],
            ["账户名称：某公司"],
            ["账号：755918593110503"],
            [None] * 7,
            BANK_HEADER,
            *BANK_ROWS,
        ]})

        item = J.scan([book])["sheets"][0]
        check(item["header_row"] == 4,
              f"表头该在第 5 行（0 基 4），实际 {item['header_row']}")
        check(item["columns"] == BANK_HEADER,
              f"列名不对：{item['columns']}")
        check(item["confident"], "这张表表头该是有把握的")


# ============================================================================
# ⑤ CSV：标题行只有 1 格，不能让 pandas 直接抛
# ============================================================================

def check_csv_preamble():
    print("\n=== CSV 前置行长短不一 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "带标题流水.csv"
        lines = [
            "某银行流水",
            "账号：6222020000000000,户名：某公司",
            ",,,,,",
            ",".join(BANK_HEADER),
            "2025-01-05,甲,100,0,货款,S1,6222020000000000",
            "2025-01-06,乙,0,5000,收款,S2,6222020000000000",
        ]
        book.write_text("\n".join(lines), encoding="utf-8-sig")

        result = J.scan([book])
        item = result["sheets"][0]
        check(item["sheet"] == "", f"CSV 不该有 sheet 名：{item['sheet']!r}")
        check(item["header_row"] == 3,
              f"CSV 表头该在第 4 行，实际 {item['header_row']}")
        check(item["columns"] == BANK_HEADER,
              f"CSV 列名不对：{item['columns']}")
        check(item["confident"], "CSV 表头该是有把握的")
        check(len(result["groups"]) == 1, "CSV 该只有 1 组")
        check(len(item["samples"]) == 2, f"CSV 样例行不对：{item['samples']}")
        check((item.get("account") or {}).get("value") == "6222020000000000",
              f"CSV 表头区的账号没认出来：{item.get('account')}")


# ============================================================================
# ⑥ 隐藏表：照样扫，但标出来
# ============================================================================

def check_hidden_sheet():
    print("\n=== 隐藏表 ===")
    from openpyxl import Workbook

    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "隐藏表.xlsx"
        wb = Workbook()
        visible = wb.active
        visible.title = "明细"
        for row in _bank_sheet():
            visible.append(row)
        hidden = wb.create_sheet("隐藏")
        for row in _bank_sheet():
            hidden.append(row)
        hidden.sheet_state = "hidden"
        wb.save(book)

        result = J.scan([book])
        shown = _sheet(result, "明细")
        secret = _sheet(result, "隐藏")
        check(secret["hidden"], "隐藏标记没读出来")
        check(not shown["hidden"], "可见表被标成隐藏了")
        check(secret["group"] == shown["group"],
              "同表头的隐藏表该和可见表并成一组")
        check(result["groups"][0]["hidden"] == 1,
              f"组级隐藏计数不对：{result['groups'][0]}")


# ============================================================================
# ⑦ 改表头行 → 重新分组
# ============================================================================

def check_override_regroup():
    print("\n=== 改表头行后重新分组 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "带抬头.xlsx"
        _write(book, {"明细": _bank_sheet()})

        base = J.scan([book])
        base_group = base["groups"][0]

        forced = J.scan([book], overrides={f"{book.name}!明细": {"header_row": 0}})
        item = forced["sheets"][0]
        check(item["header_row"] == 0, f"覆盖没生效：{item['header_row']}")
        check(item["confident"], "人工指定的表头该标成有把握")
        check(item["columns"] != BANK_HEADER,
              f"换表头行后列名该变：{item['columns']}")
        check(forced["groups"][0]["id"] != base_group["id"],
              "换表头行后组 id 该变")

        # 单 sheet 文件可以只写文件名（老 bank_options 的用法）
        by_file = J.scan([book], overrides={book.name: {"header_row": 0}})
        check(by_file["sheets"][0]["header_row"] == 0,
              "按文件名覆盖没生效")

        # 越界：不拿 0 硬读，明确报错
        bad = J.scan([book], overrides={f"{book.name}!明细": {"header_row": 99}})
        check("超出表范围" in bad["sheets"][0]["error"],
              f"越界该报清楚：{bad['sheets'][0]['error']}")
        check(bad["sheets"][0]["group"] == -1, "越界表不该进组")


# ============================================================================
# ⑧ mapping_for：纯函数，账 / 流水各一套字段空间
# ============================================================================

def check_mapping_for():
    print("\n=== 列名 → 字段映射（纯函数） ===")
    ledger_gate = declarations.gate_of("ledger")["required"]
    bank_gate = declarations.gate_of("bank")["required"]

    ledger = J.mapping_for(LEDGER_HEADER, "ledger", ledger_gate)
    check(not ledger["missing"], f"完整账不该缺字段：{ledger['missing']}")
    check(ledger["mapping"].get("voucher_id") == "凭证号",
          f"凭证号没认出来：{ledger['mapping']}")
    check(ledger["mapping"].get("maker") == "制单人",
          f"制单人没认出来：{ledger['mapping']}")
    check(ledger["unmapped"] == [], f"完整账不该有闲置列：{ledger['unmapped']}")

    bank = J.mapping_for(BANK_HEADER, "bank", bank_gate)
    check(not bank["missing"], f"完整流水不该缺字段：{bank['missing']}")
    check(bank["mapping"].get("account") == "账号",
          f"账号没认出来：{bank['mapping']}")
    check(bank["mapping"].get("income") == "贷方金额"
          and bank["mapping"].get("expense") == "借方金额",
          f"收支方向认反了：{bank['mapping']}")

    minimal = J.mapping_for(["凭证号", "制单日期", "借方金额", "贷方金额"],
                            "ledger", ledger_gate)
    check(set(minimal["missing"]) == {"subject_l1", "subject_l2",
                                      "summary", "maker"},
          f"缺字段清单不对：{minimal['missing']}")
    check(minimal["unmapped"] == [], f"这几列都该认掉：{minimal['unmapped']}")

    # 纯函数：同样的输入，结果一样；不读文件
    check(J.mapping_for(LEDGER_HEADER, "ledger", ledger_gate) == ledger,
          "mapping_for 该是纯函数")

    try:
        J.mapping_for([], "不存在的类型")
    except KeyError:
        pass
    else:
        check(False, "未知资料类型该抛 KeyError")

    try:
        J.mapping_for([], "ledger", ["tx_date"])
    except ValueError:
        pass
    else:
        check(False, "把流水字段塞给账该抛 ValueError")


# ============================================================================
# ⑨ 与银行探针一致：表头行 / 列名 / 分组
# ============================================================================

def check_groups_plan():
    print("\n=== 字段组 → 读表 plan（不再探表头） ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "流水.xlsx"
        _write(book, {"明细": [BANK_HEADER, *BANK_ROWS]})
        specs = [{"path": str(book), "name": book.name}]
        groups = [{
            "mapping": BANK_MAP,
            "sheets": [{"file": book.name, "sheet": "明细",
                        "header_row": 0, "header_rows": 1, "include": True}],
        }]

        plan = J.plan_from_groups(specs, groups)
        check(plan["source"] == "groups", f"plan 来源不对：{plan['source']}")
        check(len(plan["sheets"]) == 1, f"plan 该有一张表：{plan['sheets']}")
        item = plan["sheets"][0]
        check(item["path"] == str(book), f"文件路径没对上：{item['path']}")
        check(item["mapping"].get("account") == "账号",
              f"组映射没带过去：{item['mapping']}")
        check(item["include"] and item["header_row"] == 0, "参与 / 表头行不对")
        table, _report = J.load_bank_plan(plan)
        check(len(table) == 2, f"按组读该有 2 行：{len(table)}")

        # 组里缺表头行 / 缺字段 / 文件不在输入里：直接报错，不猜
        bad = [{"mapping": BANK_MAP, "sheets": [
            {"file": book.name, "sheet": "明细"}]}]
        try:
            J.plan_from_groups(specs, bad)
        except ValueError as exc:
            check("没确认表头行" in str(exc), f"缺表头行的报错不对：{exc}")
        else:
            check(False, "缺表头行的组该报错")

        bad = [{"mapping": {"tx_date": "交易日期"}, "sheets": [
            {"file": book.name, "sheet": "明细", "header_row": 0}]}]
        try:
            J.plan_from_groups(specs, bad)
        except ValueError as exc:
            check("缺必需字段" in str(exc), f"缺字段的报错不对：{exc}")
        else:
            check(False, "缺字段的组该报错")

        bad = [{"mapping": BANK_MAP, "sheets": [
            {"file": "别的文件.xlsx", "sheet": "明细", "header_row": 0}]}]
        try:
            J.plan_from_groups(specs, bad)
        except ValueError as exc:
            check("不在这次输入里" in str(exc), f"文件对不上的报错不对：{exc}")
        else:
            check(False, "文件不在输入里该报错")


def check_probe_parity():
    print("\n=== 与银行探针一致 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "12个月.xlsx"
        _write(book, {f"{month}月": _bank_sheet() for month in range(1, 13)})

        scanned = J.scan([book])
        plan = J.plan_of(J.probe_bank([{"path": str(book), "name": book.name}]))
        by_sheet = {item["sheet"]: item for item in plan["sheets"]}

        check(len(scanned["groups"]) == 1, "scan 该只有 1 组")
        probe_groups = {item["group"] for item in plan["sheets"]
                        if item["group"] >= 0}
        check(len(probe_groups) == 1, f"探针该只有 1 组：{probe_groups}")

        for item in scanned["sheets"]:
            probe = by_sheet[item["sheet"]]
            check(item["header_row"] == probe["header_row"],
                  f"{item['sheet']} 表头行与探针不一致："
                  f"{item['header_row']} vs {probe['header_row']}")
            check(item["columns"] == probe["columns"],
                  f"{item['sheet']} 列名与探针不一致："
                  f"{item['columns']} vs {probe['columns']}")


# ============================================================================
# ⑩ 坏文件不拖垮整批
# ============================================================================

def check_bad_files():
    print("\n=== 坏文件 / 不存在 ===")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        missing = root / "不存在.xlsx"
        broken = root / "坏文件.xlsx"
        broken.write_text("这不是 Excel", encoding="utf-8")
        good = root / "好文件.xlsx"
        _write(good, {"1月": _bank_sheet()})

        result = J.scan([missing, broken, good])
        check(len(result["files"]) == 3, "三个文件都该出现在清单里")
        check(result["files"][0]["error"] and result["files"][1]["error"],
              "坏文件该在文件级带 error")
        check(result["files"][2]["error"] == "", "好文件不该带 error")
        errors = [item for item in result["sheets"] if item["error"]]
        check(len(errors) == 2, f"坏文件该逐条报错：{errors}")
        check(any("读不开" in item["error"] for item in errors),
              f"报错文案该说清楚：{[e['error'] for e in errors]}")
        check(len(result["groups"]) == 1,
              "一个好文件仍然该扫出 1 组")


# ============================================================================
# ⑪ 列名归一化：全半角不同、内容相同 → 同组
# ============================================================================

def check_direction_hints():
    """没有收入/支出两列时：扫描要按值认出方向列，并给出付款人/收款人两列。"""
    print("\n=== 收支方向 / 按方向取交易方 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "来账往账.xlsx"
        _write(book, {"流水": [
            ["某银行流水"],
            ["查询账号", "621700001"],
            [],
            ["交易日期", "交易类型", "交易金额", "付款人名称", "收款人名称"],
            ["2025-01-03", "来账", 1000, "甲公司", "本公司"],
            ["2025-01-04", "往账", 200, "本公司", "乙公司"],
            ["2025-01-05", "往账", 50, "本公司", ""],
        ]})

        result = J.scan([book])
        item = result["sheets"][0]
        check((item.get("direction") or {}).get("column") == "交易类型",
              f"方向列没按值认出来：{item.get('direction')}")
        party = item.get("party") or {}
        check(party.get("income") == "付款人名称"
              and party.get("expense") == "收款人名称",
              f"付款人/收款人两列没认出来：{party}")
        group = result["groups"][0]
        check((group.get("direction") or {}).get("column") == "交易类型",
              f"组级方向提示没汇总：{group.get('direction')}")
        check((group.get("party") or {}).get("income") == "付款人名称",
              f"组级交易方提示没汇总：{group.get('party')}")

        # 页面「选类型 → 配映射」走的是 `journal map`：把扫描到的账号/方向/交易方
        # 提示一起送进去，映射会落到合成列（账号(标题区) / 收入金额(折算) …）；
        # 返回里的 synthetic 让工作区保存的列校验放行这些合成列。
        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(ROOT / "journal.py"), "map",
             "--kind", "bank",
             "--columns", json.dumps(item["columns"], ensure_ascii=False),
             "--account", json.dumps(item["account"], ensure_ascii=False),
             "--direction", json.dumps(item["direction"], ensure_ascii=False),
             "--party", json.dumps(item["party"], ensure_ascii=False),
             "--pretty"],
            cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8")
        check(proc.returncode == 0, f"journal map 失败：{proc.stderr[-300:]}")
        mapped = json.loads(proc.stdout) if proc.returncode == 0 else {}
        mapping = mapped.get("mapping") or {}
        check(mapping.get("account") == J.PREAMBLE_ACCOUNT,
              f"表头区账号没落到合成列：{mapping}")
        check(mapping.get("income") == J.DERIVED_INCOME
              and mapping.get("expense") == J.DERIVED_EXPENSE,
              f"收支没落到折算列：{mapping}")
        check(mapping.get("counterparty") == J.PARTY_BY_DIRECTION,
              f"交易方没落到按方向取：{mapping}")
        check(not mapped.get("missing"),
              f"给了提示以后不该还缺必须字段：{mapped.get('missing')}")
        check(set(J.SYNTHETIC_COLUMNS) <= set(mapped.get("synthetic") or []),
              f"map 输出没带齐合成列，保存门槛会把这些列拒掉：{mapped.get('synthetic')}")


def check_signed_amount_hints():
    """折叠金额带正负号：按符号拆收支，不依赖「交易类型」列名或取值。"""
    print("\n=== 带符号金额：符号优先，不依赖交易类型 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "带符号.xlsx"
        _write(book, {"流水": [
            ["某银行流水"],
            ["查询账号", "621700002"],
            [],
            ["交易日期", "交易类型", "交易金额", "付款人名称", "收款人名称"],
            ["2025-01-03", "来账", 1000, "甲公司", "本公司"],
            ["2025-01-04", "往账", -200, "本公司", "乙公司"],
            ["2025-01-05", "不认识", -50, "本公司", ""],
        ]})
        result = J.scan([book])
        item = result["sheets"][0]
        direction = item.get("direction") or {}
        check(direction.get("basis") == "sign",
              f"带符号金额该按符号认方向：{direction}")
        check(direction.get("column") == "交易金额",
              f"符号方向的依据该是金额列，不是交易类型：{direction}")
        party = item.get("party") or {}
        check(party.get("income") == "付款人名称"
              and party.get("expense") == "收款人名称",
              f"带符号金额也要认付款人/收款人两列：{party}")

        proc = subprocess.run(
            [sys.executable, "-X", "utf8", str(ROOT / "journal.py"), "map",
             "--kind", "bank",
             "--columns", json.dumps(item["columns"], ensure_ascii=False),
             "--account", json.dumps(item["account"], ensure_ascii=False),
             "--direction", json.dumps(direction, ensure_ascii=False),
             "--party", json.dumps(party, ensure_ascii=False),
             "--pretty"],
            cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8")
        check(proc.returncode == 0, f"journal map 失败：{proc.stderr[-300:]}")
        mapped = json.loads(proc.stdout) if proc.returncode == 0 else {}
        mapping = mapped.get("mapping") or {}
        check(mapping.get("income") == J.DERIVED_INCOME
              and mapping.get("expense") == J.DERIVED_EXPENSE,
              f"只有一列金额时收支该指到折算列：{mapping}")
        check(not mapping.get("dc_flag"),
              f"带符号金额不该把交易类型映射成方向列：{mapping}")
        sources = mapped.get("sources") or {}
        check((sources.get("income") or {}).get("basis") == "sign",
              f"收支来源该标按符号：{sources.get('income')}")
        check((sources.get("counterparty") or {}).get("basis") == "sign",
              f"交易方来源该标按符号：{sources.get('counterparty')}")
        check(not mapped.get("missing"),
              f"带符号金额给了账号提示后不该还缺必须字段：{mapped.get('missing')}")

        # 连「交易类型」列都没有：只要金额带正负号，照样能拆
        plain = Path(tmp) / "只有金额.xlsx"
        _write(plain, {"流水": [
            ["交易日期", "交易金额", "付款人名称", "收款人名称"],
            ["2025-01-03", 300, "甲公司", "本公司"],
            ["2025-01-04", -120, "本公司", "乙公司"],
        ]})
        scan2 = J.scan([plain])
        sheet2 = scan2["sheets"][0]
        check((sheet2.get("direction") or {}).get("basis") == "sign",
              f"没有交易类型列时该按符号：{sheet2.get('direction')}")
        check((sheet2.get("party") or {}).get("income") == "付款人名称",
              f"没有交易类型列时也要认出按方向取交易方：{sheet2.get('party')}")
        mapped2 = J.mapping_for(sheet2["columns"], "bank",
                                declarations.gate_of("bank")["required"])
        check(mapped2["mapping"].get("income") == J.DERIVED_INCOME
              and mapped2["mapping"].get("expense") == J.DERIVED_EXPENSE,
              f"mapping_for 该自己把单金额列折算成收支：{mapped2['mapping']}")


def check_nfkc_grouping():
    print("\n=== 全半角不同的同名列该并成一组 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "全半角.xlsx"
        _write(book, {
            "A": [["ＡＢＣ", "金额"], ["1", "2"]],
            "B": [["ABC", "金额"], ["3", "4"]],
        })
        result = J.scan([book])
        check(len(result["groups"]) == 1,
              f"全半角不同该并成 1 组，实得 {len(result['groups'])}："
              f"{[g['columns'] for g in result['groups']]}")

        # 但展示列名保留第一张表的原样，不偷偷改成归一化后的写法
        check(result["groups"][0]["columns"] == ["ＡＢＣ", "金额"],
              f"展示列名被改了：{result['groups'][0]['columns']}")


def main() -> int:
    check_twelve_months()
    check_mixed_file()
    check_cover_first()
    check_header_row_4()
    check_csv_preamble()
    check_hidden_sheet()
    check_override_regroup()
    check_mapping_for()
    check_groups_plan()
    check_probe_parity()
    check_bad_files()
    check_direction_hints()
    check_signed_amount_hints()
    check_nfkc_grouping()
    print("\n" + "=" * 70)
    if fails:
        print(f"❌ {len(fails)} 项失败：")
        for item in fails:
            print(f"   - {item}")
        return 1
    print("✅ 资料接入 P0 全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
