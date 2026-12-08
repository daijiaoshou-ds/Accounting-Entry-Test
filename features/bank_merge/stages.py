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

from typing import Any, Dict, List

import pandas as pd

import journal_io
from jobflow.stage import Ctx, StageResult

REQUIRES = journal_io.BANK_REQUIRED

# 导出列：给用户看的名字（库里仍是 canonical 列名）
EXPORT_COLUMNS = [
    ("_source", "来源文件"), ("_row", "来源行"), ("account", "账号"),
    ("date", "日期"), ("party", "交易方"), ("income", "收入金额"),
    ("expense", "支出金额"), ("summary", "摘要"), ("serial", "流水号"),
    ("balance", "余额"),
]


def _specs(ctx: Ctx) -> List[Dict[str, Any]]:
    """任务里的流水文件 → `load_bank_files` 要的 specs。

    每份文件的 sheet / 表头行 / 映射从任务的 `bank_options` 取（页面按文件确认
    过）；没给就自动认。`bank_mapping` 是老的"所有文件共用一份映射"，仍然认。
    """
    paths = ctx.job.input_paths("bank")
    if not paths:
        raise ValueError(
            "缺少银行流水：银行流水合并要至少一份流水文件。"
            "用 `--input bank=<文件>`（可重复）传。")
    options = ctx.options.get("bank_options") or {}
    shared = ctx.options.get("bank_mapping") or {}
    specs: List[Dict[str, Any]] = []
    for path in paths:
        per = options.get(path.name) or options.get(str(path)) or {}
        specs.append({
            "path": path,
            "name": path.name,
            "sheet": per.get("sheet") or None,
            "header_row": per.get("header_row"),
            "mapping": per.get("mapping") or shared,
        })
    return specs


def run_read(ctx: Ctx) -> StageResult:
    specs = _specs(ctx)
    table, report = journal_io.load_bank_files(specs)
    if table.empty:
        raise ValueError("银行流水读出来是空表（一行数据都没有），检查文件与表头行")

    bad_dates = int(pd.to_datetime(table["date"], errors="coerce").isna().sum())
    warnings: List[str] = []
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
    facts = {
        "files": len(report.get("files") or []),
        "rows": int(len(table)),
        "deduped": int(report.get("deduped") or 0),
        "duplicates": duplicated,
        "bad_dates": bad_dates,
        "warnings": warnings,
        "per_file": report.get("files") or [],
    }
    ctx.log("  " + f"{facts['files']} 份流水 → {facts['rows']:,} 行"
            + (f"（重复 {duplicated.get('extra')} 行未删）" if duplicated.get("extra") else ""))
    return StageResult(facts=facts)


def _export_rows(table: pd.DataFrame) -> pd.DataFrame:
    out = pd.DataFrame()
    for key, label in EXPORT_COLUMNS:
        column = table[key] if key in table.columns else pd.Series([None] * len(table))
        if key == "date":
            column = pd.to_datetime(column, errors="coerce")
            column = column.dt.strftime("%Y-%m-%d").where(column.notna(), "")
        out[label] = column.tolist() if hasattr(column, "tolist") else column
    return out


def run_export(ctx: Ctx) -> StageResult:
    table = ctx.load("merged.parquet", "read")
    report = ctx.load_json("report.json", "read")
    stream = _export_rows(table)

    per_file = report.get("files") or []
    manifest = pd.DataFrame(per_file, columns=["file", "rows", "date_from", "date_to"])
    manifest = manifest.rename(columns={
        "file": "文件", "rows": "行数", "date_from": "最早日期", "date_to": "最晚日期",
    })

    stem = str(ctx.job.state["input"]["filename"]).rsplit(".", 1)[0]
    out_dir = ctx.job.dir / "out" / "export"
    written = journal_io.write_sheets(
        {"流水": stream, "文件清单": manifest},
        out_dir / f"{stem}_银行流水合并.xlsx",
        target="download", autofilter=True)

    facts = {
        "rows": int(len(stream)),
        "files": int(len(per_file)),
        "warnings": list(ctx.facts("read").get("warnings") or []),
        "summary": [f"合并 {len(per_file)} 份流水 → {len(stream):,} 行"],
        "export": {"format": written.fmt, "seconds": written.seconds,
                   "hint": written.hint},
        "files_out": written.paths,
    }
    return StageResult(
        artifacts={"result": written.paths.get("流水"),
                   **{f"sheet:{key}": value for key, value in written.paths.items()}},
        facts=facts)
