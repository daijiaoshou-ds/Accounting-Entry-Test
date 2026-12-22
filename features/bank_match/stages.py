# -*- coding: utf-8 -*-
"""银行流水匹配 —— 阶段实现。

    read              程序   读两份表 + 认列 + 明细科目↔流水自动配对
    match             程序   逐科目跑 ReconciliationEngine，落匹配 / 未匹配 / 流水无对应
    review_unmatched  AI     未匹配里「两边都有、有候选」的：未达账项 / 配候选1-3
    export            程序   套用复核结论 → 核对结果 / 未达账项 / 月度差异 / 复核结论

**复核节点为什么在 match 之后**：匹配是确定性的，能把"金额+日期+交易方"都对上的
先收掉；剩下的才是需要判断的——是同月同方向里程序漏配的一笔，还是银行已收/付
企业没记账（未达）。把 AI 放在匹配之前，等于让它替程序做穷举；放在匹配之后，
它只看程序**确实判不了**的那一小撮，一条待办一个决定。

**复核只问一种**：同科目、同月、同方向里两边都有剩余、且程序给了候选的流水。
只有一边剩下的（纯未达）不占待办——那是"银行没这笔/企业没记这笔"，没有可指的
对象，问了也只能得到一句"是未达"。
"""

from __future__ import annotations

import json
import re
from collections import Counter
from itertools import zip_longest
from typing import Any, Dict, List, Tuple

import pandas as pd

import journal_io
from core.ledger import read_journal
from jobflow import Job
from jobflow.stage import Ctx, ReviewRequest, StageResult

from . import engine
from .matcher.core.amount_alignment import (
    BASIS_LOCAL_FALLBACK,
    BASIS_ORIGINAL,
    BASIS_UNALIGNED,
    CURRENCY_LOCAL,
    CURRENCY_ORIGINAL,
    currency_key,
)
from .matcher.core.global_solver import BALANCE_ONLY

REQUIRES = engine.REQUIRES


def _json_option(value: Any) -> Dict[str, Any]:
    """`--option pairing=…` 可能已经是 dict（插件传的），也可能是 JSON 串。"""
    if isinstance(value, dict):
        return value
    if isinstance(value, str) and value.strip():
        try:
            parsed = json.loads(value)
        except json.JSONDecodeError:
            raise ValueError(f"pairing 不是合法 JSON：{value[:120]}") from None
        return parsed if isinstance(parsed, dict) else {}
    return {}

REVIEW_HELP = (
    "匹配之后还剩一些没对上的流水与序时账，程序把它们按「同科目 + 同月 + 同方向」\n"
    "配成了候选（按金额差、日期、交易方相似度排序，最多 3 个）。逐条判断：\n"
    "  · 这条流水和候选 N 是同一笔 → {\"key\": \"B12\", \"value\": \"配候选1\"}\n"
    "  · 两边都有但确实不是同一笔（未达账项 / 时间性差异） → value=\"未达账项\"\n"
    "  · 拿不准的不要写进 decisions（保持未匹配，导出里标「未复核」）\n"
    "只有「两边都有剩余」的流水才会出现在这里；一边没有的不算待办。\n"
    "候选的金额差、日期差、交易方都写在条目里；第三方代收付常表现为金额相同、\n"
    "交易方不同——那种情况仍应配对，但 note 里写清。")

VALUE_ENUM = ("未达账项", "配候选1", "配候选2", "配候选3")

# 复核待办一次给多少条：一条 = 一笔流水，比清洗的"业务等价组"碎
REVIEW_LIMIT = 60

# 纯时间窗口兜底的匹配方式。
LOW_CONFIDENCE_PREFIX = "wild_"


# ============================================================================
# ① read
# ============================================================================

def _upstream_id(ctx: Ctx) -> str:
    return str(ctx.options.get("upstream") or "").strip()


def _open_upstream(ctx: Ctx, jid: str) -> Job:
    """优先读取同一 Run 的合并结果，兼容独立运行的上游任务。"""
    run_id = ctx.options.get("run")
    if run_id and jid == f"{run_id}__bank_merge":
        sibling = ctx.job.path.parent / "bank_merge"
        if (sibling / "state.json").is_file():
            return Job.open(sibling)
    try:
        return Job.open(ctx.job.path.parent / str(jid))
    except FileNotFoundError:
        return Job.open(jid)


def upstream_signature(ctx: Ctx) -> Any:
    """上游"合并"任务的内容指纹：合并重跑了，核对就得跟着重算。"""
    jid = _upstream_id(ctx)
    if not jid:
        return "missing"
    try:
        up = _open_upstream(ctx, jid)
    except FileNotFoundError:
        return f"{jid}:missing"
    return [jid, up.stage_state("read").get("hash") or ""]


def _input_shas(job: Job, role: str) -> List[str]:
    entries = (job.state.get("input") or {}).get("files") or []
    return sorted(str(item.get("sha256") or "") for item in entries
                  if item.get("role") == role)


def run_link(ctx: Ctx) -> StageResult:
    """把上游「银行流水合并」的规范表搬进本任务。

    银行流水只认合并结果：核对、以后的分析功能都从这张表取数。谁想读原件就
    自己读的话，表头、列名、日期口径各认各的，同一笔流水在不同功能里算出不同
    结果——这正是合并要做成基座的原因。

    搬而不是引用：本任务要能独立重跑、独立打包，上游被删也不影响。
    """
    jid = _upstream_id(ctx)
    if not jid:
        raise ValueError(
            "银行流水核对要先跑「银行流水合并」：它把多份流水合成规范表，核对只认"
            "这张表。先在同一个任务里跑完合并，再开始核对。")
    try:
        upstream = _open_upstream(ctx, jid)
    except FileNotFoundError:
        raise ValueError(f"上游任务不存在：{jid}") from None
    if str(upstream.state.get("feature") or "") != "bank_merge":
        raise ValueError(f"上游任务 {jid} 不是「银行流水合并」（是 "
                         f"{upstream.state.get('feature')}），核对只接合并的结果")
    if upstream.stage_state("read").get("status") not in ("done", "skipped"):
        raise ValueError(f"上游任务 {jid} 的合并还没跑完（当前 {upstream.status}）")

    # 必须是同一份账、同一批流水：对不上还接，算的是 A 的流水、名字记着 B。
    mine_ledger = _input_shas(ctx.job, "ledger")
    their_ledger = _input_shas(upstream, "ledger")
    if mine_ledger and their_ledger and mine_ledger != their_ledger:
        raise ValueError("上游合并任务用的不是这份序时账，接上去结果会对错账")
    mine_bank = _input_shas(ctx.job, "bank")
    their_bank = _input_shas(upstream, "bank")
    if mine_bank and their_bank and mine_bank != their_bank:
        raise ValueError("上游合并任务合并的不是这批银行流水，先在同一个任务上重跑合并")

    source = upstream.dir / "out" / "read" / "merged.parquet"
    if not source.is_file():
        raise ValueError(f"上游任务 {jid} 缺合并结果（merged.parquet），先重跑合并")
    target = ctx.out("merged.parquet")
    target.write_bytes(source.read_bytes())
    report_src = upstream.dir / "out" / "read" / "report.json"
    if report_src.is_file():
        ctx.out("report.json").write_bytes(report_src.read_bytes())

    return StageResult(facts={
        "upstream": jid,
        "upstream_status": upstream.status,
        "merged_rows": int(pd.read_parquet(target).shape[0]),
        "copied": ["merged.parquet"],
    })


