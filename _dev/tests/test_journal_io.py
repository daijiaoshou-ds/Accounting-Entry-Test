# -*- coding: utf-8 -*-
"""journal_io 自测：列名识别 / 视图 / 折算 / 落盘策略。

这是**数据层的契约**：# 全项目只有这一份列名表，它错一次，四个功能一起错。
所以这里钉的是"识别结果"，不是"实现方式"。

用法：
    .venv\Scripts\python.exe -X utf8 _dev\tests\test_journal_io.py
"""
import sys
import tempfile
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import journal_io as J  # noqa: E402
from journal_io import FIELDS, detect  # noqa: E402

CASE = ROOT / "case" / "序时账1.xlsx"
fails = []


def check(cond, msg):
    if not cond:
        fails.append(msg)


# ============================================================================
# ① 列名识别：五种真实表结构
# ============================================================================
def check_detect():
    print("\n=== 列名识别 ===")
    cases = {
        # 标准：一级科目 + 明细分开
        "standard": (["凭证编号", "摘要", "一级科目", "科目名称", "借方金额", "贷方金额"],
                     {"voucher_id": "凭证编号", "subject_l1": "一级科目",
                      "subject_l2": "科目名称", "debit": "借方金额",
                      "credit": "贷方金额", "summary": "摘要"}),
        # 只有「科目」两字：必须认成一级科目（精确匹配，不被"科目编码"抢）
        "only_subject": (["凭证号", "摘要", "科目", "借方金额", "贷方金额"],
                         {"subject_l1": "科目"}),
        # 只有「会计科目名称」：**不能**被认成一级科目（否则整本账都是二级名）
        "only_l2": (["凭证号", "摘要", "会计科目名称", "借方金额", "贷方金额"],
                    {"subject_l2": "会计科目名称"}),
        # 科目 + 科目编码：各归各
        "with_code": (["凭证号", "科目编码", "科目", "借方金额", "贷方金额"],
                      {"subject_l1": "科目", "subject_code": "科目编码"}),
        # 单列金额 + 借贷方向
        "amount_flag": (["凭证号", "一级科目", "金额", "借贷方向"],
                        {"amount": "金额", "dc_flag": "借贷方向"}),
        # 「借」「贷」两个单字列
        "short_cols": (["日期", "凭证号", "科目", "借", "贷"],
                       {"debit": "借", "credit": "贷", "date": "日期"}),
        # 单列原币：与「借方金额 / 贷方金额」并存，本币借/贷不被抢
        "single_orig": (["凭证编号", "一级科目", "借方金额", "贷方金额",
                         "币种", "原币金额"],
                        {"debit": "借方金额", "credit": "贷方金额",
                         "currency": "币种", "amount_orig": "原币金额"}),
        # 双列原币：各种明确写法分别归原币借/贷，不污染本币借/贷、单列原币或金额
        "dual_orig_a": (["凭证编号", "一级科目", "借方金额", "贷方金额",
                         "原币借方", "原币贷方"],
                        {"debit": "借方金额", "credit": "贷方金额",
                         "debit_orig": "原币借方", "credit_orig": "原币贷方"}),
        "dual_orig_b": (["凭证编号", "一级科目", "本币借方", "本币贷方",
                         "借方原币金额", "贷方原币金额"],
                        {"debit": "本币借方", "credit": "本币贷方",
                         "debit_orig": "借方原币金额", "credit_orig": "贷方原币金额"}),
        "dual_orig_c": (["凭证编号", "一级科目", "借方金额", "贷方金额",
                         "外币借方", "外币贷方"],
                        {"debit": "借方金额", "credit": "贷方金额",
                         "debit_orig": "外币借方", "credit_orig": "外币贷方"}),
        "dual_orig_en": (["voucher_no", "subject_l1", "debit", "credit",
                          "currency", "original_debit", "original_credit"],
                         {"debit": "debit", "credit": "credit",
                          "debit_orig": "original_debit",
                          "credit_orig": "original_credit"}),
    }
    for name, (cols, expect) in cases.items():
        got = detect(cols)
        for k, want in expect.items():
            check(got.get(k) == want, f"{name}: {k} 应为 {want!r}，实得 {got.get(k)!r}")
        print(f"  {name:14s} {got}")

    # 一列只能被一个字段认领：借方金额不能同时喂给 debit 和 amount
    m = detect(["凭证号", "借方金额", "贷方金额"])
    check(m.get("debit") == "借方金额" and "amount" not in m,
          f"「借方金额」不该被 amount 抢走：{m}")

    # 字段字典自身的一致性
    keys = [f.key for f in FIELDS]
    check(len(keys) == len(set(keys)), "FIELDS 里有重复的 key")
    for f in FIELDS:
        check(f.kind in ("text", "money", "date", "period"),
              f"字段 {f.key} 的 kind 非法：{f.kind}")

    dual = detect(["凭证编号", "一级科目", "借方金额", "贷方金额",
                   "原币借方", "原币贷方"])
    check("amount_orig" not in dual and "amount" not in dual,
          f"双列原币不该被折成单列原币或普通金额：{dual}")
    local_only = detect(["凭证编号", "借方金额", "贷方金额", "本币借方", "本币贷方"])
    check(not ({"debit_orig", "credit_orig", "amount_orig"} & set(local_only)),
          f"本币列不该被认成原币：{local_only}")


# ============================================================================
# ② 视图：raw 保真 / money 可算 / keys 稳定
# ============================================================================
def check_views():
    print("\n=== Journal 视图 ===")
    df = pd.DataFrame({
        "凭证编号": ["0001", "0001"],
        "一级科目": ["管理费用", "银行存款"],
        "借方金额": ["1,200.50", ""],
        "贷方金额": ["", "1,200.50"],
        "制单日期": pd.to_datetime(["2025-01-20", "2025-01-20"]),
    })
    j = J.read(df if False else _to_csv(df), requires=("voucher_id", "subject_l1",
                                                       "debit", "credit"))
    check(len(j) == 2, f"行数应为 2，实得 {len(j)}")
    check(list(j.keys("voucher_id")) == ["0001", "0001"],
          f"凭证号必须保真（前导零不能丢）：{list(j.keys('voucher_id'))}")
    check(abs(j.money("debit").sum() - 1200.5) < 1e-6,
          f"金额应能算（去千分位）：{j.money('debit').sum()}")
    check(j.money("credit").sum() == 1200.5, "贷方金额没读到")
    check(list(j.keys("date")) == ["2025-01-20", "2025-01-20"],
          f"日期键应为 YYYY-MM-DD：{list(j.keys('date'))}")
    v = j.vouchers()
    check(len(v) == 1 and int(v.iloc[0]["行数"]) == 2, f"凭证聚合不对：{v.to_dict()}")


