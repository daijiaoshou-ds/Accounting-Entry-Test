# -*- coding: utf-8 -*-
"""字段组校验：契约（键/列/必须字段）+ 试读（与正式读表同源）。

**单组**的校验只在这里：

    kind 合法 → 映射 key 属于该 kind 的字段表 → 映射列在组列/合成列里
    → 必须字段齐全（必须字段清单由调用方从 features.declarations.gate_of 注入，
      本模块不 import features）→ 试读（最多 3 张参与表 × 前 200 行）

批次 / 工作区级约束（覆盖视图、同类只一份、账最多一组、活跃运行……）属于
任务层（`validateIntake`），不在这里。库只做建议，校验从不读历史库。

试读只读表头行下面几十/几百行，不读全表、不跑 prepare。口径与正式读表同源：
流水走 `read_frame_meta → build_schema → Bank → apply_mapping`，账走
`read_frame_meta → build_schema → Journal`，不另写第二套认列/折算。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

import pandas as pd

from .bank import (
    BANK_FIELDS,
    SYNTHETIC_COLUMNS,
    Bank,
    _derive_income_expense,
    apply_mapping as apply_bank_mapping,
    build_schema as build_bank_schema,
)
from .fields import FIELDS, FieldSpec
from .journal import Journal, parse_dates
from .kinds import all as all_kinds
from .kinds import has as has_kind
from .kinds import reader_of
from .readers import read_frame_meta
from .schema import build_schema as build_journal_schema

# 采样上限：写死常量，调用方不能靠传大数字把整表读进来。
TRIAL_ROWS = 200
TRIAL_SHEETS = 3

DATE_KEYS = frozenset({"date", "tx_date"})

# 银行导出用横线占位表示“这一方向没有发生额”；读表时 Bank.money 会落成 0，
# 试读若把它当解析失败，会把正常的单边流水误报成金额列质量差。
_ZERO_PLACEHOLDERS = frozenset({"-", "--", "—", "——", "－", "－－", "/"})


def _issue(code: str, message: str, field: str = "") -> Dict[str, Any]:
    out: Dict[str, Any] = {"code": code, "message": message}
    if field:
        out["field"] = field
    return out


def _field_specs(kind: str) -> Tuple[FieldSpec, ...]:
    return tuple(BANK_FIELDS if reader_of(kind) == "bank" else FIELDS)


def _label_of(kind: str, key: str) -> str:
    for spec in _field_specs(kind):
        if spec.key == key:
            return spec.label
    return key


def _clean_mapping(raw: Any) -> Dict[str, str]:
    if not isinstance(raw, Mapping):
        return {}
    out: Dict[str, str] = {}
    for key, value in raw.items():
        if value is None:
            continue
        column = str(value).strip()
        if not column:
            continue
        out[str(key).strip()] = column
    return out


def _clean_sheets(raw: Any) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, Mapping):
            continue
        sheet = dict(item)
        sheet["include"] = sheet.get("include") is not False
        out.append(sheet)
    return out


# ============================================================================
# 读一张表的样本
# ============================================================================

def _read_sample(sheet: Mapping[str, Any], rows: int) -> Tuple[pd.DataFrame, Any]:
    path = str(sheet.get("path") or sheet.get("file") or "").strip()
    if not path or not Path(path).is_file():
        raise ValueError(f"文件不存在：{path or '（未给路径）'}")
    raw_index = sheet.get("header_row")
    try:
        index = int(raw_index) if raw_index not in (None, "") else 0
    except (TypeError, ValueError):
        index = 0
    if index < 0:
        index = 0
    try:
        header_rows = max(int(sheet.get("header_rows") or 1), 1)
    except (TypeError, ValueError):
        header_rows = 1
    name = str(sheet.get("sheet") or "").strip()
    df, engine, meta = read_frame_meta(
        Path(path), Path(path).name,
        sheet=(name or None),
        header_row=index, header_rows=header_rows, auto_header=False,
        nrows=(index + header_rows + int(rows)),
    )
    return df, meta


def _prepare_bank_frame(df: pd.DataFrame, meta: Any, path: str,
                        mapping: Mapping[str, str]) -> Tuple[pd.DataFrame, Dict[str, str]]:
    schema = build_bank_schema(
        df, engine=meta.engine, source=path, sheet=meta.sheet,
        header_row=meta.header_row, header_rows=meta.header_rows,
        confident=True)
    # 与 read_bank(derive=True) 同序：先让「只有金额 + 方向」的折算列兑现，
    # 再盖人工映射（映射里的 收入/支出(折算) 才有列可落）。
    df, schema = _derive_income_expense(df, schema)
    bank = Bank(df, schema, source=path, preamble=meta.preamble)
    apply_bank_mapping(bank, dict(mapping))
    return bank.df, dict(bank.schema.mapping)


def _prepare_journal_frame(df: pd.DataFrame, meta: Any, path: str,
                           mapping: Mapping[str, str]) -> Tuple[pd.DataFrame, Dict[str, str]]:
    schema = build_journal_schema(
        df, engine=meta.engine, source=path, sheet=meta.sheet,
        header_row=meta.header_row, header_rows=meta.header_rows,
        header_confident=True)
    journal = Journal(df, schema, source=path)
    out = {key: col for key, col in mapping.items() if col in journal.df.columns}
    # 只把真实存在的列盖上去；不存在的列单独报，不让它悄悄变成"自动识别"
    for key, col in mapping.items():
        if col in journal.df.columns:
            journal.schema.mapping[key] = col
    return journal.df, out


# ============================================================================
# 样本检查
# ============================================================================

def _text(value: Any) -> str:
    if value is None:
        return ""
    try:
        if pd.isna(value):
            return ""
    except (TypeError, ValueError):
        pass
    text = str(value).strip()
    return "" if text.lower() in ("nan", "none", "nat", "null") else text


def _nonblank_mask(series: pd.Series) -> pd.Series:
    texts = pd.Series([_text(value) for value in series.tolist()], dtype=object)
    return texts != ""


def _money_parse(series: pd.Series, mask: pd.Series) -> pd.Series:
    """返回可解析掩码（只在非空值上判断）。与 Journal.money/Bank.money 同口径。"""
    texts = pd.Series([_text(value) for value in series.tolist()], dtype=object)
    cleaned = (texts.str.replace(",", "", regex=False)
               .str.replace("，", "", regex=False).str.strip())
    numbers = pd.to_numeric(cleaned.where(mask), errors="coerce")
    return (numbers.notna() | cleaned.isin(_ZERO_PLACEHOLDERS)) & mask


def _ratio_text(fail: int, total: int) -> str:
    pct = round(fail * 100.0 / total) if total else 0
    return f"{pct}%"


def _check_samples(df: pd.DataFrame, mapping: Mapping[str, str], kind: str,
                   required: Sequence[str]) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []
    specs = {spec.key: spec for spec in _field_specs(kind)}
    required_set = set(required)

    columns = {}
    for key, column in mapping.items():
        columns.setdefault(column, []).append(key)
    for column, keys in columns.items():
        if len(keys) > 1:
            names = "、".join(_label_of(kind, key) for key in keys)
            warnings.append(_issue(
                "duplicate_column",
                f"多个字段映射到同一列「{column}」：{names}",
                keys[0]))

    for key, column in mapping.items():
        if column not in df.columns:
            continue
        spec = specs.get(key)
        if spec is None:
            continue
        series = df[column]
        mask = _nonblank_mask(series)
        total = int(mask.sum())
        if key in required_set and total == 0:
            warnings.append(_issue(
                "required_empty",
                f"必须字段「{spec.label}」在样本里全为空（列「{column}」）",
                key))
            continue
        if total == 0:
            continue

        if key in DATE_KEYS or spec.kind == "date":
            parsed = parse_dates(series)
            ok = parsed.notna() & mask
            fail = int((mask & ~ok).sum())
            if fail == total:
                errors.append(_issue(
                    "date_parse_fail",
                    f"日期字段「{spec.label}」样本 {total} 行全部解析失败，确认表头行/映射",
                    key))
            elif fail * 10 >= total:
                warnings.append(_issue(
                    "date_parse_low",
                    f"日期字段「{spec.label}」样本 {total} 行中 {fail} 行解析失败"
                    f"（{_ratio_text(fail, total)}），确认表头行/映射",
                    key))
        elif spec.kind == "money":
            ok = _money_parse(series, mask)
            fail = int((mask & ~ok).sum())
            if fail == total:
                errors.append(_issue(
                    "money_parse_fail",
                    f"金额字段「{spec.label}」样本 {total} 行全部解析失败，确认表头行/映射",
                    key))
            elif fail * 10 >= total:
                warnings.append(_issue(
                    "money_parse_low",
                    f"金额字段「{spec.label}」样本 {total} 行中 {fail} 行解析失败"
                    f"（{_ratio_text(fail, total)}），确认表头行/映射",
                    key))
    return errors, warnings


# ============================================================================
# 单个组
# ============================================================================

def verify_group(group: Mapping[str, Any], *,
                 required: Sequence[str] = (),
                 rows: int = TRIAL_ROWS,
                 sheets_limit: int = TRIAL_SHEETS) -> Dict[str, Any]:
    group_id = str(group.get("group_id") or group.get("id") or "")
    kind = str(group.get("kind") or "").strip()
    mapping = _clean_mapping(group.get("mapping"))
    columns = [str(column).strip() for column in (group.get("columns") or [])
               if str(column).strip()]
    errors: List[Dict[str, Any]] = []
    warnings: List[Dict[str, Any]] = []

    if not kind or not has_kind(kind):
        errors.append(_issue(
            "unknown_kind",
            f"未知资料类型 {kind!r}（可用：{'、'.join(k.id for k in all_kinds())}）"))
        return {"group_id": group_id, "errors": errors, "warnings": warnings}

    specs = {spec.key: spec for spec in _field_specs(kind)}
    bank_kind = reader_of(kind) == "bank"
    allowed_synthetic = set(SYNTHETIC_COLUMNS) if bank_kind else set()
    allowed_columns = set(columns) | allowed_synthetic

    # 1) 映射 key 属于该 kind 字段表
    for key in mapping:
        if key not in specs:
            errors.append(_issue(
                "unknown_field",
                f"「{kind}」没有字段「{key}」"
                f"（可用：{'、'.join(specs)}）",
                key))

    # 2) 映射列在组列 / 合成列里
    for key, column in mapping.items():
        # 老工作区的组没有存列名清单（columns 为空）：这一层跳过，交给下面
        # 试读按实际表头判断；新工作区的列名来自扫描，照常硬校验。
        if columns and key in specs and column not in allowed_columns:
            errors.append(_issue(
                "unknown_column",
                f"「{kind}」的映射指向了这组里没有的列：{key}={column}",
                key))

    # 3) 必须字段齐全
    for key in required:
        if key in specs and not mapping.get(key):
            label = specs[key].label
            errors.append(_issue(
                "missing_required",
                f"缺必须字段：{label}",
                key))

    sheets = [sheet for sheet in _clean_sheets(group.get("sheets"))
              if sheet.get("include") is not False]
    if not sheets:
        errors.append(_issue("no_sheets", "没有参与读取的表（至少要有一张 sheet 勾选参与）"))
        return {"group_id": group_id, "errors": errors, "warnings": warnings}

    # 4) 试读：最多 sample_sheets 张参与表 × 前 rows 行
    sampled = 0
    read_rows = 0
    read_errors = 0
    empty_warnings: List[Dict[str, Any]] = []
    empty_required: Dict[str, Dict[str, Any]] = {}
    filled_required: set = set()
    for sheet in sheets[:max(int(sheets_limit), 1)]:
        path = str(sheet.get("path") or sheet.get("file") or "")
        label = f"{sheet.get('file') or Path(path).name or path}!{sheet.get('sheet') or ''}"
        try:
            df, meta = _read_sample(sheet, rows)
        except Exception as exc:  # noqa: BLE001 - 坏表逐条报，不拦别的表
            read_errors += 1
            warnings.append(_issue(
                "sheet_read_failed", f"{label} 读不开：{exc}"))
            continue
        sampled += 1
        try:
            if bank_kind:
                frame, _applied = _prepare_bank_frame(df, meta, path, mapping)
            else:
                frame, _applied = _prepare_journal_frame(df, meta, path, mapping)
        except Exception as exc:  # noqa: BLE001
            errors.append(_issue(
                "mapping_failed", f"{label} 按映射读表失败：{exc}"))
            continue

        # 实际读出来的列：映射里的列必须在（合成列要真被兑现出来）
        for key, column in mapping.items():
            if key not in specs:
                continue
            if column not in frame.columns:
                errors.append(_issue(
                    "column_missing",
                    f"{label} 读出来的列里没有映射列「{column}」（字段 {key}）",
                    key))
        sample = frame.head(int(rows))
        if len(sample) == 0:
            # 同组里某个月流水恰好 0 笔很正常；只要还有别的表有数据，
            # 空表只说明这个月没交易，不该报“必须字段样本为空”误导人。
            empty_warnings.append(_issue(
                "no_rows", f"{label} 表头下面没有读取到数据行"))
            continue
        read_rows += len(sample)
        sample_errors, sample_warnings = _check_samples(sample, mapping, kind, required)
        errors.extend(sample_errors)
        for warning in sample_warnings:
            if warning.get("code") == "required_empty":
                empty_required.setdefault(str(warning.get("field") or ""), warning)
            else:
                warnings.append(warning)
        for key in required:
            column = mapping.get(key)
            if column in sample.columns and bool(_nonblank_mask(sample[column]).any()):
                filled_required.add(str(key))

    if read_rows == 0 and empty_warnings:
        # 整组抽样都没有一行数据时仍要明确警告（可能只是表头/空模板）
        warnings.extend(empty_warnings)
    for key, warning in empty_required.items():
        if key in filled_required:
            continue
        # 流水的收入/支出按月/按户本来就可能只有一边有发生额：另一边全空是
        # 业务常态，不是缺字段。只有两边都没有任何非空值时才值得提醒。
        if bank_kind and key in ("income", "expense") and (
                {"income", "expense"} & filled_required):
            continue
        warnings.append(warning)
    if sampled == 0 and read_errors:
        errors.append(_issue(
            "read_failed",
            f"参与的表都读不开（{read_errors} 张），没法试读"))
    # 去重（同一字段/编码的多张表样本错误只报一次即可；这里保序去重）
    def _dedupe(items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        seen = set()
        out: List[Dict[str, Any]] = []
        for item in items:
            key = (item.get("field"), item.get("code"), item.get("message"))
            if key in seen:
                continue
            seen.add(key)
            out.append(item)
        return out

    return {"group_id": group_id, "errors": _dedupe(errors),
            "warnings": _dedupe(warnings)}


def verify(plan: Mapping[str, Any], *,
           requirements: Optional[Mapping[str, Sequence[str]]] = None
           ) -> Dict[str, Any]:
    """校验一份计划里的全部字段组。

    `requirements` 是 `{kind: 必须字段清单}`（CLI 从
    `features.declarations.gate_of` 注入）；`journal_io` 不 import features。
    """
    plan = plan if isinstance(plan, Mapping) else {}
    req = dict(requirements or {})
    try:
        rows = int(plan.get("sample_rows", TRIAL_ROWS) or TRIAL_ROWS)
    except (TypeError, ValueError):
        rows = TRIAL_ROWS
    rows = max(1, min(rows, TRIAL_ROWS))
    try:
        sheets_limit = int(plan.get("sample_sheets", TRIAL_SHEETS) or TRIAL_SHEETS)
    except (TypeError, ValueError):
        sheets_limit = TRIAL_SHEETS
    sheets_limit = max(1, min(sheets_limit, TRIAL_SHEETS))

    groups: List[Dict[str, Any]] = []
    flat_errors: List[Dict[str, Any]] = []
    flat_warnings: List[Dict[str, Any]] = []
    for raw in plan.get("groups") or []:
        if not isinstance(raw, Mapping):
            continue
        kind = str(raw.get("kind") or "").strip()
        result = verify_group(raw, required=tuple(req.get(kind) or ()),
                              rows=rows, sheets_limit=sheets_limit)
        groups.append(result)
        for item in result["errors"]:
            flat_errors.append({"group_id": result["group_id"], **item})
        for item in result["warnings"]:
            flat_warnings.append({"group_id": result["group_id"], **item})
    return {
        "ok": not flat_errors,
        "groups": groups,
        "errors": flat_errors,
        "warnings": flat_warnings,
    }


__all__ = ["TRIAL_ROWS", "TRIAL_SHEETS", "verify", "verify_group"]
