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

import journal_io

# 优先级排序：高在前
_WEIGHT = {"高": 0, "中": 1, "低": 2}


def marks(leads_doc: Dict[str, Any], keys: Iterable[Any],
          subjects: Optional[Iterable[Any]] = None) -> Dict[str, pd.Series]:
    """按凭证号（和可选的科目列）算出四列标记，与传入序列等长、同序。

    线索带「限定科目」时只标这些科目的行：这类线索说的是"某个科目跑到别组去了"，
    问题在那个科目，不在整张凭证。不给 `subjects` 就退回"按凭证标全部行"。

    **未达重要性水平的线索不标行**：它们在报告里只出现在折叠区，标到明细上会让
    "是否异常 = 是"的行数与正文对不上。折叠区给凭证号，够回原账去查。

    纯函数：不碰磁盘、不认识 Journal，测试可以直接喂一串凭证号。
    """
    aim: Dict[str, set] = {}
    for item in leads_doc.get("leads") or []:
        names = item.get("限定科目") or []
        if names:
            for vid in item["凭证"]:
                aim.setdefault(str(vid).strip(), set()).update(
                    str(x).strip() for x in names)
    book: Dict[str, Dict[str, Any]] = {}
    for item in leads_doc.get("leads") or []:
        if item.get("未达重要性水平"):
            continue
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
    subj_series = (pd.Series([str(x).strip() for x in subjects])
                   if subjects is not None else None)

    def passes(vid: str, index: int) -> bool:
        if vid not in book:
            return False
        names = aim.get(vid)
        if not names or subj_series is None:
            return True
        return str(subj_series.iat[index]) in names

    def per_row(vid_of, keep) -> list:
        return [keep(vid, i) for i, vid in enumerate(series)]

    hit = per_row(series, passes)
    idx = series.index
    return {
        "是否异常": pd.Series(["是" if flag else "" for flag in hit], index=idx),
        "异常原因": pd.Series(["；".join(book[v]["kinds"]) if flag else ""
                               for v, flag in zip(series, hit)], index=idx),
        "最高优先级": pd.Series([book[v]["priority"] if flag else ""
                                for v, flag in zip(series, hit)], index=idx),
        "白名单放行": pd.Series([white.get(v, "") for v in series], index=idx),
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
    subjects = None
    for field in ("subject_l1", "subject"):
        col = mapping.get(field)
        if col and col in journal.typed.columns:
            subjects = journal.typed[col]
            break
    extra: Dict[str, Any] = dict(marks(leads_doc, keys, subjects))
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


# 报告里那张「异常线索」表的列。名字是通用的（不跟原账的列名走），因为这张表要
# 直接给人读：原账叫「凭证字号」还是「凭证编号」，在这里统一成「凭证号」。
TABLE_COLUMNS = ["制单日期", "凭证号", "摘要", "会计科目",
                 "借方金额", "贷方金额", "业务活动", "异常原因"]


def leads_table(journal, leads_doc: Dict[str, Any],
                biz: Optional[Dict[str, Any]] = None) -> pd.DataFrame:
    """被标了「是」的分录行，报告直接渲染成一张表（前 200 行）+ 导出用全量。

    与 `build` 的区别：`build` 是**原账**加了标记列，行数不变、列序不变，用来动手；
    这里是**只取问题行**，列是挑出来的九列，用来读。报告以前把线索拆成五块、每块
    只说"几条"，读者得自己在 Excel 里拼；一张表把"哪张凭证、哪个科目、什么原因"
    放在同一行，不用来回对。
    """
    mapping = journal.schema.legacy()
    src = journal.typed
    v_col = mapping.get("voucher_no") or ""
    if not v_col or v_col not in src.columns:
        raise ValueError(f"序时账里找不到凭证号列：{v_col}")

    # 带上科目列：带「限定科目」的线索只标主角科目的行。一张 85 行的分摊凭证，
    # 标整张就是 85 行噪声，而要看的只是"长期应付款"那一行。
    s_col = mapping.get("subject") or ""
    flags = marks(leads_doc, src[v_col],
                  src[s_col] if s_col and s_col in src.columns else None)
    keep = (flags["是否异常"] == "是").to_numpy()
    if not keep.any():
        return pd.DataFrame(columns=TABLE_COLUMNS)

    def column(key: str) -> pd.Series:
        name = mapping.get(key)
        if name and name in src.columns:
            return src[name].reset_index(drop=True)
        return pd.Series([""] * len(src))

    total = len(src)
    vids = src[v_col].astype(str).str.strip().reset_index(drop=True)

    # 日期能解析就写成 2025-01-31，解析不了原样留着（有的账这里是文本期间）。
    # 用 journal_io 的解析器而不是裸 to_datetime：有的账把日期存成 Excel 序列号，
    # 裸解析会得到 1970-01-01，表里就会出现"45114"和"2023-07-07"混排。
    dates = journal_io.parse_dates(column("date"))
    day_text = dates.dt.strftime("%Y-%m-%d")
    day_text = day_text.where(dates.notna(), column("date").astype(str).str.strip())

    def text(key: str) -> pd.Series:
        return column(key).astype(str).str.strip().where(lambda s: s != "nan", "")

    book = {str(key).strip(): value for key, value in (biz or {}).items()}

    out = pd.DataFrame({
        "制单日期": day_text,
        "凭证号": vids,
        "摘要": text("summary"),
        # 只留一列科目：`subject` 与 `subject_name` 在多数账里指向同一列
        # （都映射到「科目名称」），并排摆两列一模一样的内容，读者第一反应是"列错了"
        "会计科目": text("subject"),
        "借方金额": pd.to_numeric(column("debit"), errors="coerce").fillna(0.0).round(2),
        "贷方金额": pd.to_numeric(column("credit"), errors="coerce").fillna(0.0).round(2),
        "业务活动": [str((book.get(vid) or ("", ""))[0]) for vid in vids],
        "异常原因": flags["异常原因"].to_numpy(),
    })
    if len(out) != total:          # 理论上等长；不等长宁可报错，也不要错位交付
        raise ValueError(f"标记行数 {len(out)} 与原账 {total} 行不一致")

    return out[keep].reset_index(drop=True)
