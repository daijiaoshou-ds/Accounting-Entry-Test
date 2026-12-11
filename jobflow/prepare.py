# -*- coding: utf-8 -*-
"""科目组合预处理（`journal prepare`）。

一张凭证"由哪些科目组成"，是多个功能都要用的输入：

    序时账清洗        一级科目 + 方向
    对方科目分析      一级 + 明细科目 + 方向（它叫"模式"）

这里做的是**原生序时账**上的组合：只看这一行是借还是贷，不做任何归一化。
对方科目分析里真正的"模式"是在 **SS 归一化之后**才算的（负金额翻边、同科目
借贷两向拆开），那是它特有的逻辑，留在 `features/contra` 里，不在这里做——
把归一化后的东西当公共资产，别的功能拿到的就不是"账上写的"样子了。

输出两份：

    combo.parquet   每张凭证一行：凭证号 / 一级组合 / 明细组合 / 行数 / 金额
    combo.json      汇总：几种组合、最常见的前几个、耗时

组合的写法是 `科目[借]`，多个按科目名排序后用「、」连；一张凭证里同一个科目
借、贷都出现就算两个（方向不同就是不同的组合）。
"""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any, Dict, List

import pandas as pd

from accounting_domain.subject_norm import normalize_journal


def _side(debit: float, credit: float) -> str:
    if abs(debit) > 0.001:
        return "借"
    if abs(credit) > 0.001:
        return "贷"
    return ""


def combo_of(journal, detail: bool) -> pd.DataFrame:
    """按凭证聚合出组合。`detail=True` 时科目带明细（一级-二级）。"""
    mapping = journal.schema.legacy()
    vcol = mapping.get("voucher_no", "")
    s1 = mapping.get("subject", "")
    s2 = mapping.get("subject_name", "")
    dcol, ccol = mapping.get("debit", ""), mapping.get("credit", "")

    frame = pd.DataFrame({
        "voucher": journal.keys("voucher_id") if vcol else pd.Series(range(len(journal))),
        "subject": journal.keys("subject_l1") if s1 else "",
        "detail": journal.keys("subject_l2") if (detail and s2) else "",
        "debit": journal.money("debit") if dcol else 0.0,
        "credit": journal.money("credit") if ccol else 0.0,
    })

    def name(row) -> str:
        base = str(row["subject"] or "").strip() or "（空科目）"
        sub = str(row["detail"] or "").strip()
        if detail and sub and sub != "nan" and sub != base:
            base = f"{base}-{sub}"
        side = _side(float(row["debit"] or 0), float(row["credit"] or 0))
        return f"{base}[{side}]" if side else base

    frame["token"] = [name(row) for _, row in frame.iterrows()]

    grouped = frame.groupby("voucher", sort=False)
    out = pd.DataFrame({
        "凭证号": grouped.size().index.astype(str),
        "行数": grouped.size().values,
        "金额": grouped["debit"].sum().round(2).values,
    })
    # 组合：同一张凭证里去重、排序、顿号连接
    joined: List[str] = []
    for _, group in grouped:
        joined.append("、".join(sorted(set(group["token"]))))
    out["组合" if not detail else "明细组合"] = joined
    return out.reset_index(drop=True)