def _to_csv(df: pd.DataFrame) -> Path:
    """写成临时 csv 再读，模拟"从文件来"（顺带测 csv 路径）。"""
    p = Path(tempfile.mkdtemp()) / "t.csv"
    # 日期先用字符串落盘，读回来才能验证 keys() 的格式化
    out = df.copy()
    out["制单日期"] = out["制单日期"].dt.strftime("%Y-%m-%d")
    out.to_csv(p, index=False, encoding="utf-8-sig")
    return p


# ============================================================================
# ③ 金额 + 方向 → 折算成借贷两列
# ============================================================================
def check_derive():
    print("\n=== 折算（金额 + 借贷方向）===")
    df = pd.DataFrame({
        "凭证号": ["A1", "A1", "A2"],
        "摘要": ["付款", "付款", "收款"],
        "一级科目": ["管理费用", "银行存款", "银行存款"],
        "金额": [100, 100, 50],
        "借贷方向": ["借", "贷", "借"],
    })
    p = Path(tempfile.mkdtemp()) / "d.csv"
    df.to_csv(p, index=False, encoding="utf-8-sig")
    j = J.read(p, requires=("voucher_id", "subject_l1", "debit", "credit"))
    check(j.money("debit").sum() == 150 and j.money("credit").sum() == 100,
          f"折算不对：借 {j.money('debit').sum()} 贷 {j.money('credit').sum()}")
    back = j.write_back({"业务分类": "x"})
    check("借方金额(折算)" not in back.columns, "折算列不该出现在写回结果里")
    check(list(back.columns)[-1] == "业务分类", "追加列应排在最后")

    # 已经有借/贷列的表**不许**被折算覆盖
    df2 = pd.DataFrame({"凭证号": ["B1"], "一级科目": ["银行存款"],
                        "借方金额": [10], "贷方金额": [0], "金额": [999],
                        "借贷方向": ["贷"]})
    p2 = Path(tempfile.mkdtemp()) / "d2.csv"
    df2.to_csv(p2, index=False, encoding="utf-8-sig")
    j2 = J.read(p2)
    check(j2.money("debit").sum() == 10, "已有借方列时不该折算")


# ============================================================================
# ④ 落盘策略：三档 target
# ============================================================================
def check_writers():
    print("\n=== 落盘策略 ===")
    tmp = Path(tempfile.mkdtemp())
    small = pd.DataFrame({"a": range(10), "b": range(10)})

    r = J.write_table(small, tmp / "s.xlsx", target="download")
    check(r.fmt == "xlsx" and Path(r.paths["Sheet1"]).exists(), "小表应写 xlsx")
    print(f"  小表 → {r.fmt} {r.seconds}s")

    r = J.write_sheets({"甲": small, "乙": small}, tmp / "m.xlsx", target="download")
    check(r.fmt == "xlsx" and len(r.paths) == 2, f"多 sheet 应一个文件：{r.paths}")
    check(len(set(r.paths.values())) == 1, "多 sheet 应落在同一个 xlsx 里")

    big = pd.DataFrame({f"c{i}": range(J.XLSX_MAX_ROWS + 5) for i in range(3)})
    r = J.write_sheets({"大": big}, tmp / "b.xlsx", target="download")
    check(r.fmt == "csv", f"超过 {J.XLSX_MAX_ROWS} 行应写 csv，实得 {r.fmt}")
    check(bool(r.hint), "超阈值应给提示")
    print(f"  {len(big)} 行 → {r.fmt}（提示：{r.hint[:24]}…）")

    r = J.write_table(small, tmp / "a.parquet", target="archive")
    check(r.fmt == "parquet", f"archive 应写 parquet，实得 {r.fmt}")

    try:
        J.write_table(small, tmp / "p.xlsx", target="preview")
        fails.append("preview 不该落盘，应抛错")
    except ValueError:
        pass

    # 估时与提示
    sec = J.estimate_xlsx_seconds(64000, 39)
    check(sec > 5, f"64,255×39 的 xlsx 估时不该这么小：{sec}s")
    print(f"  估时 64,255×39 = {sec}s（单 sheet；三张表实测共 34s）")

    # 字节流（HTTP 导出）
    data, name, mime, fmt, hint = J.serialize_bytes(small, "结果.xlsx")
    check(fmt == "xlsx" and name.endswith(".xlsx") and len(data) > 1000,
          f"serialize_bytes 不对：{name} {fmt} {len(data)}B")