def run_read(ctx: Ctx) -> StageResult:
    result = read_journal(ctx, REQUIRES)
    journal = ctx.journal
    frame = engine.journal_frame(journal)
    accounts = engine.bank_accounts(frame)
    alignment = engine.amount_alignment_stats(frame)
    alignment_warnings = _alignment_warnings(alignment)
    if not accounts:
        raise ValueError(
            "序时账里没有一级科目含「银行存款」的分录，没法做银行流水核对。"
            "先确认「一级科目」列映射对了（journal inspect）。")

    table = ctx.load("merged.parquet", "link")
    if table.empty:
        raise ValueError("银行流水合并结果是空表（一行数据都没有），先检查合并任务的输入")

    # 合并表按 `_file` 分了来源；配对仍按「账号列 > 文件名」认科目，只是文件名
    # 这里来自 `_source`（合并时留的底），不再是磁盘上的路径。
    names = (table.groupby("_file", sort=True)["_source"].first().to_dict())
    banks: List[Tuple[str, Any]] = [
        (str(names.get(ordinal, f"文件{ordinal}")), None)
        for ordinal in sorted(names)
    ]
    pairing = engine.pair_accounts(
        accounts, table, banks,
        book=journal_io.AccountBook(),
        overrides=_json_option(ctx.options.get("pairing")))
    if pairing["unpaired_units"] and not any(pairing["map"].values()):
        # 一份都没配上时继续跑只会得到"整本都是未达"的假结果，不如让人先修输入
        raise ValueError("银行流水和银行明细科目一份都没配上："
                         + "；".join(pairing["warnings"]))

    ctx.save("bank.parquet", table)
    ctx.save_json("pairing.json", {
        "accounts": pairing["records"],
        "map": {account: [int(i) for i in idxs]
                for account, idxs in pairing["map"].items()},
        "unpaired": pairing["unpaired_idx"],
        "pending": pairing.get("pending") or [],
        "tiers": pairing.get("tiers") or {},
        "warnings": pairing["warnings"],
        "files": [{"file": int(ordinal), "filename": name,
                   "rows": int((table["_file"] == ordinal).sum())}
                  for ordinal, name in sorted(names.items())],
    })

    bad_journal_dates = int(frame.loc[
        frame["level1_account"].astype(str).str.contains("银行存款", na=False),
        "entry_date"].isna().sum())
    bad_bank_dates = int(pd.to_datetime(table["date"], errors="coerce").isna().sum())
    facts = {
        **result.facts,
        "upstream": _upstream_id(ctx),
        "bank_files": len(banks),
        "bank_rows": int(len(table)),
        "accounts": len(accounts),
        "account_names": accounts,
        "pairing": pairing["records"],
        "pairing_pending": pairing.get("pending") or [],
        "pairing_tiers": pairing.get("tiers") or {},
        "warnings": list(pairing["warnings"]) + alignment_warnings,
        "amount_alignment": alignment,
        "alignment_warnings": alignment_warnings,
        "journal_bad_dates": bad_journal_dates,
        "bank_bad_dates": bad_bank_dates,
    }
    bits = [f"序时账 {len(journal):,} 行", f"合并流水 {len(table):,} 行 / {len(banks)} 份",
            f"{len(accounts)} 个银行明细科目"]
    tiers = pairing.get("tiers") or {}
    used = {key: value for key, value in tiers.items() if value}
    if used:
        bits.append("配对 " + " / ".join(f"{key} {value}" for key, value in used.items()))
    if pairing.get("pending"):
        bits.append(f"未配对 {len(pairing['pending'])} 个账号")
    ctx.log("  " + "；".join(bits))
    for warning in pairing["warnings"]:
        ctx.log(f"  ⚠ {warning}")
    for warning in alignment_warnings:
        ctx.log(f"  ⚠ {warning}")
    if bad_bank_dates:
        ctx.log(f"  ⚠ 流水有 {bad_bank_dates} 行日期解析不了，匹配时会被跳过")
    return StageResult(facts=facts)


# ============================================================================
# ② match
# ============================================================================

