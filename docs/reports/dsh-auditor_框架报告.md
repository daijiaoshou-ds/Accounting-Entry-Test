# dsh-auditor 框架报告

> 2026-12-12
>
> 这份报告只描述**现在这一版**怎么运转，不按改动顺序讲。读完之后应该能回答四个问题：
>
> 1. 一份文件进来，怎么变成工作区里的「资料」？
> 2. 点一次「开始处理」，到底创建了什么、跑了什么、停在哪？
> 3. `_storage_jobs` 下面每个目录、每个文件是谁写的，能不能删？
> 4. 为什么有些看起来「意思一样」的表，系统坚持不合并？
>
> 路径以仓库根为基准。`<ws>` 代指某个 `task_...` 目录，`<run>` 代指某个
> `2026...` 运行目录（里面再分 `features/<功能>/`）。标「实际」的例子能在本机
> `_storage_jobs` 里复查；标「构造」的例子是为了讲清结构拼出来的小文件，不是客户数据。

---

## 0 五分钟速读

### 0.1 一句话

**文件先被扫描成结构，人选完类型后存成工作区；工作区起跑一条功能线，Python 的
`jobflow` 按声明补齐前置、逐功能往下跑，遇到 AI 阶段就停下写待办，结论交回后继续，
产物落在这条线自己的目录里。**

### 0.2 五个名词

| 名词 | 一句话 | 落在哪 |
|---|---|---|
| **File** | 一个物理文件，只存一份 | `<ws>/files/<文件名>` |
| **Sheet** | 文件里的一张表：表头行、列名、是否参与 | `task.json` 的 `sheets[]` |
| **Group** | 一组列名完全相同的表，类型和映射贴在它身上 | `task.json` 的 `groups[]` |
| **Dataset** | 按类型派生出来的「这份资料」视图，不单独存 | 页面/起跑时临时算出来 |
| **Feature** | 一个功能：要哪些资料、哪些字段、哪些阶段 | `features/<id>/` |

再加两个运行时的名字：

| 名词 | 一句话 | 落在哪 |
|---|---|---|
| **工作区** | 一次分析的全部资料 + 配置 + 它名下的运行 | `_storage_jobs/.tasks/task_.../` |
| **运行 / job（Run）** | **一条功能线的一次运行**：一条线一个 job | 工作区里：`.tasks/task_.../jobs/2026..._xxxxxx/`；无工作区：`.standalone/2026..._xxxxxx/` |
| **功能运行（FeatureRun）** | 这条线里某个功能自己的阶段机 | `<run>/features/<功能>/`（`state.json` / `reviews` / `decisions` / `out`） |

### 0.3 两张图

资料侧：

```
文件（File）
  └─ 文件里的每张表（Sheet）
       └─ 按完整列名归并的字段组（Group）
            └─ 按类型派生的资料视图（Dataset）
                 └─ 功能（Feature）声明自己要哪类资料、哪些字段
```

运行侧：

```
工作区（长期）
  ├─ files/           原件副本
  ├─ ledger/          配账快照
  ├─ uploads/         上传暂存（保存完即清）
  └─ jobs/
       └─ 一次运行（Run = 一条功能线）
            ├─ run.json     计划（contra → cleaning …）+ 当前停在哪
            ├─ source/      这条线只存一份输入快照
            └─ features/
                 ├─ contra/  功能运行：state/out/reviews/decisions
                 └─ cleaning/
```

### 0.4 先记住三句话

1. **工作区是插件层的概念，Run 是引擎层的概念。** 工作区由 `dsh_plugin` 的
   Node 代码管理；Python 的 `jobflow` 只认 Run 目录，不读 `task.json`。
2. **`run.json` + 各功能的 `state.json` 是唯一真相。** 没有数据库、没有服务端
   内存状态；页面刷新、进程重启、命令行接手，读的都是这两层文件。
3. **分组只认完整列名，映射只认字段表并要人确认。** 系统不会因为「这两列
   看起来意思一样」就把两张表并成一组。

---

## 1 全貌

### 1.1 dsh-auditor 是什么

`dsh-auditor` 是整套东西的名字，落到代码里是两半：

- **DSH 插件**：`dsh_plugin/journal-workbench/`。负责页面、HTTP 路由、
  工作区存储、后台进程、叫醒复核会话。
- **Python 引擎**：仓库根下的 `jobflow/`、`features/`、`core/`、`journal_io/`、
  `accounting_domain/`。银行匹配算法也在 `features/bank_match/matcher/` 里，
  和功能同目录。负责读表、判定、阶段机、产物。

插件不包含 Python 业务代码；Python 引擎也不知道页面长什么样。两边只通过两样东西
握手：**命令行**和**磁盘上的 job 目录**。

### 1.2 三个入口，一套引擎

| 入口 | 谁用 | 怎么进 | 实际做什么 |
|---|---|---|---|
| **页面** | 人 | DSH 左侧边栏「审计工作台」 | 建工作区、加资料、起跑、看阶段、复核、下载 |
| **命令行** | 人、脚本 | `python journal.py ...` / `journal.bat ...` | 直接建 job、跑阶段、看状态、交结论 |
| **agent 工具** | 复核会话里的 agent | `journal_features` / `journal_start` / `journal_next` / `journal_submit` / `journal_report` 等 | 和命令行同一套 `ops`，只是排版成给模型看的文本 |

三个入口**不重复实现业务**：页面按钮最终也是 spawn 一个 `python journal.py`
子进程；agent 工具走同样的 `ops.js`；命令行直接调 `jobflow.Job`。

### 1.3 代码分层

```
┌──────────────────────────────────────────────────────────────┐
│ 入口层                                                       │
│   dsh_plugin/journal-workbench/client.js   页面（手写 h()）  │
│   dsh_plugin/journal-workbench/src/*.js    路由 / 工作区 / 工具│
│   journal.py / journal.bat                 命令行入口         │
└───────────────────────────┬──────────────────────────────────┘
                            │ spawn / HTTP
┌───────────────────────────▼──────────────────────────────────┐
│ 编排层  jobflow                                              │
│   Feature / Stage / Ctx / Job / state.json / decisions        │
└───────────────────────────┬──────────────────────────────────┘
                            │ 阶段函数
┌───────────────────────────▼──────────────────────────────────┐
│ 功能层  features/<id>/                                       │
│   __init__.py  阶段链 + 契约                                 │
│   stages.py    本功能独有的阶段实现                           │
│   engine.py    算法适配（可选）                               │
│   bank_match/matcher/ 银行匹配算法（随功能目录走）            │
└───────────────────────────┬──────────────────────────────────┘
                            │ 共用能力
┌───────────────────────────▼──────────────────────────────────┐
│ 共用层                                                       │
│   core/ledger/      读表、业务分类、复核面、接上游             │
│   core/classify/    桶表、桶规则、分类器、机械凭证约束         │
│   core/nn/          模型推理与交付物                           │
│   journal_io/       字段契约、读表/写表、扫描/分组、银行探针   │
│   accounting_domain/ 会计常量、科目归一                        │
└──────────────────────────────────────────────────────────────┘
```

几条依赖规矩：

- `features/*` 之间**不互相 import**。要复用读表、判桶、复核，从 `core/ledger`
  拿。
- `journal_io` 只做数据契约与读写，不做业务判断。
- `features/declarations.py` 是**纯数据**，不 import 业务代码。配置页每问一次
  「缺哪些字段」都读它，不能为此把 torch 拉起来。
- `tools/train/` 只在训练时用，运行时不许 import。
- 插件不打包 Python 业务代码；引擎不依赖页面。

### 1.4 一次「开始处理」的请求路径

以页面为例：

```
client.js  startFeature(featureId)
  │  从当前工作区的 datasets 拼输入，只取这个功能 needs 的资料：
  │    inputs[{role, file, options}]
  │    mapping（账）
  │    bank_groups（流水的组映射 + 每张表）
  │    task=task_...
  ▼
POST /plugin/journal/start
  ▼
src/ops.js  startRaw()
  │  1. 查同一工作区、同一功能有没有没跑完的运行
  │  2. 拼命令：
  │       journal create <文件...> --feature <id>
  │         --input <role>=<文件> ...
  │         --option task=<工作区 id>
  │         --option prepared=<已解析账目录>
  │         --option bank_groups=<JSON>
  │         --mapping <JSON>
  │  3. runner 后台 spawn：journal resume <run_id>
  ▼
返回 run_id（页面立即拿到，不阻塞）
  ▼
jobflow.Run.advance()
  └─ 按 plan 补前置，逐功能跑阶段；一个功能停复核就停
```

关键点：**页面点「开始」不会同步等在 Python 里。** `create` 只建 Run 目录、
`run.json`、共享 `source/` 和计划里的功能目录，真正的 `advance` 在后台进程里跑。
所以页面能马上显示功能线步骤，也能关掉页面而不停进程。

---

## 2 资料接入：File → Sheet → Group → Dataset → Feature

### 2.1 为什么不是「一个文件 = 一种资料」

真实工作簿经常长这样：

- 一个文件里同时有 1 月、2 月的序时账，另有一张银行流水，还有一张「说明」页；
- 12 个月的流水是 12 张 sheet，列名完全一样；
- 招行和工行的流水在同一个工作区里，但列名不同；
- 同一份流水文件既可能给「银行流水合并」用，也可能被别的功能引用。

如果按「文件 → 类型」存，只有两种结局：要么一个文件只能选一种类型，剩下的表
被丢掉；要么把整份文件塞给每个功能，让每个功能自己猜该读哪张表。两种都会导致
同一条数据在不同功能里被读出不同结果，而且不报错。

所以类型不贴在文件上，**贴在字段组上**。

### 2.2 五层各是什么

| 层 | 是什么 | 谁的属性 | 是否落盘 |
|---|---|---|---|
| **File** | 物理文件 | 文件名、sha256、字节数 | 是，`<ws>/files/`，一份文件只存一次 |
| **Sheet** | 文件 × sheet | 表头在第几行、占几行、是否参与、是否隐藏、原始列名 | 是，`task.json` 的 `sheets[]` |
| **Group** | 一组列名完全相同的 Sheet | 完整列名、类型、映射 | 是，`task.json` 的 `groups[]` |
| **Dataset** | 某类资料的全部组和表 | 由 kind 派生 | 否，读 `task.json` 时现算 |
| **Feature** | 功能 | 要哪些资料、哪些字段、依赖谁 | 是，`features/declarations.py` |

血缘是单向的：

```
Dataset（某类）
  └─ Group（一个或多个）
       └─ Sheet（一张或多张）
            └─ File（一份）
```

### 2.3 扫描：只读表头，不读整表

加资料的第一步是 `scan`，不是 `read`。

`scan` 对每个文件、每张 sheet 只做三件事：

1. 读表头区（前 30 行，另加几行看「表头下面有没有数据」）；
2. 找表头在第几行（0 基），给出 `confident`；
3. 读出列名，按完整列名归组。