# ============================================================================
# ⑤ 一级科目归一：读表阶段做一次，四个功能共用同一套名字
# ============================================================================
def check_subject_norm():
    print("\n=== 科目归一（全局口径）===")
    from accounting_domain.subject_norm import (RAW_COLUMN, normalize_journal,
                                                normalize_name)

    pairs = {
        "应交税金": "应交税费",
        "应缴税费": "应交税费",
        "基本生产成本": "生产成本",
        "研发费用—折旧费": "研发费用",
        "销售费用-样品费": "销售费用",
        "招商银行深圳龙岗支行": "银行存款",
        "应付账款": "应付账款",
    }
    for raw, want in pairs.items():
        got = normalize_name(raw)
        check(got == want, f"{raw} 应归一成 {want}，实得 {got}")
    print(f"  归一 {len(pairs)} 种写法（应交税金→应交税费 / 基本生产成本→生产成本）")

    messy = pd.DataFrame({
        "凭证号": ["A1", "A1", "A2"],
        "一级科目": ["应交税金", "银行存款", "基本生产成本"],
        "科目名称": ["进项税", "招商银行深圳龙岗支行", "直接材料"],
        "借方金额": [100, 0, 50],
        "贷方金额": [0, 100, 0],
    })
    path = Path(tempfile.mkdtemp()) / "messy.csv"
    messy.to_csv(path, index=False, encoding="utf-8-sig")
    j = J.read(path)
    normalize_journal(j)
    cols = list(j.df.columns)
    check(RAW_COLUMN in cols, "改写过科目却没留「原科目」列")
    check(cols.index(RAW_COLUMN) == cols.index("一级科目") + 1,
          f"「原科目」应紧跟「一级科目」：{cols}")
    check(list(j.df["一级科目"]) == ["应交税费", "银行存款", "生产成本"],
          f"一级科目没归一：{list(j.df['一级科目'])}")
    check(list(j.df[RAW_COLUMN]) == ["应交税金", "银行存款", "基本生产成本"],
          f"「原科目」不是原值：{list(j.df[RAW_COLUMN])}")
    check(list(j.df["科目名称"]) == ["进项税", "招商银行深圳龙岗支行", "直接材料"],
          "二级科目不该被归一（那是钱对给谁的细节）")

    # 已经归一过的账再来一次：不重复插列、不重复改写
    normalize_journal(j)
    check(list(j.df.columns).count(RAW_COLUMN) == 1, "重复调用插了两列「原科目」")

    # 干净账（标准写法）什么都不动：不加列、不改值
    clean = pd.DataFrame({"凭证号": ["B1"], "一级科目": ["银行存款"],
                          "借方金额": [10], "贷方金额": [0]})
    path2 = Path(tempfile.mkdtemp()) / "clean.csv"
    clean.to_csv(path2, index=False, encoding="utf-8-sig")
    j2 = J.read(path2)
    normalize_journal(j2)
    check(RAW_COLUMN not in j2.df.columns, "干净账不该多出「原科目」列")
    check(list(j2.df["一级科目"]) == ["银行存款"], "干净账的科目被改了")
    print("  乱写法 → 换标准名 + 留原科目；干净账 → 一个字不动")

    # 归一化之后仍不是标准科目的写法：配账时要人对一遍的那批
    from core.classify.subjects import unmapped
    messy2 = pd.DataFrame({
        "凭证号": ["C1", "C1"],
        "一级科目": ["测试客户甲", "银行存款"],
        "借方金额": [100, 0],
        "贷方金额": [0, 100],
        "摘要": ["收货款", "收货款"],
    })
    path3 = Path(tempfile.mkdtemp()) / "m2.csv"
    messy2.to_csv(path3, index=False, encoding="utf-8-sig")
    j3 = J.read(path3)
    normalize_journal(j3)
    items = unmapped(j3.df, j3.schema.legacy())
    check(len(items) == 1 and items[0]["name"] == "测试客户甲",
          f"非标准科目没被列出：{items}")

    # 标准科目不许报成"不认识"：科目表是老名单（缺 2017 后的租赁负债/使用权资产、
    # 把「其它应收款」写成异体字），所以判据取「科目表 ∪ 别名表目标」
    from core.classify.subjects import standard_subjects
    std = standard_subjects()
    for name in ("研发费用", "税金及附加", "所得税费用", "其他货币资金",
                 "其他应收款", "其他收益", "租赁负债", "使用权资产",
                 "使用权资产累计折旧"):
        check(name in std, f"{name} 是标准科目，不该被当成不认识")
    std_names = ["研发费用", "税金及附加", "所得税费用", "其他货币资金",
                 "其他应收款", "其他收益", "租赁负债", "使用权资产",
                 "使用权资产累计折旧"]
    std_frame = pd.DataFrame({
        "凭证号": [f"D{i}" for i in range(len(std_names))],
        "一级科目": std_names,
        "借方金额": [10] * len(std_names),
        "贷方金额": [0] * len(std_names),
        "摘要": ["x"] * len(std_names),
    })
    path4 = Path(tempfile.mkdtemp()) / "m3.csv"
    std_frame.to_csv(path4, index=False, encoding="utf-8-sig")
    j4 = J.read(path4)
    normalize_journal(j4)
    check(unmapped(j4.df, j4.schema.legacy()) == [],
          f"标准科目被报成对不上：{unmapped(j4.df, j4.schema.legacy())}")

    # 写回别名表（改临时副本，不碰真表）
    import shutil
    from accounting_domain.subject_norm import add_aliases
    tmp_asset = Path(tempfile.mkdtemp()) / "aliases.json"
    shutil.copyfile(ROOT / "accounting_domain" / "assets" / "subject_aliases.json",
                    tmp_asset)
    added = add_aliases({"测试客户甲": "应收账款"}, path=tmp_asset)
    check(added.get("应收账款") == ["测试客户甲"], f"add_aliases 返回不对：{added}")
    import json as _json
    doc = _json.loads(tmp_asset.read_text(encoding="utf-8"))
    first = doc["accounts"][0]
    check(first["to"] == "应收账款" and "测试客户甲" in first["match"],
          f"新写法没插到最前面：{first}")
    check(normalize_name("测试客户甲") == "测试客户甲",
          "测试污染了真别名表")

# ============================================================================
# ⑤ 真实账：读表结果与字段映射
# ============================================================================
def check_real_file():
    if not CASE.exists():
        print(f"\n=== 跳过真实账（{CASE.name} 不存在）===")
        return
    print(f"\n=== 真实账 {CASE.name} ===")
    j = J.read(CASE, requires=("voucher_id", "subject_l1", "debit", "credit"))
    m = j.schema.mapping
    check(m.get("voucher_id") == "凭证编号", f"凭证号认错了：{m.get('voucher_id')}")
    check(m.get("subject_l1") == "一级科目", f"一级科目认错了：{m.get('subject_l1')}")
    check(m.get("subject_l2") == "科目名称", f"明细科目认错了：{m.get('subject_l2')}")
    check(j.schema.engine == "calamine", f"引擎应为 calamine，实得 {j.schema.engine}")
    check(len(j) == 11604, f"行数应为 11604，实得 {len(j)}")
    check(j.keys("voucher_id").nunique() == 2216, "凭证数应为 2216")
    print(f"  {j} → {j.keys('voucher_id').nunique()} 张凭证，"
          f"借方合计 {j.money('debit').sum():,.2f}")


def check_dates():
    """日期列：Excel 序列号不能变成 1970-01-01。

    `pd.to_datetime("45169")` 不报错，它把数字串当纳秒，得到 1970-01-01 —— 整年
    的账并进一个"1970-01"，月度平衡表凭空多一行。这里钉住两种写法都能还原。
    """
    print("\n=== 日期解析 ===")
    series = pd.Series(["2023-07-01 00:00:00", "45108", "45169.0", "", None, "45169x"])
    got = J.parse_dates(series)
    check(str(got[0])[:10] == "2023-07-01", f"标准日期解析错：{got[0]}")
    check(str(got[1])[:10] == "2023-07-01", f"Excel 序列号 45108 该还原成 2023-07-01：{got[1]}")
    check(str(got[2])[:10] == "2023-08-31", f"带小数点的序列号也要认：{got[2]}")
    check(pd.isna(got[3]) and pd.isna(got[4]), "空值该是 NaT")
    check(pd.isna(got[5]), f"不像日期的字符串该是 NaT：{got[5]}")
    check(int(got.dt.year.dropna().max()) == 2023, "不该出现 1970")


