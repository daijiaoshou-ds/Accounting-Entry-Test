# -*- coding: utf-8 -*-
"""对方科目分析（features/contra）自测。

两段：

    A. 纯逻辑（秒级）—— 哪些模式该问人、决策怎么翻译成引擎要的 `"<p>-<rank>"`、
       方案序号越界怎么办、产物里"没定案"的行怎么数
    B. 端到端（真账，约 15s）—— 建任务 → 停在复核位 → 交结论 → 导出，
       并把导出的表读回来看列和行数

为什么 B 一定要跑真账：`finalize_report` 是引擎内部一整套遍历，任何一处 mapping
对不上（日期/摘要/明细科目）都只在真数据上炸。

用法：
    .venv\\Scripts\\python.exe -X utf8 _dev\\tests\\test_contra.py
"""
import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import pandas as pd  # noqa: E402

import features  # noqa: E402
from features.contra import engine  # noqa: E402
from jobflow import Job  # noqa: E402

fails = []


def check(cond, msg):
    if not cond:
        fails.append(msg)


# ============================================================================
# A. 纯逻辑
# ============================================================================

def pattern(key, count, scores, name=None):
    return {
        "key": key, "name": name or f"组合{key}", "count": count,
        "voucher": "记-0001", "summary": "", "entries": [],
        "options": [{"rank": i + 1, "score": s, "pairs": []} for i, s in enumerate(scores)],
        "solutions": len(scores),
        "timeout": False,
        "gap": round(scores[0] - scores[1], 2) if len(scores) > 1 else None,
    }


# 只有一个方案 → 没什么可选的
check(not engine.needs_review(pattern("a", 5, [90])), "单方案的模式不该问人")
# 两个方案但分数差很远、只出现一次 → 不值得问
check(not engine.needs_review(pattern("b", 1, [98, 85])), "只出现一次且差距大的不该问")
# 分数并列 → 算法分不出来，必须问
check(engine.needs_review(pattern("c", 1, [98, 98])), "并列的模式要问")
# 出现多次 → 选错一次错一批，要问
check(engine.needs_review(pattern("d", 3, [98, 85])), "高频模式要问")

pats = [pattern("one", 1, [98]), pattern("tie", 1, [98, 98]),
        pattern("hot", 5, [98, 85]), pattern("big", 9, [98, 98])]
picked = [p["key"] for p in engine.candidates(pats)]
check(picked[:2] == ["big", "hot"], f"排序应按影响面：先高频后低频，实际 {picked}")
check("one" not in picked, "单方案的模式不该进候选")
check(set(picked) == {"big", "hot", "tie"}, f"候选集合不对：{picked}")

check(engine._selection(2) == "0-2", "决策序号要翻成引擎认的 '<任意>-<rank>'")
check(engine._selection(1) == "0-1", "第 1 案")


class StubProcessor:
    """只记下 finalize 收到了什么，不真算。"""

    def __init__(self, df):
        self.seen = None
        self._df = df

    def finalize_report(self, kb, log, user_selections=None, custom_solutions=None):
        self.seen = user_selections
        return self._df


df_stub = pd.DataFrame({"对方科目-一级": ["应付账款", "需人工分析(无解)", "无效分录"]})
stub = StubProcessor(df_stub)
df, info = engine.finalize(stub, [pattern("p1", 2, [98, 98]), pattern("p2", 1, [90])],
                           {"p1": "2", "p2": "9", "nope": "1"})
check(stub.seen == {"组合p1": "0-2", "组合p2": "0-1"},
      f"决策翻译不对：{stub.seen}")
check(info["applied"] == 2, f"applied 应为 2，实际 {info['applied']}")
check(info["ignored"] == ["nope"], f"对不上模式的 key 要记进 ignored：{info['ignored']}")
check(len(info["clamped"]) == 1 and "只有" in info["clamped"][0],
      f"越界的序号要记进 clamped：{info['clamped']}")
check(info["unresolved_rows"] == 2,
      f"没定案的行数不对（需人工分析 + 无效分录 = 2）：{info['unresolved_rows']}")


# ── A2. 一级科目上的 1vN：月末汇总凭证不该被判"无解" ──
# 「材料入库」6 个原材料 × 43 个供应商暂估款，节点级穷举必超时，但一级上就是
# 「多借一贷」——对方科目是应付账款，凭证里并没有写谁配谁。
from features.contra.core import ContraProcessor, L1_PROBE_TIMEOUT, l1_classification  # noqa: E402