def run_match(ctx: Ctx) -> StageResult:
    journal = ctx.journal
    frame = engine.journal_frame(journal)
    table = ctx.load("bank.parquet", "read")
    pairing = ctx.load_json("pairing.json", "read")
    accounts = [item["account"] for item in pairing["accounts"]]

    results = []
    matcher = engine.open_matcher(frame)
    for account in accounts:
        results.append(engine.run_account(
            matcher, table, account, pairing["map"].get(account, [])))

    collected = engine.collect(frame, results)
    seen = collected["bank_seen"]
    bank_only = table[~table["_idx"].isin(seen)].copy()
    unpaired = set(int(idx) for idx in (pairing.get("unpaired") or []))
    bank_only["_status"] = [
        "unpaired" if int(idx) in unpaired else "no_block"
        for idx in bank_only["_idx"]
    ]

    ctx.save("matches.parquet", collected["matches"])
    ctx.save("unmatched_gl.parquet", collected["unmatched_gl"])
    ctx.save("unmatched_bank.parquet", collected["unmatched_bank"])
    ctx.save("gl.parquet", collected["gl"])
    ctx.save("bank_only.parquet", bank_only)

    matches = collected["matches"]
    methods = matches["method"].astype(str)
    balance_only = matches.loc[methods == BALANCE_ONLY, "relation_id"].nunique()
    selected = matches.loc[methods != BALANCE_ONLY]
    matched_bank = int(selected["bank_idx"].nunique())
    low = int(matches.loc[methods.str.startswith(LOW_CONFIDENCE_PREFIX), "relation_id"].nunique())
    ambiguous = int(matches.loc[matches["ambiguous"].astype(bool), "relation_id"].nunique())
    sizes = selected.groupby("relation_id", sort=False)[["gl_idx", "bank_idx"]].count()
    shapes = Counter(f"{gl}v{bank}" for gl, bank in sizes.itertuples(index=False, name=None))
    views = selected.drop_duplicates("relation_id")["view"].fillna("").astype(str)
    parent_groups = int((views == "parent").sum())
    detail_groups = int((views == "detail").sum())
    balance_rows = matches.loc[methods == BALANCE_ONLY]
    unpaired_rows = int((bank_only["_status"] == "unpaired").sum())
    no_block_rows = int((bank_only["_status"] == "no_block").sum())
    alignment = matcher.counterparty_stats.get("amount_alignment") or {}
    alignment_warnings = _alignment_warnings(alignment)
    facts = {
        "accounts": len(accounts),
        "account_names": accounts,
        "gl_rows": int(len(collected["gl"])),
        "bank_rows": int(len(table)),
        "matched_pairs": int(len(selected)),
        "matched_bank_rows": matched_bank,
        "match_groups": dict(shapes),
        "parent_view_groups": parent_groups,
        "detail_view_groups": detail_groups,
        "balance_only_groups": int(balance_only),
        "balance_only_gl_rows": int(balance_rows["gl_idx"].count()),
        "balance_only_bank_rows": int(balance_rows["bank_idx"].count()),
        "ambiguous_groups": ambiguous,
        "unmatched_gl": int(len(collected["unmatched_gl"])),
        "unmatched_bank": int(len(collected["unmatched_bank"])),
        "bank_without_gl": no_block_rows,
        "unpaired_bank_rows": unpaired_rows,
        "low_confidence": low,
        "pairing": pairing.get("accounts") or [],
        "warnings": list(pairing.get("warnings") or []) + alignment_warnings,
        "amount_alignment": alignment,
        "alignment_warnings": alignment_warnings,
    }
    ctx.log(f"  匹配 {matched_bank:,} 笔流水（{sum(shapes.values()):,} 组）；未匹配序时账 "
            f"{facts['unmatched_gl']:,} 笔、流水 {facts['unmatched_bank']:,} 笔；"
            f"账上无对应的流水 {no_block_rows:,} 笔")
    if balance_only:
        ctx.log(f"  仅总额相符 {balance_only:,} 组（序时账 {facts['balance_only_gl_rows']:,} 笔、"
                f"流水 {facts['balance_only_bank_rows']:,} 笔）")
    if ambiguous:
        ctx.log(f"  存在同分方案 {ambiguous:,} 组")
    if parent_groups:
        ctx.log(f"  其中按原始父行整体解释 {parent_groups:,} 组（未采用对方分摊碎片）")
    if unpaired_rows:
        ctx.log(f"  ⚠ 另有 {unpaired_rows:,} 笔流水没配上科目（没有参与匹配），导出里单独列")
    if low:
        ctx.log(f"  ⚠ 其中 {low:,} 组是纯时间窗口兜底（匹配方式 wild_*），导出里已标出")
    if alignment.get("original_rows") or alignment.get("unaligned_rows"):
        ctx.log(f"  金额口径：原币 {int(alignment.get('original_rows') or 0):,} 条原始银行行；"
                f"本币回退 {int(alignment.get('fallback_rows') or 0):,} 条；"
                f"无法对齐 {int(alignment.get('unaligned_rows') or 0):,} 条")
    for warning in alignment_warnings:
        ctx.log(f"  ⚠ {warning}")
    return StageResult(facts=facts)


# ============================================================================
# ③ review_unmatched（AI）
# ============================================================================

def _text(value: Any) -> str:
    """单元格 → 字符串。parquet 里的空值是 pd.NA，`x or ""` 会直接抛。"""
    if value is None:
        return ""
    try:
        if pd.isna(value):
            return ""
    except (TypeError, ValueError):
        pass
    return str(value)


def _num(value: Any) -> float:
    if value is None:
        return 0.0
    try:
        if pd.isna(value):
            return 0.0
    except (TypeError, ValueError):
        pass
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def _money(value: Any) -> str:
    try:
        return f"{float(value):,.2f}"
    except (TypeError, ValueError):
        return "—"


def _gl_amount_text(amount: Any, currency: Any = "", basis: Any = "") -> str:
    """复核里的 GL 金额带币种和来源，避免把本币回退行误读成原币。"""
    text = _money(amount)
    unit = _text(currency)
    if unit:
        text += f" {unit}"
    label = _basis_label(basis)
    if label:
        text += f"（{label}）"
    return text


AMOUNT_BASIS_LABELS = {
    BASIS_ORIGINAL: "原币",
    BASIS_LOCAL_FALLBACK: "本币回退",
}


def _basis_label(value: Any) -> str:
    key = _text(value)
    return AMOUNT_BASIS_LABELS.get(key, key)


def _alignment_warnings(stats: Dict[str, Any]) -> List[str]:
    """无法定方向的原币行要在读表、匹配、导出三处都说得出来。"""
    issues = list((stats or {}).get("issues") or [])
    if not issues:
        return []
    shown = []
    for item in issues[:5]:
        where = _text(item.get("detail_account")) or "未分类科目"
        voucher = _text(item.get("voucher_no"))
        tag = f"凭证 {voucher} " if voucher else ""
        shown.append(f"{where} {tag}原始行 {item.get('source_idx')}：{item.get('reason')}")
    more = f"；另有 {len(issues) - 5} 条" if len(issues) > 5 else ""
    return [
        f"有 {len(issues)} 条原币银行行金额无法对齐，未参与匹配：{'；'.join(shown)}{more}。"
        "请补全账表的本币借方或贷方金额后重跑。"
    ]


