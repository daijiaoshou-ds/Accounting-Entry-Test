# -*- coding: utf-8 -*-
"""资料接入：真实导出里让 AI「配不了」的几种结构，以及空表/多账户边界。

钉住的是行为，不是某个银行的名字：

  - 只读扫描不能相信过期的 <dimension ref="A1">，否则整张表只剩第一列；
  - 多层抬头之下真正的表头行要能找到，标题区账号仍归本位账号；
  - 两层表头（父列 + 借方/贷方）要整块识别，第二层不能混进数据；
  - 同模板多月、标题区各有一个不同账号时，账号(标题区)与按方向/符号折算
    能逐表兑现；同表多个不同账号仍然报歧义，不许猜；
  - 空月份与带 "--" 占位的单边流水不误报，空表也不会让整组读不出来。

用法：
    .venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_intake_complex.py
"""
from __future__ import annotations

import os
import re
import json
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from openpyxl import Workbook

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import journal_io as J  # noqa: E402
from features import declarations  # noqa: E402
from journal_io import verify as V  # noqa: E402

FAILS: list[str] = []
GATES = {kind.id: declarations.gate_of(kind.id) for kind in J.kinds.all()}
REQ = {kind: gate["required"] for kind, gate in GATES.items()}


def check(ok: bool, message: str) -> None:
    if not ok:
        FAILS.append(message)


def _make_book(path: Path, sheets: dict[str, list[list]]) -> None:
    wb = Workbook()
    wb.remove(wb.active)
    for name, rows in sheets.items():
        ws = wb.create_sheet(name)
        for row in rows:
            ws.append(row)
    wb.save(path)


def _row(columns: list[str], values: dict[str, object]) -> list[object]:
    return [values.get(column) for column in columns]


def _stale_dimension(path: Path) -> None:
    """把 openpyxl 写出的 worksheet dimension 改成只声明 A1（真实坏导出复现）。"""
    temp = path.with_name(path.stem + ".repack.xlsx")
    with zipfile.ZipFile(path, "r") as source, \
            zipfile.ZipFile(temp, "w", zipfile.ZIP_DEFLATED) as target:
        for info in source.infolist():
            data = source.read(info.filename)
            if info.filename == "xl/worksheets/sheet1.xml":
                text = data.decode("utf-8")
                text, count = re.subn(
                    r"<dimension[^>]*/>", '<dimension ref="A1"/>', text, count=1)
                check(count == 1, "测试夹具：没找到 openpyxl 写的 dimension 标签")
                data = text.encode("utf-8")
            target.writestr(info, data)
    os.replace(temp, path)


def _brief(scan: dict, files: list[Path], tmp: Path, library=None) -> dict:
    plan = {
        "scan": scan,
        "files": [{"name": p.name, "path": str(p), "bytes": p.stat().st_size} for p in files],
        "workspace": {"kinds": []},
        "task": "task_complex", "task_name": "复杂接入回归",
        "batch": "b_complex", "dir": str(tmp),
    }
    return J.build_brief(plan, GATES, library=library or J.IntakeLibrary(tmp / "empty_library"))


def _groups_for(scan: dict, selections: dict[str, tuple[str, dict]]) -> list[dict]:
    groups = []
    for group in scan["groups"]:
        gid = group["id"]
        if gid not in selections:
            continue
        kind, mapping = selections[gid]
        sheets = [{
            "path": item["path"], "file": item["file"], "sheet": item["sheet"],
            "header_row": item["header_row"], "header_rows": item["header_rows"],
            "include": True,
        } for item in scan["sheets"] if item.get("group_id") == gid]
        groups.append({
            "group_id": gid, "kind": kind, "columns": group["columns"],
            "mapping": dict(mapping), "sheets": sheets,
        })
    return groups


def _load_bank(scan: dict, files: list[Path], selection: dict[str, tuple[str, dict]]) -> tuple:
    specs = [{"path": str(path), "name": path.name} for path in files]
    groups = _groups_for(scan, selection)
    check(len(groups) == 1, f"加载夹具时该只给 1 个流水组：{len(groups)}")
    plan = J.plan_from_groups(specs, groups)
    table, report = J.load_bank_plan(plan)
    return table, report, groups


