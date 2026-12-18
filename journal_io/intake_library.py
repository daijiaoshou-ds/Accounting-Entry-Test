# -*- coding: utf-8 -*-
"""资料接入的全局沉淀库：签名级映射 + 按 kind 分桶的词级投票。

位置 `<jobs>/.intake/library.json`（与 `.bank` / `.lessons` 同层，跨工作区共享；
`JOURNAL_INTAKE_LIB` 可覆写目录，测试用它隔离真实库）。

两条线各管各的：

    signatures  (kind, signature) → {kind, mapping, source, hits, ...}
               签名 = `intake._signature(columns)`（NFKC + trim + 排序）
    words       kind → 列名 → {votes: {field: n}}
               只对最终映射相对纯 `mapping_for` 有改动的字段投票

**库只做建议，不进入校验**：brief / 页面拿它做预填，校验永远按用户/AI
实际提交的 kind + mapping 走。只从人确认后的最终配置学习（tasks.save /
tasks.configure 成功之后）；AI 草稿、被驳回的提交、ignore 组都不写。
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence

from .bank import SYNTHETIC_COLUMNS
from .intake import _signature, mapping_for, mapping_with_hints
from .kinds import has as has_kind

LIBRARY_FILE = "library.json"
INTAKE_DIR = ".intake"
_PLACEHOLDER = re.compile(r"^列\d+$")
_SYNTHETIC = set(SYNTHETIC_COLUMNS)


def _now() -> str:
    from datetime import datetime
    return datetime.now().astimezone().isoformat(timespec="seconds")


def intake_library_root() -> Path:
    """沉淀库目录：`JOURNAL_INTAKE_LIB` > `<jobs>/.intake`。"""
    override = os.environ.get("JOURNAL_INTAKE_LIB")
    if override:
        return Path(override).expanduser()
    jobs = os.environ.get("JOURNAL_JOBS_DIR")
    base = (Path(jobs).expanduser() if jobs
            else Path(__file__).resolve().parents[1] / "_storage_jobs")
    return base / INTAKE_DIR


def _column_key(column: Any) -> str:
    """列名比较键：去空白、转小写（与 bank library 同风格）。"""
    return re.sub(r"\s+", "", str(column or "")).lower()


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


def _clean_mapping(raw: Any) -> Dict[str, str]:
    if not isinstance(raw, Mapping):
        return {}
    out: Dict[str, str] = {}
    for key, value in raw.items():
        if value is None:
            continue
        column = str(value).strip()
        if column:
            out[str(key).strip()] = column
    return out


class IntakeLibrary:
    """资料接入的映射沉淀库。写盘是读-改-写 + 原子替换（小文件、单用户串行）。"""

    def __init__(self, root: Optional[Path] = None):
        self.root = Path(root) if root else intake_library_root()
        self.path = self.root / LIBRARY_FILE

    # ── 文件 ────────────────────────────────────────────────────────────────
    def _data(self) -> Dict[str, Any]:
        data = _read(self.path)
        data.setdefault("version", 1)
        data.setdefault("signatures", {})
        data.setdefault("words", {})
        return data

    def _save(self, data: Dict[str, Any]) -> None:
        _write(self.path, data)

    @staticmethod
    def key_of(kind: str, signature: str) -> str:
        return f"{kind}\u0000{signature}"

    # ── 读 ──────────────────────────────────────────────────────────────────
    def entries(self) -> List[Dict[str, Any]]:
        """全部签名级条目（带 key），最近更新的在前。"""
        data = self._data()
        out: List[Dict[str, Any]] = []
        for key, entry in data["signatures"].items():
            if isinstance(entry, dict):
                out.append({"key": key, **entry})
        out.sort(key=lambda item: str(item.get("updated_at") or ""), reverse=True)
        return out

    def words(self) -> Dict[str, Dict[str, Any]]:
        return self._data()["words"]

    def history(self, columns: Sequence[str]) -> List[Dict[str, Any]]:
        """同一签名在库里命中过的所有条目（**跨 kind**，不自动选）。"""
        signature = _signature([str(column) for column in columns or []])
        hits = []
        for key, entry in self._data()["signatures"].items():
            if not isinstance(entry, dict):
                continue
            if str(entry.get("signature") or "") != signature:
                continue
            hits.append({
                "kind": str(entry.get("kind") or ""),
                "mapping": dict(entry.get("mapping") or {}),
                "source": str(entry.get("source") or "manual"),
                "hits": int(entry.get("hits") or 0),
                "signature": signature,
                "updated_at": str(entry.get("updated_at") or ""),
            })
        hits.sort(key=lambda item: (item["hits"], item["updated_at"]), reverse=True)
        return hits

    def stored(self, kind: str, columns: Sequence[str]) -> Optional[Dict[str, Any]]:
        signature = _signature([str(column) for column in columns or []])
        entry = self._data()["signatures"].get(self.key_of(kind, signature))
        return entry if isinstance(entry, dict) else None

    # ── 建议（预填用；不进入校验） ───────────────────────────────────────────
    def word_fill(self, kind: str, columns: Sequence[str],
                  mapping: Mapping[str, str]) -> Dict[str, str]:
        """只用库里的词票给「还缺」的字段补候选；已有字段与列都不动。"""
        bucket = self._data()["words"].get(kind) or {}
        if not isinstance(bucket, dict):
            return {}
        out = dict(mapping)
        used_columns = set(out.values())
        for column in columns:
            name = str(column)
            if name in used_columns:
                continue
            entry = bucket.get(_column_key(name)) or {}
            votes = entry.get("votes") or {}
            if not isinstance(votes, dict) or not votes:
                continue
            ranked = sorted(votes.items(), key=lambda pair: (-int(pair[1] or 0), str(pair[0])))
            for field, count in ranked:
                if int(count or 0) <= 0:
                    continue
                field = str(field)
                # 只认这个 kind 字段表里的字段；未知键直接跳过
                if field in _fields_of(kind) and field not in out:
                    out[field] = name
                    used_columns.add(name)
                    break
        return out

    def suggest(self, columns: Sequence[str], kind: str,
                required: Sequence[str] = (), *,
                account: Any = None,
                direction: Optional[Mapping[str, Any]] = None,
                party: Optional[Mapping[str, Any]] = None,
                stats: Optional[Mapping[str, Any]] = None,
                ) -> Dict[str, Any]:
        """生成建议映射：`mapping_for` + 扫描提示 → 历史签名覆盖 → 词票补缺。

        `stats` 是扫描窗口里的逐列非空计数，只参与可选列（摘要/流水号）的
        建议裁决；历史确认映射仍按签名覆盖，词票只给缺的字段补。
        返回与 `mapping_with_hints` 同形，另带 `from_history` / `source`。
        """
        clean = [str(column).strip() for column in columns or []]
        base = mapping_with_hints(
            clean, kind, required,
            account=account, direction=direction, party=party, stats=stats)
        mapping = dict(base.get("mapping") or {})
        stored = self.stored(kind, clean)
        from_history = False
        if stored:
            known = _fields_of(kind)
            allowed_cols = set(clean) | _SYNTHETIC
            applied = False
            for key, column in (stored.get("mapping") or {}).items():
                key, column = str(key), str(column)
                if key in known and column in allowed_cols:
                    mapping[key] = column
                    applied = True
            from_history = applied
        # 词票只给「映射里还没有」的字段补候选（不覆盖自动/历史结果）
        mapping = self.word_fill(kind, clean, mapping)
        used = set(mapping.values())
        # sources 只解释最终映射里仍指向合成列的字段：历史覆盖成真实列后，
        # 不能再拿旧提示说「这里来自折算/标题区」，否则 brief 和映射自相矛盾。
        sources: Dict[str, Any] = {}
        for key, info in (base.get("sources") or {}).items():
            if not isinstance(info, Mapping):
                continue
            column = str(info.get("column") or "")
            if column and mapping.get(str(key)) == column:
                sources[str(key)] = dict(info)
        return {
            "kind": base.get("kind") or kind,
            "mapping": mapping,
            "missing": [key for key in (required or ()) if not mapping.get(key)],
            "unmapped": [column for column in clean if column not in used],
            "sources": sources,
            "from_history": from_history,
            "source": "history" if from_history else "auto",
        }

    # ── 学（只在人确认后的最终配置上调用） ───────────────────────────────────
    def learn(self, groups: Iterable[Mapping[str, Any]], *,
              source: str = "manual") -> Dict[str, int]:
        """把最终配置写入库。

        只接受非 ignore、已知 kind、有列名且有映射的组。`source` 取
        `manual`（人改过 / 手配）或 `ai-confirmed`（AI 方案且人未改）。
        """
        src = "ai-confirmed" if str(source) == "ai-confirmed" else "manual"
        data = self._data()
        learned = {"signatures": 0, "words": 0}
        now = _now()
        touched_sig = False
        touched_word = False
        for raw in groups or []:
            if not isinstance(raw, Mapping):
                continue
            kind = str(raw.get("kind") or "").strip()
            if not kind or kind == "ignore" or not has_kind(kind):
                continue
            columns = [str(column) for column in (raw.get("columns") or []) if str(column)]
            mapping = _clean_mapping(raw.get("mapping"))
            if not columns or not mapping:
                continue
            signature = _signature(columns)
            key = self.key_of(kind, signature)
            entry = data["signatures"].get(key)
            if not isinstance(entry, dict):
                entry = {
                    "kind": kind,
                    "signature": signature,
                    "columns": columns,
                    "mapping": {},
                    "source": src,
                    "hits": 0,
                    "created_at": now,
                }
            entry["kind"] = kind
            entry["signature"] = signature
            entry["columns"] = columns
            entry["mapping"] = mapping
            entry["source"] = src
            entry["hits"] = int(entry.get("hits") or 0) + 1
            entry["updated_at"] = now
            data["signatures"][key] = entry
            learned["signatures"] += 1
            touched_sig = True

            # 词票：只对相对纯自动识别（mapping_for，不看库）有改动的字段
            auto = dict(mapping_for(columns, kind, ())["mapping"])
            bucket = data["words"].setdefault(kind, {})
            for field, column in mapping.items():
                if auto.get(field) == column:
                    continue
                if (not column or column in _SYNTHETIC
                        or _PLACEHOLDER.match(column)):
                    continue
                ckey = _column_key(column)
                word = bucket.get(ckey)
                if not isinstance(word, dict):
                    word = {"column": column, "votes": {}, "created_at": now}
                votes = word.setdefault("votes", {})
                votes[field] = int(votes.get(field) or 0) + 1
                word["updated_at"] = now
                bucket[ckey] = word
                learned["words"] += 1
                touched_word = True
        if touched_sig or touched_word:
            self._save(data)
        return learned

    # ── 删 ──────────────────────────────────────────────────────────────────
    def forget_header(self, value: str) -> int:
        """删一条/一组签名条目：支持完整 key、或按 signature 删同签名的全部条目。"""
        target = str(value or "").strip()
        if not target:
            return 0
        data = self._data()
        removed = 0
        if target in data["signatures"]:
            data["signatures"].pop(target, None)
            removed = 1
        else:
            keys = [key for key, entry in data["signatures"].items()
                    if isinstance(entry, dict) and str(entry.get("signature") or "") == target]
            for key in keys:
                data["signatures"].pop(key, None)
            removed = len(keys)
        if removed:
            self._save(data)
        return removed

    def forget_word(self, kind: str, column: str) -> bool:
        data = self._data()
        bucket = data["words"].get(str(kind or ""))
        if not isinstance(bucket, dict):
            return False
        ckey = _column_key(column)
        if ckey not in bucket:
            return False
        bucket.pop(ckey, None)
        if not bucket:
            data["words"].pop(str(kind), None)
        self._save(data)
        return True


def _fields_of(kind: str) -> set:
    from .bank import BANK_FIELD_BY_KEY
    from .fields import FIELD_BY_KEY
    from .kinds import reader_of
    return set(BANK_FIELD_BY_KEY if reader_of(kind) == "bank" else FIELD_BY_KEY)


__all__ = ["IntakeLibrary", "intake_library_root", "LIBRARY_FILE", "INTAKE_DIR"]
