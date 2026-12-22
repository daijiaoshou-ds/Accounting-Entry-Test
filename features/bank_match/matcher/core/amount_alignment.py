"""银行分录的核对金额对齐（只作用于序时账里的银行存款行）。

匹配引擎只比较人民币数值；外币户的序时账却同时有本币借/贷、原币和币种。
这里在对方科目分析**之前**逐条处理原始银行行，产出统一口径的
`match_debit / match_credit`，并保留金额从哪来：

    original        真正取到了原币：金额是原币，不按凭证或对方金额改写；
    local_fallback  没有可用原币：按本币借/贷核对（普通本币户也走这里）；
    unaligned       单列原币有值，却无法从本币借/贷判断方向：不猜，记异常。

三种原币结构：
    只有本币借/贷                  → 本币；
    本币借/贷 + 单列原币           → 原币非零取原币，方向看本币借/贷哪边有值；
    本币借/贷 + 借方原币/贷方原币  → 原币任一侧非零就取原币这一对，否则本币。

“有原币”指可解析、有限的非零数值；空白、空串、0、无法解析的值都不算原币。
原值（包括符号）保留，不做汇率换算、比例分摊或方向翻转。将来别的账表结构
只能在边界适配层折成这三种标准列形，本模块不猜列名。
"""
from __future__ import annotations

import math
from typing import Any, Dict, Tuple

import pandas as pd

BASIS_ORIGINAL = "original"
BASIS_LOCAL_FALLBACK = "local_fallback"
BASIS_UNALIGNED = "unaligned"

CURRENCY_LOCAL = "本币"
CURRENCY_ORIGINAL = "原币"

ALIGNED_COLUMNS = (
    "match_debit",
    "match_credit",
    "match_currency",
    "amount_basis",
    "source_idx",
)


def _number(value: Any):
    """单元格 → 有限 float；空白、非法文本、NaN、inf 返回 None。"""
    if value is None:
        return None
    try:
        missing = pd.isna(value)
    except (TypeError, ValueError):
        missing = False
    if isinstance(missing, bool) and missing:
        return None
    if isinstance(value, str):
        text = value.replace(",", "").replace("，", "").strip()
        if not text:
            return None
        try:
            number = float(text)
        except ValueError:
            return None
    else:
        try:
            number = float(value)
        except (TypeError, ValueError):
            return None
    return number if math.isfinite(number) else None


def _nonzero(value: Any) -> bool:
    number = _number(value)
    return number is not None and number != 0.0


def _text(value: Any) -> str:
    if value is None:
        return ""
    try:
        if bool(pd.isna(value)):
            return ""
    except (TypeError, ValueError):
        pass
    return str(value).strip()


# 统一核对币种：银行流水的 USD 和序时账的「美元」归同一单位；人民币 /
# 本币与回退行统一成「本币」。未知币种保留原写法（字母转大写），不猜汇率。
_CURRENCY_KEYS = {
    "USD": "美元", "美元": "美元", "美金": "美元",
    "EUR": "欧元", "欧元": "欧元",
    "HKD": "港币", "港币": "港币", "港元": "港币",
    "JPY": "日元", "日元": "日元",
    "GBP": "英镑", "英镑": "英镑",
    "AUD": "澳元", "澳元": "澳元", "澳大利亚元": "澳元",
    "CAD": "加元", "加元": "加元", "加拿大元": "加元",
    "SGD": "新加坡元", "新加坡元": "新加坡元", "新元": "新加坡元",
    "CHF": "瑞士法郎", "瑞士法郎": "瑞士法郎",
    "CNY": CURRENCY_LOCAL, "RMB": CURRENCY_LOCAL, "CNH": CURRENCY_LOCAL,
    "人民币": CURRENCY_LOCAL, "人民币元": CURRENCY_LOCAL, "本币": CURRENCY_LOCAL,
}


def currency_key(value: Any) -> str:
    text = _text(value).strip()
    if not text:
        return ""
    upper = text.upper()
    return _CURRENCY_KEYS.get(text) or _CURRENCY_KEYS.get(upper) or upper


def _source_index(idx: Any) -> Any:
    """原始表 index 保持原值；普通 RangeIndex 的 numpy 整数转成 Python int。"""
    return int(idx) if isinstance(idx, (int,)) or hasattr(idx, "item") else idx


