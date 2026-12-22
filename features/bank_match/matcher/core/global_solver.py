"""在互相争用明细的候选关系中选择一组不重叠的配对。"""
from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, replace
from functools import lru_cache
from itertools import chain, combinations, product

from ..models.bank_statement import BankEntry
from ..models.journal import JournalEntry
from .amount_alignment import CURRENCY_ORIGINAL, currency_key

# 组合只在小范围枚举。整月仍可按金额索引检索单笔和业务分组。
MAX_SUBSET_SCOPE = 16
MAX_SUBSET_SIZE = 8
MAX_AMOUNT_COMBINATIONS = 2_048
MAX_AMOUNT_CHECKS = 100_000
MAX_COMPONENT_BITS = 64
MAX_SEARCH_STATES = 300_000
BALANCE_ONLY = "balance_only"
VIEW_PARENT = "parent"


@dataclass(frozen=True)
class MatchGroup:
    gl: tuple[JournalEntry, ...]
    bank: tuple[BankEntry, ...]
    method: str
    ambiguous: bool = False
    view: str = ""                  # "" 旧/普通明细；parent 原始父行整体；detail 分摊明细

    @property
    def key(self) -> tuple[tuple[int, ...], tuple[int, ...]]:
        return (tuple(sorted(row.idx for row in self.gl)),
                tuple(sorted(row.idx for row in self.bank)))


def cents(row: JournalEntry | BankEntry) -> int:
    return round(abs(row.amount) * 100)


def _comparable_currency(gl: tuple[JournalEntry, ...], bank: tuple[BankEntry, ...]) -> bool:
    units = {currency_key(row.currency) for row in chain(gl, bank)}
    return len(units - {"", CURRENCY_ORIGINAL}) <= 1


def _span(group: MatchGroup) -> int:
    gl_days = [row.entry_date for row in group.gl if row.entry_date]
    bank_days = [row.tx_date for row in group.bank if row.tx_date]
    if not gl_days or not bank_days:
        return 0
    return max((max(gl_days) - min(bank_days)).days,
               (max(bank_days) - min(gl_days)).days)


def _normalize(value: str | None) -> str:
    return "".join((value or "").casefold().split())


def _is_parent(row: JournalEntry) -> bool:
    return getattr(row, "allocation_view", "") == VIEW_PARENT


def _raw_source(row: JournalEntry) -> int:
    value = getattr(row, "source_idx", None)
    return int(value) if value is not None else int(row.idx)


def _parent_sources(rows) -> set[int]:
    return {_raw_source(row) for row in rows if _is_parent(row)}


def _is_detail(row: JournalEntry, parent_sources: set[int]) -> bool:
    return not _is_parent(row) and _raw_source(row) in parent_sources


def _gl_view_ok(rows, parent_sources: set[int]) -> bool:
    """一个候选块不能一边用父行整体、一边又拿另一父行的分摊碎片。"""
    has_parent = any(_is_parent(row) for row in rows)
    has_detail = any(_is_detail(row, parent_sources) for row in rows)
    return not (has_parent and has_detail)


def _group_view(rows, parent_sources: set[int]) -> str:
    if any(_is_parent(row) for row in rows):
        return VIEW_PARENT
    if any(_is_detail(row, parent_sources) for row in rows):
        return "detail"
    return ""


def _shared_evidence(group: MatchGroup, similarity) -> int:
    summaries = {_normalize(row.abstract) for row in (*group.gl, *group.bank)}
    same_summary = len(summaries) == 1 and "" not in summaries
    gl_names = [{_normalize(name) for name in (row.counterparties or [row.customer_name])} - {""}
                for row in group.gl]
    bank_names = [_normalize(row.counter_party) for row in group.bank]
    gl_hits, bank_hits = set(), set()
    for gl_pos, names in enumerate(gl_names):
        for bank_pos, name in enumerate(bank_names):
            if name and (name in names or any(similarity(left, name) >= 0.6 for left in names)):
                gl_hits.add(gl_pos)
                bank_hits.add(bank_pos)
    same_party = len(gl_hits) == len(group.gl) and len(bank_hits) == len(group.bank)
    return int(same_summary) + int(same_party)


def _score(group: MatchGroup, similarity) -> tuple[int, ...]:
    # 先比覆盖金额，再比实际消掉的银行流水笔数。不能按 GL 成员数计分：同一父行
    # 拆成越多分摊碎片，成员数越虚高，会把“整笔父行 ↔ 一笔流水”挤掉。
    left, right = len(group.gl) - 1, len(group.bank) - 1
    gl_amount = sum(map(cents, group.gl))
    bank_amount = sum(map(cents, group.bank))
    return (min(gl_amount, bank_amount), len(group.bank),
            -abs(gl_amount - bank_amount), _shared_evidence(group, similarity),
            -int(left > 0 and right > 0),
            -(left**2 + right**2 + 4 * left * right),
            -int(group.method.startswith("wild_")), -_span(group))