它**不选类型、不出映射、不建工作区、不读整张表**。因为这时用户还没说
「这是什么」，能确定的只有结构。

一个 sheet 的扫描结果大致是：

```json
{
  "file": "混排.xlsx",
  "sheet": "1月",
  "header_row": 3,
  "header_rows": 1,
  "confident": true,
  "columns": ["凭证号", "制单日期", "一级科目", "明细科目", "摘要",
              "借方金额", "贷方金额", "制单人"],
  "rows_head": 2,
  "samples": [["记-1", "2025-01-05", "银行存款", "银行存款-建行",
               "收款", "100", "0", "张三"]],
  "group": 0,
  "group_id": "a1b2c3d4",
  "reason": ""
}
```

几个容易误读的地方：

- `header_row` 是 **0 基**。`3` 表示 Excel 第 4 行。页面上显示的行号是 1 基，
  落盘和计划里是 0 基。
- `header_rows` 默认 1。双层表头不会自动猜，要人在页面上指定；自动探测只找
  一行表头。
- `confident=false` 不是「读不了」，是「没把握，先核对表头行」。坏文件、空表、
  表头越界会带 `error` / `reason`，不中断整批扫描，也不进组。
- `group_id` 是**这次扫描**的 UI key；保存时按 `kind + signature` 重新生成
  `g_...`。组的身份是 `signature`，不是这个 id。
- 扫描阶段不认类型，所以表头词表用的是「账 + 流水」的并集；宁可多认一行让
  人核对，也不要用半个词表把真正的表头漏过去。

改表头行时页面走 `rescan`：只重扫这一张，带上覆盖项
`{"文件!sheet": {"header_row": 3, "header_rows": 1}}`，不重新选类型，也不读
整表。

### 2.4 分组：硬分组

分组的规则只有一句：

> **完整列名集合一模一样，才是同一个结构。**

实现上：

1. 列名做 NFKC（全半角统一）+ 去首尾空白；
2. 排序后序列化成 `signature`；
3. `signature` 相同 → 同一组。

所以：

- 列的顺序可以不同。`凭证号, 日期, 金额` 和 `日期, 凭证号, 金额` 是同一组，
  读的时候按第一张表的列序对齐。
- 列名差一个字就不是同一组。`借方金额` 和 `借方发生额`、`金额` 和 `税额`，
  哪怕只差一两个字，也可能是完全不同的口径。
- 映射出来的标准字段有重叠**不算**同组。两张表都映射到 `debit`，不代表它们
  能上下拼。
- `include=false` 只影响某张表参不参与，不拆组。汇总页、封面页可以留在组里
  但不参与。
- 隐藏 sheet 只标记 `hidden`，是否参与仍由 `include` 决定。

`scan` 返回的组长这样：

```json
{
  "id": "a1b2c3d4",
  "signature": "[\"一级科目\", \"借方金额\", \"凭证号\", ...]",
  "columns": ["凭证号", "制单日期", "一级科目", "明细科目", "摘要",
              "借方金额", "贷方金额", "制单人"],
  "sheets": ["混排.xlsx!1月", "混排.xlsx!2月"],
  "files": ["混排.xlsx"],
  "count": 2,
  "hidden": 0,
  "confident": 2
}
```

### 2.5 例：一份混排工作簿怎么变成两份资料

下面这个例子是**构造**的，用来说明结构；文件叫 `混排.xlsx`，7.5KB：

| sheet | 内容 | 表头行 | 列数 |
|---|---|---|---:|
| `1月` | 序时账 1 月 | 第 4 行（`header_row=3`） | 8 |
| `2月` | 序时账 2 月 | 第 4 行 | 8 |
| `流水` | 银行流水 | 第 4 行 | 7 |
| `说明` | 本文件说明 | 第 1 行 | 1 |

第 1 步，`scan` 扫出 3 组：

| 组 | 包含的 sheet | 为什么一组 |
|---|---|---|
| g1 | `1月`、`2月` | 8 个列名完全一样 |
| g2 | `流水` | 7 个列名，和账不同 |
| g3 | `说明` | 只有一列说明文字 |

第 2 步，人在页面上选：

- g1 → 序时账
- g2 → 银行流水
- g3 → 忽略

第 3 步，每组各配一次映射。g1 的映射（节选）：

```json
{
  "voucher_id": "凭证号",
  "date": "制单日期",
  "subject_l1": "一级科目",
  "subject_l2": "明细科目",
  "summary": "摘要",
  "debit": "借方金额",
  "credit": "贷方金额",
  "maker": "制单人"
}
```

g2 的映射（节选）：

```json
{
  "tx_date": "交易日期",
  "account": "账号",
  "counterparty": "交易方名称",
  "income": "贷方金额",
  "expense": "借方金额",
  "summary": "摘要",
  "serial_no": "流水号"
}
```

第 4 步，保存。落盘结果是：

```
<ws>/
├─ task.json
├─ files/
│  └─ 混排.xlsx                  ← 只存一份
└─ ledger/
   ├─ prepare.json
   └─ prepared/
      ├─ raw.parquet             ← 4 行（1 月 2 行 + 2 月 2 行）
      ├─ schema.json
      ├─ combo.parquet
      └─ combo.json
```

`task.json` 里：

- `files[]`：1 项；
- `sheets[]`：3 项（1 月、2 月、流水；说明页没提交，不在里面）；
- `groups[]`：2 项（ledger 一组、bank 一组）；
- 没有 `datasets[]`。

页面/起跑时派生出的 `datasets`：

| Dataset | 由哪些组 | 包含的表 | 行数 |
|---|---|---|---|
| ledger | g1 | 1 月、2 月 | 4 |
| bank | g2 | 流水 | 2 |

这个例子说明了两件事：

1. **一份文件可以同时进两个 Dataset**，因为类型贴在组上，不贴文件。
2. **同组的多张表映射只配一次**，因为映射属于 Group，不属于 Sheet。

### 2.6 类型与字段门槛

类型只有三种：

| kind | 中文 | 读表字段空间 | 多表支持 |
|---|---|---|---|
| `ledger` | 序时账 | `journal_io/fields.py` | 同表头可上下拼（多 sheet；列名不同不拼） |
| `bank` | 银行流水 | `journal_io/bank.py` | 可多文件 / 多 sheet，多银行 / 多月 |
| `purchase` | 采购明细 | `journal_io/fields.py` | 可多文件（功能未接入） |

每种类型的**必须字段**不是手写常量，而是所有需要这类资料的功能声明的并集
（`features/declarations.py` 的 `gate_of`）：

| kind | 必须字段 | 来源 |
|---|---|---|
| ledger | `voucher_id`、`date`、`subject_l1`、`subject_l2`、`debit`、`credit`、`summary`、`maker` | contra + cleaning + cashflow + entry_test + bank_match 的并集 |
| bank | `tx_date`、`account`、`counterparty`、`income`、`expense` | bank_merge + bank_match 的并集 |
| purchase | `item`、`qty`、`price` | cost（尚未接入） |

为什么是并集、不按「这次只跑哪个功能」降级：

- 缺摘要的账，清洗会把整本判成「未分类」；
- 缺明细科目的账，银行核对会把多个账户并成一个「未分类」；
- 缺制单人的账，分录测试的「谁做的」这一维整片空掉。

这些都不是「效果差一点」，而是结果不可用。所以工作区门槛是任务级的，缺了就
建不出来。**不做「部分字段就绪即可运行」**。

可选字段不拦。比如 `currency`、`amount_orig`、`period` 缺了也能跑，只是少
一些信息。

### 2.7 映射：列名的纯函数，但要人确认

类型定了以后，`map` 只做一件事：拿列名清单和该类型的字段表，算出
`canonical → 原始列名` 的映射，并报出缺了哪些必须字段。

它**不读文件**。这是刻意的：

- 加资料时已经扫过表头，没必要为了认列再打开一次；
- 同一个组的所有 Sheet 共用一份映射，改一次全组生效；
- 服务端保存前用同一份纯函数验门槛，页面和 API 不会各算一套。

自动识别不是「语义理解」：它先按字段表的精确别名匹配，再按别名子串匹配，
别名越长越优先，最后排除明显冲突的列。识别结果会摆在页面上，人可以改。
真正决定读哪一列的，是**人确认后的 group.mapping**。

### 2.8 保存：整批校验、不写半批、一份文件只存一次

`POST /plugin/journal/tasks` 的保存顺序：

```
① 整批校验（还没复制任何文件）
   - 已有工作区：本次要加的 kind 不能和已有 kind 重复
   - 同一批里 kind + signature 相同的组合并
   - 账：合并后最多一个组
   - 每组：映射指向的列必须在这组里；必须字段不能缺
② 复制文件
   - 一个物理文件只存一份（按源路径缓存）
   - 同名但内容不同 → 文件名加 _2
③ 落 sheets / groups
   - 同一工作区里同 kind + 同 signature 并成一组
   - 新文件的 sheet 记录表头行、是否参与、列名
④ 如果有序时账：配账
   - 写 ledger/prepare.json
   - journal prepare --plan ... --out ... --gate
   - 失败 → 这份账的组合标 ok=false，保存整体失败
⑤ 全部成功后才写 task.json
```

失败时：

- 本次复制进来的文件删掉；
- 新工作区连目录一起删掉，不留空壳；
- 已有工作区的 `task.json` 一个字节都不动。

几条硬规则：

- **同类资料，一个工作区只能有一份。** 已经有银行流水，再加一批银行流水 →
  整批拒绝，提示新建工作区。不做「追加」和「替换」两套分支。
- **账只允许同表头 union。** 同一批里出现两个列名不同的账组 → 整批拒绝。
  服务端文案是：

  > 账只支持同表头（完整列名一模一样）的多张表。列名不同就是不同结构，
  > 不做语义合并（只差一两个字也可能语义完全不同）。请先把账导出成同一套
  > 列名，或分开建工作区。

- 页面也做同一道拦截：已经有一组账时，别的组不能再选「序时账」，按钮置灰。
  服务端仍然再拦一次，防止直连 API 绕过。

### 2.9 配账：prepare.json 与 prepared/

保存工作区时，如果有序时账，会顺手做一次「配账」：

```
<ws>/ledger/prepare.json      ← 人确认过的读法
<ws>/ledger/prepared/
  ├─ raw.parquet              ← 解析后的账（列有类型、凭证号不丢前导零）
  ├─ schema.json              ← 映射、列名、引擎、表头行
  ├─ combo.parquet            ← 每张凭证的科目组合
  ├─ combo.json               ← 组合汇总
  └─ unknown_subjects.json    ← 归一化后仍对不上的科目（有才写）
```

`prepare.json` 的形状：

