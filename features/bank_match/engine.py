# -*- coding: utf-8 -*-
"""银行流水匹配的边界层：标准资料 ↔ 算法标准列，外加账户配对、结果收集与复核候选。

`matcher/` 只认识标准列和已解析的日期；它不读 Excel、不猜表头、不做账户配对。
本模块承担四件事：

    ① 列适配   journal_io 认出的序时账 / 合并流水 → matcher 固定列名。
    ② 配对    合并流水的一个账号单元 ↔ 一个「银行存款-XX」明细科目：
              人工指定 / 账号台账 / 账号与科目名自动打分 / 文件名 / 消去法；
              配不上的不猜，作为未配对流水报出来。
    ③ 收结果  matcher 的领域对象 → matches / unmatched_* / gl 四张行表。
    ④ 复核候选 未匹配流水在「同科目 + 同月 + 同方向」的剩余账里按可信度取前三。

行号口径：`JournalEntry.idx` 是对方科目分析后条目表里的唯一序号（拆分行各有一个，
被拆父行整体另用互不冲突的负数序号）；`JournalEntry.source_idx` 才指向变形前的
原始银行行。`BankEntry.idx` 是合并流水的全局 `_idx`，`_file/_row` 记回来源文件与
文件内位置。下游复核 / 导出只认这些整数 idx。
"""

from __future__ import annotations

import re
from itertools import zip_longest
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import pandas as pd

import journal_io
from features.bank_match.matcher.core.amount_alignment import align_bank_amounts
from features.bank_match.matcher.core.matcher import ReconciliationEngine

# 序时账至少要有：日期（月份分块）、科目（分户与方向）、借贷。凭证号用于对方科目
# 分析；摘要与客商缺失不拦——前者只影响聚合层级，后者只影响相似度排序。
REQUIRES = ("voucher_id", "date", "subject_l1", "debit", "credit")

# 银行流水：与 `journal_io.BANK_REQUIRED` 同一份口径
BANK_REQUIRES = journal_io.BANK_REQUIRED

# `journal_frame` 直接产出 matcher 的固定序时账列名。

# 合并流水的规范列名 → matcher 的固定流水列名；只在送进引擎前改这一处。
BANK_MAP: Dict[str, str] = {
    "tx_date": "date",
    "counter_party": "party",
    "income": "income",
    "expense": "expense",
    "abstract": "summary",
    "serial_no": "serial",
}

# 银行简称 → 全称。自动配对靠账户名与文件名，简称对换是这一层最容易漏的写法
BANK_ALIASES: Dict[str, str] = {
    "建行": "建设银行", "招行": "招商银行", "工行": "工商银行",
    "农行": "农业银行", "中行": "中国银行", "交行": "交通银行",
    "浦发": "浦东发展银行", "中信": "中信银行", "光大": "光大银行",
    "民生": "民生银行", "兴业": "兴业银行", "广发": "广发银行",
    "平安": "平安银行", "邮储": "邮政储蓄银行", "华夏": "华夏银行",
}

# 一个明细科目最多配 3 个候选：再多，人/模型也是按金额和交易方的前三名在看
MAX_CANDIDATES = 3


# ============================================================================
# 认列：两份表 → 引擎能吃的列
# ============================================================================

def _party_column(journal) -> pd.Series:
    """把「客户 / 供应商 / 对方科目」合成一列客商。

    真账里客商不一定叫「客商」：往来账有客户、采购有供应商、凭证行可能有对方
    科目名称。取第一个有值的，都没有就空串——引擎只把它当相似度信号。
    """
    party = pd.Series([""] * len(journal), index=journal.df.index, dtype=object)
    for key in ("customer", "supplier", "counterparty"):
        if not journal.schema.has(key):
            continue
        values = journal.keys(key)
        blank = party.astype(str).str.strip() == ""
        party = party.mask(blank, values)
    return party