# ============================================================================
# ① 只读维度坏了：真实 22 列不能只剩第一列
# ============================================================================

NEW_0601_HEADER = [
    "交易账户", "开户机构", "我方户名", "对方账号", "对方开户机构", "对方户名",
    "交易金额", "交易币种", "交易方向", "贷方发生额", "借方发生额", "交易后余额",
    "交易时间", "记账日期", "款项性质", "流水号", "用途", "摘要", "记账凭证号",
    "交易类型", "明细来源", "虚拟组织名称",
]


def check_stale_dimension() -> None:
    print("\n=== 只读维度只写 A1：仍按真实列铺开 ===")
    with tempfile.TemporaryDirectory() as tmp_text:
        tmp = Path(tmp_text)
        book = tmp / "0601新格式.xlsx"
        data = _row(NEW_0601_HEADER, {
            "交易账户": "660880601", "开户机构": "中国民生银行", "我方户名": "测试公司",
            "对方账号": "6222000011112222", "对方开户机构": "某银行", "对方户名": "供应商甲",
            "交易金额": 100.0, "交易币种": "人民币", "交易方向": "支出",
            "借方发生额": 100.0, "交易后余额": 900.0, "交易时间": "2025-06-27 16:31:21",
            "记账日期": "2025-06-27", "款项性质": "设计费", "流水号": "S-001",
            "用途": "设计费", "摘要": "设计费", "交易类型": "转账", "明细来源": "银行",
            "虚拟组织名称": "总部",
        })
        _make_book(book, {"交易明细": [NEW_0601_HEADER, data]})
        _stale_dimension(book)

        heads = J.sheet_heads(book)
        widths = [len(row) for row in heads[0][2]]
        check(max(widths) == 22, f"reset_dimensions 没把 22 列读回来：{widths[:5]}")

        scan = J.scan([book])
        item = scan["sheets"][0]
        check(item["columns"] == NEW_0601_HEADER,
              f"扫描仍被 A1 维度截断：{item['columns']}")
        check(item["header_row"] == 0 and item["header_rows"] == 1 and item["confident"],
              f"首行单层表头没认对：{item['header_row']}/{item['header_rows']}/{item['confident']}")
        check(item["rows_head"] == 1 and not item["error"], f"表头下数据没看到：{item}")
        group = scan["groups"][0]
        check(group["columns"] == NEW_0601_HEADER and group["count"] == 1,
              f"完整列没进组：{group['columns']}")
        brief = _brief(scan, [book], tmp)
        bank = brief["groups"][0]["suggestions"].get("bank") or {}
        check(bank.get("confidence") == "high" and not bank.get("missing"),
              f"本可自动配的流水没有建议：{bank}")
        check((bank.get("mapping") or {}).get("tx_date") == "记账日期"
              and (bank.get("mapping") or {}).get("income") == "贷方发生额"
              and (bank.get("mapping") or {}).get("expense") == "借方发生额"
              and (bank.get("mapping") or {}).get("account") == "交易账户",
              f"新格式民生流水建议映射不对：{bank.get('mapping')}")


# ============================================================================
# ② 17 行标题区 + 第 18 行表头（同一个维度 bug 会把它扫成「账户名称:」）
# ============================================================================

OLD_0601_HEADER = ["交易时间", "交易流水号", "借方发生额", "贷方发生额", "账户余额",
                   "凭证号", "客户附言", "对方账号", "对方账号名称", "对方开户行"]