def check_bank():
    """银行流水是第二份数据契约：同一套认列算法，不同字段空间。

    钉两件事：常见列名（交易日期/对方户名/收入/支出）能认到；只有「金额 + 方向」
    时能折算成收入/支出。认错这两样，银行流水核对会把收付方向搞反。
    """
    print("\n=== 银行流水契约 ===")
    mapping = J.detect_bank(["交易日期", "对方户名", "收入金额", "支出金额",
                             "摘要", "交易流水号"])
    check(mapping.get("tx_date") == "交易日期", f"交易日期认错：{mapping}")
    check(mapping.get("counterparty") == "对方户名", f"交易方认错：{mapping}")
    check(mapping.get("income") == "收入金额", f"收入列认错：{mapping}")
    check(mapping.get("expense") == "支出金额", f"支出列认错：{mapping}")
    check(mapping.get("summary") == "摘要", f"摘要认错：{mapping}")
    check(mapping.get("serial_no") == "交易流水号", f"流水号认错：{mapping}")

    with tempfile.TemporaryDirectory() as tmp:
        one = Path(tmp) / "金额方向.xlsx"
        pd.DataFrame({
            "账号": ["62220001", "62220002", "62220003"],
            "日期": ["2025/1/3", "20250105", "2025-01-08 10:12:35"],
            "交易方": ["甲", "乙", "丙"],
            "金额": [100, -50, 20],
            "借贷标志": ["贷", "借", "贷"],
            "摘要": ["收", "付", "收"],
        }).to_excel(one, index=False)
        bank = J.read_bank(one, requires=J.BANK_REQUIRED)
        check(bank.schema.mapping.get("income") == J.DERIVED_INCOME,
              f"没收/支列时该折算收入列：{bank.schema.mapping}")
        check(list(bank.money("income")) == [100.0, 0.0, 20.0],
              f"折算收入错：{list(bank.money('income'))}")
        check(list(bank.money("expense")) == [0.0, 50.0, 0.0],
              f"折算支出错：{list(bank.money('expense'))}")
        days = bank.dates()
        check(str(days[0])[:10] == "2025-01-03" and str(days[1])[:10] == "2025-01-05"
              and str(days[2])[:10] == "2025-01-08",
              f"混合日期格式该逐个认：{list(days)}")

        # 招行流水这种列型：交易日才是日期，交易时间只有时分秒；收支拆在借方/贷方。
        # 名字匹配会把「交易时间」当日期、「借方金额」当总额，结果日期全是今天、
        # 支出金额认不出来——这里两个都要按值纠正。
        two = Path(tmp) / "交易日与时间.xlsx"
        pd.DataFrame({
            "账号": ["755918593110503"] * 2,
            "交易日": ["2025-10-09", "2025-10-14"],
            "交易时间": ["17:09:29", "15:51:12"],
            "借方金额": [1019.55, 0],
            "贷方金额": [0, 5000],
            "交易方名称": ["甲", "乙"],
            "摘要": ["FOB费", "货款"],
        }).to_excel(two, index=False)
        real = J.read_bank(two, requires=J.BANK_REQUIRED)
        check(real.schema.mapping.get("tx_date") == "交易日",
              f"日期列认成了只有时分秒的那列：{real.schema.mapping}")
        check(str(real.dates()[0])[:10] == "2025-10-09",
              f"日期该取交易日：{list(real.dates())[:2]}")
        check(real.schema.mapping.get("income") == "贷方金额"
              and real.schema.mapping.get("expense") == "借方金额",
              f"借/贷两列该当支出/收入：{real.schema.mapping}")
        check(not real.schema.mapping.get("amount"),
              f"借方金额被「交易金额」抢走了：{real.schema.mapping}")
        # 老任务里存着 tx_date=交易时间：盖映射时也要按值纠正回来
        fixed = J.fix_date_mapping(real.df, {"tx_date": "交易时间"})
        check(fixed.get("tx_date") == "交易日",
              f"人工映射里的时间列没有被纠正：{fixed}")

        # 账号是必需字段：必须认「本方账号」，不能被「对方账号」抢走
        acc = J.detect_bank(["对方账号", "账号", "交易日期", "交易方",
                             "收入金额", "支出金额"])
        check(acc.get("account") == "账号", f"本方账号认错了列：{acc}")
        only_other = J.detect_bank(["对方账号", "交易日期", "交易方",
                                    "收入金额", "支出金额"])
        check(not only_other.get("account"), f"对方账号被当成本方账号：{only_other}")

        # 账号归一：空格/横杠/前导引号/.0 都要还原成纯数字；长数字被 Excel
        # 当数字存过之后尾数已经丢了，必须报出来，而不是当正常账号去配科目。
        for raw, digits, problem in [
            ("7559 1859 3110 503", "755918593110503", ""),
            ("'442501000056", "442501000056", ""),
            ("442501000056.0", "442501000056", ""),
            (755918593110503, "755918593110503", ""),
            (4425010000561234, "4425010000561234", "precision"),
            ("7.55919E+14", "", "precision"),
            ("1234", "1234", "short"),
            ("", "", "empty"),
        ]:
            got, flag = J.clean_account(raw)
            check(flag == problem, f"账号 {raw!r} 的问题标记该是 {problem!r}，实际 {flag!r}")
            if digits:
                check(got == digits, f"账号 {raw!r} 该归一成 {digits}，实际 {got}")

        broken = Path(tmp) / "缺字段.xlsx"
        pd.DataFrame({"流水日期": ["2025-01-03"], "金额": [100]}).to_excel(broken, index=False)
        try:
            J.read_bank(broken, requires=J.BANK_REQUIRED)
        except ValueError as exc:
            text = str(exc)
            check("银行账号" in text and "必需字段缺失" in text,
                  f"缺字段的报错该点名缺哪个：{text}")
        else:
            check(False, "缺必需字段却没报错")


