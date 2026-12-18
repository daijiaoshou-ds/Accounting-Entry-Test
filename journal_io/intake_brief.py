# -*- coding: utf-8 -*-
"""AI 配置资料用的 brief 组装（纯数据；不读文件、不写工作区）。

输入是一次 AI 上传批次的扫描结果（`journal scan`）+ 批次元信息；输出：

    文件清单 / 工作区已有类型 / 资料类型契约与字段目录
    每个字段组：来源表（0 基 + Excel 1 基行号）、样例行、警告/提示、
    只给字段覆盖够的 kind 的建议映射（含 synthetic/sources/confidence）、历史沉淀
    账号 / 收支方向 / 交易方提示（来自扫描）

`journal_io` 不 import features：字段门槛由 CLI 从
`features.declarations.gate_of` 注入后传进来。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence

from .bank import BANK_FIELDS, PREAMBLE_ACCOUNT
from .fields import FIELDS
from .intake_library import IntakeLibrary
from .kinds import all as all_kinds
from .kinds import reader_of
from .schema import detect_with


def _fields_of(kind: str):
    return BANK_FIELDS if reader_of(kind) == "bank" else FIELDS


def _labels_of(kind: str) -> Dict[str, str]:
    return {field.key: field.label for field in _fields_of(kind)}


def _sheet_label(item: Mapping[str, Any]) -> str:
    file = str(item.get("file") or "")
    sheet = str(item.get("sheet") or "")
    return f"{file}!{sheet}" if sheet else file


def build_brief(plan: Mapping[str, Any], gates: Mapping[str, Mapping[str, Sequence[str]]],
                library: Optional[IntakeLibrary] = None) -> Dict[str, Any]:
    """组装 brief。`gates` 形状：`{kind: {"required": (...), "optional": (...)}}`。"""
    plan = plan if isinstance(plan, Mapping) else {}
    library = library if library is not None else IntakeLibrary()
    scan = plan.get("scan") if isinstance(plan.get("scan"), Mapping) else {}
    scan_sheets = list(scan.get("sheets") or [])
    scan_groups = list(scan.get("groups") or [])

    kinds_out: List[Dict[str, Any]] = []
    catalog: Dict[str, List[Dict[str, Any]]] = {}
    for spec in all_kinds():
        gate = gates.get(spec.id) or {}
        required = [str(key) for key in gate.get("required") or ()]
        optional = [str(key) for key in gate.get("optional") or ()]
        kinds_out.append({
            "id": spec.id,
            "label": spec.label,
            "reader": spec.reader,
            "many": bool(spec.many),
            "hint": spec.hint,
            "required": required,
            "optional": optional,
            "fields": {"required": required, "optional": optional},
        })
        required_set = set(required)
        catalog[spec.id] = [{
            "key": field.key,
            "label": field.label,
            "kind": field.kind,
            "required": field.key in required_set,
        } for field in _fields_of(spec.id)]

    groups_out: List[Dict[str, Any]] = []
    for group in scan_groups:
        gid = str(group.get("id") or "")
        columns = [str(column) for column in (group.get("columns") or [])]
        # 表内已经有账号列时，标题区多个账号只是背景信息（按行区分即可），
        # 不能再当「表头冲突」警告把 AI 吓得整组 ignore。
        real_account_column = detect_with(columns, BANK_FIELDS).get("account", "")
        items = [item for item in scan_sheets
                 if str(item.get("group_id") or "") == gid
                 or (gid and str(item.get("group") if item.get("group") is not None else "")
                     == str(group.get("group") if group.get("group") is not None else ""))]
        # 同一组里 sheets 顺序 = scan 顺序；按 group 序号兜底去重
        if not items and group.get("group") is not None:
            items = [item for item in scan_sheets
                     if item.get("group") == group.get("group")]

        sheets_out: List[Dict[str, Any]] = []
        warnings: List[str] = []
        notes: List[str] = []
        for item in items:
            has_columns = bool(item.get("columns")) and not item.get("error")
            header_row = int(item.get("header_row") or 0)
            entry = {
                "file": str(item.get("file") or ""),
                "sheet": str(item.get("sheet") or ""),
                "header_row": header_row,
                # 与 0 基的 header_row 并列给出 Excel 实际行号，免得 AI 读偏一行
                "header_row_1based": header_row + 1,
                "header_rows": max(int(item.get("header_rows") or 1), 1),
                "include": bool(has_columns),
                "hidden": bool(item.get("hidden")),
                "confident": bool(item.get("confident")),
                "rows_head": int(item.get("rows_head") or 0),
                "error": str(item.get("error") or ""),
                "reason": str(item.get("reason") or ""),
            }
            sheets_out.append(entry)
            label = _sheet_label(item)
            if entry["error"]:
                warnings.append(f"{label}：{entry['error']}")
            elif not has_columns:
                warnings.append(f"{label}：{entry['reason'] or '没有列名'}")
            else:
                if not entry["confident"]:
                    warnings.append(
                        f"表头置信度低：{label}（第 {header_row + 1} 行），请核对")
                if entry["reason"]:
                    warnings.append(f"{label}：{entry['reason']}")

        if group.get("direction_conflict"):
            warnings.append("组内不同表的收支方向列不一致")
        if group.get("party_conflict"):
            warnings.append("组内不同表的交易方列不一致")

        included = [sheet for sheet in sheets_out if sheet["include"]]
        first_label = None
        if included:
            first = included[0]
            first_label = (f"{first['file']}!{first['sheet']}"
                           if first["sheet"] else first["file"])
        samples: List[Any] = []
        for item in items:
            label = _sheet_label(item)
            if (first_label is not None and label == first_label
                    and not item.get("error") and item.get("columns")):
                samples = [list(row) for row in (item.get("samples") or [])][:2]
                break
        if not samples and included:
            for item in items:
                if not item.get("error") and item.get("columns"):
                    samples = [list(row) for row in (item.get("samples") or [])][:2]
                    break

        accounts = [item for item in (group.get("accounts") or [])
                    if isinstance(item, Mapping)]
        account = None
        values = "、".join(str(item.get("value") or "") for item in accounts)
        by_sheet = bool(group.get("account_by_sheet"))
        has_hint_meta = "account_by_sheet" in group
        if accounts and real_account_column and len(accounts) > 1:
            notes.append(
                f"表头区有多个账号：{values}；表内有账号列「{real_account_column}」，"
                "映射到该列按行区分即可")
        elif accounts and not real_account_column:
            safe = by_sheet or (not has_hint_meta and len(accounts) == 1
                                and not group.get("account_conflict")
                                and not group.get("account_ambiguous"))
            if safe:
                account = {"value": str(accounts[0].get("value") or ""),
                           "label": str(accounts[0].get("label") or "")}
                if by_sheet or len(accounts) > 1:
                    # 每张表各有自己的标题区账号（可能按月/按户不同），读表时
                    # `账号(标题区)` 是逐表兑现的，不是把第一个账号复制到全组。
                    account.update({"by_sheet": True,
                                    "values": [str(item.get("value") or "")
                                               for item in accounts]})
                    if by_sheet:
                        notes.append(
                            f"各表标题区各有 1 个账号：{values}；表内没有账号列，"
                            f"可映射标题区账号列「{PREAMBLE_ACCOUNT}」，"
                            "读表时按每张表各自取值")
            elif group.get("account_ambiguous"):
                warnings.append(
                    f"表头区有多个不同账号：{values}；表内没有账号列，"
                    "不要自动猜标题区账号，需要确认账号来源或检查是否缺账号列")
            else:
                warnings.append(
                    f"表头区只在部分表找到账号（{values}）；表内没有账号列，"
                    "不要统一套用标题区账号，需要确认缺少的账号或补账号列")
        elif (len(accounts) == 1 and not group.get("account_conflict")
              and (real_account_column or not has_hint_meta or by_sheet)):
            account = {"value": str(accounts[0].get("value") or ""),
                       "label": str(accounts[0].get("label") or "")}
        direction = group.get("direction") if not group.get("direction_conflict") else None
        direction = dict(direction) if isinstance(direction, Mapping) else None
        party = group.get("party") if not group.get("party_conflict") else None
        party = dict(party) if isinstance(party, Mapping) else None

        suggestions: Dict[str, Any] = {}
        omitted_kinds: List[str] = []
        for spec in all_kinds():
            gate = gates.get(spec.id) or {}
            required = [str(key) for key in gate.get("required") or ()]
            suggested = library.suggest(
                columns, spec.id, required,
                account=account, direction=direction, party=party,
                stats=group.get("column_stats"))
            missing = [str(key) for key in (suggested.get("missing") or [])]
            total = len(required)
            matched = total - len(missing)
            # 必须字段覆盖率不到 3/4 的 kind 不摆建议：流水表硬配成序时账/采购，
            # 看似像样的 mapping 只会把模型带偏；保留的那几项标 high / medium。
            if total and matched * 4 < total * 3:
                omitted_kinds.append(spec.id)
                continue
            mapping = dict(suggested.get("mapping") or {})
            labels = _labels_of(spec.id)
            synthetic = sorted({str(column) for column in mapping.values()
                                if str(column) not in set(columns)})
            suggestions[spec.id] = {
                "mapping": mapping,
                "sources": dict(suggested.get("sources") or {}),
                "synthetic": synthetic,
                "confidence": "high" if not missing else "medium",
                "matched_required": matched,
                "required_total": total,
                "missing": missing,
                "missing_labels": [labels.get(key, key) for key in missing],
                "from_history": bool(suggested.get("from_history")),
                "source": str(suggested.get("source") or "auto"),
            }
        history = [{
            "kind": str(item.get("kind") or ""),
            "mapping": dict(item.get("mapping") or {}),
            "source": str(item.get("source") or "manual"),
            "hits": int(item.get("hits") or 0),
        } for item in library.history(columns)]

        groups_out.append({
            "group_id": gid,
            "signature": str(group.get("signature") or ""),
            "columns": columns,
            "sheets": sheets_out,
            "samples": samples,
            "warnings": list(dict.fromkeys(warnings)),
            "notes": list(dict.fromkeys(notes)),
            "accounts": [{
                "value": str(item.get("value") or ""),
                "label": str(item.get("label") or ""),
            } for item in accounts],
            "suggestions": suggestions,
            "suggestions_omitted": omitted_kinds,
            "history": history,
            "column_stats": group.get("column_stats") or {"rows": 0, "nonblank": {}},
            "account": account,
            "direction": direction,
            "party": party,
        })

    files = plan.get("files")
    if not isinstance(files, list) or not files:
        files = [{
            "name": str(item.get("file") or Path(str(item.get("path") or "")).name),
            "path": str(item.get("path") or ""),
            "bytes": 0,
        } for item in (scan.get("files") or []) if isinstance(item, Mapping)]
    else:
        files = [{
            "name": str(item.get("name") or Path(str(item.get("path") or "")).name),
            "path": str(item.get("path") or ""),
            "bytes": int(item.get("bytes") or 0),
        } for item in files if isinstance(item, Mapping)]

    workspace = plan.get("workspace") if isinstance(plan.get("workspace"), Mapping) else {}
    workspace_kinds = workspace.get("kinds")
    if not isinstance(workspace_kinds, list):
        workspace_kinds = plan.get("workspace_kinds")
    workspace_kinds = [str(kind) for kind in (workspace_kinds or [])]

    return {
        "ok": True,
        "task": str(plan.get("task") or ""),
        "task_name": str(plan.get("task_name") or ""),
        "batch": str(plan.get("batch") or ""),
        "dir": str(plan.get("dir") or ""),
        "files": files,
        "workspace": {"kinds": workspace_kinds},
        "kinds": kinds_out,
        "field_catalog": catalog,
        "column_stats_note": "groups[].column_stats 只统计扫描时读到的样例行"
                             "（非空数/样例行数），用于初筛与建议映射，不代表全表完整率。",
        "groups": groups_out,
    }


__all__ = ["build_brief"]
