# -*- coding: utf-8 -*-
"""功能线 Run：一条线一个 job，source 只存一份，前置自动补齐。

钉的是方案 A 的四件事：

    ① 起 cleaning 自动把 contra 放进同一个 Run，先停 contra 复核，提交后继续
    ② Run 的 source 只一份，feature 目录下不再复制 source
    ③ 同一条线、同一份输入的新功能并进已有 Run（contra 跑完后加 cleaning）
    ④ bank_merge 只拿它需要的流水，账不塞进它的输入/哈希

    .venv\\\\Scripts\\\\python.exe -X utf8 _dev\\\\tests\\\\test_run_pipeline.py
"""
from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TMP = Path(tempfile.mkdtemp(prefix="run-pipeline-"))
os.environ["JOURNAL_JOBS_DIR"] = str(TMP)
sys.path.insert(0, str(ROOT))

from jobflow import Job, Run, scan_jobs  # noqa: E402
from jobflow.run import _options_compatible  # noqa: E402

SOURCE = ROOT / "case" / "序时账1.xlsx"
fails: list[str] = []


def check(ok: bool, message: str) -> None:
    if not ok:
        fails.append(message)


def runs() -> list[Path]:
    base = TMP / ".standalone"
    return [p for p in base.iterdir() if (p / "run.json").is_file()] if base.is_dir() else []


def test_cleaning_chain() -> None:
    run = Run.create("cleaning", SOURCE)
    check(run.plan == ["contra", "cleaning"], f"计划不对：{run.plan}")
    check(len(runs()) == 1, f"一条线该只有一个 Run：{len(runs())}")

    # source 只一份；feature 目录里没有 source
    source_files = [p for p in (run.dir / "source").rglob("*") if p.is_file()]
    check(len(source_files) == 1, f"source 该只有一份：{source_files}")
    for fid in ("contra", "cleaning"):
        child = run.feature_job(fid)
        check(not (child.dir / "source").exists(),
              f"{fid} 不该再复制 source：{child.dir}")
        check(child.state["input"]["file"].startswith("../../source/"),
              f"{fid} 没指向 Run 的 source：{child.state['input']['file']}")

    # 起 cleaning 先停 contra
    run.advance()
    check(run.status == "awaiting_review", f"该停在 contra 复核：{run.status}")
    check(run.state.get("current") == "contra", f"当前阶段该是 contra：{run.state.get('current')}")
    check(run.feature_job("contra").status == "awaiting_review", "contra 没停复核")

    # 交掉 contra → 继续 cleaning
    submitted = run.submit({"stage": "review_pattern", "decisions": [], "waive": True})
    check(submitted.get("feature") == "cleaning",
          f"提交后该停在 cleaning，不该回显 contra：{submitted.get('feature')}")
    check(run.status == "awaiting_review", f"该停在 cleaning 复核：{run.status} {run.state.get('error')}")
    check(run.state.get("current") == "cleaning", f"当前阶段该是 cleaning：{run.state.get('current')}")
    check(run.feature_job("cleaning").status == "awaiting_review", "cleaning 没停复核")

    # 交掉 cleaning → 一条线完成
    run.submit({"stage": "review_bucket", "decisions": [], "waive": True})
    check(run.status == "done", f"一条线应完成：{run.status} {run.state.get('error')}")
    outputs = run.outputs()
    check("contra:result" in outputs and "cleaning:result" in outputs,
          f"多功能的产物该带 feature 前缀：{list(outputs)}")

    # 扫描时一条线一行，child 不单独占行
    rows = [row for row in scan_jobs() if row.get("kind") == "run"]
    check(len(rows) == 1, f"scan 该只有一条 Run：{rows}")
    check([f["id"] for f in rows[0]["features"]] == ["contra", "cleaning"],
          f"Run 的 features 不对：{rows[0]['features']}")
    check(Job.open(rows[0]["features"][0]["job_id"]).status == "done",
          "child job 按 id 打不开")


