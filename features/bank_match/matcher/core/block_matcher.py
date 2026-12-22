"""块内匹配：六阶段提供初始方案，冲突候选由整体求解器联合选择。

调用方把账和流水切成 `(科目, 年-月, 收支)` 块后，本模块只做块内撮合。输入两边
的金额都站在银行存款一侧（收入侧为正、支出侧为负），块内实际只比较绝对金额。
每一笔流水和每一条账最多属于一个关系组。初始方案由以下规则生成：

    阶段  方法（method）                         谁能配谁 / 核心约束
    1     csr_1v1                             金额、日期都过的严格 1v1；跳过同凭证同客商
                                               的多条账、同客商的多笔流水，留给聚合
    2     gl_agg1 … gl_agg5                   多笔账凑一笔流水：按流水金额降序，
                                               组内账按摘要/日期/客商/凭证逐级放宽分组
    3     csr_agg1 … csr_agg4                  多笔流水凑一笔账：动态选候选最少的账，
                                               组内流水按摘要/日期/交易方逐级放宽分组
    4     csr_1v1_backtrack                   清除占用后的残差池再做一次严格 1v1
    5     dp_subset / backtrack_subset         子集和 DP（小集合再回溯）：流水凑账
          gl_dp_subset / gl_backtrack_subset   反向：账凑流水
    6     wild_bank_* / wild_gl_*             纯时间窗兜底聚合（同日 / ±2天 / ±7天 /
                                               ±31天），只收多笔凑一笔，导出标低置信

客商相似度（`NameVectorizer`）只负责「同金额多候选打分」，不改变金额/日期硬约束；
单候选时各阶段直接收下，不走阈值淘汰。阶段 2 按相似度均值选组，阶段 3 用
`select_best_match`（多组时低于 0.6 则降到下一级聚合）。各阶段按固定顺序执行，
整个初始方案生成后，仍可由整体求解器替换其中互相争用明细的组。
"""
from __future__ import annotations

from collections import defaultdict
from typing import Any, Dict, Iterable, List, Optional, Sequence, Set, Tuple

from features.bank_match.matcher.core.similarity_filter import select_best_match
from features.bank_match.matcher.core.subset_sum import subset_sum_dp_with_fallback
from .global_solver import MatchGroup, balanced_residual, improve_groups
from ..models.bank_statement import BankEntry
from ..models.journal import JournalEntry

Match = Tuple[JournalEntry, List[BankEntry], str]


def solve_block(
    gl_entries: Sequence[JournalEntry],
    bank_entries: Sequence[BankEntry],
    tol: float = 0.01,
    date_window_days: int = 31,
    dynamic_greedy: bool = True,
    vectorizer=None,
) -> Tuple[List[MatchGroup], List[JournalEntry], List[BankEntry]]:
    """在同一科目、月份、方向内同时考虑原始父行与对方分摊，选择一套口径。

    六阶段贪心只为旧的分摊明细生成初始方案；父行整体只作为追加候选进入全局
    选择，不能被旧贪心提前占用。一旦某个父行整体入选，它的分摊子行不再作为
    未匹配项重复报出；反过来选了明细，父行整体也不再冒充一条未配账载。
    """
    parent_entries = [
        row for row in gl_entries
        if getattr(row, "allocation_view", "") == "parent"
    ]
    legacy_gl = [row for row in gl_entries if row not in parent_entries]
    initial_matches = _initial_matches(
        legacy_gl, bank_entries, tol, date_window_days, dynamic_greedy, vectorizer
    )
    # 初始方案中共享同一组流水的账行构成一个关系。后续可以整体替换该关系。
    seed_groups = defaultdict(list)
    for gl, banks, method in initial_matches:
        seed_groups[tuple(banks), method].append(gl)
    baseline = [MatchGroup(tuple(gls), banks, method)
                for (banks, method), gls in seed_groups.items()]
    groups = improve_groups(
        gl_entries, bank_entries, baseline, date_window_days,
        vectorizer, _gl_agg_key, _bank_agg_key,
    )
    used_gl = {row.idx for group in groups for row in group.gl}
    used_bank = {row.idx for group in groups for row in group.bank}
    selected_parent_sources = {
        int(row.source_idx if row.source_idx is not None else row.idx)
        for group in groups for row in group.gl
        if getattr(row, "allocation_view", "") == "parent"
    }
    # 父行整体已定案时，其子行是同一笔钱的内部构成，不算未达；父行本身只是
    # 一个候选视角，没入选也不能作为重复的 GL 行报出。
    unmatched_gl = [
        row for row in legacy_gl
        if row.idx not in used_gl
        and int(row.source_idx if row.source_idx is not None else row.idx)
        not in selected_parent_sources
    ]
    unmatched_bank = [row for row in bank_entries if row.idx not in used_bank]
    residual = balanced_residual(unmatched_gl, unmatched_bank, date_window_days)
    if residual:
        return [*groups, residual], [], []
    return groups, unmatched_gl, unmatched_bank