def check_preamble_rows_and_account() -> None:
    print("\n=== 多层标题区：第 18 行表头、标题区账号、可选列显式映射 ===")
    with tempfile.TemporaryDirectory() as tmp_text:
        tmp = Path(tmp_text)
        book = tmp / "0601老格式.xlsx"
        preamble: list[list] = [
            ["账户名称:", "测试公司"], ["账号:", "660880601"],
            ["开户机构:", "中国民生银行股份有限公司深圳龙岗支行"], ["币种:", "人民币"],
            ["起始日期:", "2025-01-01"], ["截至日期:", "2025-01-31"],
            ["借贷标志:", "全部"], ["排序方式:", "由远及近"], ["冲正流水:", "展示"],
            ["冲正金额:", "正"], ["对方账号:", ""], ["对方单位名称:", ""],
            ["按发生额查:", ""], ["客户附言:", ""], [None] * 10,
            ["借方累计笔数:", "1", "借方累计发生额:", "1000.00"],
            ["贷方累计笔数:", "1", "贷方累计发生额:", "4000000.00"],
        ]
        income = _row(OLD_0601_HEADER, {
            "交易时间": "2025-01-02 11:31:48",
            "交易流水号": "565002025010200014936415447B5167",
            "贷方发生额": "4000000.00", "账户余额": "4003001.81",
            "客户附言": "往来款", "对方账号": "757557934714",
            "对方账号名称": "客户甲", "对方开户行": "中国银行股份有限公司深圳莲塘支行",
        })
        expense = _row(OLD_0601_HEADER, {
            "交易时间": "2025-01-07 17:32:50",
            "交易流水号": "313002025010704805929755446ECEC0",
            "借方发生额": "1000.00", "账户余额": "4002001.81", "凭证号": "V-1",
            "客户附言": "付款", "对方账号": "6222000011112222",
            "对方账号名称": "供应商乙", "对方开户行": "杭州银行股份有限公司",
        })
        _make_book(book, {"活期账户明细": [*preamble, OLD_0601_HEADER, income, expense]})
        _stale_dimension(book)

        scan = J.scan([book])
        item = scan["sheets"][0]
        check(item["header_row"] == 17 and item["header_rows"] == 1 and item["confident"],
              f"真实表头应在第 18 行：{item['header_row'] + 1}/{item['header_rows']}/{item['confident']}")
        check(item["columns"] == OLD_0601_HEADER, f"列名没认全：{item['columns']}")
        check(item["rows_head"] == 2, f"表头下数据行数不对：{item['rows_head']}")
        check((item.get("account") or {}).get("value") == "660880601",
              f"标题区账号没认出来：{item.get('account')}")
        group = scan["groups"][0]
        check(group["account_by_sheet"] and not group["account_conflict"]
              and not group["account_ambiguous"],
              f"单账号组标记不对：{ {k: group[k] for k in ('account_by_sheet','account_conflict','account_ambiguous')} }")
        brief = _brief(scan, [book], tmp)
        bg = brief["groups"][0]
        bank = bg["suggestions"].get("bank") or {}
        mapping = dict(bank.get("mapping") or {})
        check(not bank.get("missing") and mapping.get("account") == J.PREAMBLE_ACCOUNT
              and mapping.get("income") == "贷方发生额"
              and mapping.get("expense") == "借方发生额"
              and mapping.get("tx_date") == "交易时间",
              f"老格式民生流水建议不对：{mapping}")
        check(mapping.get("summary") == "客户附言"
              and mapping.get("counterparty") == "对方账号名称"
              and mapping.get("serial_no") == "交易流水号",
              f"老格式流水的客户附言/户名/真流水号没自动建议：{mapping}")
        check((bg.get("account") or {}).get("by_sheet") is True
              and (bg.get("account") or {}).get("values") == ["660880601"],
              f"brief 没说明账号逐表取：{bg.get('account')}")
        check(not bg.get("warnings"), f"正常流水不该带警告：{bg.get('warnings')}")

        # 自动建议之外，真实列里的可选字段仍能按原名补上（不是合成列）
        mapping.update({"summary": "客户附言", "counterparty": "对方账号名称"})
        table, report, groups = _load_bank(scan, [book], {group["id"]: ("bank", mapping)})
        result = V.verify({"groups": groups}, requirements=REQ)
        check(result["ok"] and not result["warnings"],
              f"校验不该报错/警告：errors={result['errors']} warnings={result['warnings']}")
        check(len(table) == 2 and list(table["income"]) == [4000000.0, 0.0]
              and list(table["expense"]) == [0.0, 1000.0],
              f"收支/借贷读反或丢行：{table[['income','expense','party']].to_dict('records')}")
        check(list(table["party"]) == ["客户甲", "供应商乙"]
              and list(table["summary"]) == ["往来款", "付款"],
              f"可选交易方/摘要没落表：{table[['party','summary']].to_dict('records')}")
        check(list(table["account"]) == ["660880601", "660880601"],
              f"逐行账号没从标题区兑现：{list(table['account'])}")
        check((report["sheets"][0].get("account_source") or {}).get("value") == "660880601",
              f"报告没留账号来源：{report['sheets']}")


