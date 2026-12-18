# -*- coding: utf-8 -*-
"""journal_io —— 序时账的读写层（全项目唯一一份）。

功能层只跟三样东西打交道：

    from journal_io import read, write_sheets, FIELDS

    j = read("序时账.xlsx", requires=("voucher_id", "subject_l1", "debit", "credit"))
    j.df        # 带类型的原表（写回用它，原列原序不动）
    j.raw       # 全字符串保真视图（凭证号 0001 不丢零）
    j.keys("voucher_id")   # 键视图
    j.money("debit")       # 金额视图（去千分位、NaN→0）

    write_sheets({"结果": df}, "输出.xlsx", target="download")

**这里没有业务判断**：不认桶、不算现金流、不碰模型。只做"文件 ↔ 表"和"列名 ↔ 字段"。

分层与迁移见 `docs/design/architecture_v5.md`。
"""

from . import kinds  # noqa: F401
from .bank import (  # noqa: F401
    BANK_FIELD_BY_KEY,
    BANK_FIELDS,
    BANK_OPTIONAL,
    BANK_REQUIRED,
    DERIVED_EXPENSE,
    DERIVED_INCOME,
    Bank,
    BankSchema,
    bank_labels,
    label_of as bank_label_of,
    read_bank,
)
from .bank import build_schema as build_bank_schema  # noqa: F401
from .bank import describe_missing as describe_bank_missing  # noqa: F401
from .bank import detect as detect_bank  # noqa: F401
from .bank import fix_date_mapping  # noqa: F401
from .bank import (  # noqa: F401
    ACCOUNT_MIN_DIGITS,
    ACCOUNT_SAFE_DIGITS,
    MERGED_COLUMNS,
    PARTY_BY_DIRECTION,
    PREAMBLE_ACCOUNT,
    SYNTHETIC_COLUMNS,
    account_problems,
    account_summary,
    amount_series,
    apply_mapping as apply_bank_mapping,
    clean_account,
    direction_column_of,
    direction_of,
    find_direction_column,
    find_directional_party,
    find_preamble_account,
    resolve_directions,
    load_bank_files,
    load_bank_plan,
    merge_banks,
    normalize as normalize_bank,
)
from .probe import (  # noqa: F401
    SheetProbe,
    plan_from_groups,
    plan_from_options,
    plan_groups,
    plan_of,
    plan_warnings,
    probe_bank,
    sheet_heads,
)
from .intake import mapping_for, mapping_with_hints, scan  # noqa: F401
from .intake_library import (  # noqa: F401
    IntakeLibrary,
    intake_library_root,
)
from .intake_brief import build_brief  # noqa: F401
from .verify import TRIAL_ROWS, TRIAL_SHEETS  # noqa: F401
from .library import (  # noqa: F401
    AccountBook,
    HeaderLibrary,
    learn_from_plan as learn_bank_plan,
    library_root as bank_library_root,
)
from .header import detect_header_block, detect_header_row  # noqa: F401
from .readers import sheet_names  # noqa: F401
from .fields import (  # noqa: F401
    ALL_KEYS,
    FIELD_BY_KEY,
    FIELDS,
    FieldSpec,
    labels,
)
from .journal import Journal, parse_dates, read  # noqa: F401
from .readers import Source, read_frame, suffix_of  # noqa: F401
from .schema import (  # noqa: F401
    HEADER_WORDS,
    JournalSchema,
    build_schema,
    detect,
    from_legacy_mapping,
    legacy_key,
    preview,
    to_legacy_mapping,
    validate,
)
from .values import amount, text  # noqa: F401
from .writers import (  # noqa: F401
    BUDGET_SECONDS,
    CELLS_PER_SEC,
    MIME_CSV,
    MIME_XLSX,
    XLSX_MAX_ROWS,
    WriteResult,
    estimate_xlsx_seconds,
    parquet_safe,
    serialize_bytes,
    to_records,
    too_large_hint,
    will_be_slow,
    write_sheets,
    write_table,
)

__version__ = "1.0.0"

__all__ = [
    "read", "Journal", "JournalSchema", "read_frame", "suffix_of", "Source",
    "FIELDS", "FIELD_BY_KEY", "ALL_KEYS", "FieldSpec",
    "labels", "detect", "build_schema", "validate", "preview",
    "to_legacy_mapping", "from_legacy_mapping", "legacy_key",
    "HEADER_WORDS",
    # 银行流水（第二份数据契约）
    "read_bank", "Bank", "BankSchema", "BANK_FIELDS", "BANK_FIELD_BY_KEY",
    "BANK_REQUIRED", "BANK_OPTIONAL", "bank_labels", "bank_label_of",
    "detect_bank", "build_bank_schema", "describe_bank_missing",
    "clean_account", "account_problems", "account_summary",
    "ACCOUNT_MIN_DIGITS", "ACCOUNT_SAFE_DIGITS",
    "PREAMBLE_ACCOUNT", "PARTY_BY_DIRECTION", "SYNTHETIC_COLUMNS",
    "find_preamble_account",
    "direction_of", "find_direction_column", "direction_column_of",
    "amount_series", "resolve_directions",
    "find_directional_party",
    "probe_bank", "plan_of", "plan_from_options", "plan_from_groups",
    "plan_warnings", "plan_groups",
    "SheetProbe", "sheet_heads",
    # 资料接入 v8 · P0：扫描全部 Sheet / 按完整列名分组 / 列名 → 字段映射
    "scan", "mapping_for", "mapping_with_hints",
    "IntakeLibrary", "intake_library_root", "build_brief",
    "TRIAL_ROWS", "TRIAL_SHEETS",
    "load_bank_plan",
    "HeaderLibrary", "AccountBook", "learn_bank_plan", "bank_library_root",
    "DERIVED_INCOME", "DERIVED_EXPENSE",
    "write_table", "write_sheets", "serialize_bytes", "to_records",
    "WriteResult", "estimate_xlsx_seconds", "parquet_safe", "will_be_slow", "too_large_hint",
    "XLSX_MAX_ROWS", "BUDGET_SECONDS", "CELLS_PER_SEC", "MIME_XLSX", "MIME_CSV",
    "text", "amount",
]