def _initial_matches(
    gl_entries: Sequence[Any],
    bank_entries: Sequence[Any],
    tol: float = 0.01,
    date_window_days: int = 31,
    dynamic_greedy: bool = True,
    vectorizer=None,
) -> List[Match]:
    """六阶段规则生成可行初始匹配。"""
    state = _BlockState(list(gl_entries), list(bank_entries))
    grouped_gl_ids, grouped_bank_ids = _one_to_one_skip_sets(state.gls, state.banks)

    state.add_matches(_phase1_exact_one_to_one(
        state, grouped_gl_ids, grouped_bank_ids, tol, date_window_days, vectorizer
    ))
    if state.unmatched_gl() and state.unmatched_bank():
        state.add_matches(_phase2_gl_entries_fit_bank(
            state.unmatched_gl(), state.unmatched_bank(),
            tol, date_window_days, vectorizer,
        ))
    if state.unmatched_gl() and state.unmatched_bank():
        _phase3_banks_fit_gl(
            state, grouped_gl_ids, tol, date_window_days,
            dynamic_greedy, vectorizer,
        )
    if state.unmatched_gl() and state.unmatched_bank():
        state.add_matches(_phase4_residual_one_to_one(
            state.unmatched_gl(), state.unmatched_bank(),
            tol, date_window_days, vectorizer,
        ))
    if state.unmatched_gl() and state.unmatched_bank():
        _phase5_subset_sum(state, tol, date_window_days, vectorizer)
    if state.unmatched_gl() and state.unmatched_bank():
        state.add_matches(_wild_banks_fit_gl(
            state.unmatched_gl(), state.unmatched_bank(), tol, vectorizer
        ))
        if state.unmatched_gl() and state.unmatched_bank():
            state.add_matches(_wild_gl_entries_fit_bank(
                state.unmatched_gl(), state.unmatched_bank(), tol, vectorizer
            ))
    return state.matches


class _BlockState:
    """块内占用情况：哪些账已配、哪些流水已被拿走。"""

    def __init__(self, gls: List[Any], banks: List[Any]):
        self.gls = gls
        self.banks = banks
        self.matches: List[Match] = []
        self.used_banks = [False] * len(banks)
        self.matched_gl_ids: Set[int] = set()

    def unmatched_gl(self) -> List[Any]:
        return [entry for entry in self.gls if id(entry) not in self.matched_gl_ids]

    def unmatched_bank(self) -> List[Any]:
        return [bank for i, bank in enumerate(self.banks) if not self.used_banks[i]]

    def mark_bank_used(self, bank_entry) -> None:
        for i, bank in enumerate(self.banks):
            if bank is bank_entry:
                self.used_banks[i] = True
                return

    def add_match(self, gl_entry, bank_entries: List[Any], method: str) -> None:
        self.matches.append((gl_entry, bank_entries, method))
        self.matched_gl_ids.add(id(gl_entry))
        for bank in bank_entries:
            self.mark_bank_used(bank)

    def add_matches(self, new_matches: Iterable[Match]) -> None:
        for gl_entry, bank_entries, method in new_matches:
            self.add_match(gl_entry, bank_entries, method)


