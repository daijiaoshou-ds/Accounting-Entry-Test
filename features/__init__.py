# -*- coding: utf-8 -*-
"""功能注册表。

一个功能 = 一个 `Feature`（阶段链 + 契约声明 + 导出项）。注册在这里而不是散在
API 路由里，是为了让 **CLI、API、前端读同一份清单**（`journal features`）。

两个来源，各司其职：

    features/declarations.py   契约声明（要哪些资料 / 字段 / 依赖谁）——
                               纯数据，不 import 业务代码，配置页与门槛都读它
    features/<id>/__init__.py   阶段链与导出项（`build()` 才会把 torch 拉起来）

按需导入：`get("cashflow")` 才会 import 现金流那套（连带 torch），
列清单时不要把所有功能都拉起来。
"""

from __future__ import annotations

import importlib
from typing import Dict, List

from jobflow.feature import Feature

from . import declarations

# id → 模块路径（模块里要有 build() -> Feature）。
# 顺序从声明来：**声明是唯一真相**，这里只摊平一次，不手写第二份清单。
_LOADERS: Dict[str, str] = {fid: f"features.{fid}" for fid in declarations.ids()}

# id → 中文名（不 import 功能模块，老任务列名字用）
_NAMES: Dict[str, str] = {decl.id: decl.name for decl in declarations.all()}

_cache: Dict[str, Feature] = {}


def get(feature_id: str) -> Feature:
    fid = str(feature_id).strip()
    if fid not in _LOADERS:
        raise KeyError(f"未知功能 {fid!r}（可用：{list(_LOADERS)}）")
    if fid not in _cache:
        mod = importlib.import_module(_LOADERS[fid])
        _cache[fid] = mod.build()
    return _cache[fid]


def ids() -> List[str]:
    return list(_LOADERS)


def names() -> Dict[str, str]:
    """id → 中文名（不 import 任何功能模块）。"""
    return dict(_NAMES)


def declarations_of(feature_id: str) -> declarations.Decl:
    return declarations.get(feature_id)


def kinds() -> List[dict]:
    """资料类型清单 + 字段门槛（纯数据，不 import 功能模块）。

    前端拿它渲染"这批文件是什么"的选择器、配置页的必须/可选字段、以及
    新工作区的资料卡；`required` / `optional` 是所有功能声明的并集，
    **不是手写常量**（`features/declarations.py` 的 `gate_of`）。
    """
    from journal_io import kinds as registry
    out: List[dict] = []
    for item in registry.manifest():
        gate = declarations.gate_of(item["id"])
        out.append({
            **item,
            "required": list(gate["required"]),
            "optional": list(gate["optional"]),
            # 传了这类资料能跑哪些功能（页面提示"传了能干什么"）
            "features": declarations.features_needing(item["id"]),
        })
    return out


def all() -> List[Feature]:
    return [get(f) for f in _LOADERS]


def manifests() -> List[dict]:
    return [f.manifest() for f in all()]