def journal_frame(journal) -> pd.DataFrame:
    """序时账 → matcher 固定列名（index 保持原表行号）。

    本币 `debit / credit` 原值传入；可选的原币字段只在账表里真有这一列时才带上，
    这样对齐层能区分「只有本币」「单列原币」「借贷双列原币」三种结构，而不是把
    缺失列补零后误当成某种原币结构。
    """
    frame = pd.DataFrame(index=journal.df.index)
    frame["entry_date"] = journal.dates("date")
    frame["voucher_no"] = journal.keys("voucher_id")
    frame["abstract"] = journal.keys("summary")
    frame["level1_account"] = journal.keys("subject_l1")
    frame["detail_account"] = journal.keys("subject_l2")
    frame["debit"] = journal.money("debit")
    frame["credit"] = journal.money("credit")
    frame["customer_name"] = _party_column(journal)
    if journal.schema.has("currency"):
        frame["currency"] = journal.keys("currency")
    for key in ("amount_orig", "debit_orig", "credit_orig"):
        if journal.schema.has(key):
            frame[key] = journal.money(key)
    return frame


def amount_alignment_stats(journal_frame_: pd.DataFrame) -> Dict[str, Any]:
    """只读预览原始银行行的对齐统计（read 阶段报口径 / 异常，不参与匹配）。"""
    _, stats = align_bank_amounts(journal_frame_)
    return stats


def bank_accounts(journal_frame_: pd.DataFrame) -> List[str]:
    """序时账里的「银行存款」明细科目（引擎按它分账）。

    `明细科目` 为空时引擎用「未分类」；这里必须用同一个名字，否则
    `match_account(…)` 找不到这一组，结果会静默是空的。
    """
    mask = journal_frame_["level1_account"].astype(str).str.contains("银行存款", na=False)
    names = (journal_frame_.loc[mask, "detail_account"]
             .astype(str).str.strip().replace("", "未分类"))
    seen: List[str] = []
    for name in names:
        if name and name not in seen:
            seen.append(name)
    return seen


def read_bank_file(bank: journal_io.Bank, ordinal: int) -> pd.DataFrame:
    """一份流水 → 规范列（`_file/_row` 记回来路，`_idx` 后面统一编号）。"""
    positions = []
    for position, _label in enumerate(bank.df.index):
        positions.append(position)
    return pd.DataFrame({
        "_file": ordinal,
        "_row": positions,
        "date": bank.dates("tx_date"),
        "party": bank.keys("counterparty"),
        "income": bank.money("income"),
        "expense": bank.money("expense"),
        "summary": bank.keys("summary"),
        "serial": bank.keys("serial_no"),
        "account": bank.keys("account"),
    })


def build_bank_table(banks: Sequence[Tuple[str, journal_io.Bank]]) -> pd.DataFrame:
    """多份流水合并成一张规范表，`_idx` 全局唯一。

    引擎用「传进去那张表的 index」当 `BankEntry.idx`。多份文件各自从 0 开始，
    不重编号就会撞：第一份的第 3 行和第二份的第 3 行变成同一笔。
    """
    frames = [read_bank_file(bank, ordinal) for ordinal, (_name, bank) in enumerate(banks)]
    if not frames:
        return pd.DataFrame(columns=["_idx", "_file", "_row", "date", "party",
                                     "income", "expense", "summary", "serial", "account"])
    table = pd.concat(frames, ignore_index=True)
    table.insert(0, "_idx", range(len(table)))
    return table


# ============================================================================
# 配对：明细科目 ↔ 流水
# ============================================================================

_FW_DIGITS = str.maketrans("０１２３４５６７８９", "0123456789")


def _digits(text: str) -> str:
    r"""只留数字，全角先折半。

    科目名里的账号常被分隔符拆开（「招商银行深圳龙岗支行 75591 85931 10503」，
    有的还带括号、连字符），按 `\d+` 逐段比会切成三段，和流水里的
    「755918593110503」一段永远没有交集——等于账号这条最强的线索形同虚设。
    """
    return re.sub(r"\D", "", str(text or "").translate(_FW_DIGITS))