def node(subj, side, amt=1.0):
    return {"subject": subj, "original_side": side, "original_amount": amt,
            "normalized_side": side, "normalized_amount": amt}


nm_1vn = {"d0": node("原材料-电子料", "debit"), "d1": node("原材料-五金件", "debit"),
          "d2": node("库存商品-其他", "debit")}
nm_1vn.update({f"c{i}": node(f"应付账款-供应商{i}", "credit") for i in range(5)})
cls = l1_classification(nm_1vn)
check(cls is not None and cls["type"] == "1vN" and cls["single_subj"] == "应付账款",
      f"2 个一级借 × 1 个一级贷（5 个供应商明细），应认成 1vN(应付账款)：{cls}")

nm_nvm = {"d0": node("原材料-A", "debit"), "d1": node("库存商品-A", "debit"),
          "c0": node("应付账款-A", "credit"), "c1": node("银行存款-工行", "credit")}
check(l1_classification(nm_nvm) is None, "一级上也是 NvM 的，不该走一级回退")


class StubSolver:
    """只回报"算没算出来、超没超时"，并记下给它的预算。"""

    def __init__(self, solutions, timed_out):
        self.result = (solutions, timed_out)
        self.budget = None

    def calculate_combinations(self, *args, **kwargs):
        self.budget = kwargs.get("timeout")
        return self.result


def make_proc():
    proc = ContraProcessor()
    proc.mapping = {"date": "日期", "voucher_id": "凭证", "summary": "摘要",
                    "subject": "科目", "detail_subject": "明细",
                    "debit": "借方", "credit": "贷方"}
    return proc


COLS = ["日期", "凭证", "摘要", "科目", "明细", "借方", "贷方"]


def frame(rows, uid):
    group = pd.DataFrame(rows, columns=COLS)
    group["_uid"] = uid
    group["_calc_debit"] = group["借方"]
    group["_calc_credit"] = group["贷方"]
    group["_calc_subj"] = group["科目"] + "-" + group["明细"]
    return group


# 月末「材料入库」：一级上是 2 借（原材料/库存商品）× 1 贷（应付账款）
BIG = frame([
    ["D", "记-1", "材料入库", "原材料", "电子料", 10.0, 0.0],
    ["D", "记-1", "材料入库", "原材料", "五金件", 20.0, 0.0],
    ["D", "记-1", "材料入库", "库存商品", "其他", 5.0, 0.0],
    ["D", "记-1", "材料入库", "应付账款", "供应商A", 0.0, 15.0],
    ["D", "记-1", "材料入库", "应付账款", "供应商B", 0.0, 20.0],
], "u2")
DATA_1VN = {"debit_nodes": {"d0": 10.0, "d1": 20.0, "d2": 5.0},
            "credit_nodes": {"c0": 15.0, "c1": 20.0},
            "node_map": nm_1vn, "pattern_name": "材料入库"}

# 一级上也是 NvM（2 借 × 2 贷）：没算出来就只能标没定案
NVM = frame([
    ["D", "记-2", "还款", "原材料", "A", 10.0, 0.0],
    ["D", "记-2", "还款", "库存商品", "A", 5.0, 0.0],
    ["D", "记-2", "还款", "应付账款", "A", 0.0, 6.0],
    ["D", "记-2", "还款", "银行存款", "工行", 0.0, 9.0],
], "u3")
DATA_NVM = {"debit_nodes": {"d0": 10.0, "d1": 5.0},
            "credit_nodes": {"c0": 6.0, "c1": 9.0},
            "node_map": nm_nvm, "pattern_name": "还款"}

# 超时也要给一级答案，而不是标"需人工分析(无解)"
proc = make_proc()
solver = StubSolver([], True)
out_rows = []
proc._run_exhaustive(DATA_1VN, out_rows, BIG, COLS, None, solver, "材料入库", nm_1vn)
check(solver.budget == L1_PROBE_TIMEOUT,
      f"一级 1vN 的凭证不该耗满 5 秒，实际预算 {solver.budget}")
check(proc.l1_fallbacks == 1, f"一级回退没计数：{proc.l1_fallbacks}")
debit_rows = [r for r in out_rows if r["科目"] != "应付账款"]
check(debit_rows and all(r["对方科目"] == "应付账款" for r in debit_rows),
      f"借方行的对方科目应是应付账款：{[r['对方科目'] for r in debit_rows]}")
