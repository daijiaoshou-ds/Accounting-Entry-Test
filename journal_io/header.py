# -*- coding: utf-8 -*-
"""表头行探测：真实导出的表，表头常常不在第一行。

银行流水尤其明显：第 1 行是「中国建设银行账户交易明细」，第 2 行是「账号：…
户名：… 期间：…」，第 3 行空，第 5 行才是真正的列名。按 `header=0` 读，
列名会变成标题文字和 `Unnamed: 3`，认列全失败——而且不报错，只是什么都认不到。

表头上方那段账户信息常带合并单元格和冒号键值，真正的表头一般只有一行、也
不会有合并单元格。所以打分时对「冒号成串」的行罚分：标题行、键值行都别来
抢表头的位置。双层表头（如「发生额/元」下再分「借方 / 贷方」）只有在紧邻
下一行**整行都是表头词、没有任何数据格子、且比主表头更细**时才合并，
见 `detect_header_block`；拿不准仍然只认一行，不猜。

做法：只看前几十行，给每行打分。

    表头词命中数   这一行有多少格子里出现已知的列名（交易日期 / 摘要 / 金额…）
    列数           非空格子数（表头通常一行铺满）
    下一行像数据   紧接着的 1~3 行里，数字/日期格子的比例

标题行通常只有一两个非空格（还常是一个长句子），得分很低；表头行既有词、
又铺满、下面一行还是数据。拿不准时返回 `confident=False`，交给人工确认，
**不猜**——猜错一行，整份表的列全错位，比不认出来更糟。
"""

from __future__ import annotations

import re
from typing import Any, Iterable, List, Sequence, Tuple

# 往下看多少行找表头。真实流水最多见过第 8 行才出现列名；30 行足够，再多
# 只会把"数据区前几行"也算进来，白白多花时间。
SCAN_ROWS = 30

# 数据格子的样子：金额（含千分位/负号/括号）、日期（多种写法）、纯数字
_MONEY = re.compile(r"^[（(]?-?[¥￥$]?\d[\d,，.]*[)）]?$")
_DATE = re.compile(r"^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{8}|\d{1,2}:\d{2}(:\d{2})?)([ T].*)?$")


def _text(value: Any) -> str:
    if value is None:
        return ""
    text = str(value).strip()
    return "" if text.lower() in ("nan", "none") else text


def _cells(row: Sequence[Any]) -> List[str]:
    return [text for text in (_text(value) for value in row) if text]


def _is_data(text: str) -> bool:
    return bool(_MONEY.match(text) or _DATE.match(text))


def _score(row: Sequence[Any], after: Sequence[Sequence[Any]],
           words: Iterable[str]) -> int:
    """一行像不像表头。分三块加总，权重靠"命中词"，因为它最不容易骗人。"""
    cells = _cells(row)
    filled = len(cells)
    if filled < 3:
        # 标题行、空行、只有一个合并格的大标题
        return -1

    lowered = [cell.lower() for cell in cells]
    hits = 0
    for cell in lowered:
        if any(word and word in cell for word in words):
            hits += 1

    # 中文表头格子一般 2~8 个字；一整行长句子多半是标题或说明
    long_cells = sum(1 for cell in cells if len(cell) > 30)
    penalty = 6 if long_cells else 0

    # 银行流水的表头上方常有一段账户信息（户名：… 账号：… 开户行：…），
    # 合并单元格、冒号成串。表头列名不会带冒号——键值行不是表头。
    keyed = sum(1 for cell in cells if "：" in cell or ":" in cell)
    if keyed >= 2:
        penalty += 6 * keyed

    data_cells = 0
    total = 0
    for line in after:
        for cell in _cells(line):
            total += 1
            if _is_data(cell):
                data_cells += 1
    data_ratio = (data_cells / total) if total else 0.0

    return hits * 10 + min(filled, 8) + int(round(data_ratio * 8)) - penalty


def _is_subheader(row: Sequence[Any], parent: Sequence[Any],
                  words: Sequence[str]) -> bool:
    """紧邻主表头的下一行是不是双层表头的第二层。

    真实的反例是主表头下面直接来数据：即使某条流水没有日期/金额、全是中文，
    也不可能「每个非空格子都恰好是表头词」。只认这种强信号，避免把一条稀疏
    的中文数据行吞进表头——那会让整块数据错位还看不出来。
    """
    cells: List[Tuple[int, str]] = []
    for index, value in enumerate(row or []):
        text = _text(value).strip()
        if text:
            cells.append((index, text))
    # 子表头至少有两格（如「借方 / 贷方」）；单格附注不是列名
    if len(cells) < 2:
        return False
    parent_cells = _cells(parent)
    if not parent_cells or len(cells) > len(parent_cells):
        return False
    refined = False
    for index, text in cells:
        if len(text) > 30 or _is_data(text):
            return False
        lowered = text.lower()
        if not any(word and word in lowered for word in words):
            return False
        above = _text(parent[index]).strip() if index < len(parent or []) else ""
        if not above or above != text:
            refined = True
    return refined


def detect_header_block(rows: Sequence[Sequence[Any]],
                        words: Iterable[str]) -> Tuple[int, int, bool]:
    """在前 `SCAN_ROWS` 行里找表头块。返回 `(起始行号, 表头占几行, 是否有把握)`。

    有把握的门槛：至少有 2 个格子命中表头词，且这一行铺开（≥3 格）。
    都不满足时返回 0（沿用 pandas 默认），并标 `False` 让调用方去问人。
    主表头下一行若整行都只是更细的列名（典型：合计列下再分借贷），返回
    `header_rows=2`，读表时必须把这两行一起当表头，不能把第二行吞进数据。
    """
    words = [str(word).lower() for word in words if str(word or "").strip()]
    best_row = 0
    best_score = -1
    for index, row in enumerate(rows[:SCAN_ROWS]):
        score = _score(row, rows[index + 1:index + 4], words)
        if score > best_score:
            best_score = score
            best_row = index

    if best_score < 25:          # 2 个命中词 + 铺开一点才够
        return 0, 1, False
    header_rows = 1
    if best_row + 1 < len(rows) and _is_subheader(
            rows[best_row + 1], rows[best_row], words):
        header_rows = 2
    return best_row, header_rows, True


def detect_header_row(rows: Sequence[Sequence[Any]],
                      words: Iterable[str]) -> Tuple[int, bool]:
    """兼容旧调用：只要 `(起始行号, 是否有把握)`；双层表头用 `detect_header_block`。"""
    index, _header_rows, confident = detect_header_block(rows, words)
    return index, confident


JOURNAL_WORDS: Tuple[str, ...] = (
    "凭证编号", "凭证号", "记账日期", "制单日期", "日期", "会计期间", "月份",
    "一级科目", "总账科目", "科目编码", "科目名称", "明细科目", "摘要",
    "借方", "贷方", "金额", "币种", "部门", "职员", "客户", "供应商", "项目",
    "制单人", "审核人", "记账人", "voucher", "date", "subject", "debit",
    "credit", "amount", "summary",
)

BANK_WORDS: Tuple[str, ...] = (
    "交易日期", "交易日", "交易时间", "记账日期", "入账日期", "起息日", "日期",
    "交易方", "对方户名", "对方名称", "对方账户", "收付方", "户名", "名称",
    "收入", "支出", "借方", "贷方", "发生额", "金额", "余额", "币种",
    "摘要", "用途", "备注", "流水号", "交易流水", "交易编号", "账号", "账户",
    "卡号", "开户行", "交易类型", "业务名称",
    "date", "time", "amount", "balance", "summary", "account", "serial",
)
