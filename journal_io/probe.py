# -*- coding: utf-8 -*-
"""银行流水探针：先看所有文件 × 所有 sheet 的表头，再决定读哪些。

为什么要有这一层：真实工作簿里混着封面、说明页、分月 sheet、业务明细
（销售/工资/库存），表头也常常不在第一行。直接按"第一张 sheet + 第 1 行"
读，要么读错列，要么把不相干的表拼进流水——而且不报错。

探针只读表头区（前 30 行），不读全表：12 个 sheet 的工作簿一次打开、逐表
读几十行，成本是读全表的零头。产物是 **plan**：

    哪些 sheet 参与 / 表头在第几行、占几行 / 每个字段对哪一列 / 为什么

后面按 plan 读（`load_bank_plan`），读法可复现、可人工改，出了问题也能
指着 plan 说清楚是哪张表的哪一列。

列名相同的 sheet 归成一组（`signature` → `group`）：12 个"1月…12月"不会
被当成 12 种表头，人工确认和映射复用都只做一次。
"""

from __future__ import annotations

import csv
import itertools
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import pandas as pd

from .bank import (
    BANK_HEADER_WORDS,
    BANK_REQUIRED,
    build_schema,
    fix_date_mapping,
    label_of,
)
from .header import SCAN_ROWS, detect_header_block
from .library import HeaderLibrary
from .readers import header_names, suffix_of

# 探针比表头扫描多看几行：判断"表头下面有没有数据"要看到数据区开头
HEAD_PAD = 3

# 参与合并的门槛：字段覆盖分（账号/余额/流水号是流水特有的强信号）
FIELD_WEIGHTS: Dict[str, int] = {
    "account": 3, "balance": 3, "serial_no": 3, "dc_flag": 3,
    "tx_date": 2, "income": 2, "expense": 2, "amount": 2, "counterparty": 2,
    "summary": 1,
}
INCLUDE_SCORE = 6

# 出现这些词就不像流水，像销售/库存/工资明细
NEGATIVE_WORDS: Tuple[str, ...] = (
    "商品", "品名", "数量", "单价", "订单", "发票", "规格", "库存", "批次", "折扣",
)


def _blank(value: Any) -> bool:
    if value is None:
        return True
    if isinstance(value, str):
        return not value.strip() or value.strip().lower() in ("nan", "none", "nat")
    try:
        return bool(pd.isna(value))
    except (TypeError, ValueError):
        return False


def _text(value: Any) -> str:
    if _blank(value):
        return ""
    return str(value).strip()


def _label(item: Dict[str, Any]) -> str:
    sheet = str(item.get("sheet") or "")
    return f"{item.get('file')}!{sheet}" if sheet else str(item.get("file") or "")


# ============================================================================
# 逐个 sheet 读表头区
# ============================================================================

def _openpyxl_heads(path: Path):
    from openpyxl import load_workbook
    book = load_workbook(path, read_only=True, data_only=True)
    try:
        for sheet in book.worksheets:
            # 部分银行导出（XML/HTML 转存）的 <dimension> 只写着 A1，只读模式
            # 会信它，把每一行都截成第一格。扫描靠同行多列认表头，这里必须
            # 丢掉声明尺寸、按真实单元格重新铺行，否则整张表只剩“账户名称:”。
            sheet.reset_dimensions()
            rows: List[List[Any]] = []
            for index, row in enumerate(sheet.iter_rows(values_only=True)):
                rows.append(list(row))
                if index >= SCAN_ROWS + HEAD_PAD:
                    break
            state = str(getattr(sheet, "sheet_state", "visible"))
            yield str(sheet.title), state != "visible", rows
    finally:
        book.close()


def _pandas_heads(path: Path):
    frames = pd.read_excel(path, sheet_name=None, header=None,
                           nrows=SCAN_ROWS + HEAD_PAD, engine="calamine")
    for name, frame in frames.items():
        yield str(name), False, frame.values.tolist()