```json
{
  "kind": "ledger",
  "sheets": [
    {
      "file": "<ws>/files/混排.xlsx",
      "sheet": "1月",
      "header_row": 3,
      "header_rows": 1
    },
    {
      "file": "<ws>/files/混排.xlsx",
      "sheet": "2月",
      "header_row": 3,
      "header_rows": 1
    }
  ],
  "mapping": {
    "voucher_id": "凭证号",
    "date": "制单日期",
    "subject_l1": "一级科目",
    "subject_l2": "明细科目",
    "summary": "摘要",
    "debit": "借方金额",
    "credit": "贷方金额",
    "maker": "制单人"
  }
}
```

`journal prepare --plan` 会：

1. 按 `sheets[]` 逐张读，`header_row` 必须显式给；没给就是「没确认」，
   直接报错，不再探一遍；
2. 校验所有表的列名集合与第一张一致；不一致就拒绝，**不做语义合并**；
3. 按第一张表的列序纵向拼接；
4. 一级科目归一化（这一步是全局会计口径，只做一次）；
5. 写 `raw.parquet/schema.json`，再算 `combo`。

注意两个「不是」：

- `combo` **不是**业务分类。它只是「这张凭证由哪些科目、借贷方向组成」，
  给页面看模式、给对方科目分析用；业务桶是后面 `clean` 阶段才判的。
- `prepared` **不是**某次运行的产物。它是工作区的配置快照。真正运行的时候，
  `read` 阶段会把这份快照载入、归一、再复制进 job 自己的 `out/read/`。所以
  job 仍然是自包含的，不依赖工作区目录以后还在不在。

配账在保存工作区时做一次；之后四个账务功能起跑时，页面把
`options.prepared=<ws>/ledger/prepared` 传给 `journal create`，`read` 阶段直接读
parquet，不再解析 xlsx。页面上的「重算」可以显式再配一次账，但正常起跑不会重复
解析。这保证同一份账在所有功能里认的是同一套列。

### 2.10 资料接入明确不做的四件事

1. **不做跨表头 union。** 列名不同就是不同结构。要一起分析，先在源系统导出成
   同一套列名，或分开建工作区。
2. **不做语义匹配 / 标准列。** 不因为「金额」和「税额」都像金额列就把它们
   当成一回事；也不因为「借方」和「借方发生额」只差两个字就合并。
3. **不做部分字段就绪。** 门槛是并集，不能按功能降级。
4. **不做同类资料追加 / 替换。** 要补数据或换数据，新建工作区，一次传齐。

这四条不是「暂时没做」，是当前产品边界。它们牺牲的是「少建一个工作区」的
方便，换来的是**不会在用户不知情时把不同口径的表拼在一起**。

---

## 3 工作区

### 3.1 工作区是什么

工作区 = **一次分析的全部资料 + 配置 + 运行记录的归属**。

- 它由插件层管理，目录在 `_storage_jobs/.tasks/<task_id>/`。
- `task_id` 形如 `task_mxiwn47q_xu7l`：`task_` + base36 时间戳 + 4 位随机。
- 它长期存在；同一份资料上可以跑很多次功能，每次运行是它 `jobs/` 下的一个
  job 目录。没有工作区的命令行 / agent 运行放在 `.standalone/`，是唯一的例外。
- Python 引擎不知道工作区。起跑时它只收到：文件路径、映射、`bank_groups`、
  `prepared` 路径、以及只用于归属的 `--option task=<id>`。

这解释了为什么 `task.json` 在 Python 里搜不到读取代码：**它不是引擎的配置，
是插件的账本**。

### 3.2 task.json 逐字段

| 字段 | 内容 | 谁用 |
|---|---|---|
| `id` | `task_...` | 页面、起跑、归属 |
| `name` | 工作区名字 | 页面 |
| `created_at` | 创建时间 | 页面排序 |
| `sha256` | 第一份文件的 sha（老兼容） | 只用于老运行按账匹配；v8 不作为身份 |
| `files[]` | 物理文件：id、filename、path、bytes、sha256 | 页面、起跑 |
| `sheets[]` | 文件 × sheet：id、file、name、header_row、header_rows、include、hidden、columns | 配账、派生、起跑 |
| `groups[]` | 组：id、kind、signature、columns、mapping、sheets[] | 门槛、映射、派生、起跑 |
| `prepared{}` | 按 kind 的配账结果（当前只有 ledger） | 页面、起跑 |
| `session` | 这个工作区绑的复核会话 id | 插件叫醒 |
| `session_preset` | 建会话时用的 preset | 插件换会话 |

一个节选（数值来自上面的构造例子）：

```json
{
  "id": "task_mxiwn47q_xu7l",
  "name": "混排资料",
  "created_at": "2026-12-11T11:30:44.631Z",
  "files": [
    {
      "id": "f_53f1e819",
      "filename": "混排.xlsx",
      "path": "<ws>/files/混排.xlsx",
      "bytes": 7534,
      "sha256": "311853d72f828839..."
    }
  ],
  "sheets": [
    {
      "id": "s_8c281a14",
      "file": "f_53f1e819",
      "name": "1月",
      "header_row": 3,
      "header_rows": 1,
      "include": true,
      "hidden": false,
      "columns": ["凭证号", "制单日期", "一级科目", "明细科目",
                  "摘要", "借方金额", "贷方金额", "制单人"]
    }
  ],
  "groups": [
    {
      "id": "g_be17011f",
      "kind": "ledger",
      "signature": "[\"一级科目\", \"借方金额\", ...]",
      "columns": ["凭证号", "制单日期", "一级科目", "明细科目",
                  "摘要", "借方金额", "贷方金额", "制单人"],
      "mapping": {
        "voucher_id": "凭证号",
        "date": "制单日期",
        "subject_l1": "一级科目",
        "subject_l2": "明细科目",
        "summary": "摘要",
        "debit": "借方金额",
        "credit": "贷方金额",
        "maker": "制单人"
      },
      "sheets": ["s_8c281a14", "s_cb61eaa0"]
    }
  ],
  "prepared": {
    "ledger": {
      "prepared": {"at": "2026-12-11T11:30:47.870Z", "rows": 4},
      "combo": {"ok": true, "rows": 4, "vouchers": 2,
                "l1_patterns": 2, "l1l2_patterns": 2},
      "unknown": [],
      "standard": ["...（标准一级科目清单）"]
    }
  }
}
```

注意：

- **没有 `datasets[]`。** 新形状只存 `files/sheets/groups`，Dataset 是派生视图。
- `sha256` 是历史兼容字段，不是工作区身份。同一份账建两个工作区时，两个
  `sha256` 会一样，但它们是两个工作区。
- `standard` 很长（标准一级科目清单），页面用它做科目别名下拉；它不是业务
  结果。
- `session` 是插件层字段，Python 不读。

### 3.3 工作区目录

```
_storage_jobs/.tasks/task_mxiwn47q_xu7l/
├─ task.json
├─ files/
│  └─ 混排.xlsx
├─ uploads/                       ← 上传暂存；保存成功后整批删除
├─ ledger/
│  ├─ prepare.json
│  └─ prepared/
│     ├─ raw.parquet
│     ├─ schema.json
│     ├─ combo.parquet
│     ├─ combo.json
│     └─ unknown_subjects.json    ← 有对不上的科目才出现
└─ jobs/
   └─ 20261212_101500_a1b2c3/     ← 一次运行（一条功能线）
      ├─ run.json
      ├─ source/                  ← 这条线只一份
      └─ features/
         ├─ contra/               ← 功能运行：state/out/reviews/decisions
         └─ cleaning/
```

工作区里没有功能内部的阶段状态；这些在 `jobs/<run_id>/features/<功能>/`。
但**运行现在归属工作区**：删工作区会连它名下的运行一起删，不再按 `options.task`
去根目录找兄弟目录。这是「工作区长期、一条线一次运行」的目录化。

### 3.4 Dataset 是派生视图

`tasks.js` 的 `datasetsOf(doc)` 在页面/起跑时把 `groups` 按 kind 摊开：

- 每个 kind 一个 Dataset；
- 一个 Dataset 的 `files[]` 是该 kind 所有组里 `include` 的 sheet 所在的文件；
- 每份文件的 `options.sheets[sheet]` 带 `header_row/header_rows/include/mapping`；
- `groups[]` 带每个组的 mapping 和每张表的读法；
- `mapping` 是第一个非空组映射的摘要（给老调用方）；
- `prepared` 来自 `task.json.prepared[kind]`。

以混排例子为例，派生出来是：

```json
{
  "kind": "ledger",
  "files": [
    {
      "filename": "混排.xlsx",
      "file": "<ws>/files/混排.xlsx",
      "options": {
        "sheets": {
          "1月": {"header_row": 3, "mapping": {"voucher_id": "凭证号", "...": "..."}},
          "2月": {"header_row": 3, "mapping": {"voucher_id": "凭证号", "...": "..."}}
        }
      }
    }
  ],
  "groups": [
    {
      "mapping": {"voucher_id": "凭证号", "...": "..."},
      "sheets": [
        {"file": "混排.xlsx", "sheet": "1月", "header_row": 3,
         "header_rows": 1, "include": true},
        {"file": "混排.xlsx", "sheet": "2月", "header_row": 3,
         "header_rows": 1, "include": true}
      ]
    }
  ],
  "group_count": 1,
  "prepared": {"at": "...", "rows": 4}
}
```

`Dataset` 不是磁盘上的一份表，也不是 `task.json` 的一个数组。它只是页面和起跑
共用的一个派生 JSON。删掉/改掉这个派生逻辑，数据本身不受影响。

### 3.5 一类资料只能有一份 Dataset

规则：

- 每个工作区，每类资料最多一份 Dataset；
- 一份 Dataset 可以由多个文件、多个组组成：
  - 账：一个组，组里可以有多张同表头的表（1 月、2 月……）；
  - 流水：多个组（招行、工行、不同表头），每组一个映射；
- 已经有某类资料，再想加同类 → 整批拒绝，新建工作区。

为什么账只允许一个组、流水允许多个组：

- 账的拼接是**物理拼接**：同表头直接上下拼，没有语义归一化层。不同表头的账
  拼在一起，只能靠猜列义，所以不做。
- 流水有一个明确的**归一化层**（`bank_merge`）：每组按自己确认的映射落到
  同一组规范列，再合并。不同银行的表头天然不同，所以允许多组。

这是两条不同的数据处理路径，不是双标。

### 3.6 删除与复核会话

**删除工作区是真删。** `tasks.remove` 会：

1. 删 `<ws>/` 整个目录（含 `files/`、`uploads/`、`prepared/`、`jobs/`）；
2. 再补删旧布局里 `options.task === task_id` 的根目录 job；
3. 返回释放的字节数。

没有回收站。旧版本曾经把删除的东西挪进 `_storage_jobs/.trash/`，但页面没有
恢复入口，东西只是换个地方继续占空间；现在只保留「删干净」这一条路，误删靠
页面两次确认挡。

两个边界：

- 没有工作区的 `.standalone/` 运行不会被工作区删除带走；它们仍可用
  `journal report` 打开。
- `.lessons` 不随工作区删除；它是跨工作区共享的复核经验。