def _score(account: str, hint: str) -> int:
    """账户名与文件名/账户列的相似度。数字命中权重最高（账号尾号）。"""
    a, h = str(account or ""), str(hint or "")
    if not a or not h:
        return 0
    score = 0
    # 整串账号互相包含就是同一个账号：先把分隔符抹掉再比，比分词可靠。
    da, dh = _digits(a), _digits(h)
    if len(da) >= 6 and len(dh) >= 6:
        if da in dh or dh in da:
            score += 400 + min(len(da), len(dh))
        elif da[-6:] == dh[-6:]:
            # 有的科目只写尾号（「…支行10503」），也认，但比整串弱一档
            score += 120
    common = set(re.findall(r"\d+", a)) & set(re.findall(r"\d+", h))
    score += 100 * len(common)
    for word_a in re.findall(r"[\u4e00-\u9fa5]+", a):
        for word_h in re.findall(r"[\u4e00-\u9fa5]+", h):
            if word_a == word_h:
                score += 60
            elif word_a in word_h or word_h in word_a:
                score += 50
            elif len(word_a) >= 2 and len(word_h) >= 2 and (
                    word_a[:2] == word_h[:2] or word_a[-2:] == word_h[-2:]):
                score += 30
    for short, full in BANK_ALIASES.items():
        if short in a and (full in h or short in h):
            score += 70
        if short in h and (full in a or short in a):
            score += 70
    return score


def _units(bank_table: pd.DataFrame,
           banks: Sequence[Tuple[str, journal_io.Bank]]) -> List[Dict[str, Any]]:
    """流水拆成"可分配单元"：**一个账号一个单元**，跨文件合并。

    按月传 12 份流水时，12 个文件里的同一个账号是同一个配对对象：分成 12 个
    单元会让台账学习次数、未配对计数、报错文案都变成 12 倍，而且第一个单元
    配完、后面的才靠台账认出——同一件事说三遍。

    老任务没有账号列（或只有部分行有）时才退回"整份文件一个单元"。
    """
    units: List[Dict[str, Any]] = []
    if "account" in bank_table.columns:
        values = bank_table["account"].fillna("").astype(str).str.strip()
    else:
        values = pd.Series([""] * len(bank_table), index=bank_table.index)

    if values.ne("").any():
        for value, group in bank_table.groupby(values, sort=False):
            account = str(value).strip()
            if not account:
                # 账号为空的老行按文件分开，别让不同来源互相"消去"
                for ordinal, part in group.groupby("_file", sort=False):
                    units.append({"file": int(ordinal),
                                  "filename": str(banks[int(ordinal)][0]),
                                  "files": [], "value": "",
                                  "idx": part["_idx"].tolist()})
                continue
            sources = (sorted({str(item) for item in group["_source"].tolist()})
                       if "_source" in group.columns else [])
            units.append({"file": int(group["_file"].iloc[0]),
                          "filename": sources[0] if sources else "",
                          "files": sources,
                          "value": account,
                          "idx": group["_idx"].tolist()})
        return units

    for ordinal, (name, bank) in enumerate(banks):
        part = bank_table[bank_table["_file"] == ordinal]
        if part.empty:
            continue
        units.append({"file": ordinal, "filename": name, "files": [name],
                      "value": "", "idx": part["_idx"].tolist()})
    return units