def _csv_delimiter(sample: str) -> str:
    """猜 CSV 分隔符；猜不出按逗号。

    不用 pandas 的 `sep=None`：它在"标题行只有 1 格、表头行有 8 格"时会直接
    抛 `Expected 1 fields, saw 8`——真实导出（银行抬头 + 表头）恰好长这样。
    `csv.reader` 不管每行几格，正是这里需要的容错。
    """
    try:
        return csv.Sniffer().sniff(sample, delimiters=",\t;|").delimiter
    except csv.Error:
        pass
    lines = [line for line in sample.splitlines() if line.strip()][:10]
    counts = {delimiter: sum(line.count(delimiter) for line in lines)
              for delimiter in (",", "\t", ";", "|")}
    best = max(counts, key=lambda key: counts[key])
    return best if counts[best] else ","


def _csv_rows(path: Path) -> List[List[Any]]:
    last: Optional[Exception] = None
    for encoding in ("utf-8-sig", "utf-8", "gb18030"):
        try:
            with open(path, "r", encoding=encoding, newline="") as handle:
                sample = "".join(itertools.islice(handle, 20))
                handle.seek(0)
                reader = csv.reader(handle, delimiter=_csv_delimiter(sample))
                rows: List[List[Any]] = []
                for row in itertools.islice(reader, SCAN_ROWS + HEAD_PAD + 1):
                    rows.append([cell for cell in row])
                return rows
        except (UnicodeDecodeError, csv.Error) as exc:
            last = exc
    raise ValueError(f"CSV 读不了：{last}")


def sheet_heads(path: Path) -> List[Tuple[str, bool, List[List[Any]]]]:
    """一个工作簿的所有 sheet + 隐藏标记 + 表头区行。

    `.xlsx` 走 openpyxl（能拿到 `sheet_state`，隐藏表要标出来）；读不了就退回
    calamine。`.xls/.xlsb` 只有 calamine。

    公开名从资料接入 v8 起是 `sheet_heads`：加资料时的扫描（`journal_io.intake`）
    与银行探针共用这一份，不复制第二套读表头代码。
    """
    suffix = suffix_of(path)
    if suffix in (".csv", ".txt", ".tsv"):
        return [("", False, _csv_rows(path))]
    if suffix in (".xlsx", ".xlsm", ".ods"):
        try:
            return list(_openpyxl_heads(path))
        except Exception:
            pass
    return list(_pandas_heads(path))


# 老名字：模块内/测试里早就这么用，留一个别名，不破坏现有调用
_sheet_heads = sheet_heads


# ============================================================================
# 单个 sheet 的判定
# ============================================================================

@dataclass
class SheetProbe:
    """一张 sheet 的探针结果（也是 plan 里的一行）。"""

    file: str
    path: str
    sheet: str
    hidden: bool = False
    header_row: int = 0
    header_rows: int = 1
    confident: bool = True
    columns: Tuple[str, ...] = ()
    mapping: Dict[str, str] = field(default_factory=dict)
    auto_mapping: Dict[str, str] = field(default_factory=dict)
    from_library: Tuple[str, ...] = ()
    missing: Tuple[str, ...] = ()
    include: bool = False
    forced: bool = False
    reason: str = ""
    signature: str = ""
    group: int = -1
    score: int = 0
    negative: Tuple[str, ...] = ()
    rows_head: int = 0
    samples: Tuple[Tuple[str, ...], ...] = ()
    error: str = ""

    def as_dict(self) -> Dict[str, Any]:
        return {
            "file": self.file,
            "path": self.path,
            "sheet": self.sheet,
            "hidden": bool(self.hidden),
            "header_row": int(self.header_row),
            "header_rows": int(self.header_rows),
            "confident": bool(self.confident),
            "columns": list(self.columns),
            "mapping": dict(self.mapping),
            "auto_mapping": dict(self.auto_mapping),
            "from_library": list(self.from_library),
            "missing": list(self.missing),
            "include": bool(self.include),
            "forced": bool(self.forced),
            "reason": self.reason,
            "signature": self.signature,
            "group": int(self.group),
            "score": int(self.score),
            "negative": list(self.negative),
            "rows_head": int(self.rows_head),
            "samples": [list(row) for row in self.samples],
            "error": self.error,
        }