**一个工作区绑一个复核会话。** 第一次停到复核位时，插件建一个会话，把 id 写进
`task.json.session`；同一工作区的清洗、现金流、分录测试都用这个会话，换工作区
才换会话。这样同一份账的复核口径不用重复讲。

---

## 4 一次运行：Run + jobflow

### 4.0 Run 与 FeatureRun

`jobflow.Run` 是外层：一条功能线的一次尝试。`jobflow.Job` 是内层：某个功能自己的
阶段机。两层职责不同，不把阶段拍平：

```text
Run（run.json）
├─ pipeline: contra / bank_merge
├─ plan:     [contra, cleaning]           # 按 upstream_required 拓扑排序
├─ source/                                 # 这条线只存一份
└─ features/
   ├─ contra/    Job：state.json + reviews + decisions + out
   └─ cleaning/  Job：state.json + reviews + decisions + out
```

- `Run.create("cleaning", …)` 会把 `contra` 一并放进 `plan`；起 cleaning 先跑 contra，
  停在 contra 的 AI 阶段，提交后再继续 cleaning。
- 同一条线、同一份输入的新功能并进已有 Run（cleaning 跑完后加 cashflow）；
  同一个功能跑完再点一次则新建一次尝试，旧结果保留。
- 输入按 `feature.needs` 裁：`bank_merge` 只要流水，账不会进它的 source，也不进
  它的阶段哈希。
- `Run.submit` 按 stage 找到所属功能，交给内层 `Job.submit`，然后继续下一个功能。
- 页面上一个 Run 一个 job 卡片；`scan_jobs` 对 Run 返回一行，功能状态在 `features[]`。

### 4.1 Feature / Stage / Ctx

一个功能在代码里是一个 `Feature`：

```python
Feature(
    id="cleaning",
    name="序时账清洗",
    needs=("ledger",),
    fields={"ledger": FieldNeed(required=(...), optional=(...))},
    upstream_required=("contra",),
    stages=(
        Stage(id="read", title="载入序时账", actor="program", run=run_read),
        Stage(id="link", title="接入对方科目分析", actor="program",
              run=s.run_link_contra, enabled=has_upstream),
        Stage(id="clean", title="业务分类", actor="program", run=run_clean),
        Stage(id="review_bucket", title="复核业务分类", actor="ai",
              review=review_items),
        Stage(id="export", title="写回并导出", actor="program", run=s.run_export),
    ),
    exports=({"key": "result", "label": "业务分类结果", "stage": "export"},),
)
```

- `needs`：要哪几类资料，顺序即推荐上传顺序，也是 jobflow 的输入角色。
- `fields`：每类资料的必须/可选字段。必须字段进工作区门槛。
- `upstream_required` / `upstream_optional`：依赖哪些功能。
- `stages`：顺序即执行顺序。
- `exports`：可下载产物的 key 和所在阶段。

`Stage` 有两种 actor：

| actor | 谁执行 | 怎么结束 |
|---|---|---|
| `program` | Python 函数 `run(ctx)` | 返回 `StageResult`，阶段 done |
| `ai` | 不执行；只产出 `ReviewRequest` | 有待办 → awaiting；没有 → done；结论交回 → done |

`Ctx` 是阶段唯一应该碰的上下文：

- `ctx.source` / `ctx.input(role)`：原件；
- `ctx.out(name)` / `ctx.save(...)`：本阶段产物；
- `ctx.load(name, stage)`：读上游阶段产物；
- `ctx.facts(stage)` / `ctx.decisions(stage)`：读上游事实/结论；
- `ctx.journal`：已载入的账。

阶段代码不应该自己去拼 `job.dir` 下的路径；这样目录结构变了只改 `jobflow`，
不用改每个功能。

### 4.2 阶段链

| 功能 | 阶段链 | AI 停靠点 |
|---|---|---|
| `contra` 对方科目分析 | `read → analyze → review_pattern → export` | `review_pattern` |
| `cleaning` 序时账清洗 | `read → link → clean → review_bucket → export` | `review_bucket` |
| `cashflow` 现金流量表 | `link → read → clean → review_bucket → judge → review_cf → export` | `review_bucket`、`review_cf` |
| `entry_test` 会计分录测试 | `link → read → integrity → profile → detect → review_leads → export` | `review_leads` |
| `bank_merge` 银行流水合并 | `read → export` | 无 |
| `bank_match` 银行流水匹配 | `link → read → match → review_unmatched → export` | `review_unmatched` |
| `cost` 成本计算 | 未接入 | — |

`cashflow` 和 `entry_test` 的 `link` / `read` 是条件阶段：

- 有上游（`options.upstream`）→ `link` 跑，`read`（和 `clean`）跳过；
- 没有上游 → `link` 跳过，`read/clean` 自己跑。

`cleaning` 的 `link` 只接对方科目的行表，**不跳读表**：它自己读账，`link`
只把 `contra_rows.parquet` 搬进来留给下游分录测试。

`bank_match` 的 `link` 是硬要求：没有「银行流水合并」的产物，直接报错，
不会自己读流水原件。

### 4.3 FeatureRun.advance 的伪代码

```python
def advance():
    state.status = "running"
    for stage in feature.stages:
        current = state.stages.get(stage.id, {})

        # 1. 这条链路已经被上游做过了
        if not stage.active(ctx):
            mark skipped
            continue

        # 2. 程序阶段
        if stage.actor == "program":
            want = hash(input, options, deps, hash_extra)
            if current.status in ("done", "skipped") and current.hash == want:
                continue
            result = stage.run(ctx)
            save status=done, hash=want, facts, artifacts
            continue

        # 3. AI 阶段
        upstream = hash(dep stages)
        decision = hash(decisions/<stage>.json)
        if current.status == "done" \
           and current.upstream == upstream \
           and current.hash == decision:
            continue
        request = stage.review(ctx)
        if not request.items:
            save status=done, note="无需复核"
            continue
        write reviews/<stage>.request.json
        save status=awaiting, upstream, facts.count
        state.status = "awaiting_review"
        return next_action()

    state.status = "done"
```

这段伪代码解释了大部分行为：

- **同一输入 + 同一结论 = 同一产物**，所以 resume 时已完成的程序阶段按哈希
  跳过，不会重算。
- AI 阶段不是按输入哈希跳过，而是按「上游指纹 + decision 文件哈希」跳过。
  上游变了，或者结论文件被换了，它就重新打开。
- `skipped` 也算 program done，所以一条被上游做过的链路不会反复提示。

`Run.advance` 只做一层很薄的编排：

```python
def advance():
    run.status = "running"
    for fid in run.plan:                 # 拓扑序：前置在前
        child = run.ensure_feature(fid)  # 目录 + 输入 + upstream 都在这建
        child.advance()
        if child.status == "awaiting_review":
            run.status = "awaiting_review"
            run.current = fid
            return run.next_action()
        if child.status in ("failed", "aborted"):
            run.status = child.status
            return run.next_action()
    run.status = "done"
```

### 4.4 状态

Run 和 FeatureRun 用同一组状态；Run 的 `status` 表示整条线，FeatureRun 的表示
当前功能。Run 停在哪个功能由 `current` 指出。

| 状态 | 含义 |
|---|---|
| `created` | 刚建目录，还没跑 |
| `running` | 正在跑 |
| `awaiting_review` | 停在 AI 阶段，等结论 |
| `done` | 全部阶段完成 |
| `failed` | 某个阶段抛错；`error` 有阶段名和异常 |
| `aborted` | 人按了中止；`resume` 可从断点继续 |

阶段 `status`：

| 状态 | 含义 |
|---|---|
| `pending` | 没跑过（只在 summary 里合成，不落盘） |
| `done` | 完成 |
| `skipped` | 被 `enabled` 关掉，或上游已做过 |
| `awaiting` | AI 阶段待办已写，等结论 |
| `failed` | 该阶段抛错 |
| `aborted` | 中止时把正在等/跑的阶段标成中止 |

`state.json` 的写入是原子的：先写临时文件，再 `os.replace`；读的时候遇到
「正好在替换」会重试。这是没有数据库也能让页面和后台进程同时读写的原因。

### 4.5 哈希与 resume

程序阶段的哈希：

```
hash = H(
  input_signature,
  hashed_options,
  [每个 depends_on 的哈希],
  hash_extra（如果声明了）
)
```

其中：

- `input_signature`：
  - 单文件：`input.sha256`；
  - 多文件：`H([(role, sha256), ...])`，任何一份换掉都会变。
- `hashed_options`：`options` 去掉 `max_review`、`task`。这两个一个只影响
  复核面，一个只影响归属，不该让业务阶段全量重跑。
- `depends_on`：程序依赖取阶段 `hash`；AI 依赖取 decision 文件哈希。
- `hash_extra`：
  - `read` 用 `prepared_signature`（工作区 `raw.parquet` 的内容哈希）；
  - 接上游的 `link` 用 `upstream_signature`（上游阶段哈希 + 结论哈希）；
  - 对方科目接清洗用 `contra_signature`（导出哈希 + 模式定案哈希）。

AI 阶段的 `state.hash` 是 decision 文件的 SHA-256；`state.upstream` 是依赖链的
指纹。这两个一起决定「这个结论是不是还对当前输入有效」。

几个实际后果：

- 同一份 job 再 `resume` 一次，什么都不改 → 所有程序阶段哈希相同，AI 阶段
  decision 哈希相同，一路跳过，状态保持 done。
- 改了 `review_pattern.json` 里一条方案 → decision 哈希变 → `review_pattern`
  重新打开；`export` 依赖它，也重算；`read/analyze` 不重算。
- 工作区重新配账，`raw.parquet` 变了 → `read.hash` 变 → 下游全部重算。
- 上游清洗改了桶 → `upstream_signature` 变 → 下游 `link` 重跑 → 下游的
  `review_bucket` 因为 `upstream` 变了重新打开。

### 4.6 AI 阶段：待办与结论

AI 阶段不执行任何判定，只产出 `ReviewRequest`：

```python
ReviewRequest(
    items=[...],          # 每条至少有一个 key
    value_enum=[...],     # 合法取值；空表示不校验
    help="...",           # 一句话说清要你做什么
    key_name="key",       # key 的含义
    truncated=False,      # 是否被上限截断
)
```

`advance` 把它落成 `reviews/<stage>.request.json`：

```json
{
  "stage": "review_pattern",
  "help": "多借多贷的凭证，算法穷举出几种同样成立的配对……",
  "key_name": "模式",
  "value_enum": ["1", "2", "3"],
  "count": 25,
  "truncated": true,
  "how_to_submit": {
    "format": {"schema_version": 1, "stage": "review_pattern",
               "decisions": [{"key": "<key>", "value": "<value>", "note": "依据"}]},
    "command": "journal submit <job_id> --file decisions.json"
  },
  "items": [
    {"key": "p5b2a4695", "为什么要看": "143 张凭证；……", "候选方案": ["方案1…", "方案2…"]}
  ]
}
```

