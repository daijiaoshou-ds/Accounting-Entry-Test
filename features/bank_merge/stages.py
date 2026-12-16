# -*- coding: utf-8 -*-
"""银行流水合并 —— 阶段实现。

    read    逐份读 → 认列（人工确认的映射优先）→ 规范化 → 合并
    export  写一份可下载的合并结果（流水 + 文件清单）

**为什么合并是独立的基座**：同一份流水，核对要"按科目配对"，以后的分析要
"按交易方/月度归类"，各写一套读法的话，表头、日期、收付方向迟早各认各的。
读与认列只做一次，落到规范列上，下游只认这组列。

**每一行都留底**：`_source`（来源文件）+ `_row`（原文件第几行）。合并表里出
问题还能追回原件——这一条比"表看起来整齐"重要。
"""

from __future__ import annotations

import json
from typing import Any, Dict, List

import pandas as pd

import journal_io
from jobflow.stage import Ctx, StageResult

REQUIRES = journal_io.BANK_REQUIRED

# 导出列：给用户看的名字（库里仍是 canonical 列名）
EXPORT_COLUMNS = [
    ("_source", "来源文件"), ("_row", "来源行"), ("account", "账号"),
    ("date", "日期"), ("party", "交易方"), ("currency", "币种"), ("income", "收入金额"),
    ("expense", "支出金额"), ("summary", "摘要"), ("serial", "流水号"),
    ("balance", "余额"),
]


def _plan(ctx: Ctx) -> Dict[str, Any]:
    """出读表计划：工作区确认过的读法优先，没有才探。

    加资料时页面已经把「哪张表参与 / 表头在第几行 / 每列叫什么」确认过，并
    随资料存成**字段组**。跑的时候直接按组出 plan，一个文件都不打开；老调用方
    仍可用 `bank_options`（P1 的确认读法），只在两者都没有时才探。
    """
    paths = ctx.job.input_paths("bank")
    if not paths:
        raise ValueError(
            "缺少银行流水：银行流水合并要至少一份流水文件。"
            "用 `--input bank=<文件>`（可重复）传。")
    specs = [{"path": str(path), "name": path.name} for path in paths]

    # 新路径：工作区派生的字段组（文件 / sheet / 表头行 / 组映射都在里面）
    raw_groups = ctx.options.get("bank_groups")
    if raw_groups:
        if isinstance(raw_groups, str):
            try:
                raw_groups = json.loads(raw_groups)
            except json.JSONDecodeError as exc:
                raise ValueError(f"bank_groups 不是合法 JSON：{exc}") from None
        if raw_groups:
            return journal_io.plan_from_groups(specs, raw_groups)

    # 老路径：`文件!sheet` 的确认读法（老工作区 / 老 agent）
    options = ctx.options.get("bank_options") or {}
    confirmed = journal_io.plan_from_options(specs, options)
    if confirmed is not None:
        return confirmed
    probes = journal_io.probe_bank(
        specs,
        options=options,
        default_mapping=ctx.options.get("bank_mapping") or None)
    return journal_io.plan_of(probes)


def _account_warnings(report: Dict[str, Any]) -> List[str]:
    """账号列的问题逐份点名：空了没法配科目、精度丢了只能重导、位数可疑是认错列。"""
    warnings: List[str] = []
    for entry in report.get("sheets") or report.get("files") or []:
        name = str(entry.get("file") or "")
        if entry.get("sheet"):
            name = f"{name}!{entry['sheet']}"
        for item in entry.get("account_problems") or []:
            kind = item.get("kind")
            count = item.get("count") or 0
            sample = "、".join(str(value) for value in (item.get("samples") or [])[:2])
            if kind == "empty":
                warnings.append(
                    f"「{name}」有 {count} 行账号为空：这些行没法和银行明细科目联动。")
            elif kind in ("precision", "scientific"):
                warnings.append(
                    f"「{name}」有 {count} 行账号是长数字/科学计数法（如 {sample}）："
                    "Excel 按数字存储时尾数可能已经丢了，把该列设成文本重新导出。")
            elif kind == "short":
                warnings.append(
                    f"「{name}」有 {count} 行账号不足 8 位（如 {sample}）："
                    "可能把别的列认成了账号。")
    return warnings