def check_bank_layout():
    """流水的表头、sheet、多文件合并。

    真实导出的表头常在第 3~6 行：按 header=0 读，列名会是标题文字和 Unnamed，
    认列全失败还不报错。这里钉住"表头能按值找到"和"多份不同表头能合成一张表"。
    """
    print("\n=== 流水表头与合并 ===")
    with tempfile.TemporaryDirectory() as tmp:
        ccb = Path(tmp) / "建行.xlsx"
        pd.DataFrame([
            ["中国建设银行账户交易明细", None, None, None, None, None],
            ["账号：442501000056", "户名：某公司", "期间：2025-01", None, None, None],
            [None] * 6,
            ["交易日期", "交易方名称", "借方金额", "贷方金额", "摘要", "流水号", "账号"],
            ["2025-01-05", "甲", 1019.55, 0, "货款", "SN1", "442501000056"],
            ["2025-01-06", "乙", 0, 5000, "收款", "SN2", "442501000056"],
        ]).to_excel(ccb, index=False, header=False)

        bank = J.read_bank(ccb, requires=J.BANK_REQUIRED)
        check(bank.schema.header_row == 3,
              f"表头该在第 4 行（0 基 3），实际 {bank.schema.header_row}")
        check(bank.schema.header_confident, "表头探测没把握却直接用了")
        check(bank.schema.mapping.get("tx_date") == "交易日期",
              f"标题行没被跳过：{bank.schema.mapping}")
        check(len(bank) == 2, f"数据行数不对：{len(bank)}")

        book = Path(tmp) / "多sheet.xlsx"
        with pd.ExcelWriter(book) as writer:
            pd.DataFrame([["封面"]]).to_excel(writer, sheet_name="封面", index=False, header=False)
            pd.DataFrame({
                "账号": ["442501000056"],
                "交易日期": ["2025-02-01"], "交易方名称": ["丙"],
                "借方金额": [100], "贷方金额": [0], "摘要": ["付"], "流水号": ["SN3"],
            }).to_excel(writer, sheet_name="对账单", index=False)
        check(J.sheet_names(book) == ["封面", "对账单"],
              f"sheet 清单不对：{J.sheet_names(book)}")
        sheeted = J.read_bank(book, sheet="对账单", requires=J.BANK_REQUIRED)
        check(len(sheeted) == 1 and sheeted.schema.sheet == "对账单",
              f"指定 sheet 没生效：{len(sheeted)} 行 / {sheeted.schema.sheet}")

        cmb = Path(tmp) / "招行.xlsx"
        pd.DataFrame({
            "账号": ["755918593110503"],
            "交易日": ["2025-01-07"], "交易方名称": ["丁"],
            "收入金额": [200], "支出金额": [0], "摘要": ["收"], "流水号": ["SN4"],
            "币种": ["人民币"],
        }).to_excel(cmb, index=False)
        table, report = J.load_bank_files([
            {"path": str(ccb), "name": "建行.xlsx"},
            {"path": str(cmb), "name": "招行.xlsx"},
        ])
        check(len(table) == 3, f"两份流水该合成 3 行：{len(table)}")
        check(list(table.columns) == list(J.MERGED_COLUMNS),
              f"规范列不对：{list(table.columns)}")
        check(set(table["_source"]) == {"建行.xlsx", "招行.xlsx"},
              f"来源文件没留住：{set(table['_source'])}")
        check(table.loc[table["_source"] == "招行.xlsx", "currency"].tolist()
              == ["人民币"],
              f"可选币种没带进规范表：{table['currency'].tolist()}")
        check(report["rows"] == 3 and len(report["files"]) == 2,
              f"合并报告不对：{report['files']}")
        check(report["files"][0]["date_from"] == "2025-01-05",
              f"每份的日期范围不对：{report['files'][0]}")
        check({item["account"] for item in report.get("accounts") or []}
              == {"442501000056", "755918593110503"},
              f"合并报告该按账号汇总：{report.get('accounts')}")

        # 账号列在、但一个有效值都没有：链条断在这里，必须当失败而不是"合并成功"
        blank = Path(tmp) / "账号全空.xlsx"
        pd.DataFrame({
            "交易日期": ["2025-03-01"], "交易方": ["甲"],
            "收入金额": [1], "支出金额": [0], "账号": [""],
        }).to_excel(blank, index=False)
        try:
            J.load_bank_files([{"path": str(blank), "name": "账号全空.xlsx"}])
        except ValueError as exc:
            check("有效账号" in str(exc), f"账号全空的报错该说清楚：{exc}")
        else:
            check(False, "账号列全空却当正常流水合并了")

        twice, dup = J.load_bank_files([
            {"path": str(ccb), "name": "建行.xlsx"},
            {"path": str(ccb), "name": "建行-副本.xlsx"},
        ])
        check(dup["duplicates"]["extra"] == 2,
              f"同一笔被两份流水重复导入，该报多出 2 行：{dup['duplicates']}")
        deduped, _ = J.load_bank_files([
            {"path": str(ccb), "name": "建行.xlsx"},
            {"path": str(ccb), "name": "建行-副本.xlsx"},
        ], dedupe=True)
        check(len(deduped) == 2, f"去重后该剩 2 行：{len(deduped)}")
        check(len(twice) == 4 and len(deduped) == 2, "去重没生效")