def pair_accounts(accounts: Sequence[str], bank_table: pd.DataFrame,
                  banks: Sequence[Tuple[str, journal_io.Bank]], *,
                  book: Any = None,
                  overrides: Optional[Dict[str, str]] = None,
                  learn: bool = True) -> Dict[str, Any]:
    """自动配对。返回 `{map, records, warnings, pending, tiers, ...}`。

    优先级（先强后弱）：

        ① 人工指定：`overrides[账号] = 明细科目`（页面选过 / `--pairing`）
        ② 账号台账：全局库里这个账号确认过科目（第一次配对时写进去的）
        ③ 账号数字 / 银行名与科目名对上，且最优唯一
        ④ 老数据没有账号列：文件名兜底（合并要求账号后基本用不到）
        ⑤ 只剩一份流水、一个科目没配上：消去法

    配不上的**不猜**：这些流水不进匹配，连同候选科目一起报出去。③ 配上的
    会写进台账（`auto`），下次同一个账号零打扰。
    """
    accounts = [str(account) for account in accounts]
    overrides = {str(key).strip(): str(value).strip()
                 for key, value in (overrides or {}).items()}
    assigned: Dict[str, List[int]] = {account: [] for account in accounts}
    sources: Dict[str, List[str]] = {account: [] for account in accounts}
    tiers = {"唯一": 0, "人工": 0, "台账": 0, "账号": 0, "文件名": 0}
    bad_overrides: List[str] = []
    units = _units(bank_table, banks)
    pending_units: List[Dict[str, Any]] = []
    pending: List[Dict[str, Any]] = []

    for unit in units:
        account = str(unit["value"] or "").strip()
        hint = account or unit["filename"]
        target, tier = "", ""

        if len(accounts) == 1:
            # 账上只有一个银行科目时，不管流水标的是哪个账户，都只能是它
            target, tier = accounts[0], "唯一"
        elif account and account in overrides:
            if overrides[account] in accounts:
                target, tier = overrides[account], "人工"
            else:
                bad_overrides.append(f"{account}→{overrides[account]}")
        elif account and book is not None:
            stored = str(book.subject_of(account) or "")
            if stored in accounts:
                target, tier = stored, "台账"

        scored: List[Tuple[int, str]] = []
        if not target and hint.strip():
            scored = sorted(((_score(name, hint), name) for name in accounts),
                            key=lambda item: (-item[0], item[1]))
            best = scored[0] if scored else (0, "")
            unique = (len(scored) == 1
                      or (len(scored) > 1 and scored[0][0] > scored[1][0]))
            if best[0] > 0 and unique:
                target, tier = best[1], ("账号" if account else "文件名")

        if target:
            assigned[target].extend(unit["idx"])
            label = f"账号 {account}" if account else f"文件「{unit['filename']}」"
            sources[target].append(f"{label}（{tier}）")
            tiers[tier] = tiers.get(tier, 0) + 1
            if learn and book is not None and account and tier in ("人工", "账号"):
                try:
                    book.remember(account, target,
                                  source="manual" if tier == "人工" else "auto")
                except Exception:      # 库写不进去不影响这次配对
                    pass
            continue

        pending_units.append(unit)
        pending.append({
            "file": int(unit["file"]),
            "filename": unit["filename"],
            "files": list(unit.get("files") or []),
            "account": account,
            "rows": len(unit["idx"]),
            "candidates": [name for score, name in scored[:3] if score > 0],
        })

    # 消去法：只剩一份流水和一个空科目，配上去没有歧义
    empty_accounts = [account for account in accounts if not assigned[account]]
    if len(pending_units) == 1 and len(empty_accounts) == 1 and not bad_overrides:
        only = empty_accounts[0]
        assigned[only].extend(pending_units[0]["idx"])
        sources[only].append(
            f"{pending_units[0]['filename']}（唯一未配对的流水与科目）")
        tiers["唯一"] += 1
        pending_units, pending = [], []

    warnings: List[str] = []
    if bad_overrides:
        head = "、".join(bad_overrides[:3])
        warnings.append(
            f"人工指定的科目不在序时账的银行明细科目里：{head}；这些流水仍按自动规则配。")
    # 科目多的时候别把 20 个名字全倒进一句报错：用户要的是"哪份流水没配上"和
    # "怎么改"，不是一份科目清单（真账 20 个银行户，报错能占满一屏）。
    shown = "、".join(accounts[:4]) + (f"…（共 {len(accounts)} 个）" if len(accounts) > 4 else "")
    if pending:
        wheres = "、".join(
            f"「{unit['account']}」" if unit["account"] else f"文件「{unit['filename']}」"
            for unit in pending[:4])
        more = f" 等 {len(pending)} 份" if len(pending) > 4 else ""
        warnings.append(
            f"流水{wheres}{more}配不到银行明细科目（科目：{shown}），这些流水没有参与匹配。"
            "在页面上把账号指到科目，或用 --option pairing='{\"账号\":\"科目\"}'。")
    if empty_accounts:
        # 一个科目一行会把日志/报告刷屏：15 个账户只传了 1 份流水时有 14 行。
        # 汇总成一条带前几个名字的提示，细节在配对表里逐科目都有。
        head = "、".join(empty_accounts[:5]) + ("…" if len(empty_accounts) > 5 else "")
        warnings.append(
            f"{len(empty_accounts)} 个科目没有对应流水（{head}）：这些科目的序时账全部记为"
            "未达（流水未提供）")

    records = [{
        "account": account,
        "bank_rows": len(assigned[account]),
        "sources": sources[account],
    } for account in accounts]
    unpaired_idx = [int(idx) for unit in pending_units for idx in unit["idx"]]
    return {"map": assigned, "records": records, "warnings": warnings,
            "pending": pending, "tiers": tiers,
            "bad_overrides": bad_overrides,
            "unpaired_idx": unpaired_idx,
            "unpaired_units": len(pending), "units": len(units)}


