# -*- coding: utf-8 -*-
"""功能：成本计算（cost）—— **占位，尚未接入**。

它要的资料是**采购明细**（`journal_io/kinds.py` 的 `purchase`：物料 / 数量 /
单价），与序时账完全独立——所以声明里是 `available=False`：卡片立着，但建不出
只有它能跑的工作区。

`available=False` 的语义只有一条：**可以看，不能建任务**。建出来一份没有功能
能跑的数据，比暂时不让建更糟——它会以"0/1 功能可用"的形式永久留在工作区列表里，
用户每次看到都要重新判断一次"这是不是出错了"。

接入时要做的事（写在这里，免得只在某人的聊天记录里）：
  1. `features/cost/stages.py`：读表 → 归集物料 → 分摊 → 复核 → 导出；
  2. `build()` 里填 stages / exports；
  3. `features/declarations.py` 里把 `available` 改成 True，并按
     docs/design/workspace_v6.md §5 的口径重新核一遍 purchase 的必须/可选字段
     （现在那三条是占位）。
"""

from __future__ import annotations

from features.declarations import contract
from jobflow.feature import Feature


def build() -> Feature:
    return Feature(
        **contract("cost"),
        description="采购明细 → 物料成本；与序时账完全独立，尚未接入",
        stages=(),
    )