# ============================================================================
# ③ 两层表头：发生额/元 → 借方 | 贷方
# ============================================================================

OLD_3307_HEADER = [
    "记账日期", "  交易时间  ", "凭证种类", "凭证号", "发生额/元", " ", "余额/元",
    "钞汇标志", "对方户名", "对方账号", "摘要", "备注", "账户明细编号-交易流水号",
    "企业流水号", "本方账号", "本方账户名称", "本方账户开户机构",
]
OLD_3307_SUB = [
    "            ", "            ", "            ", "             ",
    "借方               ", "贷方               ", *(["                "] * 11),
]


def _old_3307_data(date: str, debit: object, credit: object, balance: float) -> list:
    return [date, f"{date} 05:19:34", "    ", "    ", debit, credit, balance, "钞",
            "    ", "    ", "收费", "收费项目:账户管理费",
            "31-442000056543A3V5Q3H", "", "44250100005600003307",
            "测试公司", "中国建设银行股份有限公司深圳布心支行"]


def check_two_row_header() -> None:
    print("\n=== 两层表头：父列 + 借贷子列，空月份不挡整组 ===")
    with tempfile.TemporaryDirectory() as tmp_text:
        tmp = Path(tmp_text)
        book = tmp / "3307旧格式.xlsx"
        top = [
            ["中国建设银行"], ["明细查询结果"], ["明细查询结果下载 "],
            ["开户机构", "中国建设银行股份有限公司深圳布心支行", "币种", "人民币元"],
            ["账　　号", "44250100005600003307", "利　　率", None],
            ["账户名称", "测试公司", "账户状态", "正常"],
            [None] * 17, OLD_3307_HEADER, OLD_3307_SUB,
        ]
        _make_book(book, {
            "9月有明细": [*top,
                       _old_3307_data("2025-09-07", 2.4, "--", 68.86),
                       _old_3307_data("2025-09-07", 16, "--", 52.86),
                       _old_3307_data("2025-09-21", "--", 0.01, 52.87)],
            "1月空表": list(top),
        })
        files = [book]
        scan = J.scan(files)
        check(len(scan["groups"]) == 1 and scan["groups"][0]["count"] == 2,
              f"两层表头同结构该合 1 组 2 张表：{scan['groups']}")
        group = scan["groups"][0]
        expected_cols = [
            "记账日期", "交易时间", "凭证种类", "凭证号", "发生额/元/借方", "贷方",
            "余额/元", "钞汇标志", "对方户名", "对方账号", "摘要", "备注",
            "账户明细编号-交易流水号", "企业流水号", "本方账号", "本方账户名称",
            "本方账户开户机构",
        ]
        check(group["columns"] == expected_cols, f"两层表头拼接不对：{group['columns']}")
        for item in scan["sheets"]:
            check(item["header_row"] == 7 and item["header_rows"] == 2 and item["confident"],
                  f"{item['file']}!{item['sheet']} 表头块不对："
                  f"{item['header_row'] + 1}/{item['header_rows']}/{item['confident']}")
        by_sheet = {item["sheet"]: item for item in scan["sheets"]}
        check(by_sheet["9月有明细"]["rows_head"] == 3
              and by_sheet["1月空表"]["rows_head"] == 0
              and by_sheet["1月空表"]["reason"] == "表头下面没有数据行",
              f"第二层子表头混进数据或空表没认出：{ {k:(v['rows_head'],v['reason']) for k,v in by_sheet.items()} }")
        check(by_sheet["9月有明细"]["columns"] == expected_cols
              and by_sheet["1月空表"]["columns"] == expected_cols,
              "两张表的列名不一致")

        # 探针与 scan 同源：表头行数也必须一致
        probe_plan = J.plan_of(J.probe_bank([{"path": str(book), "name": book.name}]))
        for item in probe_plan["sheets"]:
            check(item["header_row"] == 7 and item["header_rows"] == 2
                  and list(item["columns"]) == expected_cols,
                  f"探针没有两层表头：{item['sheet']} {item['header_row']}/{item['header_rows']} {item['columns']}")

        brief = _brief(scan, files, tmp)
        bg = brief["groups"][0]
        bank = bg["suggestions"].get("bank") or {}
        mapping = dict(bank.get("mapping") or {})
        check(not bank.get("missing"), f"两层表头流水不该缺必须字段：{mapping}")
        check(mapping.get("income") == "贷方" and mapping.get("expense") == "发生额/元/借方"
              and mapping.get("account") == "本方账号"
              and mapping.get("tx_date") == "记账日期",
              f"两层表头认列不对：{mapping}")
        check(mapping.get("serial_no") == "账户明细编号-交易流水号"
              and mapping.get("summary") == "摘要",
              f"两层表头该优先真流水号、摘要同覆盖率保留摘要：{mapping}")
        stats = group.get("column_stats") or {}
        check(stats.get("rows") == 3
              and (stats.get("nonblank") or {}).get("账户明细编号-交易流水号") == 3
              and (stats.get("nonblank") or {}).get("凭证号") == 0
              and (stats.get("nonblank") or {}).get("企业流水号") == 0,
              f"两层表头组的扫描非空计数不对（应跳过空月）：{stats}")
        table, report, groups = _load_bank(scan, files, {group["id"]: ("bank", mapping)})
        result = V.verify({"groups": groups}, requirements=REQ)
        check(result["ok"] and not result["warnings"] and not result["errors"],
              f"两层表头 + 空表 + -- 占位不该报错/警告：errors={result['errors']} warnings={result['warnings']}")
        check(len(table) == 3
              and list(table["income"]) == [0.0, 0.0, 0.01]
              and list(table["expense"]) == [2.4, 16.0, 0.0],
              f"两层表头读出的收支不对（子表头混入/符号反了）：{table[['income','expense']].to_dict('records')}")
        check(list(table["account"]) == ["44250100005600003307"] * 3
              and list(table["serial"]) == [
                  "31-442000056543A3V5Q3H", "31-442000056543A3V5Q3H",
                  "31-442000056543A3V5Q3H"],
              f"账号/流水号没落表：{table[['account','serial']].to_dict('records')}")
        check(len(report["sheets"]) == 2 and sum(m["rows"] for m in report["sheets"]) == 3,
              f"逐表报告没保留空表/总行数不对：{report['sheets']}")

        # 直接读原件（不靠上层的显式 header_rows）也必须自动识别两层
        bank_obj = J.read_bank(book, sheet="9月有明细")
        check(bank_obj.schema.header_row == 7 and bank_obj.schema.header_rows == 2,
              f"read_bank 没自动读出两层表头：{bank_obj.schema.header_row}/{bank_obj.schema.header_rows}")
        check(len(bank_obj) == 3, f"read_bank 把子表头吃成数据或多丢行：{len(bank_obj)}")


