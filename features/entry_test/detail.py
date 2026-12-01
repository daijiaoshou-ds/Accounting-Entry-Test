# -*- coding: utf-8 -*-
"""交付物里的 Excel：**原序时账 + 异常标记列**。

不是"报告的附件"。报告是给人读的（一屏一件事，图、结论、总览），而审计员真正要
动手的那一步在账上：把这一行拎出来看凭证、看合同、看期后。所以这里的形状跟清洗
一致——**用户传进来什么列，就还他什么列**，只在末尾加几列标记，原列原序一个不动。

加六列：

    业务活动    上游清洗判的业务桶（采购 / 销售 / 费用…），未分类为空
    业务群      供应链 / 销售 / 费用 / 筹资，不属于任何群为空
    是否异常    是 / 空
    异常原因    命中的线索，「类型（主体）」多条用「；」连
                （科目与业务活动不匹配（供应链·发出商品）；跨期冲销）
    最高优先级  高 / 中 / 低
    白名单放行  被白名单放过的，写原因（资金内部往来）；正常行为空

为什么补前两列：报告的画像与线索全部按「业务活动 / 业务群」说话，而明细里原先只有
凭证号和科目——读者看到「供应链 · 应付票据」，在 Excel 里既筛不到「供应链」，也看不出
这张凭证算哪个活动，只能凭凭证号一条条对。补上这两列，报告里每个口径都能在明细里
复现一次（筛「业务群 = 供应链」就是报告 3.2 的那个群）。

为什么不做成"线索清单 / 涉及凭证 / 完整性 / 业务活动 / 本福特"六张表：那五张里
有四张跟报告说的是同一件事，等于把同一批结论印两遍；而"一条线索一行"的表又跟账
对不上——审计员找不到它落在第几行。按行标记之后，筛选「是否异常 = 是」就是全部
问题凭证，回原账对号入座，不用在两张表之间来回跳。

代价说明白：一条线索的统计证据（中位数多少倍、占该活动几成）不在这一列里，它在
报告那一层的总览里。这里只回答"哪几行要看"，不回答"为什么"——理由塞进单元格会
变成一句话都读不完的长文本，而且同一张凭证的每一行都要重复一遍。
"""

from __future__ import annotations

from typing import Any, Dict, Iterable, List, Optional

import pandas as pd

# 优先级排序：高在前
_WEIGHT = {"高": 0, "中": 1, "低": 2}


def marks(leads_doc: Dict[str, Any], keys: Iterable[Any]) -> Dict[str, pd.Series]:
    """按凭证号算出四列标记（与传入的凭证号序列等长、同序）。

    纯函数：不碰磁盘、不认识 Journal，测试可以直接喂一串凭证号。
    """
    book: Dict[str, Dict[str, Any]] = {}
    for item in leads_doc.get("leads") or []:
        kind = str(item["类型"])
        for vid in item["凭证"]:
            key, owner = str(vid).strip(), str(item.get("主体") or "").strip()
            slot = book.setdefault(key, {"kinds": [], "priority": "低"})
            # 写「类型（主体）」：只写类型的话，报告里说「科目与业务活动不匹配 6 条」，
            # Excel 里 106 行都叫同一个名字，读者没法知道哪一行属于哪一条。
            # 主体本身就是凭证号时（现金收付、跨期冲销）没有额外信息，不重复抄。
            label = kind if owner == key or not owner else f"{kind}（{owner}）"
            if label not in slot["kinds"]:
                slot["kinds"].append(label)
            if _WEIGHT.get(item["优先级"], 3) < _WEIGHT.get(slot["priority"], 3):
                slot["priority"] = item["优先级"]

    white = {str(row.get("凭证号", "")).strip(): str(row.get("放行原因", ""))
             for row in (leads_doc.get("whitewash") or {}).get("vouchers") or []}

    series = pd.Series([str(key).strip() for key in keys])

    def kinds_of(vid: str) -> str:
        slot = book.get(vid)
        return "；".join(slot["kinds"]) if slot else ""

    return {
        "是否异常": series.map(lambda vid: "是" if vid in book else ""),
        "异常原因": series.map(kinds_of),
        "最高优先级": series.map(lambda vid: book[vid]["priority"] if vid in book else ""),
        "白名单放行": series.map(lambda vid: white.get(vid, "")),
    }


def build(journal, leads_doc: Dict[str, Any],
          biz: Optional[Dict[str, Any]] = None) -> Dict[str, pd.DataFrame]:
    """一张表：原序时账 + 六列。

    用 `journal.write_back` 而不是自己 copy：它认得哪些列是读表时算出来的中间列
    （折算的借方/贷方），交付物里不该出现。

    `biz` 是 `{凭证号: (业务活动, 业务群)}`；不给就不加那两列（测试与老任务仍能跑）。
    """
    mapping = journal.schema.legacy()
    v_col = mapping.get("voucher_no")
    if not v_col or v_col not in journal.typed.columns:
        raise ValueError(f"序时账里找不到凭证号列：{v_col}")

    keys = journal.typed[v_col]
    extra: Dict[str, Any] = dict(marks(leads_doc, keys))
    if biz:
        book = {str(key).strip(): value for key, value in biz.items()}
        series = pd.Series([str(key).strip() for key in keys])

        def pick(vid: str, index: int) -> str:
            value = book.get(vid)
            return str(value[index]) if value else ""

        # 放在标记列之前：先"这张凭证是什么业务"，再"它有没有问题"，读起来是因果顺序
        extra = {"业务活动": series.map(lambda vid: pick(vid, 0)),
                 "业务群": series.map(lambda vid: pick(vid, 1)), **extra}

    frame = journal.write_back(extra)
    return {"序时账": frame}