virtual = [r for r in out_rows if r["科目"] == "应付账款"]
check(virtual and all(r["对方科目"] in ("原材料", "库存商品") for r in virtual),
      f"应付账款的对方科目应是一级科目：{[r['对方科目'] for r in virtual]}")

# 一级上也是 NvM、又真算不出来 → 才允许说没定案；而且要分清超时和真无解
for timed_out, want in ((True, "需人工分析(超时)"), (False, "需人工分析(无解)")):
    proc = make_proc()
    rows = []
    proc._run_exhaustive(DATA_NVM, rows, NVM, COLS, None, StubSolver([], timed_out),
                         "还款", nm_nvm)
    mark = {r["对方科目"] for r in rows}
    check(mark == {want}, f"超时={timed_out} 时应标「{want}」，实际 {mark}")

# analyze 已经判过没解的模式，导出时不该再耗一次 5 秒
proc = make_proc()
proc.known_unresolvable.add("还款")
solver = StubSolver([], False)
rows = []
proc._run_exhaustive(DATA_NVM, rows, NVM, COLS, None, solver, "还款", nm_nvm)
check(solver.budget is None, "已知无解的模式在导出阶段又跑了一遍穷举")
check({r["对方科目"] for r in rows} == {"需人工分析(超时)"},
      "已知无解的模式应直接给出标记，不再重算")


# ── A3. 明细太宽 → 拓扑退回一级科目（不是靠"一级正好是 1vN"这个特例）──
from features.contra.core import DETAIL_NODE_LIMIT  # noqa: E402
from features.contra.memory_web import KnowledgeBase  # noqa: E402

# 3 个原材料类 × 9 个供应商：明细最大 9 个节点 > 阈值，一级上是 2 借 × 1 贷
_debit_rows = [
    ["D", "记-9", "材料入库", "原材料", "电子料", 2962484.53, 0.0],
    ["D", "记-9", "材料入库", "原材料", "五金件", 135194.69, 0.0],
    ["D", "记-9", "材料入库", "库存商品", "其他", 2358.41, 0.0],
]
_total = round(sum(r[5] for r in _debit_rows), 2)
_per = round(_total / 9, 2)
_credit_rows = [["D", "记-9", "材料入库", "应付账款", f"供应商{i}", 0.0, _per] for i in range(8)]
_credit_rows.append(["D", "记-9", "材料入库", "应付账款", "供应商8", 0.0,
                     round(_total - _per * 8, 2)])

WIDE = pd.concat([frame(_debit_rows, "w9"), frame(_credit_rows, "w9")], ignore_index=True)
# 3 借 × 3 贷：明细没超阈值，不该退回一级
NARROW = frame([
    ["D", "记-8", "转账", "原材料", "A", 1.0, 0.0],
    ["D", "记-8", "转账", "库存商品", "A", 2.0, 0.0],
    ["D", "记-8", "转账", "管理费用", "B", 3.0, 0.0],
    ["D", "记-8", "转账", "应付账款", "A", 0.0, 1.0],
    ["D", "记-8", "转账", "银行存款", "A", 0.0, 2.0],
    ["D", "记-8", "转账", "其他应收款", "A", 0.0, 3.0],
], "n8")

proc = make_proc()
proc.df = pd.concat([WIDE, NARROW], ignore_index=True)
proc.process_all()
check("w9" in proc.l1_collapsed, "9 个明细节点的凭证没退回一级")
check("n8" not in proc.l1_collapsed, f"3×3 的凭证不该退回一级（阈值 {DETAIL_NODE_LIMIT}）")
check(proc.simple_vouchers.get("w9", {}).get("type") == "1vN",
      "退回一级之后 2 借 × 1 贷 应走简单分录，实际 %s" % proc.simple_vouchers.get("w9"))

out, applied = engine.finalize(proc, [], {})
wide = out[out["凭证"] == "记-9"]
check(len(wide) > 0, "宽凭证没有产出任何行")
debit_part = wide[wide["科目"] != "应付账款"]
check(len(debit_part) == 3 and (debit_part["对方科目-一级"] == "应付账款").all(),
      f"退回一级后借方行应填应付账款：{debit_part['对方科目-一级'].tolist()}")
check((wide["对方科目-一级"].astype(str).str.len() > 0).all(),
      "退回一级的凭证有行没填对方科目")
narrow = out[out["凭证"] == "记-8"]
check((narrow["对方科目-一级"].astype(str).str.len() > 0).all(),
      "没超阈值的凭证不该因此丢对方科目")