def _direction_label(value: str) -> str:
    return "收入" if value == "income" else "支出"


def _fmt_day(value: Any) -> str:
    if value is None:
        return ""
    try:
        stamp = pd.Timestamp(value)
    except (TypeError, ValueError):
        return ""
    return "" if pd.isna(stamp) else stamp.strftime("%Y-%m-%d")


def _item(key: str, bank_row: pd.Series, found: List[Dict[str, Any]]) -> Dict[str, Any]:
    income = _num(bank_row.get("income"))
    amount = income + _num(bank_row.get("expense"))
    direction = "income" if income > 0 else "expense"
    party = _text(bank_row.get("party")) or "交易方未识别"
    why = (f"{_fmt_day(bank_row.get('date'))} {_direction_label(direction)}"
           f" {_money(amount)}（{party}）；同科目同月同方向账上还有 "
           f"{len(found)} 条候选没配上")
    item: Dict[str, Any] = {
        "key": key,
        "为什么要看": why,
        "科目": _text(bank_row.get("account")),
        "金额": round(amount, 2),
        "流水": [
            f"日期 {_fmt_day(bank_row.get('date'))} · "
            f"{_direction_label(direction)} {_money(amount)}",
            f"交易方 {_text(bank_row.get('party')) or '（空）'}",
            f"摘要 {_text(bank_row.get('summary')) or '（空）'}",
            f"流水号 {_text(bank_row.get('serial')) or '（空）'}",
        ],
    }
    for slot, cand in enumerate(found, start=1):
        extra = []
        if cand["diff"]:
            extra.append(f"差 {_money(cand['diff'])}")
        if cand["days"]:
            extra.append(f"相差 {cand['days']} 天")
        if cand["similarity"]:
            extra.append(f"交易方相似 {cand['similarity']:.2f}")
        tail = f"（{'，'.join(extra)}）" if extra else ""
        item[f"候选{slot}"] = (f"{cand['voucher']} · {cand['date']} · "
                               f"{_gl_amount_text(cand['amount'], cand.get('currency', ''), cand.get('amount_basis', ''))} · "
                               f"{cand['party'] or '（无客商）'} · "
                               f"{cand['summary']}{tail}")
    return item


def review_unmatched(ctx: Ctx) -> ReviewRequest:
    gl = ctx.load("gl.parquet", "match")
    unmatched_gl = ctx.load("unmatched_gl.parquet", "match")
    table = ctx.load("bank.parquet", "read")
    unmatched_bank = ctx.load("unmatched_bank.parquet", "match")

    found = engine.build_candidates(gl, unmatched_gl, table, unmatched_bank)
    decided = ctx.decisions("review_unmatched")
    keys = [key for key in found if key not in decided]
    # 最可信的候选先问：前面的对上了，后面的判断也有了参照
    keys.sort(key=lambda key: (found[key][0]["score"], int(key[1:])))
    limit = int(ctx.max_review(REVIEW_LIMIT) or REVIEW_LIMIT)
    picked = keys[:limit]

    by_idx = table.set_index("_idx")
    account_by_idx = dict(zip(unmatched_bank["bank_idx"], unmatched_bank["account"]))
    items: List[Dict[str, Any]] = []
    for key in picked:
        idx = int(key[1:])
        if idx not in by_idx.index:
            continue
        row = by_idx.loc[idx]
        row = row.copy()
        row["account"] = account_by_idx.get(idx, "")
        items.append(_item(key, row, found[key]))

    return ReviewRequest(
        items=items,
        value_enum=list(VALUE_ENUM),
        help=REVIEW_HELP,
        key_name="流水行",
        truncated=len(keys) > len(items),
    )


# ============================================================================
# ④ export
# ============================================================================

def _apply_decisions(candidates: Dict[str, List[Dict[str, Any]]],
                     decisions: Dict[str, str]) -> Dict[str, Any]:
    """复核结论 → 指认配对 / 确认未达 / 驳回（候选不存在时按未达）。"""
    ai_pairs: List[Tuple[int, int]] = []
    confirmed: set = set()
    clamped: List[str] = []
    ignored: List[str] = []
    for key, value in (decisions or {}).items():
        match = re.fullmatch(r"B(\d+)", str(key or ""))
        if not match:
            ignored.append(str(key))
            continue
        idx = int(match.group(1))
        if value == "未达账项":
            confirmed.add(idx)
            continue
        slot = re.fullmatch(r"配候选([1-3])", str(value or ""))
        if not slot:
            ignored.append(str(key))
            continue
        found = candidates.get(str(key)) or []
        position = int(slot.group(1)) - 1
        if position >= len(found):
            clamped.append(str(key))       # 这一条没有那么多候选，按未达落表
            continue
        ai_pairs.append((int(found[position]["gl_idx"]), idx))
    return {"pairs": ai_pairs, "confirmed": confirmed,
            "clamped": clamped, "ignored": ignored}


def _gl_lookup(gl: pd.DataFrame) -> Dict[int, Dict[str, Any]]:
    out: Dict[int, Dict[str, Any]] = {}
    for row in gl.to_dict("records"):
        out[int(row["idx"])] = row
    return out


def _bank_lookup(table: pd.DataFrame) -> Dict[int, Dict[str, Any]]:
    out: Dict[int, Dict[str, Any]] = {}
    for row in table.to_dict("records"):
        out[int(row["_idx"])] = row
    return out


def _bank_amount(row: Dict[str, Any]) -> Tuple[float, str]:
    income = _num(row.get("income"))
    expense = _num(row.get("expense"))
    if income >= expense:
        return income, "income"
    return expense, "expense"


# 三张明细表的列。空表也要带表头：没有待办 / 全部匹配时，用户看到的是
# "0 行 + 列名"，而不是一张不知道本来该有什么的空 sheet。
MATCH_COLUMNS = ["明细科目", "匹配组", "结构", "类型", "匹配方式", "口径", "GL日期", "GL凭证号", "GL摘要",
                 "GL金额", "GL币种", "GL金额来源", "GL客商", "Bank日期", "Bank交易方",
                 "Bank金额", "Bank币种", "Bank收支", "Bank摘要", "Bank流水号", "差额"]