# ============================================================================
# ④ 同模板多账户、混合方向依据、空月份：账号按表取，方向按表定
# ============================================================================

SYNTH_BOC_HEADER = [
    "交易类型[ Transaction Type ]", "付款人名称[ Payer's Name ]",
    "收款人名称[ Payee's Name ]", "交易日期[ Transaction Date ]",
    "交易金额[ Trade Amount ]", "交易后余额[ After-transaction balance ]",
    "摘要[ Reference ]", "交易流水号[ Transaction reference number ]",
    "交易货币[ Trade Currency ]",
]


def _boc_sheet(account: str, rows: list[list]) -> list[list]:
    return [["查询账号[ Inquirer account number ]", account], [None] * 9,
            SYNTH_BOC_HEADER, *rows]


def check_multi_account_and_mixed_direction() -> None:
    print("\n=== 同模板多月多账户：标题区逐表取号，符号/方向列各自生效 ===")
    with tempfile.TemporaryDirectory() as tmp_text:
        tmp = Path(tmp_text)
        book = tmp / "中行多账户样式.xlsx"
        a = "744558071851"
        b = "757557934714"
        c = "9999000011112222"

        def tx(kind: str, payer: str, payee: str, day: str, amount: float,
               balance: float, serial: str, currency: str) -> list:
            return [kind, payer, payee, day, amount, balance, "往来款", serial, currency]

        rows_a = [
            tx("来账", "客户甲", "测试公司", "2025-01-02", 100.0, 1100.0, "TX1", "USD"),
            tx("往账", "测试公司", "供应商乙", "2025-01-03", -30.0, 1070.0, "TX2", "USD"),
        ]
        # 只有来账、全为正数：没有负数可按符号，只能按「交易类型」的值认方向
        rows_b = [
            tx("来账", "客户丙", "测试公司", "2025-01-05", 10.0, 1010.0, "TX3", "CNY"),
            tx("来账", "客户丁", "测试公司", "2025-01-06", 20.0, 1030.0, "TX4", "CNY"),
            tx("来账", "客户戊", "测试公司", "2025-01-07", 30.0, 1060.0, "TX5", "CNY"),
        ]
        _make_book(book, {
            "1851混合流水": _boc_sheet(a, rows_a),
            "4714仅收入": _boc_sheet(b, rows_b),
            "9999空月份": _boc_sheet(c, []),
        })
        files = [book]
        scan = J.scan(files)
        check(len(scan["groups"]) == 1, f"同模板应归 1 组：{len(scan['groups'])}")
        group = scan["groups"][0]
        check(group["count"] == 3 and [x["value"] for x in group["accounts"]] == [a, b, c],
              f"三张表各自标题区账号没聚齐：{group.get('accounts')}")
        check(group["account_by_sheet"] and group["account_conflict"]
              and not group["account_ambiguous"],
              f"逐表各有唯一账号应标 account_by_sheet，旧的多账号标记保留："
              f"{ {k:group[k] for k in ('account_by_sheet','account_conflict','account_ambiguous')} }")
        check(not group["direction_conflict"]
              and (group.get("direction") or {}).get("basis") == "column"
              and (group.get("direction") or {}).get("column") == "交易类型[ Transaction Type ]",
              f"带负数月按符号、纯收入月按方向列不矛盾，组提示优先给方向列："
              f"{group.get('direction')} conflict={group['direction_conflict']}")
        sheet_dir = {item["file"] + "!" + item["sheet"]: item.get("direction") or {} for item in scan["sheets"]}
        basis = {name: d.get("basis") for name, d in sheet_dir.items()}
        check(basis["中行多账户样式.xlsx!1851混合流水"] == "sign"
              and basis["中行多账户样式.xlsx!4714仅收入"] == "column",
              f"扫描每表方向依据不对：{basis}")

        brief = _brief(scan, files, tmp)
        bg = brief["groups"][0]
        account = bg.get("account") or {}
        check(account.get("by_sheet") is True and account.get("values") == [a, b, c],
              f"brief 账号应说明逐表各有账号：{account}")
        check(not any("不要自动猜" in text or "不存在" in text or "不一致" in text
                      for text in (bg.get("warnings") or []) if "没有数据行" not in text),
              f"多账户模板不该被当成冲突警告：{bg.get('warnings')}")
        check(any("按每张表各自取值" in text for text in bg.get("notes") or []),
              f"brief 没说明逐表账号如何兑现：{bg.get('notes')}")
        bank = bg["suggestions"].get("bank") or {}
        mapping = dict(bank.get("mapping") or {})
        check(not bank.get("missing") and bank.get("confidence") == "high"
              and mapping.get("account") == J.PREAMBLE_ACCOUNT
              and mapping.get("income") == J.DERIVED_INCOME
              and mapping.get("expense") == J.DERIVED_EXPENSE
              and mapping.get("counterparty") == J.PARTY_BY_DIRECTION
              and mapping.get("dc_flag") == "交易类型[ Transaction Type ]",
              f"多账户+符号方向建议不对：missing={bank.get('missing')} mapping={mapping}")
        check({J.PREAMBLE_ACCOUNT, J.DERIVED_INCOME, J.DERIVED_EXPENSE,
               J.PARTY_BY_DIRECTION} <= set(bank.get("synthetic") or []),
              f"建议没列出四个合成列：{bank.get('synthetic')}")

        table, report, groups = _load_bank(scan, files, {group["id"]: ("bank", mapping)})
        result = V.verify({"groups": groups}, requirements=REQ)
        check(result["ok"] and not result["errors"] and not result["warnings"],
              f"空月份/单边收入不该让校验报错或噪声警告：errors={result['errors']} warnings={result['warnings']}")
        check(len(table) == 5, f"应读出 5 行（空月份 0 行不挡）：{len(table)}")
        check(list(table["account"]) == [a, a, b, b, b],
              f"各表应按自己的标题区账号落地，不能全填第一个：{list(table['account'])}")
        check(list(table["currency"]) == ["USD", "USD", "CNY", "CNY", "CNY"],
              f"多账户币种没带上：{list(table['currency'])}")
        check(list(table["income"]) == [100.0, 0.0, 10.0, 20.0, 30.0]
              and list(table["expense"]) == [0.0, 30.0, 0.0, 0.0, 0.0],
              f"符号/方向列折算收支错：{table[['income','expense']].to_dict('records')}")
        check(list(table["party"]) == ["客户甲", "供应商乙", "客户丙", "客户丁", "客户戊"],
              f"按方向取交易方错（收入取付款人、支出取收款人）：{list(table['party'])}")
        check([(x["account"], x["rows"]) for x in report["accounts"]]
              == [(a, 2), (b, 3)],
              f"账号汇总不对：{report['accounts']}")
        check(all(x["rows"] == 0 for x in report["sheets"] if x["sheet"] == "9999空月份")
              and len(report["sheets"]) == 3,
              f"空月份应留在逐表报告里且 0 行：{report['sheets']}")
        check({item["basis"] for item in [report["sheets"][0].get("direction_source") or {}]} == {"sign"}
              and (report["sheets"][1].get("direction_source") or {}).get("basis") == "column",
              f"读表时各月方向依据没有各自生效：{[x.get('direction_source') for x in report['sheets']]}")


