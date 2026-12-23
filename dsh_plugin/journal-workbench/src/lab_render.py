# -*- coding: utf-8 -*-
"""实验区的程序渲染器：机器答案 JSON + 验收回执元数据 → 可丢弃的 Excel 底稿。

AI 不生成最终工作簿，也不回读版式。字体、列宽、换行、数字格式全在这里统一负责；
同一份答案可以随时重新渲染。只用 openpyxl，不执行答案中的任何代码。
"""
from __future__ import annotations

import argparse
import json
import math
import re
import sys
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from pathlib import Path

from openpyxl import Workbook
from openpyxl.cell import WriteOnlyCell
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

FONT = "Microsoft YaHei"
INK = "1F2937"
DIM = "475569"
BRAND = "1F3864"
ACCENT = "2F5597"
GOOD = "166534"
GOOD_BG = "DCFCE7"
WARN = "92400E"
WARN_BG = "FEF3C7"
BAD = "991B1B"
BAD_BG = "FEE2E2"
LINE = "CBD5E1"
BOARD = "F1F5F9"
ZEBRA = "F8FAFC"

thin = Side(style="thin", color=LINE)
border = Border(bottom=thin)


def emit(value):
    print("RESULT " + json.dumps(value, ensure_ascii=False, separators=(",", ":")))


def clean_sheet_name(raw, used):
    s = re.sub(r"[\[\]:*?/\\]", "_", str(raw or "表")).strip("'") or "表"
    s = s[:31]
    base = s
    n = 2
    while s.lower() in used:
        suffix = f"_{n}"
        s = base[:31 - len(suffix)] + suffix
        n += 1
    used.add(s.lower())
    return s


def decimal_from(value, kind):
    """金额/数字若写成十进制字符串，仍按数值写回 Excel，不因 JSON 浮点丢分。"""
    if value is None or isinstance(value, bool):
        return value
    if kind == "amount":
        if isinstance(value, (int, float)):
            if not math.isfinite(value):
                return value
            return Decimal(str(value))
        if isinstance(value, str):
            try:
                d = Decimal(value.replace(",", "").strip())
                return d if d.is_finite() else value
            except InvalidOperation:
                return value
    if kind in ("integer", "number") and isinstance(value, str):
        text = value.replace(",", "").strip()
        try:
            if kind == "integer" and re.fullmatch(r"[+-]?\d+", text):
                return int(text)
            num = float(text)
            if math.isfinite(num):
                return num
        except ValueError:
            pass
    return value


def status_style(outcome):
    return {
        "pass": (GOOD, GOOD_BG),
        "accepted": (GOOD, GOOD_BG),
        "accepted_with_warnings": (WARN, WARN_BG),
        "warning": (WARN, WARN_BG),
        "needs_review": (ACCENT, "DBEAFE"),
        "review": (ACCENT, "DBEAFE"),
        "rejected": (BAD, BAD_BG),
        "fail": (BAD, BAD_BG),
        "error": (BAD, BAD_BG),
        "missing": (BAD, BAD_BG),
        "render_failed": (BAD, BAD_BG),
    }.get(outcome, (DIM, BOARD))


STATUS_LABEL = {
    "pass": "通过", "accepted": "已验收", "accepted_with_warnings": "通过·有提示",
    "warning": "提示", "needs_review": "待人工复核", "review": "待人工复核",
    "rejected": "未通过", "fail": "未通过", "error": "检查异常",
    "missing": "检查缺失", "render_failed": "渲染失败",
}


def append(ws, values, widths=None):
    ws.append(values)