UNSETTLED_COLUMNS = ["明细科目", "类型", "日期", "凭证号", "流水号", "摘要",
                     "客商/交易方", "收入金额", "支出金额", "币种", "金额来源",
                     "复核结论", "说明"]
REVIEW_COLUMNS = ["流水行", "日期", "交易方", "金额", "币种", "复核结论", "指向", "说明"]


def _export_group_key(row: Dict[str, Any], bank_counts: Counter):
    relation_id = _text(row.get("relation_id"))
    if relation_id:
        return "relation", relation_id
    # 旧运行的产物以配对边存储。新运行及 AI 指认自带组编号。
    bank_idx, gl_idx = int(row["bank_idx"]), int(row["gl_idx"])
    if bank_counts[bank_idx] > 1:
        return "bank", bank_idx
    return "gl", gl_idx


def _matched_rows(matches: List[Dict[str, Any]], gl: Dict[int, Dict[str, Any]],
                  bank: Dict[int, Dict[str, Any]]) -> List[Dict[str, Any]]:
    """按关系组并排写两侧成员，组末填写两侧合计差额。"""
    legacy = [row for row in matches if not _text(row.get("relation_id"))]
    bank_counts = Counter(int(row["bank_idx"]) for row in legacy)
    groups: Dict[tuple, List[Dict[str, Any]]] = {}
    for row in matches:
        key = _export_group_key(row, bank_counts)
        groups.setdefault(key, []).append(row)

    result: List[Dict[str, Any]] = []
    for number, (key, members) in enumerate(groups.items(), 1):
        gl_ids = dict.fromkeys(int(row["gl_idx"]) for row in members if pd.notna(row["gl_idx"]))
        bank_ids = dict.fromkeys(int(row["bank_idx"]) for row in members if pd.notna(row["bank_idx"]))
        gl_rows = [gl[idx] for idx in gl_ids]
        bank_rows = [bank[idx] for idx in bank_ids]
        diff = round(sum(row["amount"] for row in gl_rows)
                     - sum(_bank_amount(row)[0] for row in bank_rows), 2)
        method = str(members[0]["method"])
        only_balance = method == BALANCE_ONLY
        ambiguous = bool(members[0].get("ambiguous", False))
        view = _text(members[0].get("view"))
        status = "仅总额相符" if only_balance else ("存在同分方案" if ambiguous else "匹配")
        view_label = {"parent": "原始父行整体", "detail": "对方分摊明细"}.get(view, "原始行")
        group_id = key[1] if key[0] == "relation" else f"L{number}"
        shape = f"{len(gl_rows)}v{len(bank_rows)}"
        for position, (gl_row, bank_row) in enumerate(zip_longest(gl_rows, bank_rows), 1):
            bank_amount, bank_direction = _bank_amount(bank_row) if bank_row else (None, "")
            gl_row = gl_row or {}
            bank_row = bank_row or {}
            result.append({
                "明细科目": members[0]["account"],
                "匹配组": group_id,
                "结构": shape,
                "类型": status,
                "匹配方式": _method_label(method),
                "口径": view_label,
                "GL日期": _fmt_day(gl_row.get("date")) if gl_row else "",
                "GL凭证号": _text(gl_row.get("voucher")),
                "GL摘要": _text(gl_row.get("summary")),
                "GL金额": gl_row.get("amount"),
                "GL币种": _text(gl_row.get("currency")),
                "GL金额来源": _basis_label(gl_row.get("amount_basis")),
                "GL客商": _text(gl_row.get("party")),
                "Bank日期": _fmt_day(bank_row.get("date")) if bank_row else "",
                "Bank交易方": _text(bank_row.get("party")),
                "Bank金额": bank_amount,
                "Bank币种": _text(bank_row.get("currency")),
                "Bank收支": ("收入" if bank_direction == "income" else "支出") if bank_row else "",
                "Bank摘要": _text(bank_row.get("summary")),
                "Bank流水号": _text(bank_row.get("serial")),
                "差额": diff if position == max(len(gl_rows), len(bank_rows)) else None,
            })
    return result


def _matched_bank_count(matches: List[Dict[str, Any]]) -> int:
    """只统计已取得对应关系的有效流水行。"""
    return len({int(row["bank_idx"]) for row in matches
                if row["method"] != BALANCE_ONLY and pd.notna(row["bank_idx"])})


METHOD_LABELS = {"1v1": "一对一", "csr_1v1": "一对一",
    "gl_agg1": "GL聚合Bank-1级", "gl_agg2": "GL聚合Bank-2级",
    "gl_agg3": "GL聚合Bank-3级", "gl_agg4": "GL聚合Bank-4级",
    "gl_agg5": "GL聚合Bank-5级",
    "agg1": "Bank聚合GL-1级", "agg2": "Bank聚合GL-2级",
    "agg3": "Bank聚合GL-3级", "agg4": "Bank聚合GL-4级",
    "agg5": "Bank聚合GL-5级",
    "csr_agg1": "Bank聚合GL-1级", "csr_agg2": "Bank聚合GL-2级",
    "csr_agg3": "Bank聚合GL-3级", "csr_agg4": "Bank聚合GL-4级",
    "csr_agg5": "Bank聚合GL-5级",
    "1v1_backtrack": "一对一回溯", "csr_1v1_backtrack": "一对一回溯",
    "dp_subset": "DP凑GL", "backtrack_subset": "DP凑GL(回溯)",
    "gl_dp_subset": "GL-DP凑Bank", "gl_backtrack_subset": "GL-DP凑Bank(回溯)",
    "wild_bank_sameday": "时序兜底-同日", "wild_bank_2d": "时序兜底-±2天",
    "wild_bank_7d": "时序兜底-±7天", "wild_bank_month": "时序兜底-同月",
    "wild_gl_sameday": "时序兜底-同日", "wild_gl_2d": "时序兜底-±2天",
    "wild_gl_7d": "时序兜底-±7天", "wild_gl_month": "时序兜底-同月",
    "global_nvm": "多对多",
    BALANCE_ONLY: "余项合计",
    "AI指认": "AI指认",
}


def _method_label(method: str) -> str:
    return METHOD_LABELS.get(method, method)