# ============================================================================
# ⑤ 安全边界仍在：同一张表标题区两个不同账号 → 歧义，不许自动猜
# ============================================================================

def check_ambiguous_account_still_warns() -> None:
    print("\n=== 同一张表两个不同账号：仍警告、仍不自动填账号 ===")
    with tempfile.TemporaryDirectory() as tmp_text:
        tmp = Path(tmp_text)
        book = tmp / "同表双账号.xlsx"
        header = ["交易日期", "交易金额", "付款人名称", "收款人名称", "摘要"]
        _make_book(book, {"流水": [
            ["某银行流水"],
            ["账号", "6217000010001234"],
            ["查询账号", "6222000099998888"],
            [None] * 5, header,
            ["2025-01-03", 100.0, "客户甲", "测试公司", "收款"],
            ["2025-01-04", -20.0, "测试公司", "供应商乙", "付款"],
        ]})
        scan = J.scan([book])
        item = scan["sheets"][0]
        group = scan["groups"][0]
        check(len((item.get("account") or {}).get("conflicts") or []) == 1,
              f"同表双账号没识别成冲突：{item.get('account')}")
        check(group["account_ambiguous"] and not group["account_by_sheet"]
              and group["account_conflict"],
              f"歧义账号不能标成可逐表取：{ {k:group[k] for k in ('account_ambiguous','account_by_sheet','account_conflict')} }")
        bg = _brief(scan, [book], tmp)["groups"][0]
        check(any("多个不同账号" in text for text in bg.get("warnings") or []),
              f"brief 应警告同表多账号：{bg.get('warnings')}")
        bank = bg["suggestions"].get("bank") or {}
        check("account" in (bank.get("missing") or [])
              and (bank.get("mapping") or {}).get("account") is None,
              f"歧义账号不该被自动配成标题区合成列：{bank}")