def align_bank_amounts(df: pd.DataFrame) -> Tuple[pd.DataFrame, Dict[str, Any]]:
    """逐条银行行算出核对借/贷和来源，返回（新表, 对齐统计）。

    原始 `debit / credit` 不改写。认到的原币列形由**传进来的列**决定：
    适配层给单列 `amount_orig`，或给双列 `debit_orig / credit_orig`；两者同时
    存在说明表结构不明确，直接报错，不在两套数值之间挑一套。没有原币列就是
    纯本币路径。
    """
    has_single = "amount_orig" in df.columns
    has_dual = "debit_orig" in df.columns or "credit_orig" in df.columns
    if has_single and has_dual:
        raise ValueError(
            "序时账同时有单列原币金额和借贷双列原币金额，无法确定核对取哪一组；"
            "请只保留一种原币列结构后再运行银行流水匹配")

    out = df.copy()
    match_debit = []
    match_credit = []
    match_currency = []
    basis = []
    issues = []
    original_by_currency: Dict[str, int] = {}
    counts = {
        "bank_rows": 0,
        "original_rows": 0,
        "fallback_rows": 0,
        "unaligned_rows": 0,
    }

    if "level1_account" in out.columns:
        bank_mask = out["level1_account"].astype(str).str.contains(
            "银行存款", na=False)
    else:
        bank_mask = pd.Series(False, index=out.index)

    for idx, row in out.iterrows():
        local_debit = _number(row.get("debit"))
        local_credit = _number(row.get("credit"))
        if not bool(bank_mask.loc[idx]):
            match_debit.append(local_debit if local_debit is not None else 0.0)
            match_credit.append(local_credit if local_credit is not None else 0.0)
            match_currency.append("")
            basis.append("")
            continue

        counts["bank_rows"] += 1
        currency = _text(row.get("currency")) if "currency" in out.columns else ""

        if has_dual:
            debit_orig = _number(row.get("debit_orig"))
            credit_orig = _number(row.get("credit_orig"))
            debit_ok = debit_orig is not None and debit_orig != 0.0
            credit_ok = credit_orig is not None and credit_orig != 0.0
            if debit_ok or credit_ok:
                match_debit.append(debit_orig if debit_ok else 0.0)
                match_credit.append(credit_orig if credit_ok else 0.0)
                match_currency.append(currency or CURRENCY_ORIGINAL)
                basis.append(BASIS_ORIGINAL)
                counts["original_rows"] += 1
                label = currency or CURRENCY_ORIGINAL
                original_by_currency[label] = original_by_currency.get(label, 0) + 1
                continue
        elif has_single:
            amount_orig = _number(row.get("amount_orig"))
            if amount_orig is not None and amount_orig != 0.0:
                debit_side = local_debit is not None and local_debit != 0.0
                credit_side = local_credit is not None and local_credit != 0.0
                if debit_side == credit_side:
                    reason = (
                        "原币有值，但本币借方和贷方同时有值，无法判断借贷方向"
                        if debit_side else
                        "原币有值，但本币借方和贷方均为空或零，无法判断借贷方向"
                    )
                    match_debit.append(0.0)
                    match_credit.append(0.0)
                    match_currency.append("")
                    basis.append(BASIS_UNALIGNED)
                    counts["unaligned_rows"] += 1
                    issues.append({
                        "source_idx": _source_index(idx),
                        "detail_account": _text(row.get("detail_account")),
                        "voucher_no": _text(row.get("voucher_no")),
                        "currency": currency,
                        "reason": reason,
                    })
                    continue
                match_debit.append(amount_orig if debit_side else 0.0)
                match_credit.append(amount_orig if credit_side else 0.0)
                match_currency.append(currency or CURRENCY_ORIGINAL)
                basis.append(BASIS_ORIGINAL)
                counts["original_rows"] += 1
                label = currency or CURRENCY_ORIGINAL
                original_by_currency[label] = original_by_currency.get(label, 0) + 1
                continue

        # 纯本币、原币空白/零、或双列原币两侧都空/零：都按本币核对。
        match_debit.append(local_debit if local_debit is not None else 0.0)
        match_credit.append(local_credit if local_credit is not None else 0.0)
        match_currency.append(CURRENCY_LOCAL)
        basis.append(BASIS_LOCAL_FALLBACK)
        counts["fallback_rows"] += 1

    out["match_debit"] = match_debit
    out["match_credit"] = match_credit
    out["match_currency"] = match_currency
    out["amount_basis"] = basis
    # 与数据值无关的来路：对方科目分析产生多行时，同一个原始银行行仍认得出。
    out["source_idx"] = [_source_index(idx) for idx in out.index]
    stats: Dict[str, Any] = {
        **counts,
        "original_by_currency": original_by_currency,
        "issues": issues,
    }
    return out, stats