# ============================================================================
# 跑引擎
# ============================================================================

def _account_bank_frame(bank_table: pd.DataFrame, idxs: Iterable[int]) -> pd.DataFrame:
    """取某个科目的流水；**index 设成全局 idx**，引擎的 BankEntry.idx 才是全局的。"""
    wanted = set(int(i) for i in idxs)
    part = bank_table[bank_table["_idx"].isin(wanted)].copy()
    if part.empty:
        part = bank_table.iloc[0:0].copy()
    part.index = part["_idx"].astype(int)
    return part


def open_matcher(journal_frame_: pd.DataFrame, *, tol: float = 0.01,
                 date_window_days: int = 31) -> ReconciliationEngine:
    """建一个引擎，**一份序时账只喂一次**。

    `ReconciliationEngine` 在构造时完成对方科目分析和序时账清洗；之后
    `match_account(科目, 该科目流水)` 可反复调用，不会重做序时账这一段。
    """
    return ReconciliationEngine(
        journal_frame_, tol=tol, date_window_days=date_window_days
    )


def run_account(matcher: ReconciliationEngine, bank_table: pd.DataFrame,
                account: str, bank_idxs: Iterable[int]) -> Dict[str, Any]:
    """用指定明细科目的流水子集核对本科目，返回 id + 领域对象。

    块内没配上的流水由引擎放进 unmatched_bank；流水的「月份 × 方向」在序时账里
    根本没有对应块时引擎看不到它——这些由上层按「全部流水 − 已出现流水」补出。
    """
    sub = _account_bank_frame(bank_table, bank_idxs)
    engine_bank = sub.rename(
        columns={column: field for field, column in BANK_MAP.items()}
    )
    result = matcher.match_account(account, engine_bank)
    return {"account": account, "matches": list(result.matches),
            "unmatched_gl": list(result.unmatched_gl),
            "unmatched_bank": list(result.unmatched_bank),
            "bank_rows": int(len(sub))}