结论落成 `decisions/<stage>.json`：

```json
{
  "schema_version": 1,
  "stage": "review_pattern",
  "submitted_at": "2026-12-05 17:45:04",
  "accepted": 1,
  "rejected": [],
  "waived": false,
  "items": {
    "p5b2a4695": {
      "value": "2",
      "note": "制造费用应冲暂估",
      "by": "ai",
      "at": "2026-12-05 17:45:03"
    }
  }
}
```

`submit` 会校验：

- 阶段必须是 AI 阶段；
- `value` 在 `value_enum` 里（如果给了）；
- `key` 在本轮 request 的 items 里；
- `note` 不超过 300 字、没有控制字符、不是 JSON 字符串；
- 交空 / `waive=true` = 本批没有要改的，阶段直接结束，不再拦路。

提交时如果旧 decision 文件存在，会先归档到
`decisions/_archive/<stage>_<timestamp>.json`，再写新文件。这是「谁在什么时候
改了什么」的审计痕迹。

两个只读入口：

- `journal_next <job_id>`：下一步 + 内联前 N 条待办；在跑时最多等 40 秒；
- `journal_todos <job_id>`：纯分页，只读，不改变任务状态。

**AI 复核由 agent 执行，不接模型 API。** 页面上的「AI 复核这批」只是叫醒这个
工作区自己的复核会话；agent 用 `journal_next` 看、用 `journal_submit` 交。
不想复核就「不复核，直接用」，按原判出结果。

### 4.7 上游交接：搬，不是引用

固定管线：

```
contra（对方科目分析）
  └─ cleaning（清洗）
       ├─ cashflow（现金流）
       └─ entry_test（分录测试）

bank_merge（流水合并）
  └─ bank_match（流水核对）
```

功能声明里的 `upstream_required` 决定页面上的卡片状态：上游没跑完，卡片置灰，
不允许起跑。页面起跑时会自动找同一工作区里最近一次 done 的上游，不需要人选。

接上以后，`link` 阶段把上游产物**复制**进本 job：

```python
UPSTREAM_FILES = (
    ("out/read/raw.parquet", "read", None, False),
    ("out/read/schema.json", "read", None, False),
    ("out/clean/result.parquet", "clean", "result.parquet", False),
    ("out/clean/detail.parquet", "clean", "detail.parquet", False),
    ("out/link/contra_rows.parquet", "link", None, True),
    ("decisions/review_bucket.json", None, None, True),
)
```

搬而不是引用，是为了让每个 job 自包含：上游被删、被改名、被重跑，已经完成的
下游结果不会突然读不到；下游要重跑时也能独立重跑。

但「上游变了」仍然要能触发重算，所以：

- `link` 的 `hash_extra = upstream_signature`，把上游的阶段哈希和结论哈希混进
  本阶段哈希；
- 上游改了，`link` 重跑，重新复制新产物；
- 下游阶段依赖 `link` 的哈希，跟着重算；
- AI 阶段的 `upstream` 指纹变了，旧结论不再被认为有效，重新打开复核位。

`same_ledger` 还会校验两份账的 sha256 一致。两份不同的账接在一起，结果算的是
A 账、文件名记的是 B 账，而且不会报错——所以必须拦。

### 4.8 实际例子：一次对方科目分析

下面是本机 `_storage_jobs/.standalone/20261205_174227_04c21f/` 的真实运行
（**实际**；这是升级前的旧单功能 job，按兼容布局归到了 `.standalone/`。
新 Run 的目录结构见 §5.6；这里保留旧样本是为了说明阶段与产物长什么样。）
它用的是一份全年性能账（64,255 行 / 11,456 张凭证），不是 `case/序时账1.xlsx`
那份 11,604 行的小账。

时间线：

| 时间 | 阶段 | 做什么 | 结果 |
|---|---|---|---|
| 17:42:27 | — | 建 job，复制原件 | `source/序时账1.xlsx` 9.2MB |
| 17:42:27 | `read` | 载入 + 认列 | 64,255 行 / 11,456 凭证；calamine |
| 17:42:42 | `analyze` | 复杂模式穷举与排序 | 516 个模式；1,748 张复杂凭证；308 个复核候选 |
| 17:42:42 | `review_pattern` | 写待办，停下 | 25 条，`truncated=true` |
| 17:45:04 | `review_pattern` | 交结论（弃权） | `waived=true`，0 条改判 |
| 17:45:23 | `export` | 写回并导出 | 65,586 行；CSV 22MB |

`state.json` 的关键内容：

```json
{
  "job_id": "20261205_174227_04c21f",
  "feature": "contra",
  "status": "done",
  "input": {
    "file": "source/序时账1.xlsx",
    "filename": "序时账1.xlsx",
    "sha256": "3b8cf194...",
    "bytes": 9221217
  },
  "options": {
    "mapping": {
      "voucher_id": "凭证编号",
      "date": "制单日期",
      "subject_l1": "一级科目",
      "subject_l2": "科目名称",
      "debit": "借方金额",
      "credit": "贷方金额",
      "summary": "摘要",
      "maker": "制单人",
      "...": "..."
    }
  },
  "stages": {
    "read": {
      "status": "done",
      "hash": "4c629870039fbf41",
      "facts": {"rows": 64255, "vouchers": 11456, "engine": "calamine"},
      "finished_at": "2026-12-05 17:42:33"
    },
    "analyze": {
      "status": "done",
      "hash": "6a598ded91b2d70a",
      "facts": {
        "patterns": 516,
        "complex_vouchers": 1748,
        "review_candidates": 308,
        "multi_solution": 372,
        "timeout_patterns": 2,
        "l1_collapsed": 84
      }
    },
    "review_pattern": {
      "status": "done",
      "upstream": "d017eb8c3bf4b297",
      "hash": "67eca75469aeccb3...（64 个十六进制字符，decision 文件 SHA-256）",
      "facts": {"count": 0},
      "note": "本批没有要改的（弃权）"
    },
    "export": {
      "status": "done",
      "hash": "ec4aea66b2500dc4",
      "facts": {
        "rows": 65586,
        "vouchers": 11456,
        "patterns": 516,
        "decisions_applied": 0,
        "unresolved_rows": 0
      },
      "artifacts": {
        "result": "<repo>/_storage_jobs/.standalone/20261205_174227_04c21f/out/export/序时账1_对方科目分析_对方科目分析.csv"
      }
    }
  }
}
```

产物目录：

```
<run>/
├─ run.json
├─ source/
│  └─ ledger/序时账1.xlsx                  9.2 MB
└─ features/contra/
   ├─ state.json
   ├─ out/
   │  ├─ read/
   │  │  ├─ raw.parquet                    1.3 MB
   │  │  └─ schema.json                    1.5 KB
   │  ├─ analyze/
   │  │  ├─ patterns.json                  1.8 MB
   │  │  └─（有的任务还有 state.pkl，约 21 MB，给 export 复用）
   │  └─ export/
   │     ├─ contra_rows.parquet            1.5 MB  ← 给清洗/分录测试
   │     └─ 序时账1_对方科目分析_对方科目分析.csv   22 MB
   ├─ reviews/
   │  └─ review_pattern.request.json       38 KB
   └─ decisions/
      └─ review_pattern.json               171 B
```

两个细节：

- **不是所有 `out/` 里的文件都能下载。** 下载白名单只认 `state.stages[*].artifacts`
  里登记的路径。`contra_rows.parquet` 是给下游的，`state.pkl` 是阶段私有的，
  都不会出现在下载按钮里。
- 导出超过 50,000 行会自动选 CSV，并在 facts 里写提示：

  > 本次结果 65,586 行，超过 50,000 行阈值，已导出 CSV。Excel 单表上限
  > 1,048,576 行，用 Excel 打开 CSV 后请勿直接「另存为 xlsx」，否则会丢行。

### 4.9 实际例子：现金流接清洗

现金流起跑时，Run 把 `cleaning` 放进同一个 `plan`（`contra → cleaning → cashflow`）；
`ensure_feature` 给 cashflow 的 `options.upstream` 指向同一条线里的 cleaning
child job_id，`link` 阶段从兄弟目录复制清洗产物。`cashflow` 的阶段实际执行是：

| 阶段 | 有上游时 | 没有上游时 |
|---|---|---|
| `link` | 跑：复制清洗产物 | 跳过 |
| `read` | 跳过 | 跑：自己读账 |
| `clean` | 跳过 | 跑：自己判桶 |
| `review_bucket` | 跑：只看「桶和钱的方向冲突」 | 跑：看中/低置信 + 方向冲突 |
| `judge` | 跑 | 跑 |
| `review_cf` | 跑 | 跑 |
| `export` | 跑 | 跑 |

`link` 复制过来的东西：

- `out/read/raw.parquet` / `schema.json`；
- `out/clean/result.parquet` / `detail.parquet`；
- `out/link/contra_rows.parquet`（如果清洗也接过对方科目）；
- `decisions/review_bucket.json`（清洗已经判过的桶）。

于是同一份账不会被判两次桶，也不会被问两次已经判过的中/低置信凭证。现金流
只补一类上游发现不了的问题：**业务桶和货币资金方向对不上**。

如果上游后来改了一条桶结论：

1. 上游 `review_bucket` 的 decision 文件哈希变；
2. 下游 `link` 的 `upstream_signature` 变，`link` 重跑；
3. 下游 `review_bucket` 的 `upstream` 变，重新打开（但只看方向冲突）；
4. `judge/export` 跟着重算。

---

## 5 `_storage_jobs` 逐目录

### 5.1 顶层地图

`_storage_jobs/` 不是数据库，是一个放运行时数据的根目录。当前布局：

```
_storage_jobs/
├─ .tasks/                         工作区；每个工作区自己装运行
│  └─ task_.../
│     ├─ task.json
│     ├─ files/                    原件副本
│     ├─ uploads/                  上传暂存（保存/起跑后清）
│     ├─ ledger/                   prepare.json + prepared/
│     └─ jobs/
│        └─ 2026..._xxxxxx/        一条功能线的一次运行（Run）
│           ├─ run.json
│           ├─ source/             只一份
│           └─ features/<功能>/    各功能自己的 state/out/reviews/decisions
├─ .standalone/                    没有工作区的命令行/agent 运行
│  └─ 2026..._xxxxxx/
├─ .lessons/                       跨工作区复核经验
├─ .bank/                          银行流水全局库（表头映射 / 账号台账）
└─ .trash/                         旧版本删除残留（现在没有代码写入）
```

关系：

```
页面/agent 起跑
      │
      ├─ 文件来自 <ws>/uploads（刚上传，保存后进 <ws>/files）
      │  或 <ws>/files（工作区已有）
      │
      ▼
jobflow 建 <ws>/jobs/<run_id>/source/  ← 这条线只复制一份
      │
      ▼
< run > 的 features/<功能>/ 里跑阶段，写各自 state/out/reviews/decisions
```