def overview_sheet(ws, answer, meta):
    ws.sheet_view.showGridLines = False
    widths = [20, 34, 34, 34, 34]
    for i, w in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    title = str(answer.get("title") or meta.get("lab_name") or "实验答案")
    ws.merge_cells("A1:E1")
    c = ws["A1"]
    c.value = title
    c.font = Font(name=FONT, size=18, bold=True, color="FFFFFF")
    c.fill = PatternFill("solid", fgColor=BRAND)
    c.alignment = Alignment(vertical="center")
    ws.row_dimensions[1].height = 38

    rows = [
        ("实验", meta.get("lab_name", ""), "提交版本", meta.get("submission_id", "")),
        ("状态", STATUS_LABEL.get(meta.get("status"), meta.get("status", "")), "渲染时间", str(meta.get("created_at", ""))[:19].replace("T", " ")),
    ]
    r = 3
    for a, b, c1, d1 in rows:
        vals = [a, b, c1, d1, None]
        ws.append(vals)
        ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=2)
        ws.merge_cells(start_row=r, start_column=4, end_row=r, end_column=5)
        for col in (1, 3):
            ws.cell(r, col).font = Font(name=FONT, bold=True, color=DIM)
        for col in (2, 4):
            ws.cell(r, col).font = Font(name=FONT, color=INK)
            ws.cell(r, col).alignment = Alignment(wrap_text=True, vertical="top")
        r += 1

    def section(text):
        nonlocal r
        ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=5)
        cell = ws.cell(r, 1, text)
        cell.font = Font(name=FONT, size=12, bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor=ACCENT)
        cell.alignment = Alignment(vertical="center")
        ws.row_dimensions[r].height = 24
        r += 1

    def paragraph(label, text, color=INK):
        nonlocal r
        ws.cell(r, 1, label).font = Font(name=FONT, bold=True, color=DIM)
        ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=5)
        cell = ws.cell(r, 2, str(text or ""))
        cell.font = Font(name=FONT, color=color)
        cell.alignment = Alignment(wrap_text=True, vertical="top")
        length = len(str(text or ""))
        ws.row_dimensions[r].height = max(22, min(180, 18 * max(1, math.ceil(length / 55))))
        r += 1

    section("一、目标与结论")
    paragraph("实验目标", meta.get("goal", ""))
    paragraph("结论摘要", answer.get("summary", ""))
    for heading, key in [("主要发现", "findings"), ("假设与口径", "assumptions"), ("局限与待核实", "limitations")]:
        items = answer.get(key) or []
        if items:
            for idx, item in enumerate(items, 1):
                paragraph(f"{heading}{idx}", item)
    r += 1

    section("二、这次验收了什么（由 AI 定义，平台执行并留痕）")
    ws.cell(r, 1, "验收标题").font = Font(name=FONT, bold=True, color=DIM)
    ws.merge_cells(start_row=r, start_column=2, end_row=r, end_column=5)
    ws.cell(r, 2, meta.get("contract_title") or "").font = Font(name=FONT, color=INK)
    r += 1
    for col, text in enumerate(["编号", "验收项", "方法", "结果", "说明"], 1):
        cell = ws.cell(r, col, text)
        cell.font = Font(name=FONT, bold=True, color="FFFFFF")
        cell.fill = PatternFill("solid", fgColor="64748B")
        cell.alignment = Alignment(horizontal="center")
    r += 1
    for item in meta.get("criteria") or []:
        fg, bg = status_style(item.get("outcome"))
        vals = [
            item.get("id", ""), item.get("statement", ""),
            "自动检查" if item.get("method") == "check" else "人工判断",
            STATUS_LABEL.get(item.get("outcome"), item.get("outcome", "")),
            item.get("detail", ""),
        ]
        for col, val in enumerate(vals, 1):
            cell = ws.cell(r, col, val)
            cell.font = Font(name=FONT, color=fg if col in (1, 4) else INK, bold=col == 4)
            cell.fill = PatternFill("solid", fgColor=bg if col == 4 else "FFFFFF")
            cell.alignment = Alignment(wrap_text=True, vertical="top")
        ws.row_dimensions[r].height = max(24, min(140, 18 * max(1, math.ceil(max(len(str(vals[1])), len(str(vals[4]))) / 24))))
        r += 1
    r += 1
    section("三、口径与声明")
    for idx, text in enumerate([
        "本工作簿由实验区程序从机器答案渲染；AI 不负责最终排版，也不需要回读 Excel 验收。",
        "“通过验收”仅指满足本次由 AI 制定并冻结的验收项；验收定义未经平台预设，是否构成正式审计保证需人工判断。",
        "自动检查脚本快照、答案、输入哈希和逐次回执随实验保存；机器答案是事实源，本工作簿可删除、可重建。",
    ], 1):
        paragraph(f"说明{idx}", text, DIM)


