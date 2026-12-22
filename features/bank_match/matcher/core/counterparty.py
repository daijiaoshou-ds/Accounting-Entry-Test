"""银行分录的对方科目分析，以及原币行 / 本币行的分群。

清洗前先用 `amount_alignment` 给每条原始银行存款行定性：

* **原币行**（真取到了原币）：保持一行对一行原始银行行，金额、借贷方向、行数
  都不动；只从同凭证的非银行行收集去重客商名称作为相似度线索。不拆金额，也不
  因为对方科目行的本币/原币金额改写银行行。
* **本币行**（原币为空/零/没有原币列，或只有本币列）：照常做本币对方科目分析，
  只有这一群参与下面的简单拆分 / 多账户配对 / 复杂聚合。

本币群的原有三种处理：

1. 只有一个对方一级科目、至多一个银行明细科目（简单）：
   以第一条银行分录为模板，按每个对方行的金额和客商逐条复制；
   银行分录的借贷方向不变。这样后续 1v1 / 聚合都能直接按对方行粒度核对。
2. 只有一个对方一级科目、但有多个银行明细科目（多账户）：
   先尝试用金额相同把银行行和对方行一一配对并带入客商；
   配不齐时不强行拆，退化为第 3 种。
3. 多个对方一级科目或上述退化（复杂聚合）：
   每个银行行携带该凭证其余科目的全部去重客商（「，」分隔），金额与银行行不变。

同一凭证可以同时有两群，分别处理再按原始银行行顺序合在一起。返回的表只含
银行存款行；`debit/credit` 已是核对口径，`amount_basis` 记原币或本币回退，
`source_idx` 指向变形前的原始银行行。纯本币账没有原币行，走原来的本币路径。
"""
from __future__ import annotations

from collections import defaultdict
from typing import Any, Dict, List, Optional, Tuple

import pandas as pd

from features.bank_match.matcher.core.amount_alignment import (
    BASIS_LOCAL_FALLBACK,
    BASIS_ORIGINAL,
    BASIS_UNALIGNED,
    align_bank_amounts,
)

PARTY_DELIMITER = "，"


def transform_journal_df(df: pd.DataFrame) -> Tuple[pd.DataFrame, Dict[str, Any]]:
    """对齐银行行金额后分群做对方科目分析，返回（仅银行存款行的变形表, 各类型计数）。"""
    transformed, _parents, stats = transform_journal_with_parents(df)
    return transformed, stats


def transform_journal_with_parents(
    df: pd.DataFrame,
) -> Tuple[pd.DataFrame, pd.DataFrame, Dict[str, Any]]:
    """保留原有分摊明细，同时返回被拆父行的整体视图。

    返回的父行只包含“分摊后与原始一行不再等价”的原始银行行：行数变多、金额被改写
    或模板遗漏了同凭证其他银行行。正常未拆的行仍由原有明细直接承担，不重复造父行。
    父行与明细共享 `source_idx`，由匹配求解器作为互斥的两种口径选择。
    """
    stats = {"simple_count": 0, "complex_count": 0,
             "multi_bank_count": 0, "no_counterparty_count": 0}
    if df.empty:
        return df.copy(), df.iloc[0:0].copy(), stats

    aligned, alignment = align_bank_amounts(df)
    stats["amount_alignment"] = alignment
    # 从这里起 debit/credit 是待匹配金额，currency 是它的口径单位。原始本币值没有
    # 丢：回退行的值就是它自己；原币行在对齐时已经读出了方向。
    aligned["currency"] = aligned["match_currency"]
    # 无法定方向的单列原币行不参与任何一群，否则会被本币逻辑当成 0 元模板。
    work = aligned.loc[aligned["amount_basis"] != BASIS_UNALIGNED].copy()

    original_rows: List[dict] = []
    mixed_groups = set()
    year_month = pd.to_datetime(work["entry_date"], errors="coerce").dt.strftime("%Y-%m")
    group_keys = [year_month, work["voucher_no"]]
    for group_key, group in work.groupby(group_keys, sort=False):
        bank_mask = group["level1_account"].astype(str).str.contains("银行存款", na=False)
        original_bank = group[bank_mask & (group["amount_basis"] == BASIS_ORIGINAL)].copy()
        if original_bank.empty:
            continue
        mixed_groups.add(group_key)
        # 原币群：一条原始银行行只输出一条。金额用对齐结果，不读对方行的金额。
        original_bank["debit"] = original_bank["match_debit"]
        original_bank["credit"] = original_bank["match_credit"]
        other_rows = group[~bank_mask]
        original_rows.extend(_aggregate_complex(original_bank, other_rows))

    # 本币群：去掉原币行后再交给原逻辑，让它只把本币银行行当作模板 / 多账户判断。
    local_source = work.loc[work["amount_basis"] != BASIS_ORIGINAL].copy()
    raw_local_parents: List[dict] = []
    local_rows = _transform_local_journal(
        local_source, stats, mixed_groups=mixed_groups,
        raw_parent_rows=raw_local_parents,
    )

    if not original_rows:
        result = local_rows
    else:
        originals = pd.DataFrame(original_rows)
        if local_rows.empty:
            result = originals
        else:
            result = pd.concat([originals, local_rows], ignore_index=True)
        result = result.sort_values("source_idx", kind="stable").reset_index(drop=True)

    helper_columns = {"match_debit", "match_credit", "match_currency"}
    columns = [column for column in aligned.columns
               if column not in helper_columns and column in result.columns]
    children = result[columns].reset_index(drop=True)

    # 只有真正改变粒度的本币父行才另立整体视图。金额/方向逐项相等且仅一条，
    # 说明原逻辑并未改写它，继续用原行即可。
    by_source: Dict[Any, List[pd.Series]] = defaultdict(list)
    for _, child in children.iterrows():
        by_source[child.get("source_idx")].append(child)
    parent_rows: List[dict] = []
    for raw_parent in raw_local_parents:
        source = raw_parent.get("source_idx")
        siblings = by_source.get(source, [])
        if len(siblings) == 1 and _same_bank_amount(raw_parent, siblings[0]):
            continue
        parent = dict(raw_parent)
        parent["allocation_view"] = "parent"
        parent_rows.append(parent)
    parent_columns = [column for column in aligned.columns if column in columns]
    if parent_rows:
        parent_frame = pd.DataFrame(parent_rows)
        parent_frame = parent_frame[[
            column for column in (*parent_columns, "allocation_view")
            if column in parent_frame.columns
        ]]
    else:
        parent_frame = children.iloc[0:0].copy()
        parent_frame["allocation_view"] = pd.Series(dtype="object")
    stats["parent_view_rows"] = len(parent_frame)
    return children, parent_frame.reset_index(drop=True), stats