def _unmatched_rows(gl_unmatched: pd.DataFrame, bank_unmatched: pd.DataFrame,
                    bank_only: pd.DataFrame, gl: Dict[int, Dict[str, Any]],
                    bank: Dict[int, Dict[str, Any]], decisions: Dict[str, str],
                    notes: Dict[str, str], ai_gl: set, ai_bank: set,
                    no_flow_accounts: set = frozenset()
                    ) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    for item in gl_unmatched.to_dict("records"):
        if int(item["gl_idx"]) in ai_gl:
            continue
        gl_row = gl.get(int(item["gl_idx"]))
        if gl_row is None:
            continue
        account = _text(gl_row.get("account"))
        missing_flow = account in no_flow_accounts
        amount = float(gl_row.get("amount") or 0.0)
        income, expense = (amount, 0.0) if gl_row.get("direction") == "income" else (0.0, amount)
        rows.append({
            "明细科目": account,
            # 整段没上传流水的科目，别把它的每一行都标成"未达"：未达是"两边都
            # 有、只是时间差"，这里是"没有另一边"，性质完全不同。
            "类型": ("流水未提供（该科目无法核对）" if missing_flow
                     else "未达-序时账（流水未匹配）"),
            "日期": _fmt_day(gl_row.get("date")),
            "凭证号": _text(gl_row.get("voucher")),
            "流水号": "",
            "摘要": _text(gl_row.get("summary")),
            "客商/交易方": _text(gl_row.get("party")),
            "收入金额": round(income, 2),
            "支出金额": round(expense, 2),
            "币种": _text(gl_row.get("currency")),
            "金额来源": _basis_label(gl_row.get("amount_basis")),
            "复核结论": "—",
            "说明": ("这个科目没有对应的银行流水，整段无法核对；"
                     "不代表未达，补一份该账户的流水再跑" if missing_flow
                     else "账上有、流水没有：银行未收/未付或本期未入账（未达账项）"),
        })
    for item in bank_unmatched.to_dict("records"):
        idx = int(item["bank_idx"])
        if idx in ai_bank:
            continue
        bank_row = bank.get(idx)
        if bank_row is None:
            continue
        amount, direction = _bank_amount(bank_row)
        key = f"B{idx}"
        verdict = decisions.get(key, "未复核")
        rows.append({
            "明细科目": _text(item["account"]),
            "类型": "未达-银行流水（账上未匹配）",
            "日期": _fmt_day(bank_row.get("date")),
            "凭证号": "",
            "流水号": _text(bank_row.get("serial")),
            "摘要": _text(bank_row.get("summary")),
            "客商/交易方": _text(bank_row.get("party")),
            "收入金额": round(amount, 2) if direction == "income" else 0.0,
            "支出金额": round(amount, 2) if direction == "expense" else 0.0,
            "币种": currency_key(bank_row.get("currency")),
            "金额来源": "银行流水",
            "复核结论": verdict,
            "说明": notes.get(key, ""),
        })
    for bank_row in bank_only.to_dict("records"):
        amount, direction = _bank_amount(bank_row)
        unpaired = str(bank_row.get("_status") or "") == "unpaired"
        rows.append({
            "明细科目": "（未配对）" if unpaired else "（账上无对应）",
            "类型": ("流水未配对（找不到对应科目）" if unpaired
                     else "银行流水无对应月/方向"),
            "日期": _fmt_day(bank_row.get("date")),
            "凭证号": "",
            "流水号": _text(bank_row.get("serial")),
            "摘要": _text(bank_row.get("summary")),
            "客商/交易方": _text(bank_row.get("party")),
            "收入金额": round(amount, 2) if direction == "income" else 0.0,
            "支出金额": round(amount, 2) if direction == "expense" else 0.0,
            "币种": currency_key(bank_row.get("currency")),
            "金额来源": "银行流水",
            "复核结论": "—",
            "说明": ("这份流水没配上银行明细科目，没有参与匹配；"
                     "按账户拆成多份、或让流水带「账户」列后再传" if unpaired
                     else "流水有、账上该月该方向一条都没有（漏记/跨期/科目记错）"),
        })
    return rows