def collect(journal_frame_: pd.DataFrame, banks_results: List[Dict[str, Any]]
            ) -> Dict[str, pd.DataFrame]:
    """把各科目的结果收成四张表：匹配、未匹配序时账、未匹配流水、序时账明细。"""
    gl_rows: Dict[int, Dict[str, Any]] = {}
    bank_seen: set = set()
    match_rows: List[Dict[str, Any]] = []
    gl_unmatched: List[Dict[str, Any]] = []
    bank_unmatched: List[Dict[str, Any]] = []

    def _gl_row(entry, account: str) -> Dict[str, Any]:
        amount = float(getattr(entry, "amount", 0.0) or 0.0)
        parties = list(getattr(entry, "counterparties", None) or [])
        party = "、".join(p for p in parties if p) or str(
            getattr(entry, "customer_name", "") or "")
        row = {
            "idx": int(entry.idx),
            "account": account,
            "date": entry.entry_date,
            "voucher": str(entry.voucher_no or ""),
            "summary": str(entry.abstract or ""),
            "amount": abs(amount),
            "direction": "income" if amount > 0 else ("expense" if amount < 0 else ""),
            "party": party,
            "source_idx": int(getattr(entry, "source_idx", None)
                              if getattr(entry, "source_idx", None) is not None
                              else entry.idx),
            "currency": str(getattr(entry, "currency", "") or ""),
            "amount_basis": str(getattr(entry, "amount_basis", "") or ""),
        }
        gl_rows.setdefault(row["idx"], row)
        return row

    def _bank_row(entry, account: str) -> Dict[str, Any]:
        return {"idx": int(entry.idx), "account": account,
                "amount": abs(float(entry.amount or 0.0)),
                "direction": "income" if entry.is_income else "expense"}

    next_relation = 0
    for result in banks_results:
        account = result["account"]
        for group in result["matches"]:
            next_relation += 1
            for gl in group.gl:
                _gl_row(gl, account)
            bank_seen.update(int(row.idx) for row in group.bank)
            # 每一侧的明细只写一次。编号关联整组，两列同排只是并列展示。
            for gl, bank_entry in zip_longest(group.gl, group.bank):
                match_rows.append({
                    "account": account, "relation_id": f"R{next_relation}",
                    "gl_idx": gl.idx if gl is not None else None,
                    "bank_idx": bank_entry.idx if bank_entry is not None else None,
                    "method": group.method, "ambiguous": group.ambiguous,
                    "view": getattr(group, "view", ""),
                })
        for gl in result["unmatched_gl"]:
            _gl_row(gl, account)
            gl_unmatched.append({"account": account, "gl_idx": int(gl.idx)})
        for bank_entry in result["unmatched_bank"]:
            bank_seen.add(int(bank_entry.idx))
            bank_unmatched.append({"account": account, "bank_idx": int(bank_entry.idx),
                                   **_bank_row(bank_entry, account)})

    matches = pd.DataFrame(match_rows, columns=["account", "relation_id", "gl_idx",
                                                 "bank_idx", "method", "ambiguous", "view"])
    return {
        "matches": matches.astype({"gl_idx": "Int64", "bank_idx": "Int64"}),
        "unmatched_gl": pd.DataFrame(gl_unmatched, columns=["account", "gl_idx"]),
        "unmatched_bank": pd.DataFrame(bank_unmatched,
                                       columns=["account", "bank_idx", "amount", "direction"]),
        "gl": pd.DataFrame(list(gl_rows.values()),
                           columns=["idx", "account", "date", "voucher", "summary",
                                    "amount", "direction", "party", "source_idx",
                                    "currency", "amount_basis"]),
        "bank_seen": bank_seen,
    }


# ============================================================================
# 复核候选：同科目 + 同月 + 同方向，按金额差 / 日期 / 交易方排前三
# ============================================================================

def _text(value: Any) -> str:
    """单元格 → 字符串。parquet 读回来的空值是 pd.NA，`x or ""` 会直接抛。"""
    if value is None:
        return ""
    try:
        if pd.isna(value):
            return ""
    except (TypeError, ValueError):
        pass
    return str(value)


def _similarity(a: str, b: str) -> float:
    """公司名相似度：清洗后包含关系优先，其余按字符重合。"""
    left = re.sub(r"(有限公司|股份有限公司|公司|集团|科技|贸易|实业|发展)", "",
                  _text(a)).strip()
    right = re.sub(r"(有限公司|股份有限公司|公司|集团|科技|贸易|实业|发展)", "",
                   _text(b)).strip()
    if not left or not right:
        return 0.0
    if left == right:
        return 1.0
    if left in right or right in left:
        return 0.9
    common = len(set(left) & set(right))
    return round(common / max(len(set(left)), len(set(right))), 3)