# ============================================================================
# 通用判断 / 择优
# ============================================================================

def _amount_match(left: float, right: float, tol: float) -> bool:
    return abs(left - right) <= tol


def _has_party_info(gl_entry) -> bool:
    parties = getattr(gl_entry, "counterparties", None)
    if parties:
        return True
    return bool(getattr(gl_entry, "customer_name", ""))


def _gl_date(entry):
    return getattr(entry, "entry_date", None) or getattr(entry, "tx_date", None)


def _bank_date(entry):
    return getattr(entry, "tx_date", None) or getattr(entry, "entry_date", None)


def _select_best_1v1(gl_entry, candidates: List[Any], vectorizer=None):
    """同额同窗的多个 1v1 候选中选一：全角括号归一后的精确名 → 包含 → 余弦。"""
    if len(candidates) == 1:
        return candidates[0]

    parties = getattr(gl_entry, "counterparties", None)
    if parties:
        gl_names = [p.lower().replace("(", "（").replace(")", "）")
                    for p in parties if p]
    else:
        name = getattr(gl_entry, "customer_name", "") or ""
        gl_names = ([name.lower().replace("(", "（").replace(")", "）")]
                    if name else [])
    if not gl_names:
        return candidates[0]

    bank_names = {}
    for bank in candidates:
        bank_names[id(bank)] = (
            (getattr(bank, "counter_party", "") or "")
            .lower().replace("(", "（").replace(")", "）")
        )
    # 第一档：名称完全一致
    for bank in candidates:
        bank_name = bank_names[id(bank)]
        for gl_name in gl_names:
            if gl_name and bank_name and gl_name == bank_name:
                return bank
    # 第二档：互相包含（简称 / 全称）
    for bank in candidates:
        bank_name = bank_names[id(bank)]
        for gl_name in gl_names:
            if gl_name and bank_name and (gl_name in bank_name or bank_name in gl_name):
                return bank
    # 第三档：余弦最高者；无可靠候选时仍退回第一个（金额与日期已过关）
    if vectorizer:
        best = select_best_match(gl_entry, [[bank] for bank in candidates], vectorizer)
        if best:
            return best[0][0]
    return candidates[0]


def _candidate_banks(
    gl_entry,
    bank_list: List[Any],
    bank_used: List[bool],
    tol: float,
    time_window_days: int,
) -> List[Any]:
    """为一笔账筛未占用流水：`|bank| <= |gl| + tol` 且日期差不超过窗口。

    金额上限只限制单笔流水不超过目标账金额，多笔流水由阶段 3 聚合；这是块内稀疏
    候选集（文档里叫 CSR）的构建规则。日期任一边缺失时不限日期。
    """
    gl_date = _gl_date(gl_entry)
    gl_amount = abs(gl_entry.amount) if hasattr(gl_entry, "amount") else 0
    candidates: List[Any] = []
    for i, bank in enumerate(bank_list):
        if bank_used[i]:
            continue
        bank_date = _bank_date(bank)
        bank_amount = abs(bank.amount) if hasattr(bank, "amount") else float("inf")
        if bank_amount > gl_amount + tol:
            continue
        if gl_date and bank_date and abs((gl_date - bank_date).days) > time_window_days:
            continue
        candidates.append(bank)
    return candidates


# ============================================================================
# 阶段 1：严格一对一（同凭证同客商的多条账、同客商的多笔流水先让给聚合）
# ============================================================================