def _by_amount(rows, key_for, levels, subset_scopes,
               valid=None, view_class=None):
    amounts = defaultdict(dict)

    def add(group, method):
        if valid is not None and not valid(group):
            return
        ids = tuple(sorted(row.idx for row in group))
        amounts[sum(map(cents, group))].setdefault(ids, (group, method))

    for row in rows:
        add((row,), "")
    for level in range(1, levels + 1):
        groups = defaultdict(list)
        for row in rows:
            key = key_for(row, level)
            if view_class is not None:
                key = (view_class(row),) + tuple(key)
            if key != ("",):
                groups[key].append(row)
        for group in groups.values():
            if len(group) > 1:
                add(tuple(group), str(level))
    for scope in subset_scopes:
        for size in range(2, min(len(scope), MAX_SUBSET_SIZE) + 1):
            for group in combinations(scope, size):
                add(group, "subset")
    return amounts


def _method(gl, bank, gl_method, bank_method) -> str:
    if len(gl) == len(bank) == 1:
        return "csr_1v1"
    if len(bank) == 1:
        return "gl_dp_subset" if gl_method == "subset" else f"gl_agg{gl_method}"
    if len(gl) == 1:
        return "dp_subset" if bank_method == "subset" else f"csr_agg{bank_method}"
    return "global_nvm"


def _subset_scopes(gl, bank, baseline):
    if len(gl) + len(bank) <= MAX_SUBSET_SCOPE:
        return [gl], [bank]

    matched_gl = {row.idx for group in baseline for row in group.gl}
    matched_bank = {row.idx for group in baseline for row in group.bank}
    gl_left = [row for row in gl if row.idx not in matched_gl]
    bank_left = [row for row in bank if row.idx not in matched_bank]
    gl_scopes, bank_scopes = [], []
    if len(gl_left) + len(bank_left) <= MAX_SUBSET_SCOPE:
        gl_scopes.append(gl_left)
        bank_scopes.append(bank_left)

    # 同日有残项时重开小批次，把已配上的记录也纳入搜索。
    gl_days = defaultdict(list)
    bank_days = defaultdict(list)
    for row in gl:
        gl_days[row.entry_date].append(row)
    for row in bank:
        bank_days[row.tx_date].append(row)
    dates = {row.entry_date for row in gl_left} | {row.tx_date for row in bank_left}
    for day in sorted(d for d in dates if d and d in gl_days and d in bank_days):
        if len(gl_days[day]) + len(bank_days[day]) <= MAX_SUBSET_SCOPE:
            gl_scopes.append(gl_days[day])
            bank_scopes.append(bank_days[day])
    return gl_scopes, bank_scopes


def _candidates(gl, bank, baseline, window, gl_key, bank_key, similarity):
    gl_scopes, bank_scopes = _subset_scopes(gl, bank, baseline)
    parent_sources = _parent_sources(gl)
    valid_gl = lambda group: _gl_view_ok(group, parent_sources)
    view_class = lambda row: (
        "detail" if _is_detail(row, parent_sources) else "coarse"
    )
    gl_amounts = _by_amount(
        gl, gl_key, 5, gl_scopes, valid=valid_gl, view_class=view_class,
    )
    bank_amounts = _by_amount(bank, bank_key, 4, bank_scopes)
    candidates = {
        group.key: replace(group, view=_group_view(group.gl, parent_sources))
        for group in baseline
    }
    checks = 0
    for amount, gl_groups in gl_amounts.items():
        bank_groups = bank_amounts.get(amount)
        if not bank_groups:
            continue
        # 重复金额密集时保留已有方案，避免展开成跨月度块的大组件。
        combinations_count = len(gl_groups) * len(bank_groups)
        if combinations_count > MAX_AMOUNT_COMBINATIONS:
            continue
        checks += combinations_count
        if checks > MAX_AMOUNT_CHECKS:
            break
        for (gl_rows, gl_method), (bank_rows, bank_method) in product(
            gl_groups.values(), bank_groups.values()
        ):
            if not _gl_view_ok(gl_rows, parent_sources):
                continue
            if not _comparable_currency(gl_rows, bank_rows):
                continue
            match = MatchGroup(gl_rows, bank_rows,
                               _method(gl_rows, bank_rows, gl_method, bank_method),
                               view=_group_view(gl_rows, parent_sources))
            if _span(match) > window:
                continue
            # 两边都多笔时，单靠等额没有组级关联证据。全块余项另作合计展示。
            if match.method != "global_nvm" or _shared_evidence(match, similarity):
                candidates.setdefault(match.key, match)
    return candidates


