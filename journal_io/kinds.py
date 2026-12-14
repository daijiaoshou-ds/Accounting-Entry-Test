# -*- coding: utf-8 -*-
"""资料类型（kind）—— 工作区里「用户上传的到底是什么」。

旧模型按「域」分：一个域 = 一份可以共用的数据配置 + 挂在它上面的一组功能。
域同时决定三件事（上传什么、文件算不算这份数据、卡片怎么分组），结果是把
**功能和资料需求绑在一起**：序时账被所有层共享，却要按层各传一次；加一种新
资料就要造一个新域。

新模型只认两件事：

    资料（Dataset）  用户上传并声明类型的一份数据，类型见下面的 `KINDS`
    功能（Feature）  自己声明要哪些资料、要哪些字段、依赖谁
                     （真相在 `features/declarations.py`）

所以这里只留「资料类型」这一个注册表，**不写任何功能名**——"哪些功能用得上"
是从功能声明那边并出来的，不是在这里手写一份。

**kind 的 id 就是 jobflow 的输入角色**：起跑时 `--input ledger=<文件>`，
`jobflow`、阶段机、`features/*/stages.py`、`ctx.input("bank")` 一行都不用改。

规则（用户拍板，不要改）：

- 每种类型在每个工作区里最多一份资料；**一份资料可以由多个文件组成**
  （12 个月的银行流水逻辑上是同一份），`many` 说的就是这个。
- 再来第二份同类型 → 直接拒绝，提示新建工作区；不做替换 / 追加两套分支。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, List, Tuple

# 上传允许的后缀：账、流水、采购明细都是 Excel/CSV，先统一
ACCEPT: Tuple[str, ...] = (".xlsx", ".xls", ".xlsm", ".csv")


@dataclass(frozen=True)
class KindSpec:
    """一种资料类型。

    Attributes:
        id: 短标识，**同时是 jobflow 的输入角色**（`--input <id>=<文件>`）
        label: 中文标签（上传入口、资料卡、报错文案都由它生成，不在前端写死）
        reader: 用哪套字段空间读这张表。`journal` = 序时账/采购明细
            （`journal_io.fields`），`bank` = 银行流水（`journal_io.bank`）
        many: 一份资料能否由多个文件组成。序时账目前只读第一份（多份账还没支持），
            银行流水的多银行/多月/多 sheet 是常态
        hint: 上传入口的副标题，写清要哪几列
    """

    id: str
    label: str
    reader: str = "journal"
    many: bool = False
    hint: str = ""
    accept: Tuple[str, ...] = ACCEPT


# 顺序 = 新建工作区里的资料顺序，也是「先传哪一份」的推荐顺序
KINDS: Tuple[KindSpec, ...] = (
    KindSpec(
        id="ledger",
        label="序时账",
        reader="journal",
        many=False,
        hint="凭证号 / 日期 / 一级科目 / 明细科目 / 摘要 / 借方 / 贷方 / 制单人；"
             "一个工作区只放一份（多个月分表请先合成一份账）",
    ),
    KindSpec(
        id="bank",
        label="银行流水",
        reader="bank",
        many=True,
        hint="交易日期 / 银行账号（本方）/ 收入金额 / 支出金额（交易方可选）；"
             "多银行、多月、多 sheet 一次传齐，合并功能会把它们接起来",
    ),
    KindSpec(
        id="purchase",
        label="采购明细",
        reader="journal",
        many=True,
        hint="物料 / 数量 / 单价；成本计算用，功能尚未接入",
    ),
)

KIND_BY_ID: Dict[str, KindSpec] = {k.id: k for k in KINDS}
KIND_IDS: Tuple[str, ...] = tuple(k.id for k in KINDS)


def all() -> Tuple[KindSpec, ...]:
    return KINDS


def ids() -> List[str]:
    return list(KIND_IDS)


def has(kind_id: str) -> bool:
    return str(kind_id or "").strip() in KIND_BY_ID


def get(kind_id: str) -> KindSpec:
    key = str(kind_id or "").strip()
    if key not in KIND_BY_ID:
        raise KeyError(f"未知资料类型 {key!r}（可用：{ids()}）")
    return KIND_BY_ID[key]


def of_reader(reader: str) -> Tuple[KindSpec, ...]:
    """哪几种资料共用同一套字段空间（inspect / 字段表单用）。"""
    return tuple(k for k in KINDS if k.reader == str(reader or ""))


def label_of(kind_id: str) -> str:
    spec = KIND_BY_ID.get(str(kind_id or "").strip())
    return spec.label if spec else str(kind_id or "")


def reader_of(kind_id: str) -> str:
    spec = KIND_BY_ID.get(str(kind_id or "").strip())
    return spec.reader if spec else "journal"


def manifest() -> List[Dict[str, object]]:
    """给前端 / CLI 的纯数据清单（不 import 任何功能模块）。

    `required` / `optional` 是**门槛**（所有功能声明的并集），由
    `features.declarations.gate_of` 补齐；这里不写死，免得两套真相。
    """
    return [{
        "id": k.id,
        "label": k.label,
        "reader": k.reader,
        "many": bool(k.many),
        "hint": k.hint,
        "accept": list(k.accept),
    } for k in KINDS]