check(int(applied["l1_collapsed"]) == 1, f"退回一级的凭证数不对：{applied['l1_collapsed']}")


# ── A4. 无锁趟的止损线 ──
# 双轨穷举先跑完美锁趟、再跑无锁趟。无锁趟在宽模式上会烧满预算却 0 解
# （序时账1 的 2 个十节点模式），所以它跑完 1/4 预算还没出解就收工。
# 这条只在「完美锁趟已经出满解」时才交给无锁趟用，别的情况下不启用。
import time  # noqa: E402
from features.contra.algorithm import ExhaustiveSolver  # noqa: E402

# ① 已经解得出来的样例：止损参数不该改变结果
_ok = ExhaustiveSolver._core_solve(
    {"A": 100.0}, {"X": 60.0, "Y": 40.0}, 200, 0.5, time.time(),
    use_perfect_lock=False, node_map={})
_ok_abort = ExhaustiveSolver._core_solve(
    {"A": 100.0}, {"X": 60.0, "Y": 40.0}, 200, 0.5, time.time(),
    use_perfect_lock=False, node_map={}, abort_if_empty_after=0.25)
check(bool(_ok[0]) and _ok[0] == _ok_abort[0], "止损把本来解得出来的解也吃掉了")

# ② 止损线生效：0 解时到点就返回，不再把整个预算耗完
_wide_buckets = {f"b{i}": 83.0 + i for i in range(12)}
_wide_drivers = {f"d{i}": 1000.0 for i in range(4)}
_t0 = time.time()
_stop, _stop_to = ExhaustiveSolver._core_solve(
    _wide_drivers, _wide_buckets, 200, 2.0, _t0, use_perfect_lock=False,
    node_map={}, abort_if_empty_after=0.1)
_elapsed = time.time() - _t0
check(not _stop, "止损伤例本该 0 解")
check(_stop_to, "止损之后仍然要标成超时（候选不全）")
check(_elapsed < 1.5, f"止损没生效：跑了 {_elapsed:.2f}s（预算 2.0s，止损线 0.2s）")


# ── A5. 跨阶段复用：analyze 存下的结论，export 能原样装回来 ──
# 存的是处理器内存状态（df + 分类 + SS 归一化 + 拓扑缓存）。装回来的必须一模一样，
# 否则导出会悄悄少列或错配；指纹对不上（换过账、改过代码）必须拒绝，退回重算。
class _Schema:
    def __init__(self, m):
        self._m = m

    def legacy(self):
        return dict(self._m)


class _Journal:
    def __init__(self, raw, legacy):
        self.raw = raw
        self.schema = _Schema(legacy)


_LEGACY = {"date": "日期", "voucher_no": "凭证", "subject": "科目", "debit": "借方",
           "credit": "贷方", "summary": "摘要", "subject_name": "明细"}

_state_dir = Path(tempfile.mkdtemp())
_state_file = _state_dir / engine.STATE_FILE
_journal = _Journal(proc.df.copy(), _LEGACY)
engine.save_state(proc, _state_file)
check(_state_file.is_file(), "analyze 没把状态落盘")

restored = engine.load_state(_journal, _state_file)
check(restored is not None, "状态装不回来")
if restored is not None:
    check(restored.simple_vouchers == proc.simple_vouchers, "装回来的简单分录分类不一致")
    check(restored.pattern_cache == proc.pattern_cache, "装回来的拓扑缓存不一致")
    check(restored.meta_cache == proc.meta_cache, "装回来的 meta_cache 不一致（虚拟行会少日期/凭证号）")
    check(restored.df.equals(proc.df), "装回来的账表不一致")
    check(restored.mapping == proc.mapping, "装回来的字段映射不一致")
    # 同一份状态，导出结果必须逐行相同
    out_a, applied_a = engine.finalize(proc, [], {})
    out_b, applied_b = engine.finalize(restored, [], {})
    rows_a = out_a.astype(str).apply(lambda r: "|".join(r), axis=1).tolist()
    rows_b = out_b.astype(str).apply(lambda r: "|".join(r), axis=1).tolist()
    check(sorted(rows_a) == sorted(rows_b), "装回来的处理器导出的行不一样")
    check(applied_a == applied_b, "装回来的处理器导出的统计不一样")

check(engine.load_state(_journal, _state_dir / "没有这个文件.pkl") is None,
      "产物不在时应当返回 None（调用方重算），不能抛错")