def _monthly_diff(gl: pd.DataFrame, table: pd.DataFrame,
                  pairing: Dict[str, Any], matches: pd.DataFrame
                  ) -> pd.DataFrame:
    """按明细科目 × 月 × 币种 × 收支的差异表：两边笔数、金额、差异、匹配数。

    序时账的金额单位由对齐结果决定（原币或本币回退），所以分组的「币种」不是
    抄原始币种列：回退行一律进本币组，原币行按原始币种组。银行流水有币种列就
    按它归一；没有时，本科目全是本币行就归本币，只有一个原币种就归该币种，
    多币种无法判断则单独列「原币（未注明）」。差异只在同一组内相减，不把美元
    原币和本币回退金额加到一起。
    """
    if gl.empty and table.empty:
        return pd.DataFrame()
    account_of: Dict[int, str] = {}
    for account, idxs in (pairing.get("map") or {}).items():
        for idx in idxs:
            account_of[int(idx)] = account

    gl_part = gl.copy()
    if "currency" not in gl_part.columns:
        gl_part["currency"] = ""
    if "amount_basis" not in gl_part.columns:
        gl_part["amount_basis"] = ""
    gl_part["月"] = pd.to_datetime(gl_part["date"]).dt.to_period("M")
    gl_part["币种"] = [
        ((currency_key(currency) or CURRENCY_ORIGINAL)
         if _text(basis) == BASIS_ORIGINAL else CURRENCY_LOCAL)
        for currency, basis in zip(gl_part["currency"], gl_part["amount_basis"])
    ]
    original_units: Dict[str, set] = {}
    for account, unit, basis in zip(gl_part["account"], gl_part["币种"],
                                     gl_part["amount_basis"]):
        if _text(basis) == BASIS_ORIGINAL:
            original_units.setdefault(str(account), set()).add(unit)

    bank_part = table.copy()
    bank_part["月"] = pd.to_datetime(bank_part["date"]).dt.to_period("M")
    bank_part["account"] = bank_part["_idx"].map(account_of)
    bank_part["account"] = bank_part["account"].fillna("（未配对流水）")
    raw_currencies = (bank_part["currency"].tolist() if "currency" in bank_part.columns
                      else [""] * len(bank_part))
    bank_units = []
    for account, raw in zip(bank_part["account"], raw_currencies):
        unit = currency_key(raw)
        if not unit:
            if str(account) == "（未配对流水）":
                unit = "未注明"
            else:
                candidates = original_units.get(str(account), set())
                if len(candidates) == 1:
                    unit = next(iter(candidates))
                elif not candidates:
                    unit = CURRENCY_LOCAL
                else:
                    unit = f"{CURRENCY_ORIGINAL}（未注明）"
        bank_units.append(unit)
    bank_part["币种"] = bank_units
    unit_by_idx = {int(idx): unit for idx, unit in zip(bank_part["_idx"], bank_units)}
    bank_part["amount"] = bank_part["income"].fillna(0) + bank_part["expense"].fillna(0)
    bank_part["direction_"] = [
        "income" if float(i or 0) >= float(e or 0) else "expense"
        for i, e in zip(bank_part["income"].fillna(0), bank_part["expense"].fillna(0))
    ]

    gl_grouped = gl_part.groupby(["account", "月", "币种", "direction"], sort=False)["amount"]
    gl_side = pd.DataFrame({"序时账笔数": gl_grouped.size(),
                            "序时账金额": gl_grouped.sum()}).reset_index().rename(
        columns={"account": "明细科目", "direction": "收支"})
    bank_grouped = bank_part.groupby(["account", "月", "币种", "direction_"],
                                     sort=False)["amount"]
    bank_side = pd.DataFrame({"银行流水笔数": bank_grouped.size(),
                              "银行流水金额": bank_grouped.sum()}).reset_index().rename(
        columns={"account": "明细科目", "direction_": "收支"})
    merged = gl_side.merge(bank_side, on=["明细科目", "收支", "月", "币种"], how="outer")

    if not matches.empty:
        # 「匹配笔数」按流水笔数算：一笔流水拆给多笔账只算一笔，
        # 否则月度表里的匹配数会比流水笔数还多
        counted = matches.loc[(matches["method"] != BALANCE_ONLY)
                              & matches["bank_idx"].notna()]
        counted = counted.drop_duplicates(subset=["bank_idx"]).copy()
        counted["月"] = pd.to_datetime(
            counted["bank_idx"].map(
                table.set_index("_idx")["date"].to_dict())).dt.to_period("M")
        counted["direction"] = counted["bank_idx"].map(
            table.set_index("_idx")["income"].fillna(0).to_dict()).map(
                lambda value: "income" if float(value or 0) > 0 else "expense")
        counted["币种"] = counted["bank_idx"].map(unit_by_idx)
        match_side = counted.groupby(["account", "月", "direction", "币种"], sort=False).size()
        match_side = pd.DataFrame({"匹配笔数": match_side}).reset_index().rename(
            columns={"account": "明细科目", "direction": "收支"})
        merged = merged.merge(match_side, on=["明细科目", "收支", "月", "币种"], how="left")
    else:
        merged["匹配笔数"] = 0

    merged = merged.fillna({"序时账笔数": 0, "序时账金额": 0.0,
                            "银行流水笔数": 0, "银行流水金额": 0.0, "匹配笔数": 0})
    merged["差异"] = (merged["序时账金额"] - merged["银行流水金额"]).round(2)
    merged["收支"] = merged["收支"].map({"income": "收入", "expense": "支出"})
    merged["月"] = merged["月"].astype(str)
    merged["序时账笔数"] = merged["序时账笔数"].astype(int)
    merged["银行流水笔数"] = merged["银行流水笔数"].astype(int)
    merged["匹配笔数"] = merged["匹配笔数"].astype(int)
    out = merged[["明细科目", "月", "币种", "收支", "序时账笔数", "序时账金额",
                  "银行流水笔数", "银行流水金额", "差异", "匹配笔数"]]
    return out.sort_values(["明细科目", "月", "币种", "收支"]).reset_index(drop=True)


def _review_rows(candidates: Dict[str, List[Dict[str, Any]]],
                 decisions: Dict[str, str], notes: Dict[str, str],
                 bank: Dict[int, Dict[str, Any]]) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    for key, value in decisions.items():
        match = re.fullmatch(r"B(\d+)", str(key or ""))
        idx = int(match.group(1)) if match else -1
        row = bank.get(idx) or {}
        amount, _direction_ = _bank_amount(row) if row else (0.0, "")
        found = candidates.get(str(key)) or []
        hint = ""
        position = re.fullmatch(r"配候选([1-3])", str(value or ""))
        if position and int(position.group(1)) <= len(found):
            cand = found[int(position.group(1)) - 1]
            hint = (f"候选{position.group(1)}：{cand['voucher']} {cand['date']} "
                    f"{_gl_amount_text(cand['amount'], cand.get('currency', ''), cand.get('amount_basis', ''))} "
                    f"{cand['party']}")
        rows.append({
            "流水行": str(key),
            "日期": _fmt_day(row.get("date")) if row else "",
            "交易方": _text(row.get("party")) if row else "",
            "金额": round(amount, 2),
            "币种": currency_key(row.get("currency")) if row else "",
            "复核结论": value,
            "指向": hint,
            "说明": notes.get(str(key), ""),
        })
    return rows


