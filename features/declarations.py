# -*- coding: utf-8 -*-
"""功能契约声明 —— 每个功能要哪些资料、每类资料要哪些字段、依赖哪些功能。

**这里是唯一的真相**。功能的 `build()` 从这里取（不另抄一份），`journal features`
的 manifest、工作区的字段门槛（`gate_of`）、页面上的卡片状态都读同一份数据。

为什么单独一个「纯数据」模块，而不是写在 `features/<id>/__init__.py` 里：
那些文件会 `import core.ledger` / `stages`，一碰就把 torch 拉起来（约 2 秒）。
配置页每改一次表头行就要问一次「这份表还缺哪些字段」，不能每次都付这 2 秒。

三条声明：

    needs              要哪些资料类型（`journal_io.kinds` 的 id，同时是输入角色）
    fields             每类资料要哪些字段：required = 必须（工作区门槛）
                       optional = 可选（缺了不拦，影响效果）
    upstream_required  必须先跑的功能：没跑完，卡片置灰、不允许起跑
    upstream_optional  跑完了就接上它的结果，不挡路（目前没有功能用它；
                       保留给"接上也行、不接也能跑"的那种关系）

**本项目的依赖就是"要先跑"**：下游吃的是上游的产物（业务分类、对方科目、规范
流水表），不是"有个上游更好"。所以管线上的每一段都写 `upstream_required`——
分录测试拿不到对方科目、现金流拿不到业务分类，跑出来的东西是不能用的。

**必须字段是工作区门槛**，不是「缺了效果差一点」：缺了这份资料建不出来。
可选字段不拦；但对结果有重大影响的可选字段应该升为 required（这一版已经把
摘要、明细科目、制单人升上来了，理由见 docs/design/workspace_v6.md §5）。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, Iterable, List, Mapping, Tuple

from journal_io import kinds


@dataclass(frozen=True)
class FieldNeed:
    """一类资料对字段的要求。

    Attributes:
        required: 必须映射上，否则工作区建不出来
        optional: 认到更好；缺了不拦，只是效果差一点
    """

    required: Tuple[str, ...] = ()
    optional: Tuple[str, ...] = ()

    @property
    def all(self) -> Tuple[str, ...]:
        return tuple(self.required) + tuple(k for k in self.optional
                                            if k not in self.required)


@dataclass(frozen=True)
class Decl:
    """一个功能的契约声明（纯数据）。

    Attributes:
        id: 功能 id（= `features/<id>/` 目录名）
        name: 中文名（和 `Feature.name` 必须一致，契约测试会核对）
        needs: 需要的资料类型 id，**顺序即推荐上传顺序**
        fields: {资料类型: FieldNeed}
        upstream_required: 硬依赖的功能 id（没跑完不能开始）
        upstream_optional: 软依赖的功能 id（有就接）
        available: 是否已接入。占位功能（成本计算）为 False：卡片照常出现，
            但建不出只有它能跑的资料
    """

    id: str
    name: str
    needs: Tuple[str, ...]
    fields: Mapping[str, FieldNeed]
    upstream_required: Tuple[str, ...] = ()
    upstream_optional: Tuple[str, ...] = ()
    available: bool = True

    def __post_init__(self) -> None:
        if not self.needs:
            raise ValueError(f"功能 {self.id} 没声明 needs（要哪些资料）")
        for kind in self.needs:
            if not kinds.has(kind):
                raise ValueError(
                    f"功能 {self.id} 的 needs 里有未知资料类型 {kind!r}"
                    f"（可用：{kinds.ids()}）")
            if kind not in self.fields:
                raise ValueError(
                    f"功能 {self.id} 需要 {kind} 资料，却没声明它的字段"
                    f"（fields['{kind}'] = FieldNeed(required=..., optional=...)）")

    @property
    def kind(self) -> str:
        """主资料类型（第一份）。单资料功能用它就够。"""
        return self.needs[0]

    @property
    def required(self) -> Tuple[str, ...]:
        """主资料的必须字段（`Feature.requires` 的兼容视图）。"""
        return tuple(self.fields[self.kind].required)

    @property
    def accepts_upstream(self) -> Tuple[str, ...]:
        """能接哪些功能的结果：硬依赖在前、软依赖在后。"""
        return tuple(self.upstream_required) + tuple(self.upstream_optional)

    def field_of(self, kind: str) -> FieldNeed:
        return self.fields.get(kind) or FieldNeed()


# ============================================================================
# 声明本身
# ============================================================================
#
# 加功能时先在这里写一行，再写阶段。字段口径的取舍依据见
# docs/design/workspace_v6.md §5（每个字段"谁真用、缺了会怎样"）。

DECLARATIONS: Tuple[Decl, ...] = (
    Decl(
        id="contra",
        name="对方科目分析",
        # 对方科目是这一步**算出来的**，不是上传的字段（见 §5.1 的修正）
        needs=("ledger",),
        fields={"ledger": FieldNeed(
            required=("voucher_id", "date", "subject_l1", "debit", "credit"),
            optional=("subject_l2", "subject_code", "summary", "period",
                      "amount", "dc_flag"),
        )},
    ),
    Decl(
        id="cleaning",
        name="序时账清洗",
        # 没摘要 = 模型一张凭证都进不去，整本「未分类」——所以摘要是必须
        needs=("ledger",),
        fields={"ledger": FieldNeed(
            required=("voucher_id", "subject_l1", "debit", "credit", "summary"),
            optional=("date", "subject_l2", "period", "currency", "amount_orig",
                      "amount", "dc_flag"),
        )},
        upstream_required=("contra",),
    ),
    Decl(
        id="cashflow",
        name="现金流量表编写",
        needs=("ledger",),
        fields={"ledger": FieldNeed(
            required=("voucher_id", "subject_l1", "debit", "credit"),
            optional=("date", "subject_l2", "summary", "period", "currency"),
        )},
        upstream_required=("cleaning",),
    ),
    Decl(
        id="entry_test",
        name="会计分录测试",
        # 摘要决定冲销链条、制单人决定「谁做的」这一维：缺了不报错，但结果空一片
        needs=("ledger",),
        fields={"ledger": FieldNeed(
            required=("voucher_id", "date", "subject_l1", "debit", "credit",
                      "summary", "maker"),
            optional=("subject_l2", "subject_code", "period", "customer",
                      "supplier", "dept", "staff", "project"),
        )},
        upstream_required=("cleaning",),
    ),
    Decl(
        id="bank_merge",
        name="银行流水合并",
        # 合并本身只读银行流水，**不要账**：只跑合并的工作区不必传序时账
        needs=("bank",),
        fields={"bank": FieldNeed(
            # 交易方不是必须：有些银行导出根本没有对方名称；它只影响配对的
            # 相似度择优，没它也能按金额 + 日期配对。
            required=("tx_date", "account", "income", "expense"),
            optional=("counterparty", "summary", "serial_no", "balance",
                      "amount", "dc_flag", "currency"),
        )},
    ),
    Decl(
        id="bank_match",
        name="银行流水匹配",
        # 要两份：账按「银行存款-XX」明细科目找户，流水按账号对上科目
        needs=("ledger", "bank"),
        fields={
            "ledger": FieldNeed(
                # 明细科目不给 → 多户静默合成「未分类」，核对等于没做
                required=("voucher_id", "date", "subject_l1", "subject_l2",
                          "debit", "credit"),
                optional=("subject_code", "summary", "period", "customer",
                          "supplier", "currency", "amount_orig",
                          "debit_orig", "credit_orig"),
            ),
            "bank": FieldNeed(
                # 与 bank_merge 同一份口径：交易方可选（只用于相似度排序）
                required=("tx_date", "account", "income", "expense"),
                optional=("counterparty", "summary", "serial_no", "balance",
                          "amount", "dc_flag", "currency"),
            ),
        },
        upstream_required=("bank_merge",),
    ),
    Decl(
        id="cost",
        name="成本计算",
        needs=("purchase",),
        fields={"purchase": FieldNeed(
            required=("item", "qty", "price"),
            optional=("period", "supplier", "summary"),
        )},
        available=False,
    ),
)

DECL_BY_ID: Dict[str, Decl] = {d.id: d for d in DECLARATIONS}


def validate() -> List[str]:
    """自检：上游指向的功能存在、字段名在字段表里、没有重复声明。

    返回问题清单（空 = 通过）。**模块导入时也调一次**：写错一个功能 id 就在
    import 时炸掉，比等到页面上"这个卡片永远是灰的"好查。
    """
    from journal_io import fields as journal_fields

    problems: List[str] = []
    valid_fields: Dict[str, set] = {}
    for kind in kinds.all():
        if kind.reader == "bank":
            from journal_io.bank import BANK_FIELD_BY_KEY
            valid_fields[kind.id] = set(BANK_FIELD_BY_KEY)
        else:
            valid_fields[kind.id] = {f.key for f in journal_fields.FIELDS}
    for decl in DECLARATIONS:
        for target in decl.accepts_upstream:
            if target not in DECL_BY_ID:
                problems.append(f"{decl.id} 依赖了未知功能 {target!r}")
            elif target == decl.id:
                problems.append(f"{decl.id} 依赖了自己")
        for kind, need in decl.fields.items():
            known = valid_fields.get(kind) or set()
            for key in need.all:
                if key not in known:
                    problems.append(
                        f"{decl.id} 的 {kind} 字段 {key!r} 不在字段表里")
            overlap = set(need.required) & set(need.optional)
            if overlap:
                problems.append(
                    f"{decl.id} 的 {kind} 字段既必需又可选：{sorted(overlap)}")
    return problems


_PROBLEMS = validate()
if _PROBLEMS:                              # 声明写错不要等到跑起来才发现
    raise RuntimeError("功能声明不合法：\n  " + "\n  ".join(_PROBLEMS))


def all() -> Tuple[Decl, ...]:
    return DECLARATIONS


def ids() -> List[str]:
    """按声明顺序摊平的功能 id —— `features/__init__.py` 的加载顺序从这里来。"""
    return [d.id for d in DECLARATIONS]


def get(feature_id: str) -> Decl:
    key = str(feature_id or "").strip()
    if key not in DECL_BY_ID:
        raise KeyError(f"未知功能 {key!r}（可用：{ids()}）")
    return DECL_BY_ID[key]


def needs_of(feature_id: str) -> Tuple[str, ...]:
    return get(feature_id).needs


def accepts_upstream(feature_id: str) -> Tuple[str, ...]:
    return get(feature_id).accepts_upstream


# ============================================================================
# 功能线：一次运行要补哪些前置
# ============================================================================
#
# 依赖关系是 DAG，但运行单位是**一条线的一次尝试**：从目标功能往上把
# `upstream_required` 闭包补齐。账线是 contra → cleaning → {cashflow, entry_test}，
# 银行线是 bank_merge → bank_match；两条线互不依赖，各自一个 Run。

def ancestors(feature_id: str) -> List[str]:
    """目标功能 + 它所有硬依赖，按拓扑顺序（上游在前，目标在最后）。

    软依赖（`upstream_optional`）不在这里：有就接、没有也能跑，不挡起跑。
    """
    order: List[str] = []
    seen: set[str] = set()

    def visit(fid: str) -> None:
        if fid in seen:
            return
        seen.add(fid)
        decl = get(fid)
        for dep in decl.upstream_required:
            visit(dep)
        order.append(fid)

    visit(str(feature_id or "").strip())
    return order


def roots(feature_id: str) -> List[str]:
    """这条线的根功能（没有硬依赖的那些）。"""
    decls = [get(fid) for fid in ancestors(feature_id)]
    return [d.id for d in decls if not d.upstream_required]


def pipeline_of(feature_id: str) -> str:
    """线的稳定标识：根功能 id。多个根时用 `+` 拼起来（目前没有）。"""
    root_ids = roots(feature_id)
    if not root_ids:
        return str(feature_id or "").strip()
    return "+".join(sorted(root_ids))


def plan_for(feature_id: str) -> List[str]:
    """起这个功能要跑的功能清单（含目标）。"""
    return ancestors(feature_id)


def merge_plan(existing: Iterable[str], target: str) -> List[str]:
    """把目标闭包并进已有计划，保持拓扑顺序。"""
    order: List[str] = []
    seen: set[str] = set()

    def visit(fid: str) -> None:
        if fid in seen:
            return
        seen.add(fid)
        for dep in get(fid).upstream_required:
            visit(dep)
        order.append(fid)

    for fid in list(existing) + ancestors(target):
        visit(fid)
    return order


# ============================================================================
# 门槛：每类资料的必须字段 = 所有要这类资料的功能的 required 并集
# ============================================================================

def _field_order(kind: str) -> Tuple[str, ...]:
    """这类资料在字段表里的自然顺序（表单与报错都按它排）。

    不手写顺序：字段表已经是"人读这份表"的顺序，另抄一份迟早对不上。
    """
    try:
        if kinds.reader_of(kind) == "bank":
            from journal_io.bank import BANK_FIELDS
            return tuple(item.key for item in BANK_FIELDS)
        from journal_io.fields import FIELDS
        return tuple(item.key for item in FIELDS)
    except Exception:                      # noqa: BLE001 - 字段表读不到就不排序
        return ()


def _ordered(keys: Iterable[str], kind: str) -> Tuple[str, ...]:
    order = _field_order(kind)
    rank = {key: index for index, key in enumerate(order)}
    unique: List[str] = []
    for key in keys:
        if key not in unique:
            unique.append(key)
    return tuple(sorted(unique, key=lambda key: (rank.get(key, len(order)), key)))


def gate_of(kind: str) -> Dict[str, Tuple[str, ...]]:
    """一类资料的字段门槛：`{"required": (...), "optional": (...)}`。

    required = 所有 `needs` 含这类资料的功能的必须字段并集；optional = 可选字段
    并集减去 required。**与用户这次打算跑哪个功能无关**（用户拍板的任务级门槛）：
    只跑清洗的账也要齐 8 个字段，不提供按功能降级的口子。
    """
    target = str(kind or "").strip()
    if not kinds.has(target):
        raise KeyError(f"未知资料类型 {target!r}（可用：{kinds.ids()}）")
    required: List[str] = []
    optional: List[str] = []
    for decl in DECLARATIONS:
        if target not in decl.needs:
            continue
        need = decl.field_of(target)
        required.extend(need.required)
        optional.extend(need.optional)
    req = _ordered(required, target)
    opt = _ordered([key for key in optional if key not in req], target)
    return {"required": req, "optional": opt}


def gates() -> Dict[str, Dict[str, Tuple[str, ...]]]:
    """所有资料的门槛（`journal features` / 配置页一次拿走）。"""
    return {kind.id: gate_of(kind.id) for kind in kinds.all()}


def features_needing(kind: str) -> List[str]:
    """哪些功能用得上这类资料（上传时"传了能干什么"的提示）。"""
    return [d.id for d in DECLARATIONS if kind in d.needs]


def contract(feature_id: str) -> Dict[str, object]:
    """`Feature(**contract("cleaning"))` 要的那几项契约参数。

    功能模块的 `build()` 用它把声明装进 `Feature`：id / 中文名 / needs / fields /
    依赖都不再各抄一遍，**声明是唯一真相**。description、stages、exports
    仍然写在各功能自己那里（那些是它独有的实现，不是契约）。
    """
    decl = get(feature_id)
    return {
        "id": decl.id,
        "name": decl.name,
        "needs": decl.needs,
        "fields": decl.fields,
        "upstream_required": decl.upstream_required,
        "upstream_optional": decl.upstream_optional,
        "available": decl.available,
    }