def _one_to_one_skip_sets(gls: Sequence[Any], banks: Sequence[Any]):
    """算出阶段 1 要跳过的账/流水，返回 `(grouped_gl_ids, grouped_bank_ids)`。"""
    counts: Dict[Tuple[str, str], int] = defaultdict(int)
    for gl in gls:
        parties = getattr(gl, "counterparties", None)
        if parties:
            for party in parties:
                counts[(gl.voucher_no, party)] += 1

    grouped_gl_ids: Set[int] = set()
    for gl in gls:
        parties = getattr(gl, "counterparties", None)
        if parties:
            for party in parties:
                if counts.get((gl.voucher_no, party), 0) > 1:
                    grouped_gl_ids.add(id(gl))
                    break
        else:
            abstract = getattr(gl, "abstract", "") or ""
            if abstract:
                counts[(gl.voucher_no, f"__abstract__{abstract}")] += 1
    for gl in gls:
        if id(gl) in grouped_gl_ids:
            continue
        parties = getattr(gl, "counterparties", None)
        if not parties:
            abstract = getattr(gl, "abstract", "") or ""
            if abstract and counts.get((gl.voucher_no, f"__abstract__{abstract}"), 0) > 1:
                grouped_gl_ids.add(id(gl))

    bank_party_counts: Dict[str, int] = defaultdict(int)
    for bank in banks:
        party = getattr(bank, "counter_party", "")
        if party:
            bank_party_counts[party] += 1
    grouped_bank_ids = {
        id(bank) for bank in banks
        if getattr(bank, "counter_party", "")
        and bank_party_counts[getattr(bank, "counter_party", "")] > 1
    }
    return grouped_gl_ids, grouped_bank_ids


def _phase1_exact_one_to_one(
    state: _BlockState,
    grouped_gl_ids: Set[int],
    grouped_bank_ids: Set[int],
    tol: float,
    time_window_days: int,
    vectorizer,
) -> List[Match]:
    matches: List[Match] = []
    bank_used = [False] * len(state.banks)
    for gl in state.gls:
        if id(gl) in grouped_gl_ids:
            continue
        candidates = _candidate_banks(
            gl, state.banks, bank_used, tol, time_window_days
        )
        one_to_one = [
            bank for bank in candidates
            if _amount_match(abs(gl.amount), abs(bank.amount), tol)
            and id(bank) not in grouped_bank_ids
        ]
        if not one_to_one:
            continue
        bank = _select_best_1v1(gl, one_to_one, vectorizer)
        for i, item in enumerate(state.banks):
            if item is bank:
                bank_used[i] = True
                break
        matches.append((gl, [bank], "csr_1v1"))
    return matches


# ============================================================================
# 阶段 2：多笔账凑一笔流水（gl_agg1 … gl_agg5）
# ============================================================================

def _gl_agg_key(gl_entry, level: int) -> tuple:
    date_text = str(_gl_date(gl_entry) or "")
    abstract = getattr(gl_entry, "abstract", "") or ""
    parties = getattr(gl_entry, "counterparties", None)
    parties_text = ("，".join(parties) if parties
                    else (getattr(gl_entry, "customer_name", "") or ""))
    amount = round(gl_entry.amount, 2)
    voucher_no = getattr(gl_entry, "voucher_no", "") or ""
    if level == 1:
        return abstract, date_text, parties_text, amount
    if level == 2:
        return abstract, date_text, parties_text
    if level == 3:
        return date_text, parties_text
    if level == 4:
        return (parties_text,)
    return (voucher_no,)


def _gl_group_close_to_bank(gl_entries: Sequence[Any], bank_entry, window: int) -> bool:
    """账组只看组内**最晚**记账日与流水日的距离（原算法口径）。"""
    bank_date = _bank_date(bank_entry)
    gl_dates = [d for d in (_gl_date(gl) for gl in gl_entries) if d is not None]
    if bank_date and gl_dates:
        if abs((bank_date - max(gl_dates)).days) > window:
            return False
    return True


def _gl_group_bank_similarity(
    gl_entries: Sequence[Any], bank_entry, vectorizer
) -> float:
    """一组账里的所有客商与流水交易方的余弦均值（阶段 2 多组择优）。"""
    bank_party = getattr(bank_entry, "counter_party", "") or ""
    if not bank_party or not vectorizer:
        return 0.0
    total = 0.0
    count = 0
    for gl in gl_entries:
        parties = getattr(gl, "counterparties", None)
        if parties:
            for party in parties:
                if party:
                    total += vectorizer.cosine_similarity(party, bank_party)
                    count += 1
        else:
            name = getattr(gl, "customer_name", "")
            if name:
                total += vectorizer.cosine_similarity(name, bank_party)
                count += 1
    return total / count if count > 0 else 0.0


