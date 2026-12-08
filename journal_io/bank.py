# -*- coding: utf-8 -*-
"""银行流水 —— 第二份数据契约（序时账之外唯一的另一种表）。

它和 `journal_io.fields` 是**同一套认列规则**（`FieldSpec` + 精确/子串两段识别），
不做第二套列名识别：`bank_statement_matcher` 自带的 `FieldMapper` 和这里会给出
不同答案，接了功能之后一律以这里为准，再把映射喂给引擎。

和序时账的三处不同：

    收支拆两列   收入 / 支出各一列，而不是借 / 贷；只有「金额 + 方向」时折算
    没有凭证     一行一笔交易，`流水号` 才是行级身份证（可选）
    有账户维度   同一份文件可能混着几个银行账户；`账户` 列用来拆账户

字段口径与 README「银行流水匹配」一节一致；新增列前先想清楚哪个功能会用它。
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

import pandas as pd

from .fields import FieldSpec, labels
from .journal import parse_dates
from .readers import Source, read_frame
from .schema import detect_with

# 折算列的名字：源表只有「金额 + 借贷方向」时由这里生成
DERIVED_INCOME = "收入金额(折算)"
DERIVED_EXPENSE = "支出金额(折算)"


BANK_FIELDS: Tuple[FieldSpec, ...] = (
    FieldSpec(
        key="tx_date", label="交易日期", kind="date",
        aliases=("交易日期", "交易日", "记账日期", "记账日", "入账日期", "入账日",
                 "发生日期", "交易时间", "日期", "transaction_date", "tx_date", "date", "time"),
    ),
    FieldSpec(
        key="counterparty", label="交易方",
        # 「对方账户」常在流水里和「对方户名」并存：先认户名，认不到再退回账户
        aliases=("交易方", "对方户名", "对方单位", "对方名称", "交易对手", "对手方",
                 "对方账户", "对方帐号", "counter_party", "counterparty"),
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
        aliases=("摘要", "交易摘要", "用途", "交易说明", "备注", "summary", "abstract",
                 "description"),
    ),
    FieldSpec(
        key="serial_no", label="流水号",
        aliases=("流水号", "交易流水号", "交易序号", "凭证号", "交易编号", "serial_no",
                 "serial", "transaction_id"),
    ),
    FieldSpec(
        key="account", label="账户",
        # 拆账户用：同一份流水混了几个账户时靠它分组
        aliases=("银行账号", "账号", "账户名称", "账户", "卡号", "account_no",
                 "account_name", "account"),
    ),
    FieldSpec(
        key="balance", label="余额", kind="money",
        aliases=("账户余额", "余额", "balance"),
    ),
)

BANK_FIELD_BY_KEY: Dict[str, FieldSpec] = {f.key: f for f in BANK_FIELDS}

# 一份表要跑银行流水核对，至少得认到这四个
BANK_REQUIRED: Tuple[str, ...] = ("tx_date", "counterparty", "income", "expense")
BANK_OPTIONAL: Tuple[str, ...] = ("summary", "serial_no", "account", "balance")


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


def build_schema(df: pd.DataFrame, engine: str = "", source: str = "") -> BankSchema:
    mapping = fix_date_mapping(df, detect(df.columns))
    used = set(mapping.values())
    return BankSchema(
        mapping=mapping,
        columns=tuple(str(c) for c in df.columns),
        engine=engine,
        source=source,
        unmapped=tuple(str(c) for c in df.columns if c not in used),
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

    def __init__(self, df: pd.DataFrame, schema: BankSchema, source: str = ""):
        self.df = df
        self.schema = schema
        self.source = source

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
              **kwargs: Any) -> Bank:
    """读银行流水 → Bank。

    两条路和序时账一致：配过账的任务走内存表；命令行直接读原件。这里只做
    「文件 ↔ 表」「列名 ↔ 字段」，不认桶、不算匹配。
    """
    df, engine = read_frame(source, filename=filename, **kwargs)
    src = str(source) if isinstance(source, (str, Path)) else (filename or "")
    schema = build_schema(df, engine=engine, source=src)

    if derive:
        df, schema = _derive_income_expense(df, schema)

    bank = Bank(df, schema, source=src)
    if requires:
        bank.require(requires)
    return bank


def _derive_income_expense(df: pd.DataFrame, schema: BankSchema
                           ) -> Tuple[pd.DataFrame, BankSchema]:
    """只有「金额 + 收支方向」时折算成收入/支出两列。

    触发条件很严：收入、支出两列都认不出来，且金额列认得出来。方向列认得出来
    就按方向分；认不出来（或一行方向都没命中）就当「正数=收入、负数=支出」——
    银行导出的「金额」带符号时这就是全部信息。
    """
    if schema.has("income") or schema.has("expense"):
        return df, schema
    if not schema.has("amount"):
        return df, schema

    raw = (df[schema.get("amount")].astype(str)
           .str.replace(",", "", regex=False).str.replace("，", "", regex=False)
           .str.strip())
    amount = pd.to_numeric(raw, errors="coerce").fillna(0.0)

    flag = (df[schema.get("dc_flag")].astype(str).str.strip()
            if schema.has("dc_flag") else pd.Series([""] * len(df), index=df.index))
    is_income = flag.str.startswith(("贷", "C", "c", "收", "入"))
    is_expense = flag.str.startswith(("借", "D", "d", "支", "出"))
    if not (is_income.any() or is_expense.any()):
        is_income = amount > 0
        is_expense = amount < 0

    out = df.copy()
    out[DERIVED_INCOME] = amount.abs().where(is_income, 0.0)
    out[DERIVED_EXPENSE] = amount.abs().where(is_expense, 0.0)
    schema.mapping["income"] = DERIVED_INCOME
    schema.mapping["expense"] = DERIVED_EXPENSE
    schema.derived = (DERIVED_INCOME, DERIVED_EXPENSE)
    return out, schema
