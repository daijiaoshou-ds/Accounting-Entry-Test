# -*- coding: utf-8 -*-
"""内置种子：已知银行的表头 → 映射。

种子只解决"新机器、还没学习记录"的第一跑：列名组合对得上就不用再确认一次。
运行时的库（`_storage_jobs/.bank/bank_library.json`）永远优先，学习到的映射会盖过
种子；种子本身不改、不写盘。

签名规则与 `journal_io.probe` 一致：列名按原顺序用 `|` 拼接。签名要求**整行
列名完全一致**——多一列少一列都不算，宁可让人确认一次，也不要拿近似签名套
错列。

目前只收真实见过、且整行映射能写死的两种导出（招行对公、建行对公）。新银行
在第一次确认后会自动进运行时库，不必往这里加。
"""

from __future__ import annotations

from typing import Any, Dict, Tuple

# 招商银行对公（真实导出，含来源标记列）
CMB_COLUMNS: Tuple[str, ...] = (
    "账号", "交易日", "币种", "交易时间", "起息日", "交易类型",
    "借方金额", "贷方金额", "余额", "摘要", "流水号", "流程实例号",
    "业务名称", "用途", "业务参考号", "业务摘要", "其它摘要",
    "收(付)方分行名", "交易方名称", "收(付)方账号", "收(付)方开户行行号",
    "收(付)方开户行名", "收(付)方开户行地址", "母(子)公司账号分行名",
    "母(子)公司账号", "母(子)公司名称", "信息标志", "有否附件信息",
    "冲账标志", "扩展摘要", "交易分析码", "票据号", "商务支付订单号",
    "内部编号", "公司一卡通号", "账号名称2", "_来源工作簿", "_来源工作表",
)

# 建设银行对公（常见列序）
CCB_COLUMNS: Tuple[str, ...] = (
    "交易日期", "交易方名称", "借方金额", "贷方金额", "摘要", "流水号", "账号",
)

SEED_HEADERS: Dict[str, Dict[str, Any]] = {
    "|".join(CMB_COLUMNS): {
        "bank": "招商银行",
        "columns": list(CMB_COLUMNS),
        "mapping": {
            "tx_date": "交易日", "serial_no": "流水号",
            "counterparty": "交易方名称", "summary": "摘要",
            "balance": "余额", "expense": "借方金额",
            "income": "贷方金额", "account": "账号",
        },
    },
    "|".join(CCB_COLUMNS): {
        "bank": "建设银行",
        "columns": list(CCB_COLUMNS),
        "mapping": {
            "tx_date": "交易日期", "counterparty": "交易方名称",
            "expense": "借方金额", "income": "贷方金额",
            "summary": "摘要", "serial_no": "流水号", "account": "账号",
        },
    },
}


def seed_entry(signature: str) -> Dict[str, Any]:
    """按签名取种子；没有就是空 dict。返回的是副本，调用方改不到种子。"""
    found = SEED_HEADERS.get(str(signature or ""))
    if not found:
        return {}
    return {
        "signature": signature,
        "columns": list(found["columns"]),
        "mapping": dict(found["mapping"]),
        "source": "seed",
        "bank": found.get("bank", ""),
        "hits": 0,
    }