def _same_bank_amount(parent: dict, child: pd.Series) -> bool:
    """父行与唯一子行是否金额、方向、口径完全相同。"""
    try:
        for name in ("debit", "credit"):
            if abs(float(parent.get(name) or 0.0) - float(child.get(name) or 0.0)) >= 0.005:
                return False
        return (str(parent.get("currency") or "") == str(child.get("currency") or "")
                and str(parent.get("amount_basis") or "") == str(child.get("amount_basis") or ""))
    except (TypeError, ValueError):
        return False


def _transform_local_journal(df: pd.DataFrame,
                             stats: Dict[str, Any],
                             mixed_groups: Optional[set] = None,
                             raw_parent_rows: Optional[List[dict]] = None) -> pd.DataFrame:
    """现有本币对方科目分析；`df` 只保留本币银行行（及其余非银行行）。

    `mixed_groups` 是同时含有原币银行行的凭证键。它只用于一个兼容保护：混合
    凭证里本币行被单独拿出后，若对方金额不为正，旧简单拆分会把模板改写成零；
    此时退化为复杂聚合保留本币银行真实金额。纯本币凭证不传这层保护，原行为
    完全不变。
    """
    mixed_groups = mixed_groups or set()
    # 凭证号在各月会重复（每月都从记-0001 开始），必须连同凭证年月一起分组。
    year_month = pd.to_datetime(df["entry_date"], errors="coerce").dt.strftime("%Y-%m")
    group_keys = [year_month, df["voucher_no"]]
    transformed_rows: List[dict] = []

    for group_key, group in df.groupby(group_keys, sort=False):
        bank_mask = group["level1_account"].astype(str).str.contains("银行存款", na=False)
        bank_rows = group[bank_mask]
        other_rows = group[~bank_mask]
        if bank_rows.empty:
            continue
        if raw_parent_rows is not None:
            # 未拆前的原始本币银行行：金额/方向仍是银行行自己的，对方科目客商只作为
            # 整体证据。原币群早已保持一行，不需要重复生成。
            raw_parent_rows.extend(_aggregate_complex(bank_rows, other_rows))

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
            split, valid = _split_simple(bank_rows, other_rows)
            if not valid and group_key in mixed_groups:
                # 混合凭证的对方行是红字负数（如结汇财务费用）：旧路径有原币行一起
                # 参与时并不会把本币行改成零；现在分群后改为聚合保留真实金额/客商。
                stats["complex_count"] += 1
                transformed_rows.extend(_aggregate_complex(bank_rows, other_rows))
            else:
                stats["simple_count"] += 1
                transformed_rows.extend(split)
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
        return df.iloc[0:0].copy()
    result = pd.DataFrame(transformed_rows)
    return result[[column for column in df.columns if column in result.columns]]


def _split_simple(bank_rows: pd.DataFrame,
                  other_rows: pd.DataFrame) -> Tuple[List[dict], bool]:
    """单对方科目：以首条银行行为模板，每个对方行生成一条同方向的银行行。

    返回（生成行, 对方金额是否全为正）。是否在非正时退化由调用方按是否混合凭证
    决定；纯本币路径继续原样生成，保持既有输出。
    """
    result: List[dict] = []
    valid = True
    template = bank_rows.iloc[0].to_dict()
    bank_is_debit = _to_float(template.get("debit", 0)) > 0

    for _, other in other_rows.iterrows():
        new_row = dict(template)
        other_debit = _to_float(other.get("debit", 0))
        other_credit = _to_float(other.get("credit", 0))
        other_amount = other_debit if other_debit > 0 else other_credit
        if other_amount <= 0:
            valid = False
        if bank_is_debit:
            new_row["debit"] = other_amount
            new_row["credit"] = 0
        else:
            new_row["debit"] = 0
            new_row["credit"] = other_amount
        party = other.get("customer_name", "")
        new_row["customer_name"] = str(party) if pd.notna(party) else ""
        result.append(new_row)
    return result, valid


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