check(engine.load_state(_Journal(proc.df.head(3).copy(), _LEGACY), _state_file) is None,
      "账的行数变了，旧结论就不该再用")


# ============================================================================
# B. 端到端（真账）
# ============================================================================

BOOK = ROOT / "case" / "序时账1.xlsx"
if not BOOK.is_file():
    fails.append(f"测试账不存在：{BOOK}")
else:
    tmp = Path(tempfile.mkdtemp(prefix="contra_test_"))
    job = Job.create("contra", BOOK, root=tmp / "jobs")

    out = job.advance(lambda msg: None)
    check(out.get("status") == "awaiting_review",
          f"应停在复核位，实际 {out.get('status')}（{job.state.get('error')}）")
    check(out.get("stage") == "review_pattern", f"停的阶段不对：{out.get('stage')}")

    req = json.loads((job.dir / "reviews" / "review_pattern.request.json")
                     .read_text(encoding="utf-8"))
    items = req.get("items") or []
    check(len(items) > 0, "复核请求里没有待办")
    check(req.get("value_enum") == ["1", "2", "3"],
          f"value_enum 应为 1/2/3：{req.get('value_enum')}")
    check(req.get("truncated") is True, "候选 91 个、只问 25 个，应当标 truncated")

    first = items[0]
    for field in ("为什么要看", "分录", "候选方案"):
        check(field in first, f"待办缺字段「{field}」")
    check(len(first.get("候选方案") or []) >= 2, "第一条待办应该给不止一个方案")

    # 交一条改判 + 一条保持默认，剩下的弃权
    decisions = [{"key": first["key"], "value": "2", "note": "测试：换第 2 案"}]
    if len(items) > 1:
        decisions.append({"key": items[1]["key"], "value": "1", "note": "测试：保持第 1 案"})
    job.submit({"schema_version": 1, "stage": "review_pattern", "decisions": decisions},
               lambda msg: None)

    # 还有没问过的模式 → 会再停一次；弃权把这段走完
    if job.status == "awaiting_review":
        job.submit({"schema_version": 1, "stage": "review_pattern",
                    "decisions": [], "waive": True}, lambda msg: None)

    check(job.status == "done", f"最终应 done，实际 {job.status}（{job.state.get('error')}）")

    facts = job.stage_facts("export")
    check(facts.get("decisions_applied") == len(decisions),
          f"应用的结论数不对：{facts.get('decisions_applied')} != {len(decisions)}")
    check(facts.get("unresolved_rows") == 0,
          f"不该有没定案的行：{facts.get('unresolved_rows')}")
    check(isinstance(facts.get("summary"), list) and facts["summary"],
          "结果摘要（summary）缺失，报告与页面会没东西可显示")

    files = list((job.dir / "out" / "export").glob("*.xlsx"))
    check(len(files) == 1, f"导出文件数不对：{files}")
    if files:
        df = pd.read_excel(files[0])
        original = pd.read_excel(BOOK)
        check(len(df) > 0, "导出表是空的")
        check(abs(len(df) - len(original)) < len(original) * 0.02,
              f"导出行数 {len(df)} 与原表 {len(original)} 差得太多")
        for col in ("对方科目-一级", "对方科目-二级"):
            check(col in df.columns, f"导出表缺列「{col}」")
        # 1v1 的凭证：两个方向都该有对方科目
        first_voucher = df[df["凭证编号"].astype(str) == str(df["凭证编号"].iloc[0])]
        check(first_voucher["对方科目-一级"].astype(str).str.len().gt(0).all(),
              "第一张凭证有行没填对方科目")

    # 下游（清洗）读的那份行表必须也落了盘：xlsx 是给人看的，parquet 是给程序读的
    rows_file = job.dir / "out" / "export" / "contra_rows.parquet"
    check(rows_file.exists(), "没有给下游留 contra_rows.parquet（清洗接不上这一棒）")
    if rows_file.exists():
        rows = pd.read_parquet(rows_file)
        check("对方科目-一级" in rows.columns and len(rows) > 0, "行表缺对方科目列或为空")


# ============================================================================
if fails:
    print(f"FAIL {len(fails)}")
    for msg in fails:
        print("  ✗", msg)
    sys.exit(1)
print("PASS 对方科目分析：逻辑 12 项 + 止损线 + 跨阶段复用 + 下游行表原样保留 + 端到端 1 轮")
