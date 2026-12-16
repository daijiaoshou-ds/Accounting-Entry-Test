# -*- coding: utf-8 -*-
"""业务桶判定内核：读表之后的那一步。

    桶表与科目表      config（BUCKET_REGISTRY、科目别名、模型存储位置）
    桶规则            bucket_rules（别名重定向 / 温度校准 / 父级回退）
    子桶折叠          bucket_merge
    分类器            classifier（模型 + 四类机械凭证硬约束）
    特征与摘要        pipeline / subjects / dedup
    列名读取          io_utils

4.0 起没有程序打分：业务桶 100% 由模型判定，程序只做读表、科目归一化、四类机械
凭证硬约束、写回。**这一层不含训练**——训练在 `tools/train/`。
"""

from __future__ import annotations

import importlib

# 对外属性按需加载：导入 `.config` / `.bucket_registry_v10` 这类纯静态子模块时，
# 包初始化不该先加载 pipeline / classifier（连带 torch 与整个推理链）。
# 属性值在第一次访问时从原子模块取一次并缓存在 globals 里，和原来 eager 导出等价。
_LAZY = {
    "pipeline": (".pipeline", None),
    "calibrated_prob": (".bucket_rules", "calibrated_prob"),
    "merge_alias_probs": (".bucket_rules", "merge_alias_probs"),
    "postprocess": (".bucket_rules", "postprocess"),
    "remap_bucket": (".bucket_rules", "remap_bucket"),
    "reset_stats": (".bucket_rules", "reset_stats"),
    "rules_summary": (".bucket_rules", "rules_summary"),
    "HARD_RULE_BUCKETS": (".classifier", "HARD_RULE_BUCKETS"),
    "SENTINEL_BUCKETS": (".classifier", "SENTINEL_BUCKETS"),
    "JournalClassifier": (".classifier", "JournalClassifier"),
    "get_classifier": (".classifier", "get_classifier"),
    "BUCKET_CLARITY": (".config", "BUCKET_CLARITY"),
    "BUCKET_REGISTRY": (".config", "BUCKET_REGISTRY"),
    "DEFAULT_CLARITY": (".config", "DEFAULT_CLARITY"),
    "MERGED_BUCKETS": (".config", "MERGED_BUCKETS"),
    "SUBJECT_CLARITY": (".config", "SUBJECT_CLARITY"),
    "get_bucket_names": (".config", "get_bucket_names"),
    "get_nn_storage_dir": (".config", "get_nn_storage_dir"),
    "load_buckets_json": (".config", "load_buckets_json"),
    "load_subject_list": (".config", "load_subject_list"),
    "EngineNotReady": (".errors", "EngineNotReady"),
    "compute_fingerprint": (".fingerprint", "compute_fingerprint"),
}


def __getattr__(name: str):
    hit = _LAZY.get(name)
    if hit is None:
        raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
    where, attr = hit
    module = importlib.import_module(where, __name__)
    value = module if attr is None else getattr(module, attr)
    globals()[name] = value
    return value


def __dir__():
    return sorted(set(globals()) | set(__all__))

__all__ = [
    "pipeline",
    "JournalClassifier",
    "get_classifier",
    "HARD_RULE_BUCKETS",
    "SENTINEL_BUCKETS",
    "EngineNotReady",
    "compute_fingerprint",
    "BUCKET_REGISTRY",
    "BUCKET_CLARITY",
    "DEFAULT_CLARITY",
    "SUBJECT_CLARITY",
    "MERGED_BUCKETS",
    "get_bucket_names",
    "get_nn_storage_dir",
    "load_buckets_json",
    "load_subject_list",
    "calibrated_prob",
    "merge_alias_probs",
    "postprocess",
    "remap_bucket",
    "reset_stats",
    "rules_summary",
]