def _phase2_gl_entries_fit_bank(
    unmatched_gl: Sequence[Any],
    unmatched_bank: Sequence[Any],
    tol: float,
    time_window_days: int,
    vectorizer,
) -> List[Match]:
    """按流水金额从大到小，为每笔流水在未占用账中找同键金额之和相等的组。"""
    matches: List[Match] = []
    used_gl: Set[int] = set()
    sorted_banks = sorted(
        unmatched_bank, key=lambda bank: abs(bank.amount), reverse=True
    )
    for bank in sorted_banks:
        target = abs(bank.amount)
        available_indices = [
            i for i in range(len(unmatched_gl)) if i not in used_gl
        ]
        available_gls = [unmatched_gl[i] for i in available_indices]
        if not available_gls:
            continue

        for level in range(1, 6):
            groups: Dict[tuple, List[Tuple[int, Any]]] = defaultdict(list)
            for local_index, gl in enumerate(available_gls):
                groups[_gl_agg_key(gl, level)].append((local_index, gl))

            valid_groups: List[Tuple[List[int], List[Any]]] = []
            for group_list in groups.values():
                indices = [item[0] for item in group_list]
                entries = [item[1] for item in group_list]
                total = sum(abs(gl.amount) for gl in entries)
                if not _amount_match(total, target, tol):
                    continue
                if not _gl_group_close_to_bank(entries, bank, time_window_days):
                    continue
                valid_groups.append((indices, entries))
            if not valid_groups:
                continue

            if len(valid_groups) == 1 or not vectorizer:
                indices, entries = valid_groups[0]
            else:
                best_position = 0
                best_score = -1.0
                for position, (_indices, candidate_entries) in enumerate(valid_groups):
                    score = _gl_group_bank_similarity(candidate_entries, bank, vectorizer)
                    if score > best_score:
                        best_score = score
                        best_position = position
                indices, entries = valid_groups[best_position]

            for local_index in indices:
                used_gl.add(available_indices[local_index])
            for gl in entries:
                matches.append((gl, [bank], f"gl_agg{level}"))
            break
    return matches


# ============================================================================
# 阶段 3：多笔流水凑一笔账（csr_agg1 … csr_agg4，动态贪心）
# ============================================================================

def _bank_agg_key(bank_entry, level: int) -> tuple:
    date_text = (bank_entry.tx_date.strftime("%Y-%m-%d")
                 if hasattr(bank_entry, "tx_date") else "")
    abstract = getattr(bank_entry, "abstract", "")
    party = getattr(bank_entry, "counter_party", "")
    amount = round(bank_entry.amount, 2)
    if level == 1:
        return abstract, date_text, party, amount
    if level == 2:
        return abstract, date_text, party
    if level == 3:
        return date_text, party
    return (party,)


def _try_gl_target_aggregation(
    gl_entry,
    candidates: Sequence[Any],
    tol: float,
    vectorizer,
    grouped_gl_ids: Set[int],
) -> Optional[Tuple[List[Any], str]]:
    """在一笔账的候选流水里按 1→4 级分组，求能凑成账金额的一组流水。"""
    gl_amount = abs(gl_entry.amount)
    has_party = _has_party_info(gl_entry)
    is_grouped = bool(grouped_gl_ids and id(gl_entry) in grouped_gl_ids)
    for level in range(1, 5):
        groups: Dict[tuple, List[Any]] = defaultdict(list)
        for bank in candidates:
            groups[_bank_agg_key(bank, level)].append(bank)
        valid_groups: List[List[Any]] = []
        for group in groups.values():
            total = sum(abs(bank.amount) for bank in group)
            if not _amount_match(gl_amount, total, tol):
                continue
            # 阶段 1 因「同凭证同客商多条账」跳过的，不允许靠单笔流水分组绕过。
            if is_grouped and len(group) < 2:
                continue
            valid_groups.append(group)
        if not valid_groups:
            continue
        if vectorizer and has_party:
            best = select_best_match(gl_entry, valid_groups, vectorizer)
            if best:
                return best[0], f"csr_agg{level}"
            # 最高相似度不足 0.6：本级别不硬配，继续放宽到下一级。
            continue
        return valid_groups[0], f"csr_agg{level}"
    return None


