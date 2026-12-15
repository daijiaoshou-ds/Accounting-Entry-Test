# -*- coding: utf-8 -*-
"""Run：一条功能线的一次运行。

「功能」是阶段链（`features/<id>/`），「功能线」是功能之间的硬依赖闭包：

    账线     contra → cleaning → {cashflow, entry_test}
    银行线   bank_merge → bank_match

一个 Run 目录只存一份输入快照，里面每个功能仍是一个完整的 Job（自己的
`state.json` / `reviews/` / `decisions/` / `out/`）。外层只做三件事：

    1. 按依赖拓扑顺序把前置功能补齐（起 cleaning 自动先跑 contra）；
    2. 一个功能停到复核位就停住，提交后继续下一个；
    3. 一个 Run 一个 id、一个报告、一个 source。

**不把阶段拍平**：每个功能都有 `read` / `export` 这类同名阶段，拍平会撞 id，
`job.feature` 也会失去意义。功能自己的阶段机一行都不用改。
"""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional

from .config import (JOBS_DIR, JOBS_SUBDIR, SCHEMA_VERSION, STANDALONE_DIR,
                     TASKS_DIR)
from .job import (Job, _new_id, _now, _write_json, normalize_inputs, read_json)

BUSY_STATUS = ("created", "running", "awaiting_review")
OPEN_STATUS = ("created", "running", "awaiting_review", "failed", "aborted")


def _declarations():
    """纯数据声明。放在函数里：`jobflow` 导入时不要把 features 整套拉起来。"""
    from features import declarations
    return declarations


def _decl(feature_id: str):
    return _declarations().get(str(feature_id or "").strip())


def _run_parent(*, task: str = "", root: Optional[str | Path] = None) -> Path:
    if root is not None:
        return Path(root)
    task_id = str(task or "").strip()
    if task_id:
        workspace = JOBS_DIR / TASKS_DIR / task_id
        if not (workspace / "task.json").is_file():
            raise ValueError(
                f"工作区 {task_id} 不存在或还没保存；先建工作区，或去掉 --option task=… 直接跑")
        return workspace / JOBS_SUBDIR
    return JOBS_DIR / STANDALONE_DIR


def _pipeline_name(pipeline: str) -> str:
    """给页面看的一条线的名字。不写死在功能声明里：这是编排层的展示口径。"""
    names = {"contra": "账务分析", "bank_merge": "银行核对"}
    if pipeline in names:
        return names[pipeline]
    try:
        return _decl(pipeline).name
    except Exception:               # noqa: BLE001 - 名称拿不到就退回 id
        return pipeline


def _needed_roles(plan: Iterable[str]) -> List[str]:
    roles: List[str] = []
    for fid in plan:
        try:
            decl = _decl(fid)
        except Exception:           # noqa: BLE001 - 老/自定义功能没有声明
            continue
        for role in decl.needs:
            if role not in roles:
                roles.append(role)
    return roles


def _entry_path(run_dir: Path, entry: Dict[str, Any]) -> Path:
    return run_dir / str(entry.get("file") or "")


def _input_state(entries: List[Dict[str, Any]]) -> Dict[str, Any]:
    primary = entries[0] if entries else {}
    return {
        "file": primary.get("file", ""),
        "filename": primary.get("filename", ""),
        "sha256": primary.get("sha256", ""),
        "bytes": primary.get("bytes", 0),
        "files": entries,
    }


