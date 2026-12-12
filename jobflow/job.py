# -*- coding: utf-8 -*-
"""Job：一个功能运行 = 磁盘上一个目录 + 一份 state.json。

它是功能线 Run 的内层：有工作区的外层 Run 在
`<jobs>/.tasks/<task>/jobs/<run_id>/`，功能运行在它的 `features/<功能>/`；
没有工作区的命令行/agent 运行在 `<jobs>/.standalone/<run_id>/features/<功能>/`。
旧根布局 `<jobs>/<id>/` 和旧的单功能 job 仍能打开。

run/next/submit 的语义：

    advance()   从第一个"没做完"的阶段往后跑，遇到 ai 阶段就停（返回 next_action）
    submit()    把 decision 收进去，然后 advance()
    status()    当前状态（给前端轮询）

**幂等**：同一份输入 + 同一批 decision ⇒ 同一份产物。阶段靠哈希判断要不要重跑，
所以 `submit` 之后只有下游会重算——清洗那一步不会因为改了一条现金流补丁而重跑。
"""

from __future__ import annotations

import hashlib
import json
import os
import random
import shutil
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

from .config import (JOBS_DIR, JOBS_SUBDIR, SCHEMA_VERSION, STANDALONE_DIR,
                     TASKS_DIR)
from .feature import Feature
from .stage import Ctx, ReviewRequest, Stage, StageResult

PROGRAM_DONE = ("done", "skipped")


# ============================================================================
# 小工具
# ============================================================================

def _sha(*parts: Any) -> str:
    raw = json.dumps(parts, ensure_ascii=False, sort_keys=True, default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _sha_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


def _write_json(path: Path, obj: Any) -> None:
    """**原子写**：先写 .tmp 再 os.replace。

    不这么做的话，后台在写 state.json 的同时前端正好轮询 `/next`，会读到被截断
    的空文件（`JSONDecodeError` → 400）——第一次跑接口测试就撞上了。

    Windows 的坑：`os.replace` 在目标文件正被读取时会抛 `WinError 5 拒绝访问`
    （Python 打开文件不带 FILE_SHARE_DELETE）。读的人只握几微秒，重试几次即可。
    """
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2, default=str),
                   encoding="utf-8")
    for attempt in range(25):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt == 24:
                tmp.unlink(missing_ok=True)
                raise
            time.sleep(0.02)


def read_json(path: Path) -> Any:
    """读 state / decision：撞上"正好在替换"就重试，别把 400 抛给用户。"""
    last: Exception | None = None
    for _ in range(25):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, PermissionError) as exc:
            last = exc
            time.sleep(0.02)
    raise last  # type: ignore[misc]


def _new_id() -> str:
    return f"{time.strftime('%Y%m%d_%H%M%S')}_{random.randrange(16 ** 6):06x}"


def _job_parent(*, task: str = "", root: str | Path | None = None) -> Path:
    """这次运行落在哪个目录下。

    - 显式 `root`：老/测试路径，直接 `<root>/<job_id>`；
    - 给了 `task`：工作区里的 `<ws>/jobs/<job_id>`；
    - 没给 `task`：`.standalone/<job_id>`（命令行/agent 直接跑）。
    """
    if root is not None:
        return Path(root)
    task_id = str(task or "").strip()
    if task_id:
        workspace = JOBS_DIR / TASKS_DIR / task_id
        if not (workspace / "task.json").is_file():
            raise ValueError(
                f"工作区 {task_id} 不存在或还没保存；"
                "先建工作区，或去掉 --option task=… 直接跑")
        return workspace / JOBS_SUBDIR
    return JOBS_DIR / STANDALONE_DIR


# ============================================================================
# 输入：一个任务可以有几份文件，每份有个**角色**
# ============================================================================
#
# 银行流水核对要两份（序时账 + 银行流水）。不做成"一个功能私下再读一个路径"，
# 是因为任务的自包含性会被破坏：原件挪走、改名、被改一个数，任务重跑出来的
# 结果就变了，而 state 里那个 sha 还停在旧值上。两份都复制进任务、都进阶段哈希，
# 才和"一份账一个任务"的语义一致。
#
# 老任务没有 `files`：`input` 还是原来那四个键，哈希也还在用 `input.sha256`。
# 这条兼容路必须留着——否则一升级，所有历史任务的阶段哈希全变，整本重算。

_INPUT_FIELDS = ("file", "filename", "sha256", "bytes")