def _direction_warnings(report: Dict[str, Any]) -> List[str]:
    """全正金额又没有方向列：可能本期只有收入，也可能流水缺了方向字段。

    不拦着人映射（这种情况人工映射也补不出方向列），照常按全部收入处理，
    但要在警告里把两种可能说清楚，让人知道该不该重新导出。
    """
    out: List[str] = []
    for entry in report.get("sheets") or report.get("files") or []:
        source = entry.get("direction_source") or {}
        if not source.get("assumed"):
            continue
        name = str(entry.get("file") or "")
        if entry.get("sheet"):
            name = f"{name}!{entry['sheet']}"
        col = source.get("column") or "交易金额"
        out.append(
            f"「{name}」的「{col}」全是正数且找不到收支方向列：已按全部收入处理。"
            "如果该户本期实际有支出，说明流水缺了方向字段，请重新导出上传。")
    return out


def run_read(ctx: Ctx) -> StageResult:
    plan = _plan(ctx)
    # 工作区确认过的读法：表头 / 参与的表都是人点过的，不用再提示"没把握"
    source = str(plan.get("source") or "probe")
    confirmed = source in ("groups", "workspace")
    table, report = journal_io.load_bank_plan(plan)
    if table.empty:
        raise ValueError("银行流水读出来是空表（一行数据都没有），检查文件与表头行")

    bad_dates = int(pd.to_datetime(table["date"], errors="coerce").isna().sum())
    warnings: List[str] = []
    if not confirmed:
        warnings.extend(journal_io.plan_warnings(plan))
    warnings.extend(_account_warnings(report))
    warnings.extend(_direction_warnings(report))
    duplicated = report.get("duplicates") or {}
    if duplicated.get("extra"):
        pairs = (duplicated.get("samples") or [])[:3]
        names = "、".join(str(item.get("serial")) for item in pairs)
        warnings.append(
            f"有 {duplicated['extra']} 行流水号重复（{names}…）：同一笔可能被两份"
            "流水各导了一遍。默认不删，先在导出里核对。")
    if bad_dates:
        warnings.append(f"{bad_dates} 行交易日期解析不出来：检查「交易日期」列映射或表头行。")

    ctx.save("merged.parquet", table)
    ctx.save_json("report.json", report)
    ctx.save_json("plan.json", plan)

    # 把这次"怎么读对的"记进全局库：下个月同表头直接复用，改过的列名还能
    # 帮别的银行认列。工作区确认过的读法不用学——那就是人给的，不是探出来的。
    learned = {"headers": 0, "words": 0}
    if not confirmed:
        try:
            learned = journal_io.learn_bank_plan(plan)
        except Exception as exc:  # noqa: BLE001 - 库坏了也得把流水交出去
            warnings.append(f"映射库没写进去（不影响合并结果）：{type(exc).__name__}: {exc}")

    accounts = report.get("accounts") or []
    groups = journal_io.plan_groups(plan)
    facts = {
        "files": len(report.get("files") or []),
        "sheets": len(report.get("sheets") or []),
        "rows": int(len(table)),
        "accounts": accounts,
        "account_count": len(accounts),
        "deduped": int(report.get("deduped") or 0),
        "duplicates": duplicated,
        "bad_dates": bad_dates,
        "warnings": warnings,
        "per_file": report.get("files") or [],
        "per_sheet": report.get("sheets") or [],
        "library": learned,
        "plan": {"groups": groups,
                 "source": source,
                 "included": sum(1 for item in plan.get("sheets") or []
                                 if item.get("include")),
                 "sheets": len(plan.get("sheets") or [])},
    }
    ctx.log("  " + f"{facts['files']} 份流水 / {facts['sheets']} 张表 → "
            f"{facts['rows']:,} 行 / {facts['account_count']} 个账号"
            + (f"（重复 {duplicated.get('extra')} 行未删）" if duplicated.get("extra") else ""))
    if source == "groups":
        ctx.log("  读法来自工作区字段组（没有再探表头）")
    elif source == "workspace":
        ctx.log("  读法来自工作区确认（没有再探表头）")
    else:
        ctx.log("  读法是自动探测的（命令行 / 没有确认过的读法）")
    return StageResult(facts=facts)


