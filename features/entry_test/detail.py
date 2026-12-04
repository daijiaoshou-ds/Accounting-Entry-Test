# -*- coding: utf-8 -*-
"""交付物里的 Excel：**原序时账 + 异常标记列**。

不是"报告的附件"。报告是给人读的（一屏一件事，图、结论、总览），而审计员真正要
动手的那一步在账上：把这一行拎出来看凭证、看合同、看期后。所以这里的形状跟清洗
一致——**用户传进来什么列，就还他什么列**，只在末尾加几列标记，原列原序一个不动。

加八列：

    业务活动          上游清洗判的业务桶（采购 / 销售 / 费用…），未分类为空
    业务群            供应链 / 销售 / 费用 / 筹资，不属于任何群为空
    是否异常          是 / 空
    异常原因          命中的线索，「类型（主体）」多条用「；」连
                      （科目与业务活动不匹配（供应链·发出商品）；跨期冲销）
    是否超过重要性水平 是 / 否（这张凭证上有任意一条达标的线索就算「是」）
    AI复核后修改       是 / 否 / 未复核 / 程序直出
                        （是=AI 判为误报；否=复核后保留；未复核=没交结论；
                        程序直出=金额 / 跨期 / 现金，不进 AI 队列）
    最终异常凭证       是 / 否（超过重要性水平，且 AI 没拒）
    白名单放行        被白名单放过的，写原因（资金内部往来）；正常行为空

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


def marks(leads_doc: Dict[str, Any], keys: Iterable[Any],
          subjects: Optional[Iterable[Any]] = None,
          whole_voucher: bool = False) -> Dict[str, pd.Series]:
    """按凭证号（和可选的科目列）算出六列标记，与传入序列等长、同序。

    线索带「限定科目」时只标这些科目的行：这类线索说的是"某个科目跑到别组去了"，
    问题在那个科目，不在整张凭证。不给 `subjects` 就退回"按凭证标全部行"。

    `whole_voucher=True` 时忽略「限定科目」，凭证里所有行都标成异常——报告那张
    表要的是**完整凭证**（借方在、贷方不在，读者看不出这笔业务是什么），哪一行是
    主角由「异常原因」里的科目名指认。

    **未达重要性水平的线索也标行**，只是「是否超过重要性水平」记「否」。报告把它们
    与正文放在同一张表里，靠这一列区分——不折叠、不删行，读者自己筛。

    三列状态都按**凭证**汇总：一张凭证上有多条线索时，任意一条达标就算「是」。
    读者筛这一列找的是"这张凭证要不要看"，不是逐行判断某一条线索。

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
        kind = str(item["类型"])
        # 没写「复核」= 没交结论（不是"复核后保留"）。程序直出的三类由
        # cards.apply 写成「程序直出」，所以这里能区分。
        status = str(item.get("复核") or "").strip() or "未复核"
        for vid in item["凭证"]:
            key, owner = str(vid).strip(), str(item.get("主体") or "").strip()
            slot = book.setdefault(key, {"kinds": [], "over": False,
                                         "final": False, "review": ""})
            # 写「类型（主体）」：只写类型的话，报告里说「科目与业务活动不匹配 6 条」，
            # Excel 里 106 行都叫同一个名字，读者没法知道哪一行属于哪一条。
            # 主体本身就是凭证号时（现金收付、跨期冲销）没有额外信息，不重复抄。
            label = kind if owner == key or not owner else f"{kind}（{owner}）"
            if label not in slot["kinds"]:
                slot["kinds"].append(label)
            # 「AI复核后修改」不能只有是/否：没交结论（未复核）和复核后保留是
            # 两件事。前者是"AI 没看过"，不能读成"AI 看过了、认为没问题"。
            if status == "误报":
                slot["review"] = "是"
            elif status in ("保留", "疑似"):
                if slot["review"] in ("", "未复核", "程序直出"):
                    slot["review"] = "否"
            elif status == "未复核":
                if slot["review"] in ("", "程序直出"):
                    slot["review"] = "未复核"
            elif status == "程序直出":
                if not slot["review"]:
                    slot["review"] = "程序直出"
            # 「是否超过重要性水平」只看金额，AI 改判不改变这个事实。
            if not item.get("未达重要性水平"):
                slot["over"] = True
                # 最终异常：至少一条线索超过重要性、且没被 AI 拒掉。程序直出 /
                # 未复核的线索 AI 没拒，按原判算；误报不参与最终异常。
                if status != "误报":
                    slot["final"] = True

    white = {str(row.get("凭证号", "")).strip(): str(row.get("放行原因", ""))
             for row in (leads_doc.get("whitewash") or {}).get("vouchers") or []}

    series = pd.Series([str(key).strip() for key in keys])
    subj_series = (pd.Series([str(x).strip() for x in subjects])
                   if subjects is not None else None)

    def passes(vid: str, index: int) -> bool:
        if vid not in book:
            return False
        if whole_voucher:
            return True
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
        "是否超过重要性水平": pd.Series(
            [("是" if book[v]["over"] else "否") if flag else ""
             for v, flag in zip(series, hit)], index=idx),
        "异常原因": pd.Series(["；".join(book[v]["kinds"]) if flag else ""
                               for v, flag in zip(series, hit)], index=idx),
        # 是=误报；否=复核后保留（含疑似）；未复核=没交结论；程序直出=三类
        # 不进 AI 队列的线索。不能把后两者压成「否」，否则看起来像 AI 看过了。
        "AI复核后修改": pd.Series(
            [book[v]["review"] if flag else ""
             for v, flag in zip(series, hit)], index=idx),
        # 超过重要性且 AI 没拒 = 最终异常。空串只出现在没被任何线索命中的行。
        "最终异常凭证": pd.Series(
            [("是" if book[v]["final"] else "否") if flag else ""
             for v, flag in zip(series, hit)], index=idx),
        "白名单放行": pd.Series([white.get(v, "") for v in series], index=idx),
    }


