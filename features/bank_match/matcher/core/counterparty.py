"""银行分录的对方科目分析。

一条银行分录可能对应同一凭证里的多个对方科目行。清洗前先按「年月 + 凭证号」
把一个凭证里的银行存款行和其余科目行放在一起看，把对方行的**客商名称**带到
银行行上；后面的金额匹配基本不看客商，客商只用于同为金额候选时的择优。

按凭证结构分三种处理：

1. 只有一个对方一级科目、至多一个银行明细科目（简单）：
   以第一条银行分录为模板，按每个对方行的金额和客商逐条复制；
   银行分录的借贷方向不变。这样后续 1v1 / 聚合都能直接按对方行粒度核对。
2. 只有一个对方一级科目、但有多个银行明细科目（多账户）：
   先尝试用金额相同把银行行和对方行一一配对并带入客商；
   配不齐时不强行拆，退化为第 3 种。
3. 多个对方一级科目或上述退化（复杂聚合）：
   每个银行行携带该凭证其余科目的全部去重客商（「，」分隔），金额与银行行不变。

返回的表只含银行存款行、保持原列和原行内容；仅客商列会按上述规则补全/清空。
"""
from __future__ import annotations

from typing import Dict, List, Tuple

import pandas as pd

PARTY_DELIMITER = "，"


def transform_journal_df(df: pd.DataFrame) -> Tuple[pd.DataFrame, Dict[str, int]]:
    """对标准序时账做对方科目分析，返回（仅银行存款行的变形表, 各类型计数）。"""
    stats = {"simple_count": 0, "complex_count": 0,
             "multi_bank_count": 0, "no_counterparty_count": 0}
    if df.empty:
        return df.copy(), stats

    # 凭证号在各月会重复（每月都从记-0001 开始），必须连同凭证年月一起分组。
    year_month = pd.to_datetime(df["entry_date"], errors="coerce").dt.strftime("%Y-%m")
    group_keys = [year_month, df["voucher_no"]]
    transformed_rows: List[dict] = []

    for _, group in df.groupby(group_keys, sort=False):
        bank_mask = group["level1_account"].astype(str).str.contains("银行存款", na=False)
        bank_rows = group[bank_mask]
        other_rows = group[~bank_mask]
        if bank_rows.empty:
            continue

        other_subjects = {
            str(value).strip()
            for value in other_rows["level1_account"].dropna().unique()
            if str(value).strip()
        }
        bank_accounts = {
            str(value).strip()
            for value in bank_rows["detail_account"].dropna().unique()
            if str(value).strip()
        }

        if not other_subjects:
            stats["no_counterparty_count"] += 1
            for _, row in bank_rows.iterrows():
                new_row = row.to_dict()
                new_row["customer_name"] = ""
                transformed_rows.append(new_row)
        elif len(other_subjects) == 1 and len(bank_accounts) <= 1:
            stats["simple_count"] += 1
            transformed_rows.extend(_split_simple(bank_rows, other_rows))
        elif len(other_subjects) == 1 and len(bank_accounts) > 1:
            stats["multi_bank_count"] += 1
            split = _try_split_multi_bank(bank_rows, other_rows)
            transformed_rows.extend(
                split if split is not None else _aggregate_complex(bank_rows, other_rows)
            )
        else:
            stats["complex_count"] += 1
            transformed_rows.extend(_aggregate_complex(bank_rows, other_rows))

    if not transformed_rows:
        return df.iloc[0:0].copy(), stats
    result = pd.DataFrame(transformed_rows)
    return result[[column for column in df.columns if column in result.columns]], stats


def _split_simple(bank_rows: pd.DataFrame, other_rows: pd.DataFrame) -> List[dict]:
    """单对方科目：以首条银行行为模板，每个对方行生成一条同方向的银行行。"""
    result: List[dict] = []
    template = bank_rows.iloc[0].to_dict()
    bank_is_debit = _to_float(template.get("debit", 0)) > 0

    for _, other in other_rows.iterrows():
        new_row = dict(template)
        other_debit = _to_float(other.get("debit", 0))
        other_credit = _to_float(other.get("credit", 0))
        other_amount = other_debit if other_debit > 0 else other_credit
        if bank_is_debit:
            new_row["debit"] = other_amount
            new_row["credit"] = 0
        else:
            new_row["debit"] = 0
            new_row["credit"] = other_amount
        party = other.get("customer_name", "")
        new_row["customer_name"] = str(party) if pd.notna(party) else ""
        result.append(new_row)
    return result


def _try_split_multi_bank(bank_rows: pd.DataFrame, other_rows: pd.DataFrame):
    """多银行明细：尝试按金额一一对应带入对方客商；有一边配不齐返回 None。"""
    other_entries: List[Tuple[float, str]] = []
    for _, other in other_rows.iterrows():
        debit = _to_float(other.get("debit", 0))
        credit = _to_float(other.get("credit", 0))
        amount = debit if debit > 0 else credit
        party = (str(other.get("customer_name", ""))
                 if pd.notna(other.get("customer_name")) else "")
        other_entries.append((amount, party))

    matched: List[dict] = []
    used_other: set[int] = set()
    for _, bank in bank_rows.iterrows():
        bank_debit = _to_float(bank.get("debit", 0))
        bank_credit = _to_float(bank.get("credit", 0))
        bank_amount = bank_debit if bank_debit > 0 else bank_credit
        chosen = None
        for i, (amount, _party) in enumerate(other_entries):
            if i not in used_other and abs(amount - bank_amount) < 0.01:
                chosen = i
                break
        if chosen is None:
            return None
        row = bank.to_dict()
        row["customer_name"] = other_entries[chosen][1]
        matched.append(row)
        used_other.add(chosen)

    if len(used_other) != len(other_entries):
        return None
    return matched


def _aggregate_complex(bank_rows: pd.DataFrame, other_rows: pd.DataFrame) -> List[dict]:
    """多对方科目：每条银行行携带该凭证其余行的全部去重客商。"""
    parties: List[str] = []
    seen: set[str] = set()
    for party in other_rows["customer_name"].dropna():
        name = str(party).strip()
        if name and name not in seen:
            seen.add(name)
            parties.append(name)
    party_text = PARTY_DELIMITER.join(parties)

    result: List[dict] = []
    for _, bank in bank_rows.iterrows():
        row = bank.to_dict()
        row["customer_name"] = party_text
        result.append(row)
    return result


def _to_float(value) -> float:
    if value is None:
        return 0.0
    if isinstance(value, float) and pd.isna(value):
        return 0.0
    try:
        return float(value)
    except (ValueError, TypeError):
        return 0.0