def check_bank_probe():
    """探针：多 sheet 工作簿里认出哪些是流水、哪些不是，再按计划读。"""
    print("\n=== 流水探针与计划 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "建行多sheet.xlsx"
        header = ["交易日期", "交易方名称", "借方金额", "贷方金额", "摘要", "流水号", "账号"]
        january = [
            ["中国建设银行账户交易明细"] + [None] * 6,
            ["账号：442501000056", "户名：某公司", "期间：2025-01"] + [None] * 4,
            [None] * 7,
            header,
            ["2025-01-05", "甲", 1019.55, 0, "货款", "SN1", "442501000056"],
            ["2025-01-06", "乙", 0, 5000, "收款", "SN2", "442501000056"],
        ]
        february = [
            ["中国建设银行账户交易明细"] + [None] * 6,
            ["账号：442501000056", "户名：某公司", "期间：2025-02"] + [None] * 4,
            [None] * 7,
            header,
            ["2025-02-03", "丙", 800, 0, "收款", "SN3", "442501000056"],
        ]
        with pd.ExcelWriter(book) as writer:
            pd.DataFrame([["中国建设银行流水"], ["本表为导出的分月明细"]]).to_excel(
                writer, sheet_name="封面", index=False, header=False)
            pd.DataFrame(january).to_excel(writer, sheet_name="1月", index=False, header=False)
            pd.DataFrame(february).to_excel(writer, sheet_name="2月", index=False, header=False)
            pd.DataFrame([
                ["交易日期", "客户名称", "商品名称", "数量", "单价", "金额"],
                ["2025-01-05", "甲", "钢材", 10, 100, 1000],
            ]).to_excel(writer, sheet_name="销售明细", index=False, header=False)
            pd.DataFrame().to_excel(writer, sheet_name="空白", index=False, header=False)

        plan = J.plan_of(J.probe_bank([{"path": str(book), "name": "建行多sheet.xlsx"}]))
        by_sheet = {item["sheet"]: item for item in plan["sheets"]}
        check(set(by_sheet) == {"封面", "1月", "2月", "销售明细", "空白"},
              f"探针漏了 sheet：{set(by_sheet)}")
        for name in ("1月", "2月"):
            item = by_sheet[name]
            check(item["include"], f"{name} 该参与：{item['reason']}")
            check(item["header_row"] == 3 and item["header_rows"] == 1,
                  f"{name} 表头行不对：{item['header_row']}/{item['header_rows']}")
            check(item["mapping"].get("account") == "账号"
                  and item["mapping"].get("tx_date") == "交易日期",
                  f"{name} 映射不对：{item['mapping']}")
            check(item["confident"], f"{name} 表头该是有把握的")
        check(by_sheet["1月"]["group"] == by_sheet["2月"]["group"] >= 0,
              "同表头的两个月没归成一组")
        for name in ("封面", "销售明细", "空白"):
            check(not by_sheet[name]["include"], f"{name} 不该参与")
        check(any("没参与合并" in text for text in J.plan_warnings(plan)),
              f"跳过的表该有说明：{J.plan_warnings(plan)}")

        table, report = J.load_bank_plan(plan)
        check(len(table) == 3, f"该读 3 行：{len(table)}")
        check(set(table["_source"]) == {"建行多sheet.xlsx!1月", "建行多sheet.xlsx!2月"},
              f"来源要细到 sheet：{set(table['_source'])}")
        check(len(report["sheets"]) == 2 and report["files"][0]["rows"] == 3,
              f"报告该按 sheet 展开：{report.get('sheets')}")
        check(report["files"][0]["sheets"] == ["1月", "2月"],
              f"文件级汇总该带 sheet 清单：{report['files'][0]}")

        # 人工排除一张：计划里 include=False，读出来就少一行
        cut = J.plan_of(J.probe_bank(
            [{"path": str(book), "name": "建行多sheet.xlsx"}],
            options={"建行多sheet.xlsx!2月": {"include": False}}))
        check(not {item["sheet"]: item for item in cut["sheets"]}["2月"]["include"],
              "人工排除没生效")
        check(len(J.load_bank_plan(cut)[0]) == 2, "排除后该只剩 1 月的 2 行")

        # 一张都不参与：直接失败，别产出空表
        cover = Path(tmp) / "只有封面.xlsx"
        pd.DataFrame([["封面"], ["说明"]]).to_excel(cover, index=False, header=False)
        try:
            J.load_bank_plan(J.plan_of(J.probe_bank(
                [{"path": str(cover), "name": "封面.xlsx"}])))
        except ValueError as exc:
            check("没有一张表参与合并" in str(exc), f"空计划该失败：{exc}")
        else:
            check(False, "一张表都没参与却读出了结果")


def check_bank_preamble():
    """表头上方是账户信息（合并单元格 + 键值行 + 空行）：别把它当表头。

    真实导出的第一屏常是 logo、账户名称、账号、开户行，合并单元格都在那里；
    真正的列名只有一行。这里钉住"合并块被跳过、表头落在正确的行"。
    """
    print("\n=== 流水表头上方的账户信息 ===")
    from openpyxl import Workbook

    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "招行带抬头.xlsx"
        wb = Workbook()
        ws = wb.active
        ws.title = "明细"
        ws.merge_cells("A1:G1")
        ws["A1"] = "招商银行交易明细"
        ws.merge_cells("A2:C2")
        ws["A2"] = "账户名称：某公司"
        ws.merge_cells("D2:G2")
        ws["D2"] = "账号：755918593110503"
        ws["A3"] = "开户行：招商银行深圳分行"
        ws["D3"] = "币种：人民币"
        ws.append([])
        ws.append(["交易日", "交易方名称", "借方金额", "贷方金额", "摘要", "流水号", "账号"])
        ws.append(["2025-03-03", "甲", 100, 0, "货款", "S1", "755918593110503"])
        wb.save(book)

        item = J.plan_of(J.probe_bank(
            [{"path": str(book), "name": book.name}]))["sheets"][0]
        check(item["include"], f"带抬头的表该能读：{item['reason']}")
        check(item["header_row"] == 4,
              f"表头该在第 5 行（0 基 4），实际 {item['header_row']}")
        check(item["header_rows"] == 1, "流水表头不该被当成两层")
        check(item["mapping"].get("account") == "账号"
              and item["mapping"].get("tx_date") == "交易日",
              f"抬头块被拼进列名了：{item['mapping']}")
        check(item["confident"], "这张表表头该是有把握的")

        # 抬头里的账号：列里也有账号时以列为准，但扫描要把它找出来（没有列时用它）
        scanned = J.scan([{"path": str(book), "name": book.name}])["sheets"][0]
        check((scanned.get("account") or {}).get("value") == "755918593110503",
              f"表头区的账号没认出来：{scanned.get('account')}")


def check_preamble_account_plan():
    """列里没有账号、表头上面有：扫描找到 → 映射落到保留列名 → 读表时兑现。"""
    print("\n=== 表头区账号（列里没有账号列）===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "无账号列.xlsx"
        pd.DataFrame([
            ["某银行流水", None, None, None],
            ["查询账号", "755918593110000", None, None],
            [None, None, None, None],
            ["交易日期", "交易方", "收入金额", "支出金额"],
            ["2025-01-03", "甲", 100, 0],
            ["2025-01-04", "乙", 0, 200],
        ]).to_excel(book, index=False, header=False)

        scanned = J.scan([{"path": str(book), "name": book.name}])
        sheet = scanned["sheets"][0]
        check((sheet.get("account") or {}).get("value") == "755918593110000",
              f"扫描该在表头区找到账号：{sheet.get('account')}")
        group = scanned["groups"][0]
        check([item["value"] for item in group["accounts"]] == ["755918593110000"],
              f"组里该带这个账号：{group.get('accounts')}")

        specs = [{"path": str(book), "name": book.name}]
        groups = [{
            "mapping": {"tx_date": "交易日期", "counterparty": "交易方",
                        "income": "收入金额", "expense": "支出金额",
                        "account": J.PREAMBLE_ACCOUNT},
            "sheets": [{"file": book.name, "sheet": "Sheet1", "header_row": 3,
                        "header_rows": 1, "include": True}],
        }]
        table, report = J.load_bank_plan(J.plan_from_groups(specs, groups))
        check(list(table["account"]) == ["755918593110000", "755918593110000"],
              f"账号该填进每一行：{list(table['account'])}")
        meta = report["sheets"][0]
        check((meta.get("account_source") or {}).get("value") == "755918593110000",
              f"报告要记账号从哪来：{meta.get('account_source')}")

        # 表头区也没有 → 报错要点名"表头上面也没找到"，不能静默读出空账号
        missing = Path(tmp) / "没账号.xlsx"
        pd.DataFrame([
            ["标题"],
            ["交易日期", "收入金额", "支出金额"],
            ["2025-01-03", 100, 0],
        ]).to_excel(missing, index=False, header=False)
        try:
            J.load_bank_plan(J.plan_from_groups(
                [{"path": str(missing), "name": missing.name}],
                [{"mapping": {"tx_date": "交易日期", "income": "收入金额",
                              "expense": "支出金额",
                              "account": J.PREAMBLE_ACCOUNT},
                  "sheets": [{"file": missing.name, "sheet": "Sheet1",
                              "header_row": 1, "header_rows": 1, "include": True}]}]))
        except ValueError as exc:
            check("没找到「账号」" in str(exc), f"找不到账号要报清楚：{exc}")
        else:
            check(False, "表头区没账号却没报错")


def check_direction_and_party():
    """「交易金额 + 来账/往账」折算收支；交易方按方向取付款人/收款人。

    有些银行不导收入/支出两列，只给一个金额和「交易类型」，金额还都是正数：
    按符号折会把整月都算成收入——方向列必须按**值**认出来。付款人/收款人是
    两列，谁算"对方"取决于方向。
    """
    print("\n=== 收支方向与按方向取交易方 ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "来账往账.xlsx"
        pd.DataFrame([
            ["某银行流水", None, None, None, None, None],
            ["查询账号", "621700001", None, None, None, None],
            [None, None, None, None, None, None],
            ["交易日期", "交易类型", "交易金额", "付款人名称", "收款人名称", "摘要"],
            ["2025-01-03", "来账", 1000, "甲公司", "本公司", "收款"],
            ["2025-01-04", "往账", 200, "本公司", "乙公司", "付款"],
            ["2025-01-05", "往账", 50, "本公司", "", "手续费"],
        ]).to_excel(book, index=False, header=False)

        found = J.direction_column_of(pd.read_excel(book, header=3))
        check(bool(found) and found["column"] == "交易类型",
              f"方向列该按值认出来：{found}")
        check(found["income"] == ["来账"] and found["expense"] == ["往账"],
              f"方向取值不对：{found}")

        bank = J.read_bank(book, header_row=3)
        check(list(bank.money("income")) == [1000.0, 0.0, 0.0],
              f"来账该算收入：{list(bank.money('income'))}")
        check(list(bank.money("expense")) == [0.0, 200.0, 50.0],
              f"往账该算支出：{list(bank.money('expense'))}")
        check(list(bank.keys("counterparty")) == ["甲公司", "乙公司", ""],
              f"交易方该按方向取：{list(bank.keys('counterparty'))}")
        check((bank.party_source or {}).get("by") == "交易类型",
              f"交易方来源要记方向列：{bank.party_source}")

        # 映射明确指到保留列名时走同一条路；账号仍从表头区取
        bank2 = J.read_bank(book, header_row=3)
        J.apply_bank_mapping(bank2, {
            "account": J.PREAMBLE_ACCOUNT,
            "amount": "交易金额",
            "dc_flag": "交易类型",
            "income": J.DERIVED_INCOME,
            "expense": J.DERIVED_EXPENSE,
            "counterparty": J.PARTY_BY_DIRECTION,
        })
        check(list(bank2.money("income")) == [1000.0, 0.0, 0.0],
              "折算收入不对")
        check(list(bank2.money("expense")) == [0.0, 200.0, 50.0],
              "折算支出不对")
        check(list(bank2.keys("account")) == ["621700001"] * 3,
              "标题区账号没兑现")


def check_account_text_roundtrip():
    """账号是文本标识不是数字：parquet 落盘、Excel 导出都要保住整串数字。

    露出来的样子：导出的「账号」列显示成 7.56E+14，筛选里只剩科学计数法。
    根因是 parquet_safe 把纯数字字符串转成了 int/float，导出又原样写回 Excel。
    """
    print("\n=== 账号按文本落盘与导出 ===")
    with tempfile.TemporaryDirectory() as tmp:
        cases = ["0075591859311050318", "755918593110503"]
        book = Path(tmp) / "长账号.xlsx"
        pd.DataFrame({
            "交易日期": ["2025-01-03", "2025-01-04"],
            "交易方": ["甲", "乙"],
            "收入金额": [100, 0],
            "支出金额": [0, 200],
            "摘要": ["1001", "2002"],
            "流水号": ["1234567890123456789", "1234567890123456790"],
            "账号": cases,
        }).to_excel(book, index=False)

        table, _ = J.load_bank_files([{"path": str(book), "name": book.name}])
        check(list(table["account"]) == cases,
              f"合并表账号该是字符串且保留前导零：{list(table['account'])}")
        merged = Path(tmp) / "merged.parquet"
        J.write_table(table, merged, target="archive")
        back = pd.read_parquet(merged)
        check(list(back["account"]) == cases,
              f"parquet 落盘后账号变了：{list(back['account'])}（类型 {back['account'].dtype}）")
        check("string" in str(back["account"].dtype),
              f"parquet 落盘后账号不该变成数字类型：{back['account'].dtype}")
        check(list(back["serial"]) == ["1234567890123456789", "1234567890123456790"],
              f"长流水号落盘后变了：{list(back['serial'])}")

        # 导出 xlsx：账号是文本单元格、列宽足够显示整串账号
        xlsx = Path(tmp) / "导出.xlsx"
        J.write_sheets(
            {"流水": pd.DataFrame({"账号": back["account"]})}, xlsx,
            target="download", widths={"流水": {"账号": 24}})
        from openpyxl import load_workbook
        wb = load_workbook(xlsx)
        ws = wb["流水"]
        check(ws["A2"].value == cases[0] and ws["A2"].data_type == "s",
              f"导出的账号不是文本格：{ws['A2'].value!r} / {ws['A2'].data_type}")
        check(ws["A3"].value == cases[1], f"导出第二行账号不对：{ws['A3'].value!r}")
        check((ws.column_dimensions["A"].width or 0) >= 22,
              f"账号列宽不够显示长账号：{ws.column_dimensions['A'].width}")
        wb.close()


def check_signed_amount_direction():
    """折叠金额带正负号：符号定方向；交易类型不参与，未命中的行也不丢。"""
    print("\n=== 带符号金额折算（符号优先） ===")
    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "带符号.xlsx"
        pd.DataFrame([
            ["某银行流水", None, None, None, None],
            ["查询账号", "621700002", None, None, None],
            [None, None, None, None, None],
            ["交易日期", "交易类型", "交易金额", "付款人名称", "收款人名称"],
            ["2025-01-03", "来账", 1000, "甲公司", "本公司"],
            ["2025-01-04", "往账", -200, "本公司", "乙公司"],
            ["2025-01-05", "不认识", -50, "本公司", ""],
        ]).to_excel(book, index=False, header=False)
        bank = J.read_bank(book, header_row=3)
        check(list(bank.money("income")) == [1000.0, 0.0, 0.0],
              f"正数该算收入：{list(bank.money('income'))}")
        check(list(bank.money("expense")) == [0.0, 200.0, 50.0],
              f"负数该算支出（交易类型不认识也不能丢行）：{list(bank.money('expense'))}")
        check((bank.direction_source or {}).get("basis") == "sign",
              f"方向来源该是符号：{bank.direction_source}")
        check(not bank.schema.mapping.get("dc_flag"),
              f"带符号金额不该把交易类型留在映射里：{bank.schema.mapping}")
        check(list(bank.keys("counterparty")) == ["甲公司", "乙公司", ""],
              f"交易方该按符号方向取：{list(bank.keys('counterparty'))}")
        check((bank.party_source or {}).get("basis") == "sign",
              f"交易方来源该是符号：{bank.party_source}")

        # 连交易类型 / 方向列都没有：正数收入、负数支出
        plain = Path(tmp) / "只有金额.xlsx"
        pd.DataFrame({
            "交易日期": ["2025-02-01", "2025-02-02"],
            "交易金额": [300, -120],
            "付款人名称": ["甲", "本公司"],
            "收款人名称": ["本公司", "乙"],
        }).to_excel(plain, index=False)
        bank2 = J.read_bank(plain)
        check(list(bank2.money("income")) == [300.0, 0.0],
              f"没有方向列时正数该算收入：{list(bank2.money('income'))}")
        check(list(bank2.money("expense")) == [0.0, 120.0],
              f"没有方向列时负数该算支出：{list(bank2.money('expense'))}")
        check((bank2.direction_source or {}).get("basis") == "sign"
              and not (bank2.direction_source or {}).get("assumed"),
              f"有负号时不该标 assumed：{bank2.direction_source}")
        check(list(bank2.keys("counterparty")) == ["甲", "乙"],
              f"没有方向列时交易方也要按正负取：{list(bank2.keys('counterparty'))}")

        # 全正且没有方向列：不拦、不静默——按全收入并标 assumed，上层给警告
        allpos = Path(tmp) / "全正无方向.xlsx"
        pd.DataFrame({
            "交易日期": ["2025-03-01", "2025-03-02"],
            "交易金额": [100, 200],
        }).to_excel(allpos, index=False)
        bank3 = J.read_bank(allpos)
        check(list(bank3.money("income")) == [100.0, 200.0],
              f"全正无方向列时按全部收入：{list(bank3.money('income'))}")
        check(list(bank3.money("expense")) == [0.0, 0.0],
              f"全正无方向列时支出该为 0：{list(bank3.money('expense'))}")
        check((bank3.direction_source or {}).get("assumed") is True,
              f"全正无方向列该标 assumed：{bank3.direction_source}")
        from features.bank_merge.stages import _direction_warnings
        texts = _direction_warnings({"sheets": [{
            "file": allpos.name, "sheet": "Sheet1",
            "direction_source": bank3.direction_source,
        }]})
        check(any("全是正数" in text and "重新导出" in text for text in texts),
              f"全正无方向列该给警告（两种可能都要说清）：{texts}")


def check_journal_header():
    """账的表头不在第一行：读表层自己找，列名照常认出来。

    真实导出常是「公司名 / 期间 / 空行 / 列名」，按第 0 行读会认不出任何列，
    页面就变成"必需字段一个都没认到"，而且不报错。这里钉住"默认会找"和
    "给了行号就不找"两件事。
    """
    print("\n=== 序时账表头不在第一行 ===")
    from openpyxl import Workbook

    with tempfile.TemporaryDirectory() as tmp:
        book = Path(tmp) / "带抬头序时账.xlsx"
        wb = Workbook()
        ws = wb.active
        ws.append(["某某公司序时账"])
        ws.append(["期间：2025-01"])
        ws.append([])
        ws.append(["凭证号", "制单日期", "一级科目", "明细科目", "摘要",
                   "借方金额", "贷方金额", "制单人"])
        ws.append(["记-1", "2025-01-05", "银行存款", "银行存款-建行", "收款",
                   100, 0, "张三"])
        ws.append(["记-1", "2025-01-05", "管理费用", "管理费用-办公费", "付款",
                   0, 100, "张三"])
        wb.save(book)

        j = J.read(book)
        check(j.schema.header_row == 3,
              f"表头该在第 4 行（0 基 3），实际 {j.schema.header_row}")
        check(j.schema.header_confident, "这张表表头该是有把握的")
        check(j.schema.mapping.get("voucher_id") == "凭证号"
              and j.schema.mapping.get("debit") == "借方金额"
              and j.schema.mapping.get("maker") == "制单人",
              f"抬头被当成列名了：{j.schema.mapping}")
        check(len(j) == 2, f"数据行应为 2，实得 {len(j)}")

        # 给了行号就不再猜：0 是标题行，认不出任何列
        forced = J.read(book, header_row=0)
        check(forced.schema.header_row == 0 and not forced.schema.mapping,
              f"给了 header_row 还去探测了：{forced.schema.header_row} "
              f"{forced.schema.mapping}")

        # 采购明细共用同一套算法：词表从字段表并出来，「数量 / 单价」也认得出
        buy = Path(tmp) / "采购明细.xlsx"
        wb2 = Workbook()
        ws2 = wb2.active
        ws2.append(["采购明细表"])
        ws2.append([])
        ws2.append(["物料名称", "数量", "单价"])
        ws2.append(["钢材", 10, 100])
        wb2.save(buy)
        pj = J.read(buy)
        check(pj.schema.header_row == 2, f"采购表头行不对：{pj.schema.header_row}")
        check(pj.schema.mapping.get("item") == "物料名称"
              and pj.schema.mapping.get("qty") == "数量"
              and pj.schema.mapping.get("price") == "单价",
              f"采购列没认出来：{pj.schema.mapping}")


def check_bank_plan_from_options():
    """工作区确认过读法：直接出 plan，一个文件都不打开。"""
    print("\n=== 按确认过的读法出 plan ===")
    from openpyxl import Workbook

    work = Path(tempfile.mkdtemp())
    book = work / "建行.xlsx"
    wb = Workbook()
    cover = wb.active
    cover.title = "封面"
    cover.append(["对账单"])
    detail = wb.create_sheet("1月")
    detail.append(["中国建设银行账户交易明细"] + [None] * 6)
    detail.append(["账号：442501000056"] + [None] * 6)
    detail.append([])
    detail.append(["交易日期", "交易方名称", "借方金额", "贷方金额", "摘要", "流水号", "账号"])
    detail.append(["2025-01-05", "甲", 0, 1019.55, "货款", "SN1", "442501000056"])
    detail.append(["2025-01-06", "乙", 5000, 0, "收款", "SN2", "442501000056"])
    wb.save(book)

    mapping = {"tx_date": "交易日期", "counterparty": "交易方名称",
               "income": "借方金额", "expense": "贷方金额",
               "summary": "摘要", "serial_no": "流水号", "account": "账号"}
    options = {
        "建行.xlsx!1月": {"header_row": 3, "mapping": mapping},
        "建行.xlsx!封面": {"header_row": 0, "include": False},
    }
    plan = J.plan_from_options([{"path": str(book), "name": "建行.xlsx"}], options)
    check(plan and plan.get("source") == "workspace",
          f"该认出这是确认过的读法：{plan}")
    if plan:
        sheets = {item["sheet"]: item for item in plan["sheets"]}
        check(sheets["1月"]["include"] and not sheets["封面"]["include"],
              f"参与 / 不参与没照确认：{plan['sheets']}")
        check(sheets["1月"]["header_row"] == 3, "表头行没照确认")
        check(sheets["1月"]["mapping"] == mapping, "映射没照确认")

        table, report = J.load_bank_plan(plan)
        check(len(table) == 2, f"该读 2 行，实得 {len(table)}")
        check(set(table["_source"]) == {"建行.xlsx!1月"},
              f"来源该细到 sheet：{set(table['_source'])}")
        check(report["sheets"][0]["header_row"] == 3, "报告里的表头行不对")

    # 确认不完整（有文件没有逐张的读法）→ 返回 None，让调用方去探
    partial = {"建行.xlsx!1月": {"header_row": 3}}
    check(J.plan_from_options(
        [{"path": str(book), "name": "建行.xlsx"},
         {"path": str(book), "name": "招行.xlsx"}], partial) is None,
        "没逐张确认的该退回探测")
    # 没有表头行 = 没确认，不能拿 0 硬读
    check(J.plan_from_options(
        [{"path": str(book), "name": "建行.xlsx"}],
        {"建行.xlsx!1月": {"mapping": mapping}}) is None,
        "缺 header_row 的确认不该被当成确认")


def main() -> int:
    check_detect()
    check_views()
    check_derive()
    check_writers()
    check_subject_norm()
    check_dates()
    check_bank()
    check_bank_layout()
    check_bank_probe()
    check_bank_preamble()
    check_preamble_account_plan()
    check_direction_and_party()
    check_account_text_roundtrip()
    check_signed_amount_direction()
    check_journal_header()
    check_bank_plan_from_options()
    check_real_file()
    print("\n" + "=" * 70)
    if fails:
        print(f"❌ {len(fails)} 项失败：")
        for f in fails:
            print(f"   - {f}")
        return 1
    print("✅ journal_io 全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