def build(journal, leads_doc: Dict[str, Any],
          biz: Optional[Dict[str, Any]] = None) -> Dict[str, pd.DataFrame]:
    """一张表：原序时账 + 八列（业务活动 / 业务群 / 是否异常 / 异常原因 /
    是否超过重要性水平 / AI复核后修改 / 最终异常凭证 / 白名单放行）。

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


# 报告里那张「异常线索」表的列：**原账的全部列 + 标记列**，所以不再固定。
# 这个常量只作为"一行都没命中"时的空表列定义。
TABLE_COLUMNS: List[str] = []


def leads_table(journal, leads_doc: Dict[str, Any],
                biz: Optional[Dict[str, Any]] = None) -> pd.DataFrame:
    """被标了「是」的分录行，**原账的全部列** + 标记列。

    以前只挑九列（日期/凭证号/摘要/科目/借贷/业务活动/异常原因），读者想核对
    "制单人是谁""审核了吗""部门是哪个"就得回原表搜。现在原样搬过来，宽就横向滚。

    标记列接在最后（表里只留读者要判的几列，`是否异常` / `白名单放行` 去掉）：

        业务群              供应链 / 销售 / 费用 / 筹资，不属于任何群为空
        是否超过重要性水平  是 / 否（这张凭证上有任意一条达标的线索就算"是"）
        异常原因            类型（主体），多条用「；」连
        AI复核后修改        是 / 否 / 未复核 / 程序直出
                            （是=误报；否=复核后保留；未复核=没交结论；
                            程序直出=三类不进 AI 队列的线索）
        最终异常凭证        是 / 否（超过重要性水平且 AI 没拒）

    **整列都空的字段不摆**：原账常有一半列（备注、项目名称、业务员）整列是空的，
    留着只会把表撑宽，读者还得一路横滑过去找有内容的列。
    """
    mapping = journal.schema.legacy()
    src = journal.typed
    v_col = mapping.get("voucher_no") or ""
    if not v_col or v_col not in src.columns:
        raise ValueError(f"序时账里找不到凭证号列：{v_col}")

    # 带上科目列：带「限定科目」的线索只标主角科目的行。一张 85 行的分摊凭证，
    # 标整张就是 85 行噪声，而要看的只是"长期应付款"那一行。
    # 报告那张表例外：它要整张凭证（whole_voucher=True），否则读者看到的永远是
    # 半张——借方在、贷方不在，判不了这笔业务是什么。
    s_col = mapping.get("subject") or ""
    flags = marks(leads_doc, src[v_col],
                  src[s_col] if s_col and s_col in src.columns else None,
                  whole_voucher=True)
    keep = (flags["是否异常"] == "是").to_numpy()
    if not keep.any():
        return pd.DataFrame(columns=TABLE_COLUMNS)

    extra: Dict[str, Any] = {}
    if biz:
        book = {str(key).strip(): value for key, value in biz.items()}
        vids = src[v_col].astype(str).str.strip()
        extra["业务群"] = vids.map(lambda vid: (book.get(vid) or ("", ""))[1])
    extra.update(flags)

    frame = journal.write_back(extra)
    out = frame[keep].reset_index(drop=True)

    # 日期能解析就写成 2025-01-31，解析不了原样留着（有的账这里是文本期间）。
    # 用 journal_io 的解析器而不是裸 to_datetime：有的账把日期存成 Excel 序列号，
    # 裸解析会得到 1970-01-01，表里就会出现"45114"和"2023-07-07"混排。
    d_col = mapping.get("date")
    if d_col and d_col in out.columns:
        dates = journal_io.parse_dates(out[d_col])
        out[d_col] = dates.dt.strftime("%Y-%m-%d").where(
            dates.notna(), out[d_col].astype(str).str.strip()).values

    # 其余日期列（审核日期、记账日期…）也要转成字符串：交付物的 CSV 走 json 内嵌，
    # Timestamp 不能序列化，整份报告会在这里炸掉
    for col in out.columns:
        if pd.api.types.is_datetime64_any_dtype(out[col]):
            out[col] = out[col].dt.strftime("%Y-%m-%d").fillna("")

    # 其余单元格：NaN / NaT / None 一律留空，别在表里出现 "nan"
    out = out.astype(object).where(pd.notna(out), "")

    # 整列都空的字段不摆（原账常有一半列是空的）
    blank = out.apply(lambda col: bool(col.astype(str).str.strip()
                                       .isin(["", "nan", "NaT", "None"]).all()))
    out = out.loc[:, ~blank]

    # 「是否异常」恒为「是」（这张表只装异常行），留着是噪声——只留另外三列标记
    for name in ("是否异常", "白名单放行"):
        if name in out.columns:
            out = out.drop(columns=[name])

    # 标记列挪到最前：原账三十几列、三千多像素宽，把「异常原因」放在最右等于让读者
    # 每次横滚到底。第一眼读的是"为什么异常、重不重要、最后要不要看"，凭证细节往右翻。
    front = [c for c in ("异常原因", "是否超过重要性水平", "AI复核后修改",
                         "最终异常凭证", "业务群")
             if c in out.columns]
    return out[front + [c for c in out.columns if c not in front]]