def option_for(options: Dict[str, Any], file: str, sheet: str) -> Dict[str, Any]:
    """取这张 sheet 的人工覆盖项。

    键按优先级：`文件!sheet` → `sheet 名` → `文件`。最后一种就是老用法
    （`--bank-options '{"招行.xlsx": {"header_row": 3}}'`），单 sheet 文件仍然好用。
    """
    if not options:
        return {}
    keys = [f"{file}!{sheet}", f"{file}|{sheet}"]
    if sheet:
        keys.append(sheet)
    keys.append(file)
    for key in keys:
        value = options.get(key)
        if isinstance(value, dict):
            return value
    return {}


# 老名字，同上
_option_for = option_for


def _probe_sheet(file: str, path: str, sheet: str, hidden: bool,
                 rows: Sequence[Sequence[Any]], *, words: Sequence[str],
                 option: Dict[str, Any],
                 default_mapping: Optional[Dict[str, str]],
                 library: Optional[HeaderLibrary] = None) -> SheetProbe:
    probe = SheetProbe(file=file, path=path, sheet=sheet, hidden=bool(hidden))
    rows = [list(row) for row in rows or []]
    if not any(not _blank(cell) for row in rows for cell in row):
        probe.reason = "空表"
        probe.error = ""
        return probe

    forced = option.get("header_row") not in (None, "")
    if forced:
        index = int(option["header_row"])
        hrows = max(int(option.get("header_rows") or 1), 1)
        confident = True
        probe.forced = True
    else:
        # 多数流水只有一行表头；建行旧导出把「发生额/元」再分成借方/贷方两列，
        # 第二行整行都是更细的表头词、没有日期金额数据，才由表头块探测吞两行。
        index, hrows, confident = detect_header_block(rows, words)

    if index < 0 or index >= len(rows):
        probe.confident = False
        probe.error = f"表头行 {index} 超出表范围（共 {len(rows)} 行）"
        probe.reason = probe.error
        return probe

    probe.header_row = int(index)
    probe.header_rows = max(int(hrows), 1)
    probe.confident = bool(confident)
    probe.columns = tuple(header_names(rows[index:index + probe.header_rows]))

    body: List[List[Any]] = []
    for row in rows[index + probe.header_rows:]:
        cells = list(row)[:len(probe.columns)]
        cells += [None] * (len(probe.columns) - len(cells))
        if all(_blank(value) for value in cells):
            continue
        body.append(cells)
    probe.rows_head = len(body)
    df = pd.DataFrame(body, columns=list(probe.columns))

    schema = build_schema(df, source=path, sheet=sheet,
                          header_row=probe.header_row,
                          header_rows=probe.header_rows,
                          confident=probe.confident)
    auto = dict(schema.mapping)
    probe.auto_mapping = dict(auto)
    probe.signature = "|".join(probe.columns)
    mapping = dict(auto)

    # 库只补缺：认出来的以这张表为准，库里的映射只填还没认到的字段
    filled: List[str] = []
    if library is not None:
        stored = library.header(probe.signature) or {}
        for key, column in (stored.get("mapping") or {}).items():
            key, column = str(key), str(column)
            if not mapping.get(key) and column in df.columns:
                mapping[key] = column
                filled.append(key)
        for key, column in library.word_hints(df.columns, taken=mapping).items():
            if not mapping.get(key) and column not in mapping.values():
                mapping[key] = column
                filled.append(key)
    probe.from_library = tuple(filled)

    override = dict(option.get("mapping") or {})
    if not override and default_mapping:
        override = dict(default_mapping)
    bad: List[str] = []
    for key, column in override.items():
        if str(column) not in df.columns:
            bad.append(f"{key}={column!r}")
            continue
        mapping[str(key)] = str(column)
    mapping = fix_date_mapping(df, mapping)
    probe.mapping = dict(mapping)
    probe.missing = tuple(key for key in BANK_REQUIRED if not mapping.get(key))
    probe.score = sum(weight for key, weight in FIELD_WEIGHTS.items() if mapping.get(key))
    haystack = " ".join(probe.columns)
    probe.negative = tuple(word for word in NEGATIVE_WORDS if word in haystack)
    probe.samples = tuple(
        tuple("" if _blank(value) else str(value).strip()[:24] for value in row[:8])
        for row in body[:2])

    if bad:
        probe.error = "bank_options 里的列在这张表里不存在：" + "、".join(bad)
        probe.reason = probe.error
        return probe

    if option.get("include") is not None:
        probe.include = bool(option["include"])
        probe.forced = True
        probe.reason = "人工指定参与" if probe.include else "人工指定不参与"
        return probe

    if not body:
        probe.reason = "表头下面没有数据行"
    elif probe.missing:
        probe.reason = "缺必需字段：" + "、".join(label_of(key) for key in probe.missing)
    elif len(probe.negative) >= 2:
        probe.reason = "像业务明细（" + "、".join(probe.negative[:3]) + "），不是流水"
    elif probe.score < INCLUDE_SCORE:
        probe.reason = f"字段覆盖太少（{probe.score} 分），不像银行流水"
    else:
        probe.include = True
        probe.reason = ""
    return probe