def candidates_for(bank_row: Dict[str, Any], gl_pool: pd.DataFrame) -> List[Dict[str, Any]]:
    """一条未匹配流水的候选序时账（最多 3 条，按可信度从高到低）。"""
    if gl_pool.empty:
        return []
    bank_amount = float(bank_row.get("amount") or 0.0)
    bank_date = pd.Timestamp(bank_row.get("date"))
    bank_party = _text(bank_row.get("party"))
    out: List[Dict[str, Any]] = []
    for _, gl in gl_pool.iterrows():
        gl_amount = float(gl.get("amount") or 0.0)
        diff = abs(gl_amount - bank_amount)
        ratio = diff / max(bank_amount, 1.0)
        days = abs((bank_date - pd.Timestamp(gl.get("date"))).days)
        sim = _similarity(bank_party, gl.get("party"))
        # 金额差太大且交易方也不像：别拿它当候选，宁可直接判未达
        if ratio > 0.2 and diff > 100 and sim < 0.6:
            continue
        score = ratio * 100 + days * 0.2 + (1 - sim) * 15
        out.append({
            "gl_idx": int(gl["idx"]), "voucher": _text(gl.get("voucher")),
            "date": pd.Timestamp(gl.get("date")).date().isoformat(),
            "amount": round(gl_amount, 2), "party": _text(gl.get("party")),
            "summary": _text(gl.get("summary")),
            "diff": round(diff, 2), "days": int(days), "similarity": sim,
            "score": round(score, 2),
            "currency": _text(gl.get("currency")),
            "amount_basis": _text(gl.get("amount_basis")),
        })
    out.sort(key=lambda item: (item["score"], item["gl_idx"]))
    return out[:MAX_CANDIDATES]


def build_candidates(gl: pd.DataFrame, unmatched_gl: pd.DataFrame,
                     bank: pd.DataFrame, unmatched_bank: pd.DataFrame
                     ) -> Dict[str, List[Dict[str, Any]]]:
    """未匹配流水 → 候选序时账。key 是复核待办里的 `B<idx>`。

    只给**两边都有剩余、且同科目同月同方向**的情况：跨月/跨科目是"未达"的
    典型形态，让模型去猜跨月的配对只会把未达判成错配。
    """
    if unmatched_bank.empty or unmatched_gl.empty or gl.empty:
        return {}
    # bank 表里有原始「账户」列，unmatched_bank 里的 account 是**配对到的明细科目**：
    # 同名不同义，合并前先改名，别让 pandas 的 _x/_y 把口径混掉
    meta = (unmatched_bank[["bank_idx", "account", "direction"]]
            .rename(columns={"account": "matched_account"}))
    bank_table = bank.merge(meta, left_on="_idx", right_on="bank_idx", how="inner")
    bank_table["amount"] = (bank_table["income"].fillna(0)
                            + bank_table["expense"].fillna(0))
    bank_table["ym"] = pd.to_datetime(bank_table["date"]).dt.to_period("M")
    gl_table = gl.merge(unmatched_gl[["gl_idx"]].drop_duplicates(),
                        left_on="idx", right_on="gl_idx", how="inner")
    gl_table["ym"] = pd.to_datetime(gl_table["date"]).dt.to_period("M")

    # 先按（科目, 月, 方向）把剩下的账上记录分好组：几千条未匹配时，
    # 每条流水再全表过滤一遍就是平方级，页面会以为卡死
    pools: Dict[tuple, pd.DataFrame] = {
        key: group for key, group in gl_table.groupby(
            ["account", "ym", "direction"], sort=False)
    }

    out: Dict[str, List[Dict[str, Any]]] = {}
    for _, row in bank_table.iterrows():
        pool = pools.get((row["matched_account"], row["ym"], row["direction"]))
        if pool is None or pool.empty:
            continue
        found = candidates_for(row.to_dict(), pool)
        if found:
            out[f"B{int(row['bank_idx'])}"] = found
    return out