def _phase3_banks_fit_gl(
    state: _BlockState,
    grouped_gl_ids: Set[int],
    tol: float,
    time_window_days: int,
    dynamic_greedy: bool,
    vectorizer,
) -> None:
    remaining = [
        i for i, gl in enumerate(state.gls) if id(gl) not in state.matched_gl_ids
    ]
    while remaining:
        if dynamic_greedy:
            best_index = None
            best_candidates: Optional[List[Any]] = None
            best_count = float("inf")
            for index in remaining:
                candidates = _candidate_banks(
                    state.gls[index], state.banks, state.used_banks,
                    tol, time_window_days,
                )
                if len(candidates) < best_count:
                    best_count = len(candidates)
                    best_index = index
                    best_candidates = candidates
            if best_index is None or best_count == 0:
                if best_index is not None:
                    remaining.remove(best_index)
                continue
            gl = state.gls[best_index]
            candidates = best_candidates or []
            remaining.remove(best_index)
        else:
            index = remaining.pop(0)
            gl = state.gls[index]
            candidates = _candidate_banks(
                gl, state.banks, state.used_banks, tol, time_window_days
            )
            if not candidates:
                continue

        result = _try_gl_target_aggregation(
            gl, candidates, tol, vectorizer, grouped_gl_ids
        )
        if result is not None:
            matched_banks, method = result
            state.add_match(gl, matched_banks, method)


# ============================================================================
# 阶段 4：残差池再试严格一对一（csr_1v1_backtrack）
# ============================================================================

def _phase4_residual_one_to_one(
    unmatched_gl: Sequence[Any],
    unmatched_bank: Sequence[Any],
    tol: float,
    time_window_days: int,
    vectorizer,
) -> List[Match]:
    matches: List[Match] = []
    used_bank_positions: Set[int] = set()
    for gl in unmatched_gl:
        candidates: List[Tuple[int, Any]] = []
        gl_amount = abs(gl.amount)
        gl_date = _gl_date(gl)
        for bank_position, bank in enumerate(unmatched_bank):
            if bank_position in used_bank_positions:
                continue
            if not _amount_match(gl_amount, abs(bank.amount), tol):
                continue
            bank_date = _bank_date(bank)
            if gl_date and bank_date and abs((gl_date - bank_date).days) > time_window_days:
                continue
            candidates.append((bank_position, bank))
        if not candidates:
            continue
        selected = _select_best_1v1(gl, [bank for _position, bank in candidates], vectorizer)
        for bank_position, bank in candidates:
            if bank is selected:
                matches.append((gl, [bank], "csr_1v1_backtrack"))
                used_bank_positions.add(bank_position)
                break
    return matches


# ============================================================================
# 阶段 5：子集和 DP（双向；每个目标只取求解器返回的第一个组合）
# ============================================================================

def _phase5_subset_sum(state: _BlockState, tol: float, time_window_days: int, vectorizer) -> None:
    state.add_matches(_dp_banks_fit_gl(
        state.unmatched_gl(), state.unmatched_bank(),
        tol, time_window_days, vectorizer,
    ))
    if state.unmatched_gl() and state.unmatched_bank():
        state.add_matches(_dp_gl_entries_fit_bank(
            state.unmatched_gl(), state.unmatched_bank(),
            tol, time_window_days, vectorizer,
        ))