def normalize_inputs(inputs) -> Dict[str, List[Path]]:
    """`{role: path|path[]}` 或 `[(role, path), ...]` → `{role: [Path, ...]}`。"""
    out: Dict[str, List[Path]] = {}
    if not inputs:
        return out
    items = inputs.items() if isinstance(inputs, dict) else inputs
    for role, value in items:
        key = str(role or "").strip()
        values = value if isinstance(value, (list, tuple)) else [value]
        bucket = out.setdefault(key, [])
        for raw in values:
            path = Path(raw)
            if path not in bucket:
                bucket.append(path)
    return out


def input_roles(feature: Feature) -> List[tuple]:
    """功能声明的输入角色 [(role, label)]。

    角色就是**资料类型**（`journal_io.kinds`）：起跑时 `--input ledger=…`，
    下游的阶段代码一行都不用改。功能没声明 needs（只在测试里会这样）时返回空，
    调用方退回"单文件"的老行为。
    """
    try:
        from journal_io import kinds
        return [(kind, kinds.label_of(kind)) for kind in (feature.needs or ())]
    except Exception:               # noqa: BLE001 - 契约被裁剪/自定义功能：退回单输入
        return []


# ============================================================================
# Job
# ============================================================================

class Job:
    def __init__(self, path: Path, state: Dict[str, Any]):
        self.path = path
        self.state = state
        self._feature: Optional[Feature] = None
        self._journal = None

    # ── 基本属性 ──
    @property
    def id(self) -> str:
        return self.state["job_id"]

    @property
    def dir(self) -> Path:
        return self.path

    @property
    def status(self) -> str:
        return self.state.get("status", "created")

    @property
    def feature(self) -> Feature:
        if self._feature is None:
            from features import get as get_feature
            self._feature = get_feature(self.state["feature"])
        return self._feature

    def stage(self, stage_id: str) -> Stage:
        return self.feature.stage(stage_id)

    @property
    def source(self) -> Path:
        """主输入的原件路径（老任务就是唯一那份）。"""
        return self.path / self.state["input"]["file"]

    # ── 多输入 ──
    @property
    def input_entries(self) -> List[Dict[str, Any]]:
        return list((self.state.get("input") or {}).get("files") or [])

    def primary_role(self) -> str:
        roles = input_roles(self.feature)
        return roles[0][0] if roles else ""

    def input_roles_present(self) -> List[str]:
        seen: List[str] = []
        for entry in self.input_entries:
            role = str(entry.get("role") or "")
            if role and role not in seen:
                seen.append(role)
        return seen

    def input_path(self, role: Optional[str] = None) -> Path:
        """某个角色的第一份原件。role 为空 = 主输入。"""
        key = str(role or "").strip()
        if not key:
            return self.source
        entries = self.input_entries
        if not entries:                     # 老任务/单文件：只有主角色
            if key == self.primary_role():
                return self.source
            raise KeyError(f"任务 {self.id} 只有一份输入，没有角色 {key!r}")
        for entry in entries:
            if str(entry.get("role") or "") == key:
                return self.path / entry["file"]
        raise KeyError(f"任务 {self.id} 没有角色 {key!r}"
                       f"（有：{'、'.join(self.input_roles_present())}）")

    def input_paths(self, role: str) -> List[Path]:
        """某个角色的全部原件（分月账、多家银行流水）。"""
        key = str(role or "").strip()
        entries = [e for e in self.input_entries if str(e.get("role") or "") == key]
        if not entries:
            try:
                return [self.input_path(key)]
            except KeyError:
                return []
        return [self.path / e["file"] for e in entries]

    def input_signature(self) -> str:
        """阶段哈希里的"输入指纹"。

        单文件/老任务原样用 `input.sha256`——换算法会让所有历史任务的哈希作废。
        多文件时把 (角色, sha) 一起哈希：任何一份被换掉，下游都要重算。
        """
        entries = self.input_entries
        if not entries:
            return self.state["input"]["sha256"]
        return _sha([(e.get("role"), e.get("sha256")) for e in entries])

    # ── 建立 / 打开 ──
    @classmethod
    def create(cls, feature_id: str, source: Optional[str | Path] = None, *,
               inputs=None,
               options: Optional[Dict[str, Any]] = None,
               root: Optional[str | Path] = None,
               job_id: Optional[str] = None,
               parent: Optional[str | Path] = None,
               source_root: Optional[str | Path] = None,
               folder: Optional[str] = None) -> "Job":
        """建任务：把原件复制进任务目录。

        Args:
            source: 主输入（老调用方的位置参数）。
            inputs: 角色化输入 `{role: path | [path, ...]}`。源文件给了
                `source` 就归到域的主角色；显式多输入时，域声明的每个角色都必须有。
            parent: 直接指定父目录（功能线 Run 的 `features/`）。
            source_root: 输入快照已经在别处（Run 的 `source/`），这里只登记
                相对路径、不再复制。给了它时 `inputs` 必须都在这棵目录下。
            folder: 目录名；默认用 job_id。功能线里用 feature id 当目录名，
                job_id 仍是全局唯一的运行号。
        """
        from features import get as get_feature

        feature = get_feature(feature_id)
        roles = input_roles(feature)
        primary = roles[0][0] if roles else ""

        provided = normalize_inputs(inputs)
        if source is not None:
            src = Path(source)
            bucket = provided.setdefault(primary or "source", [])
            if src not in bucket:
                bucket.insert(0, src)

        if not provided:
            raise FileNotFoundError("没有输入文件：要么给来源文件，要么给 inputs")
        # 域声明了几个输入角色就都要有。只在"多角色"时强制：单输入域的 source
        # 已经落在主角色上了，不必再校验一次（老调用方不受影响）。
        if roles and len(roles) > 1:
            missing = [label for role, label in roles if not provided.get(role)]
            if missing:
                raise ValueError(
                    f"「{feature.name}」要 {len(roles)} 份输入，缺：{'、'.join(missing)}。"
                    f"用 inputs 一次给全（角色：{'、'.join(r for r, _ in roles)}）")

        for bucket in provided.values():
            for path in bucket:
                if not path.is_file():
                    raise FileNotFoundError(f"文件不存在：{path}")

        total = sum(len(v) for v in provided.values())
        jid = job_id or _new_id()
        options_value = dict(options or {})
        if parent is not None:
            path_parent = Path(parent)
        else:
            path_parent = _job_parent(task=str(options_value.get("task") or ""),
                                      root=root)
        path = path_parent / (folder or jid)
        path.mkdir(parents=True, exist_ok=False)
        source_root_path = Path(source_root) if source_root is not None else None
        if source_root_path is not None:
            source_root_path.mkdir(parents=True, exist_ok=True)
            source_dir = source_root_path
        else:
            source_dir = path / "source"
            source_dir.mkdir()
        (path / "out").mkdir()
        (path / "reviews").mkdir()
        (path / "decisions").mkdir()

        def _store(target: Path, src: Path) -> Dict[str, Any]:
            if source_root_path is not None:
                # 功能线共享一份输入快照：这里不复制，只登记相对路径。
                # 输入必须在 source_root 下；不在就报错，避免悄悄多一份。
                src_resolved = src.resolve()
                root_resolved = source_root_path.resolve()
                if src_resolved != root_resolved and root_resolved not in src_resolved.parents:
                    raise ValueError(
                        f"输入 {src} 不在功能线的 source 目录 {source_root_path} 下")
                target = src
            else:
                shutil.copy2(src, target)
            return {"file": str(os.path.relpath(target, path)).replace("\\", "/"),
                    "filename": src.name,
                    "sha256": _sha_file(target), "bytes": target.stat().st_size}

        if total == 1:                      # 单文件：目录布局与老任务完全一致
            role, src = next((r, p[0]) for r, p in provided.items() if p)
            stored = _store(source_dir / src.name, src)
            input_state = dict(stored)
        else:
            entries: List[Dict[str, Any]] = []
            # 按域声明的顺序落盘（主角色在前）：前端与 report 都靠这个顺序
            # 认"第一份是序时账、第二份是流水"，不能取决于调用方字典的插入顺序
            declared = [role for role, _label in roles]
            ordered = ([r for r in declared if provided.get(r)]
                       + [r for r in provided if r not in declared])
            for role in ordered:
                bucket = provided.get(role) or []
                folder = source_dir / role
                if source_root_path is None:
                    folder.mkdir(parents=True, exist_ok=True)
                used: Dict[str, int] = {}
                for src in bucket:
                    name = src.name
                    if name in used:        # 同名不同文件：别互相覆盖
                        used[name] += 1
                        stem, dot, suffix = name.rpartition(".")
                        name = f"{stem}_{used[name]}.{suffix}" if dot else f"{name}_{used[name]}"
                    else:
                        used[name] = 0
                    target = src if source_root_path is not None else folder / name
                    stored = _store(target, src)
                    entries.append({"role": role, **stored})
            main = next((e for e in entries if e["role"] == primary), entries[0])
            input_state = {**{k: main[k] for k in _INPUT_FIELDS},
                           "role": main["role"], "files": entries}

        state = {
            "job_id": jid,
            "schema_version": SCHEMA_VERSION,
            "feature": feature.id,
            # 冗余存一份中文名：列任务清单时不用为了一个名字把 torch 拉起来
            "feature_name": feature.name,
            "created_at": _now(),
            "updated_at": _now(),
            "input": input_state,
            "options": options_value,
            "stages": {},
            "status": "created",
            "error": None,
        }
        job = cls(path, state)
        job.save()
        return job

    @classmethod
    def open(cls, ref: str | Path) -> "Job":
        """按 job_id 或目录打开。

        job 现在可能在工作区里（`.tasks/<task>/jobs/<id>`）、在
        `.standalone/<id>`，也可能还是旧布局的 `<jobs>/<id>`；这里统一找。
        """
        p = Path(ref)
        if not (p / "state.json").exists():
            p = Path(JOBS_DIR) / str(ref)
        if not (p / "state.json").exists():
            p = cls._find(Path(JOBS_DIR), str(ref))
        state_path = p / "state.json"
        if not state_path.exists():
            raise FileNotFoundError(f"找不到任务：{ref}（既不是目录也不是 job_id）")
        return cls(p, read_json(state_path))

    @staticmethod
    def _find(base: Path, job_id: str) -> Path:
        """在一个 jobs 根下按 id 找 job 目录（新层级 + 旧根布局）。

        功能线里的功能运行在 `<run>/features/<feature>/`；按 child job_id
        也要找得到（复核工具、旧调用方都可能只拿到它）。
        """
        direct = base / job_id
        if (direct / "state.json").is_file():
            return direct
        standalone = base / STANDALONE_DIR / job_id
        if (standalone / "state.json").is_file():
            return standalone
        tasks = base / TASKS_DIR
        if tasks.is_dir():
            for workspace in tasks.iterdir():
                candidate = workspace / JOBS_SUBDIR / job_id
                if (candidate / "state.json").is_file():
                    return candidate
        # 功能线里的 feature run：目录名是 feature id，job_id 在 state 里
        for features in (base / STANDALONE_DIR).glob("*/features"):
            for candidate in features.iterdir():
                sp = candidate / "state.json"
                if not sp.is_file():
                    continue
                try:
                    if read_json(sp).get("job_id") == job_id:
                        return candidate
                except (OSError, ValueError):
                    continue
        if tasks.is_dir():
            for features in tasks.glob("*/" + JOBS_SUBDIR + "/*/features"):
                for candidate in features.iterdir():
                    sp = candidate / "state.json"
                    if not sp.is_file():
                        continue
                    try:
                        if read_json(sp).get("job_id") == job_id:
                            return candidate
                    except (OSError, ValueError):
                        continue
        return direct

    def save(self) -> None:
        self.state["updated_at"] = _now()
        _write_json(self.path / "state.json", self.state)

    # ── 阶段状态 ──
    def stage_state(self, stage_id: str) -> Dict[str, Any]:
        return (self.state.get("stages") or {}).get(stage_id) or {}

    def stage_facts(self, stage_id: str) -> Dict[str, Any]:
        return self.stage_state(stage_id).get("facts") or {}

    # 这些选项只影响"复核面"（取多少条）或者只是归属标记，不影响业务产物 →
    # 不进哈希，否则改一下 max_review、换一个任务建同一份账，都会把清洗重跑一遍。
    _HASH_IGNORED_OPTIONS = ("max_review", "task", "run")

    def _hashed_options(self) -> Dict[str, Any]:
        return {k: v for k, v in (self.state.get("options") or {}).items()
                if k not in self._HASH_IGNORED_OPTIONS}

    def stage_hash(self, stage_id: str) -> str:
        st = self.stage(stage_id)
        if st.actor != "program":
            return self._upstream(st)
        parts = [self.input_signature(), self._hashed_options(),
                 [self._upstream_hash(d) for d in st.depends_on]]
        if st.hash_extra is not None:
            # 只在声明了才追加：否则会一次性作废所有历史任务的哈希（全部重跑）
            parts.append(st.hash_extra(Ctx(self, st, lambda *_a, **_k: None)))
        return _sha(*parts)

    def _upstream(self, stage_id: str) -> str:
        st = self.stage(stage_id)
        vals = []
        for dep in st.depends_on:
            d = self.stage(dep)
            vals.append(self.decision_hash(dep) if d.actor == "ai"
                        else self.stage_state(dep).get("hash") or "missing")
        return _sha(vals)

    def _upstream_hash(self, dep: str) -> str:
        d = self.stage(dep)
        if d.actor == "ai":
            return self.decision_hash(dep)
        return self.stage_state(dep).get("hash") or "missing"

    # ── 决策 ──
    def _decision_file(self, stage_id: str) -> Path:
        return self.path / "decisions" / f"{stage_id}.json"

    def decision_doc(self, stage_id: str) -> Dict[str, Any]:
        p = self._decision_file(stage_id)
        if not p.exists():
            return {}
        return read_json(p)

    def decision_hash(self, stage_id: str) -> str:
        p = self._decision_file(stage_id)
        if not p.exists():
            return ""
        return _sha_file(p)

    def decisions(self, stage_id: str) -> Dict[str, Any]:
        """{key: value} —— 只取值，note/by 不进业务代码。"""
        doc = self.decision_doc(stage_id)
        return {k: v.get("value") for k, v in (doc.get("items") or {}).items()
                if isinstance(v, dict) and "value" in v}

    # ── 账 ──
    @property
    def journal(self):
        if self._journal is None:
            from journal_io import Journal, JournalSchema
            import pandas as pd

            d = self.path / "out" / "read"
            raw, sch = d / "raw.parquet", d / "schema.json"
            if not raw.exists():
                raise FileNotFoundError("read 阶段还没跑：先 journal run/resume")
            schema = JournalSchema(**json.loads(sch.read_text(encoding="utf-8")))
            self._journal = Journal(pd.read_parquet(raw), schema,
                                    source=self.state["input"]["filename"])
        return self._journal

    def drop_journal_cache(self) -> None:
        """作废内存里的 Journal（产物被替换过时用，比如从上游任务搬了一份）。"""
        self._journal = None

    def save_journal(self, journal) -> None:
        """read 阶段的产物：表 + 映射（重跑时不用再解析原件）。"""
        from .prepare import write_journal

        write_journal(journal, self.path / "out" / "read")
        self._journal = journal

    # ── 执行 ──
    def advance(self, log=None) -> Dict[str, Any]:
        """跑到下一个 AI 阶段或跑完。返回 next_action。"""
        log = log or (lambda *_a, **_k: None)
        self.state["status"] = "running"
        self.save()

        for st in self.feature.stages:
            cur = self.stage_state(st.id)
            upstream = self._upstream(st.id)

            # 这条链路已经被上游任务做过了（如从清洗任务起跑现金流）→ 整段跳过。
            # 跳过也要落一条状态：前端时间线要显示"为什么这步没跑"。
            if not st.active(Ctx(self, st, log)):
                if cur.get("status") != "skipped":
                    note = st.skip_note or "本任务不需要这一步"
                    self.state.setdefault("stages", {})[st.id] = {
                        "status": "skipped", "title": st.title,
                        "note": note, "finished_at": _now()}
                    self.save()
                    log(f"  ↷ {st.title}（跳过：{note}）")
                continue

            if st.actor == "program":
                want = self.stage_hash(st.id)
                if cur.get("status") in PROGRAM_DONE and cur.get("hash") == want:
                    log(f"  ↷ {st.title}（未变，跳过）")
                    continue
                t0 = time.perf_counter()
                log(f"▶ {st.title}")
                ctx = Ctx(self, st, log)
                try:
                    res = st.run(ctx) or StageResult()
                except Exception as exc:  # noqa: BLE001
                    self.state["status"] = "failed"
                    self.state["error"] = f"{st.id}: {type(exc).__name__}: {exc}"
                    self.state["stages"][st.id] = {
                        **cur, "status": "failed", "error": self.state["error"],
                        "finished_at": _now()}
                    self.save()
                    raise
                self.state.setdefault("stages", {})[st.id] = {
                    "status": "done",
                    "hash": want,
                    "title": st.title,
                    "elapsed": round(time.perf_counter() - t0, 2),
                    "facts": res.facts,
                    "artifacts": res.artifacts,
                    "finished_at": _now(),
                }
                log(f"  ✓ {st.title}（{self.state['stages'][st.id]['elapsed']}s）")
                self.save()
                continue

            # ── ai 阶段 ──
            dec_hash = self.decision_hash(st.id)
            if (cur.get("status") == "done"
                    and cur.get("upstream") == upstream
                    and cur.get("hash") == dec_hash):
                log(f"  ↷ {st.title}（已交结论）")
                continue

            ctx = Ctx(self, st, log)
            try:
                req: ReviewRequest = st.review(ctx)
            except Exception as exc:  # noqa: BLE001
                # 程序阶段炸了会落 failed；AI 阶段以前没人接住，进程退出后 state
                # 还停在 running——页面上就是"永远正在跑"，点几次开始处理就多几个
                # 假运行。这里必须和程序阶段一样落 failed。
                self.state["status"] = "failed"
                self.state["error"] = f"{st.id}: {type(exc).__name__}: {exc}"
                self.state.setdefault("stages", {})[st.id] = {
                    **cur, "status": "failed", "title": st.title,
                    "error": self.state["error"], "finished_at": _now()}
                self.save()
                raise
            if not req or not req.items:
                self.state.setdefault("stages", {})[st.id] = {
                    "status": "done", "hash": dec_hash, "upstream": upstream,
                    "title": st.title, "facts": {"count": 0},
                    "note": "无需复核", "finished_at": _now()}
                self.save()
                log(f"  ✓ {st.title}（无需复核）")
                continue

            payload = req.payload(st.id)
            _write_json(self.path / "reviews" / f"{st.id}.request.json", payload)
            self.state.setdefault("stages", {})[st.id] = {
                "status": "awaiting", "upstream": upstream, "title": st.title,
                "facts": {"count": len(req.items), "truncated": req.truncated},
                "request": f"reviews/{st.id}.request.json",
                "started_at": _now()}
            self.state["status"] = "awaiting_review"
            self.save()
            log(f"⏸ {st.title}：{len(req.items)} 条待确认"
                + ("（已截断）" if req.truncated else ""))
            return self.next_action()

        self.state["status"] = "done"
        self.save()
        return self.next_action()

    def submit(self, doc: Dict[str, Any], log=None,
               advance: bool = True) -> Dict[str, Any]:
        """收一批 decision（或 {} 表示"这批我确认无误"），然后继续往下跑。

        Args:
            advance: False 表示**只落盘不往下跑**。给 HTTP/前端用——校验结论
                （采纳了几条、驳回几条）要同步返回，而往下跑可能要几十秒，
                得丢给后台线程。CLI 用不到这个参数。
        """
        log = log or (lambda *_a, **_k: None)
        sid = str(doc.get("stage") or "").strip()
        if not sid:
            raise ValueError("decision 文件缺 \"stage\" 字段")
        st = self.stage(sid)
        if st.actor != "ai":
            raise ValueError(f"阶段 {sid} 不是 AI 阶段，不接受 decision")

        raw = doc.get("decisions") or []
        if not isinstance(raw, list):
            raise ValueError("\"decisions\" 必须是数组")

        # 合法取值范围 + 当前待办里的 key（防止改到不存在的行/凭证）
        req_path = self.path / "reviews" / f"{sid}.request.json"
        req = (json.loads(req_path.read_text(encoding="utf-8"))
               if req_path.exists() else {})
        enum = set(req.get("value_enum") or [])
        keys = {str(it["key"]) for it in (req.get("items") or [])
                if it.get("key")}

        existing = (self.decision_doc(sid).get("items") or {})
        # 原判：请求文件里每条都带「模型桶」。拿它判断这次提交是改判还是确认——
        # 等于原判的本来就不用交，但因为"先判才能看下一批"，AI 会把它交上来清待办。
        original = {str(it.get("key")): str(it.get("模型桶") or it.get("业务分类") or "")
                    for it in (req.get("items") or []) if it.get("key")}
        rejected: List[Dict[str, Any]] = []
        accepted = 0
        confirmed = 0
        for d in raw:
            key = str(d.get("key") or "").strip()
            value = str(d.get("value") or "").strip()
            if not key:
                rejected.append({"key": key, "reason": "缺 key"})
                continue
            if enum and value not in enum:
                rejected.append({"key": key, "reason": f"取值不合法：{value or '(空)'}"})
                continue
            if keys and key not in keys:
                rejected.append({"key": key,
                                 "reason": "不在本轮待办里（key 写错，或已在上一轮处理过）"})
                continue
            note = str(d.get("note") or "").strip()
            if len(note) > 300:
                rejected.append({"key": key, "reason": "note 超过 300 字，写一句依据即可"})
                continue
            if any(ord(ch) < 32 for ch in note):
                rejected.append({"key": key, "reason": "note 里有换行或控制字符，写成一行"})
                continue
            if note[:1] in ("{", "["):
                try:
                    json.loads(note)
                except ValueError:
                    pass
                else:
                    rejected.append({"key": key,
                                     "reason": "note 要写一句人话依据，不要塞 JSON"})
                    continue
            if value and value == original.get(key):
                confirmed += 1
            existing[key] = {"value": value, "note": note,
                             "by": str(d.get("by") or "ai"), "at": _now()}
            accepted += 1

        # 空结论 = "这批没有要改的"：把它当成**弃权**，别让同一条待办反复拦路。
        # 语义写在 decisions 文件里（waived: true），阶段直接结束；
        # 上游变了（重跑清洗）才会重新要求复核。
        waive = bool(doc.get("waive")) or not raw

        # 归档旧结论再写新的（可审计：谁在什么时候改了什么）
        if self._decision_file(sid).exists():
            arc = self.path / "decisions" / "_archive"
            arc.mkdir(exist_ok=True)
            self._decision_file(sid).replace(
                arc / f"{sid}_{time.strftime('%Y%m%d_%H%M%S')}.json")

        _write_json(self._decision_file(sid), {
            "schema_version": SCHEMA_VERSION, "stage": sid,
            "submitted_at": _now(), "accepted": accepted, "rejected": rejected,
            "waived": bool(waive),
            "items": existing,
        })

        if waive:
            # 有已有结论时别写"无改动"：前几批交过"误报/保留"，这一批只是把剩下的
            # 弃权；报告里那些结论仍然生效，剩下的条目记「未复核」（entry_test）。
            note = ("本批没有要改的（弃权）" if not existing
                    else f"剩余未交，弃权（已有结论 {len(existing)} 条）")
            self.state.setdefault("stages", {})[sid] = {
                "status": "done", "upstream": self._upstream(sid),
                "hash": self.decision_hash(sid), "title": st.title,
                "facts": {"count": len(existing)},
                "note": note, "finished_at": _now()}
            self.save()
            log(f"✔ {st.title}：{note}")
        else:
            log(f"✔ {st.title}：采纳 {accepted} 条"
                + (f"，驳回 {len(rejected)} 条" if rejected else ""))

        # 回执要跟着往下跑的结果一起返回：交完立刻能看到"哪几条被驳回"，
        # 否则得再去翻 decisions/<stage>.json 才知道。
        receipt = {"ok": True, "stage": sid, "accepted": accepted,
                   "changed": accepted - confirmed, "confirmed": confirmed,
                   "rejected": rejected, "waived": bool(waive),
                   "by": str(doc.get("by") or "ai")}
        if not advance:
            return {**receipt, "status": self.state.get("status")}
        return {**self.advance(log=log), **receipt}

    # ── 中止 ──
    def abort(self, reason: str = "已中止") -> Dict[str, Any]:
        """中止（页面上的「■ 中止」）。

        只改状态，不杀进程：真正的 python 进程由调用方（插件 runner）杀掉，
        停在这一侧的只是"这本账不再往下算"。停在复核位的任务没有进程，也能中止。
        之后再 `resume` 会从没做完的阶段继续——已完成的阶段按哈希跳过，不重算。
        """
        if self.state.get("status") == "done":
            return {"ok": False, "job_id": self.id, "status": "done",
                    "error": "任务已经跑完了，不用中止"}
        self.state["status"] = "aborted"
        self.state["error"] = f"{reason}（{_now()}）"
        for cur in (self.state.get("stages") or {}).values():
            if isinstance(cur, dict) and cur.get("status") in ("awaiting", "running"):
                cur["status"] = "aborted"
                cur["note"] = "已中止"
        self.save()
        return {"ok": True, "job_id": self.id, "status": "aborted",
                "error": self.state["error"]}

    # ── 报告 ──
    def request_doc(self, stage_id: str) -> Dict[str, Any]:
        """某个 AI 阶段落盘的待办原文（`reviews/<stage>.request.json`）。

        没有就返回 {}——阶段还没跑到、或者已经被提交过（待办文件仍在，
        只是 items 里已扣掉有结论的）。
        """
        p = self.path / "reviews" / f"{stage_id}.request.json"
        if not p.exists():
            return {}
        try:
            return read_json(p)
        except (OSError, ValueError):
            return {}

    def next_action(self, with_items: bool = True,
                    item_limit: int = 30,
                    item_offset: int = 0) -> Dict[str, Any]:
        """给 AI / 前端 / 人看的"下一步"。只有这一个入口，谁都不用猜。

        Args:
            with_items: 把待办条目**内联**在返回值里。CLI/agent 用得到——它不该
                为了看 35 条待办再跑一次 `cat reviews/*.json`。
            item_limit: 内联多少条。剩下的用 `journal request --offset` 分页取；
                大账一次可能上千条，塞进一个 stdout 会把上下文撑爆。
            item_offset: 从第几条开始内联。**读不该被提交绑架**：分页只读，
                不需要先判前一批才能看后一批。
        """
        base = {
            "ok": self.state.get("status") != "failed",
            "job_id": self.id,
            "feature": self.state["feature"],
            "feature_name": self.feature.name,
            "status": self.state.get("status"),
            "dir": str(self.path),
        }
        if self.state.get("status") == "failed":
            return {**base, "error": self.state.get("error"),
                    "next": {"actor": "operator", "stage": None,
                             "action": "看 error 修好后 `journal resume <job_id>`"}}

        if self.state.get("status") == "aborted":
            return {**base, "error": self.state.get("error"),
                    "next": {"actor": "operator", "stage": None,
                             "action": "已中止；`journal resume <job_id>` 从断点继续"}}

        # 进程正在算（HTTP 里是后台线程，CLI 是当前进程）：别让调用方以为该它动手。
        # 正常情况下 advance() 结束一定会改成 awaiting_review/done，所以这里看到
        # running 就是"还没算完"（或者上个进程崩了，那就 resume）。
        if self.state.get("status") == "running":
            return {**base, "next": {"actor": "program", "stage": None,
                                     "running": True,
                                     "action": "正在运行…（等它跑完，或 resume 重试）"}}

        for st in self.feature.stages:
            cur = self.stage_state(st.id)
            if st.actor == "ai" and cur.get("status") == "awaiting":
                doc = self.request_doc(st.id)
                all_items = doc.get("items") or []
                start = max(0, int(item_offset or 0))
                shown = (all_items[start:start + item_limit]
                         if with_items else [])
                return {**base, "stage": st.id, "next": {
                    "actor": "ai",
                    "stage": st.id,
                    "title": st.title,
                    "action": st.help or f"复核并提交《{st.title}》的结论",
                    "count": len(doc.get("items") or []),
                    "truncated": bool(doc.get("truncated")),
                    "item_offset": start,
                    "items_returned": len(shown),
                    "items": shown if with_items else None,
                    "more": (f"journal request {self.id} "
                             f"--stage {st.id} --offset {start + len(shown)}"
                             if with_items and len(doc.get("items") or [])
                             > start + len(shown) else None),
                    "read": cur.get("request"),
                    "submit": f"journal submit {self.id} --file decisions.json",
                    "decision_format": {
                        "schema_version": SCHEMA_VERSION,
                        "stage": st.id,
                        "decisions": [{"key": "<request 里的 key>",
                                       "value": "<value_enum 里的一个>",
                                       "note": "依据（可选）"}],
                    },
                }}

        done = self.state.get("status") == "done"
        return {**base, "next": {
            "actor": "none" if done else "program",
            "stage": None,
            "action": "已完成，产物在 outputs" if done else "继续 `journal resume <job_id>`",
            "outputs": self.outputs() if done else {},
        }}

    def outputs(self) -> Dict[str, str]:
        """可下载的产物（按 feature.exports 声明的 key）。"""
        out: Dict[str, str] = {}
        for spec in self.feature.exports:
            st = self.stage_state(spec.get("stage") or "")
            for key, path in (st.get("artifacts") or {}).items():
                if key == spec.get("key"):
                    out[spec.get("key")] = path
        return out

    def summary(self) -> Dict[str, Any]:
        """状态摘要（前端头部、CLI status）。"""
        return {
            "job_id": self.id,
            "feature": self.state["feature"],
            "feature_name": self.feature.name,
            "status": self.state.get("status"),
            "created_at": self.state.get("created_at"),
            "updated_at": self.state.get("updated_at"),
            "input": {k: v for k, v in self.state["input"].items()
                      if k in ("filename", "rows", "sha256", "role")},
            # 多输入任务：前端要显示"这份账还有哪几份文件"，只给主文件不够
            "inputs": [{"role": e.get("role"), "filename": e.get("filename")}
                       for e in self.input_entries],
            "options": self.state.get("options") or {},
            "stages": [
                # 没跑过的阶段也要有一行（前端画时间线要用），状态给 pending
                {"id": s.id, "title": s.title, "actor": s.actor,
                 "status": self.stage_state(s.id).get("status", "pending"),
                 **{k: v for k, v in self.stage_state(s.id).items()
                    if k in ("elapsed", "facts", "note", "error", "finished_at")}}
                for s in self.feature.stages
            ],
            "outputs": self.outputs(),
            "error": self.state.get("error"),
        }