**Run 不再和工作区平级。** 工作区是长期对象，运行是它名下的一条功能线的一次
执行；目录上直接体现为 `task_.../jobs/2026...`。没有工作区的命令行/agent 运行
是唯一例外，放在 `.standalone/`，结构同样是 `run.json + source + features/`。

旧版本把单功能 job 直接放在 `_storage_jobs/<job_id>/` 或 `<ws>/jobs/<job_id>/`。
读取代码仍兼容这两种旧结构，但新运行不会再写在那里。

### 5.2 `<ws>/uploads/`：上传暂存，不是资料

页面上的「上传」走 `POST /plugin/journal/upload?name=...&task=...`：

```
Storage: <ws>/uploads/<毫秒时间戳>/<原文件名>
```

上传时必须带 `task`，因为工作区已经先建好了（新建工作区只问名字）。如果
没有工作区，上传接口直接报错，不再往根目录落临时文件。

之后：

- `/scan` 读这个临时路径的表头；
- `/map` 只用列名，不读文件；
- `/tasks` 保存工作区时，把文件复制进 `<ws>/files/`，然后按 `groups[].sheets[].file`
  里记的上传路径删掉对应批次目录（`inputPaths` 要同时认 `file` / `files[]` /
  `groups[]` 三种形状，漏掉 `groups` 就等于保存后不清）；
- `/start` 从工作区起跑时，`create` 把文件复制进 `<run>/source/<role>/`；
  `uploads/` 里已经没有被引用的文件。

所以 `uploads/` 里的东西**不是资料，也不是缓存**，只是上传中转。三条路都清：

1. 保存成功 → 删这次用到的批次；
2. 页面点「清空」/「返回」（放弃这次加资料）→ `POST /tasks/uploads/clear` 删整目录；
3. 删工作区 → 连 `<ws>/uploads/` 一起删。

三条都没触发（传完直接关页面）时，剩下一类没人通知的批次：上传接口在落新批次
之前会先扫一遍 `<ws>/uploads/`，只删 mtime 超过 24 小时的目录
（`sweepUploads`）。所以最多留一天的残料，且只在当前工作区里，不污染根目录。

旧版本曾在根目录用 `.incoming/`。新版本不再写它；看到旧残留可以整个删掉，
不影响工作区或 job。不要在页面上传正在进行时删。

### 5.3 `.tasks`：工作区账本

```
.tasks/
└─ task_mxiwn47q_xu7l/
   ├─ task.json
   ├─ files/
   │  └─ 混排.xlsx
   ├─ uploads/                     ← 上传中才有
   ├─ ledger/
   │  ├─ prepare.json
   │  └─ prepared/
   │     ├─ raw.parquet
   │     ├─ schema.json
   │     ├─ combo.parquet
   │     └─ combo.json
   └─ jobs/
      └─ 20261212_101500_a1b2c3/
         ├─ run.json
         ├─ source/
         └─ features/
            ├─ contra/
            │  ├─ state.json
            │  ├─ out/
            │  ├─ reviews/
            │  └─ decisions/
            └─ cleaning/
               └─ …
```

职责：

- `task.json`：资料清单、组映射、配账结果、复核会话；
- `files/`：原件副本，工作区自包含；
- `uploads/`：上传暂存，保存完即清；
- `ledger/prepare.json`：人确认过的读法；
- `ledger/prepared/`：解析后的账、科目组合、未知科目；
- `jobs/`：这个工作区的全部运行。

它**不存**运行内部的阶段状态/产物；这些在 `jobs/<run_id>/features/<功能>/`。
但工作区目录包含运行本身，所以「删工作区」就是删 `<ws>/` 整棵树，不需要再去
根目录找运行；「删 job」删的是 `<ws>/jobs/<run_id>/` 整条线。

旧布局的单功能 job（根目录 `<job_id>/` 或 `<ws>/jobs/<job_id>/state.json`）仍可读；
页面会按 `options.task` 或兼容路径找到它，但新建不会再用那种布局。

### 5.4 `.lessons` 与 `.bank`：跨工作区共享

两者都不属于任何工作区，放在运行时根下，和 `.tasks` 平级：

- `.lessons/<功能>.md`：复核经验；
- `.bank/`：银行流水的全局库（`bank_library.json` 表头映射、`bank_accounts.json` 账号台账）。

旧版本把银行库放在 `_storage_jobs` 旁边的 `_storage_bank/`；现在统一进
`.bank`，第一次读到旧目录会自动挪进来。


```
.lessons/
├─ cleaning.md
├─ contra.md
└─ entry_test.md
```

每个功能一份 Markdown。内容以「怎么判」为主，不把某张凭证的结论当经验存：

- 判据顺序；
- 容易想错的地方；
- 某类科目组合、摘要模板、冲销形态的处理口径。

具体某个任务把哪张凭证判成了什么，留在那个任务的 `decisions/` 里，不写进
这份文件。

谁读：

- 复核会话开工前读这份文件；
- agent 判完用 `journal_lessons` 追加一条；
- 页面/引擎不读它，它不参与阶段计算。

为什么放 `_storage_jobs` 而不是功能目录：

- 功能目录是代码，跟着版本走；
- 经验是运行时积累，跨工作区共享，换版本不应该丢；
- 每个功能隔离一份，清洗的经验不会污染现金流。

本机现在 3 份，约 16KB。`cleaning.md` 最长，里面是历次复核沉淀的判定规则；
`contra.md` / `entry_test.md` 还有骨架和少量条目。

### 5.5 `.trash`：旧版本残留

现在**没有代码往 `.trash` 写**。删除工作区是真删，删除 job 也是真删。

如果目录存在，页面右栏会显示「回收站残留 N 项 · X MB」，并给一个「清空」
按钮（`POST /tasks/trash/purge`）。这是给旧版本已经压进去的数据一个出口，
不是当前删除流程的一部分。

本机这份目录里没有 `.trash`。

### 5.6 Run：工作区里的一条功能线

`<run_id>` 形如 `20261205_174227_04c21f`：时间戳 + 6 位十六进制。

标准路径：

```
<ws>/jobs/<run_id>/                 ← 有工作区
_storage_jobs/.standalone/<run_id>/ ← 没有工作区
```

内部结构：

```
<run_id>/
├─ run.json            计划、状态、当前停在哪
├─ source/             这条线只存一份输入快照
│  ├─ ledger/<文件>    ← 账线
│  └─ bank/<文件>      ← 银行线；bank_match 需要账+流水
└─ features/
   ├─ contra/          ← 功能运行（FeatureRun）
   │  ├─ state.json
   │  ├─ out/
   │  ├─ reviews/
   │  └─ decisions/
   └─ cleaning/
      └─ …（同左）
```

#### run.json

| 字段 | 含义 |
|---|---|
| `run_id` | 这条线的运行 id；页面/命令行都用它 |
| `task` | 归属工作区（可为空 = 无工作区） |
| `pipeline` / `pipeline_name` | 线标识（`contra` = 账务分析，`bank_merge` = 银行核对） |
| `plan` | 这条线要跑的功能，按依赖拓扑排序（`contra → cleaning`） |
| `features` | `{功能: {job_id, dir, name, status}}` |
| `current` | 当前停在哪个功能 |
| `input` | 主文件 + `files[]`（角色、sha256、字节数） |
| `options` | 映射、`task`、`prepared`、`bank_groups` 等（不含功能级 `upstream`） |
| `status` / `error` | 整条线的状态 / 失败原因 |

`features/<功能>/state.json` 才是原来的单功能状态：`job_id`、`feature`、`input`、
`options`、`stages`、`status`、`error`。字段含义与旧 job 完全一致；`options.upstream`
存的是同一条线里前置功能的 child job_id。

#### source/

- 一条线只复制一份输入，放在 `source/<role>/`；
- 功能的 `state.input.file` 指向 `../../source/<role>/<文件>`，**功能目录下不再有
  `source/`**；
- 输入按 `feature.needs` 裁：`bank_merge` 只登记流水；`bank_match` 才登记账+流水。
  所以合并的输入哈希不会被账本变化带跑。
- 原件是**复制**进来的，不是引用。原文件之后被挪走、改名、改内容，Run 都不受
  影响；`input.files[].sha256` 记录复制时的内容。
- 同一条线后续加功能（cleaning 跑完后加 cashflow）并进已有 Run；如果新功能需要
  新的资料类型，从这次输入补进 Run 的 `source/`，已有功能的输入不变。

#### out/ reviews/ decisions/

都在 `features/<功能>/` 下，和旧 job 一样：

- `out/read/`：`raw.parquet` + `schema.json`；
- `out/<stage>/`：本阶段中间产物；
- `out/export/`：最终可下载产物；
- `reviews/<stage>.request.json`：AI 待办原文；
- `decisions/<stage>.json`：结论 + `_archive/` 旧结论。

#### 旧单功能 job

旧布局 `<ws>/jobs/<id>/state.json`（没有 `run.json`）仍然只读兼容：`Job.open`、
`scan_jobs`、`journal report/next/resume` 都能打开。新起的运行一律用 Run 结构；
旧 job 不迁移，页面上按 `upstream` 归组显示。

#### 删除

删 Run = 删 `<ws>/jobs/<run_id>/` 整棵树，里面的所有功能运行一起走；不会留下
指向已删上游的断头 state。`source/` 共享，所以也不会出现“删了上游、下游还留
一份原件”的半截状态。

### 5.7 生命周期

```
① 建工作区
   browser ──POST /tasks──▶ .tasks/task_x/task.json（空壳）

② 上传
   browser ──POST /upload?task=task_x──▶ <ws>/uploads/<ms>/<file>

③ 扫描/配字段
   browser ──POST /scan───▶ 读表头（不读整表）
   browser ──POST /map────▶ 列名 → 映射（不读文件）

④ 保存工作区
   browser ──POST /tasks──▶ 复制文件到 <ws>/files
                            写 task.json / sheets / groups
                            配账 → <ws>/ledger/prepared
                            删除 <ws>/uploads/<ms>

⑤ 起跑
   browser ──POST /start──▶ journal create
                            复制输入到 <run>/source/<role>/
                            写 run.json + 计划里的 features/<功能>/
                            runner 后台 journal resume <run_id>

⑥ 运行
   jobflow.Run.advance
     按 plan 逐个功能：
       program 阶段 → features/<功能>/out/<stage>
       AI 阶段     → features/<功能>/reviews/<stage>.request.json，整条线 awaiting_review

⑦ 复核
   agent/页面 → features/<功能>/decisions/<stage>.json
                → Run.submit 找到所属功能 → 继续下一个功能/阶段

⑧ 完成
   run.status = done
   产物在 features/<功能>/out/export，路径登记在各功能 state.artifacts

⑨ 删除
   删工作区 → 删 <ws>（含 jobs、files、uploads、prepared）
   删 job   → 删 <ws>/jobs/<run_id> 整条线（所有功能一起走）
```

### 5.8 本机这份目录现在是什么

实际读数（2026-12-12）：