def _copy_into_source(run_dir: Path, provided: Dict[str, List[Path]],
                      roles: Iterable[str]) -> List[Dict[str, Any]]:
    """把这次给的资料复制进 Run 的 source（每个角色一个子目录）。

    同一份 Run 里同名文件不会互相覆盖；已经在 source 里的同 sha 文件不重复复制。
    """
    out: List[Dict[str, Any]] = []
    source = run_dir / "source"
    for role in roles:
        bucket = provided.get(role) or []
        if not bucket:
            continue
        folder = source / role
        folder.mkdir(parents=True, exist_ok=True)
        used: Dict[str, int] = {}
        for src in bucket:
            src = Path(src)
            if not src.is_file():
                raise FileNotFoundError(f"文件不存在：{src}")
            name = src.name
            target = folder / name
            # 同名同内容：直接复用；同名不同内容：加后缀
            bump = 0
            while target.exists():
                if target.stat().st_size == src.stat().st_size and _sha_file(target) == _sha_file(src):
                    break
                bump += 1
                stem, dot, suffix = name.rpartition(".")
                target = folder / (f"{stem}_{bump}.{suffix}" if dot else f"{name}_{bump}")
            if not target.exists():
                shutil.copy2(src, target)
            out.append({
                "role": role,
                "file": str(target.relative_to(run_dir)).replace("\\", "/"),
                "filename": target.name,
                "sha256": _sha_file(target),
                "bytes": target.stat().st_size,
            })
    return out


def _sha_file(path: Path) -> str:
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _provided_with_source(feature_id: str, source, inputs,
                          existing: Optional[Dict[str, Any]] = None) -> Dict[str, List[Path]]:
    provided = normalize_inputs(inputs)
    if source is not None:
        try:
            role = _decl(feature_id).kind
        except Exception:           # noqa: BLE001 - 没有声明时按老行为
            role = "source"
        bucket = provided.setdefault(role, [])
        src = Path(source)
        if src not in bucket:
            bucket.insert(0, src)
    return provided