def _dp_banks_fit_gl(
    gl_entries: Sequence[Any],
    bank_entries: Sequence[Any],
    tol: float,
    time_window_days: int,
    vectorizer,
) -> List[Match]:
    matches: List[Match] = []
    used_bank_positions: Set[int] = set()
    matched_gl_positions: Set[int] = set()
    for gl_position, gl in enumerate(gl_entries):
        if gl_position in matched_gl_positions:
            continue
        available_positions = [
            i for i in range(len(bank_entries)) if i not in used_bank_positions
        ]
        amounts = [abs(bank_entries[i].amount) for i in available_positions]
        if not amounts:
            continue
        combo, method = subset_sum_dp_with_fallback(
            amounts, abs(gl.amount), tol, max_size=8
        )
        if combo is None:
            continue
        combo_entries = [bank_entries[available_positions[i]] for i in combo]
        gl_date = _gl_date(gl)
        if gl_date:
            bank_dates = [d for d in (_bank_date(bank) for bank in combo_entries)
                          if d is not None]
            # 只检查组内最早流水日；不满足也不换下一个组合，直接留给后面的账。
            if bank_dates and abs((gl_date - min(bank_dates)).days) > time_window_days:
                continue
        if vectorizer and _has_party_info(gl):
            # 单个组合直接收下；保留该调用以与原相似度扩展点一致。
            if not select_best_match(gl, [combo_entries], vectorizer):
                continue
        for local_index in combo:
            used_bank_positions.add(available_positions[local_index])
        matches.append((gl, combo_entries, method))
        matched_gl_positions.add(gl_position)
    return matches


def _gl_group_can_match_bank(
    gl_entries: Sequence[Any],
    bank_entry,
    time_window_days: int,
    vectorizer,
) -> bool:
    """账凑流水时验证日期（取组内最晚账期）和逐条账的客商。"""
    if not _gl_group_close_to_bank(gl_entries, bank_entry, time_window_days):
        return False
    if vectorizer:
        for gl in gl_entries:
            if _has_party_info(gl):
                if not select_best_match(gl, [[bank_entry]], vectorizer):
                    return False
    return True


def _dp_gl_entries_fit_bank(
    gl_entries: Sequence[Any],
    bank_entries: Sequence[Any],
    tol: float,
    time_window_days: int,
    vectorizer,
) -> List[Match]:
    matches: List[Match] = []
    used_gl_positions: Set[int] = set()
    for bank in bank_entries:
        available_positions = [
            i for i in range(len(gl_entries)) if i not in used_gl_positions
        ]
        amounts = [abs(gl_entries[i].amount) for i in available_positions]
        if not amounts:
            continue
        combo, method = subset_sum_dp_with_fallback(
            amounts, abs(bank.amount), tol, max_size=8
        )
        if combo is None:
            continue
        combo_entries = [gl_entries[available_positions[i]] for i in combo]
        if not _gl_group_can_match_bank(
            combo_entries, bank, time_window_days, vectorizer
        ):
            continue
        for local_index in combo:
            used_gl_positions.add(available_positions[local_index])
        for gl in combo_entries:
            matches.append((gl, [bank], f"gl_{method}"))
    return matches


# ============================================================================
# 阶段 6：纯时间窗兜底聚合（wild_*）
# ============================================================================

_TIME_LEVELS_BANK = (
    (0, "wild_bank_sameday", False),
    (2, "wild_bank_2d", True),
    (7, "wild_bank_7d", False),
    (31, "wild_bank_month", False),
)
_TIME_LEVELS_GL = (
    (0, "wild_gl_sameday", False),
    (2, "wild_gl_2d", True),
    (7, "wild_gl_7d", False),
    (31, "wild_gl_month", False),
)


def _merge_date_groups(date_groups: dict, max_diff: int, same_month: bool = False) -> list:
    """把相邻日期差 ≤ max_diff 的日期链式并组；same_month 时跨自然月就断开。"""
    sorted_dates = sorted(date_groups.keys())
    if not sorted_dates:
        return []
    clusters: List[List[Any]] = []
    cluster_start = 0
    for i in range(1, len(sorted_dates)):
        gap_too_large = (sorted_dates[i] - sorted_dates[i - 1]).days > max_diff
        cross_month = same_month and (sorted_dates[i].month != sorted_dates[i - 1].month)
        if gap_too_large or cross_month:
            clusters.append(sorted_dates[cluster_start:i])
            cluster_start = i
    clusters.append(sorted_dates[cluster_start:])
    result: List[List[Any]] = []
    for cluster_dates in clusters:
        merged_group: List[Any] = []
        for day in cluster_dates:
            merged_group.extend(date_groups[day])
        result.append(merged_group)
    return result