| 位置 | 大小 | 内容 |
|---|---:|---|
| `.tasks/` | 134 MB | 1 个工作区；3 个新 Run（账线 1 个、银行线 2 个） |
| `.standalone/` | 0 | 旧的无工作区测试运行已删除 |
| `.bank/` | 4 KB | 银行全局库：账号台账（表头映射还没有手写条目） |
| `.lessons/` | 16 KB | `cleaning.md`、`contra.md`、`entry_test.md` |
| 根目录旧 job | 0 | 已无根布局 job |
| 旧 `.incoming/` | 0 | 旧上传残留已清；新上传不再写这里 |

`.tasks` 里 3 个 Run 都是新结构：`run.json + source/ + features/`。其中银行线
有 `bank_merge` 单独一个、`bank_merge+bank_match` 一个，是旧代码把“新增账映射”
当成参数不同而拆出来的；新代码会把它们并成一条，旧的合并-only Run 可以直接删。
`_storage_jobs` 里不再有 `.standalone` 旧 job 后，页面不会再把无工作区运行混进当前工作区。

如果你在页面看到「没有工作区」但 `_storage_jobs` 有一堆 `2026...` 目录，
先看它在哪：**工作区是 `.tasks`，有工作区的运行在 `.tasks/<ws>/jobs`，
无工作区的运行在 `.standalone`；根目录只留旧布局兼容。**
## 6 两条主流程

两条线各自是**一个 Run**：账线 `contra → cleaning → {cashflow, entry_test}`，
银行线 `bank_merge → bank_match`。起下游时 Run 按 `upstream_required` 自动补前置，
不需要用户先手工跑上游；现金流的 `--option upstream=` 仍保留给旧 job/手工接。

### 6.1 账务管线

```
contra ──▶ cleaning ──┬──▶ cashflow
                      └──▶ entry_test
```

#### contra（对方科目分析）

| 阶段 | actor | 输入 | 产物 |
|---|---|---|---|
| `read` | program | 账原件 / prepared | `out/read/raw.parquet`、`schema.json` |
| `analyze` | program | read | `out/analyze/patterns.json`、`state.pkl`（可选） |
| `review_pattern` | ai | analyze | `reviews/review_pattern.request.json` |
| `export` | program | analyze + decision | `out/export/*.xlsx` 或 `*.csv`、`contra_rows.parquet` |

复核粒度是**科目组合模式**，不是单张凭证：同一个多借多贷模式下的几百张凭证
共用一条待办，选一个配对方案，整批生效。

#### cleaning（清洗）

| 阶段 | actor | 输入 | 产物 |
|---|---|---|---|
| `read` | program | 账 / prepared | `out/read/raw.parquet` |
| `link` | program | 上游 contra | `out/link/contra_rows.parquet` |
| `clean` | program | read | `out/clean/result.parquet`、`detail.parquet` |
| `review_bucket` | ai | clean | `reviews/review_bucket.request.json` |
| `export` | program | clean + decision | `out/export/<账名>_业务分类.xlsx` |

`link` 只搬对方科目行表，不跳 `read`。清洗的交付物里**不贴**对方科目两列：
对方科目是一对多的，行级表装不下一对一；真正的配对在 contra 的产物里。行表
只是留给下游分录测试的「科目对」。

#### cashflow（现金流）

| 阶段 | actor | 输入 | 产物 |
|---|---|---|---|
| `link` | program | 上游 cleaning | `out/read`、`out/clean`、`out/link`、decision |
| `review_bucket` | ai | clean | 待办（只补方向冲突） |
| `judge` | program | clean + decision | `out/judge/cf.json`、`review_items.json` |
| `review_cf` | ai | judge | 待办（现金流项目） |
| `export` | program | judge + decision | 现金流量表 / 货币资金凭证 |

有上游时 `read/clean` 跳过；没有上游时自己读、自己判。上游模式下
`review_bucket` 只问「桶和钱的方向对不上」这一类的，因为中/低置信上游已经
问过了。

#### entry_test（分录测试）

| 阶段 | actor | 输入 | 产物 |
|---|---|---|---|
| `link` | program | 上游 cleaning | 同 cashflow 的复制 |
| `read` | program | 账 / prepared | 同 read |
| `integrity` | program | 账 | `out/integrity/integrity.json` |
| `profile` | program | integrity | `out/profile/profile.json` |
| `detect` | program | profile | `out/detect/leads.json` |
| `review_leads` | ai | detect | 待办（科目组合 / 活动科目） |
| `export` | program | detect + decision | `out/export/*.html`（异常线索表内嵌，可导出全量 CSV） |

复核只针对两类关系线索；金额孤立、跨期冲销、现金收付等程序直出。

### 6.2 银行管线

```
bank_merge ──▶ bank_match
```

#### bank_merge（流水合并）

| 阶段 | actor | 输入 | 产物 |
|---|---|---|---|
| `read` | program | 流水（多文件/多 sheet） | `out/read/merged.parquet`、`report.json`、`plan.json` |
| `export` | program | read | `out/export/<流水名>_银行流水合并.xlsx` |

读法优先级：

1. `bank_groups`：工作区确认过的字段组（组映射 + 每张表）→
   `plan_from_groups`，不打开文件、不再探表头；
2. `bank_options`：老工作区/老 agent 的逐张确认读法 → `plan_from_options`；
3. 两者都没有：`probe_bank` 自动探测（命令行直读的兜底）。

合并结果落到一组规范列：`_idx _file _source _row account date party income
expense summary serial balance`。每行保留来源文件和原行号。

#### bank_match（流水核对）

| 阶段 | actor | 输入 | 产物 |
|---|---|---|---|
| `link` | program | 上游 bank_merge | `out/link/merged.parquet`、`report.json` |
| `read` | program | 账 + link | `out/read/bank.parquet`、`pairing.json` |
| `match` | program | read | `matches/unmatched/gl/bank_only` 等 parquet |
| `review_unmatched` | ai | match | 待办（未达 / 候选） |
| `export` | program | match + decision | 核对结果 / 未达账项 / 月度差异 / 复核结论 |

流水不读原件：它只认合并后的规范表。这样表头、日期、收付方向不会在合并和
核对两个地方各认一套。

### 6.3 阶段产物对照

| 阶段 | 典型文件 | 给谁 |
|---|---|---|
| `read` | `raw.parquet`、`schema.json` | 本 job 所有下游 |
| `link` | 上游复制品 | 本 job 下游 |
| `analyze` | `patterns.json`、`state.pkl` | 本功能 export |
| `clean` | `result.parquet`、`detail.parquet` | 本功能复核/导出、下游 link |
| `judge` | `cf.json`、`review_items.json` | 本功能复核/导出 |
| `detect` | `leads.json` | 本功能复核/导出 |
| `export` | xlsx/csv/html | 人下载；部分给下游 |

### 6.4 上游接力的边界

- 上游必须和本 job 用**同一份账**（sha256 一致）；银行还要同一批流水。
- 上游必须已经跑完对应阶段；清洗/现金流允许上游停在复核位（用已有结论），
  但不允许分类阶段没跑完。
- `link` 只搬它声明的那几份文件；新增一个上游产物要显式加进 `UPSTREAM_FILES`，
  不会自动同步整个目录。
- 上游被删后，已经完成的下游 job 仍能打开（产物已复制）；但下游再 `resume`
  时 `upstream_signature` 找不到上游，会重跑 `link` 并失败。要保留可复算性，
  就不要删还在管线上游的 job。

---

## 7 入口与操作

### 7.1 页面

页面负责四件事：

1. 工作区：新建、加资料、删除、看资料；
2. 功能：卡片、阶段时间线、起跑、中止；
3. 复核：待办表、改结论、弃权；
4. 结果：预览产物表 / HTML、下载。

页面不认功能名：功能卡、阶段链、字段门槛、复核取值都从
`/plugin/journal/features` 和 `/plugin/journal/review` 读。加一个功能不用改
前端。