class Run:
    def __init__(self, path: Path, state: Dict[str, Any]):
        self.path = path
        self.state = state

    # ── 基本属性 ──
    @property
    def id(self) -> str:
        return self.state["run_id"]

    @property
    def dir(self) -> Path:
        return self.path

    @property
    def status(self) -> str:
        return self.state.get("status", "created")

    @property
    def task(self) -> str:
        return str(self.state.get("task") or "")

    @property
    def pipeline(self) -> str:
        return str(self.state.get("pipeline") or "")

    @property
    def plan(self) -> List[str]:
        return list(self.state.get("plan") or [])

    @property
    def features(self) -> Dict[str, Any]:
        return dict(self.state.get("features") or {})

    def feature_dir(self, feature_id: str) -> Path:
        return self.path / "features" / feature_id

    def feature_state(self, feature_id: str) -> Dict[str, Any]:
        p = self.feature_dir(feature_id) / "state.json"
        return read_json(p) if p.exists() else {}

    def feature_job(self, feature_id: str) -> Job:
        return Job(self.feature_dir(feature_id), self.feature_state(feature_id))

    # ── 落盘 ──
    def save(self) -> None:
        self.state["updated_at"] = _now()
        _write_json(self.path / "run.json", self.state)

    # ── 建立 / 打开 ──
    @classmethod
    def create(cls, feature_id: str, source=None, *, inputs=None,
               options: Optional[Dict[str, Any]] = None,
               root: Optional[str | Path] = None,
               job_id: Optional[str] = None) -> "Run":
        """建一条线的运行，或把目标功能并进同一条已有的线。

        - 目标功能已经在同一条线里且跑完了 → 新建一次尝试（旧结果保留）；
        - 目标功能还没进这条线 → 并进已有 Run（例如 cleaning 跑完后加 cashflow）；
        - 同一条线、同一份输入、目标还没跑完 → 复用（resume）。
        """
        feature_id = str(feature_id or "").strip()
        plan = _declarations().plan_for(feature_id)
        roles = _needed_roles(plan)
        options_value = {k: v for k, v in dict(options or {}).items()
                         if k not in ("upstream", "run")}
        task_id = str(options_value.get("task") or "").strip()
        parent = _run_parent(task=task_id, root=root)
        provided = _provided_with_source(feature_id, source, inputs)

        existing = cls._find_extendable(parent, feature_id, task_id, roles, provided,
                                        options_value)
        if existing is not None:
            existing.extend(feature_id, provided, options=options_value)
            return existing

        missing = [r for r in roles if not provided.get(r)]
        if missing:
            labels = []
            for role in missing:
                try:
                    from journal_io import kinds
                    labels.append(kinds.label_of(role))
                except Exception:   # noqa: BLE001
                    labels.append(role)
            raise ValueError(
                f"功能线「{_pipeline_name(_declarations().pipeline_of(feature_id))}」"
                f"缺资料：{'、'.join(labels)}。用 --input 角色=文件 一次给全。")

        jid = job_id or _new_id()
        path = parent / jid
        path.mkdir(parents=True, exist_ok=False)
        (path / "source").mkdir()
        entries = _copy_into_source(path, provided, roles)
        pipeline = _declarations().pipeline_of(feature_id)
        state = {
            "schema_version": SCHEMA_VERSION,
            "run_id": jid,
            "task": task_id,
            "pipeline": pipeline,
            "pipeline_name": _pipeline_name(pipeline),
            "created_at": _now(),
            "updated_at": _now(),
            "status": "created",
            "error": None,
            "input": _input_state(entries),
            "options": options_value,
            "plan": plan,
            "features": {},
            "current": None,
        }
        run = cls(path, state)
        run.save()
        try:
            run.ensure_all()
        except Exception:
            # 新 Run 没建全（例如某个功能 import 失败）：别留半条线
            shutil.rmtree(path, ignore_errors=True)
            raise
        run.save()
        return run

    @classmethod
    def _find_extendable(cls, parent: Path, feature_id: str, task_id: str,
                         roles: List[str], provided: Dict[str, List[Path]],
                         options: Dict[str, Any]) -> Optional["Run"]:
        if not parent.is_dir():
            return None
        candidates: List[Run] = []
        for entry in parent.iterdir():
            if not (entry / "run.json").is_file():
                continue
            try:
                state = read_json(entry / "run.json")
            except (OSError, ValueError):
                continue
            run = cls(entry, state)
            if run.task != task_id:
                continue
            if run.pipeline != _declarations().pipeline_of(feature_id):
                continue
            plan = run.plan
            if feature_id in plan and run.feature_state(feature_id).get("status") == "done":
                continue        # 同一个功能跑完了，再点一次 = 新尝试
            if feature_id in plan and run.status not in OPEN_STATUS:
                continue
            # 输入必须对得上：新给的角色要覆盖已有角色；没给的角色从已有 source 取
            ok = True
            for role in roles:
                given = provided.get(role) or []
                old = [e for e in (run.state.get("input") or {}).get("files", [])
                       if str(e.get("role") or "") == role]
                if given:
                    # 新角色可以补进已有 Run；已有角色则必须还是同一批文件
                    if old:
                        sig = sorted(_sha_file(Path(p)) for p in given)
                        old_sig = sorted(str(e.get("sha256") or "") for e in old)
                        if not set(sig).issubset(set(old_sig)):
                            ok = False
                            break
                elif not old:
                    ok = False
                    break
            if not ok:
                continue
            # 参数换了（映射/流水组等）也不该接旧运行；新功能新增的字段
            # （例如 bank_match 才需要的 ledger mapping）可以补进来。
            if not _options_compatible(run.state.get("options") or {}, options):
                continue
            candidates.append(run)
        if not candidates:
            return None
        candidates.sort(key=lambda r: str(r.state.get("created_at") or ""), reverse=True)
        return candidates[0]

    def extend(self, feature_id: str, provided: Dict[str, List[Path]],
               options: Optional[Dict[str, Any]] = None) -> None:
        """把目标功能（及其前置）并进已有 Run；缺的角色从这次输入补进 source。

        新功能可能多带一些只有它用的选项（比如 `bank_match` 需要账的 `mapping`，
        而 `bank_merge` 不需要）。这里只补 run 里还没有的键；同名键的值由
        `_find_extendable` 先校验过，不会让两个功能悄悄用两套映射。
        """
        plan = _declarations().merge_plan(self.plan, feature_id)
        roles = _needed_roles(plan)
        old_entries = list((self.state.get("input") or {}).get("files") or [])
        have = {str(e.get("role") or "") for e in old_entries}
        add_roles = [r for r in roles if r not in have]
        missing = [r for r in add_roles if not provided.get(r)]
        if missing:
            raise ValueError(
                f"这条功能线已经有输入快照，但没有资料：{'、'.join(missing)}；"
                "补数据请新建工作区。")
        added = _copy_into_source(self.path, provided, add_roles)
        entries = old_entries + added
        merged = dict(self.state.get("options") or {})
        for key, value in (options or {}).items():
            if key not in merged:
                merged[key] = value
        self.state["plan"] = plan
        self.state["input"] = _input_state(entries)
        self.state["options"] = merged
        self.state["status"] = "created" if self.status == "done" else self.status
        self.state["error"] = None
        self.save()
        self.ensure_all()

    @classmethod
    def open(cls, ref: str | Path) -> "Run":
        p = Path(ref)
        if not (p / "run.json").exists():
            p = Path(JOBS_DIR) / str(ref)
        if not (p / "run.json").exists():
            p = cls._find(Path(JOBS_DIR), str(ref))
        run_path = p / "run.json"
        if not run_path.exists():
            raise FileNotFoundError(f"找不到功能线运行：{ref}")
        return cls(p, read_json(run_path))

    @staticmethod
    def _find(base: Path, run_id: str) -> Path:
        direct = base / run_id
        if (direct / "run.json").is_file():
            return direct
        standalone = base / STANDALONE_DIR / run_id
        if (standalone / "run.json").is_file():
            return standalone
        tasks = base / TASKS_DIR
        if tasks.is_dir():
            for workspace in tasks.iterdir():
                candidate = workspace / JOBS_SUBDIR / run_id
                if (candidate / "run.json").is_file():
                    return candidate
        return direct

    # ── 功能 run ──
    def ensure_all(self) -> None:
        """把计划里的功能目录都先建出来（不跑）。

        这样 `create` 返回时页面就能看到整条线的步骤；`advance` 只负责推进。
        """
        for feature_id in self.plan:
            self.ensure_feature(feature_id)

    def ensure_feature(self, feature_id: str) -> Job:
        known = (self.state.get("features") or {}).get(feature_id)
        if known and (self.feature_dir(feature_id) / "state.json").is_file():
            return self.feature_job(feature_id)

        decl = _decl(feature_id)
        entries = [e for e in (self.state.get("input") or {}).get("files", [])
                   if str(e.get("role") or "") in tuple(decl.needs or ())]
        if not entries:
            # 单角色 Run 的老形状（没有 files）也要能建 child
            inp = self.state.get("input") or {}
            if inp.get("file"):
                entries = [{"role": decl.kind, **inp}]
        by_role: Dict[str, List[Path]] = {}
        for entry in entries:
            by_role.setdefault(str(entry.get("role") or ""), []).append(
                _entry_path(self.path, entry))
        missing = [role for role in (decl.needs or ()) if not by_role.get(role)]
        if missing:
            raise ValueError(f"功能 {feature_id} 缺资料：{'、'.join(missing)}")

        upstream = ""
        for dep in decl.upstream_required:
            up = self.ensure_feature(dep)
            upstream = up.id
            break

        opts = dict(self.state.get("options") or {})
        opts["run"] = self.id
        opts["task"] = self.task
        if upstream:
            opts["upstream"] = upstream
        else:
            opts.pop("upstream", None)
        jid = f"{self.id}__{feature_id}"
        job = Job.create(
            feature_id,
            inputs=by_role,
            options=opts,
            parent=self.path / "features",
            source_root=self.path / "source",
            job_id=jid,
            folder=feature_id,
        )
        self.state.setdefault("features", {})[feature_id] = {
            "job_id": job.id,
            "dir": f"features/{feature_id}",
            "name": decl.name,
            "status": job.status,
        }
        self.state["current"] = feature_id
        self.save()
        return job

    # ── 执行 ──
    def advance(self, log=None) -> Dict[str, Any]:
        log = log or (lambda *_a, **_k: None)
        self.state["status"] = "running"
        self.state["error"] = None
        self.save()
        for feature_id in self.plan:
            try:
                child = self.ensure_feature(feature_id)
                child_log = lambda msg, _fid=feature_id: log(f"[{_fid}] {msg}")
                child.advance(log=child_log)
            except Exception as exc:  # noqa: BLE001
                self.state["status"] = "failed"
                self.state["error"] = f"{feature_id}: {type(exc).__name__}: {exc}"
                self._sync_feature(feature_id)
                self.save()
                return self.next_action()
            self._sync_feature(feature_id)
            if child.status == "awaiting_review":
                self.state["status"] = "awaiting_review"
                self.state["current"] = feature_id
                self.save()
                return self.next_action()
            if child.status == "failed":
                self.state["status"] = "failed"
                self.state["error"] = child.state.get("error") or f"{feature_id} 失败"
                self.state["current"] = feature_id
                self.save()
                return self.next_action()
            if child.status == "aborted":
                self.state["status"] = "aborted"
                self.state["error"] = child.state.get("error") or "已中止"
                self.state["current"] = feature_id
                self.save()
                return self.next_action()
        self.state["status"] = "done"
        self.state["current"] = self.plan[-1] if self.plan else None
        self.save()
        return self.next_action()

    def _sync_feature(self, feature_id: str) -> None:
        child_state = self.feature_state(feature_id)
        row = self.state.setdefault("features", {}).setdefault(feature_id, {
            "job_id": f"{self.id}__{feature_id}",
            "dir": f"features/{feature_id}",
            "name": _decl(feature_id).name,
        })
        row["status"] = child_state.get("status", "created")
        row["job_id"] = child_state.get("job_id") or row.get("job_id")

    # ── 下一步 ──
    def next_action(self, with_items: bool = True, item_limit: int = 30,
                    item_offset: int = 0) -> Dict[str, Any]:
        feature_id = self.state.get("current") or (self.plan[-1] if self.plan else None)
        feature_row = (self.state.get("features") or {}).get(feature_id) or {}
        feature_name = feature_row.get("name") or (
            _decl(feature_id).name if feature_id else "")
        base = {
            "ok": self.status != "failed",
            "job_id": self.id,
            "run_id": self.id,
            "feature": feature_id,
            "feature_name": feature_name,
            "pipeline": self.pipeline,
            "pipeline_name": self.state.get("pipeline_name") or _pipeline_name(self.pipeline),
            "status": self.status,
            "dir": str(self.path),
            "features": self._feature_rows(),
        }
        if self.status == "failed":
            return {**base, "error": self.state.get("error"),
                    "next": {"actor": "operator", "stage": None,
                             "action": "看 error 修好后 `journal resume <run_id>`"}}
        if self.status == "aborted":
            return {**base, "error": self.state.get("error"),
                    "next": {"actor": "operator", "stage": None,
                             "action": "已中止；`journal resume <run_id>` 从断点继续"}}
        if self.status == "running":
            return {**base, "next": {"actor": "program", "stage": None,
                                     "running": True,
                                     "action": "正在运行…（等它跑完，或 resume 重试）"}}

        # 找当前停住的功能；没有就取最后一段
        target = None
        for fid in self.plan:
            st = self.feature_state(fid)
            if st.get("status") == "awaiting_review":
                target = fid
                break
        if target is None and feature_id in self.plan:
            target = feature_id
        if target and (self.feature_dir(target) / "state.json").is_file():
            child = self.feature_job(target)
            nxt = child.next_action(with_items=with_items, item_limit=item_limit,
                                    item_offset=item_offset)
            nxt["job_id"] = self.id
            nxt["run_id"] = self.id
            nxt["dir"] = str(self.path)
            nxt["feature"] = target
            nxt["feature_name"] = (self.state.get("features") or {}).get(
                target, {}).get("name") or child.state.get("feature_name")
            nxt["feature_job_id"] = child.id
            nxt["feature_dir"] = str(child.path)
            nxt["features"] = self._feature_rows()
            nxt["pipeline"] = self.pipeline
            nxt["pipeline_name"] = self.state.get("pipeline_name")
            if self.status == "done":
                nxt["outputs"] = self.outputs()
            stage = (nxt.get("next") or {}).get("stage")
            if stage:
                nxt["next"]["submit"] = (
                    f"journal submit {self.id} --feature {target} --file decisions.json")
                nxt["next"]["more"] = (
                    f"journal request {self.id} --feature {target} "
                    f"--stage {stage} --offset "
                    f"{((nxt.get('next') or {}).get('item_offset') or 0) + ((nxt.get('next') or {}).get('items_returned') or 0)}")
                nxt["next"]["read_abs"] = str(child.path / "reviews" / f"{stage}.request.json")
            return nxt

        done = self.status == "done"
        return {**base, "next": {
            "actor": "none" if done else "program",
            "stage": None,
            "action": "已完成，产物在 outputs" if done else "继续 `journal resume <run_id>`",
            "outputs": self.outputs() if done else {},
        }}

    def _feature_rows(self) -> List[Dict[str, Any]]:
        rows: List[Dict[str, Any]] = []
        for fid in self.plan:
            row = (self.state.get("features") or {}).get(fid) or {}
            st = self.feature_state(fid)
            awaiting = next((sid for sid, cur in (st.get("stages") or {}).items()
                             if isinstance(cur, dict) and cur.get("status") == "awaiting"), None)
            rows.append({
                "id": fid,
                "name": row.get("name") or _decl(fid).name,
                "job_id": row.get("job_id") or st.get("job_id") or "",
                "status": st.get("status") or row.get("status") or "pending",
                "awaiting": awaiting,
                "awaiting_count": ((st.get("stages") or {}).get(awaiting or "", {})
                                   .get("facts") or {}).get("count") if awaiting else None,
            })
        return rows

    # ── 决策 ──
    def _feature_for_stage(self, stage_id: str, feature_id: str = "") -> str:
        fid = str(feature_id or "").strip()
        if fid:
            return fid
        for candidate in self.plan:
            st = self.feature_state(candidate)
            if (st.get("stages") or {}).get(stage_id, {}).get("status") == "awaiting":
                return candidate
        for candidate in self.plan:
            if (self.feature_dir(candidate) / "reviews" / f"{stage_id}.request.json").is_file():
                return candidate
        raise ValueError(f"这条功能线里没有阶段 {stage_id!r} 的待办")

    def request_doc(self, stage_id: str) -> Dict[str, Any]:
        try:
            fid = self._feature_for_stage(stage_id)
        except ValueError:
            return {}
        return self.feature_job(fid).request_doc(stage_id)

    def stage(self, stage_id: str):
        """按阶段 id 找它所属功能的阶段定义（CLI `request` 要标题用）。"""
        fid = self._feature_for_stage(stage_id)
        return self.feature_job(fid).stage(stage_id)

    def decisions(self, stage_id: str) -> Dict[str, Any]:
        try:
            fid = self._feature_for_stage(stage_id)
        except ValueError:
            return {}
        return self.feature_job(fid).decisions(stage_id)

    def submit(self, doc: Dict[str, Any], log=None, advance: bool = True) -> Dict[str, Any]:
        stage_id = str(doc.get("stage") or "").strip()
        if not stage_id:
            raise ValueError('decision 文件缺 "stage" 字段')
        fid = self._feature_for_stage(stage_id, str(doc.get("feature") or ""))
        child = self.feature_job(fid)
        receipt = child.submit(doc, log=log, advance=False)
        self._sync_feature(fid)
        self.state["current"] = fid
        self.save()
        payload = {**receipt, "run_id": self.id, "feature": fid}
        if not advance:
            self.state["status"] = child.status
            self.save()
            return payload
        result = self.advance(log=log)
        payload.pop("status", None)     # 旧 child 的状态别盖住 Run 的新状态
        payload.pop("feature", None)    # 现在停在哪个功能由 Run 决定
        payload.pop("stage", None)
        result.update(payload)
        result["submitted_feature"] = fid
        result["run_id"] = self.id
        return result

    # ── 中止 / 产物 ──
    def abort(self, reason: str = "已中止") -> Dict[str, Any]:
        if self.status == "done":
            return {"ok": False, "job_id": self.id, "status": "done",
                    "error": "任务已经跑完了，不用中止"}
        for fid in self.plan:
            st = self.feature_state(fid)
            if st.get("status") in ("running", "awaiting_review", "created"):
                try:
                    self.feature_job(fid).abort(reason=reason)
                except Exception:   # noqa: BLE001 - 已结束/已删除都不挡中止
                    pass
                self._sync_feature(fid)
        self.state["status"] = "aborted"
        self.state["error"] = f"{reason}（{_now()}）"
        self.save()
        return {"ok": True, "job_id": self.id, "status": "aborted",
                "error": self.state["error"]}

    def outputs(self) -> Dict[str, str]:
        out: Dict[str, str] = {}
        rows = [fid for fid in self.plan if fid in self.features]
        for fid in rows:
            try:
                child = self.feature_job(fid)
            except Exception:       # noqa: BLE001
                continue
            for key, path in child.outputs().items():
                out[f"{fid}:{key}" if len(rows) > 1 else key] = path
        return out

    def summary(self) -> Dict[str, Any]:
        current = self.state.get("current") or (self.plan[-1] if self.plan else None)
        child_summary: Dict[str, Any] = {}
        if current and (self.feature_dir(current) / "state.json").is_file():
            child_summary = self.feature_job(current).summary()
        return {
            "job_id": self.id,
            "run_id": self.id,
            "pipeline": self.pipeline,
            "pipeline_name": self.state.get("pipeline_name") or _pipeline_name(self.pipeline),
            "feature": current,
            "feature_name": child_summary.get("feature_name") or _pipeline_name(self.pipeline),
            "status": self.status,
            "created_at": self.state.get("created_at"),
            "updated_at": self.state.get("updated_at"),
            "input": {k: v for k, v in (self.state.get("input") or {}).items()
                      if k in ("filename", "sha256", "role")},
            "inputs": [{"role": e.get("role"), "filename": e.get("filename")}
                       for e in (self.state.get("input") or {}).get("files", [])],
            "options": self.state.get("options") or {},
            "stages": child_summary.get("stages") or [],
            "features": self._feature_rows(),
            "outputs": self.outputs(),
            "error": self.state.get("error"),
        }


def _clean_options(options: Dict[str, Any]) -> Dict[str, Any]:
    ignore = {"task", "run", "upstream", "max_review", "prepared"}
    return {k: v for k, v in (options or {}).items() if k not in ignore}


def _config_rev(options: Dict[str, Any]) -> int:
    """配置版本：缺失按 0（老工作区/老运行）。`--option config_rev=1` 是字符串。"""
    raw = (options or {}).get("config_rev", 0)
    if raw in (None, ""):
        return 0
    try:
        return int(str(raw).strip())
    except (TypeError, ValueError):
        return 0


def _options_compatible(existing: Dict[str, Any],
                        incoming: Dict[str, Any]) -> bool:
    """已有 Run 能不能加这个功能：同名选项必须同值；新功能新增的键允许。

    `config_rev` 不按字面比而是按整数比（缺省 0）：配置改过之后旧 Run 不能
    被并入/延伸，否则新功能会接着用旧字段映射跑。
    """
    old = _clean_options(existing)
    new = _clean_options(incoming)
    if _config_rev(existing) != _config_rev(incoming):
        return False
    for key, value in new.items():
        if key == "config_rev":
            continue
        if key in old and old[key] != value:
            return False
    return True
