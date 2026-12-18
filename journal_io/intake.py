# -*- coding: utf-8 -*-
"""资料接入 v8 · P0：扫描文件 → Sheet → 按完整列名分组。

为什么单独一层：加资料时用户还**没有选类型**。一份工作簿里可能同时有序时账、
银行流水、说明页、销售明细，类型要等结构摆出来之后才由人指定。这时能确定的
只有结构：

    表头在第几行 / 列叫什么 / 哪几张表的列名完全一样

先把这三样扫清楚，人再给每组选类型；映射是「列名 + 类型」的纯函数
（`mapping_for`），不需要重新打开文件。分组只按**完整原始列名**，不按字段
重叠——序时账有凭证号、部门、制单人，流水不可能有，映射片段重叠不算同一结构。

P0 只做只读扫描：不建任务、不落盘、不改 `task.json`、不碰执行路径。银行流水
那套 include 策略（负词、字段覆盖分）是类型定了之后的事，这里不做。

产物形状：

    files   文件清单（各几张表、几个组、有没有读不开）
    sheets  每张表的表头行 / 列名 / 样例行 / 是否隐藏 / 是否没把握 / 错误
    groups  按完整列名归并的字段组（id = 短 hash，columns 保留第一张表的顺序）
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple, Union

import pandas as pd

from .bank import (
    BANK_FIELD_BY_KEY,
    BANK_FIELDS,
    BANK_HEADER_WORDS,
    DERIVED_EXPENSE,
    DERIVED_INCOME,
    PARTY_BY_DIRECTION,
    PREAMBLE_ACCOUNT,
    amount_series,
    find_direction_column,
    find_directional_party,
    find_preamble_account,
)
from .fields import FIELDS, FieldSpec
from .header import detect_header_block
from .kinds import get as kind_of
from .kinds import reader_of
from .probe import option_for, sheet_heads
from .readers import header_names
from .schema import HEADER_WORDS, detect_with

# 类型未定时的表头词表：账 + 流水去重并集。宁可多认一行让 `confident=False`
# 提示人核对，也不要用半个词表把真正的表头漏过去（漏了会认成"没有列名"）。
SCAN_WORDS: Tuple[str, ...] = tuple(dict.fromkeys(
    tuple(HEADER_WORDS) + tuple(BANK_HEADER_WORDS)))

FileSpec = Union[str, Path, Mapping[str, Any]]


# ============================================================================
# 小工具
# ============================================================================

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


def _label(item: Mapping[str, Any]) -> str:
    sheet = str(item.get("sheet") or "")
    return f"{item.get('file')}!{sheet}" if sheet else str(item.get("file") or "")


def _norm(text: Any) -> str:
    """列名归一化：全半角统一 + 去首尾空白。

    只做这两步，不动内部空格、不动重名后缀——归一化过头会把两张本来不同的
    表并成一组，映射按第一张表的列名落地，第二张就读不到列了。
    """
    return unicodedata.normalize("NFKC", str(text)).strip()


def _signature(columns: Sequence[str]) -> str:
    """组签名：完整列名排序后序列化（顺序不同、内容相同 → 同一结构）。"""
    return json.dumps(sorted(_norm(column) for column in columns),
                      ensure_ascii=False)


def _unpack(item: FileSpec) -> Tuple[str, str]:
    """文件清单的一项 → (显示名, 路径)。字符串 / Path / {path, name} 都收。"""
    if isinstance(item, Mapping):
        path = str(item.get("path") or item.get("file") or "")
        name = str(item.get("name") or Path(path).name)
    else:
        path = str(item)
        name = Path(path).name
    if not path:
        raise ValueError("scan 的文件清单里有空路径")
    return name, path


# ============================================================================
# 单张 sheet
# ============================================================================

def _body(rows: Sequence[Sequence[Any]], index: int, header_rows: int,
          width: int) -> List[List[Any]]:
    """表头下方的数据行（只取表头区里能看到的几行，用于给出样例）。"""
    out: List[List[Any]] = []
    for row in rows[index + header_rows:]:
        cells = list(row)[:width]
        cells += [None] * (width - len(cells))
        if all(_blank(value) for value in cells):
            continue
        out.append(cells)
    return out


def _scan_sheet(file: str, path: str, sheet: str, hidden: bool,
                rows: Sequence[Sequence[Any]],
                option: Mapping[str, Any]) -> Dict[str, Any]:
    item: Dict[str, Any] = {
        "file": file,
        "path": path,
        "sheet": sheet,
        "hidden": bool(hidden),
        "header_row": 0,
        "header_rows": 1,
        "confident": False,
        "columns": [],
        "rows_head": 0,
        "samples": [],
        # 表头区里找到的本方账号（列里没有账号时用它）
        "account": None,
        # 按值认出来的收支方向列 / 按方向取交易方的两列
        "direction": None,
        "party": None,
        "group": -1,
        "group_id": "",
        "signature": "",
        "reason": "",
        "error": "",
    }
    raw = [list(row) for row in rows or []]
    if not any(not _blank(cell) for row in raw for cell in row):
        item["reason"] = "空表"
        return item

    forced = option.get("header_row") not in (None, "")
    if forced:
        try:
            index = int(option["header_row"])
        except (TypeError, ValueError):
            item["error"] = f"header_row 不是整数：{option['header_row']!r}"
            item["reason"] = item["error"]
            return item
        try:
            header_rows = max(int(option.get("header_rows") or 1), 1)
        except (TypeError, ValueError):
            header_rows = 1
        confident = True
    else:
        # 单行是常态；两层表头只有下一行整行都是更细的表头词时才合并，
        # 拿不准仍只认一行（人工可用 overrides 明确指定 header_rows）。
        index, header_rows, confident = detect_header_block(raw, SCAN_WORDS)

    if index < 0 or index >= len(raw):
        item["error"] = f"表头行 {index} 超出表范围（共 {len(raw)} 行）"
        item["reason"] = item["error"]
        return item

    columns = list(header_names(raw[index:index + header_rows]))
    body = _body(raw, index, header_rows, len(columns))
    item.update({
        "header_row": int(index),
        "header_rows": int(header_rows),
        "confident": bool(confident),
        "columns": columns,
        "rows_head": len(body),
        # 表头窗口内每列的非空计数，只用于映射建议（尤其是同名语义列谁更有值可比）。
        # 不是全表统计：大表只看到扫描窗口里的样例行，不能拿来下全表结论。
        "column_stats": {
            "rows": len(body),
            "nonblank": {
                str(column): sum(
                    1 for row in body
                    if col_index < len(row) and not _blank(row[col_index]))
                for col_index, column in enumerate(columns)
            },
        },
        "samples": [
            [_text(value)[:24] for value in row[:8]]
            for row in body[:2]
        ],
    })
    # 表头上面那段（「查询账号」「银行账号」→ 右边一格）：列里没有账号时用它
    if int(index) > 0:
        item["account"] = find_preamble_account(raw[:int(index)])
    # 收支方向：只有一列金额（折叠收支）时才需要提示怎么拆。
    # 金额带正负号（有负数）→ 符号为准（正=收入/负=支出），不看交易类型列；
    # 金额全为非负（无符号）才按值找方向列。
    bank_map = detect_with([str(column).strip() for column in columns], BANK_FIELDS)
    amount_col = str(bank_map.get("amount") or "")
    split_cols = bool(bank_map.get("income") or bank_map.get("expense"))
    direction = None
    if amount_col and amount_col in columns and not split_cols:
        col_index = columns.index(amount_col)
        amounts = amount_series([
            row[col_index] if col_index < len(row) else None for row in body
        ])
        negative = int((amounts < 0).sum())
        positive = int((amounts > 0).sum())
        if negative > 0:
            direction = {
                "basis": "sign", "column": amount_col,
                "income": ["正数"], "expense": ["负数"],
                "coverage": 1.0, "rows": int(len(amounts)),
            }
        else:
            found = find_direction_column(columns, body)
            if found:
                direction = {"basis": "column", **found}
            else:
                direction = {
                    "basis": "sign", "assumed": True, "column": amount_col,
                    "income": ["正数"], "expense": ["负数"],
                    "coverage": 0.0, "rows": int(len(amounts)),
                }
    item["direction"] = direction
    if direction or split_cols:
        party = find_directional_party(columns)
        if party and direction:
            party = {**party, "by": str(direction.get("column") or ""),
                     "basis": str(direction.get("basis") or "column")}
        item["party"] = party
    if not body:
        item["reason"] = "表头下面没有数据行"
    return item


def _broken(file: str, path: str, exc: Exception) -> Dict[str, Any]:
    message = f"读不开：{type(exc).__name__}: {exc}"
    return {
        "file": file,
        "path": path,
        "sheet": "",
        "hidden": False,
        "header_row": 0,
        "header_rows": 1,
        "confident": False,
        "columns": [],
        "rows_head": 0,
        "column_stats": {"rows": 0, "nonblank": {}},
        "samples": [],
        "group": -1,
        "group_id": "",
        "signature": "",
        "reason": message,
        "error": message,
    }


# ============================================================================
# 分组
# ============================================================================

def _direction_mode(direction: Any) -> Optional[Tuple[str, str]]:
    """真正有样本的收支方向提示 → `(依据, 列名)`；空表没有资格参与比较。"""
    if not isinstance(direction, Mapping):
        return None
    try:
        rows = int(direction.get("rows") or 0)
    except (TypeError, ValueError):
        rows = 0
    if rows <= 0:
        return None
    basis = str(direction.get("basis") or "")
    column = str(direction.get("column") or "")
    if basis == "sign" and column:
        return basis, column
    if basis == "column" and column:
        return basis, column
    return None


def _assign_groups(sheets: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """按完整列名硬分组：列名集合一模一样才是同一结构。

    没有列名（空表 / 读不开 / 表头行越界）的表不进组，但仍留在 `sheets` 里，
    由页面告诉人"这张为什么没进来"。
    """
    groups: List[Dict[str, Any]] = []
    by_signature: Dict[str, Dict[str, Any]] = {}
    account_hits: Dict[int, int] = {}
    account_ambiguous: set = set()
    for item in sheets:
        columns = item.get("columns") or []
        if not columns:
            continue
        signature = _signature(columns)
        item["signature"] = signature
        group = by_signature.get(signature)
        if group is None:
            group = {
                # 短 hash 只用于前端 key / 跨次扫描对齐；分组本身按 signature，
                # 不用 hash 做相等判断（万一撞了也不会把两张表并错）。
                "id": hashlib.sha1(signature.encode("utf-8")).hexdigest()[:8],
                "group": len(groups),
                "signature": signature,
                "columns": list(columns),
                "sheets": [],
                "files": [],
                # 表头区找到的账号（同一组可能对应多个账号，比如两家银行同一个模板）
                "accounts": [],
                "account_conflict": False,
                # 无账号列时，是否每张表都在标题区各自找到一个且无歧义的账号。
                # 多个月是不同账户很常见（每份流水一个户），可逐表取数，不算冲突。
                "account_by_sheet": False,
                "account_ambiguous": False,
                # 组内所有表在扫描窗口里的逐列非空计数（仅供映射建议/初筛）。
                "column_stats": {
                    "rows": 0,
                    "nonblank": {str(column): 0 for column in columns},
                },
                # 收支方向列 / 按方向取交易方（组内一致才用）
                "direction": None,
                "direction_conflict": False,
                "party": None,
                "party_conflict": False,
                "count": 0,
                "hidden": 0,
                "confident": 0,
            }
            by_signature[signature] = group
            groups.append(group)

        item["group"] = int(group["group"])
        item["group_id"] = str(group["id"])
        label = _label(item)
        if label not in group["sheets"]:
            group["sheets"].append(label)
        if item["file"] not in group["files"]:
            group["files"].append(item["file"])
        group["count"] += 1
        if item["hidden"]:
            group["hidden"] += 1
        if item["confident"]:
            group["confident"] += 1
        stats = item.get("column_stats") if isinstance(item.get("column_stats"), Mapping) else {}
        try:
            stat_rows = max(int(stats.get("rows") or 0), 0)
        except (TypeError, ValueError):
            stat_rows = 0
        if stat_rows:
            nonblank = stats.get("nonblank") if isinstance(stats.get("nonblank"), Mapping) else {}
            group_stats = group["column_stats"]
            group_stats["rows"] += stat_rows
            for column in group.get("columns") or []:
                try:
                    count = max(int(nonblank.get(column) or 0), 0)
                except (TypeError, ValueError):
                    count = 0
                group_stats["nonblank"][column] = (
                    int(group_stats["nonblank"].get(column) or 0) + count)
        hint = item.get("account") or {}
        if hint.get("value"):
            key = id(group)
            account_hits[key] = account_hits.get(key, 0) + 1
            if hint.get("conflicts"):
                account_ambiguous.add(key)
        for entry in [hint, *list(hint.get("conflicts") or [])]:
            value = str(entry.get("value") or "")
            if not value:
                continue
            if any(str(existing.get("value") or "") == value
                   for existing in group["accounts"]):
                continue
            group["accounts"].append({
                key: entry.get(key) for key in ("value", "label", "raw", "where", "problem")
            })
        group["account_conflict"] = len(group["accounts"]) > 1
        direction = item.get("direction")
        mode = _direction_mode(direction)
        if mode:
            current = group["direction"]
            if current is None:
                group["direction"] = {
                    key: direction.get(key)
                    for key in ("basis", "column", "income", "expense",
                                "coverage", "assumed")
                    if direction.get(key) is not None
                }
            else:
                # current 是组级精简提示（不留 rows），直接看它的依据/列名即可
                current_mode = (str(current.get("basis") or ""),
                                str(current.get("column") or ""))
                if mode[0] == "column" and current_mode[0] == "column":
                    if mode[1] != current_mode[1]:
                        group["direction_conflict"] = True
                    else:
                        # 同一方向列：不同月份可能只出现来账或只出现往账，合并取值
                        for key in ("income", "expense"):
                            values = list(dict.fromkeys(
                                [*list(current.get(key) or []),
                                 *list(direction.get(key) or [])]))
                            if values:
                                current[key] = values[:8]
                elif mode[0] == "column" and current_mode[0] == "sign":
                    # 有的月金额带负数（按符号），有的月全为正、只能靠方向列的值。
                    # 组提示保留「方向列」这套，读表时带负数的表仍按符号优先；
                    # 映射里显式给出方向列，也能让全为正的那些月兑现。
                    group["direction"] = {
                        key: direction.get(key)
                        for key in ("basis", "column", "income", "expense",
                                    "coverage", "assumed")
                        if direction.get(key) is not None
                    }
                elif mode[0] == "sign" and current_mode[0] == "sign":
                    # 有的月只进不出，可能只是按符号兜底；组提示保留不确定标记
                    if direction.get("assumed"):
                        current["assumed"] = True
                # 带负数的月按符号、全为正的月按方向列（值识别）是正常的
                # 逐表口径；组提示有方向列时优先给方向列，读表仍每张各自 resolve。
        party = item.get("party")
        if party:
            current = group["party"]
            if current is None:
                group["party"] = dict(party)
            elif (str(current.get("income") or "") != str(party.get("income") or "")
                  or str(current.get("expense") or "") != str(party.get("expense") or "")):
                group["party_conflict"] = True
    for group in groups:
        key = id(group)
        hits = account_hits.get(key, 0)
        real_account_column = detect_with(
            [str(column) for column in group.get("columns") or ()],
            BANK_FIELDS).get("account", "")
        group["account_ambiguous"] = key in account_ambiguous
        group["account_by_sheet"] = bool(
            not real_account_column and hits > 0 and hits == int(group.get("count") or 0)
            and key not in account_ambiguous)
    return groups


# ============================================================================
# 对外入口
# ============================================================================

def scan(files: Union[FileSpec, Sequence[FileSpec]],
         overrides: Union[Mapping[str, Any], None] = None) -> Dict[str, Any]:
    """扫描一批文件的所有 Sheet：表头行、列名、分组。

    Args:
        files: 路径 / Path / `{path, name}`，一个或一批。
        overrides: 逐张表的人工覆盖，形状与 `bank_options` 一致：
            `{"文件!sheet": {"header_row": 3, "header_rows": 1}}`；
            键按 `文件!sheet` → `sheet` → `文件` 的优先级取（`probe.option_for`）。
            只认表头行，不认 include / mapping——那些要等类型定了再说。

    Returns:
        `{"files": [...], "sheets": [...], "groups": [...]}`。
        坏文件、空表、读不开的表逐条带 `error` / `reason`，不中断整次扫描。
    """
    if isinstance(files, (str, Path, Mapping)):
        files = [files]
    options = dict(overrides or {})

    out_files: List[Dict[str, Any]] = []
    sheets: List[Dict[str, Any]] = []
    ranges: List[Tuple[Dict[str, Any], int, int]] = []

    for raw_spec in files:
        file, path = _unpack(raw_spec)
        entry: Dict[str, Any] = {
            "file": file, "path": path,
            "sheets": 0, "groups": 0, "errors": 0, "error": "",
        }
        out_files.append(entry)
        start = len(sheets)
        try:
            heads = sheet_heads(Path(path))
        except Exception as exc:          # 坏文件不拖垮别的文件
            item = _broken(file, path, exc)
            sheets.append(item)
            entry["error"] = item["error"]
            ranges.append((entry, start, len(sheets)))
            continue

        for sheet, hidden, rows in heads:
            try:
                item = _scan_sheet(
                    file, path, sheet, hidden, rows,
                    option_for(options, file, sheet))
            except Exception as exc:      # 单张表读坏了，别的表照扫
                item = _broken(file, path, exc)
                item["sheet"] = str(sheet)
                item["hidden"] = bool(hidden)
            sheets.append(item)
        entry["sheets"] = len(sheets) - start
        ranges.append((entry, start, len(sheets)))

    groups = _assign_groups(sheets)
    for entry, start, end in ranges:
        chunk = sheets[start:end]
        entry["groups"] = len({item["group"] for item in chunk
                               if item["group"] >= 0})
        entry["errors"] = sum(1 for item in chunk if item["error"])
    return {"files": out_files, "sheets": sheets, "groups": groups}


def _bank_alias_candidates(spec: FieldSpec,
                           columns: Sequence[str]) -> List[Tuple[int, str, int, int]]:
    """某银行字段在**真实列名**里的全部候选：`(列序号, 列名, 最长的命中别名, 最早别名序号)`。"""
    out: List[Tuple[int, str, int, int]] = []
    for col_index, column in enumerate(columns):
        lowered = column.lower()
        if any(word.lower() in lowered for word in spec.excludes):
            continue
        hits = [(alias_index, len(alias)) for alias_index, alias in enumerate(spec.aliases)
                if alias.lower() in lowered]
        hits.extend((len(spec.aliases) + index, len(alias))
                    for index, alias in enumerate(spec.exact)
                    if alias.lower() == lowered)
        if not hits:
            continue
        out.append((col_index, column, max(length for _index, length in hits),
                    min(index for index, _length in hits)))
    return out


def _coverage(stats: Any, column: str) -> Optional[float]:
    """扫描窗口里这一列的非空率；没有可用的数据行时返回 None（不拿缺数据当 0）。"""
    if not isinstance(stats, Mapping):
        return None
    nonblank = stats.get("nonblank")
    if not isinstance(nonblank, Mapping):
        return None
    try:
        rows = int(stats.get("rows") or 0)
        count = int(nonblank.get(column) or 0)
    except (TypeError, ValueError):
        return None
    if rows <= 0:
        return None
    return max(0, min(count, rows)) / rows


def _refine_bank_suggestion(mapping: Dict[str, str], columns: Sequence[str],
                            stats: Optional[Mapping[str, Any]]) -> Dict[str, str]:
    """银行可选列建议的语义优先 + 样本非空率裁决。

    只改建议，不参与校验。两处最容易“名字像就配错”：
      - 流水号优先真正的交易流水号/账户明细编号；凭证号只作兜底，除非它真正有值
        而交易流水号候选在扫描窗口里全空。
      - 多个摘要候选（摘要/用途/客户附言/备注…）都在时，若有样本数据，选非空率
        最高的；打平保留按列名本来的优先项，避免没有依据地乱换。
    """
    out = dict(mapping)
    used = set(out.values())

    summary_spec = BANK_FIELD_BY_KEY["summary"]
    current_summary = str(out.get("summary") or "")
    summary_other = {column for column in used if column != current_summary}
    summary_cands = [
        item for item in _bank_alias_candidates(summary_spec, columns)
        if item[1] not in summary_other
    ]
    scored_summary = [
        (item, _coverage(stats, item[1])) for item in summary_cands
    ]
    observed_summary = [(item, cov) for item, cov in scored_summary if cov is not None]
    if observed_summary:
        best_cov = max(cov for _item, cov in observed_summary)
        if current_summary and any(item[1] == current_summary and cov == best_cov
                                   for item, cov in observed_summary):
            chosen = current_summary
        else:
            chosen = min(
                (item for item, cov in observed_summary if cov == best_cov),
                key=lambda item: (item[3], len(item[1]), item[0]),
            )[1]
        out["summary"] = chosen

    serial_spec = BANK_FIELD_BY_KEY["serial_no"]
    current_serial = str(out.get("serial_no") or "")
    serial_other = {column for column in set(out.values()) if column != current_serial}
    serial_cands = [
        item for item in _bank_alias_candidates(serial_spec, columns)
        if item[1] not in serial_other
    ]
    if serial_cands:
        def serial_key(entry: Tuple[Any, Optional[float]]) -> Tuple[float, int, int, int]:
            item, cov = entry
            return (cov if cov is not None else -1.0, item[2], -len(item[1]), -item[0])

        serial_scored = [(item, _coverage(stats, item[1])) for item in serial_cands]
        non_voucher = [(item, cov) for item, cov in serial_scored if "凭证" not in item[1]]
        voucher = [(item, cov) for item, cov in serial_scored if "凭证" in item[1]]
        chosen_serial = ""
        if non_voucher:
            best_real = max(non_voucher, key=serial_key)
            best_real_cov = best_real[1] if best_real[1] is not None else 0.0
            best_voucher = max(voucher, key=serial_key) if voucher else None
            best_voucher_cov = (best_voucher[1] or 0.0) if best_voucher else 0.0
            if best_real_cov > 0 or best_voucher_cov <= 0:
                chosen_serial = best_real[0][1]
            else:
                chosen_serial = best_voucher[0][1]
        elif voucher:
            chosen_serial = max(voucher, key=serial_key)[0][1]
        if chosen_serial:
            out["serial_no"] = chosen_serial
    return out


def mapping_for(columns: Sequence[str], kind: str,
                required: Sequence[str] = ()) -> Dict[str, Any]:
    """列名 + 资料类型 → 字段映射 + 缺哪些必须字段（纯函数，不读文件）。

    类型定了才调这里。`required` 由调用方从 `features.declarations.gate_of(kind)`
    传来，journal_io 不 import features（配置页每问一次字段就把 torch 拉起来
    不值）。值级的 `fix_date_mapping`（「交易时间」只有时分秒）留到真正读表时
    再做，这一步只看列名（银行流水的流水号/摘要等自动建议会按字段语义优先选列；
    摘要的样本非空率裁决要等上层把扫描统计作为提示传进 `mapping_with_hints`）。

    Args:
        columns: 表头列名（顺序不限，认列是纯名字匹配）。
        kind: 资料类型 id（`journal_io.kinds`）。
        required: 必须字段 key；缺了会出现在 `missing` 里。

    Returns:
        `{"kind", "mapping", "missing", "unmapped"}`。
    """
    if isinstance(columns, str):
        columns = [columns]
    if isinstance(required, str):
        required = [required]

    spec = kind_of(kind)
    fields: Tuple[FieldSpec, ...] = tuple(
        BANK_FIELDS if spec.reader == "bank" else FIELDS)
    known = {field.key for field in fields}
    needed = tuple(str(key) for key in required)
    unknown = [key for key in needed if key not in known]
    if unknown:
        raise ValueError(
            f"{spec.id} 没有这些字段：{'、'.join(unknown)}"
            f"（可用：{'、'.join(field.key for field in fields)}）")

    clean = [str(column).strip() for column in columns]
    mapping = detect_with(clean, fields)
    if spec.reader == "bank":
        mapping = _refine_bank_suggestion(mapping, clean, None)
    if (spec.reader == "bank" and mapping.get("amount")
            and not mapping.get("income") and not mapping.get("expense")):
        # 只有一列金额（折叠收支）：收入 / 支出由它折算。
        # 带符号就按正负；无符号时读表阶段再按值找方向列（不依赖列名）。
        mapping["income"] = DERIVED_INCOME
        mapping["expense"] = DERIVED_EXPENSE
    used = set(mapping.values())
    return {
        "kind": spec.id,
        "mapping": dict(mapping),
        "missing": [key for key in needed if not mapping.get(key)],
        "unmapped": [column for column in clean if column not in used],
    }


def _account_hint(raw: Any) -> Dict[str, Any]:
    """`account` 提示：`{value, label}` / 纯数字串 / 空 → 规范化成带 value 的字典。"""
    if not raw:
        return {}
    if isinstance(raw, Mapping):
        out = {str(key): item for key, item in raw.items()}
        digits = re.sub(r"\D", "", str(out.get("value") or ""))
        if not digits:
            return {}
        out["value"] = digits
        return out
    digits = re.sub(r"\D", "", str(raw))
    return {"value": digits} if digits else {}


def mapping_with_hints(columns: Sequence[str], kind: str,
                       required: Sequence[str] = (), *,
                       account: Any = None,
                       direction: Optional[Mapping[str, Any]] = None,
                       party: Optional[Mapping[str, Any]] = None,
                       stats: Optional[Mapping[str, Any]] = None,
                       ) -> Dict[str, Any]:
    """`mapping_for` + 扫描提示（表头区账号 / 方向列 / 付款人收款人 / 样本非空计数）。

    与 `journal map` 共用同一套提示落地规则：账号落 `账号(标题区)`、单金额
    落到折算列、交易方按方向取；`stats` 只裁决摘要等可选列的建议。返回
    `sources` 供页面/AI 解释合成列的依据。不读文件：提示来自 `scan`。
    """
    if isinstance(columns, str):
        columns = [columns]
    clean = [str(column).strip() for column in columns]
    value = mapping_for(clean, kind, required)
    bank_kind = reader_of(kind) == "bank"
    mapping: Dict[str, str] = dict(value["mapping"])
    if bank_kind and stats is not None:
        mapping = _refine_bank_suggestion(mapping, clean, stats)
    sources: Dict[str, Any] = {}

    hint = _account_hint(account)
    if bank_kind and hint and not mapping.get("account"):
        mapping["account"] = PREAMBLE_ACCOUNT
        sources["account"] = {"column": PREAMBLE_ACCOUNT, **hint}

    direction = direction if isinstance(direction, Mapping) else {}
    amount_col = str(mapping.get("amount") or "")
    if (bank_kind and mapping.get("income") == DERIVED_INCOME
            and mapping.get("expense") == DERIVED_EXPENSE):
        basis = str(direction.get("basis") or "")
        flag_col = str(direction.get("column") or "")
        if basis == "column" and flag_col and flag_col in clean:
            mapping["dc_flag"] = flag_col
            for key in ("income", "expense"):
                sources[key] = {
                    "column": DERIVED_INCOME if key == "income" else DERIVED_EXPENSE,
                    "basis": "column",
                    "by": flag_col,
                    "values": list(direction.get(key) or []),
                }
        else:
            source = {
                "basis": "sign",
                "by": amount_col or flag_col,
                "values": ["正数", "负数"],
            }
            if direction.get("assumed"):
                source["assumed"] = True
            for key in ("income", "expense"):
                sources[key] = {
                    "column": DERIVED_INCOME if key == "income" else DERIVED_EXPENSE,
                    **source,
                }

    party = party if isinstance(party, Mapping) else {}
    if bank_kind and party and party.get("income") and party.get("expense") \
            and not mapping.get("counterparty"):
        mapping["counterparty"] = PARTY_BY_DIRECTION
        source = {"column": PARTY_BY_DIRECTION, **party}
        if not source.get("basis"):
            if mapping.get("dc_flag"):
                source["basis"] = "column"
            elif (mapping.get("income") not in (None, "", DERIVED_INCOME)
                  or mapping.get("expense") not in (None, "", DERIVED_EXPENSE)):
                source["basis"] = "columns"
            else:
                source["basis"] = "sign"
        if not source.get("by"):
            source["by"] = str(mapping.get("dc_flag") or amount_col or "")
        sources["counterparty"] = source

    used = set(mapping.values())
    return {
        "kind": value["kind"],
        "mapping": mapping,
        "missing": [key for key in (required or ()) if not mapping.get(key)],
        "unmapped": [column for column in clean if column not in used],
        "sources": sources,
    }