def _conflict_rows(group: MatchGroup, children_by_source) -> set[tuple]:
    """候选实际排他的资源。

    父行整体除了占自己的负数序号，还虚拟占用该父行的所有明细序号：这样它与
    任意子行候选都冲突；不同子行候选彼此只占各自序号，仍可分别成立。
    """
    rows = {("gl", row.idx) for row in group.gl}
    rows.update(("bank", row.idx) for row in group.bank)
    for row in group.gl:
        if _is_parent(row):
            rows.update(
                ("gl", child_idx)
                for child_idx in children_by_source.get(_raw_source(row), ())
            )
    return rows


def _components(candidates, children_by_source):
    by_row = defaultdict(list)
    for key, group in candidates.items():
        for row in _conflict_rows(group, children_by_source):
            by_row[row].append(key)
    seen = set()
    for start in candidates:
        if start in seen:
            continue
        seen.add(start)
        queue = [start]
        component: List[tuple] = []
        for key in queue:
            component.append(key)
            for row in _conflict_rows(candidates[key], children_by_source):
                for neighbor in by_row[row]:
                    if neighbor not in seen:
                        seen.add(neighbor)
                        queue.append(neighbor)
        yield component


class _SearchLimit(Exception):
    pass


def _choose(component, candidates, baseline, similarity, children_by_source):
    original = [candidates[key] for key in component if key in baseline]
    if len(component) == len(original):
        return original

    by_row = defaultdict(list)
    for i, key in enumerate(component):
        for row in _conflict_rows(candidates[key], children_by_source):
            by_row[row].append(i)

    # 候选清单完全相同的多行总是一起被选中，搜索时可共用一位。
    signatures = sorted({tuple(options) for options in by_row.values()})
    if len(signatures) > MAX_COMPONENT_BITS:
        return original
    memberships = {1 << i: options for i, options in enumerate(signatures)}
    masks = [0] * len(component)
    for bit, options in memberships.items():
        for i in options:
            masks[i] |= bit
    scores = [_score(candidates[key], similarity) for key in component]

    zero = (0,) * len(scores[0])
    visits = 0

    @lru_cache(maxsize=None)
    def best(remaining):
        nonlocal visits
        visits += 1
        if visits > MAX_SEARCH_STATES:
            raise _SearchLimit
        if not remaining:
            return zero, (), 0

        choices = [
            (bit, [i for i in options if masks[i] & remaining == masks[i]])
            for bit, options in memberships.items() if remaining & bit
        ]
        pivot, options = min(choices, key=lambda choice: len(choice[1]))
        # shared 记录所有同分解共有的关系。最优解可保留未配的明细。
        score, path, shared = best(remaining ^ pivot)
        for i in options:
            tail_score, tail, tail_shared = best(remaining ^ masks[i])
            attempt = tuple(a + b for a, b in zip(scores[i], tail_score))
            included = tail_shared | (1 << i)
            if attempt > score:
                score, path, shared = attempt, (i,) + tail, included
            elif attempt == score:
                shared &= included
        return score, path, shared

    try:
        score, path, shared = best((1 << len(signatures)) - 1)
        original_path = tuple(i for i, key in enumerate(component) if key in baseline)
        original_score = tuple(sum(scores[i][j] for i in original_path) for j in range(len(zero)))
        if score == original_score:
            path = original_path
    except _SearchLimit:
        return original
    finally:
        best.cache_clear()
    return [replace(candidates[component[i]], ambiguous=not bool(shared & (1 << i)))
            for i in path]


def improve_groups(gl, bank, baseline, window, vectorizer, gl_key, bank_key) -> list[MatchGroup]:
    """在受限组件内联合求解。组件超预算时保留已有方案。"""
    similarity = (lru_cache(maxsize=8_192)(vectorizer.cosine_similarity)
                  if vectorizer else lambda _a, _b: 0.0)
    children_by_source = defaultdict(list)
    for row in gl:
        if not _is_parent(row):
            children_by_source[_raw_source(row)].append(row.idx)
    candidates = _candidates(gl, bank, baseline, window, gl_key, bank_key, similarity)
    baseline_keys = {group.key for group in baseline}
    selected = []
    for component in _components(candidates, children_by_source):
        component.sort()
        selected.extend(_choose(
            component, candidates, baseline_keys, similarity, children_by_source,
        ))
    return sorted(selected, key=lambda group: group.key)


def balanced_residual(gl, bank, window) -> MatchGroup | None:
    """合计刚好相等的余项只有组级金额证据。"""
    if not gl or not bank:
        return None
    if sum(map(cents, gl)) != sum(map(cents, bank)):
        return None
    group = MatchGroup(tuple(gl), tuple(bank), BALANCE_ONLY)
    return group if _span(group) <= window and _comparable_currency(group.gl, group.bank) else None
