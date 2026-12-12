# -*- coding: utf-8 -*-
"""银行流水的全局库：表头映射 + 账号台账。

两份库都跨任务、跨月份复用，存 `<jobs>/.bank/`（和 `.lessons` 一样，属于
`_storage_jobs` 这个运行时根，但不属于任何工作区；不进 git）：

    bank_library.json
        headers  按"表头签名"存整个映射：12 个月表头一样，只确认一次
        words    列名 → 字段的投票表：签名没见过时，靠单个列名先把字段补上
    bank_accounts.json
        账号 → 明细科目：第一次配对可能要人点，之后零打扰

`<jobs>` 默认是仓库根的 `_storage_jobs/`；引擎带 `JOURNAL_JOBS_DIR` 时是它。
旧版本把这两份库放在 `_storage_jobs` 旁边的 `_storage_bank/`，第一次读到会
自动挪进 `<jobs>/.bank/`，旧目录不再使用。

写入是"读-改-写 + 原子替换"：库很小，任务又是串行的，不做锁。

**库只补缺，不覆盖**：已经认出来的映射一律以这张表为准；库里的映射只在
某个字段缺失时补上。自动学到的东西也按这个规则用——猜错的库条目最多让
某一行看着"认出来了"，不会把一张认对的表改错。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

from .bank_seed import SEED_HEADERS, seed_entry

HEADERS_FILE = "bank_library.json"
ACCOUNTS_FILE = "bank_accounts.json"
BANK_DIR = ".bank"


def _now() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S")


def library_root() -> Path:
    """银行全局库的目录：`<jobs>/.bank/`。

    兼容旧位置：`<jobs>/../_storage_bank/`。第一次读到时自动挪进来，之后只认
    新位置；`JOURNAL_BANK_LIB` 仍然优先（测试/外部指定用）。
    """
    override = os.environ.get("JOURNAL_BANK_LIB")
    if override:
        return Path(override).expanduser()

    jobs = os.environ.get("JOURNAL_JOBS_DIR")
    base = (Path(jobs).expanduser() if jobs
            else Path(__file__).resolve().parents[1] / "_storage_jobs")
    new = base / BANK_DIR
    if new.exists():
        return new
    legacy = base.parent / "_storage_bank"
    if legacy.exists():
        try:
            base.mkdir(parents=True, exist_ok=True)
            shutil.move(str(legacy), str(new))
            return new
        except OSError:
            # 跨盘/被占用等情况：先继续读旧位置，别把功能挡住
            return legacy
    return new


def _read(path: Path) -> Dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {}
    return data if isinstance(data, dict) else {}


def _write(path: Path, data: Dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".tmp")
    temp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(temp, path)


def _column_key(column: Any) -> str:
    """列名的比较键：去空白、ASCII 转小写；中文原样。"""
    return re.sub(r"\s+", "", str(column or "")).lower()


_HEADER_PLACEHOLDER = re.compile(r"^列\d+$")


class HeaderLibrary:
    """表头映射库：签名级（整行）+ 词级（单个列名）。"""

    def __init__(self, root: Optional[Path] = None):
        self.path = Path(root or library_root()) / HEADERS_FILE

    # ── 文件 ────────────────────────────────────────────────────────────────
    def _data(self) -> Dict[str, Any]:
        data = _read(self.path)
        data.setdefault("headers", {})
        data.setdefault("words", {})
        return data

    def _save(self, data: Dict[str, Any]) -> None:
        _write(self.path, data)

    # ── 签名级 ──────────────────────────────────────────────────────────────
    def header(self, signature: str) -> Optional[Dict[str, Any]]:
        if not signature:
            return None
        entry = self._data()["headers"].get(signature)
        if entry:
            return entry
        # 还没学到：退到内置种子（新机器第一跑少确认一次）
        return seed_entry(signature) or None

    def remember_header(self, signature: str, columns: Sequence[str],
                        mapping: Dict[str, str], *,
                        source: str = "manual",
                        samples: Sequence[str] = ()) -> Dict[str, Any]:
        """存/更新一条签名映射。

        `source="manual"` 表示人确认过；`auto` 是程序自己认的。已确认的条目
        不会被后来的 auto 覆盖，只会刷新 hits/updated_at。
        """
        if not signature or not mapping:
            return {}
        data = self._data()
        entry = data["headers"].get(signature) or {
            "signature": signature,
            "created_at": _now(),
            "hits": 0,
        }
        keep = entry.get("source") == "manual" and source == "auto"
        if not keep:
            entry["mapping"] = dict(mapping)
            entry["source"] = "manual" if source == "manual" else "auto"
        entry["columns"] = [str(column) for column in columns]
        entry["hits"] = int(entry.get("hits") or 0) + 1
        entry["updated_at"] = _now()
        if samples:
            entry["samples"] = [str(item) for item in list(samples)[:3]]
        data["headers"][signature] = entry
        self._save(data)
        return entry

    def forget_header(self, signature: str) -> bool:
        data = self._data()
        if signature not in data["headers"]:
            return False
        data["headers"].pop(signature, None)
        self._save(data)
        return True

    def headers(self) -> List[Dict[str, Any]]:
        stored = sorted(self._data()["headers"].values(),
                        key=lambda item: str(item.get("updated_at") or ""),
                        reverse=True)
        seen = {str(item.get("signature") or "") for item in stored}
        seeds = [seed_entry(signature) for signature in SEED_HEADERS
                 if signature not in seen]
        return stored + seeds

    # ── 词级 ────────────────────────────────────────────────────────────────
    def remember_word(self, column: str, key: str) -> None:
        """记一票"这个列名对应这个字段"。同一列名投给两个字段时按票数取多数。"""
        name = str(column or "").strip()
        if not name or not key or _HEADER_PLACEHOLDER.match(name):
            return
        data = self._data()
        entry = data["words"].get(_column_key(name)) or {
            "column": name, "votes": {}, "created_at": _now(),
        }
        votes = entry.setdefault("votes", {})
        votes[str(key)] = int(votes.get(str(key)) or 0) + 1
        entry["updated_at"] = _now()
        data["words"][_column_key(name)] = entry
        self._save(data)

    def hint(self, column: str) -> str:
        entry = self._data()["words"].get(_column_key(column)) or {}
        votes = entry.get("votes") or {}
        if not votes:
            return ""
        return str(max(votes, key=lambda key: int(votes[key])))

    def words(self) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        for entry in self._data()["words"].values():
            votes = entry.get("votes") or {}
            out.append({**entry,
                        "hint": max(votes, key=lambda key: int(votes[key])) if votes else ""})
        return sorted(out, key=lambda item: str(item.get("updated_at") or ""), reverse=True)

    def word_hints(self, columns: Iterable[str],
                   taken: Iterable[str] = ()) -> Dict[str, str]:
        """列名 → 字段，只返回还没被占用的字段。"""
        used = set(taken)
        out: Dict[str, str] = {}
        for column in columns:
            key = self.hint(column)
            if key and key not in used:
                out[key] = str(column)
                used.add(key)
        return out

    def forget_word(self, column: str) -> bool:
        data = self._data()
        if _column_key(column) not in data["words"]:
            return False
        data["words"].pop(_column_key(column), None)
        self._save(data)
        return True


class AccountBook:
    """账号台账：银行账号 → 明细科目（可选带开户行/户名）。"""

    def __init__(self, root: Optional[Path] = None):
        self.path = Path(root or library_root()) / ACCOUNTS_FILE

    def _data(self) -> Dict[str, Any]:
        data = _read(self.path)
        data.setdefault("accounts", {})
        return data

    @staticmethod
    def _key(account: str) -> str:
        from .bank import clean_account          # 避免 bank ↔ library 的导入环
        return clean_account(account)[0]

    def get(self, account: str) -> Optional[Dict[str, Any]]:
        key = self._key(account)
        if not key:
            return None
        return (self._data()["accounts"].get(key) or None)

    def subject_of(self, account: str) -> str:
        entry = self.get(account) or {}
        return str(entry.get("subject") or "")

    def remember(self, account: str, subject: str, *,
                 bank: str = "", holder: str = "",
                 source: str = "auto") -> Dict[str, Any]:
        """记一次"这个账号对应这个科目"。

        一个账号只留一个科目。人工确认（`source="manual"`）优先；自动认的
        遇到不同科目只记冲突票，不静默改判——改错了会让整月流水配到别处。
        """
        key = self._key(account)
        subject = str(subject or "").strip()
        if not key or not subject:
            return {}
        data = self._data()
        entry = data["accounts"].get(key) or {
            "account": key, "created_at": _now(), "conflicts": 0,
        }
        current = str(entry.get("subject") or "")
        if not current:
            entry["subject"] = subject
            entry["source"] = source
        elif current != subject:
            if source == "manual":
                entry["subject"] = subject
                entry["source"] = "manual"
                entry["previous"] = current
            else:
                entry["conflicts"] = int(entry.get("conflicts") or 0) + 1
                entry.setdefault("conflict_subjects", [])
                if subject not in entry["conflict_subjects"]:
                    entry["conflict_subjects"].append(subject)
        if bank:
            entry["bank"] = str(bank)
        if holder:
            entry["holder"] = str(holder)
        entry["hits"] = int(entry.get("hits") or 0) + 1
        entry["last_seen"] = _now()
        entry["updated_at"] = _now()
        data["accounts"][key] = entry
        _write(self.path, data)
        return entry

    def forget(self, account: str) -> bool:
        key = self._key(account)
        data = self._data()
        if key not in data["accounts"]:
            return False
        data["accounts"].pop(key, None)
        _write(self.path, data)
        return True

    def accounts(self) -> List[Dict[str, Any]]:
        return sorted(self._data()["accounts"].values(),
                      key=lambda item: str(item.get("last_seen") or ""),
                      reverse=True)


def learn_from_plan(plan: Dict[str, Any], *,
                    root: Optional[Path] = None) -> Dict[str, int]:
    """把一次成功读表的计划写回库：签名映射 + 词级投票。

    只学"实际参与、没有报错"的 sheet。映射与自动识别一致时记 `auto`（下次
    只用来补缺）；人改过（`mapping != auto_mapping`）记 `manual`，并给改动
    的列名投一票。

    库写失败（目录只读、并发写坏）不能挡住合并：调用方包在 try 里。
    """
    library = HeaderLibrary(root)
    learned = {"headers": 0, "words": 0}
    for item in plan.get("sheets") or []:
        if not item.get("include") or item.get("error"):
            continue
        signature = str(item.get("signature") or "")
        mapping = {str(key): str(value)
                   for key, value in (item.get("mapping") or {}).items()}
        auto = {str(key): str(value)
                for key, value in (item.get("auto_mapping") or {}).items()}
        if not signature or not mapping:
            continue
        changed = {key: value for key, value in mapping.items()
                   if auto.get(key) != value}
        library.remember_header(
            signature, item.get("columns") or (), mapping,
            source="manual" if changed else "auto",
            samples=(f"{item.get('file')}!{item.get('sheet')}",))
        learned["headers"] += 1
        for key, column in changed.items():
            library.remember_word(column, key)
            learned["words"] += 1
    return learned
