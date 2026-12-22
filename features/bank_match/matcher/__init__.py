"""银行流水核对算法包。

分层（上层依赖下层，算法层不反向认识 jobflow / Excel / 原表表头）：

    features/bank_match/engine.py   功能边界：标准资料表 ↔ 算法标准列、账户配对、结果收集
    matcher/core/matcher.py         编排：一份账准备一次，按明细科目与月份×方向分块
    matcher/core/counterparty.py    对方科目分析：把对方客商带到银行分录
    matcher/core/cleaner.py         标准列 → 领域条目、按科目/月份/方向分组
    matcher/core/block_matcher.py   块内初始匹配与余项统计
    matcher/core/global_solver.py   候选生成、父行/分摊口径互斥与冲突关系选择
    matcher/core/similarity_filter.py、subset_sum.py、utils/name_vectorizer.py
                                    多候选名称择优、子集和求解、公司名向量化
"""
