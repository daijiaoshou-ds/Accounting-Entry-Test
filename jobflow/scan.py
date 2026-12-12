# -*- coding: utf-8 -*-
"""扫运行目录：列出所有 job 的轻量状态。

只读 `state.json`，**不 import 任何功能模块**——为一个中文名把 torch 拉起来
（约 6s / 1.3GB）不值。功能名在创建时已存进 state（`feature_name`），老任务
回退到注册表查。

默认扫新层级（`.tasks/*/jobs` + `.standalone`）和旧根布局；显式传 `root`
时只扫那个目录的直接子目录（测试/调用方指定根目录时的老语义）。

两个消费者：
    `journal inbox`    agent 一进来先看"有哪些任务在等我"
    `GET /api/flow`    首页的最近任务列表
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict, List, Optional

from .config import JOBS_DIR, JOBS_SUBDIR, STANDALONE_DIR, TASKS_DIR


def _feature_names() -> Dict[str, str]:
    """id → 中文名。走注册表的 `names()`（静态表），不 import 功能模块。"""
    try:
        import features
        return features.names()
    except Exception:               # noqa: BLE001 - 列清单不该因为某个功能坏掉而失败
        return {}


def _job_dirs(base: Path, *, nested: bool) -> List[Path]:
    """列出放 state.json 的 job 目录。

    `nested=False` 只扫 `base` 的直接子目录（测试/显式 root 的老语义）；
    `nested=True` 还扫 `.standalone/*` 和 `.tasks/*/jobs/*`。
    """
    if nested:
        roots = [base]
        standalone = base / STANDALONE_DIR
        if standalone.is_dir():
            roots.append(standalone)
        tasks = base / TASKS_DIR
        if tasks.is_dir():
            for workspace in tasks.iterdir():
                jobs = workspace / JOBS_SUBDIR
                if jobs.is_dir():
                    roots.append(jobs)
    else:
        roots = [base]

    out: List[Path] = []
    seen: set[str] = set()
    for root in roots:
        if not root.is_dir():
            continue
        for d in root.iterdir():
            key = str(d.resolve()) if d.exists() else str(d)
            if key in seen:
                continue
            if (d / "state.json").is_file() or (d / "run.json").is_file():
                seen.add(key)
                out.append(d)
    return out


def _read_json(path: Path) -> Dict[str, Any]:
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        return doc if isinstance(doc, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _stage_summary(state: Dict[str, Any]) -> Dict[str, Any]:
    stages = state.get("stages") or {}
    awaiting = next((k for k, v in stages.items()
                     if (v or {}).get("status") == "awaiting"), None)
    return {
        "stages": stages,
        "awaiting": awaiting,
        "awaiting_count": ((stages.get(awaiting) or {}).get("facts") or {}
                           ).get("count") if awaiting else None,
        "done_stages": sum(1 for s in stages.values()
                           if (s or {}).get("status") in ("done", "skipped")),
        "total_stages": len(stages),
    }


def _run_row(d: Path, state: Dict[str, Any], names: Dict[str, str]) -> Dict[str, Any]:
    plan = list(state.get("plan") or [])
    rows: List[Dict[str, Any]] = []
    done_stages = 0
    total_stages = 0
    clean_status = ""
    vouchers = None
    awaiting = None
    awaiting_count = None
    current = state.get("current")
    for fid in plan:
        fdir = d / "features" / fid
        fstate = _read_json(fdir / "state.json")
        summary = _stage_summary(fstate)
        done_stages += summary["done_stages"]
        total_stages += summary["total_stages"]
        if fid == "cleaning":
            clean_status = (summary["stages"].get("clean") or {}).get("status", "")
            vouchers = ((summary["stages"].get("clean") or {}).get("facts") or {}
                        ).get("vouchers")
        if summary["awaiting"]:
            current = fid
            awaiting = summary["awaiting"]
            awaiting_count = summary["awaiting_count"]
        feature = (state.get("features") or {}).get(fid) or {}
        rows.append({
            "id": fid,
            "name": feature.get("name") or names.get(fid, fid),
            "job_id": feature.get("job_id") or fstate.get("job_id") or "",
            "status": fstate.get("status") or feature.get("status") or "pending",
            "awaiting": summary["awaiting"],
            "awaiting_count": summary["awaiting_count"],
        })
    if current is None:
        current = plan[-1] if plan else None
    primary = (state.get("input") or {}).get("files") or []
    head = primary[0] if primary else (state.get("input") or {})
    return {
        "job_id": state.get("run_id") or d.name,
        "run_id": state.get("run_id") or d.name,
        "kind": "run",
        "dir": str(d),
        "pipeline": state.get("pipeline"),
        "pipeline_name": state.get("pipeline_name") or state.get("pipeline"),
        "feature": current,
        "feature_name": (state.get("pipeline_name") or state.get("pipeline")
                         or names.get(current, current)),
        "filename": head.get("filename", ""),
        "sha256": head.get("sha256", ""),
        "task": state.get("task") or None,
        "status": state.get("status"),
        "created_at": state.get("created_at"),
        "updated_at": state.get("updated_at"),
        "done_stages": done_stages,
        "total_stages": total_stages,
        "clean_status": clean_status,
        "vouchers": vouchers,
        "awaiting": awaiting,
        "awaiting_actor": "ai" if awaiting else None,
        "awaiting_count": awaiting_count,
        "features": rows,
    }


def scan_jobs(root: Optional[str | Path] = None) -> List[Dict[str, Any]]:
    """所有运行，按创建时间倒序。

    一条功能线（Run）返回一行；它的 feature run 在 `features` 里，不单独占一行。
    旧的功能 job 也返回一行（`kind="job"`），保持读兼容。

    `awaiting` 只可能来自 AI 阶段——`advance()` 里只在 `actor="ai"` 的分支
    会把状态置成 awaiting（程序阶段要么跑完、要么抛错）。
    """
    names = _feature_names()
    items: List[Dict[str, Any]] = []
    base = Path(root or JOBS_DIR)
    if not base.is_dir():
        return items

    for d in _job_dirs(base, nested=root is None):
        if (d / "run.json").is_file():
            st = _read_json(d / "run.json")
            if st:
                items.append(_run_row(d, st, names))
            continue
        sp = d / "state.json"
        try:
            st = json.loads(sp.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue           # 正在写（有原子写兜底，理论上不会）或已损坏
        summary = _stage_summary(st)
        stages = summary["stages"]
        awaiting = summary["awaiting"]
        feature = st.get("feature")
        items.append({
            "job_id": st.get("job_id", d.name),
            "kind": "job",
            "dir": str(d),
            "feature": feature,
            # 老任务（state 里还没存 feature_name）回退到注册表
            "feature_name": (st.get("feature_name")
                             or names.get(feature, feature)),
            "filename": (st.get("input") or {}).get("filename", ""),
            # 归属哪个任务（账套）：建任务时用 --option task=… 记下，老任务没有
            "task": (st.get("options") or {}).get("task"),
            "status": st.get("status"),
            "created_at": st.get("created_at"),
            "updated_at": st.get("updated_at"),
            "done_stages": summary["done_stages"],
            "total_stages": summary["total_stages"] or None,
            "clean_status": (stages.get("clean") or {}).get("status", ""),
            "vouchers": ((stages.get("clean") or {}).get("facts") or {}).get("vouchers"),
            "awaiting": awaiting,
            "awaiting_actor": "ai" if awaiting else None,
            "awaiting_count": summary["awaiting_count"],
            "features": [{
                "id": feature,
                "name": st.get("feature_name") or names.get(feature, feature),
                "job_id": st.get("job_id", d.name),
                "status": st.get("status"),
                "awaiting": awaiting,
                "awaiting_count": summary["awaiting_count"],
            }],
        })
    items.sort(key=lambda x: str(x.get("created_at") or ""), reverse=True)
    return items