def check_optional_suggestion_quality() -> None:
    """可选字段建议：摘要看样本非空率、流水号优先真交易流水、客户附言/对方户名认得出。"""
    print("\n=== 可选字段建议：非空率裁决摘要，真流水号优先于凭证号 ===")
    cols = [
        "交易账户", "对方户名", "交易金额", "贷方发生额", "借方发生额", "记账日期",
        "交易方向", "用途", "摘要", "流水号", "记账凭证号",
    ]
    with tempfile.TemporaryDirectory() as tmp_text:
        tmp = Path(tmp_text)
        book = tmp / "民生新格式.xlsx"
        rows = [
            ["660880601", "客户甲", 100.0, 100.0, 0, "2025-06-02", "收入", "货款", "货款", "S1", None],
            ["660880601", "客户乙", -10.0, 0, 10.0, "2025-06-03", "支出", "设计费", "设计费", "S2", None],
            ["660880601", "客户丙", -20.0, 0, 20.0, "2025-06-04", "支出", "设计费", "设计费", "S3", None],
            ["660880601", "客户丁", -30.0, 0, 30.0, "2025-06-05", "支出", "服务费", None, "S4", None],
            ["660880601", None, 0.03, 0.03, 0, "2025-06-21", "收入", "结息", None, "S5", None],
        ]
        _make_book(book, {"交易明细": [cols, *rows]})
        scan = J.scan([book])
        group = scan["groups"][0]
        stats = group.get("column_stats") or {}
        check(stats.get("rows") == 5
              and (stats.get("nonblank") or {}).get("用途") == 5
              and (stats.get("nonblank") or {}).get("摘要") == 3
              and (stats.get("nonblank") or {}).get("记账凭证号") == 0,
              f"扫描窗口逐列非空计数不对：{stats}")
        brief = _brief(scan, [book], tmp)
        bg = brief["groups"][0]
        bank = bg["suggestions"].get("bank") or {}
        mapping = dict(bank.get("mapping") or {})
        check(not bank.get("missing")
              and mapping.get("summary") == "用途"
              and mapping.get("serial_no") == "流水号",
              f"摘要没按样本非空率选用途，或流水号选错：{mapping}")
        check((bg.get("column_stats") or {}).get("rows") == 5
              and "不代表全表" in str(brief.get("column_stats_note", "")),
              f"brief 没带上样本非空计数或把它说成全表统计：{bg.get('column_stats')}")

        # CLI map（页面自动建议走这里）吃同一份统计，得到同一建议；不传统计仍按列名。
        cmd = [
            sys.executable, "-X", "utf8", str(ROOT / "journal.py"), "map",
            "--kind", "bank", "--columns", json.dumps(cols, ensure_ascii=False), "--pretty",
        ]
        env = {**os.environ, "JOURNAL_JOBS_DIR": str(tmp / "jobs"),
               "JOURNAL_INTAKE_LIB": str(tmp / "no_library")}
        plain = subprocess.run(cmd, cwd=str(ROOT), env=env, capture_output=True,
                               text=True, encoding="utf-8")
        plain_map = json.loads(plain.stdout) if plain.returncode == 0 else {}
        check(plain.returncode == 0
              and (plain_map.get("mapping") or {}).get("summary") == "摘要",
              f"无统计时摘要应保留列名优先项：{plain.stderr[-300:]} {plain.stdout[:300]}")
        with_stats = subprocess.run(
            [*cmd, "--column-stats", json.dumps(stats, ensure_ascii=False)],
            cwd=str(ROOT), env=env, capture_output=True, text=True, encoding="utf-8")
        mapped = json.loads(with_stats.stdout) if with_stats.returncode == 0 else {}
        check(with_stats.returncode == 0
              and (mapped.get("mapping") or {}).get("summary") == "用途"
              and (mapped.get("mapping") or {}).get("serial_no") == "流水号",
              f"CLI map 没按扫描统计给建议：{with_stats.stderr[-300:]} {with_stats.stdout[:300]}")

        # 历史确认映射仍优先于自动/统计建议；统计只做自动建议，不改沉淀的确认结果。
        lib = J.IntakeLibrary(tmp / "lib")
        lib.learn([{"kind": "bank", "columns": group["columns"], "mapping": {
            **mapping, "summary": "摘要"}}], source="ai-confirmed")
        stored_brief = _brief(scan, [book], tmp, library=lib)
        stored_bank = (stored_brief["groups"][0].get("suggestions") or {}).get("bank") or {}
        check(stored_bank.get("from_history") is True
              and (stored_bank.get("mapping") or {}).get("summary") == "摘要",
              f"历史确认映射被自动统计建议盖掉了：{stored_bank}")


def main() -> int:
    check_stale_dimension()
    check_preamble_rows_and_account()
    check_two_row_header()
    check_multi_account_and_mixed_direction()
    check_ambiguous_account_still_warns()
    check_optional_suggestion_quality()
    print("\n" + "=" * 70)
    if FAILS:
        print(f"❌ {len(FAILS)} 项失败：")
        for item in FAILS:
            print(f"   - {item}")
        return 1
    print("✅ 复杂导出接入：维度/两层表头/多账户逐表/空表/占位 全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
