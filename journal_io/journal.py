# -*- coding: utf-8 -*-
"""`Journal` —— 一份序时账，一套访问器。

**为什么要有这个对象**：以前两套读法互相矛盾 —— `contra_analyzer` 用
`dtype=str`（凭证号 `0001` 转数字会丢前导零、日期会变形），`summary_cleaner`
用带类型的读法（金额要算）。谁都没错，错在没有一个能同时给两种视图的东西。

现在：

    j.df      原样（读进来什么样就什么样，**写回用它**：原列原序一个不动）
    j.raw     全字符串视图（保真：0001 还是 0001，日期是 YYYY-MM-DD）
    j.keys()  键视图（凭证号/日期/科目 → 可用于拼接、匹配、去重）
    j.money() 金额视图（去千分位、转 float、NaN→0）

四个视图共享同一行序，`j.raw.iloc[i]` 与 `j.df.iloc[i]` 永远是同一行。
`raw` 是惰性求值的 —— 不需要保真字符串的功能一分钱都不花。
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence

import pandas as pd

from . import schema as schema_mod
from .fields import FIELD_BY_KEY, labels
from .readers import Source, read_frame_meta

# 折算列的名字：当源表只有「金额 + 借贷方向」时由这里生成
DERIVED_DEBIT = "借方金额(折算)"
DERIVED_CREDIT = "贷方金额(折算)"


# Excel 序列号的天数原点：1900 年系统留了"1900-02-29"这个不存在的日期，
# 微软的约定是减 2 天，所以原点取 1899-12-30
_EXCEL_EPOCH = "1899-12-30"
# 1954–2119 年落在 20000–80000 天。只在这个区间才敢当序列号还原：
# 再小可能是"19000101"这种被截断的年月日，再大不是日期
_SERIAL_RANGE = (20000, 80000)


def parse_dates(series: pd.Series) -> pd.Series:
    """日期列 → datetime，**能认出 Excel 存成序列号的日期**，也能吃混合格式。

    有的系统导出时把日期存成天数（`45169`），读进来就是一列数字字符串。
    `pd.to_datetime("45169")` 不报错——它把这串数字当**纳秒**，返回 1970-01-01。
    于是整年的账并进一个"1970-01"，月度平衡表凭空多出一行、真实月份全丢。

    数字串在 Excel 区间内就按天数还原；其余照常解析（解析不了给 NaT）。

    列里混着几种写法（`2025/1/3`、`20250105`、`2025-01-08 10:12:35`）时，
    向量化解析会按第一种写法定格式、后面几种全成 NaT——真账（尤其银行流水）
    经常混着导。所以向量化之后对仍是 NaT 的行逐个再解析一遍：只补它漏掉的，
    不重算已经认出来的，整列同格式时一次都不多跑。
    """
    out = pd.to_datetime(series, errors="coerce")
    if pd.api.types.is_datetime64_any_dtype(series):
        return out
    serial = pd.to_numeric(series, errors="coerce")
    text = series.astype(str).str.strip()
    looks_serial = serial.between(*_SERIAL_RANGE) & text.str.fullmatch(r"\d+(\.0+)?")
    if looks_serial.any():
        fixed = pd.to_datetime(serial.where(looks_serial), unit="D",
                               origin=_EXCEL_EPOCH, errors="coerce")
        out = out.where(~looks_serial, fixed)

    leftover = out.isna() & series.notna()
    if leftover.any():
        patched = series[leftover].map(_parse_one)
        out = out.copy()
        out.loc[leftover] = pd.to_datetime(patched, errors="coerce")
    return out


def _parse_one(value):
    """一个日期值 → Timestamp/None。只在向量化漏掉某几行时用。"""
    text = str(value).strip()
    if not text or text.lower() in ("nan", "nat", "none", "null", "-"):
        return None
    compact = re.fullmatch(r"(\d{4})[/\-.]?(\d{1,2})[/\-.]?(\d{1,2})", text)
    if compact:
        year, month, day = (int(g) for g in compact.groups())
        try:
            return pd.Timestamp(year=year, month=month, day=day)
        except ValueError:
            return None
    stamp = pd.to_datetime(text, errors="coerce")
    return stamp if pd.notna(stamp) else None


class Journal:
    """一份序时账 + 字段映射 + 四种视图。"""

    def __init__(self, df: pd.DataFrame, schema: schema_mod.JournalSchema,
                 source: str = ""):
        self.df = df
        self.schema = schema
        self.source = source
        self._raw: Optional[pd.DataFrame] = None

    # ── 基本 ──
    def __len__(self) -> int:
        return len(self.df)

    def __repr__(self) -> str:
        return (f"<Journal {Path(self.source).name or '(memory)'} "
                f"{len(self.df)} 行 · {len(self.schema.mapping)} 字段 · "
                f"engine={self.schema.engine}>")

    @property
    def columns(self) -> List[str]:
        return [str(c) for c in self.df.columns]

    # ── 视图 ──
    @property
    def typed(self) -> pd.DataFrame:
        """带类型的原表（= 读进来那份，写回用它）。"""
        return self.df

    @property
    def raw(self) -> pd.DataFrame:
        """全字符串视图（惰性）。日期格式化成 YYYY-MM-DD，缺失为空串。"""
        if self._raw is None:
            out = self.df.copy()
            for col in out.columns:
                s = out[col]
                if pd.api.types.is_datetime64_any_dtype(s):
                    out[col] = s.dt.strftime("%Y-%m-%d").fillna("")
                else:
                    out[col] = s.where(s.notna(), "").astype(str)
            self._raw = out
        return self._raw

    def keys(self, field: str) -> pd.Series:
        """键视图：`j.keys("voucher_id")` → 保真字符串序列（缺失为空串）。"""
        col = self.schema.get(field)
        if not col or col not in self.df.columns:
            return pd.Series([""] * len(self.df), index=self.df.index, dtype="object")
        s = self.df[col]
        if pd.api.types.is_datetime64_any_dtype(s):
            return s.dt.strftime("%Y-%m-%d").fillna("").astype(object)
        return s.where(s.notna(), "").astype(str).str.strip().astype(object)

    def money(self, field: str) -> pd.Series:
        """金额视图：去千分位 → float → NaN 归零。"""
        col = self.schema.get(field)
        if not col or col not in self.df.columns:
            return pd.Series([0.0] * len(self.df), index=self.df.index, dtype=float)
        text = (self.df[col].astype(str)
                .str.replace(",", "", regex=False)
                .str.replace("，", "", regex=False)
                .str.strip())
        return pd.to_numeric(text, errors="coerce").fillna(0.0).astype(float)

    def dates(self, field: str = "date") -> pd.Series:
        col = self.schema.get(field)
        if not col or col not in self.df.columns:
            return pd.Series(pd.NaT, index=self.df.index)
        return parse_dates(self.df[col])

    # ── 凭证级 ──
    def vouchers(self) -> pd.DataFrame:
        """按凭证号聚合：行数、借贷合计、科目集合、首行摘要。

        列名用 canonical（凭证号/借方合计/…），不带内部下划线。
        """
        v_key = self.keys("voucher_id")
        if not v_key.any():
            return pd.DataFrame(columns=["凭证号", "行数", "借方合计", "贷方合计",
                                         "科目", "摘要"])
        frame = pd.DataFrame({
            "凭证号": v_key,
            "借方": self.money("debit").abs(),
            "贷方": self.money("credit").abs(),
            "科目": self.keys("subject_l1"),
            "摘要": self.keys("summary"),
        })
        grp = frame.groupby("凭证号", sort=False)
        out = pd.DataFrame({
            "行数": grp.size(),
            "借方合计": grp["借方"].sum().round(2),
            "贷方合计": grp["贷方"].sum().round(2),
            "科目": grp["科目"].agg(lambda s: "、".join(pd.unique(s[s != ""]))),
            "摘要": grp["摘要"].first(),
        }).reset_index()
        return out

    # ── 校验 ──
    def require(self, requires: Iterable[str]) -> "Journal":
        """缺必需字段就抛 ValueError（文案直接给用户看）。"""
        msg = schema_mod.describe_missing(requires, self.schema.mapping, self.columns)
        if msg:
            raise ValueError(msg)
        return self

    # ── 写回 ──
    def write_back(self, extra: Optional[Dict[str, Any]] = None) -> pd.DataFrame:
        """原表 + 追加列（原列、原序一个不动；折算列会被丢掉）。"""
        out = self.df.copy()
        drop = [c for c in (DERIVED_DEBIT, DERIVED_CREDIT) if c in out.columns]
        if drop:
            out = out.drop(columns=drop)
        for name, value in (extra or {}).items():
            if isinstance(value, pd.Series):
                out[name] = value.reset_index(drop=True).values
            elif isinstance(value, (list, tuple)) and len(value) == len(out):
                out[name] = list(value)
            else:
                out[name] = value
        return out


# ============================================================================
# 读
# ============================================================================

def read(source: Source, *, filename: str = "", requires: Iterable[str] = (),
         derive: bool = True, sheet: Optional[str] = None,
         header_row: Optional[int] = None, header_rows: int = 1,
         auto_header: bool = True, words: Optional[Iterable[str]] = None,
         **kwargs: Any) -> Journal:
    """读序时账 → Journal。

    **表头不一定在第一行**（导出时常有标题行、期间行、空行）：默认按
    `journal_io.header` 的算法在前 30 行里找表头，与银行流水共用同一套算法，
    只是词表换成字段别名（`schema.HEADER_WORDS`）。没把握就退回第 0 行，
    `schema.header_confident=False` 交给上层提示人工确认——猜错一行整本账列
    全错位，比认不出来更糟。

    Args:
        source: 路径 / bytes / 文件对象
        filename: source 没有 .name 时用来判断后缀
        requires: 必需字段（canonical），缺了直接抛错
        derive: 源表只有「金额 + 借贷方向」时，是否自动折算成借/贷两列
        sheet: 读哪张 sheet（不给就第一张）
        header_row: 表头所在行（0 基）。给了就不探测（页面确认过的行）
        header_rows: 表头占几行（双层表头给 2）
        auto_header: 没给 `header_row` 时是否自动找表头
        words: 表头词表，默认字段别名；测试可以给一份小的
        **kwargs: 透传 `read_frame_meta`（sheet_name 等）

    Returns:
        Journal；`j.schema.mapping` 是 canonical → 列名
    """
    df, engine, meta = read_frame_meta(
        source, filename, sheet=sheet, header_row=header_row,
        header_rows=header_rows, auto_header=auto_header,
        words=list(words) if words is not None else schema_mod.HEADER_WORDS,
        **kwargs)
    src = str(source) if isinstance(source, (str, Path)) else (filename or "")
    schema = schema_mod.build_schema(
        df, engine=engine, source=src, sheet=meta.sheet,
        header_row=meta.header_row, header_rows=meta.header_rows,
        header_confident=meta.confident)

    if derive:
        df, schema = _derive_debit_credit(df, schema)

    journal = Journal(df, schema, source=src)
    if requires:
        journal.require(requires)
    return journal


def _derive_debit_credit(df: pd.DataFrame, schema: schema_mod.JournalSchema
                         ) -> tuple[pd.DataFrame, schema_mod.JournalSchema]:
    """只有「金额 + 借贷方向」时折算成借/贷两列。

    触发条件**很严**：借、贷两列都认不出来，且金额列和方向列都认得出来。
    只要表里已有借方或贷方列就不动 —— 宁可让上游按老路走，也不猜。
    """
    if schema.has("debit") or schema.has("credit"):
        return df, schema
    if not (schema.has("amount") and schema.has("dc_flag")):
        return df, schema

    amount = pd.to_numeric(
        df[schema.get("amount")].astype(str)
        .str.replace(",", "", regex=False).str.strip(),
        errors="coerce").fillna(0.0).abs()

    flag = df[schema.get("dc_flag")].astype(str).str.strip()
    is_debit = flag.str.startswith(("借", "D", "d"))
    is_credit = flag.str.startswith(("贷", "C", "c"))
    if not (is_debit.any() or is_credit.any()):
        return df, schema

    out = df.copy()
    out[DERIVED_DEBIT] = amount.where(is_debit, 0.0)
    out[DERIVED_CREDIT] = amount.where(is_credit, 0.0)
    schema.mapping["debit"] = DERIVED_DEBIT
    schema.mapping["credit"] = DERIVED_CREDIT
    schema.derived = (DERIVED_DEBIT, DERIVED_CREDIT)
    return out, schema