def _export_rows(table: pd.DataFrame) -> pd.DataFrame:
    out = pd.DataFrame()
    for key, label in EXPORT_COLUMNS:
        column = table[key] if key in table.columns else pd.Series([None] * len(table))
        if key == "date":
            column = pd.to_datetime(column, errors="coerce")
            column = column.dt.strftime("%Y-%m-%d").where(column.notna(), "")
        elif key == "account":
            # 账号必须写成文本：数字格式在 Excel 里会显示成 7.56E+14，
            # 19 位还会丢尾数。这里再洗一遍，老 parquet 里是数字的也转回文本。
            column = column.map(lambda value: journal_io.clean_account(value)[0])
        elif key in ("party", "summary", "serial"):
            column = column.map(
                lambda value: "" if value is None or pd.isna(value) else str(value))
        out[label] = column.tolist() if hasattr(column, "tolist") else column
    return out


def run_export(ctx: Ctx) -> StageResult:
    table = ctx.load("merged.parquet", "read")
    report = ctx.load_json("report.json", "read")
    stream = _export_rows(table)

    per_file = report.get("files") or []
    per_sheet = report.get("sheets") or []
    if per_sheet:
        manifest = pd.DataFrame([{
            "文件": item.get("file"),
            "sheet": item.get("sheet"),
            "行数": item.get("rows"),
            "最早日期": item.get("date_from"),
            "最晚日期": item.get("date_to"),
            "表头行": item.get("header_row"),
        } for item in per_sheet],
            columns=["文件", "sheet", "行数", "最早日期", "最晚日期", "表头行"])
    else:
        manifest = pd.DataFrame(per_file, columns=["file", "rows", "date_from", "date_to"])
        manifest = manifest.rename(columns={
            "file": "文件", "rows": "行数", "date_from": "最早日期", "date_to": "最晚日期",
        })

    # 账号是下游配科目的键，单列一张：这次涉及哪几个户、各覆盖到哪天
    account_rows = pd.DataFrame([{
        "账号": item.get("account") or "（空）",
        "行数": item.get("rows"),
        "最早日期": item.get("date_from"),
        "最晚日期": item.get("date_to"),
        "来源文件": "、".join(item.get("files") or []),
    } for item in (report.get("accounts") or [])],
        columns=["账号", "行数", "最早日期", "最晚日期", "来源文件"])

    stem = str(ctx.job.state["input"]["filename"]).rsplit(".", 1)[0]
    out_dir = ctx.job.dir / "out" / "export"
    written = journal_io.write_sheets(
        {"流水": stream, "文件清单": manifest, "账号清单": account_rows},
        out_dir / f"{stem}_银行流水合并.xlsx",
        target="download", autofilter=True,
        widths={"流水": {"账号": 24}, "账号清单": {"账号": 24}})

    facts = {
        "rows": int(len(stream)),
        "files": int(len(per_file)),
        "sheets": int(len(per_sheet)),
        "warnings": list(ctx.facts("read").get("warnings") or []),
        "summary": [f"合并 {len(per_file)} 份流水 / {len(per_sheet) or len(per_file)} 张表"
                    f" → {len(stream):,} 行 / {len(account_rows)} 个账号"],
        "export": {"format": written.fmt, "seconds": written.seconds,
                   "hint": written.hint},
        "files_out": written.paths,
    }
    return StageResult(
        artifacts={"result": written.paths.get("流水"),
                   **{f"sheet:{key}": value for key, value in written.paths.items()}},
        facts=facts)
