# -*- coding: utf-8 -*-
"""打开工作台第一屏的快路径：只问环境/布局时不该把 torch 拉起来。

钉三件事：

    ① `import jobflow`、`from jobflow import config`、`from jobflow.feature import Feature`
       只是配置/类型，不该连带 pandas（`jobflow.stage` 的 pandas 改为 `Ctx.load` 里才导入）；
    ② `core.classify` 的配置子模块可单独导入，包初始化不再 eager 加载 pipeline/classifier/torch；
    ③ `journal env` 走这条轻量链，输出的路径仍来自原配置文件、功能清单完整，但 torch 没被导入。

    .venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_open_fast.py
"""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PY = sys.executable


def check(code: str, label: str) -> bool:
    result = subprocess.run(
        [PY, "-X", "utf8", "-c", code],
        cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8",
        timeout=60,
    )
    if result.returncode == 0:
        return True
    print(f"  ✗ {label}")
    print((result.stderr or result.stdout or "").strip()[-1200:])
    return False


def main() -> int:
    results = []
    results.append(check(
        """
import sys
import jobflow
assert 'torch' not in sys.modules, 'import jobflow 拉起了 torch'
assert 'pandas' not in sys.modules, 'import jobflow 拉起了 pandas'

from jobflow import config
from jobflow.feature import Feature
from jobflow.stage import Stage
assert config.REPO_ROOT.is_dir()
assert 'torch' not in sys.modules, 'jobflow 的配置/类型导入拉起了 torch'
assert 'pandas' not in sys.modules, 'jobflow.feature / stage 导入拉起了 pandas'

from jobflow import Job, Run, scan_jobs
assert Job.__name__ == 'Job' and Run.__name__ == 'Run' and callable(scan_jobs)
""",
        "jobflow 懒加载：配置/类型导入不加载 pandas/torch，原有导出仍可用",
    ))
    results.append(check(
        """
import sys
from core.classify.config import (
    BUCKET_REGISTRY, NN_MODEL_CACHE_DIR, get_nn_storage_dir,
)
from core.classify.bucket_registry_v10 import taxonomy_path
assert taxonomy_path().is_file()
assert get_nn_storage_dir().name == '_storage'
assert BUCKET_REGISTRY
assert 'torch' not in sys.modules, '只导入 classify.config 就拉起了 torch'
assert 'transformers' not in sys.modules
assert 'pandas' not in sys.modules

import core.classify
assert core.classify.pipeline.__name__ == 'core.classify.pipeline'   # 包级属性仍可用
""",
        "core.classify 懒加载：配置可单独导入，包级属性仍可用",
    ))
    results.append(check(
        """
import contextlib, io, json, sys
from pathlib import Path
from jobflow.cli import main
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    rc = main(['env'])
assert rc == 0
text = buf.getvalue().strip()
assert text.startswith('RESULT '), text[:120]
payload = json.loads(text[len('RESULT '):])
assert payload['ok']
assert Path(payload['repo']).is_dir() and Path(payload['jobs_dir']).name == '_storage_jobs'
assert Path(payload['taxonomy']).is_file()
assert Path(payload['model_dir']).is_dir()
assert payload['features'] and payload['python_version']
assert Path(payload['repo'], 'features', 'contra', 'review-guide.md').exists() or payload['review_guides']
assert 'torch' not in sys.modules, 'journal env 不该导入 torch'
assert 'transformers' not in sys.modules
""",
        "journal env：输出完整路径与功能清单，但不加载 torch/transformers",
    ))
    for ok, label in zip(results, [
        "jobflow 懒加载", "core.classify 懒加载", "journal env 轻量命令",
    ]):
        if ok:
            print(f"  ✓ {label}")
    print(f"\n通过 {sum(results)} 项，失败 {len(results) - sum(results)} 项")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