def run_export(ctx: Ctx) -> StageResult:
    gl_table = ctx.load("gl.parquet", "match")
    unmatched_gl = ctx.load("unmatched_gl.parquet", "match")
    table = ctx.load("bank.parquet", "read")
    unmatched_bank = ctx.load("unmatched_bank.parquet", "match")
    bank_only = ctx.load("bank_only.parquet", "match")
    matches = ctx.load("matches.parquet", "match")
    pairing = ctx.load_json("pairing.json", "read")

    candidates = engine.build_candidates(gl_table, unmatched_gl, table, unmatched_bank)
    decisions = ctx.decisions("review_unmatched")
    doc = ctx.job.decision_doc("review_unmatched")
    notes = {str(key): str((value or {}).get("note") or "")
             for key, value in (doc.get("items") or {}).items()}
    applied = _apply_decisions(candidates, decisions)

    gl = _gl_lookup(gl_table)
    bank = _bank_lookup(table)
    account_of = {int(idx): str(item["account"])
                  for item in unmatched_bank.to_dict("records")
                  for idx in [int(item["bank_idx"])]}

    pair_rows = matches.to_dict("records")
    for gl_idx, bank_idx in applied["pairs"]:
        pair_rows.append({"account": account_of.get(bank_idx, ""),
                          "relation_id": f"AI-{gl_idx}", "ambiguous": False,
                          "gl_idx": gl_idx, "bank_idx": bank_idx, "method": "AI指认"})
    matched_rows = _matched_rows(pair_rows, gl, bank)

    ai_gl = {gl_idx for gl_idx, _ in applied["pairs"]}
    ai_bank = {bank_idx for _, bank_idx in applied["pairs"]}
    no_flow = {str(account) for account, idxs in (pairing.get("map") or {}).items()
               if not idxs}
    unmatched_rows = _unmatched_rows(
        unmatched_gl, unmatched_bank, bank_only, gl, bank,
        decisions, notes, ai_gl, ai_bank, no_flow)
    gl_without_flow = sum(1 for row in unmatched_rows
                          if str(row.get("类型", "")).startswith("流水未提供"))
    monthly = _monthly_diff(gl_table, table, pairing, pd.DataFrame(pair_rows))
    review_rows = _review_rows(candidates, decisions, notes, bank)

    stem = str(ctx.job.state["input"]["filename"]).rsplit(".", 1)[0]
    out_dir = ctx.job.dir / "out" / "export"
    written = journal_io.write_sheets(
        {"核对结果": pd.DataFrame(matched_rows, columns=MATCH_COLUMNS),
         "未达账项": pd.DataFrame(unmatched_rows, columns=UNSETTLED_COLUMNS),
         "月度差异": monthly,
         "复核结论": pd.DataFrame(review_rows, columns=REVIEW_COLUMNS)},
        out_dir / f"{stem}_银行流水核对.xlsx",
        target="download", autofilter=True)

    unmatched_gl_left = max(0, len(unmatched_gl) - len(ai_gl))
    unmatched_bank_left = max(0, len(unmatched_bank) - len(ai_bank))
    confirmed = len(applied["confirmed"])
    matched_bank = _matched_bank_count(pair_rows)
    unpaired_rows = int((bank_only.get("_status") == "unpaired").sum()) if len(bank_only) else 0
    no_block_rows = len(bank_only) - unpaired_rows
    summary = [
        f"{len(pairing.get('accounts') or [])} 个银行科目：匹配 {matched_bank:,} 笔流水"
        f"（AI 指认 {len(applied['pairs'])} 笔）",
        f"未匹配：序时账 {unmatched_gl_left:,} 笔、流水 {unmatched_bank_left:,} 笔"
        + (f"；账上无对应月/方向的流水 {no_block_rows:,} 笔" if no_block_rows else "")
        + (f"；没配上科目的流水 {unpaired_rows:,} 笔" if unpaired_rows else ""),
        *([f"其中 {gl_without_flow:,} 笔序时账所在科目没有上传流水（整段无法核对）"]
          if gl_without_flow else []),
        f"复核：确认未达 {confirmed} 条"
        + (f"，候选不足按未达落表 {len(applied['clamped'])} 条" if applied["clamped"] else ""),
    ]
    alignment = (ctx.facts("match").get("amount_alignment")
                 or ctx.facts("read").get("amount_alignment") or {})
    original_rows = int(alignment.get("original_rows") or 0)
    fallback_rows = int(alignment.get("fallback_rows") or 0)
    unaligned_rows = int(alignment.get("unaligned_rows") or 0)
    if original_rows or unaligned_rows:
        summary.append(
            f"金额口径：按原币核对 {original_rows:,} 条原始银行行；本币回退 {fallback_rows:,} 条"
            + (f"；无法对齐 {unaligned_rows:,} 条未参与匹配" if unaligned_rows else ""))
    warnings = list(pairing.get("warnings") or [])
    for warning in _alignment_warnings(alignment):
        if warning not in warnings:
            warnings.append(warning)
    match_facts = ctx.facts("match")
    match_groups = match_facts.get("match_groups") or {}
    parent_groups = int(match_facts.get("parent_view_groups") or 0)
    detail_groups = int(match_facts.get("detail_view_groups") or 0)
    balance_stats = {key: int(match_facts.get(key) or 0)
                     for key in ("balance_only_groups", "balance_only_gl_rows",
                                 "balance_only_bank_rows")}
    balance_only = balance_stats["balance_only_groups"]
    ambiguous = int(match_facts.get("ambiguous_groups") or 0)
    low = int(match_facts.get("low_confidence") or 0)
    if balance_only:
        summary.append(f"仅总额相符 {balance_only:,} 组（序时账 "
                       f"{balance_stats['balance_only_gl_rows']:,} 笔、"
                       f"流水 {balance_stats['balance_only_bank_rows']:,} 笔）")
    if ambiguous:
        summary.append(f"存在同分方案 {ambiguous:,} 组（核对结果按「类型」筛选）")
    if parent_groups:
        summary.append(f"按原始父行整体解释 {parent_groups:,} 组；"
                       f"其余多笔/拆分口径见核对结果「口径」列")
    if low:
        summary.append(f"其中 {low:,} 项是纯时间窗口兜底匹配（导出「匹配方式」列可筛）")

    facts = {
        "accounts": len(pairing.get("accounts") or []),
        "matched_rows": len(matched_rows),
        "matched_bank_rows": matched_bank,
        "match_groups": match_groups,
        "parent_view_groups": parent_groups,
        "detail_view_groups": detail_groups,
        **balance_stats,
        "ambiguous_groups": ambiguous,
        "ai_pairs": len(applied["pairs"]),
        "unmatched_gl": unmatched_gl_left,
        "unmatched_bank": unmatched_bank_left,
        "gl_without_flow": gl_without_flow,
        "bank_without_gl": no_block_rows,
        "unpaired_bank_rows": unpaired_rows,
        "confirmed_unsettled": confirmed,
        "decisions_ignored": len(applied["ignored"]),
        "decisions_clamped": len(applied["clamped"]),
        "warnings": warnings,
        "amount_alignment": alignment,
        "summary": summary,
        "export": {"format": written.fmt, "seconds": written.seconds,
                   "hint": written.hint},
        "files": written.paths,
    }
    ctx.log("  " + "；".join(summary[:2]))
    return StageResult(
        artifacts={"result": written.paths.get("核对结果"),
                   **{f"sheet:{key}": value for key, value in written.paths.items()}},
        facts=facts)
