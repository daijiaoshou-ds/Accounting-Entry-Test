# -*- coding: utf-8 -*-
"""银行流水 —— 第二份数据契约（序时账之外唯一的另一种表）。

它和 `journal_io.fields` 是**同一套认列规则**（`FieldSpec` + 精确/子串两段识别），
系统里只有这一套列名识别。下游 `features/bank_match/matcher` 直接接收这里的标准列
（由 `features/bank_match/engine.py` 适配），算法层不再认原表表头。

和序时账的三处不同：

    收支拆两列   收入 / 支出各一列，而不是借 / 贷；只有「金额 + 方向」时折算
                 方向列按**值**认（来账/往账、借/贷、收/付），不只看列名
    没有凭证     一行一笔交易，`流水号` 才是行级身份证（可选）
    有账户维度   同一份文件可能混着几个银行账户；`银行账号` 既是拆账户的键，
                 也是下游「账号 → 明细科目」的钥匙，属于必需字段

字段口径与 README「银行流水匹配」一节一致；新增列前先想清楚哪个功能会用它。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import pandas as pd

from .fields import FieldSpec, labels
from .header import BANK_WORDS
from .journal import parse_dates
from .readers import Source, read_frame_meta, sheet_names
from .schema import detect_with

# 折算列的名字：源表只有「金额 + 借贷方向」时由这里生成
DERIVED_INCOME = "收入金额(折算)"
DERIVED_EXPENSE = "支出金额(折算)"

# 账号不在列里时用的保留列名：值来自表头区（「查询账号」「银行账号」右边那格）。
# 与「收入金额(折算)」同一套做法——映射先指向一个合成列，读表时兑现。
PREAMBLE_ACCOUNT = "账号(标题区)"

# 交易方要按收支方向取（来账取付款人、往账取收款人）时用的保留列名。
PARTY_BY_DIRECTION = "对方名称(按方向)"

# 合成列：原表里没有、映射可以指向、读表时由程序兑现的列。
# 工作区保存前会校验「映射指向的列必须在表里」——这些合成列要单独放行，
# 否则映射里的 `账号(标题区)` / `收入金额(折算)` 会被当成不存在的列拒掉。
SYNTHETIC_COLUMNS: Tuple[str, ...] = (
    PREAMBLE_ACCOUNT, DERIVED_INCOME, DERIVED_EXPENSE, PARTY_BY_DIRECTION,
)

# 表头区里"账号"标签的写法 / 不能算账号的写法。
# 「账号名称」「户名」「对方账号」「付款人账号」都在排除里：它们带的是名字或别人的账号。
_ACCOUNT_LABELS: Tuple[str, ...] = (
    "查询账号", "本方账号", "银行账号", "银行帐号", "交易账号",
    "账号", "帐号", "账户", "卡号",
)
_ACCOUNT_LABEL_EXCLUDES: Tuple[str, ...] = (
    "对方", "收方", "付方", "收款方", "付款方", "付款人", "收款人",
    "子账号", "归集", "商户", "客户", "名称", "户名", "开户行",
    # 「账户余额」「账户流水号」也带"账户"两个字，右边的数字不是账号
    "余额", "流水",
)

# 收支方向的**取值**词表。列名各银行叫法不一（交易类型 / 借贷标志 / 收付标志），
# 但值是稳定的：来账/往账、收/付、借/贷、转入/转出。
_INCOME_WORDS: Tuple[str, ...] = (
    "来账", "收入", "收款", "转入", "存入", "进账", "入账", "贷方", "贷", "收", "c",
)
_EXPENSE_WORDS: Tuple[str, ...] = (
    "往账", "支出", "付款", "转出", "支取", "出账", "借方", "借", "付", "d",
)

# 付款人/收款人名称列的排除词：开户行名、账号、行号、名义付款人都不算对方名称。
_PARTY_NAME_EXCLUDES: Tuple[str, ...] = (
    "开户行", "行名", "账号", "帐号", "行号", "名义",
)


BANK_FIELDS: Tuple[FieldSpec, ...] = (
    FieldSpec(
        key="tx_date", label="交易日期", kind="date",
        aliases=("交易日期", "交易日", "记账日期", "记账日", "入账日期", "入账日",
                 "发生日期", "交易时间", "日期", "transaction_date", "tx_date", "date", "time"),
    ),
    FieldSpec(
        key="counterparty", label="交易方",
        # 「对方账户」常在流水里和「对方户名」并存：先认户名，认不到再退回账户
        aliases=("交易方", "对方户名", "对方单位", "对方名称",
                 # 「对方账号名称」虽然在中文里带“账号”，带的其实是户名；必须排在
                 # 「对方账号」之前，否则会把一列账号数字当成交易方名称。
                 "对方账号名称", "对方帐号名称", "交易对手", "对手方",
                 "对方账户", "对方帐号",
                 # 招行/建行的对账单把对方写成一列「收(付)方名称」：来账是付款人、
                 # 往账是收款人，但列的语义就是"对方"，方向由借贷两列自己区分。
                 "收(付)方名称", "收付方名称", "收(付)方户名",
                 "counter_party", "counterparty"),
    ),
    FieldSpec(
        key="income", label="收入金额", kind="money",
        aliases=("收入金额", "贷方发生额", "转入金额", "存入金额", "收入", "贷方",
                 "income"),
    ),
    FieldSpec(
        key="expense", label="支出金额", kind="money",
        aliases=("支出金额", "借方发生额", "转出金额", "支取金额", "支出", "借方",
                 "expense"),
    ),
    # 有些银行只导一列「金额」+ 一列「借贷标志」/「收付标志」，读的时候折算
    FieldSpec(
        key="amount", label="交易金额", kind="money",
        aliases=("交易金额", "发生额", "金额", "amount"),
        # 借方/贷方/收入/支出各是一列"方向金额"，不是一列带符号的总额。
        # 不排除的话「借方金额」先被 amount 抢走（别名「金额」比「借方」靠前），
        # 支出金额就再也认不到——招行流水正是这个列型。
        excludes=("借", "贷", "收入", "支出", "转入", "转出", "余额"),
    ),
    FieldSpec(
        key="dc_flag", label="收支方向",
        aliases=("借贷标志", "收付标志", "借贷方向", "收支方向", "方向", "dc_flag"),
    ),
    FieldSpec(
        key="summary", label="摘要",
        # 「客户附言」是部分民生/他行导出的交易摘要（老格式没有「摘要」列）。
        aliases=("摘要", "交易摘要", "用途", "交易说明", "客户附言", "备注", "summary",
                 "abstract", "description"),
    ),
    FieldSpec(
        key="serial_no", label="流水号",
        aliases=("流水号", "交易流水号", "交易序号", "凭证号", "交易编号", "serial_no",
                 "serial", "transaction_id"),
    ),
    FieldSpec(
        key="account", label="银行账号",
        # 本方账号：拆账户靠它，更要紧的是下游拿它配明细科目。必须是**本方**——
        # 「对方账号」几乎每行都有，认错等于把整份流水配到对方账户上，所以带
        # 对方/收付款人/子账号/归集/名称的一律排除（「账户名称」是户名，不是账号）。
        aliases=("银行账号", "银行帐号", "银行账户", "银行账户号", "本方账号", "本方帐号",
                 "查询账号", "账号", "帐号", "账户", "卡号", "银行卡号",
                 "account_no", "account"),
        excludes=("对方", "收款人", "付款人", "子账号", "归集", "商户", "客户", "名称"),
    ),
    FieldSpec(
        key="balance", label="余额", kind="money",
        aliases=("账户余额", "余额", "balance"),
    ),
    FieldSpec(
        key="currency", label="币种", kind="text",
        # 招行/中行的多账户查询导出带「币种」「交易货币[ Trade Currency ]」；
        # 多币种流水核对时不能把币种丢掉，但不强求每份流水都有。
        aliases=("交易货币", "结算币种", "币种", "币别", "货币", "currency"),
    ),
)

BANK_FIELD_BY_KEY: Dict[str, FieldSpec] = {f.key: f for f in BANK_FIELDS}

# 表头行探测用的词表：字段别名（涵盖绝大多数叫法）+ 几个常见的非别名写法。
BANK_HEADER_WORDS: Tuple[str, ...] = tuple(BANK_WORDS) + tuple(
    alias for field in BANK_FIELDS for alias in field.aliases)

# 一份流水要能被下游用，至少得认到这几个。**账号是必需**：合并少一列账号也能
# 拼出一张表，但核对要靠它去找银行明细科目——链条断在这里，合并"成功"也没用。
# **交易方不是必需**：有些银行导出根本没有对方名称；核对里它只参与相似度择优，
# 缺了照样按金额+日期配。少一个交易方不该让整份流水进不了工作区。
BANK_REQUIRED: Tuple[str, ...] = ("tx_date", "account", "income", "expense")
BANK_OPTIONAL: Tuple[str, ...] = (
    "counterparty", "summary", "serial_no", "balance", "currency")


def label_of(key: str) -> str:
    found = BANK_FIELD_BY_KEY.get(key)
    return found.label if found else key


def bank_labels(keys: Iterable[str]) -> List[str]:
    return [label_of(k) for k in keys]


@dataclass
class BankSchema:
    """一次读表的结果（与 `JournalSchema` 同构，只是字段空间是流水的）。"""
    mapping: Dict[str, str]                 # canonical → 实际列名
    columns: Tuple[str, ...] = ()
    engine: str = ""
    source: str = ""
    unmapped: Tuple[str, ...] = ()
    derived: Tuple[str, ...] = ()
    sheet: str = ""                         # 读的是哪张 sheet（空 = 第一张）
    header_row: int = 0                     # 表头在第几行（0 基）
    header_rows: int = 1                    # 表头占几行（双层表头给 2）
    header_confident: bool = True           # 自动探测有没有把握
    # 收入/支出是折算出来的：记一下方向列与取值（报告里要能解释）
    direction_source: Dict[str, Any] = field(default_factory=dict)

    def get(self, key: str) -> str:
        return self.mapping.get(key, "")

    def has(self, key: str) -> bool:
        return bool(self.mapping.get(key))

    def missing(self, requires: Iterable[str]) -> List[str]:
        return [k for k in requires if not self.mapping.get(k)]

    def label_of(self, key: str) -> str:
        return label_of(key)

    def describe(self) -> Dict[str, object]:
        return {
            "mapping": dict(self.mapping),
            "engine": self.engine,
            "columns": list(self.columns),
            "unmapped": list(self.unmapped),
            "sheet": self.sheet,
            "header_row": int(self.header_row),
            "header_rows": int(self.header_rows),
            "header_confident": bool(self.header_confident),
        }


def detect(columns: Iterable[str]) -> Dict[str, str]:
    """列名 → 流水字段（只返回认出来的）。"""
    return detect_with(columns, BANK_FIELDS)


_TIME_ONLY = re.compile(r"^\d{1,2}:\d{2}(:\d{2})?(\.\d+)?$")
_DATE_LIKE = re.compile(r"^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{8})([ T].*)?$")


def _values(series: pd.Series, limit: int = 60) -> List[str]:
    texts: List[str] = []
    for value in series.dropna().head(limit).tolist():
        text = str(value).strip()
        if text and text.lower() != "nan":
            texts.append(text)
    return texts


# ============================================================================
# 本方账号：规范化与损坏检测
# ============================================================================

ACCOUNT_MIN_DIGITS = 8      # 少于此多半不是账号（序号、"卡号后四位"）
ACCOUNT_SAFE_DIGITS = 15    # float64 能精确表示的十进制位；再长就已经丢了

_SCI_NOTATION = re.compile(r"^[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$")
_FW_DIGITS = str.maketrans("０１２３４５６７８９", "0123456789")


def clean_account(value: Any) -> Tuple[str, str]:
    """账号 → 纯数字串 + 问题标记（`""` = 没问题）。

    真实流水里的账号有一堆写法：`7559 1859 3110 503`、`'755918593110503`、
    `755918593110503.0`，还有 Excel 把长数字存成数字之后的 `7.55919E+14`。
    配对是拿数字串比的，不先归一化就等于没配。

    问题标记：

        empty       空值，这一行没法配科目
        precision   被 Excel 当数字存过，尾数可能已经丢了（不可逆，只能重导）
        scientific  以科学计数法**文本**出现，同样不可逆
        short       位数不足 8 位，多半不是账号
    """
    if value is None:
        return "", "empty"
    if not isinstance(value, str) and pd.api.types.is_number(value) and pd.isna(value):
        return "", "empty"
    raw = str(value).strip()
    if not raw or raw.lower() in ("nan", "none", "nat"):
        return "", "empty"
    raw = raw.lstrip("'\"‘’").translate(_FW_DIGITS)

    # Excel 数字：15 位以内 double 存得下，完整还原；再长就是补零，已经不是原值
    if not isinstance(value, str) and pd.api.types.is_number(value):
        number = float(value)
        digits = str(int(number)) if number.is_integer() else re.sub(r"\D", "", raw)
        if len(digits) > ACCOUNT_SAFE_DIGITS:
            return digits, "precision"
        return digits, ("" if len(digits) >= ACCOUNT_MIN_DIGITS else "short")

    # 文本形式的科学计数法：原始尾数已经不知道了，没法还原
    if _SCI_NOTATION.match(raw):
        try:
            return str(int(float(raw))), "precision"
        except (ValueError, OverflowError):
            return re.sub(r"\D", "", raw), "precision"

    text = re.sub(r"\.0+$", "", raw)        # 755918593110503.0
    digits = re.sub(r"\D", "", text)
    if not digits:
        return "", "empty"
    if len(digits) < ACCOUNT_MIN_DIGITS:
        return digits, "short"
    return digits, ""


def account_problems(bank: "Bank") -> List[Dict[str, Any]]:
    """账号列的问题汇总：空值 / 精度丢失 / 位数可疑，各带样例。"""
    col = bank.schema.get("account")
    if not col or col not in bank.df.columns:
        return []
    buckets: Dict[str, Dict[str, Any]] = {}
    for value in bank.df[col].tolist():
        _digits, problem = clean_account(value)
        if not problem:
            continue
        bucket = buckets.setdefault(
            problem, {"kind": problem, "count": 0, "samples": []})
        bucket["count"] += 1
        raw = str(value).strip()
        if raw and raw not in bucket["samples"] and len(bucket["samples"]) < 3:
            bucket["samples"].append(raw[:40])
    order = {"empty": 0, "precision": 1, "scientific": 2, "short": 3}
    return sorted(buckets.values(), key=lambda item: order.get(item["kind"], 9))


# ============================================================================
# 表头区的账号：列里没有时去表头上面找
# ============================================================================

def _cell_text(value: Any) -> str:
    """单元格 → 字符串（空 / NaN / "nan" 都归空串）。"""
    if value is None:
        return ""
    try:
        if pd.isna(value):
            return ""
    except (TypeError, ValueError):
        pass
    text = str(value).strip()
    return "" if text.lower() in ("nan", "none", "nat") else text


def _account_label(text: str) -> bool:
    """这一格像不像"账号"标签（而不是户名 / 对方账号 / 账号名称）。"""
    cleaned = re.sub(r"[\s:：]+", "", str(text or ""))
    if not cleaned:
        return False
    if any(word in cleaned for word in _ACCOUNT_LABEL_EXCLUDES):
        return False
    return any(word in cleaned for word in _ACCOUNT_LABELS)


def _after_colon(text: str) -> str:
    """「账号：7559…」同一格里冒号后面的部分。"""
    hit = re.search(r"[:：]\s*(\S.*)$", str(text or ""))
    return hit.group(1).strip() if hit else ""


def _account_candidates(rows: Sequence[Sequence[Any]], row_index: int,
                        col_index: int, label: str) -> List[Tuple[str, str]]:
    """标签格的候选值：同格冒号后 → 右边 1~2 格 → 下面一格。"""
    out: List[Tuple[str, str]] = []
    same = _after_colon(label)
    if same:
        out.append((same, "同格"))
    row = list(rows[row_index])
    for step in (1, 2):
        position = col_index + step
        if position >= len(row):
            break
        text = _cell_text(row[position])
        if text:
            out.append((text, "右邻"))
    if row_index + 1 < len(rows):
        below = list(rows[row_index + 1])
        if col_index < len(below):
            text = _cell_text(below[col_index])
            if text:
                out.append((text, "下方"))
    return out


def find_preamble_account(rows: Sequence[Sequence[Any]],
                          max_rows: int = 60) -> Optional[Dict[str, Any]]:
    """表头**上方**那几行里找本方账号。

    真实导出的流水常把账号写成标题区的一行键值（「查询账号」「银行账号」→ 右边
    一格），而不是一列。列里认不到账号时按这里兜底：

        标签格（账号 / 查询账号 / 银行账号…，排除户名 / 对方账号 / 账号名称）
        → 同格冒号后的部分 → 右边 1~2 格 → 下面一格
        → `clean_account` 归一成纯数字，至少 8 位才算

    返回值：`{value, raw, label, row, col, where, problem}`；
    找到多个**不同**的账号时，第一个带 `conflicts`（调用方决定报错还是问人）。
    一个都没有 → `None`。
    """
    candidates: List[Dict[str, Any]] = []
    seen: Dict[str, Dict[str, Any]] = {}
    for row_index, row in enumerate(list(rows or [])[:max_rows]):
        cells = list(row or [])
        for col_index, value in enumerate(cells):
            label = _cell_text(value)
            if not label or not _account_label(label):
                continue
            for raw, where in _account_candidates(rows, row_index, col_index, label):
                digits, problem = clean_account(raw)
                if not digits or len(digits) < ACCOUNT_MIN_DIGITS:
                    continue
                if digits in seen:
                    continue
                entry = {
                    "value": digits,
                    "raw": _cell_text(raw),
                    "label": label,
                    "row": int(row_index),
                    "col": int(col_index),
                    "where": where,
                    "problem": problem,
                }
                seen[digits] = entry
                candidates.append(entry)
    if not candidates:
        return None
    found = dict(candidates[0])
    if len(candidates) > 1:
        found["conflicts"] = [dict(item) for item in candidates[1:]]
    return found


def preamble_preview(rows: Sequence[Sequence[Any]], limit: int = 4) -> str:
    """表头区长什么样（报错时贴给人看，比"找不到"有用）。"""
    lines: List[str] = []
    for row in list(rows or [])[:limit]:
        cells = [_cell_text(value) for value in (row or [])]
        text = " | ".join(cell for cell in cells if cell)
        if text:
            lines.append(text[:120])
    return "；".join(lines) if lines else "表头上面是空的"


# ============================================================================
# 收支方向：按值认列（来账/往账、借/贷、收/付）
# ============================================================================

def direction_of(value: Any) -> str:
    """一个方向值 → `income` / `expense` / 空。

    列名叫「交易类型」还是「借贷标志」不重要，值才说明问题。**先精确、再前缀**：
    「收款」是收入、「付款」是支出，不能拿「付」去匹配「付款人」之类的名字列——
    那种列整体不过覆盖率检查，不会被当成方向列。
    """
    text = _cell_text(value).lower()
    if not text:
        return ""
    for word in _INCOME_WORDS:
        # 单字母（c/d）只认整值：「CNY」不能因为以 c 开头就被当成收入
        if word.isascii():
            if text == word:
                return "income"
            continue
        if text == word or text.startswith(word):
            return "income"
    for word in _EXPENSE_WORDS:
        if word.isascii():
            if text == word:
                return "expense"
            continue
        if text == word or text.startswith(word):
            return "expense"
    return ""


def find_direction_column(columns: Sequence[str], rows: Sequence[Sequence[Any]],
                          *, sample: int = 200, min_coverage: float = 1.0
                          ) -> Optional[Dict[str, Any]]:
    """按**值**找收支方向列：取值都在方向词表里、两个方向都有、种类不多。

    返回 `{column, income, expense, coverage, rows}`；找不到 → `None`。
    只认"整列都是方向值"的列：摘要里偶尔出现"收款"不会被选中。
    覆盖率默认要求 1.0：部分命中的列一旦被选中，没命中的行会两边都不算，
    金额直接消失——宁可不用，交给符号兜底或上层警告。
    """
    names = [str(name) for name in columns]
    data = list(rows or [])[:max(int(sample), 3)]
    if not names or len(data) < 3:
        return None

    best: Optional[Tuple[Tuple[float, int, int], Dict[str, Any]]] = None
    for index, name in enumerate(names):
        values: List[str] = []
        for row in data:
            if index < len(row):
                text = _cell_text(row[index])
                if text:
                    values.append(text)
        if len(values) < 3:
            continue
        kinds = [direction_of(value) for value in values]
        hit = sum(1 for kind in kinds if kind)
        coverage = hit / len(values)
        if coverage < min_coverage:
            continue
        income = {value for value, kind in zip(values, kinds) if kind == "income"}
        expense = {value for value, kind in zip(values, kinds) if kind == "expense"}
        # 只有一个方向也认（比如整月只有收入），但两个都没有就不算
        if not income and not expense:
            continue
        distinct = len(set(values))
        if distinct > 8:
            continue
        score = (round(coverage, 3), -distinct, -index)
        if best is None or score > best[0]:
            best = (score, {
                "column": name,
                "income": sorted(income)[:8],
                "expense": sorted(expense)[:8],
                "coverage": round(coverage, 3),
                "rows": len(values),
            })
    return best[1] if best else None


def direction_column_of(df: pd.DataFrame, *, sample: int = 200,
                        min_coverage: float = 1.0,
                        ) -> Optional[Dict[str, Any]]:
    """DataFrame 版：看前几百行，按值找方向列。"""
    if df.empty:
        return None
    return find_direction_column(list(df.columns),
                                 df.head(int(sample)).values.tolist(),
                                 sample=sample, min_coverage=min_coverage)


def amount_series(values: Any) -> pd.Series:
    """金额列（或扫描到的几行取值）→ float，千分位 / 全角逗号 / 空值都吃。"""
    series = (values if isinstance(values, pd.Series)
              else pd.Series(list(values), dtype="object"))
    raw = (series.astype(str)
           .str.replace(",", "", regex=False)
           .str.replace("，", "", regex=False)
           .str.strip())
    return pd.to_numeric(raw, errors="coerce").fillna(0.0)


def resolve_directions(df: pd.DataFrame, schema: BankSchema
                       ) -> Tuple[pd.Series, Dict[str, Any]]:
    """每行收支方向（income / expense / 空）+ 判定依据。

    口径（按优先级）：

      1. 有独立的收入 / 支出两列：哪列有金额算哪边；
      2. 只有一列金额、且出现负数（折叠的带符号金额）：**符号为准**，
         正数 = 收入、负数 = 支出——不看交易类型 / 借贷标志叫什么、值是什么；
      3. 金额全为非负（无符号）才看方向列：映射的 `dc_flag`，没有就按值
         整列认（不靠列名）；方向列里未命中的行按符号兜底，不静默丢行；
      4. 无符号又无方向列：仍按符号（全正 → 全收入），来源标 `assumed`，
         由上层给出警告（要么本期确实只有收入，要么流水缺方向字段）。
    """
    index = df.index
    directions = pd.Series([""] * len(df), index=index, dtype="object")

    # ① 独立的收入 / 支出列（派生出来的合成列不算“两列”）
    real_income = str(schema.get("income") or "")
    real_expense = str(schema.get("expense") or "")
    if real_income in (DERIVED_INCOME, DERIVED_EXPENSE):
        real_income = ""
    if real_expense in (DERIVED_INCOME, DERIVED_EXPENSE):
        real_expense = ""
    if real_income and real_income not in df.columns:
        real_income = ""
    if real_expense and real_expense not in df.columns:
        real_expense = ""
    if real_income or real_expense:
        inc = (amount_series(df[real_income]) if real_income
               else pd.Series(0.0, index=index))
        exp = (amount_series(df[real_expense]) if real_expense
               else pd.Series(0.0, index=index))
        directions = directions.mask(inc != 0, "income")
        directions = directions.mask((directions == "") & (exp != 0), "expense")
        return directions, {
            "basis": "columns",
            "column": real_income or real_expense,
            "income": [real_income] if real_income else [],
            "expense": [real_expense] if real_expense else [],
        }

    amount_col = str(schema.get("amount") or "")
    if not amount_col or amount_col not in df.columns:
        return directions, {"basis": "none"}

    amounts = amount_series(df[amount_col])
    negative = int((amounts < 0).sum())
    positive = int((amounts > 0).sum())

    # ② 折叠金额带负号：符号为准，交易类型 / 借贷标志不参与
    if negative > 0:
        directions = directions.mask(amounts > 0, "income")
        directions = directions.mask(amounts < 0, "expense")
        return directions, {
            "basis": "sign", "column": amount_col,
            "income": ["正数"], "expense": ["负数"],
            "rows": int(len(df)), "positive": positive, "negative": negative,
        }

    # ③ 金额无符号（没有负数）：才看方向列
    flag_col = str(schema.get("dc_flag") or "")
    if not flag_col or flag_col not in df.columns:
        found = direction_column_of(df) or {}
        flag_col = str(found.get("column") or "")
    if flag_col and flag_col in df.columns:
        kinds = df[flag_col].map(direction_of)
        if (kinds != "").any():
            fallback = pd.Series("", index=index, dtype="object")
            fallback = fallback.mask(amounts > 0, "income")
            fallback = fallback.mask(amounts < 0, "expense")
            directions = kinds.where(kinds != "", fallback)
            income_values = sorted({str(value) for value in
                                    df.loc[kinds == "income", flag_col].tolist()})[:8]
            expense_values = sorted({str(value) for value in
                                     df.loc[kinds == "expense", flag_col].tolist()})[:8]
            return directions, {
                "basis": "column", "column": flag_col,
                "income": income_values, "expense": expense_values,
                "coverage": round(float((kinds != "").mean()), 3) if len(df) else 0.0,
                "rows": int(len(df)),
            }

    # ④ 无符号又无方向列：按符号兜底（全正 → 全收入），上层据此给警告
    directions = directions.mask(amounts > 0, "income")
    directions = directions.mask(amounts < 0, "expense")
    return directions, {
        "basis": "sign", "column": amount_col, "assumed": True,
        "income": ["正数"], "expense": ["负数"],
        "rows": int(len(df)), "positive": positive, "negative": negative,
    }


# ============================================================================
# 交易方按方向取：来账取付款人名称，往账取收款人名称
# ============================================================================

def _pick_party_name(columns: Sequence[str], words: Sequence[str]) -> str:
    """付款人 / 收款人名称列：排除开户行名、账号、行号、名义付款人。"""
    for name in columns:
        text = str(name)
        if any(word in text for word in _PARTY_NAME_EXCLUDES):
            continue
        if any(word in text for word in words) \
                and any(word in text for word in ("名称", "户名")):
            return text
    return ""


def find_directional_party(columns: Sequence[str], by: str = ""
                           ) -> Optional[Dict[str, str]]:
    """找出「付款人名称 / 收款人名称」两列（按方向取对方）。

    两列缺一不可；`by` 是方向列，没有就留空（调用方再按值找）。
    """
    names = [str(name) for name in columns]
    payer = _pick_party_name(names, ("付款", "付方"))
    payee = _pick_party_name(names, ("收款", "收方"))
    if not payer or not payee:
        return None
    return {"by": str(by or ""), "income": payer, "expense": payee}


def _apply_party_rule(bank: "Bank", *, strict: bool = False) -> Dict[str, Any]:
    """把 `对方名称(按方向)` 兑现成一列。

    `strict=True`（映射里明确要求）时取不到就报错；否则（自动兜底）静默跳过。
    方向与收支拆分共用 `resolve_directions`：带符号金额按正负，无符号金额
    才看方向列——不要求数据里一定有「交易类型」这一列。
    """
    name = Path(bank.source).name if bank.source else "这份流水"
    party = find_directional_party(bank.df.columns)
    if party is None:
        if strict:
            raise ValueError(
                f"{name}：找不到「付款人名称 / 收款人名称」两列，没法按方向取交易方；"
                "请手工把交易方映射到其中一列。")
        return {}
    if bank.df.empty:
        # 某个月没有交易、但表头/标题区/列映射都齐全：空表本来就没有方向可认，
        # 不该因此把整组（还有别的有数据的月份）判成映射失败。按方向取交易方
        # 仍然兑现成空列，后续 normalize / 合并照常跳过零行。
        bank.df[PARTY_BY_DIRECTION] = pd.Series([], index=bank.df.index, dtype="object")
        bank.schema.mapping["counterparty"] = PARTY_BY_DIRECTION
        bank.party_source = {
            "column": PARTY_BY_DIRECTION,
            "by": str(bank.schema.get("amount") or ""),
            "basis": "empty",
            "income": party["income"], "expense": party["expense"],
        }
        return bank.party_source
    directions, source = resolve_directions(bank.df, bank.schema)
    if not (directions != "").any():
        if strict:
            raise ValueError(
                f"{name}：认不出收支方向（金额没有正负号、也没有方向列），"
                "没法按方向取交易方；请手工映射交易方。")
        return {}
    directions = directions.fillna("")
    income = bank.df[party["income"]].fillna("").astype(str).str.strip()
    expense = bank.df[party["expense"]].fillna("").astype(str).str.strip()
    out = pd.Series([""] * len(bank.df), index=bank.df.index, dtype=object)
    out = out.mask(directions == "income", income)
    out = out.mask(directions == "expense", expense)
    out = out.fillna("").astype(str).str.strip()
    if not (out != "").any() and strict:
        raise ValueError(
            f"{name}：方向认出来了，但「{party['income']} / {party['expense']}」"
            "一行都没有对方名称；请手工映射交易方。")
    bank.df[PARTY_BY_DIRECTION] = out
    bank.schema.mapping["counterparty"] = PARTY_BY_DIRECTION
    bank.party_source = {
        "column": PARTY_BY_DIRECTION,
        "by": str(source.get("column") or ""),
        "basis": str(source.get("basis") or ""),
        "income": party["income"], "expense": party["expense"],
    }
    return bank.party_source


def fix_date_mapping(df: pd.DataFrame, mapping: Dict[str, str]) -> Dict[str, str]:
    """「交易时间」只有时分秒，真正的日期在「交易日」——认列只看列名，会认反。

    招行流水这类表同时有 `交易日` 和 `交易时间`，按别名长度匹配时 `交易时间`
    （4 个字）压过 `交易日`，而它里面没有年月日：`parse_dates` 会把 `17:09:29`
    补成"今天"，于是整份流水都与账错开，一行都匹配不上，还不报错。

    所以认完之后看一眼值：选的列只有时分秒就换一个真的日期列；一个都没有就把
    `tx_date` 摘掉，让必需字段检查报出来，而不是拿"今天"去悄悄匹配。
    """
    col = mapping.get("tx_date")
    if not col or col not in df.columns:
        return mapping
    texts = _values(df[col])
    if not texts or not all(_TIME_ONLY.match(text) for text in texts):
        return mapping

    taken = set(mapping.values())
    order = {name: index for index, name in enumerate(df.columns)}
    cands: List[Tuple[int, int, str]] = []
    for name in df.columns:
        if name in taken:
            continue
        series = df[name]
        is_date = pd.api.types.is_datetime64_any_dtype(series)
        if not is_date:
            sample = _values(series)
            is_date = bool(sample) and all(_DATE_LIKE.match(text) for text in sample)
        if is_date:
            # 名字里带「日期 / …日」的优先，其次按列序（交易日 在 起息日 前面）
            named = 0 if ("日期" in str(name) or str(name).endswith("日")) else 1
            cands.append((named, order[name], str(name)))
    if cands:
        cands.sort()
        fixed = dict(mapping)
        fixed["tx_date"] = cands[0][2]
        return fixed
    fixed = dict(mapping)
    fixed.pop("tx_date", None)
    return fixed


def build_schema(df: pd.DataFrame, engine: str = "", source: str = "",
                 *, sheet: str = "", header_row: int = 0, header_rows: int = 1,
                 confident: bool = True) -> BankSchema:
    mapping = fix_date_mapping(df, detect(df.columns))
    used = set(mapping.values())
    return BankSchema(
        mapping=mapping,
        columns=tuple(str(c) for c in df.columns),
        engine=engine,
        source=source,
        unmapped=tuple(str(c) for c in df.columns if c not in used),
        sheet=sheet,
        header_row=int(header_row),
        header_rows=max(int(header_rows), 1),
        header_confident=bool(confident),
    )


def describe_missing(requires: Iterable[str], mapping: Dict[str, str],
                     columns: Iterable[str]) -> Optional[str]:
    miss = [k for k in requires if not mapping.get(k)]
    if not miss:
        return None
    head = "、".join(bank_labels(miss))
    cols = "、".join(str(c) for c in list(columns)[:12])
    first = miss[0]
    return (f"银行流水必需字段缺失：{head}。表的列是：{cols}…。"
            f"用 --bank-mapping {first}=\"你的列名\" 这样指定映射")


class Bank:
    """一份银行流水 + 字段映射 + 几个访问器（对齐 `Journal` 的用法）。"""

    def __init__(self, df: pd.DataFrame, schema: BankSchema, source: str = "",
                 preamble: Optional[Sequence[Sequence[Any]]] = None):
        self.df = df
        self.schema = schema
        self.source = source
        # 表头行上方那段（账号 / 户名 / 期间）：列里没有账号时从这里取
        self.preamble = list(preamble or [])
        # 账号是从表头区取的话，把出处留在报告里
        self.account_source: Dict[str, Any] = {}
        # 收入/支出按方向折算、交易方按方向取：出处同样要能解释
        self.party_source: Dict[str, Any] = {}
        self.direction_source: Dict[str, Any] = {}

    def __len__(self) -> int:
        return len(self.df)

    def __repr__(self) -> str:
        return (f"<Bank {Path(self.source).name or '(memory)'} "
                f"{len(self.df)} 行 · {len(self.schema.mapping)} 字段 · "
                f"engine={self.schema.engine}>")

    @property
    def columns(self) -> List[str]:
        return [str(c) for c in self.df.columns]

    def keys(self, field: str) -> pd.Series:
        """键视图（保真字符串，缺失为空串）。"""
        col = self.schema.get(field)
        if not col or col not in self.df.columns:
            return pd.Series([""] * len(self.df), index=self.df.index, dtype="object")
        s = self.df[col]
        if pd.api.types.is_datetime64_any_dtype(s):
            return s.dt.strftime("%Y-%m-%d").fillna("").astype(object)
        return s.where(s.notna(), "").astype(str).str.strip().astype(object)

    def money(self, field: str) -> pd.Series:
        col = self.schema.get(field)
        if not col or col not in self.df.columns:
            return pd.Series([0.0] * len(self.df), index=self.df.index, dtype=float)
        text = (self.df[col].astype(str)
                .str.replace(",", "", regex=False)
                .str.replace("，", "", regex=False)
                .str.strip())
        return pd.to_numeric(text, errors="coerce").fillna(0.0).abs().astype(float)

    def dates(self, field: str = "tx_date") -> pd.Series:
        col = self.schema.get(field)
        if not col or col not in self.df.columns:
            return pd.Series(pd.NaT, index=self.df.index)
        return parse_dates(self.df[col])

    def require(self, requires: Iterable[str]) -> "Bank":
        msg = describe_missing(requires, self.schema.mapping, self.columns)
        if msg:
            raise ValueError(msg)
        return self


def read_bank(source: Source, *, filename: str = "",
              requires: Iterable[str] = (), derive: bool = True,
              sheet: Optional[str] = None, header_row: Optional[int] = None,
              header_rows: int = 1,
              **kwargs: Any) -> Bank:
    """读银行流水 → Bank。

    两条路和序时账一致：配过账的任务走内存表；命令行直接读原件。这里只做
    「文件 ↔ 表」「列名 ↔ 字段」，不认桶、不算匹配。

    `sheet` / `header_row` / `header_rows` 是"这张流水用哪张表、表头在哪几行"。
    不给 header_row 时按 `BANK_HEADER_WORDS` 自动猜（银行导出的表头经常在第
    3~6 行），猜不准就退回第 0 行，`schema.header_confident=False` 让上层提示
    人工确认。
    """
    df, engine, meta = read_frame_meta(
        source, filename=filename, sheet=sheet, header_row=header_row,
        header_rows=header_rows, auto_header=header_row is None,
        words=BANK_HEADER_WORDS,
        **kwargs)
    src = str(source) if isinstance(source, (str, Path)) else (filename or "")
    schema = build_schema(df, engine=engine, source=src,
                          sheet=meta.sheet, header_row=meta.header_row,
                          header_rows=meta.header_rows, confident=meta.confident)

    if derive:
        df, schema = _derive_income_expense(df, schema)

    bank = Bank(df, schema, source=src, preamble=meta.preamble)
    bank.direction_source = dict(schema.direction_source)
    if derive and not bank.schema.get("counterparty"):
        # 没有交易方列、但有「付款人名称 / 收款人名称」+ 方向：按方向取一边。
        # 取不到就跳过（交易方是可选字段，不该因为猜不到就整份读不了）。
        _apply_party_rule(bank, strict=False)
    if requires:
        bank.require(requires)
    return bank


def _derive_income_expense(df: pd.DataFrame, schema: BankSchema
                           ) -> Tuple[pd.DataFrame, BankSchema]:
    """只有一列金额（折叠收支）时折算成收入/支出两列。

    触发条件：收入、支出两列都认不出来，且金额列认得出来。

    方向怎么定见 `resolve_directions`：**带正负号的金额以符号为准**（正数
    收入、负数支出），交易类型 / 借贷标志不做主判据；只有金额全为非负
    （无符号）时才按方向列拆。方向列按值认，不依赖列名。
    """
    forced = (schema.get("income") == DERIVED_INCOME
              or schema.get("expense") == DERIVED_EXPENSE)
    if (schema.has("income") or schema.has("expense")) and not forced:
        return df, schema
    if not schema.has("amount"):
        return df, schema

    amount = amount_series(df[schema.get("amount")])
    directions, source = resolve_directions(df, schema)
    is_income = directions == "income"
    is_expense = directions == "expense"

    out = df.copy()
    out[DERIVED_INCOME] = amount.abs().where(is_income, 0.0)
    out[DERIVED_EXPENSE] = amount.abs().where(is_expense, 0.0)
    schema.mapping["income"] = DERIVED_INCOME
    schema.mapping["expense"] = DERIVED_EXPENSE
    schema.derived = (DERIVED_INCOME, DERIVED_EXPENSE)
    if source.get("basis") == "column" and source.get("column"):
        schema.mapping.setdefault("dc_flag", str(source["column"]))
    if source.get("basis") == "sign":
        # 符号为准时，交易类型 / 借贷标志不参与拆分，也不留在映射里冒充依据
        schema.mapping.pop("dc_flag", None)
    schema.direction_source = dict(source)
    return out, schema


# ============================================================================
# 规范化 + 多文件合并
# ============================================================================

# 规范列：一份流水不管原来多少列、怎么叫，落到这一组上；`_source/_row` 留底，
# 合并之后还追得回"这笔来自哪个文件第几行"。
MERGED_COLUMNS: Tuple[str, ...] = (
    "_idx", "_file", "_source", "_row", "account", "date", "party",
    "currency", "income", "expense", "summary", "serial", "balance",
)


def apply_mapping(bank: Bank, mapping: Dict[str, str]) -> None:
    """把人工确认的映射盖到自动识别结果上，再按值纠正日期列。

    `账号` 可以被映射到保留列名 `账号(标题区)`：值不在列里，在表头区
    （「查询账号」「银行账号」右边那格）。这里把它兑现成一列，后面的
    `normalize()` / 检查都当普通列用，不另开一条读法。

    日期列要重过一遍 `fix_date_mapping`：老任务里可能存着 `tx_date=交易时间`
    （只有时分秒），那是列名认反，值上根本对不上账。
    """
    if not mapping:
        return
    for key, column in mapping.items():
        column = str(column if column is not None else "").strip()
        if not column:
            continue
        if column == PREAMBLE_ACCOUNT:
            _fill_preamble_account(bank)
            bank.schema.mapping[str(key)] = PREAMBLE_ACCOUNT
            continue
        if column == PARTY_BY_DIRECTION:
            # 参数（付款人/收款人/方向列）在读表时按列名与值确认，见 _apply_party_rule
            bank.schema.mapping[str(key)] = PARTY_BY_DIRECTION
            continue
        if column not in bank.df.columns:
            raise ValueError(f"bank_mapping {key}={column!r}：流水表里没有这一列")
        bank.schema.mapping[str(key)] = column
    # 折算两列要等 dc_flag 落定之后再算：映射里的方向列可能是这一轮才盖上去的
    if (bank.schema.get("income") == DERIVED_INCOME
            or bank.schema.get("expense") == DERIVED_EXPENSE):
        bank.df, bank.schema = _derive_income_expense(bank.df, bank.schema)
        bank.direction_source = dict(bank.schema.direction_source)
    if bank.schema.get("counterparty") == PARTY_BY_DIRECTION:
        _apply_party_rule(bank, strict=True)
    bank.schema.mapping = fix_date_mapping(bank.df, bank.schema.mapping)


def _fill_preamble_account(bank: Bank) -> Dict[str, Any]:
    """把表头区找到的账号兑现成 `账号(标题区)` 这一列（每行同值）。"""
    found = find_preamble_account(bank.preamble)
    name = Path(bank.source).name if bank.source else "这份流水"
    if not found:
        raise ValueError(
            f"{name}：没有账号列，表头上面也没找到「账号」标签"
            f"（看到的是：{preamble_preview(bank.preamble)}）。"
            "把账号列映射上，或人工指定这一组的账号。")
    if found.get("conflicts"):
        values = "、".join(item["value"] for item in [found, *found["conflicts"]])
        labels = "、".join(item["label"] for item in [found, *found["conflicts"]])
        raise ValueError(
            f"{name}：表头上面有多个不同的账号（{values}，来自 {labels}），"
            "不猜——请人工指定这一组的账号。")
    bank.df[PREAMBLE_ACCOUNT] = found["value"]
    bank.schema.derived = tuple(bank.schema.derived) + (PREAMBLE_ACCOUNT,)
    bank.account_source = dict(found)
    return found


def normalize(bank: Bank, ordinal: int = 0, source: str = "") -> pd.DataFrame:
    """一份流水 → 规范列。不丢行号、不丢来源文件，账号归一成纯数字。"""
    name = source or Path(bank.source).name
    # 账号 / 流水号 / 交易方 / 摘要是**文本**，显式用 StringDtype：
    # 否则 `parquet_safe` 会把「长得像数字」的列（纯数字账号、流水号）转成
    # int/float，长账号在 Excel 里变成 7.56E+14，19 位还会丢前导零和尾数。
    account = (bank.keys("account")
               .map(lambda value: clean_account(value)[0])
               .astype("string"))
    frame = pd.DataFrame({
        "_file": int(ordinal),
        "_source": name,
        "_row": list(range(len(bank.df))),
        "account": account,
        "date": bank.dates("tx_date"),
        "party": bank.keys("counterparty").astype("string"),
        "currency": bank.keys("currency").astype("string"),
        "income": bank.money("income"),
        "expense": bank.money("expense"),
        "summary": bank.keys("summary").astype("string"),
        "serial": bank.keys("serial_no").astype("string"),
        "balance": bank.money("balance"),
    })
    return frame


def _report_file(part: pd.DataFrame, name: str) -> Dict[str, Any]:
    dates = pd.to_datetime(part["date"], errors="coerce")
    accounts = [value for value in part["account"].tolist() if str(value).strip()]
    return {
        "file": name,
        "rows": int(len(part)),
        "date_from": str(dates.min())[:10] if dates.notna().any() else "",
        "date_to": str(dates.max())[:10] if dates.notna().any() else "",
        "accounts": sorted({str(value) for value in accounts})[:20],
    }


def account_summary(table: pd.DataFrame) -> List[Dict[str, Any]]:
    """按账号汇总：每个账号多少行、覆盖哪段日期、来自哪些文件。

    账号是下游配明细科目的键，合并阶段就得让人看见"这次到底涉及哪几个户、
    每个户覆盖到哪天"——比只看文件级汇总更接近对账的视角。
    """
    if table.empty or "account" not in table.columns:
        return []
    rows: List[Dict[str, Any]] = []
    for value, part in table.groupby("account", sort=True):
        dates = pd.to_datetime(part["date"], errors="coerce")
        rows.append({
            "account": str(value),
            "rows": int(len(part)),
            "date_from": str(dates.min())[:10] if dates.notna().any() else "",
            "date_to": str(dates.max())[:10] if dates.notna().any() else "",
            "files": sorted({str(item) for item in part["_source"].tolist()}),
        })
    return rows


def find_duplicates(table: pd.DataFrame, limit: int = 20) -> Dict[str, Any]:
    """跨文件重复的流水（同一笔被两份流水各导了一遍）。

    按流水号认：银行流水号在一家银行内唯一，重复出现就是重复导入。没有流水号
    的行比不出来，宁可不猜——报"可能重复"比悄悄删一行安全。
    """
    serial = table["serial"].fillna("").astype(str).str.strip()
    hit = table[(serial != "") & serial.duplicated(keep=False)]
    if hit.empty:
        return {"groups": 0, "rows": 0, "extra": 0, "samples": []}
    groups = []
    for value, part in hit.groupby(serial[hit.index], sort=False):
        groups.append({
            "serial": str(value),
            "rows": int(len(part)),
            "sources": sorted({str(item) for item in part["_source"].tolist()}),
        })
    return {"groups": int(len(groups)), "rows": int(len(hit)),
            # 去重会删掉的行数：比"涉及多少行"更接近用户关心的"多出来多少"
            "extra": int(len(hit) - len(groups)),
            "samples": groups[:limit]}


def merge_banks(frames: Sequence[pd.DataFrame], *, dedupe: bool = False
                ) -> Tuple[pd.DataFrame, Dict[str, Any]]:
    """把若干份规范化后的流水拼成一张表，顺带出"每份多少行/日期范围/重复"。

    `dedupe=True` 时按流水号去重（保留第一次出现的那行），默认**不删**：
    重复多半是用户传重了，报出来让人自己决定；悄悄删钱比不删更危险。
    """
    if not frames:
        table = pd.DataFrame(columns=MERGED_COLUMNS)
        return table, {"rows": 0, "files": [], "accounts": [],
                       "duplicates": {"groups": 0, "rows": 0, "extra": 0, "samples": []}}

    table = pd.concat(frames, ignore_index=True)
    duplicates = find_duplicates(table)
    if dedupe:
        serial = table["serial"].fillna("").astype(str).str.strip()
        keep = ~((serial != "") & serial.duplicated(keep="first"))
        table = table[keep].reset_index(drop=True)

    table.insert(0, "_idx", range(len(table)))
    table = table.loc[:, list(MERGED_COLUMNS)]
    report = {
        "rows": int(len(table)),
        "deduped": int(duplicates["extra"]) if dedupe else 0,
        "duplicates": duplicates,
        "files": [],
        "accounts": account_summary(table),
    }
    for _ordinal, part in table.groupby("_file", sort=True):
        name = str(part["_source"].iloc[0]) if len(part) else ""
        report["files"].append(_report_file(part, name))
    return table, report


def load_bank_files(specs: Sequence[Dict[str, Any]], *,
                    dedupe: bool = False) -> Tuple[pd.DataFrame, Dict[str, Any]]:
    """多份流水文件 → (规范表, 报告)。

    `specs` 每项：{path, name?, sheet?, header_row?, mapping?}。读取、认列、盖
    人工映射、规范化都在这里；银行流水核对与银行流水合并共用这一段，不各写一套。
    """
    frames: List[pd.DataFrame] = []
    metas: List[Dict[str, Any]] = []
    for ordinal, spec in enumerate(specs):
        path = spec["path"]
        name = spec.get("name") or Path(str(path)).name
        bank = read_bank(path, filename=name,
                         sheet=spec.get("sheet"), header_row=spec.get("header_row"))
        apply_mapping(bank, spec.get("mapping") or {})
        bank.require(BANK_REQUIRED)
        # 合法空表（本月 0 笔）没有可校验的账号值；只要不是空表，账号列就必须
        # 真有有效账号，不能靠空列混过账号→明细科目的联动。
        if bank.schema.has("account") and not bank.df.empty:
            filled = sum(1 for value in bank.df[bank.schema.get("account")].tolist()
                         if clean_account(value)[0])
            if not filled:
                raise ValueError(
                    f"{name}：账户列「{bank.schema.get('account')}」一个有效账号都没有，"
                    "没法与银行明细科目联动。检查是不是认错了列（比如认成了「对方账号」）。")
        frames.append(normalize(bank, ordinal=ordinal, source=name))
        metas.append({
            "file": name,
            "sheet": bank.schema.sheet,
            "header_row": int(bank.schema.header_row),
            "header_confident": bool(bank.schema.header_confident),
            "engine": bank.schema.engine,
            "mapping": dict(bank.schema.mapping),
            "account_source": dict(bank.account_source) or None,
            "party_source": dict(bank.party_source) or None,
            "direction_source": dict(bank.direction_source) or None,
            "account_problems": account_problems(bank),
        })
    table, report = merge_banks(frames, dedupe=dedupe)

    # 每份文件"怎么读进来的"也进报告：页面据此显示"表头在第 3 行""哪些列认出来了"，
    # 出问题时不用再去翻原件。
    extra = {item["file"]: item for item in metas}
    for entry in report.get("files") or []:
        meta = extra.get(entry.get("file"))
        if meta:
            entry.update({key: value for key, value in meta.items() if key != "file"})
    return table, report


def _file_rollup(metas: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """sheet 级元信息 → 文件级汇总（一行一个文件，带它包含的 sheet）。"""
    order: List[int] = []
    for meta in metas:
        if meta["_file"] not in order:
            order.append(meta["_file"])
    out: List[Dict[str, Any]] = []
    for ordinal in order:
        part = [meta for meta in metas if meta["_file"] == ordinal]
        first = part[0]
        starts = [meta["date_from"] for meta in part if meta["date_from"]]
        ends = [meta["date_to"] for meta in part if meta["date_to"]]
        out.append({
            "file": first["file"],
            "rows": sum(int(meta["rows"]) for meta in part),
            "date_from": min(starts) if starts else "",
            "date_to": max(ends) if ends else "",
            "accounts": sorted({value for meta in part for value in meta["accounts"]})[:20],
            "sheets": [meta["sheet"] for meta in part if meta["sheet"]],
            "included": len(part),
        })
    return out


def load_bank_plan(plan: Dict[str, Any], *, dedupe: bool = False
                   ) -> Tuple[pd.DataFrame, Dict[str, Any]]:
    """按 plan 读：只读 `include=True` 的 sheet，读法与 plan 完全一致。

    plan 由 `journal_io.probe.probe_bank` 产出。这里不再探测、不再猜：
    sheet / 表头行 / 表头行数 / 映射全部照 plan 执行，所以"跑出来的结果"和
    "确认过的 plan"是同一件事。来源文件写成 `文件!sheet`，合并之后还追得回去。
    """
    entries = [item for item in (plan.get("sheets") or []) if item.get("include")]
    if not entries:
        reasons = "；".join(
            f"{item.get('file')}!{item.get('sheet')}：{item.get('reason') or '未参与'}"
            for item in (plan.get("sheets") or [])[:4])
        raise ValueError(f"没有一张表参与合并（{reasons or 'plan 为空'}）")

    ordinal_of: Dict[str, int] = {}
    for item in plan.get("files") or []:
        ordinal_of.setdefault(str(item.get("file")), len(ordinal_of))

    frames: List[pd.DataFrame] = []
    metas: List[Dict[str, Any]] = []
    for item in entries:
        file = str(item.get("file") or "")
        sheet = str(item.get("sheet") or "")
        ordinal = ordinal_of.setdefault(file, len(ordinal_of))
        bank = read_bank(item["path"], filename=file, sheet=sheet or None,
                         header_row=int(item.get("header_row") or 0),
                         header_rows=int(item.get("header_rows") or 1))
        apply_mapping(bank, item.get("mapping") or {})
        bank.require(BANK_REQUIRED)
        if bank.schema.has("account") and not bank.df.empty:
            filled = sum(1 for value in bank.df[bank.schema.get("account")].tolist()
                         if clean_account(value)[0])
            if not filled:
                raise ValueError(
                    f"{file}!{sheet}：账户列「{bank.schema.get('account')}」一个有效"
                    "账号都没有，没法与银行明细科目联动。检查是不是认错了列。")
        source = f"{file}!{sheet}" if sheet else file
        frame = normalize(bank, ordinal=ordinal, source=source)
        dates = pd.to_datetime(frame["date"], errors="coerce")
        accounts = [value for value in frame["account"].tolist() if str(value).strip()]
        metas.append({
            "file": file,
            "sheet": sheet,
            "rows": int(len(frame)),
            "date_from": str(dates.min())[:10] if dates.notna().any() else "",
            "date_to": str(dates.max())[:10] if dates.notna().any() else "",
            "accounts": sorted({str(value) for value in accounts})[:20],
            "header_row": int(bank.schema.header_row),
            "header_rows": int(bank.schema.header_rows),
            "header_confident": bool(bank.schema.header_confident),
            "engine": bank.schema.engine,
            "mapping": dict(bank.schema.mapping),
            "account_source": dict(bank.account_source) or None,
            "party_source": dict(bank.party_source) or None,
            "direction_source": dict(bank.direction_source) or None,
            "account_problems": account_problems(bank),
            "_file": ordinal,
        })
        frames.append(frame)

    table, report = merge_banks(frames, dedupe=dedupe)
    report["sheets"] = [{key: value for key, value in meta.items() if key != "_file"}
                        for meta in metas]
    report["files"] = _file_rollup(metas)
    return table, report
