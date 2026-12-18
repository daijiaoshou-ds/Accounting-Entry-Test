# -*- coding: utf-8 -*-
"""把 _dev/tests/ 里的测试按顺序跑一遍。

**为什么有 runner**：测试之间有代价差，改一处不必跑全套。

    1. test_layering.py       分层：运行时不 import tools、功能之间不互相 import —— 秒级
       test_open_fast.py      打开工作台快路径：jobflow/classify 懒加载、journal env 不碰 torch —— 秒级
       test_feature_contract.py 功能契约：needs/fields/upstream 齐全且与门槛一致 —— 2 秒
    2. test_journal_io.py     数据层契约（列名识别 / 视图 / 折算 / 落盘）—— 秒级
        test_bank_library.py  银行流水全局库（表头映射 / 词票 / 账号台账）—— 秒级
    3. test_jobflow.py        编排层（状态机 / 决策 / 哈希短路 / 弃权）  —— 秒级
    4. test_task_option.py    任务的归属标记不进阶段哈希              —— 秒级
       test_job_layout.py      工作区 job / standalone job 的目录层级 —— 秒级
    5. test_prepared.py       配账解析一次 / 空科目 / 中止 / AI 阶段失败 —— 秒级
    6. test_cashflow_core.py  现金流判定 30 场景 + 映射表不变量      —— 秒级
    7. test_contra.py         对方科目分析：候选筛选 + 决策翻译 + 真账导出一轮 —— 十几秒
    8. test_entry_test.py     会计分录测试 2.0：口径 + 四层检验 + 白名单 + 报告 —— 七秒
    9. test_review_paging.py  复核交互：分页只读 / note 校验 / 任务号解析      —— 几秒
   10. test_bank_matcher_core.py 匹配算法六阶段 + 公司名相似度              —— 秒级
        test_bank_amount_alignment.py 原币对齐 / 分群对方分析 / 引擎口径      —— 秒级
        test_bank_match.py     银行流水匹配：双文件 / 账户配对 / 复核 / 导出     —— 几秒
   11. test_review_verdict.py 复核分账：改判 vs 确认 vs 弃权 vs 未复核        —— 秒级
   12. test_nn_progress.py    模型识别的分批进度回调（要加载模型）           —— 二十秒

    改了分层/挪了目录 → 跑 1；改了 journal_io → 跑 2；改了 jobflow → 跑 3；
    改了任务的归属/配账 → 跑 4、5；改了现金流映射/判定 → 跑 6；
    改了对方科目分析 → 跑 7；改了分录测试 → 跑 8；改了银行流水核对算法 → 跑 10。
    插件那半边的链路另有 JS 测试：`node _dev/tests/test_bank_plugin.mjs`、
    `node _dev/tests/test_bank_sheets.mjs`（多文件多 sheet 的逐张确认）、
    `node _dev/tests/test_format_next.mjs` 与 `node _dev/tests/test_preview_cap.mjs`
    （不进这个 runner，需要 node）。上传中转的生命周期（保存/清空/删工作区/超时兜底）
    在 `node _dev/tests/test_upload_cleanup.mjs`，改了 `src/http.js` 的上传或
    `tasks.remove` 就顺手跑一下。
    功能清单缓存（并发合并 / 内存与本地命中 / 源码和资产指纹失效）在
    `node _dev/tests/test_open_fast.mjs`。
    环境管理（组件清单 / 真实占用 / 依赖阻断 / 托管边界 / pip 卸载与目录清理）在
    `node _dev/tests/test_env_manage.mjs`。
    （接口层的 test_flow_api 与真 HTTP 的 e2e_flow_http 依赖旧 api/，已随旧界面归档。）

用法：
    ..\\.venv\\Scripts\\python.exe -X utf8 _dev\\tests\\run_all.py
    ..\\.venv\\Scripts\\python.exe -X utf8 _dev\\tests\\run_all.py --quick
    ..\\.venv\\Scripts\\python.exe -X utf8 _dev\\tests\\run_all.py test_journal_io.py
"""
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
PY = ROOT / ".venv" / "Scripts" / "python.exe"

# --quick 要跳过的慢测试；旧的真 HTTP 端到端已归档，暂时没有
SLOW = set()

ORDER = [
    # 分层规则（运行时不 import tools、功能之间不互相 import）—— 秒级
    "test_layering.py",
    # 打开工作台第一屏的快路径：只问布局不加载 torch，模块属性按需加载 —— 秒级
    "test_open_fast.py",
    # 功能契约：每个功能都声明了要什么资料/字段/依赖，门槛是声明并出来的 —— 2 秒
    "test_feature_contract.py",
    "test_journal_io.py",
    "test_intake.py",
    "test_verify.py",
    "test_intake_library.py",
    "test_intake_complex.py",
    # 银行流水全局库：表头签名映射 / 词级别名 / 账号台账 —— 秒级
    "test_bank_library.py",
    "test_jobflow.py",
    # 任务的归属标记（--option task=…）不该影响阶段哈希 —— 秒级
    "test_task_option.py",
    # 运行目录：工作区 job 在 .tasks/<task>/jobs，无工作区在 .standalone
    "test_job_layout.py",
    # 功能线 Run：一条线一个 job / 前置自动补齐 / 共享 source / 按 needs 裁输入
    "test_run_pipeline.py",
    # 配账解析一次 + 功能只载入 / 空科目不崩 / 中止 / AI 阶段失败 —— 秒级
    "test_prepared.py",
    "test_prepare_plan.py",
    # 复核粒度：一条待办 = 一组业务等价的凭证，交一条整组生效 —— 秒级
    "test_group_review.py",
    "test_cashflow_core.py",
    # 对方科目分析：逻辑 + 真账跑一轮（读表 2s、穷举 4s、导出 7s）
    "test_contra.py",
    # 会计分录测试：逻辑 + 真账跑一轮（打分 2s、导出 2.5s）
    "test_entry_test.py",
    # 银行流水匹配：双文件任务 / 账户配对 / 复核节点 / 导出 —— 秒级
    "test_bank_matcher_core.py",
    # 原币对齐：单列/双列原币、本币回退、分群对方科目、来源标记 —— 秒级
    "test_bank_amount_alignment.py",
    "test_bank_match.py",
    # 复核交互：分页只读、note 校验、任务号解析 —— 合成任务，不跑模型
    "test_review_paging.py",
    # 复核分账：改判/确认/弃权/未复核 —— 纯函数
    "test_review_verdict.py",
    # 模型识别的分批进度回调（要加载模型，二十秒）
    "test_nn_progress.py",
]


def main(argv) -> int:
    quick = "--quick" in argv
    picks = [a for a in argv if a.endswith(".py")]
    todo = picks or [t for t in ORDER if not (quick and t in SLOW)]

    failed = []
    for name in todo:
        path = HERE / name
        if not path.exists():
            print(f"⚠️  找不到 {name}")
            failed.append(name)
            continue
        print(f"\n{'=' * 70}\n▶ {name}\n{'=' * 70}")
        code = subprocess.call([str(PY), "-X", "utf8", str(path)], cwd=str(ROOT))
        if code != 0:
            failed.append(name)

    print(f"\n{'=' * 70}")
    if failed:
        print(f"❌ 失败 {len(failed)} 个：{'、'.join(failed)}")
        return 1
    print(f"✅ 全部通过（{len(todo)} 个文件）")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
