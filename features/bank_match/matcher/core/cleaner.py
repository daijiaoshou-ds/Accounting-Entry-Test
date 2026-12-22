"""标准列 → 领域条目，再按明细科目 / 月份 / 收支方向分组。

进入匹配引擎的表已经由边界层认过列、解析过日期和金额；这里只做领域化与分组，
不再猜表头，也不做第二套日期格式识别。
"""
from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime
from typing import Dict, List, Optional, Tuple

import pandas as pd

from features.bank_match.matcher.models.bank_statement import BankEntry
from features.bank_match.matcher.models.journal import JournalEntry


def _as_date(value) -> Optional[date]:
    """把标准表中的日期值归一为 date；空值 / 非法值返回 None。"""
    if value is None:
        return None
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        return None
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    try:
        stamp = pd.Timestamp(value)
    except (TypeError, ValueError):
        return None
    if pd.isna(stamp):
        return None
    return stamp.date()


def clean_journal(df: pd.DataFrame) -> Tuple[List[JournalEntry], List[dict]]:
    """序时账 → 银行存款分录。

    只保留一级科目含「银行存款」的行；日期解析失败的逐行记入 errors 并跳过。
    有效行保留传入 index 作为 `JournalEntry.idx`（即原表行号），不重排。
    """
    entries: List[JournalEntry] = []
    errors: List[dict] = []

    mask = df["level1_account"].astype(str).str.contains("银行存款", na=False)
    for idx, row in df[mask].iterrows():
        try:
            data = row.to_dict()
            entry_date = _as_date(data.get("entry_date"))
            if entry_date is None:
                errors.append({"index": idx, "reason": "日期解析失败", "raw": data})
                continue

            customer_name = _str_or_empty(data.get("customer_name"))
            counterparties = ([p.strip() for p in customer_name.split("，") if p.strip()]
                              if customer_name else [])
            source_idx = int(data["source_idx"]) if pd.notna(data.get("source_idx")) else int(idx)
            entries.append(JournalEntry(
                idx=int(idx),
                entry_date=entry_date,
                voucher_no=_str_or_empty(data.get("voucher_no")),
                abstract=_str_or_empty(data.get("abstract")),
                level1_account=_str_or_empty(data.get("level1_account")),
                detail_account=_str_or_empty(data.get("detail_account")),
                debit=_parse_amount(data.get("debit")),
                credit=_parse_amount(data.get("credit")),
                customer_name=customer_name,
                counterparties=counterparties,
                source_idx=source_idx,
                amount_basis=_str_or_empty(data.get("amount_basis")),
                currency=_str_or_empty(data.get("currency")),
                allocation_view=_str_or_empty(data.get("allocation_view")) or "atom",
            ))
        except Exception as exc:
            errors.append({"index": idx, "reason": str(exc), "raw": row.to_dict()})
    return entries, errors


def clean_bank(df: pd.DataFrame) -> Tuple[List[BankEntry], List[dict]]:
    """银行流水标准表 → BankEntry；日期解析失败的逐行跳过。

    `df.index` 是合并流水的全局 `_idx`，保留为 `BankEntry.idx`，下游用它定位流水。
    """
    entries: List[BankEntry] = []
    errors: List[dict] = []
    for idx, row in df.iterrows():
        try:
            data = row.to_dict()
            tx_date = _as_date(data.get("tx_date"))
            if tx_date is None:
                errors.append({"index": idx, "reason": "日期解析失败", "raw": data})
                continue
            entries.append(BankEntry(
                idx=int(idx),
                tx_date=tx_date,
                counter_party=_str_or_empty(data.get("counter_party")),
                income=_parse_amount(data.get("income")),
                expense=_parse_amount(data.get("expense")),
                abstract=_str_or_empty(data.get("abstract")),
                serial_no=_str_or_empty(data.get("serial_no")),
                currency=_str_or_empty(data.get("currency")),
            ))
        except Exception as exc:
            errors.append({"index": idx, "reason": str(exc), "raw": row.to_dict()})
    return entries, errors


def split_by_detail_account(entries: List[JournalEntry]) -> Dict[str, List[JournalEntry]]:
    """按银行存款明细科目分账；明细为空归入「未分类」。"""
    result: Dict[str, List[JournalEntry]] = {}
    for entry in entries:
        result.setdefault(entry.detail_account or "未分类", []).append(entry)
    return result


def split_by_month_and_direction(entries: list) -> Dict[Tuple[Tuple[int, int], str], list]:
    """按 `((年, 月), 收支方向)` 分组，是块内匹配的唯一分块口径。

    两边金额统一站在银行存款一侧：
    - 序时账借方 = 存款增加 = income，贷方 = 存款减少 = expense；
    - 流水收入列 > 0 = income，支出列 > 0 = expense。
    因此两个收支方向不会跨块配对；两边同为零金额的行不进入任何块。
    """
    result: Dict[Tuple[Tuple[int, int], str], list] = defaultdict(list)
    for entry in entries:
        if isinstance(entry, JournalEntry):
            day = entry.entry_date
        elif isinstance(entry, BankEntry):
            day = entry.tx_date
        else:
            continue
        direction = entry.direction
        if direction is None:
            continue
        result[((day.year, day.month), direction)].append(entry)
    return result


def _parse_amount(value) -> float:
    """金额 → 两位小数 float；空值及无法解析的文本按 0 处理。"""
    if value is None:
        return 0.0
    if isinstance(value, float) and pd.isna(value):
        return 0.0
    if isinstance(value, (int, float)):
        return round(float(value), 2)
    text = str(value).strip().replace(",", "").replace("，", "")
    if text.startswith("(") and text.endswith(")"):
        text = "-" + text[1:-1]
    try:
        return round(float(text), 2)
    except ValueError:
        return 0.0


def _str_or_empty(value) -> str:
    """安全转字符串：None / NA 为空串。"""
    if value is None:
        return ""
    try:
        if pd.isna(value):
            return ""
    except (TypeError, ValueError):
        pass
    return str(value).strip()