def write_journal(journal, out_dir: str | Path) -> Dict[str, str]:
    """把解析好的账落成 `raw.parquet` + `schema.json`。

    两个地方共用这一份写法：任务配置（`.tasks/<id>/prepared/`，一份账解析一次）
    和 job 的 read 阶段（`out/read/`，搬进来让任务能独立重跑）。
    分开写两份，迟早出现"配置那边认的列和阶段认的列不是一回事"。
    """
    import journal_io

    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    raw = out_dir / "raw.parquet"
    journal_io.write_table(journal.df, raw, target="archive")
    schema = {
        "mapping": journal.schema.mapping,
        "columns": list(journal.schema.columns),
        "engine": journal.schema.engine,
        "source": journal.schema.source,
        "unmapped": list(journal.schema.unmapped),
        "derived": list(journal.schema.derived),
        # 表头怎么读的：工作区按确认过的表头行解析，下游载入时不用再猜
        "sheet": journal.schema.sheet,
        "header_row": int(journal.schema.header_row),
        "header_rows": int(journal.schema.header_rows),
        "header_confident": bool(journal.schema.header_confident),
    }
    meta = out_dir / "schema.json"
    meta.write_text(json.dumps(schema, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"raw": str(raw), "schema": str(meta)}


def read_plan(plan_path: str | Path):
    """按工作区的 `prepare.json` 读多张同表头的 sheet，纵向拼成一份账。

    加资料时页面已经把每张表的表头行确认过了（`scan` 出的 header_row）。配账
    再探一遍有两个坏处：慢，而且可能探出另一行——配出来的账和人对过的不是
    同一份，还不报错。所以计划里没给表头行就算没确认，直接报错。

    计划形状（`<ws>/ledger/prepare.json`）::

        {"kind": "ledger",
         "sheets": [{"file": "…/files/序时账.xlsx", "sheet": "1月",
                     "header_row": 3, "header_rows": 1}, …],
         "mapping": {"voucher_id": "凭证号", …}}

    同一组（同表头）的表列名必须完全一致；纵向拼时按第一张表的列序对齐。
    原列原序保留——写回仍按行号回连，不做标准列改造，也不猜“列名不同但意思
    相同”（只差一两个字的列名，语义可能完全不同）。
    """
    import journal_io

    plan_path = Path(plan_path)
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    sheets = plan.get("sheets") or []
    if not sheets:
        raise ValueError("prepare 计划里没有 sheet")
    mapping = {str(key): str(value) for key, value in (plan.get("mapping") or {}).items()
               if value is not None and str(value).strip()}

    frames = []
    schemas = []
    labels = []
    for item in sheets:
        raw = str(item.get("file") or "").strip()
        if not raw:
            raise ValueError("prepare 计划里有一张表没给文件")
        path = Path(raw)
        if not path.is_absolute():
            path = (plan_path.parent / path).resolve()
        row = item.get("header_row")
        if row in (None, ""):
            raise ValueError(f"{path.name}!{item.get('sheet') or ''} 没确认表头行")
        journal = journal_io.read(
            path, requires=(),
            sheet=(str(item.get("sheet") or "") or None),
            header_row=int(row),
            header_rows=max(int(item.get("header_rows") or 1), 1))
        for key, column in mapping.items():
            if column not in journal.df.columns:
                raise ValueError(
                    f"mapping 里 {key}={column!r}："
                    f"{path.name}!{journal.schema.sheet or '(第一张表)'} 没有这一列")
            journal.schema.mapping[key] = column
        frames.append(journal.df)
        schemas.append(journal.schema)
        labels.append(f"{path.name}!{journal.schema.sheet}"
                      if journal.schema.sheet else path.name)

    base = [str(column) for column in frames[0].columns]
    for frame, label in zip(frames, labels):
        if {str(column) for column in frame.columns} != set(base):
            raise ValueError(
                f"{label} 的列名和第一张表不一致：同一组只能拼同表头的表。"
                "列名不同就是不同结构，不做语义合并（即使只差一两个字）。")
    combined = pd.concat(
        [frame.reindex(columns=base) for frame in frames], ignore_index=True)

    root = schemas[0]
    merged = dict(root.mapping)
    merged.update(mapping)                       # 计划里的映射优先
    used = set(merged.values())
    schema = journal_io.JournalSchema(
        mapping=merged,
        columns=tuple(base),
        engine="multi",
        source=str(plan_path),
        unmapped=tuple(column for column in base if column not in used),
        derived=tuple(root.derived),
        sheet=",".join(str(item.sheet) for item in schemas if item.sheet),
        header_row=int(root.header_row),
        header_rows=int(root.header_rows),
        header_confident=all(item.header_confident for item in schemas),
    )
    return journal_io.Journal(combined, schema, source=str(plan_path))


def prepare(journal, out_dir: str | Path) -> Dict[str, Any]:
    """算两份组合，落盘并返回汇总（顺带落已解析的账）。

    先把一级科目归一化再算组合：组合要按标准名算，否则「应交税金」和「应交税费」
    在账上就是两个模式。归一结果落进 `raw.parquet`，之后所有功能、以及接上游的
    下游任务都从这一份载入——一份账只归一一次。
    """
    started = time.time()
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    normalize_journal(journal)

    written = write_journal(journal, out_dir)

    l1 = combo_of(journal, detail=False)
    l1l2 = combo_of(journal, detail=True)

    table = l1.rename(columns={"组合": "一级组合"}).merge(
        l1l2[["凭证号", "明细组合"]], on="凭证号", how="left")

    path = out_dir / "combo.parquet"
    table.to_parquet(path, index=False)

    def top(column: str, n: int = 8) -> List[Dict[str, Any]]:
        counts = table[column].value_counts().head(n)
        return [{"组合": str(key), "张数": int(value)} for key, value in counts.items()]

    summary = {
        "rows": int(len(journal)),
        "vouchers": int(len(table)),
        "l1_patterns": int(table["一级组合"].nunique()),
        "l1l2_patterns": int(table["明细组合"].nunique()),
        "top_l1": top("一级组合"),
        "top_l1l2": top("明细组合"),
        "seconds": round(time.time() - started, 2),
        "table": str(path),
        "prepared": str(out_dir),
        "raw": written["raw"],
        "mapping": dict(journal.schema.mapping),
        "columns": list(journal.schema.columns),
    }
    (out_dir / "combo.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    return summary
