# -*- coding: utf-8 -*-
"""`journal` 命令行 —— 程序与 AI 打交道的唯一入口。

    journal features                       列出功能（前端菜单也读这个）
    journal env                            东西在哪：仓库 / 任务目录 / 模型 / 桶表 / 复核口径
    journal inspect "序时账.xlsx"            读表：列名 + 建议映射 + 缺哪些必需字段
    journal create "序时账.xlsx" --feature cleaning
                                           只建功能线运行（后台起任务时先拿 run_id）
    journal run  "序时账.xlsx" --feature cashflow
                                           建一条功能线并跑到第一个 AI 阶段
    journal inbox                          有哪些任务在等 AI（agent 一进来先看这个）
    journal next <run_id>                  下一步 + 待办条目（内联，最多 30 条）
    journal request <run_id>               分页取待办（条数多时用）
    journal submit <run_id> --file decisions.json [--by ai|human]
    journal report <run_id>                结果摘要（跑完之后给用户看）
    journal status <run_id>
    journal resume <run_id>                失败修好后继续
    journal abort  <run_id>                中止（先杀进程再调它）
    journal export <run_id> [--dest 路径]   取出产物
    journal bank-lib                       银行流水全局库：表头映射 / 词级别名 / 账号台账

约定：stdout 只输出**单行 JSON**（前缀 `RESULT `），进度走 stderr。
AI 解析时只认 `RESULT ` 开头那一行；人看的话加 `--pretty`。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

RESULT_PREFIX = "RESULT "


# ============================================================================
# 输出
# ============================================================================

def _log(msg: str) -> None:
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


def _emit(payload: Dict[str, Any], pretty: bool = False) -> int:
    text = json.dumps(payload, ensure_ascii=False, default=str)
    if pretty:
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2,
                                    default=str) + "\n")
    else:
        sys.stdout.write(RESULT_PREFIX + text + "\n")
    sys.stdout.flush()
    ok = payload.get("ok", True)
    status = payload.get("status")
    return 0 if ok and status != "failed" else 1


# ============================================================================
# 选项与输入
# ============================================================================

def _read_mapping(raw: str) -> Dict[str, str]:
    """字段映射的三种写法：JSON 串 / @文件 / 已存在的文件路径。

    值可以是空串（表示"这个字段不映射"），会被丢掉——空列名传给 `run_read`
    只会在校验那里报一句"表里没有这一列"，不如在这里就不传。
    """
    text = raw.strip()
    if text.startswith("@"):
        text = Path(text[1:].strip()).read_text(encoding="utf-8-sig")
    elif not text.startswith("{") and Path(text).is_file():
        text = Path(text).read_text(encoding="utf-8-sig")
    try:
        value = json.loads(text)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"--mapping 不是合法 JSON：{exc}") from None
    if not isinstance(value, dict):
        raise SystemExit(f"--mapping 必须是对象：{{\"voucher_id\": \"凭证号\", …}}，收到 {type(value).__name__}")
    return {str(k): str(v).strip() for k, v in value.items()
            if v is not None and str(v).strip()}


def _read_json(raw: str) -> Any:
    """JSON 串 / @文件 → 原样的对象（嵌套结构，不做扁平化）。

    `--bank-options` 是 `{文件名: {sheet, header_row, mapping}}`，不能像字段映射
    那样把值都强制转成字符串。
    """
    text = raw.strip()
    if text.startswith("@"):
        text = Path(text[1:].strip()).read_text(encoding="utf-8-sig")
    elif not text.startswith("{") and Path(text).is_file():
        text = Path(text).read_text(encoding="utf-8-sig")
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        raise SystemExit(f"不是合法 JSON：{exc}") from None


def _parse_options(args) -> Dict[str, Any]:
    """`--option` / `--mapping` / `--max-review` → `options` 字典。

    `--mapping` 是"配置字段"那一步的入口。以前只有 HTTP 的 Form 能传它：
    命令行只能给扁平的 `--option k=v`，而 `run_read` 拿到的 `options["mapping"]`
    必须是 dict——传字符串进去会直接崩在 `.items()` 上。

    `--bank-mapping` 是银行流水那份表的映射（角色化输入的第二份）。它不叫
    `--mapping` 的第二种形态，是因为两者字段空间不同：序时账的 mapping 进了
    `run_read`，流水的 mapping 只被银行流水核对读，混在一起会被对方误用。
    """
    options: Dict[str, Any] = {}
    for raw in args.option or []:
        if "=" not in raw:
            raise SystemExit(f"--option 格式错：{raw!r}，应形如 key=value")
        k, v = raw.split("=", 1)
        options[k.strip()] = v.strip()
    if getattr(args, "max_review", None):
        options["max_review"] = int(args.max_review)
    if getattr(args, "mapping", None):
        options["mapping"] = _read_mapping(args.mapping)
    if getattr(args, "bank_mapping", None):
        options["bank_mapping"] = _read_mapping(args.bank_mapping)
    if getattr(args, "bank_options", None):
        # 按文件给：{"招行1月.xlsx": {"sheet": "...", "header_row": 4, "mapping": {...}}}
        options["bank_options"] = _read_json(args.bank_options)
    if getattr(args, "pairing", None):
        # 账号 → 明细科目：{"755918593110503": "银行存款-招行755918593110503"}
        options["pairing"] = _read_json(args.pairing)
    return options


def _parse_inputs(args) -> Dict[str, list]:
    """`--input 角色=文件`（可重复）→ `{role: [path, ...]}`。"""
    out: Dict[str, list] = {}
    for raw in getattr(args, "inputs", None) or []:
        text = str(raw).strip()
        if "=" not in text:
            raise SystemExit(f"--input 格式错：{text!r}，应形如 角色=文件路径")
        role, path = text.split("=", 1)
        role, path = role.strip(), path.strip()
        if not role or not path:
            raise SystemExit(f"--input 格式错：{text!r}，角色和路径都不能空")
        out.setdefault(role, []).append(path)
    return out


def _primary_role(feature_id: str) -> str:
    """功能的主资料类型（= 输入角色）。不 import 功能模块（那会拉起 torch）。"""
    try:
        from features import declarations
        return declarations.get(feature_id).kind
    except Exception:               # noqa: BLE001 - 契约拿不到就按老行为走
        return ""


def _source_or_upstream(file, options: Dict[str, Any],
                        feature_id: str = "", inputs=None):
    """有文件就用文件；只给了 `upstream=<job_id>` 就用上游那份原件。

    接上游时必须用**同一份账**：文件名与 sha 都要对得上，`link` 阶段才搬得进去。
    这里直接拿上游的原件建任务，比让调用方再传一次更不容易错。
    """
    if file:
        return file
    role = _primary_role(feature_id)
    given = (inputs or {}).get(role) if role else None
    if given:
        return given[0]
    jid = options.get("upstream")
    if not jid:
        raise SystemExit("要么给序时账文件，要么 --input ledger=<文件>，"
                         "要么 --option upstream=<job_id>")
    from jobflow import Job

    up = Job.open(jid)
    src = up.dir / str((up.state.get("input") or {}).get("file") or "")
    if not src.is_file():
        raise SystemExit(f"上游任务 {jid} 的原件找不到了：{src}")
    return src


# ============================================================================
# 命令
# ============================================================================

def cmd_features(args) -> Dict[str, Any]:
    import features
    # kinds 是纯数据（不 import 功能模块）：页面靠它建"这批文件是什么"的选择器、
    # 配置页的必须/可选字段、新工作区的资料卡。字段门槛是所有功能声明的并集。
    return {"ok": True, "features": features.manifests(), "kinds": features.kinds()}


def cmd_env(args) -> Dict[str, Any]:
    """「东西在哪」——给插件与外部调用方的一条命令。

    插件以前自己拼这些路径（`join(repo, 'core/nn/_storage')` 之类），于是每次
    挪目录都要改 JS，改漏了还不报错（桶表读不到只是少一段提示）。路径的真相
    在 Python 这边，就让它从这里问：**目录布局只有一处**。

    只读，不加载模型、不碰任何任务。
    """
    import sys
    from jobflow import config as jobflow_config
    from core.classify.config import get_nn_storage_dir, NN_MODEL_CACHE_DIR
    from core.classify.bucket_registry_v10 import taxonomy_path
    import features

    repo = Path(jobflow_config.REPO_ROOT)
    features_dir = repo / "features"
    # 复核口径跟功能目录一起走：有 `review-guide.md` 的功能才有（现在三个）
    guides = {p.parent.name: str(p)
              for p in sorted(features_dir.glob("*/review-guide.md"))}
    return {
        "ok": True,
        "repo": str(repo),
        "jobs_dir": str(jobflow_config.JOBS_DIR),
        "model_dir": str(get_nn_storage_dir()),
        "model_cache": str(NN_MODEL_CACHE_DIR),
        "taxonomy": str(taxonomy_path()),
        "review_guides": guides,
        "features": features.ids(),
        "python": sys.executable,
        "python_version": sys.version.split()[0],
    }


def cmd_inspect(args) -> Dict[str, Any]:
    """读表并报"列名 ↔ 字段"的识别结果：不建任务、不加载模型。

    **按资料类型看表**（`--kind`）：类型决定这份表算不算这类资料、要哪些字段。
    字段门槛是**所有要这类资料的功能的并集**（`features/declarations.py` 的
    `gate_of`），不是按功能现算——工作区的门槛就是这么来的。

    返回给前端的两段是关键：
      · `required`：必须字段，每个带识别到的列 + 样例值 —— 已识别的默认折叠，
        只把没认出来的摆到人面前；
      · `unused`：没参与映射的列，**默认状态就是"不参与"**，不是"待归类"。
        这样配置量才不随列数增长。

    只读 `journal_io` + 纯数据的声明表，**不 import features 的功能模块**——
    为一个字段清单把 torch 拉起来不值（约 2 秒）。
    """
    import journal_io
    from features import declarations
    from journal_io import kinds

    path = Path(args.file)
    if not path.is_file():
        raise SystemExit(f"文件不存在：{path}")

    # 资料类型：--kind 是正名；--role 是它的老名字（同一个东西）；
    # --domain 是更早的"域"，只在它恰好等于一个资料类型时还能用。
    raw_kind = (getattr(args, "kind", "") or getattr(args, "role", "")
                or getattr(args, "domain", "") or "").strip()
    feature_id = (args.feature or "").strip()
    if not raw_kind and feature_id:
        try:
            raw_kind = declarations.get(feature_id).kind
        except KeyError:
            raise SystemExit(f"未知功能 {feature_id!r}（可用：{declarations.ids()}）") from None
    if not raw_kind:
        raw_kind = "ledger"
    try:
        spec = kinds.get(raw_kind)
    except KeyError as exc:
        raise SystemExit(str(exc)) from None

    gate = declarations.gate_of(spec.id)
    required = tuple(gate["required"])
    keys = required + tuple(k for k in gate["optional"] if k not in required)

    sheet_info: List[Dict[str, Any]] = []
    if spec.reader == "bank":
        # 一份工作簿可能有十几张表（封面/分月/业务明细）。先探针把所有 sheet 的
        # 表头都看一遍，再把"最像流水的那张"读出来给配置页——只读第一张会让人
        # 对着一张封面配字段。`--sheet` / `--header-row` 是页面改过表头行之后的
        # 回读：只重探这一张，列名和映射跟着换。
        sheet_opt = str(getattr(args, "sheet", "") or "").strip()
        header_opt = getattr(args, "header_row", None)
        header_rows_opt = max(int(getattr(args, "header_rows", 1) or 1), 1)
        overrides: Dict[str, Any] = {}
        if sheet_opt or header_opt is not None:
            entry: Dict[str, Any] = {}
            if header_opt is not None:
                entry["header_row"] = int(header_opt)
            if header_rows_opt > 1:
                entry["header_rows"] = header_rows_opt
            if sheet_opt:
                overrides[f"{path.name}!{sheet_opt}"] = entry
                overrides[sheet_opt] = entry
            else:
                overrides[path.name] = entry
        probes = journal_io.probe_bank([{"path": str(path), "name": path.name}],
                                       options=overrides)
        plan = journal_io.plan_of(probes)
        sheet_info = [{
            "sheet": item["sheet"],
            "include": item["include"],
            "header_row": item["header_row"],
            "header_rows": item["header_rows"],
            "confident": item["confident"],
            "rows_head": item["rows_head"],
            "group": item["group"],
            "reason": item["reason"],
            "mapping": item["mapping"],
            "columns": item["columns"],
            "missing": item["missing"],
        } for item in plan["sheets"]]
        chosen = None
        if sheet_opt:
            chosen = next((item for item in plan["sheets"]
                           if item["sheet"] == sheet_opt), None)
        if chosen is None:
            chosen = next((item for item in plan["sheets"] if item["include"]), None)
        if chosen is None and plan["sheets"]:
            chosen = max(plan["sheets"], key=lambda item: int(item.get("score") or 0))
        if chosen is not None:
            j = journal_io.read_bank(
                path, sheet=chosen["sheet"] or None,
                header_row=chosen["header_row"],
                header_rows=chosen["header_rows"], requires=())
        else:
            j = journal_io.read_bank(path, requires=())
        label_of = journal_io.bank_label_of
        label_list = journal_io.bank_labels
    else:
        # 账 / 采购明细：和流水共用同一套表头探测（只是词表换成字段别名）。
        # 页面改过表头行就按那个行号读；没改过就自动找——真实导出常在标题、
        # 期间、空行之后才是列名，按第 1 行读会把整份表认成没有列名。
        j = journal_io.read(
            path, requires=(),
            sheet=(str(getattr(args, "sheet", "") or "").strip() or None),
            header_row=getattr(args, "header_row", None),
            header_rows=max(int(getattr(args, "header_rows", 1) or 1), 1))
        label_of = lambda key: (journal_io.FIELD_BY_KEY[key].label   # noqa: E731
                                if key in journal_io.FIELD_BY_KEY else key)
        label_list = journal_io.labels
    mapping = dict(j.schema.mapping)
    missing = [k for k in required if not mapping.get(k)]
    typed = j.df

    def _samples(column: str, limit: int = 3):
        """这列长什么样 —— 比置信度百分比有用：人看一眼样例就知道对不对。"""
        if not column or column not in typed.columns:
            return []
        out: List[str] = []
        for value in typed[column].dropna().head(limit).tolist():
            text = str(value).strip()
            if text and text.lower() != "nan":
                out.append(text)
        return out

    def _row(key: str) -> Dict[str, Any]:
        column = mapping.get(key, "")
        return {
            "key": key,
            "label": label_of(key),
            "column": column,
            "required": key in required,
            # auto = 列名规则认出来的；missing = 没认到，要人看一眼
            "status": "auto" if column else ("missing" if key in required else "empty"),
            "samples": _samples(column),
        }

    required_rows = [_row(k) for k in required]
    optional_rows = [_row(k) for k in keys if k not in required]

    used = set(mapping.values())
    unused = [{"column": str(c), "samples": _samples(str(c))}
              for c in j.columns if str(c) not in used]

    return {
        "ok": True,
        "filename": path.name,
        # 这份表是什么（资料类型），以及页面上怎么称呼它
        "kind": spec.id,
        "kind_label": spec.label,
        "kind_many": bool(spec.many),
        "hint": spec.hint,
        "reader": spec.reader,
        "rows": int(len(j)),
        "columns": list(j.columns),
        "engine": j.schema.engine,
        "sheet": getattr(j.schema, "sheet", ""),
        "header_row": int(getattr(j.schema, "header_row", 0) or 0),
        "header_rows": int(getattr(j.schema, "header_rows", 1) or 1),
        "header_confident": bool(getattr(j.schema, "header_confident", True)),
        # 工作簿里每张表的探测结果（银行流水才有）：配置页据此让人勾选/改表头行
        "sheets": sheet_info,
        "suggested_mapping": mapping,
        "unmapped": [item["column"] for item in unused],
        # ── 配置页只渲染这两段 ──
        "required": required_rows,
        "optional": optional_rows,
        "unused": unused,
        # 门槛：必须字段缺了就不能建工作区（页面标红，不给跳过）
        "gate": {"required": list(required),
                 "optional": [k for k in keys if k not in required]},
        "missing": missing,
        "missing_labels": label_list(missing),
        "mapping_complete": not missing,
        # 老结构：agent 侧文本渲染与早一版页面还在读它
        "fields": [{"key": r["key"], "label": r["label"], "required": r["required"],
                    "column": r["column"]} for r in required_rows + optional_rows],
        # 前 5 行够看出列长什么样；整表交给前端也没意义（一本账 6 万行）
        "preview": json.loads(
            typed.head(5).to_json(orient="records", force_ascii=False)),
    }


def cmd_scan(args) -> Dict[str, Any]:
    """扫描一批文件的所有 Sheet：表头行、列名、按完整列名分出的组。

    不选类型、不出映射、不建任务——加资料时用户还没说"这是什么"，能确定的
    只有结构。坏文件、空表逐条带 error/reason，不中断整批。
    """
    import journal_io

    files = [{"path": str(Path(path)), "name": Path(path).name}
             for path in (args.files or [])]
    overrides = _read_json(args.override) if getattr(args, "override", "") else {}
    if overrides and not isinstance(overrides, dict):
        raise SystemExit("--override 要是对象（与 bank_options 同形）")
    return journal_io.scan(files, overrides=overrides)


def cmd_map(args) -> Dict[str, Any]:
    """列名 + 资料类型 → 字段映射（纯函数，不读文件）。

    加资料页给一组列名选完类型后调它；服务端保存前也用它验门槛——
    谁都不要为了"认列"再打开一次表。
    """
    import journal_io
    from features import declarations

    kind = str(getattr(args, "kind", "") or "").strip()
    if not kind:
        raise SystemExit("--kind 必填（ledger / bank / purchase）")
    columns = _read_json(args.columns)
    if not isinstance(columns, list):
        raise SystemExit("--columns 要是 JSON 数组（列名清单）")
    gate = declarations.gate_of(kind)
    required = gate["required"]
    optional = gate["optional"]
    if getattr(args, "required", ""):
        raw = _read_json(args.required)
        required = tuple(raw) if isinstance(raw, list) else (str(raw),)
    direction = _json_arg(getattr(args, "direction", ""))
    party = _json_arg(getattr(args, "party", ""))
    stats = _json_arg(getattr(args, "column_stats", ""))
    # 列里没有账号但扫描在表头区找到了 → 落保留列名；单金额列 → 折算列；
    # 付款人/收款人两列 + 方向 → 按方向取交易方。与 brief 的建议同一套规则。
    value = journal_io.mapping_with_hints(
        columns, kind, required,
        account=_account_hint(getattr(args, "account", "")),
        direction=direction, party=party, stats=stats)
    sources = value.pop("sources", {})
    bank_kind = journal_io.kinds.reader_of(kind) == "bank"
    label_of = (journal_io.bank_labels
                if bank_kind
                else journal_io.labels)
    out = {"ok": True, **value,
           "required": list(required),
           "required_labels": label_of(required),
           "optional": list(optional),
           "optional_labels": label_of(optional),
           "missing_labels": label_of(value.get("missing") or []),
           # 映射可以指向的合成列（不在原表列里，读表时兑现）。
           # 工作区保存的列校验要放行这些，不能当成"指向了不存在的列"。
           "synthetic": list(journal_io.SYNTHETIC_COLUMNS) if bank_kind else []}
    if sources:
        out["sources"] = sources
        # 老页面（没刷新的）还读这个键
        if "account" in sources:
            out["account_source"] = sources["account"]
    # 历史沉淀（只读展示/预填参考；不改 mapping 本身，也不参与校验）
    from journal_io.intake_library import IntakeLibrary
    out["history"] = IntakeLibrary().history(columns)
    return out


def cmd_verify(args) -> Dict[str, Any]:
    """校验一份字段组计划：契约（键 / 列 / 必须字段）+ 试读（同源读表采样）。

    必须字段门槛在 CLI 注入（`journal_io` 不 import features）。不写任何文件：
    任务层 `validateIntake` 在保存 / 改配置 / AI 提交前都调它。
    """
    from journal_io.verify import verify as verify_plan
    from journal_io import kinds as kind_registry
    from features import declarations

    plan = _read_json(args.plan)
    if not isinstance(plan, dict):
        raise SystemExit("verify 的输入必须是对象：{\"groups\": [...]}")
    requirements = {kind.id: tuple(declarations.gate_of(kind.id)["required"])
                    for kind in kind_registry.all()}
    return verify_plan(plan, requirements=requirements)


def cmd_intake_brief(args) -> Dict[str, Any]:
    """AI 配置资料用的 brief：扫描结果 + kinds/字段契约 + 库建议（不读文件）。"""
    from journal_io import kinds as kind_registry
    from journal_io.intake_brief import build_brief
    from features import declarations

    plan = _read_json(args.plan)
    if not isinstance(plan, dict):
        raise SystemExit("intake-brief 的输入必须是对象")
    gates = {kind.id: declarations.gate_of(kind.id)
             for kind in kind_registry.all()}
    return build_brief(plan, gates)


def cmd_intake_learn(args) -> Dict[str, Any]:
    """内部学习命令：只把人确认过的最终配置写进沉淀库。"""
    from journal_io.intake_library import IntakeLibrary

    plan = _read_json(args.plan)
    if not isinstance(plan, dict):
        raise SystemExit("intake-learn 的输入必须是对象：{\"source\", \"groups\"}")
    groups = plan.get("groups")
    if not isinstance(groups, list):
        raise SystemExit("intake-learn 缺 groups 数组")
    source = str(plan.get("source") or getattr(args, "source", "") or "manual")
    library = IntakeLibrary()
    learned = library.learn(groups, source=source)
    return {"ok": True, "root": str(library.root), "learned": learned}


def cmd_intake_lib(args) -> Dict[str, Any]:
    """看/删资料接入沉淀库：签名映射（按 kind+签名）与按 kind 分桶的词票。"""
    from journal_io.intake_library import IntakeLibrary

    root = Path(args.root).expanduser() if getattr(args, "root", "") else None
    library = IntakeLibrary(root)
    result: Dict[str, Any] = {"ok": True, "root": str(library.root)}
    entries = library.entries()
    if getattr(args, "forget_header", ""):
        value = str(args.forget_header).strip()
        target = value
        if value.isdigit() and 1 <= int(value) <= len(entries):
            target = str(entries[int(value) - 1].get("key") or "")
        result["forgotten_header"] = library.forget_header(target) if target else 0
        entries = library.entries()
    if getattr(args, "forget_word", ""):
        raw = str(args.forget_word).strip()
        if ":" not in raw:
            raise SystemExit("--forget-word 需要 <kind>:<column>")
        kind, column = raw.split(":", 1)
        result["forgotten_word"] = library.forget_word(kind.strip(), column.strip())
    result["signatures"] = entries
    result["words"] = library.words()
    return result


def _account_hint(raw: Any) -> Dict[str, Any]:
    """`--account` 的两种写法：JSON `{value,label}`（页面）或纯账号数字（人）。"""
    text = str(raw if raw is not None else "").strip()
    if not text:
        return {}
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        value = text
    if isinstance(value, dict):
        digits = re.sub(r"\D", "", str(value.get("value") or ""))
        if not digits:
            return {}
        out = {str(key): item for key, item in value.items()}
        out["value"] = digits
        return out
    digits = re.sub(r"\D", "", str(value))
    return {"value": digits} if digits else {}


def _json_arg(raw: Any) -> Dict[str, Any]:
    """`--direction` / `--party`：JSON 对象；不是对象就当没给。"""
    text = str(raw if raw is not None else "").strip()
    if not text:
        return {}
    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        return {}
    return value if isinstance(value, dict) else {}


def _subject_report(j, out_dir: Path) -> Dict[str, Any]:
    """配账时该人看一眼的科目：归一化之后仍不是标准一级科目的写法。

    这批就是"别名表收不下"的：客户名当一级科目、银行账户名当一级科目、临时
    过渡科目……它们能照常往下跑（模型按摘要判），但科目信号是偏的——比如一个
    没认出来的账户名不会被当成货币资金。配账是唯一适合和人对一次科目的时机：
    跑起来之后再改，得把已经判好的账整本重算。

    报告落进 `prepared/unknown_subjects.json`，页面据此弹出"对一下科目"。
    """
    from core.classify.subjects import standard_subjects, unmapped

    standard = sorted(standard_subjects())
    try:
        items = unmapped(j.df, j.schema.legacy(), standard=set(standard))
        error = ""
    except Exception as exc:  # noqa: BLE001 - 扫描失败不能挡住配账
        items, error = [], f"{type(exc).__name__}: {exc}"

    if items:
        (out_dir / "unknown_subjects.json").write_text(
            json.dumps({"generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                        "items": items}, ensure_ascii=False, indent=2),
            encoding="utf-8")
    return {"unknown": items, "standard": standard, "scan_error": error}


def cmd_prepare(args) -> Dict[str, Any]:
    """算一张账的科目组合（一级 / 一级+明细），落到指定目录。

    这份结果不属于某个任务，是**账本身**的属性：账套配置时跑一次，之后各功能
    共用。只做原生账上的组合，不做 SS 归一化——归一化后的"模式"是对方科目分析
    自己的逻辑，拿它当公共资产，别的功能看到的就不是账上写的那个样子了。

    一次配账顺带算出「未知科目」清单（别名表收不下的写法）：配账是唯一该和
    人对一次科目的时机——跑起来之后再改，得把已经判好的账整本重算。
    """
    import journal_io
    from .prepare import prepare, read_plan

    plan_path = str(getattr(args, "plan", "") or "").strip()
    if plan_path:
        if not Path(plan_path).is_file():
            raise SystemExit(f"计划文件不存在：{plan_path}")
        j = read_plan(plan_path)
    else:
        if not getattr(args, "file", ""):
            raise SystemExit("要给序时账文件，或用 --plan 给工作区的 prepare.json")
        path = Path(args.file)
        if not path.is_file():
            raise SystemExit(f"文件不存在：{path}")
        j = journal_io.read(
            path, requires=(),
            sheet=(str(getattr(args, "sheet", "") or "").strip() or None),
            header_row=getattr(args, "header_row", None),
            header_rows=max(int(getattr(args, "header_rows", 1) or 1), 1))
    for key, col in (_read_mapping(args.mapping) if getattr(args, "mapping", "") else {}).items():
        if col not in j.df.columns:
            raise ValueError(f"mapping 里 {key}={col!r}：表里没有这一列")
        j.schema.mapping[key] = col
    j.require(("voucher_id", "subject_l1", "debit", "credit"))
    if getattr(args, "gate", False):
        # 工作区建账：按**资料门槛**再校验一遍（所有功能的必须字段并集）。
        # 页面已经拦过一次，这里是服务端那一道——别让一次直连 API 绕过门槛，
        # 建出一份"所有功能都跑不动"的工作区。
        from features import declarations
        j.require(tuple(declarations.gate_of("ledger")["required"]))

    out_dir = Path(args.out)
    summary = prepare(j, out_dir)
    summary.update(_subject_report(j, out_dir))
    return {"ok": True, **summary}


def _parse_alias_pairs(values) -> Dict[str, str]:
    """把 `--set` 收到的值摊平成 {账上写法: 标准科目}。

    两种写法都得认：
      - 一次给多条：``--set 万和=其他应收款 阿里巴巴=其他应收款``（页面选的是一批）
      - 重复同一个开关：``--set 万和=其他应收款 --set 阿里巴巴=其他应收款``

    之前只认后一种（argparse ``action="append"`` 不带 ``nargs``），页面按前一种拼
    命令行，选第二个科目起就整条命令报 ``unrecognized arguments``，一个也写不进去
    ——而且退的是 argparse 的用法错误，不是"这条对应关系不合法"，看着像别的问题。
    """
    pairs: Dict[str, str] = {}
    for group in values or []:
        items = group if isinstance(group, (list, tuple)) else [group]
        for item in items:
            text = str(item or "")
            if "=" not in text:
                raise SystemExit(f"--set 需要「账上写法=标准科目」，收到：{text}")
            raw, target = text.split("=", 1)
            pairs[raw.strip()] = target.strip()
    return pairs


def cmd_alias(args) -> Dict[str, Any]:
    """把「账上写法 → 标准一级科目」写进别名表（全局，所有账共用）。

    这是配账时那个"对一下科目"的落盘动作：页面上选完标准科目，这里校验目标
    科目合法、追加到别名表、清掉内存缓存。**不用重训**，下一次读表即生效。
    """
    from accounting_domain.subject_norm import add_aliases, table_path
    from core.classify.subjects import standard_subjects

    if getattr(args, "standard", False):
        return {"ok": True, "standard": sorted(standard_subjects())}

    pairs = _parse_alias_pairs(getattr(args, "set", None))
    if not pairs:
        raise SystemExit("没有要写入的对应关系（--set 写法=标准科目）")

    standard = standard_subjects()
    bad = {raw: target for raw, target in pairs.items() if target not in standard}
    if bad:
        raise SystemExit(
            "这些目标科目不在标准一级科目表里："
            + "、".join(f"{raw}→{target}" for raw, target in bad.items())
            + f"（可选 {len(standard)} 个，见 `journal alias --standard`）")

    added = add_aliases(pairs)
    return {"ok": True, "applied": {str(k): v for k, v in added.items()},
            "names": sum(len(v) for v in added.values()),
            "table": str(table_path())}


def cmd_create(args) -> Dict[str, Any]:
    """只建一条功能线运行，不往下跑（跑用 `journal resume <id>`）。

    给"后台起任务"的调用方用（插件、脚本）：先拿到 job_id，才能在它跑的同时
    查状态、看进度。`run` 会一直阻塞到第一个 AI 阶段，拿不到中间的 id。

    `create` 会按功能声明的 `upstream_required` 自动补前置：起 cleaning 会
    把 contra 放进同一条 Run 的计划里，不再建两个平级 job。
    """
    from jobflow import Run

    options = _parse_options(args)
    inputs = _parse_inputs(args)
    source = _source_or_upstream(args.file, options, args.feature, inputs)
    run = Run.create(args.feature, source, inputs=inputs, options=options,
                     root=args.root)
    target = (run.state.get("features") or {}).get(args.feature) or {}
    return {"ok": True, "job_id": run.id, "run_id": run.id, "dir": str(run.dir),
            "feature": args.feature,
            "feature_name": target.get("name") or run.state.get("pipeline_name"),
            "pipeline": run.pipeline,
            "pipeline_name": run.state.get("pipeline_name"),
            "status": run.status, "input": run.state.get("input"),
            "inputs": (run.state.get("input") or {}).get("files") or [],
            "plan": run.plan, "features": run.features}


def cmd_run(args) -> Dict[str, Any]:
    from jobflow import Run

    options = _parse_options(args)
    inputs = _parse_inputs(args)
    source = _source_or_upstream(args.file, options, args.feature, inputs)
    run = Run.create(args.feature, source, inputs=inputs, options=options,
                     root=args.root)
    _log(f"功能线 {run.id}（{run.state.get('pipeline_name')}）："
         f"{' → '.join(run.plan)}")
    payload = run.advance(log=_log if not args.quiet else None)
    payload["dir"] = str(run.dir)
    return payload


def cmd_next(args) -> Dict[str, Any]:
    """下一步 + 待办条目。

    条目**内联**在返回值里，是因为这个命令的消费者就是 AI：让它为了看 35 条待办
    再跑一次 `cat reviews/*.json`，等于每次复核多一次工具调用、还容易读错路径。
    """
    from jobflow import Job
    return _open_job(args.job).next_action(
        with_items=not args.no_items, item_limit=args.limit,
        item_offset=getattr(args, "offset", 0) or 0)


def cmd_inbox(args) -> Dict[str, Any]:
    """列任务。默认只列"在等 AI/失败"的——已经跑完的不占注意力。"""
    from jobflow import scan_jobs
    rows = scan_jobs()
    if not args.all:
        rows = [r for r in rows if r["status"] in ("awaiting_review", "failed")]
    return {"ok": True, "count": len(rows), "jobs": rows[:args.limit]}


def _open_job(raw: str):
    """按运行号打开：先找功能线 Run，再找老的单功能 job。

    给的是页面上的任务号（task_…）就找它最近的一次运行。
    """
    from jobflow import Job, Run, scan_jobs
    try:
        return Run.open(raw)
    except FileNotFoundError:
        pass
    try:
        return Job.open(raw)
    except FileNotFoundError:
        hits = [r for r in scan_jobs() if str(r.get("task") or "") == raw]
        if hits:
            return _open_job(hits[0]["job_id"])
        raise SystemExit(
            f"找不到任务 {raw}；如果这是页面上的任务号（task_…），先 journal inbox "
            "看它对应的 job_id") from None


def cmd_request(args) -> Dict[str, Any]:
    """分页取某个 AI 阶段的待办（大账一次上千条，`next` 只给前 30 条）。"""
    job = _open_job(args.job)
    sid = args.stage
    if not sid:
        nxt = job.next_action(with_items=False).get("next") or {}
        sid = nxt.get("stage") or ""
    if not sid:
        return {"ok": False, "status": job.status,
                "error": "当前没有等待复核的阶段（用 journal status 看阶段状态）"}

    doc = job.request_doc(sid)
    if not doc:
        return {"ok": False, "status": job.status,
                "error": f"阶段 {sid} 还没有待办（没跑到，或已提交完）"}
    items = doc.get("items") or []
    lo = max(0, args.offset)
    return {
        "ok": True, "job_id": job.id, "stage": sid,
        "title": job.stage(sid).title,
        "help": doc.get("help", ""),
        "key_name": doc.get("key_name", "key"),
        "value_enum": doc.get("value_enum") or [],
        "total": len(items), "offset": lo, "limit": args.limit,
        "items": items[lo:lo + args.limit],
        "already_decided": job.decisions(sid),
        "decision_format": (doc.get("how_to_submit") or {}).get("format"),
        "submit": f"journal submit {job.id} --file decisions.json",
    }


def cmd_report(args) -> Dict[str, Any]:
    """任务结果摘要：给 agent 转述给用户用的那一份。

    和 `status` 的区别：status 讲阶段，report 讲**结果**（规模、桶分布、
    置信度、待复核、产物路径），且不带待办条目。

    功能线 Run 会按功能各给一份 `results`；`result` 仍是最后一个跑完的
    程序阶段（兼容老的调用方）。
    """
    job = _open_job(args.job)
    s = job.summary()

    if hasattr(job, "plan") and hasattr(job, "feature_job"):
        results: List[Dict[str, Any]] = []
        result: Dict[str, Any] = {}
        for fid in job.plan:
            if not (job.feature_dir(fid) / "state.json").is_file():
                continue
            child = job.feature_job(fid)
            one: Dict[str, Any] = {}
            for st in reversed(child.feature.stages):
                if st.actor != "program":
                    continue
                if child.stage_state(st.id).get("status") != "done":
                    continue
                f = dict(child.stage_facts(st.id))
                f.pop("files", None)
                if f:
                    one = f
                    break
            if one:
                result = one
            results.append({
                "feature": fid,
                "feature_name": child.feature.name,
                "status": child.status,
                "result": one,
                "outputs": child.outputs(),
            })
        nxt = job.next_action(with_items=False).get("next")
        return {"ok": True, **s, "result": result, "results": results, "next": nxt}

    # 老的单功能 job
    result: Dict[str, Any] = {}
    for st in reversed(job.feature.stages):
        if st.actor != "program":
            continue
        if job.stage_state(st.id).get("status") != "done":
            continue
        f = dict(job.stage_facts(st.id))
        f.pop("files", None)
        if f:
            result = f
            break

    nxt = job.next_action(with_items=False).get("next")
    return {"ok": True, **s, "result": result, "next": nxt}


def cmd_status(args) -> Dict[str, Any]:
    job = _open_job(args.job)
    return {"ok": True, **job.summary()}


def cmd_resume(args) -> Dict[str, Any]:
    job = _open_job(args.job)
    job.state["status"] = "running"
    job.state["error"] = None
    job.save()
    return job.advance(log=_log if not args.quiet else None)


def cmd_abort(args) -> Dict[str, Any]:
    """中止一个任务（页面的「■ 中止」/ 命令行）。

    进程由调用方负责杀掉（插件杀自己起的子进程，命令行看情况）。只把状态写成
    aborted 是不够的：还在跑的 python 进程会继续写 state.json，反过来覆盖掉。
    所以正确的顺序是**先杀进程、再 abort**。
    """
    job = _open_job(args.job)
    return job.abort(reason=(args.reason or "已中止"))


def cmd_submit(args) -> Dict[str, Any]:
    if args.empty:
        doc = {"stage": args.stage, "decisions": [], "waive": True}
        if not doc["stage"]:
            raise SystemExit("--empty 需要同时给 --stage <阶段 id>")
    else:
        if not args.file:
            raise SystemExit("要么 --file decisions.json，要么 --empty --stage <id>")
        p = Path(args.file)
        if not p.exists():
            raise SystemExit(f"decision 文件不存在：{p}")
        doc = json.loads(p.read_text(encoding="utf-8-sig"))

    # 谁交的写进 decision（幂等键之外的审计信息）。agent 交的与人在网页上改的
    # 结论混在一起时，事后要能分开看。
    doc.setdefault("by", args.by)
    if getattr(args, "feature", ""):
        doc["feature"] = args.feature
    for d in doc.get("decisions") or []:
        if isinstance(d, dict):
            d.setdefault("by", args.by)

    job = _open_job(args.job)
    # `--no-advance`：只落盘结论，不往下跑。给"交完结论就得立刻回话"的调用方用
    # （插件/HTTP 要同步返回采纳了几条，而下游可能是几分钟的分类）。
    payload = job.submit(doc, log=_log if not args.quiet else None,
                         advance=not args.no_advance)
    payload["dir"] = str(job.dir)
    return payload


def cmd_export(args) -> Dict[str, Any]:
    job = _open_job(args.job)
    outputs = job.outputs()
    key = args.kind or "result"
    if getattr(args, "feature", ""):
        key = f"{args.feature}:{key}"
    if key not in outputs:
        done = False
        if hasattr(job, "feature"):
            done = any(s.id == "export" for s in job.feature.stages)
        return {"ok": False, "status": job.status,
                "error": f"没有产物 {key!r}（任务状态：{job.status}）"
                         + ("，先跑完 export" if done else ""),
                "available": list(outputs)}
    src = Path(outputs[key])
    if args.dest:
        dest = Path(args.dest)
        # 目录（存在，或没写后缀）→ 放到里面；否则当成目标文件名
        if dest.is_dir() or (not dest.exists() and not dest.suffix):
            dest.mkdir(parents=True, exist_ok=True)
            dest = dest / src.name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)
        return {"ok": True, "exported": str(dest), "from": str(src)}
    return {"ok": True, "path": str(src)}


def cmd_bank_lib(args) -> Dict[str, Any]:
    """看/删银行流水的全局库：表头映射、词级别名、账号台账。

    库是"越用越顺"的那一层，但猜错一次会一直错下去——所以既能看，也能按
    序号/账号/列名删掉。库目录默认 `_storage_jobs/.bank/`（属于运行时根，
    不属于任何工作区）。
    """
    import journal_io

    root = Path(args.root).expanduser() if getattr(args, "root", "") else None
    if root:
        os.environ["JOURNAL_BANK_LIB"] = str(root)

    headers = journal_io.HeaderLibrary(root)
    accounts = journal_io.AccountBook(root)
    result: Dict[str, Any] = {"ok": True, "root": str(journal_io.bank_library_root())}

    if args.forget_header:
        value = str(args.forget_header).strip()
        entries = headers.headers()
        target = ""
        if value.isdigit() and 1 <= int(value) <= len(entries):
            target = str(entries[int(value) - 1].get("signature") or "")
        elif value in {str(item.get("signature") or "") for item in entries}:
            target = value
        result["forgotten_header"] = headers.forget_header(target) if target else False
    if args.forget_account:
        result["forgotten_account"] = accounts.forget(args.forget_account)
    if args.forget_word:
        result["forgotten_word"] = headers.forget_word(args.forget_word)

    if not args.accounts_only:
        result["headers"] = headers.headers()
        result["words"] = headers.words()
    if not args.headers_only:
        result["accounts"] = accounts.accounts()
    return result


# ============================================================================
# main
# ============================================================================

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="journal",
        description="序时账相关的多阶段任务编排（程序阶段 + AI 复核阶段）")
    sub = p.add_subparsers(dest="cmd", required=True)

    pr = sub.add_parser("prepare", help="算科目组合（一级 / 一级+明细），写到指定目录")
    pr.add_argument("file", nargs="?", help="序时账文件（用 --plan 时可省略）")
    pr.add_argument("--plan", default="",
                    help="工作区确认过的读法（prepare.json）：多张同表头的表拼成一份账")
    pr.add_argument("--out", required=True, help="输出目录（combo.parquet + combo.json）")
    pr.add_argument("--mapping", default="", help="字段映射：JSON 串 / @文件")
    pr.add_argument("--sheet", default="",
                    help="账不在第一张表里时指定 sheet")
    pr.add_argument("--header-row", type=int, default=None,
                    help="表头在第几行（0 基）；不给就自动找（与 inspect 同一条路）")
    pr.add_argument("--header-rows", type=int, default=1,
                    help="表头占几行（双层表头给 2）")
    pr.add_argument("--gate", action="store_true",
                    help="按序时账门槛校验必须字段（建工作区时用）")

    al = sub.add_parser("alias", help="把「账上写法 → 标准一级科目」写进别名表（全局）")
    al.add_argument("--set", action="append", nargs="+", metavar="写法=科目",
                    help="一次可给多条（--set a=b c=d），也可重复（--set a=b --set c=d）")
    al.add_argument("--standard", action="store_true", help="只列出标准一级科目表")
    al.add_argument("--pretty", action="store_true")
    f = sub.add_parser("features", help="列出可用功能")
    f.add_argument("--pretty", action="store_true")

    ev = sub.add_parser("env", help="东西在哪：仓库 / 任务目录 / 模型 / 桶表 / 复核口径")
    ev.add_argument("--pretty", action="store_true")

    bl = sub.add_parser("bank-lib",
                        help="银行流水全局库：表头映射 / 词级别名 / 账号台账")
    bl.add_argument("--root", default="", help="库目录（默认 _storage_jobs/.bank/）")
    bl.add_argument("--headers-only", action="store_true", help="只看表头映射与词级别名")
    bl.add_argument("--accounts-only", action="store_true", help="只看账号台账")
    bl.add_argument("--forget-header", metavar="序号|签名", default="",
                    help="删一条表头映射（序号从 1 开始，与列表顺序一致）")
    bl.add_argument("--forget-account", metavar="账号", default="",
                    help="删一条账号台账")
    bl.add_argument("--forget-word", metavar="列名", default="",
                    help="删一条词级别名")
    bl.add_argument("--pretty", action="store_true")

    i = sub.add_parser("inspect", help="读表：列名 + 建议映射 + 缺哪些必需字段")
    i.add_argument("file")
    i.add_argument("--kind", default="",
                   help="资料类型（ledger / bank / purchase）；缺省按 --feature 的第一个 need，再缺省 ledger")
    i.add_argument("--feature", default="",
                   help="功能 id（只为省事：用它的主资料类型）")
    # 角色就是资料类型：老调用方一直写 --role，留一个别名，不另算一套
    i.add_argument("--role", default="", help="--kind 的别名（同一个东西）")
    i.add_argument("--domain", default="",
                   help="老参数：域 id，只在一个资料类型同名时仍可用（ledger / bank）")
    i.add_argument("--sheet", default="",
                   help="读哪张表（多 sheet 工作簿里指定；银行流水尤其常用）")
    i.add_argument("--header-row", type=int, default=None,
                   help="这张表的表头在第几行（0 基）；不给就自动探")
    i.add_argument("--header-rows", type=int, default=1,
                   help="表头占几行（双层表头给 2）")
    i.add_argument("--pretty", action="store_true")

    sc = sub.add_parser(
        "scan", help="扫描文件的所有 Sheet：表头行 + 按完整列名分组（不选类型）")
    sc.add_argument("files", nargs="+", help="一个或多个文件")
    sc.add_argument("--override", default="",
                    help='逐张表的覆盖：{"文件!sheet": {"header_row": 3}}')
    sc.add_argument("--pretty", action="store_true")

    mp = sub.add_parser("map", help="列名 + 资料类型 → 字段映射（不读文件）")
    mp.add_argument("--kind", required=True, help="资料类型（ledger / bank / purchase）")
    mp.add_argument("--columns", required=True,
                    help="列名清单，JSON 数组或 @文件")
    mp.add_argument("--required", default="",
                    help="必须字段清单（默认取该资料的门槛）")
    mp.add_argument("--account", default="",
                    help="表头区找到的本方账号（JSON {value,label} 或纯数字）："
                         "列里没有账号时，映射落到保留列名 账号(标题区)")
    mp.add_argument("--direction", default="",
                    help="按值认出的收支方向列（JSON {column,income,expense}）："
                         "收入/支出指到折算列，读表时按方向拆")
    mp.add_argument("--party", default="",
                    help="按方向取交易方的两列（JSON {by,income,expense}）："
                         "映射落到保留列名 对方名称(按方向)")
    mp.add_argument("--column-stats", default="",
                    help="扫描窗口内逐列非空计数（JSON {rows,nonblank}）："
                         "只用于摘要/流水号等可选列的建议裁决，不读文件")
    mp.add_argument("--pretty", action="store_true")

    vv = sub.add_parser("verify", help="字段组校验：契约 + 试读（同源读表采样，不写盘）")
    vv.add_argument("plan", help="计划 JSON（文件路径 / @文件 / JSON 串）")
    vv.add_argument("--pretty", action="store_true")

    ib = sub.add_parser("intake-brief",
                        help="AI 配置资料用的 brief：扫描 + 字段契约 + 库建议")
    ib.add_argument("plan", help="批次计划 JSON（文件路径 / @文件 / JSON 串）")
    ib.add_argument("--pretty", action="store_true")

    il = sub.add_parser("intake-learn",
                        help="内部：把已确认的最终配置写进资料接入沉淀库")
    il.add_argument("plan", help="计划 JSON：{\"source\": \"manual|ai-confirmed\", \"groups\": [...]}")
    il.add_argument("--source", default="", help="manual | ai-confirmed（默认取 plan.source）")
    il.add_argument("--pretty", action="store_true")

    itl = sub.add_parser("intake-lib",
                         help="资料接入沉淀库：签名级映射 / 按 kind 的词票（可看可删）")
    itl.add_argument("--root", default="", help="库目录（默认 <jobs>/.intake/）")
    itl.add_argument("--forget-header", metavar="序号|key|签名", default="",
                     help="删一条签名映射（序号从 1 开始，与列表顺序一致）")
    itl.add_argument("--forget-word", metavar="kind:列名", default="",
                     help="删一条词票，例如 bank:收入金额")
    itl.add_argument("--pretty", action="store_true")

    c = sub.add_parser("create", help="只建任务，不跑（后台起任务时先拿 job_id）")
    c.add_argument("file", nargs="?",
                   help="序时账文件；用 --option upstream=<job_id> 接着跑时可省略")
    c.add_argument("--feature", default="cleaning")
    c.add_argument("--root", help="任务目录（默认 _storage_jobs/）")
    c.add_argument("--input", dest="inputs", action="append", metavar="ROLE=FILE",
                   help="角色化输入（可重复），如 --input bank=银行流水.xlsx")
    c.add_argument("--option", action="append", metavar="k=v",
                   help="透传给阶段的选项，可重复")
    c.add_argument("--mapping", metavar="JSON|@FILE",
                   help='字段映射（canonical 名 → 列名），如 {"voucher_id": "凭证号"}')
    c.add_argument("--bank-mapping", metavar="JSON|@FILE",
                   help='银行流水的字段映射，如 {"income": "收入金额"}')
    c.add_argument("--bank-options", metavar="JSON|@FILE",
                   help='按文件/表给流水读法：{"建行.xlsx!1月": {"header_row": 3, '
                        '"mapping": {...}}}')
    c.add_argument("--pairing", metavar="JSON|@FILE",
                   help='账号 → 明细科目，如 {"755918593110503": "银行存款-招行755918593110503"}')
    c.add_argument("--max-review", type=int, help="每个 AI 阶段最多给多少条待办")
    c.add_argument("--pretty", action="store_true")

    r = sub.add_parser("run", help="建任务并跑到第一个 AI 阶段")
    r.add_argument("file", nargs="?",
                   help="序时账文件；用 --option upstream=<job_id> 接着跑时可省略")
    r.add_argument("--feature", default="cashflow")
    r.add_argument("--root", help="任务目录（默认 _storage_jobs/）")
    r.add_argument("--input", dest="inputs", action="append", metavar="ROLE=FILE",
                   help="角色化输入（可重复），如 --input bank=银行流水.xlsx")
    r.add_argument("--option", action="append", metavar="k=v",
                   help="透传给阶段的选项，可重复")
    r.add_argument("--mapping", metavar="JSON|@FILE",
                   help='字段映射（canonical 名 → 列名），如 {"voucher_id": "凭证号"}')
    r.add_argument("--bank-mapping", metavar="JSON|@FILE",
                   help='银行流水的字段映射，如 {"income": "收入金额"}')
    r.add_argument("--bank-options", metavar="JSON|@FILE",
                   help='按文件/表给流水读法：{"建行.xlsx!1月": {"header_row": 3, '
                        '"mapping": {...}}}')
    r.add_argument("--pairing", metavar="JSON|@FILE",
                   help='账号 → 明细科目，如 {"755918593110503": "银行存款-招行755918593110503"}')
    r.add_argument("--max-review", type=int, help="每个 AI 阶段最多给多少条待办")
    r.add_argument("--quiet", action="store_true")
    r.add_argument("--pretty", action="store_true")

    n = sub.add_parser("next", help="下一步做什么（含待办条目）")
    n.add_argument("job")
    n.add_argument("--no-items", action="store_true", help="只要动作，不要条目")
    n.add_argument("--limit", type=int, default=30, help="内联多少条待办（默认 30）")
    n.add_argument("--offset", type=int, default=0,
                   help="从第几条开始内联（分页只读，不用先判前一批）")
    n.add_argument("--pretty", action="store_true")

    ib = sub.add_parser("inbox", help="有哪些任务在等 AI")
    ib.add_argument("--all", action="store_true", help="连跑完的也列")
    ib.add_argument("--limit", type=int, default=50)
    ib.add_argument("--pretty", action="store_true")

    rq = sub.add_parser("request", help="分页取待办")
    rq.add_argument("job")
    rq.add_argument("--stage", help="默认当前等待复核的阶段")
    rq.add_argument("--feature", help="功能线运行里，待办属于哪个功能")
    rq.add_argument("--offset", type=int, default=0)
    rq.add_argument("--limit", type=int, default=50)
    rq.add_argument("--pretty", action="store_true")

    rp = sub.add_parser("report", help="结果摘要")
    rp.add_argument("job")
    rp.add_argument("--pretty", action="store_true")

    s = sub.add_parser("status", help="任务状态")
    s.add_argument("job")
    s.add_argument("--pretty", action="store_true")

    b = sub.add_parser("submit", help="提交 AI 结论并继续")
    b.add_argument("job")
    b.add_argument("--file", help="decision 文件")
    b.add_argument("--empty", action="store_true", help="这批没有要改的（空结论）")
    b.add_argument("--stage", help="--empty 时指定阶段")
    b.add_argument("--feature", help="功能线运行里，结论属于哪个功能（阶段同名时用）")
    b.add_argument("--by", default="ai", choices=("ai", "human"),
                   help="谁交的结论（记进 decision，便于事后区分）")
    b.add_argument("--no-advance", action="store_true",
                   help="只落盘结论、不往下跑（调用方自己再 `resume`）")
    b.add_argument("--quiet", action="store_true")
    b.add_argument("--pretty", action="store_true")

    m = sub.add_parser("resume", help="失败/中断后继续")
    m.add_argument("job")
    m.add_argument("--quiet", action="store_true")
    m.add_argument("--pretty", action="store_true")

    ab = sub.add_parser("abort", help="中止任务（先杀掉进程，再调它）")
    ab.add_argument("job")
    ab.add_argument("--reason", default="已中止", help="写进 state 的原因（给人看）")
    ab.add_argument("--pretty", action="store_true")

    e = sub.add_parser("export", help="取出产物")
    e.add_argument("job")
    e.add_argument("--kind", default="result")
    e.add_argument("--feature", help="功能线运行里取哪个功能的产物")
    e.add_argument("--dest", help="复制到这里（目录或文件路径）")
    e.add_argument("--pretty", action="store_true")
    return p


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    handler = {
        "features": cmd_features, "env": cmd_env,
        "inspect": cmd_inspect, "scan": cmd_scan, "map": cmd_map,
        "verify": cmd_verify, "intake-brief": cmd_intake_brief,
        "intake-learn": cmd_intake_learn, "intake-lib": cmd_intake_lib,
        "prepare": cmd_prepare, "alias": cmd_alias,
        "create": cmd_create,
        "run": cmd_run, "next": cmd_next,
        "inbox": cmd_inbox, "request": cmd_request, "report": cmd_report,
        "status": cmd_status, "submit": cmd_submit, "resume": cmd_resume,
        "abort": cmd_abort,
        "export": cmd_export,
        "bank-lib": cmd_bank_lib,
    }[args.cmd]
    try:
        payload = handler(args)
    except Exception as exc:  # noqa: BLE001
        import traceback
        traceback.print_exc(file=sys.stderr)
        return _emit({"ok": False, "error": f"{type(exc).__name__}: {exc}"},
                     getattr(args, "pretty", False))
    return _emit(payload, getattr(args, "pretty", False))


if __name__ == "__main__":
    sys.exit(main())
