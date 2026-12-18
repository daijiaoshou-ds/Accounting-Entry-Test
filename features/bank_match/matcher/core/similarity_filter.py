"""多个同金额候选之间，用公司名称相似度择优。

调用方只把「金额、日期已经满足」的候选交进来；单候选时直接认定，只有多个候选
且最高分低于阈值时才认为没有可信候选。没有客商信息时同样不筛，取第一个。
"""
from typing import List, Optional, Tuple
from features.bank_match.matcher.utils.name_vectorizer import NameVectorizer

# 相似度阈值：低于此值不认定匹配
SIMILARITY_THRESHOLD = 0.6


def select_best_match(
    gl_entry,
    bank_candidates: List[List],
    vectorizer: Optional[NameVectorizer] = None
) -> Optional[Tuple[List, float]]:
    """
    对金额匹配的多个候选解，用公司名称余弦相似度筛选最优解。

    参数:
        gl_entry: GL 记录（需有 customer_name / counterparties）
        bank_candidates: 金额匹配的 Bank 候选解列表，每个元素是 [bank_entries...]
        vectorizer: 预训练的 NameVectorizer（None 则直接返回第一个候选）

    返回:
        (最优候选的 bank_entries, 最高相似度) 或 None
    """
    if not bank_candidates:
        return None

    if vectorizer is None:
        return (bank_candidates[0], 1.0)

    # 提取 GL 的客商列表
    gl_parties = _extract_parties(gl_entry)

    best_candidate = None
    best_score = -1.0

    for candidate in bank_candidates:
        # 提取该候选解的所有 Bank 交易方
        bank_parties = []
        for b in candidate:
            party = getattr(b, 'counter_party', '') or getattr(b, 'customer_name', '')
            if party:
                bank_parties.append(party)

        if not gl_parties or not bank_parties:
            # 没有客商信息，直接返回第一个（金额已匹配）
            return (bank_candidates[0], 1.0)

        # 计算多级余弦相似度
        score = _multi_level_similarity(gl_parties, bank_parties, vectorizer)

        if score > best_score:
            best_score = score
            best_candidate = candidate

    # 只有一个候选解时：金额已唯一匹配，跳过相似度阈值（名称差异不影响唯一解认定）
    if len(bank_candidates) == 1:
        return (best_candidate, best_score)

    if best_score < SIMILARITY_THRESHOLD:
        return None

    return (best_candidate, best_score)


def _extract_parties(gl_entry) -> List[str]:
    """从 GL 记录中提取客商列表"""
    # 优先使用 counterparties（变形后的列表）
    parties = getattr(gl_entry, 'counterparties', None)
    if parties:
        return [p for p in parties if p]

    # 回退到 customer_name（单个客商）
    name = getattr(gl_entry, 'customer_name', '')
    if name:
        return [name]

    return []


def _multi_level_similarity(
    gl_parties: List[str],
    bank_parties: List[str],
    vectorizer: NameVectorizer
) -> float:
    """对账上每个客商，在流水交易方中取最高余弦，再按账上客商数取平均。

    流水交易方更多不额外惩罚；没有账上客商时返回 0。
    """
    total_score = 0.0

    for gl_party in gl_parties:
        max_sim = 0.0
        for bank_party in bank_parties:
            sim = vectorizer.cosine_similarity(gl_party, bank_party)
            if sim > max_sim:
                max_sim = sim
        total_score += max_sim

    # 对 GL 客商数取平均，分数在 0~1；流水交易方更多不惩罚。
    if len(gl_parties) > 0:
        avg_score = total_score / len(gl_parties)
    else:
        avg_score = 0.0

    return avg_score