关键接口：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/plugin/journal/tasks` | 工作区列表 + 所有 job 摘要 |
| POST | `/plugin/journal/upload?task=` | 上传到当前工作区的 `uploads/` |
| POST | `/plugin/journal/scan` | 扫全部 sheet、分组 |
| POST | `/plugin/journal/map` | 列名 + 类型 → 映射 |
| POST | `/plugin/journal/tasks` | 保存工作区（复制 + 配账） |
| POST | `/plugin/journal/start` | 起跑一个功能 |
| POST | `/plugin/journal/decide` | 交结论 / 弃权 |
| POST | `/plugin/journal/stop` | 中止（先杀进程再写状态） |
| GET | `/plugin/journal/download` | 下载 `state.artifacts` 里的产物 |

### 7.2 命令行

| 目的 | 命令 |
|---|---|
| 看功能 | `python journal.py features` |
| 看环境 | `python journal.py env` |
| 读表/认列 | `python journal.py inspect <文件> --kind ledger` |
| 扫描分组 | `python journal.py scan <文件...>` |
| 列名→映射 | `python journal.py map --kind ledger --columns '[...]'` |
| 配账 | `python journal.py prepare --plan <prepare.json> --out <dir> --gate` |
| 建 job 不跑 | `python journal.py create <文件> --feature contra` |
| 建 job 并跑 | `python journal.py run <文件> --feature contra` |
| 看下一步 | `python journal.py next <job_id>` |
| 分页看待办 | `python journal.py request <job_id> --stage <stage>` |
| 交结论 | `python journal.py submit <job_id> --file decisions.json` |
| 弃权 | `python journal.py submit <job_id> --empty --stage <stage>` |
| 看结果 | `python journal.py report <job_id>` |
| 续跑 | `python journal.py resume <job_id>` |
| 中止 | `python journal.py abort <job_id>` |
| 导出 | `python journal.py export <job_id> --dest <目录>` |
| 银行映射库 | `python journal.py bank-lib` |

命令行**没有工作区命令**。工作区是插件层概念；命令行直接建 job，或通过
`--option task=<task_id>` 把 job 放进已有工作区（但不会创建/修改 `task.json`）。
给了 `task` 时该工作区必须已经保存；没给就落到 `.standalone/`。

### 7.3 agent 工具

| 工具 | 作用 |
|---|---|
| `journal_features` | 功能清单、字段需求、阶段链、依赖 |
| `journal_inspect` | 读表、建议映射、缺字段 |
| `journal_start` | 建 job 并后台跑，返回 job_id |
| `journal_next` | 下一步 + 阶段链 + 待办（可等 40 秒） |
| `journal_todos` | 只读分页看待办 |
| `journal_lessons` | 往 `.lessons/<feature>.md` 追加一条经验 |
| `journal_submit` | 交结论 / 弃权 |
| `journal_report` | 结果摘要 + 产物路径 |

这些工具和页面走同一套 `ops.js`，不是另一套业务。

### 7.4 同一动作的三个入口

| 动作 | 页面 | 命令行 | agent 工具 |
|---|---|---|---|
| 看功能 | 功能卡 | `features` | `journal_features` |
| 看表 | 加资料/检查 | `inspect` | `journal_inspect` |
| 起跑 | 「开始处理」 | `create` + `resume` / `run` | `journal_start` |
| 看进度 | 阶段时间线 | `next` / `status` | `journal_next` |
| 看待办 | 复核表 | `next` / `request` | `journal_next` / `journal_todos` |
| 交结论 | 复核表 | `submit` | `journal_submit` |
| 看结果 | 结果页 | `report` | `journal_report` |
| 记经验 | — | — | `journal_lessons` |

### 7.5 task_id 和 run_id

| | 工作区 | 运行（Run） |
|---|---|---|
| 形如 | `task_mxiwn47q_xu7l` | `20261205_174227_04c21f` |
| 生命周期 | 长期，直到删除 | 一条功能线的一次尝试 |
| 谁管理 | 插件 Node | Python jobflow |
| 存在哪 | `.tasks/<task>/` | `<ws>/jobs/<run_id>/`；无工作区 `.standalone/<run_id>/` |
| 存什么 | 文件、Sheet、Group、prepared、session | run.json、source、features/<功能>/{state,out,reviews,decisions} |
| 删除 | `<ws>` 整棵树（含 jobs） | 删 `<ws>/jobs/<run_id>` 整条线 |
| 命令行 | 无直接命令 | `create/run/resume/...` |

`journal next task_...` 这类命令会尝试把 task_id 解析成「它最近的一次运行」；
但两者不是同一个 id，不能混用。看到 `task_...` 时，先想「工作区」；看到
`2026...` 时，先想「一条功能线的一次运行」。

---

## 8 设计边界

### 8.1 硬分组，不猜语义

这是整套资料接入最核心的约束：

- 组的身份是完整列名集合；
- 列名不同就是不同结构；
- 不做跨表头 union；
- 不做标准列；
- 不做「看起来意思一样」的语义匹配。

代价是用户有时要多建一个工作区，或者回源系统重新导出统一列名。收益是：

- 不会把「金额」和「税额」拼成一列；
- 不会把「借方」和「借方发生额」当成同一个字段；
- 不会在用户不知情时，用 A 表的映射去读 B 表；
- 出错是显式的（整批拒绝），不是静默的错结果。

### 8.2 门槛是并集，不做部分就绪

- 一类资料的必须字段 = 所有需要它的功能声明的并集；
- 缺了就不让建工作区；
- 不按「这次只跑哪个功能」降级。

理由见 §2.6：缺摘要、缺明细科目、缺制单人不是「效果差一点」，是结果不可用。

### 8.3 一类资料只有一份 Dataset

- 每个工作区，每类资料最多一份；
- 一份可以由多个文件、多个组组成；
- 已有同类资料，不能再追加/替换，只能新建工作区。

这条规则让「工作区」的语义保持简单：一个工作区就是一套账 + 一批流水，不会
出现「这份账是 1 月版还是 2 月版」的版本分支。

### 8.4 不建通用数据池

当前不做跨功能、跨工作区的通用结果池。复用只发生在**固定管线的上下游**：

- `upstream_required` 声明依赖；
- 页面自动接最近一次 done；
- `link` 把上游产物复制进本 job。

这已经覆盖「对方科目 → 清洗 → 现金流/分录测试」和「合并 → 核对」两条链。
只有当出现「新功能要复用已有结果」「跨工作区复用」「多版本/血缘审计」这类
具体需求时，才值得评估通用池；现在不先造。

### 8.5 其他边界

- **一个工作区一组账表头。** 多套表头 → 多个工作区。
- **账的多文件只做同表头 union。** 不同表头不拼。
- **流水允许多组。** 因为 `bank_merge` 有规范列归一化层。
- **工作区保存后不提供改表头/改映射的入口。** 要改就新建工作区；配账可以
  重算，但读法仍是已确认的表头行。
- **删除工作区不删 `.lessons`。** 经验跨工作区共享。
- **删除工作区删整棵 `<ws>`。** 新布局的 job 在 `<ws>/jobs/` 里，一起走；
  `.standalone/` 的无工作区运行和遗留根布局 job 不会跟着走。
- **没有回收站。** 删除是真删，靠两次确认挡误操作。
- **AI 复核不接模型 API。** 由当前 agent 执行，页面只负责叫醒。
- **待办可能截断。** `truncated=true` 表示本轮只看了前 N 条；不是分页。
- **`cost` 未接入。** 卡片会出现，但 `available=false`，不能建工作区。

### 8.6 加一个功能要改哪里

1. `features/declarations.py` 加一条 `Decl`：`needs`、`fields`、
   `upstream_required/optional`；
2. `features/<id>/__init__.py` 的 `build()` 用 `contract("<id>")` 装成
   `Feature`，写阶段链和 `exports`；
3. `features/<id>/stages.py` 写阶段实现；
4. 需要 AI 复核：`actor="ai"` + `review(ctx)` 返回 `ReviewRequest`；
5. 写 `review-guide.md`；
6. 契约测试（`_dev/tests/test_feature_contract.py`）通过后，页面自动出现卡片。

不用改插件：功能清单、阶段链、字段门槛、复核取值都从引擎读。

---

## 9 排障与术语

### 9.1 症状 → 先看哪里

| 症状 | 先看 | 常见原因 |
|---|---|---|
| 页面没有工作区，但 `_storage_jobs` 有很多目录 | `.tasks/`、`.standalone/` | 那些是无工作区的运行，不是工作区 |
| 功能卡是灰的 | 功能的 `upstream_required` + 当前工作区 runs | 上游没跑完；或同功能有运行没结束 |
| 建工作区报「缺必须字段」 | 缺的字段名 + `features/declarations.py` 的 `gate_of` | 门槛是并集；缺摘要/明细科目/制单人 |
| 两份账不能放一起 | `scan` 的 groups | 列名不同；不做语义合并 |
| 流水合并读错表头 | `scan` 的表头行、`bank_groups`、`plan.source` | 表头行没确认；或旧 `bank_options` |
| 跑完但页面没有下载按钮 | `state.stages[*].artifacts` | 产物没登记；或文件被删 |
| 改了结论没生效 | `decisions/<stage>.json`、`state.stages[stage].hash` | 提交值等于原判；或上游变了导致重新打开 |
| `<ws>/uploads` 有残留 | 子目录时间戳 | 上传后没保存；保存失败；确认无上传后可删 |
| 删了工作区 job 还在 | job 在 `<ws>/jobs` 还是 `.standalone` | 无工作区的运行不会随工作区删 |
| 工作区建好后想改表头 | `task.json.sheets[].header_row` | 没有编辑入口；新建工作区 |
| 待办只显示了一部分 | request 的 `count` / `truncated` | 超过上限被截断 |
| 任务状态 running 卡住 | `state.json` + 后台进程 | 进程崩了；`journal resume` |
| 任务 failed | `state.error` / 阶段 error | 看阶段名和异常；修好后 resume |

### 9.2 术语表

| 术语 | 含义 |
|---|---|
| **File** | 物理文件，工作区只存一份 |
| **Sheet** | 文件 × sheet，带表头行、列名、include |
| **Group** | 完整列名相同的一组 Sheet，带 kind 和 mapping |
| **Dataset** | 按 kind 派生的资料视图，不落盘 |
| **Feature** | 功能：资料需求 + 字段 + 阶段链 + 导出 |
| **Workspace / task** | 一次分析的全部资料 + 配置 + 运行归属 |
| **Job / run** | 某个功能的一次执行 |
| **Stage** | 功能里的一个步骤，program 或 ai |
| **Actor** | 阶段的执行者：program / ai |
| **Ctx** | 阶段上下文，读写产物、上游事实、结论 |
| **Decision** | AI 阶段交回的结论 |
| **Request** | AI 阶段的待办 |
| **Prepared** | 工作区里解析好的账（raw/schema/combo） |
| **Upstream** | 同一条功能线里排在前面的功能运行（Run 的 features 兄弟目录） |
| **Link** | 把上游产物复制进本功能运行的阶段 |
| **Gate** | 一类资料的必须字段并集，工作区门槛 |
| **Signature** | 完整列名排序后的序列化，组的身份 |
| **Hash** | 阶段输入+选项+依赖的指纹；决定是否重跑 |
| **Standalone Run** | 没有工作区、放在 `.standalone/` 的一次功能线运行 |
| **Lesson** | `.lessons/<feature>.md` 里的跨工作区复核经验 |

### 9.3 十个常见误解

1. **「`task_...` 就是 run_id。」**
   不是。`task_...` 是工作区，run_id 是 `2026...`（一条功能线的一次运行）。
   部分命令会把 task 解析成最近一次运行，但两者不是同一个东西。

2. **「Dataset 是磁盘上的一份表。」**
   不是。Dataset 是按 kind 派生出来的视图；磁盘上是 File / Sheet / Group。

3. **「一个文件只能选一种资料类型。」**
   不是。一份混排文件可以同时有账、流水、说明页，分别进不同组。

4. **「Group 就是一张 sheet。」**
   不是。Group 是一组列名相同的 sheet；12 个月流水是一组。

5. **「映射一样就能合并。」**
   不是。分组看完整原始列名，不看映射出来的标准字段。

6. **「列名只差一两个字，应该可以合并。」**
   不合并。只差一两个字也可能语义完全不同；系统宁可拒绝，也不猜。

7. **「`state.json` 里存了结果表。」**
   没有。state 只存轻量 facts/artifacts；表在 `out/`。

8. **「`uploads/` 是工作区资料。」**
   不是。它只是上传中转；保存工作区后会复制进 `files/` 并清掉。

9. **「删工作区一定把所有 job 都删掉。」**
   删的是 `<ws>/` 整棵树，含 `jobs/`；`.standalone/` 的无工作区运行
   不跟着走。

10. **「AI 复核是网页调模型 API。」**
    不是。网页只叫醒 agent；agent 用 `journal_*` 工具看和交，结论写回
    `decisions/`。

---

## 附：一页记忆卡

```
资料侧
  文件 → Sheet → Group → Dataset → Feature
  分组：完整列名，硬分组，不猜语义
  保存：整批校验，不写半批，同类只能一份
  配账：prepare.json + prepared/

运行侧
  工作区（task_...） ──起跑──▶ .tasks/task_.../jobs/2026...
  无工作区运行 ──▶ .standalone/2026...
  jobflow：Feature → Stage(program|ai) → state.json
  program：哈希不变就跳过
  ai：写 reviews/，停下；decisions/ 交回；下游重算

磁盘
  .tasks/<ws>/uploads   上传暂存（保存后清）
  .tasks/<ws>/files     工作区原件
  .tasks/<ws>/jobs      工作区的运行
  .standalone           无工作区运行
  .lessons              复核经验（跨工作区）
  .trash                旧版本残留（现在不用）

三条硬规则
  1. 工作区是插件层，job 是引擎层
  2. state.json 是唯一真相
  3. 完整列名是分组的唯一身份
```