def _wild_banks_fit_gl(
    gl_entries: Sequence[Any],
    bank_entries: Sequence[Any],
    tol: float,
    vectorizer,
) -> List[Match]:
    """按流水交易日把同窗口的未匹配流水串组，组内**至少两笔**合计等于一笔账。

    时间窗从 0 天逐步拉到 31 天；每一级只取仍未被更小窗口拿走的流水。日期约束只
    施加在流水自身，待匹配的账不受时间窗口限制——因此结果是低置信兜底。
    """
    matches: List[Match] = []
    used_bank_positions: Set[int] = set()
    matched_gl_positions: Set[int] = set()
    for max_diff, method, same_month in _TIME_LEVELS_BANK:
        date_groups: Dict[Any, List[Tuple[int, Any]]] = {}
        for position, bank in enumerate(bank_entries):
            if position in used_bank_positions:
                continue
            bank_date = _bank_date(bank)
            if bank_date is None:
                continue
            date_groups.setdefault(bank_date, []).append((position, bank))
        if not date_groups:
            continue
        merged = _merge_date_groups(date_groups, max_diff, same_month)
        gl_sorted = sorted(
            [(i, gl) for i, gl in enumerate(gl_entries) if i not in matched_gl_positions],
            key=lambda item: abs(item[1].amount), reverse=True,
        )
        for group in merged:
            if len(group) < 2:
                continue
            total = sum(abs(bank.amount) for _position, bank in group)
            for gl_position, gl in gl_sorted:
                if not _amount_match(total, abs(gl.amount), tol):
                    continue
                bank_group = [bank for _position, bank in group]
                if vectorizer and _has_party_info(gl):
                    if not select_best_match(gl, [bank_group], vectorizer):
                        continue
                for position, _bank in group:
                    used_bank_positions.add(position)
                matches.append((gl, bank_group, method))
                matched_gl_positions.add(gl_position)
                gl_sorted = [
                    (gl_i, gl_entry) for gl_i, gl_entry in gl_sorted
                    if gl_i != gl_position
                ]
                break
    return matches


def _wild_gl_entries_fit_bank(
    gl_entries: Sequence[Any],
    bank_entries: Sequence[Any],
    tol: float,
    vectorizer,
) -> List[Match]:
    """按记账日把同窗口的未匹配账串组，组内**至少两笔**合计等于一笔流水。"""
    matches: List[Match] = []
    used_gl_positions: Set[int] = set()
    matched_bank_positions: Set[int] = set()
    for max_diff, method, same_month in _TIME_LEVELS_GL:
        date_groups: Dict[Any, List[Tuple[int, Any]]] = {}
        for position, gl in enumerate(gl_entries):
            if position in used_gl_positions:
                continue
            gl_date = _gl_date(gl)
            if gl_date is None:
                continue
            date_groups.setdefault(gl_date, []).append((position, gl))
        if not date_groups:
            continue
        merged = _merge_date_groups(date_groups, max_diff, same_month)
        bank_sorted = sorted(
            [(i, bank) for i, bank in enumerate(bank_entries)
             if i not in matched_bank_positions],
            key=lambda item: abs(item[1].amount), reverse=True,
        )
        for group in merged:
            if len(group) < 2:
                continue
            total = sum(abs(gl.amount) for _position, gl in group)
            for bank_position, bank in bank_sorted:
                if not _amount_match(total, abs(bank.amount), tol):
                    continue
                gl_group = [gl for _position, gl in group]
                if vectorizer:
                    ok = True
                    for gl in gl_group:
                        if _has_party_info(gl):
                            if not select_best_match(gl, [[bank]], vectorizer):
                                ok = False
                                break
                    if not ok:
                        continue
                for position, _gl in group:
                    used_gl_positions.add(position)
                for gl in gl_group:
                    matches.append((gl, [bank], method))
                matched_bank_positions.add(bank_position)
                bank_sorted = [
                    (bank_i, item) for bank_i, item in bank_sorted
                    if bank_i != bank_position
                ]
                break
    return matches