def test_extension_and_source_filter() -> None:
    tmp = TMP / "bank-inputs"
    tmp.mkdir()
    ledger = tmp / "账.csv"
    ledger.write_text("凭证号,制单日期,摘要,一级科目,明细科目,借方金额,贷方金额,制单人\n"
                      "记-1,2025-01-01,收款,银行存款,银行存款-建行,100,0,张三\n",
                      encoding="utf-8")
    bank = tmp / "流水.csv"
    bank.write_text("交易日期,交易方,收入金额,支出金额,摘要,流水号,账号\n"
                    "2025-01-01,甲,100,0,货款,S1,6222\n",
                    encoding="utf-8")

    # 只跑合并：账虽然传进来了，但不进 source / 不进合并的输入
    bank_mapping = {"tx_date": "交易日期", "counterparty": "交易方",
                    "income": "收入金额", "expense": "支出金额", "account": "账号"}
    ledger_mapping = {"voucher_id": "凭证号", "date": "制单日期",
                      "subject_l1": "一级科目", "subject_l2": "明细科目",
                      "debit": "借方金额", "credit": "贷方金额",
                      "summary": "摘要", "maker": "制单人"}
    run = Run.create("bank_merge", inputs={"ledger": ledger, "bank": bank},
                     options={"bank_mapping": bank_mapping})
    check(run.plan == ["bank_merge"], f"合并计划不对：{run.plan}")
    roles = [e["role"] for e in run.state["input"]["files"]]
    check(roles == ["bank"], f"合并的 source 不该带账：{roles}")
    merge = run.feature_job("bank_merge")
    check("files" not in merge.state["input"], f"合并的输入该只有流水：{merge.state['input']}")

    # 加匹配：并进同一条 Run，补账；合并 child 的输入不变。
    # bank_merge 不需要 ledger mapping，bank_match 才带；新功能新增的选项
    # 不该把同一条线拆成两个 Run。
    again = Run.create("bank_match", inputs={"ledger": ledger, "bank": bank},
                       options={"bank_mapping": bank_mapping,
                                "mapping": ledger_mapping})
    check(again.id == run.id, f"同一条线该并进已有 Run：{run.id} -> {again.id}")
    check(again.plan == ["bank_merge", "bank_match"], f"计划没扩展：{again.plan}")
    check(again.state["options"].get("mapping") == ledger_mapping,
          f"新功能的 mapping 没并进 Run：{again.state['options']}")
    roles = [e["role"] for e in again.state["input"]["files"]]
    check(sorted(roles) == ["bank", "ledger"], f"补账后 source 该有两类：{roles}")
    merge = again.feature_job("bank_merge")
    check("files" not in merge.state["input"],
          f"补账不该改合并的输入：{merge.state['input']}")
    match = again.feature_job("bank_match")
    check(len(match.state["input"].get("files") or []) == 2,
          f"匹配该有两份输入：{match.state['input']}")
    check(match.state["options"].get("mapping") == ledger_mapping,
          f"匹配没拿到账映射：{match.state['options']}")


def test_config_rev_run_compat() -> None:
    """配置版本变了：旧 Run 不能被并入/延伸；缺省按 0 兼容老工作区。"""
    check(_options_compatible({"config_rev": "1"}, {"config_rev": 1}),
          "字符串/数字同版本应兼容")
    check(_options_compatible({}, {"config_rev": "0"}),
          "缺省 config_rev 与 0 应兼容")
    check(not _options_compatible({}, {"config_rev": "1"}),
          "缺省 config_rev 与 1 不该兼容")
    check(not _options_compatible({"config_rev": "1"}, {"config_rev": "2"}),
          "不同 config_rev 不该兼容")
    check("config_rev" not in Job._HASH_IGNORED_OPTIONS,
          "config_rev 不该进 _HASH_IGNORED_OPTIONS（阶段哈希要随配置变化）")

    tmp = TMP / "config-rev"
    tmp.mkdir()
    bank = tmp / "流水.csv"
    bank.write_text("交易日期,交易方,收入金额,支出金额,摘要,流水号,账号\n"
                    "2025-01-01,甲,100,0,货款,S1,6222\n", encoding="utf-8")
    ledger = tmp / "账.csv"
    ledger.write_text("凭证号,制单日期,摘要,一级科目,明细科目,借方金额,贷方金额,制单人\n"
                      "记-1,2025-01-01,收款,银行存款,银行存款-建行,100,0,张三\n",
                      encoding="utf-8")
    mapping = {"tx_date": "交易日期", "counterparty": "交易方",
               "income": "收入金额", "expense": "支出金额", "account": "账号"}
    first = Run.create("bank_merge", inputs={"bank": bank},
                       options={"bank_mapping": mapping, "config_rev": "1"})
    same = Run.create("bank_match", inputs={"ledger": ledger, "bank": bank},
                      options={"bank_mapping": mapping, "mapping": mapping,
                               "config_rev": "1"})
    check(same.id == first.id, "同 config_rev 的新功能应并进已有 Run")
    newer = Run.create("bank_match", inputs={"ledger": ledger, "bank": bank},
                       options={"bank_mapping": mapping, "mapping": mapping,
                                "config_rev": "2"})
    check(newer.id != first.id, "config_rev 变了不该并进旧 Run")
    check(newer.plan == ["bank_merge", "bank_match"],
          f"新 config_rev 应新建完整 Run：{newer.plan}")


def main() -> int:
    try:
        test_cleaning_chain()
        test_extension_and_source_filter()
        test_config_rev_run_compat()
    except Exception as exc:  # noqa: BLE001
        import traceback
        traceback.print_exc()
        fails.append(f"{type(exc).__name__}: {exc}")
    if fails:
        print("❌ " + "；".join(fails))
        return 1
    print("✅ 功能线 Run：前置自动补齐 / source 一份 / 加分支 / 按 needs 裁输入")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        shutil.rmtree(TMP, ignore_errors=True)