def _assign_groups(probes: Sequence[SheetProbe]) -> None:
    groups: Dict[str, int] = {}
    for probe in probes:
        if not probe.signature:
            continue
        group = groups.get(probe.signature)
        if group is None:
            group = len(groups)
            groups[probe.signature] = group
        probe.group = group


def probe_bank(specs: Sequence[Dict[str, Any]], *,
               options: Optional[Dict[str, Any]] = None,
               default_mapping: Optional[Dict[str, str]] = None,
               library: Optional[HeaderLibrary] = None,
               words: Sequence[str] = BANK_HEADER_WORDS
               ) -> List[SheetProbe]:
    """所有文件 × 所有 sheet 的探针结果（顺序 = 文件顺序 + sheet 顺序）。

    `library` 是全局表头映射库：签名见过就补全映射，没见过就按列名词级投票
    先猜。传 `None` 用默认库；测试可以传一个临时目录的库。
    """
    options = options or {}
    library = library if library is not None else HeaderLibrary()
    probes: List[SheetProbe] = []
    for spec in specs:
        path = Path(str(spec["path"]))
        file = str(spec.get("name") or path.name)
        try:
            heads = sheet_heads(path)
        except Exception as exc:
            broken = SheetProbe(file=file, path=str(path), sheet="")
            broken.error = f"读不开：{type(exc).__name__} {exc}"
            broken.reason = broken.error
            probes.append(broken)
            continue
        for sheet, hidden, rows in heads:
            probes.append(_probe_sheet(
                file, str(path), sheet, hidden, rows, words=words,
                option=option_for(options, file, sheet),
                default_mapping=default_mapping, library=library))
    _assign_groups(probes)
    return probes


# ============================================================================
# plan：探针结果的对外形态
# ============================================================================

def plan_of(probes: Sequence[SheetProbe]) -> Dict[str, Any]:
    files: List[Dict[str, Any]] = []
    by_name: Dict[str, Dict[str, Any]] = {}
    for probe in probes:
        item = by_name.get(probe.file)
        if item is None:
            item = {"file": probe.file, "path": probe.path,
                    "sheets": 0, "included": 0}
            by_name[probe.file] = item
            files.append(item)
        item["sheets"] += 1
        if probe.include:
            item["included"] += 1
    return {"files": files, "sheets": [probe.as_dict() for probe in probes]}


