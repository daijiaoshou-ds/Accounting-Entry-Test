import itertools
import hashlib
import time
from collections import defaultdict

class ExhaustiveSolver:
    """
    穷举算法 v9.4 (严格结构保留版)
    修复：
    1. 聚合时严格保留 Key 的后缀 (__Pos__D / __Neg__D)，防止正负行逻辑丢失。
    2. 仅对完全相同的 Key 进行金额合并。
    3. 浮点数强制清洗。
    """
    
    # 定义敏感科目关键词
    SENSITIVE_KEYWORDS = ["银行", "现金", "Bank", "Cash", "支付宝", "微信"]

    # 科目亲缘度屏蔽词：这些前缀在科目间相似但业务含义不同
    STOP_PREFIXES = {'应付', '应收', '其他', '长期', '短期', '待摊', '预提', '职工'}

    @staticmethod
    def is_sensitive(key_name):
        return any(kw in key_name for kw in ExhaustiveSolver.SENSITIVE_KEYWORDS)

    @staticmethod
    def _subject_similarity(subj1, subj2):
        """计算两个科目名的亲缘度 (0.0 ~ 1.0)，越高越应该去同一个bucket"""
        if subj1 == subj2:
            return 1.0

        parts1 = subj1.split('-', 1)
        parts2 = subj2.split('-', 1)
        prefix1, suffix1 = parts1[0], parts1[1] if len(parts1) > 1 else ''
        prefix2, suffix2 = parts2[0], parts2[1] if len(parts2) > 1 else ''

        # 屏蔽通用连接词
        if prefix1 in ExhaustiveSolver.STOP_PREFIXES or prefix2 in ExhaustiveSolver.STOP_PREFIXES:
            return 0.0

        # 后缀完全相同 → 高亲缘（如 "租赁厂房折旧费" == "租赁厂房折旧费"）
        if suffix1 and suffix2 and suffix1 == suffix2:
            return 0.9

        # 后缀包含关系
        if suffix1 and suffix2:
            if suffix1 in suffix2 or suffix2 in suffix1:
                return 0.7
            # 词级重叠
            words1 = set(suffix1.replace('-', ' ').split())
            words2 = set(suffix2.replace('-', ' ').split())
            common = words1 & words2
            if common:
                return 0.5 * len(common) / max(len(words1), len(words2), 1)

        # 同一级科目 → 弱亲缘
        if prefix1 == prefix2:
            return 0.3

        return 0.0

    @staticmethod
    def _score_split(driver_name, split, node_map, assigned_drivers,
                     future_siblings=None, bucket_remains=None):
        """
        对split按语义亲缘度打分。分数越高表示这个split越合理。
        回头看(assigned_drivers)：bucket里已有多少同族driver
        向前看(future_siblings)：bucket能否装下后面未处理的同族driver
        """
        if not node_map:
            return 0.0

        driver_node = node_map.get(driver_name)
        if not driver_node:
            return 0.0
        driver_subj = driver_node['subject']
        score = 0.0

        # 回头看：已分配到各bucket的同族driver亲缘度
        for bucket_name in split.keys():
            if bucket_name in assigned_drivers:
                for ad_name in assigned_drivers[bucket_name]:
                    ad_node = node_map.get(ad_name)
                    if ad_node:
                        score += ExhaustiveSolver._subject_similarity(
                            driver_subj, ad_node['subject']
                        )

        # 向前看：选一个能装下未来同族的bucket，做家族先锋
        if future_siblings and bucket_remains:
            sibling_total = sum(amt for _, amt in future_siblings)
            if sibling_total > 0:
                for bucket_name in split.keys():
                    remain = bucket_remains.get(bucket_name, 0)
                    # bucket剩余容量 > 同族总金额的50% → 有容纳全家的潜力
                    if remain > sibling_total * 0.5:
                        score += 0.3 * len(future_siblings) * min(1.0, remain / sibling_total)

        return score

    @staticmethod
    def calculate_combinations(debit_ledger, credit_ledger, max_solutions=200, timeout=5.0, node_map=None):
        start_time = time.time()
        
        # 1. 预处理 (双重保险：再次强制 round 2)
        debits = {k: round(v, 2) for k, v in debit_ledger.items() if abs(v) > 0.001}
        credits = {k: round(v, 2) for k, v in credit_ledger.items() if abs(v) > 0.001}
        
        # 2. 智能转置
        n_debits = len(debits)
        n_credits = len(credits)
        is_transposed = False
        
        if n_credits > n_debits:
            is_transposed = True
            drivers = credits
            buckets = debits
        else:
            drivers = debits
            buckets = credits

        # === 3. 双轨计算 ===
        # 先跑「完美锁」这趟：它在 516 个模式上合计只花 0.33s，且几乎总能出解；
        # 而「无锁」趟在宽模式上会把预算烧干却一个解都不出（序时账1 有 2 个十
        # 节点模式，各烧 1.4s / 0 解）。先跑便宜且必出解的那趟，它出多少决定第二步的分寸。
        results_a, _ = ExhaustiveSolver._core_solve(
            drivers, buckets, max_solutions, timeout * 0.3, start_time, use_perfect_lock=True,
            node_map=node_map
        )

        remaining_time = timeout - (time.time() - start_time)
        results_b, timeout_b = [], False
        if remaining_time > 0.1:
            # 完美锁趟已经顶到解数上限时，无锁趟只剩「补多样性」的活。给它一条
            # 止损线：跑完 1/4 预算还一个解都不出，就认定它在这张凭证上无效。
            # 会走到这条的只有 6 个模式（其中 2 个是上面那种空转），止损前后
            # 输出逐字相同——对拍方法见 _dev/tmp/snap_contra.py。
            # 代价：万一遇到「无锁趟出解、但出得很慢」的模式，它会改用完美锁趟
            # 的解。实测 516 个模式里没有这种——出解的无锁趟都在毫秒级就出了。
            results_b, timeout_b = ExhaustiveSolver._core_solve(
                drivers, buckets, max_solutions, remaining_time, time.time(),
                use_perfect_lock=False, node_map=node_map,
                abort_if_empty_after=0.25 if len(results_a) >= max_solutions else None,
            )

        raw_results = results_b + results_a
        is_timeout = timeout_b

        # === 4. 结果还原 & 聚合 (不破坏结构) & 校验 ===
        deduped_results = []
        seen_hashes = set()

        for result in raw_results:
            # 4.1 基础还原 (处理转置)
            temp_res = {}
            for d_key in debits.keys(): temp_res[d_key] = {}

            if is_transposed:
                for c_key, d_map in result.items():
                    for d_key, amount in d_map.items():
                        if abs(amount) > 0.001:
                            # 还原时金额不取绝对值，保持原始符号逻辑
                            # (实际上这里的 amount 是由原始数据算出来的，自带符号)
                            temp_res[d_key][c_key] = amount
            else:
                for d_key, c_map in result.items():
                    for c_key, amount in c_map.items():
                        if abs(amount) > 0.001:
                            temp_res[d_key][c_key] = amount
            
            # 4.2 核心优化：基于完整 Key 的聚合 (Fix)
            # 之前错误地 split 了后缀，导致 Pos 和 Neg 混淆
            # 现在我们保留 full key
            final_res = defaultdict(lambda: defaultdict(float))
            
            for d_key, c_map in temp_res.items():
                for c_key, amt in c_map.items():
                    # 聚合：只有当 d_key 和 c_key 完全一致时才合并金额
                    # 这能消除 DFS 过程中产生的路径差异，但保留正负差异
                    final_res[d_key][c_key] += amt
            
            # 4.3 转换回普通字典并过滤微小值
            cleaned_res = {}
            for d_key, c_map in final_res.items():
                cleaned_c_map = {}
                for c_key, amt in c_map.items():
                    if abs(amt) > 0.001:
                        cleaned_c_map[c_key] = round(amt, 2) # 强制2位小数
                
                if cleaned_c_map:
                    cleaned_res[d_key] = cleaned_c_map

            # 4.4 后置校验：确保金额守恒 (针对原始借贷总额)
            is_valid_accounting = True
            
            # 校验借方
            for d_key, original_amt in debits.items():
                if d_key in cleaned_res:
                    split_sum = sum(cleaned_res[d_key].values())
                else:
                    split_sum = 0
                
                if abs(round(split_sum, 2) - round(original_amt, 2)) > 0.01:
                    is_valid_accounting = False; break
            if not is_valid_accounting: continue

            # 校验贷方
            c_received = defaultdict(float)
            for d_key, c_map in cleaned_res.items():
                for c_key, amt in c_map.items():
                    c_received[c_key] += amt
            
            for c_key, original_amt in credits.items():
                if abs(round(c_received[c_key], 2) - round(original_amt, 2)) > 0.01:
                    is_valid_accounting = False; break
            if not is_valid_accounting: continue

            # 4.5 签名去重
            temp_sig = []
            for d in sorted(cleaned_res.keys()):
                for c in sorted(cleaned_res[d].keys()):
                    amt = cleaned_res[d][c]
                    temp_sig.append(f"{d}:{c}:{amt}")
            
            sig_str = "|".join(temp_sig)
            res_hash = hashlib.md5(sig_str.encode()).hexdigest()
            
            if res_hash not in seen_hashes:
                seen_hashes.add(res_hash)
                deduped_results.append(cleaned_res)
                
            if len(deduped_results) >= max_solutions: break

        return deduped_results, is_timeout

    @staticmethod
    def _core_solve(drivers_dict, buckets_dict, max_sol, timeout, start_time, use_perfect_lock=True,
                    node_map=None, abort_if_empty_after=None):
        """一趟 DFS。

        `abort_if_empty_after`（0~1，占 `timeout` 的比例）：跑到这个比例还没有
        任何一个解，就不再往下跑。只给「完美锁那趟已经出满解」的无锁趟用——那种
        情况下无锁趟是在补多样性，空转没有意义。
        """
        # 排序：从小到大 (含负数)
        driver_items = sorted(drivers_dict.items(), key=lambda x: x[1], reverse=False)
        bucket_items = sorted(list(buckets_dict.items()), key=lambda x: x[1], reverse=False)
        
        locked_allocations = {}
        
        if use_perfect_lock:
            temp_buckets = buckets_dict.copy()
            temp_drivers = drivers_dict.copy()
            sorted_d_keys = sorted(temp_drivers.keys(), key=lambda k: temp_drivers[k])
            
            for d_key in sorted_d_keys:
                d_val = temp_drivers[d_key]
                found_b = None
                for b_key, b_val in temp_buckets.items():
                    if abs(round(d_val - b_val, 4)) < 0.001:
                        is_d_sens = ExhaustiveSolver.is_sensitive(d_key)
                        is_b_sens = ExhaustiveSolver.is_sensitive(b_key)
                        if (is_d_sens or is_b_sens) and (d_val * b_val < 0): continue 
                        found_b = b_key
                        break
                if found_b:
                    locked_allocations[d_key] = {found_b: d_val}
                    del temp_drivers[d_key]
                    del temp_buckets[found_b]
            
            driver_items = sorted(temp_drivers.items(), key=lambda x: x[1], reverse=False)
            bucket_items = sorted(list(temp_buckets.items()), key=lambda x: x[1], reverse=False)
        
        results = []
        is_timeout = [False]

        def generate_combinations(driver_name, target_amt, available_buckets):
            valid_splits = []
            n = len(available_buckets)
            seen = set()
            is_driver_sensitive = ExhaustiveSolver.is_sensitive(driver_name)
            
            # A. 全匹配
            for r in range(1, n + 1):
                for indices in itertools.combinations(range(n), r):
                    subset_sum = round(sum(available_buckets[i][1] for i in indices), 4)
                    if abs(subset_sum - target_amt) < 0.001:
                        if is_driver_sensitive:
                            has_mixed = False
                            for i in indices:
                                b = available_buckets[i][1]
                                if (target_amt>0 and b<-0.001) or (target_amt<0 and b>0.001): has_mixed=True
                            if has_mixed: continue

                        split_map = {}
                        for i in indices:
                            split_map[available_buckets[i][0]] = available_buckets[i][1]
                        
                        key = tuple(sorted((k, round(v, 4)) for k,v in split_map.items()))
                        if key not in seen:
                            seen.add(key)
                            valid_splits.append(split_map)

            # B. 部分匹配
            for i in range(n):
                partial_name, partial_cap = available_buckets[i]
                is_bucket_sensitive = ExhaustiveSolver.is_sensitive(partial_name)

                others_indices = [x for x in range(n) if x != i]
                n_others = len(others_indices)

                for r in range(n_others + 1):
                    for sub_indices in itertools.combinations(others_indices, r):
                        current_sum = round(sum(available_buckets[k][1] for k in sub_indices), 4)
                        needed = round(target_amt - current_sum, 4)

                        if abs(needed) < 0.001: continue

                        # === SS归一化后全正数空间：拒绝负数needed ===
                        # needed < 0 意味着"往回拿钱"（如半成品→委托加工物资 -1354万）
                        # 这种正负大额抵消在业务上没有意义，直接排除
                        if needed < -0.001:
                            continue

                        is_valid_part = False
                        if is_bucket_sensitive:
                            if partial_cap > 0:
                                if 0.001 < needed < partial_cap - 0.001: is_valid_part = True
                            elif partial_cap < 0:
                                if partial_cap + 0.001 < needed < -0.001: is_valid_part = True
                        else:
                            if needed > 0.001 and abs(needed - partial_cap) > 0.001: is_valid_part = True
                                
                        if is_valid_part:
                            # 超额分配检查：needed不应远超target（SS归一化后均为正数）
                            if needed > target_amt * 10:
                                continue
                            if is_driver_sensitive:
                                # SS归一化后全正数空间，不再需要正负混合检查
                                pass

                            split_map = {}
                            for k in sub_indices:
                                split_map[available_buckets[k][0]] = available_buckets[k][1]
                            split_map[partial_name] = needed
                            
                            key = tuple(sorted((k, round(v, 4)) for k,v in split_map.items()))
                            if key not in seen:
                                seen.add(key)
                                valid_splits.append(split_map)
            return valid_splits

        def dfs(d_idx, current_allocations, current_buckets):
            if len(results) >= max_sol * 2: return 
            elapsed = time.time() - start_time
            if elapsed > timeout:
                is_timeout[0] = True; return
            if (abort_if_empty_after is not None and not results
                    and elapsed > timeout * abort_if_empty_after):
                is_timeout[0] = True; return

            if d_idx == len(driver_items):
                remain = round(sum(amt for _, amt in current_buckets), 4)
                if abs(remain) < 0.01:
                    final_comb = current_allocations.copy()
                    if use_perfect_lock and locked_allocations:
                        final_comb.update(locked_allocations)
                    results.append(final_comb)
                return

            driver_name, driver_amt = driver_items[d_idx]
            possible_splits = generate_combinations(driver_name, driver_amt, current_buckets)

            if not possible_splits: return

            # 搜索偏向：按科目亲缘度排序，语义合理的split优先探索
            if node_map:
                # 回头看：已分配的driver→bucket映射
                assigned_drivers = defaultdict(list)
                for d_name, c_map in current_allocations.items():
                    for b_name in c_map.keys():
                        assigned_drivers[b_name].append(d_name)

                # 向前看：未处理的driver中有哪些是当前driver的同族
                future_siblings = []
                current_subj = node_map.get(driver_name, {}).get('subject', '')
                if current_subj:
                    for i in range(d_idx + 1, len(driver_items)):
                        next_name, next_amt = driver_items[i]
                        next_node = node_map.get(next_name, {})
                        next_subj = next_node.get('subject', '')
                        sim = ExhaustiveSolver._subject_similarity(current_subj, next_subj)
                        if sim > 0.5:
                            future_siblings.append((next_name, next_amt))

                bucket_remains = {b_name: b_amt for b_name, b_amt in current_buckets}

                if assigned_drivers or future_siblings:
                    possible_splits.sort(
                        key=lambda s: ExhaustiveSolver._score_split(
                            driver_name, s, node_map, assigned_drivers,
                            future_siblings, bucket_remains
                        ),
                        reverse=True
                    )

            for split in possible_splits:
                if len(results) >= max_sol * 2: return
                
                next_alloc = current_allocations.copy()
                next_alloc[driver_name] = split
                
                next_buckets = []
                for b_name, b_amt in current_buckets:
                    used = split.get(b_name, 0)
                    remain = round(b_amt - used, 4)
                    # 【CSA 2.1 关键修复】SS归一化后全为正数空间，
                    # 负数剩余没有任何业务意义，只会产生指数级增长的死路分支
                    if remain > 0.001:
                        next_buckets.append((b_name, remain))
                
                dfs(d_idx + 1, next_alloc, next_buckets)

        if not driver_items:
            if locked_allocations: results.append(locked_allocations)
        else:
            dfs(0, {}, bucket_items)
            
        return results, is_timeout[0]