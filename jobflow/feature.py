# -*- coding: utf-8 -*-
"""Feature：一个业务功能 = 一组阶段 + 契约声明 + 导出项。

前端的功能清单、`journal features` 的输出、API 的路由分组、工作区的卡片状态，
都从这一个对象来。

**契约声明（needs / fields / upstream）的真相在 `features/declarations.py`**：
那是一个纯数据模块，不 import 任何业务代码（否则配置页问一次「缺哪些字段」
就要付 2 秒的 torch 代价）。功能模块的 `build()` 从那里取声明，这里只是把它
装成可执行的对象——一处声明，两处使用，不抄第二份。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Tuple

from .stage import Stage


def _parts(need: Any) -> Tuple[Tuple[str, ...], Tuple[str, ...]]:
    """`FieldNeed` / `{"required":…, "optional":…}` / 纯元组 → (required, optional)。

    容忍三种写法，是因为 tests 与外部调用方可能只给一个元组；但内部一律走
    `FieldNeed`，别在功能模块里手写 dict。
    """
    if need is None:
        return (), ()
    if isinstance(need, (tuple, list, set)):
        return tuple(need), ()
    if isinstance(need, Mapping):
        return (tuple(need.get("required") or ()),
                tuple(need.get("optional") or ()))
    return (tuple(getattr(need, "required", ()) or ()),
            tuple(getattr(need, "optional", ()) or ()))


@dataclass
class Feature:
    """业务功能。

    Attributes:
        id: 短标识（目录名 / URL / `--feature`）
        name: 中文名（前端菜单）
        needs: 要哪些资料类型（`journal_io.kinds` 的 id，同时是输入角色）。
            顺序即推荐上传顺序，第一个是主资料
        fields: {资料类型: FieldNeed}。required 是工作区门槛
        upstream_required: 硬依赖的功能 id（没跑完不能开始）
        upstream_optional: 软依赖的功能 id（跑完了就接它的结果）
        requires: 主资料的必须字段。**兼容字段**，不写就从 fields 推出来；
            真正读它的是 `journal features` 的 manifest 与老调用方
        stages: 阶段链（顺序即执行顺序）
        exports: 可下载的产物 [{"key","label","stage"}]
        accept: 允许上传的后缀
        description: 一句话说明（前端副标题）
        accepts_upstream: 能接哪些功能的结果。不写就从 upstream_* 推出来
        available: 是否已接入。占位功能（如成本计算）为 False：卡片照常出现、
            显示「未接入」，但不允许建工作区
    """

    id: str
    name: str
    needs: Tuple[str, ...] = ()
    fields: Mapping[str, Any] = field(default_factory=dict)
    upstream_required: Tuple[str, ...] = ()
    upstream_optional: Tuple[str, ...] = ()
    requires: Tuple[str, ...] = ()
    stages: Tuple[Stage, ...] = ()
    exports: Tuple[Dict[str, str], ...] = ()
    accept: Tuple[str, ...] = (".xlsx", ".xls", ".csv")
    description: str = ""
    accepts_upstream: Tuple[str, ...] = ()
    available: bool = True

    def __post_init__(self) -> None:
        if not self.needs and self.fields:
            self.needs = tuple(self.fields)
        if not self.requires and self.needs:
            self.requires = _parts(self.fields.get(self.needs[0]))[0]
        if not self.accepts_upstream:
            self.accepts_upstream = (tuple(self.upstream_required)
                                     + tuple(self.upstream_optional))

    # ── 契约 ──
    @property
    def kind(self) -> str:
        """主资料类型（第一个 need）；没声明 needs 的老功能返回空串。"""
        return self.needs[0] if self.needs else ""

    def field_need(self, kind: str) -> Tuple[Tuple[str, ...], Tuple[str, ...]]:
        return _parts(self.fields.get(str(kind or "").strip()))

    def declaration(self) -> Dict[str, Any]:
        """契约声明的纯数据视图（写进 manifest、给页面算门槛）。"""
        return {
            "needs": list(self.needs),
            "fields": {kind: {"required": list(_parts(need)[0]),
                              "optional": list(_parts(need)[1])}
                       for kind, need in (self.fields or {}).items()},
            "upstream_required": list(self.upstream_required),
            "upstream_optional": list(self.upstream_optional),
        }

    # ── 阶段 ──
    def stage(self, stage_id: str) -> Stage:
        for s in self.stages:
            if s.id == stage_id:
                return s
        raise KeyError(f"功能 {self.id} 没有阶段 {stage_id}（有：{[s.id for s in self.stages]}）")

    def stage_ids(self) -> List[str]:
        return [s.id for s in self.stages]

    def manifest(self) -> Dict[str, Any]:
        """给前端 / CLI 的元信息（不含函数对象）。"""
        return {
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "available": bool(self.available),
            **self.declaration(),
            # 兼容字段：主资料的必须字段（老的调用方按这个读）
            "requires": list(self.requires),
            "accept": list(self.accept),
            "accepts_upstream": list(self.accepts_upstream),
            "exports": [dict(e) for e in self.exports],
            "stages": [
                {"id": s.id, "title": s.title, "actor": s.actor,
                 "depends_on": list(s.depends_on), "help": s.help}
                for s in self.stages
            ],
        }


def needs_of(feature: Feature) -> Tuple[str, ...]:
    """功能要哪几类资料（没声明时退回单输入，老调用方不受影响）。"""
    return tuple(feature.needs or ())


def plain(need: Optional[Any]) -> Dict[str, List[str]]:
    """`FieldNeed` → `{"required": [...], "optional": [...]}`（写 JSON 用）。"""
    required, optional = _parts(need)
    return {"required": list(required), "optional": list(optional)}