def data_sheet(ws, table):
    ws.sheet_view.showGridLines = False
    cols = table.get("columns") or []
    rows = table.get("rows") or []
    header_fill = PatternFill("solid", fgColor=BRAND)
    header_font = Font(name=FONT, bold=True, color="FFFFFF")
    for ci, col in enumerate(cols, 1):
        cell = ws.cell(1, ci, str(col.get("label") or col.get("key") or ""))
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    ws.row_dimensions[1].height = 28
    ws.freeze_panes = "A2"
    widths = [max(10, min(48, len(str(col.get("label") or col.get("key") or "")) * 2 + 2)) for col in cols]
    for ri, row in enumerate(rows, 2):
        zebra = (ri % 2 == 0)
        for ci, col in enumerate(cols, 1):
            key = col.get("key")
            kind = col.get("type") or "text"
            raw = row.get(key)
            value = decimal_from(raw, kind)
            cell = ws.cell(ri, ci, value)
            cell.font = Font(name=FONT, color=INK, size=10)
            if zebra:
                cell.fill = PatternFill("solid", fgColor=ZEBRA)
            cell.border = border
            text = "" if raw is None else str(raw)
            widths[ci - 1] = max(widths[ci - 1], min(48, max(8, len(text) + 2) if len(text) <= 22 else 48))
            if kind == "amount" and isinstance(value, (int, float, Decimal)):
                cell.number_format = "#,##0.00"
                cell.alignment = Alignment(horizontal="right", vertical="top")
            elif kind in ("number", "integer") and isinstance(value, (int, float, Decimal)):
                cell.number_format = "#,##0" if kind == "integer" else "#,##0.##########"
                cell.alignment = Alignment(horizontal="right", vertical="top")
            elif kind == "boolean" and isinstance(value, bool):
                cell.alignment = Alignment(horizontal="center", vertical="top")
            else:
                cell.alignment = Alignment(wrap_text=True, vertical="top")
    for i, width in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(i)].width = width
    if rows:
        ws.auto_filter.ref = f"A1:{get_column_letter(max(1, len(cols)))}{len(rows) + 1}"


def render(answer_path, meta_path, out_path):
    answer = json.loads(Path(answer_path).read_text(encoding="utf-8"))
    meta = json.loads(Path(meta_path).read_text(encoding="utf-8"))
    wb = Workbook()
    ws = wb.active
    ws.title = "概览"
    overview_sheet(ws, answer, meta)
    used = {"概览"}
    sheets = ["概览"]
    tables = answer.get("tables") if isinstance(answer.get("tables"), dict) else {}
    for key, table in tables.items():
        title = clean_sheet_name(table.get("label") or key, used)
        sh = wb.create_sheet(title)
        data_sheet(sh, table)
        sheets.append(title)
    wb.properties.title = str(answer.get("title") or meta.get("lab_name") or "实验底稿")
    wb.properties.creator = "DSH 审计工作台 · 实验区程序渲染"
    wb.properties.description = "机器答案的可丢弃视图；验收事实源在实验提交的 JSON 与回执。"
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    wb.save(out)
    wb.close()
    return {"ok": True, "sheets": sheets, "bytes": out.stat().st_size}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--answer", required=True)
    parser.add_argument("--meta", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    try:
        emit(render(args.answer, args.meta, args.out))
    except Exception as exc:
        emit({"ok": False, "error": f"{type(exc).__name__}: {exc}"})


if __name__ == "__main__":
    main()