def plan_from_options(specs: Sequence[Dict[str, Any]],
                      options: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """按**人工确认过的读法**出 plan；没有逐张确认就返回 None（让调用方去探）。

    加资料时已经把「哪几张表参与 / 表头在第几行 / 每列叫什么」确认过一遍，跑
    的时候再探一遍有两个坏处：慢（12 张表的簿要重新打开）和可能探出另一个
    表头行——跑出来的结果和人对过的不是同一件事，而且不报错。

    所以工作区跑功能只认这份确认：不打开文件、不猜表头，**参与的表缺一个
    `header_row` 就算没确认**（退回探测器，别拿 0 硬读）。`options` 的形状就是
    `{"文件!sheet": {"header_row": 3, "include": false, "mapping": {...}}}`，
    与 `bank_options` 一致。

    返回的 plan 与 `plan_of` 同构（`load_bank_plan` / 报告都直接吃），另外带
    `source="workspace"` 让调用方知道这不是探出来的。
    """
    options = options or {}
    sheets: List[Dict[str, Any]] = []
    files: List[Dict[str, Any]] = []
    for spec in specs:
        path = str(spec["path"])
        file = str(spec.get("name") or Path(path).name)
        prefix = f"{file}!"
        entries = [(str(key)[len(prefix):], value)
                   for key, value in options.items()
                   if str(key).startswith(prefix) and isinstance(value, dict)]
        if not entries:
            return None
        included = 0
        for sheet, option in entries:
            include = bool(option.get("include", True))
            raw_row = option.get("header_row")
            if include and raw_row in (None, ""):
                return None
            try:
                index = int(raw_row) if raw_row not in (None, "") else 0
            except (TypeError, ValueError):
                return None
            if include:
                included += 1
            sheets.append({
                "file": file,
                "path": path,
                "sheet": str(sheet),
                "hidden": False,
                "header_row": index,
                "header_rows": max(int(option.get("header_rows") or 1), 1),
                "confident": True,
                "columns": [],
                "mapping": dict(option.get("mapping") or {}),
                "auto_mapping": {},
                "from_library": [],
                "missing": [],
                "include": include,
                "forced": True,
                "reason": "" if include else "工作区里没勾选参与合并",
                "signature": "",
                "group": -1,
                "score": 0,
                "negative": [],
                "rows_head": 0,
                "samples": [],
                "error": "",
            })
        files.append({"file": file, "path": path,
                      "sheets": len(entries), "included": included})
    if not sheets:
        return None
    return {"source": "workspace", "files": files, "sheets": sheets}


def plan_from_groups(specs: Sequence[Dict[str, Any]],
                     groups: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """按工作区派生的**字段组**出 plan（不打开文件、不再探表头）。

    `groups` 形状（页面从 Dataset 的 groups 派生）::

        [{"mapping": {"tx_date": "交易日期", …},
          "sheets": [{"file": "招行.xlsx", "sheet": "1月",
                      "header_row": 0, "header_rows": 1, "include": true}, …]}]

    文件按 **basename** 对到这次 job 的输入：jobflow 建任务时已经把原件复制
    进任务目录，工作区里的绝对路径不能拿来读。组里缺表头行、缺必须字段、
    文件不在这次输入里，都直接报错——跑出来的结果和人对过的必须是一件事。
    """
    specs = list(specs or [])
    if not specs:
        raise ValueError("没有输入文件")
    paths: Dict[str, str] = {}
    for spec in specs:
        path = str(spec.get("path") or "")
        name = str(spec.get("name") or Path(path).name)
        paths[name] = path
        paths.setdefault(Path(path).name, path)

    sheets: List[Dict[str, Any]] = []
    group_index = 0
    for group in groups or []:
        mapping = {str(key): str(column)
                   for key, column in (group.get("mapping") or {}).items()
                   if column is not None and str(column).strip()}
        entries = group.get("sheets") or []
        if not entries:
            continue
        for entry in entries:
            file = str(entry.get("file") or "")
            name = Path(file).name
            path = paths.get(name)
            if not path:
                raise ValueError(
                    f"读表组里的文件 {name!r} 不在这次输入里"
                    f"（可用：{'、'.join(paths)}）")
            include = entry.get("include", True) is not False
            raw_row = entry.get("header_row")
            if include and raw_row in (None, ""):
                raise ValueError(f"{name}!{entry.get('sheet') or ''} 没确认表头行")
            missing = [key for key in BANK_REQUIRED if not mapping.get(key)]
            if include and missing:
                raise ValueError(
                    f"{name}!{entry.get('sheet') or ''} 缺必需字段："
                    + "、".join(label_of(key) for key in missing))
            index = int(raw_row) if raw_row not in (None, "") else 0
            sheets.append({
                "file": name,
                "path": path,
                "sheet": str(entry.get("sheet") or ""),
                "hidden": False,
                "header_row": index,
                "header_rows": max(int(entry.get("header_rows") or 1), 1),
                "confident": True,
                "columns": list(entry.get("columns") or []),
                "mapping": dict(mapping),
                "auto_mapping": {},
                "from_library": [],
                "missing": missing,
                "include": include,
                "forced": True,
                "reason": "" if include else "组里没勾选参与",
                "signature": "",
                "group": group_index,
                "score": 0,
                "negative": [],
                "rows_head": 0,
                "samples": [],
                "error": "",
            })
        group_index += 1

    if not sheets:
        raise ValueError("读表组里一张表都没有")
    files: List[Dict[str, Any]] = []
    for spec in specs:
        path = str(spec.get("path") or "")
        name = str(spec.get("name") or Path(path).name)
        mine = [item for item in sheets if item["file"] == name]
        files.append({
            "file": name, "path": path,
            "sheets": len(mine),
            "included": sum(1 for item in mine if item["include"]),
        })
    return {"source": "groups", "files": files, "sheets": sheets}


def plan_warnings(plan: Dict[str, Any], limit: int = 4) -> List[str]:
    """plan 里需要人知道的事：跳过了哪些表、哪些表头没把握、哪些读不开。"""
    sheets = plan.get("sheets") or []
    out: List[str] = []

    errors = [item for item in sheets if item.get("error")]
    if errors:
        head = "；".join(f"{_label(item)}：{item['error']}" for item in errors[:limit])
        more = f" 等 {len(errors)} 处" if len(errors) > limit else ""
        out.append(f"{head}{more}")
        return out

    skipped = [item for item in sheets if not item.get("include")]
    if skipped:
        head = "、".join(_label(item) for item in skipped[:limit])
        more = f" 等 {len(skipped)} 张" if len(skipped) > limit else ""
        reasons = sorted({str(item.get("reason") or "") for item in skipped} - {""})
        tail = f"：{'；'.join(reasons[:3])}" if reasons else ""
        out.append(f"{len(skipped)} 张表没参与合并（{head}{more}）{tail}")

    timid = [item for item in sheets if item.get("include") and not item.get("confident")]
    if timid:
        head = "、".join(_label(item) for item in timid[:limit])
        out.append(f"{len(timid)} 张表头没把握（{head}）：先核对表头行再跑")
    return out


def plan_groups(plan: Dict[str, Any]) -> List[Dict[str, Any]]:
    """按表头签名归组：给页面/日志看"12 个月其实是一种表头"。"""
    groups: Dict[int, Dict[str, Any]] = {}
    for item in plan.get("sheets") or []:
        group = int(item.get("group", -1))
        if group < 0:
            continue
        entry = groups.setdefault(group, {
            "group": group, "sheets": [], "included": 0,
            "columns": list(item.get("columns") or []),
            "mapping": dict(item.get("mapping") or {}),
        })
        entry["sheets"].append(_label(item))
        if item.get("include"):
            entry["included"] += 1
    return [groups[key] for key in sorted(groups)]
