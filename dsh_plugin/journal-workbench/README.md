# 会计分录工作台（DSH 插件）

把 `Accounting-Entry-Test` 仓库里的 `journal` 命令行接到 DSH：程序阶段照常跑，
**AI 复核由当前会话的 agent 完成**，产物回到项目自己的
`_storage_jobs/.tasks/<task>/jobs/<run_id>/`（一条功能线的一次运行；没有工作区的
运行在 `.standalone/<run_id>/`）。

一次运行是一个 **功能线**：`run.json` 记计划，`source/` 只存一份输入，
`features/<功能>/` 下才是各功能自己的 `state.json` / `reviews` / `decisions` / `out`。
起下游会自动补前置（起 cleaning 先跑 contra），一个 `run_id` 一个报告，
不再给每个功能各建一个平级 job。

两半，同一个操作层：

- **agent 侧**：既有工作流由 `journal_load` 按需加载 11 个 `journal_*` 工具；另有 DSH 第六个模式 **「定制模式」**，在普通新会话里直接工作，五个 `journal_custom_*` 工具自动绑定该会话的运行目录；
- **人这侧**：会话视图里的「会计分录」页签，选功能、传账、确认字段映射、
  看阶段时间线、在复核表里改几条、跑完在页面上直接看产物表、下载产物。

两边写的是同一份 `decisions/<stage>.json`——你在页面上改一条、agent 在对话里改一条，
谁后写谁生效，`_archive/` 留着旧版本。

## 它不做什么

| 事 | 归谁 |
|---|---|
| 状态机、幂等、重跑范围 | `jobflow`（`_storage_jobs/.tasks/<task>/jobs/<run_id>/features/<功能>/state.json`；外层 `run.json` 记计划与当前停在哪） |
| 判桶、编表、读写 Excel | `features/*` 的阶段实现 |
| **东西在哪**（模型目录、桶表、复核指导、任务目录） | `journal env`（`jobflow/cli.py`）：插件问一次、缓存，不自己拼路径 |
| 「怎么想」这一步 | 当前会话的 agent（插件不接模型 API） |

插件只补三样：**后台跑**（工具不能卡几分钟）、**给人/给模型看的排版**、
以及一个把同一批操作摆到屏幕上的页面。

## 安装

```text
plugin_manager install_bundle  target = <本目录绝对路径>
```

装完是新 bundle，`cordis.patch.yml` 插入 Host 插件并声明第六个 agent preset「定制模式」；
标准等既有会话仍只有按需加载器 `journal_load`，定制模式会话自动得到该模式的专属工具（见「定制模式与运行目录」）；
`package.json` 的 `dsh.client` 让页面那半边加载进 Web UI（**左侧边栏多一个
「审计工作台」图标，对话里也多一个页签**——两处是同一个工作台）。

改完 Host 代码要 `set_plugin` 关一次再开；改 `client.js` 要刷新页面。
**改引擎的目录结构不用动插件**：模型目录、桶表、复核指导的位置都由
`journal env` 报出来（`src/layout.js`，缓存 10 分钟）。
环境探测只读包元数据与 `torch/version.py`，不为一个 CUDA 版本号导入 torch；
`journal env` 只取布局与路径，不加载模型或推理链。功能清单（`/features`）是静态的，
按功能/内核源码与分类资产的指纹缓存（内存 + `%LOCALAPPDATA%\dsh-auditor\cache\features`），
源码没改就一直命中、不再重跑 Python；改了源码/资产才重新生成。

## 工具按需加载（省上下文）

插件在 DSH 根工具表里只常驻一个 `journal_load`（与 Excel Use 的 `xl_load` 同一思路），
**不把 11 个 `journal_*` 的完整 schema 默认注入每个会话**。需要审计能力时调用它，
它才把对应分组的工具注册进**调用者自己的 agent scope**，别的会话看不见：

| `group` | 加载的工具 | 用在什么时候 |
|---|---|---|
| `intake` | `journal_intake_brief`、`journal_intake_rescan`、`journal_intake_submit` | AI 上传资料：拿字段组 → 必要时按核实结果修正表头重扫 → 交字段方案 |
| `review` | `journal_next`、`journal_todos`、`journal_submit`、`journal_report`、`journal_lessons`、`journal_features` | 复核会话看进度/待办、交结论、记经验、汇报 |
| `workflow` | `journal_features`、`journal_inspect`、`journal_start`、`journal_next`、`journal_todos`、`journal_submit`、`journal_report`、`journal_lessons` | 从读表、起功能一路干到复核汇报（除 intake 外的 8 个） |
| `all`（默认） | 全部 11 个 | 不确定会用到哪组，或自己要在对话里走完整条链 |

同一会话重复调用或交叉加载不同分组不会重复注册；工具只在当前进程的本会话有效，
agent 销毁或插件卸载时回收。**重启、新建会话或后续调用报未知工具时，再调一次
`journal_load` 即可。** AI 上传和复核的叫醒消息、页面上的可复制指令都已自带
「先调用 `journal_load(group=…)`」的引导；自己写提示词时记得先让 AI 加载对应分组。

定制模式不吃这一套：会话创建或从空白会话切到定制预设时，Host 把 `journal_custom_brief`、
`journal_custom_acceptance`、`journal_custom_submit`、`journal_custom_include`、
`journal_custom_asset` 直接注册进该 agent 的 scope，并在同一 scope 遮掉旧的
`journal_load`，不需要模型“先加载”。

## 定制模式与运行目录（Custom）

**定制模式**是审计工作台插件声明的第六个 agent preset（id `custom`，紧接 DSH 自带五个模式）：**用户说清目标和材料，AI 针对这一次任务现场定制处理办法，自己定验收，平台留痕、执行并渲染交付**。它不规定固定算法、字段或业务口径。

入口是 DSH 的普通新会话，也可从实验区的「＋ 新建功能」框进入：插件调用 DSH 的 `uiWorkspace.startSession(undefined, { agentPreset: 'custom' })` 打开空白会话并预选「定制模式」，再把资料、目标直接交给 AI。用户不用先来工作台填表或上传，也不用复制提示词。审计工作台前端只有**工作区 / 实验区**两个入口；实验区按功能目录展示自建方法，不是审批队列。定制运行独立于正式工作区：不读 `task.json`、不要求资料类型/映射、不进 `journal_features`，不改变既有功能的门槛与口径；运行时的原件副本、work 等只在本次运行目录，不写入正式工作区。进入定制模式的 Agent 会在自己的运行时上下文自动收到实验区已有功能的元数据（`slug`、英文规范 `name`、中文显示 `title`、`description`），不必先调工具才知道已经定制过哪些功能；其他 Agent preset 不注册这条上下文。

模式自带什么、由谁负责：

| 层 | 内容 |
|---|---|
| preset 自带 | **完整人设（`complete: true`）**的中文编号角色提示词：说明目标导向、已有功能元数据怎么看、工具与语言习惯（跟随用户语言；工具名、字段名、状态码保持英文）、资料/验收/交付边界及回执后覆盖保存协议；只在本 preset 作用域生效，且是定制模式**唯一的系统提示词**（工具 schema 仍单独下发给模型）。**原生注册表白名单**：`@deepseek-ai/dsh-tool-registry-native` 的 `allow` 只列 preset 自带的 `pwsh` 或 `bash`（按平台只挂其中一个）、`read`、`read_image`、`write`、`edit`、`apply_patch`、`glob`、`grep`、`ask_user_question`、`todo_write`，再加 Host 注入的五个 `journal_custom_*`；另有时间上下文与上下文压缩。不含固定审计流程、正式复核工具，也不带入标准模式、Host 全局或用户可选插件的任何其他工具 |
| Host 按会话注入 | agent 以 `custom` 预设创建或重组时，把五个 `journal_custom_*` 工具挂进该 agent；同时只在该 agent 的 `systemPrompt` 作用域注册实验区已有功能的元数据运行时上下文。标准、聊天、PTC、极简、Cordis 等其他 preset 的会话既看不到工具，也不注册、不接收元数据上下文。工具不接受模型传运行 id，Host 只按当前会话绑定找运行目录，避免写错运行 |
| AI 执行 | 看原件、决定读表/清洗/算法、在本次运行的 `work/` 写脚本与机器答案；正式提交前自定验收标准；被驳回按回执修正实质答案；取得成功回执（`accepted`／`accepted_with_warnings`／`needs_review`）后必须把可迁移方法保存到功能目录 `.labs/<function_slug>/` |
| 平台执行 | 首条任务消息进来即在 `.labs/_runs/<run_id>/` 建运行目录并绑定；原生附件/明确给出的本机路径资料按原始字节放本次运行的只读副本；冻结验收；运行检查脚本；原件哈希复核；给回执；从答案程序渲染 xlsx 到独立交付目录；AI 保存功能时覆盖同一功能目录、立即生效，把本次运行现场整体移入该功能的 `runs/<run_id>/`，并把本次 `work/` 下的业务脚本收集到 `scripts/<run_id>/` |
| 人可选做 | 到实验区点功能卡查看当前方法、修改内容（直接覆盖）、停用/重新启用、删除功能；在功能内查看每次运行的详情（原件副本、冻结验收、最近回执、目录文件清单），或删除单次运行；实验区首页列出尚未归属任何功能的进行中运行，同样可查看或删除。目前**不设人工审批/采用/版本历史**；`review` 只是不能机械验证部分的局限记录，不挡交付或方法覆盖保存。是否把成熟做法提升为正式工作区固定功能是以后的事 |

**提示词语言与工具边界**：定制模式的系统提示词只有 preset 里的一份中文角色提示词，用 `complete: true` 设为完整人设。DSH 不再往系统提示里拼通用身份、工具使用指导、交付文件引用、harness/Web 开发说明或全局插件的提示段；工具 schema 仍随实际可用工具单独下发，工作目录、时间等运行时信息仍作为独立的 user 消息上下文提供，不是第二份系统人设。中文按“工作原则 / 资料与验收 / 回执之后 / 收尾”编号写短规则；不整段翻译成英文，也不中英各写一份。序时账、银行流水、凭证等业务口径保持中文原词，工具名、字段名、状态码按真实 schema 原样用英文；模型跟随用户语言回答。语言不制造第二套规则，平台协议由这一份中文人设讲清。

工具边界由原生注册表 `@deepseek-ai/dsh-tool-registry-native` 的 `allow` 闭合：只列 preset 自己声明的 `pwsh`/`bash`（按平台实际挂载一个）、`read`、`read_image`、`write`、`edit`、`apply_patch`、`glob`、`grep`、`ask_user_question`、`todo_write` 和 Host 按会话注入的五个 `journal_custom_*`。白名单之外的名称既不向模型声明，也不可调用；五个专属工具仍由 Host 动态注册，挂载晚于 preset 装载也不受影响。这样不依赖用户是否另外安装插件：`xl_load` / `xl_*` 来自可选的 `dsh-excel-use`，定制模式不放行也不在提示中要求调用；`cua_run_code`、`remote_list_hosts`、`load_workspace_dependencies` 等 Host 全局工具同样不进工具表，CUA 那类独立挂载的提示段也被完整人设屏蔽。只留五个专属工具不够（AI 还需要读原件、写脚本和跑 Python 检查），照搬标准模式则会把计划模式、子代理、web、DSH skill、goal/schedule、present/document、Cordis 与插件管理等无关能力重新带回来。只有出现真实的长时命令需求时，才评估是否把 `tool-jobs` 等单项加入 `allow`。

交互与落盘规则：

1. Host 监听 `agent/created`、`tools/change` 与 `agent-preset/selected`，并以 `agentPresets.composedPreset(agent.ctx)` 的**实时组合**判断是否 `custom`：DSH 新会话先用默认预设创建空白 Agent，用户在输入框切换预设时只重组 composition、不重发 `agent/created`，所以既要在重组后补挂，也要在切走时卸下。`session.header.agentPreset` 只是会话创建时的初始值，不会随后续切换回写，不能拿它当当前模式。`tools/change` 在重挂组合后触发，`agent-preset/selected` 带会话 id 与目标预设名；切回标准、其他预设或 Agent 销毁、插件卸载时，五个专属工具、`journal_load` 限制、`pre-step` 监听与该 Agent 的元数据上下文一起释放。`pre-step` 进入模型步前还会再核对实时组合，若不是 `custom` 就直接放行并卸下残留，不读取该会话消息、不建立运行。只有 preset 为 `custom` 的 Agent 才注册这些能力和元数据目录。首个真实用户回合进入模型前，平台从用户正文取目标原文与自动短名，在 `.labs/_runs/<run_id>/` 建立本次运行并写入 `session_id`；不会提前生成功能目录。即使 AI 之后忘了调用工具，这次运行也已经有工作目录。
2. DSH 的原生文件附件与图片附件由 Host 从附件服务读原始字节存入本次运行的 `sources/files/`，记录 DSH `attachment_id`、消息 id 与原件哈希；同一附件重放幂等，同名不同文件自动加序号不覆盖。后续回合补传的资料仍归同一运行。用户只给了本机路径时，AI 用 `journal_custom_include` 交由 Host 逐个复制进本次运行的原件副本区，逐条返回入档或失败原因；重复的同路径同字节幂等。原件副本随运行目录保留到有人删除这次运行，它是可管理的运行文件，不是不可删的永久证据档案。
3. 附件读取失败、空文件、超限等在运行状态留 `input_errors`，不吞掉运行也不让 AI 以为资料已留存；`brief` 可见。
4. 验收定义登记前可补资料；登记后 `acceptance_frozen` 与本次运行的原件副本锁定，再传附件不会改输入，只在 `input_errors` 留拒收原因。一次会话只有一份运行，不同会话的运行互不可见，拿别会话的 Agent 调绑定工具会被拒绝。
5. AI 正式交答案必须走 `journal_custom_submit`；最终交付件由平台程序渲染，不靠 AI 自报“完成”。AI 的普通对话是执行界面，实验区不展示待办式审批列表；`accepted` 与 `needs_review` 只描述 AI 自拟验收的结果，不是人工结论，也不挡方法保存。
6. 取得成功回执（`accepted`／`accepted_with_warnings`／`needs_review`）后**必须**调用 `journal_custom_asset` 保存可复用方法：只提炼可迁移的目标/所需资料、流程与门槛、经验（含条件与反例）、呈现表字段规格和可跨批次复算的机械校验；不把本次行号、笔数、金额、命中结果或业务脚本写死进方法。保存时传 `function_slug`（小写英文目录名，如 `bank_match`）和中文 `title`：同类任务沿用已有功能的 slug 直接覆盖；新功能另起简洁 slug。保存即生效、自动出现在实验区，不需要人工审批；`SKILL.md` 的英文规范 `name` 由 slug 派生（下划线转连字符 `bank-match`），中文 `title` 只作显示名。平台同时把本次 `work/` 下 AI 写的业务脚本（`.py/.sql/.js/.mjs/.sh/.ps1`）收集到该功能 `scripts/<run_id>/`（答案、临时数据和缓存不进 `scripts/`），并把本次运行目录整体归入 `runs/<run_id>/`。

存储（全部在 `.labs` 下可见；没有系统临时运行区）：

```text
_storage_jobs/.labs/
  bank_match/                      # 一个功能一个目录，目录名 = function_slug
    manifest.json                  # 唯一结构化事实源：slug/标题/目标/流程/呈现/校验；不存版本号
    SKILL.md                       # YAML 元数据（英文规范 name + description）+ 中文正文
    references/lessons.md          # 判断经验、条件、反例
    assets/presentation.json       # 给用户的表、列顺序、显示名、类型、格式（manifest 的派生副本）
    checks/contracts.json          # 可机械复算的约束清单（manifest 的派生副本）
    scripts/
      lab_3858ba18/                # 一次运行 work/ 下收集到的业务脚本
        check.py
        build_answer.py
        ...
    runs/
      lab_xxxxxxxx/                # 本次运行的完整现场，保存功能时自动归入
        lab.json                   # 目标、来源清单、状态、最近回执等运行状态
        sources/files/             # 原件只读副本，按哈希复核
        work/                      # AI 写脚本和答案的工作目录
        acceptance/                # contract.json + checker.py（提交前冻结，不可改写）
        current-answer.json        # 当前提交的答案副本（覆盖）
        check-output.json          # 最近一次检查脚本写出的机器结果
        render-meta.json           # 平台渲染交付件时的元数据
  _runs/
    lab_xxxxxxxx/                  # 尚未保存功能的运行暂存（同结构），首页可查看/删除；清空后目录移除
```

- **一个功能一份文件夹**：不再有 `assets/<asset_id>/versions/vNNNN/`、`asset.json`、当前生效版本或历史版本。不存在代码会把 `assets/`、`lessons/`、`scripts/`、`runs/`、`_runs/`、`lab_*` 或 `library.json` 当作功能读取。
- **保存直接覆盖**：同一 `function_slug` 再次保存——无论 AI 工具还是实验区人工修改——直接覆盖 `manifest.json`、`SKILL.md`、`references/lessons.md`、`assets/presentation.json`、`checks/contracts.json`，立即生效，不保留旧版；`scripts/` 与 `runs/` 保持不动。
- **不绑定功能到某次运行**：不同会话只要做同一个功能，就读写同一份 `<slug>/` 功能目录；功能自身不挂任何运行。脚本按运行 id 分开放：同一运行再保存覆盖 `scripts/<run_id>/` 下该运行的脚本，不同会话/运行的脚本各自保留，互不覆盖。运行目录也按运行 id 各自独立。
- **运行目录（不再是系统临时区）**：定制会话开始时在 `.labs/_runs/<run_id>/` 落盘；保存功能时随功能绑定整体移入 `.labs/<slug>/runs/<run_id>/`（同一 jobs 卷内重命名），之后同一会话继续提交仍使用移入后的目录。运行目录保存原件副本、`work/`、冻结验收、当前答案副本、最近检查输出与渲染元数据；它一直保留到有人在实验区界面删除这次运行（或删除其所属功能），不依赖系统临时目录清理，也没有自动过期。
- **运行管理 UI**：功能详情下方「运行记录」列出 `runs/<run_id>/`，每个运行可展开查看目标、目录、原件副本（文件名/字节/SHA-256/来源）、冻结验收项、最近回执（状态、是否已渲染、逐条结果）与目录文件清单；红色删除确认只删这次运行的 `runs/<run_id>/` 或 `_runs/<run_id>/`，**已收集到 `scripts/<run_id>/` 的业务脚本保留**。实验区首页的「未归属运行」列出暂存在 `_runs/` 的进行中会话运行，同样可查看或删除；删除进行中会话的运行后，该会话再调用工具会提示运行不存在。删除整个功能会连 `runs/` 与 `scripts/` 一起永久删除，界面确认框会写明范围。旧版迁移过来的 `bank_match/scripts/lab_3858ba18/` 只有脚本，没有对应的 `runs/lab_3858ba18/` 现场，界面不会为它伪造运行记录。
- **停用与删除**：停用只把 `manifest.json` 的 `archived` 置真，目录、方法、脚本和运行记录都保留；停用功能不进上下文目录、不进 `brief`、拒绝覆盖保存，重新启用即恢复。删除功能永久删除整个 `<slug>/` 目录（含 SKILL.md、经验、呈现/校验文件、`scripts/` 与 `runs/`），不可恢复。
- **交付件**：验收得到 `accepted`、`accepted_with_warnings` 或 `needs_review` 后，程序用 `src/lab_render.py`（openpyxl）从当前答案生成工作簿，写到 `_storage_jobs/deliverables/<run_id>.xlsx`，回执带绝对路径 `render.path`。同一运行重交成功会覆盖这份交付件；`rejected` 不更新交付件；`render_failed` 表示平台渲染器自身失败，不留半成品。删除运行现场不会连带删交付件，交付件独立于 `.labs`。
- `_storage_jobs/`（含 `.labs` 与 `deliverables`）是被 gitignore 的本地运行目录；原件副本、答案、交付件都可能是敏感明文，分享/备份时注意范围；删除运行或功能没有回收站。

**`SKILL.md` 元数据层与已有功能注入（仅定制模式）**：

- 每个功能的 `SKILL.md` 顶部是 YAML frontmatter，只含 `name` 与 `description`，没有 `version`。`name` 是**英文规范名**：由目录 `slug` 派生，把下划线换成连字符（`bank_match` → `bank-match`），只含小写字母、数字、单个连字符，长度不超过 64；与常见 Agent Skill 的名称规范一致。`description` 是目标 `purpose` 压成单行、最多 200 字的摘要，超出以 `…` 截断。中文显示名保留在 `manifest.title` 与正文标题（`# …`）里，不放进 `name`。正文才是完整方法内容。
- Host 的 `activeSkillGroups`／`renderSkillCatalog` 从未停用功能的 `manifest.json` 派生目录；上下文里每条只列 `slug`（目录名）、`name`（英文规范名）、`title`（中文显示名）、`description`，不塞正文、`workflow`、`lessons`、呈现规格、校验、脚本或内部 id。
- 注入点是 `agent.ctx.systemPrompt.context({ name: 'journal:experiment-skill-metadata', order: 300, required: true, interpolate: false, text })`，只在该 Agent 以 `custom` 预设挂载时注册。DSH 把它作为带来源的运行时上下文；因 `required: true`，即使关闭可选 runtime context 它也保留。它不注册成 DSH 全局 skill、不改任何其他 preset 的提示词或工具表。
- 每次 `agent/pre-step` 进入模型步前刷新当前生效目录；保存覆盖、停用、重新启用、删除功能后，从下一次模型请求开始反映。内容没变时 DSH 不重复发快照，变了则由其 `RuntimeContextProjection` 追加替换说明，旧快照不再生效。全部停用或删除后目录为空，不再注入旧功能名。
- 同一仓库的多个 `custom` 会话各自在自己的 Agent 作用域注册，但读同一份实验区功能目录，所以新会话能看到其他会话已经做成的功能、覆盖更新同一个功能。切回标准或其他预设、Agent 销毁、插件卸载时，上下文注册随工具一起释放；其他五个内置模式从未注册，也不在主 prompt 中插入这些元数据。`journal_custom_brief` 仍用于按需取完整方法与 `function_slug`，不是发现已有功能的唯一入口。

模式的系统提示词只规定目标导向的角色、边界与验收协议，不规定 AI 用什么工具、怎样清洗或算法。插件不接模型 API；推理由使用当前 DSH 会话所选模型的正常 agent 完成。验收脚本与普通 agent 的 shell 一样以本机用户权限运行，这是实验区能力，不是对抗恶意代码的生产隔离保证；`accepted` 也只表示满足 AI 自拟且当时实际执行的验收，不代表审计结论经人工确认。

## 配置（都可省）

默认：**项目根 = 当前会话的工作目录**，解释器自动找 `.venv/Scripts/python.exe`（兼容旧 `venv`），
任务目录用 `<项目根>/_storage_jobs`。工作台在侧边栏、没有会话可用，所以
**用页面的话必须配 `repoRoot`**（否则页面不知道去哪个仓库跑）：

```yaml
- id: dsh-journal-workbench
  name: dsh-journal-workbench
  config:
    repoRoot: D:\path\to\Accounting-Entry-Test
    python: D:\path\to\.venv\Scripts\python.exe
    jobsDir: D:\path\to\_storage_jobs
    timeoutMs: 1800000     # 单次后台跑的上限，默认 30 分钟
    reviewLimit: 20        # 每次内联多少条待办
    autoWake: true         # 跑到复核位自动叫醒发起它的 agent（默认关，页面上的按钮手动叫）
    reviewPreset: standard # 复核会话用哪个 agent preset（决定它有没有读写文件/跑脚本的工具）
    labCheckTimeoutMs: 180000 # 定制实验验收脚本的单次超时（毫秒，默认 180000）
```

`autoWake: false` 关掉自动叫醒后，页面上的「叫 AI 复核」仍然可用（它是手动的）。
`reviewPreset` 默认 `standard`（DSH 自带的完整工具组合）。改成 `minimal` 之类
会**拿掉复核会话的文件与脚本工具**——它能干活，但只能一条条用眼睛看，条目多时会很辛苦。

只装在 `desktop`（web）profile 上生效。页面与工具共用同一份配置。

## 页面（左侧边栏 + 对话页签，两处同一个工作台）

两处入口、同一个组件、同一份数据，只是进的门不同：

- **左侧边栏**（`sidebar.panellist` 图标 + `main` 整页）：工作台不属于某一个对话，
  它是账自己的地方。这条入口拿不到"发起它的会话"，所以项目根要写在插件配置里
  （`repoRoot`，见上一节），页面请求不带 `sid`。
- **对话里的页签**（`conversation.view`，id `journal`）：就在当前会话里看，不用先
  离开对话。这条入口带着 `sessionId`，项目根可以按会话的工作目录解析。

```
┌ 主区 ───────────────────────────────────┬ 右栏 ────────────┐
│ 环境配置  可以用了                  打开 │ 任务           ＋ │
│ Python 3.13.5 · venv ✓                   │ 11 月账    当前   │
│ torch 2.13.0+cu126（CUDA 12.6）          │ 序时账1.xlsx …    │
│                                          │ [清洗✓][现金流⏸]  │
│ 功能                                     │ [对方科目✕]…      │
│ ┌────────┐┌────────┐┌────────┐┌────────┐│                  │
│ │序时账清洗││现金流量││对方科目││分录测试││ 全年账            │
│ │ 已完成  ││等你复核 ││ 失败   ││依赖未完成││ …               │
│ └────────┘└────────┘└────────┘└────────┘│                  │
└──────────────────────────────────────────┴──────────────────┘
                             ↑ 竖条可拖（双击复位）
```

- **主区**：环境配置压在左上角（配一次就不动），下面是一个功能一个框、一行四个。
  框里只有名字和状态；描述、阶段链、为什么现在不能跑，都在点开之后那一页——
  不能跑也点得动，进去会写清原因。
- **右栏**：全部属于工作区。一个工作区装**资料**：序时账、银行流水（可多份文件）、
  采购明细，每类最多一份，功能都从这批资料起跑。每块下面的 chip 显示各功能跑到哪，
  点一下直接进那个功能。删除、重算科目组合也在这里。
- **新建工作区不是"先选层再传账"**：先建空工作区，再在「资料」里**先把文件传进来**。
  `scan` 只读表头区、按完整列名分组（一份文件里的账、流水、说明页会分成不同组）；
  每组单独选类型、配那类资料的**门槛字段**（所有功能声明的必须字段并集）。
  缺必须字段建不出这份资料——这是刻意的，缺摘要的账清洗会把整本判成「未分类」。
  表头按真实单元格读，不信导出文件里过期的只读尺寸；标题区下面才是列名、或父列下再分
  借贷子列的两层表头，都整块识别，子表头不会混进数据。同模板多个月的流水各自在标题区
  带唯一账号时，`账号(标题区)` 逐表取值（月/户不同不算冲突）；同一张表标题区出现多个
  不同账号仍警告、不自动猜。某个月 0 笔只是正常空表，银行导出里表示零的 `--` 占位也不
  算金额解析失败；AI 的 brief 与试读校验与读表口径一致。
- **建工作区时先对一次科目**：上传后解析账，顺带把一级科目归一化（剥二级后缀 +
  查别名表），归一完仍不是标准一级科目的写法（客户名、银行账户名、临时科目…）
  会在新建卡片里列出来，一行一个下拉：挑好标准科目、点确认，写进全局别名表并
  重新识别这份账；不想对也能直接开始，只是那几行少了科目信号。这一步只在建
  工作区时问——跑起来之后再改别名表，得把已经判好的账整本重算。
- **删任务就是真删**：目录（账 + 解析结果 + 产物 + `decisions/`）连同它名下的运行
  记录一起删掉。点两下确认，红条会写清删的是什么、不能恢复。没有回收站——那条路
  只做了一半（挪进 `.trash` 但页面上恢复不了），既不保护也不省空间。老版本压进去
  的东西还留着，右栏底下会报"回收站残留 N 项 · 32MB"，给一个「清空」，删不删由人点。
- **环境配置是五步**：Python 解释器 → 虚拟环境 → 基础依赖 → 模型依赖（CPU/GPU 二选一）
  → 模型文件（hajishou-V2.0）。点「一键安装」会按顺序把缺的装完。打包版的引擎目录是
  `%LOCALAPPDATA%\dsh-auditor\engine`，而 **venv 建在它的兄弟目录
  `%LOCALAPPDATA%\dsh-auditor\venv`**：DSH 的 Windows 沙箱会给引擎目录打 ACL，venv 的
  启动器躺在里面会读不到 `pyvenv.cfg`（报错像"没装 Python"）。老装在引擎目录里的
  venv 仍能接着用；一旦探测失败，第 2 步的按钮会变成「迁移虚拟环境」——只改名 +
  目录联接，依赖不重装。探测失败和"没装"分开显示（带退出码与 stderr 首行），
  别把"路径被挡住"当"缺环境"去重装。
- **已安装内容管理**：环境页逐项列出 Python 解释器、虚拟环境、基础依赖、模型依赖、
  模型文件的状态、版本/说明、路径和占用；缺的给「安装 / 补齐安装」，已装且托管的给
  「删除」（二次确认）。占用按真实目录大小算：Python / venv / 模型目录，基础与模型依赖
  标「计入 venv」不重复计数。删除走后台任务（`/env/remove`，在同一终端显示日志），
  **只动插件托管的位置**（`%LOCALAPPDATA%\dsh-auditor\python`、同级 `venv`、随包引擎的
  `core\nn\_storage`）：开发版项目的 `.venv`、系统 Python、外部/legacy 环境只展示，
  不提供删除。依赖要自上而下删：venv 在时不能删 Python，模型依赖在时不能删基础依赖
  （numpy 也是 torch 的依赖），venv 会连同其中全部依赖包一起删；模型目录删除后重建空目录，
  Python / venv / 依赖保留。同一时刻只允许一个安装或清理任务。清单接口
  `GET /plugin/journal/env/inventory`，删除 `POST /plugin/journal/env/remove {target}`。
  单独补装也按顺序：基础 / 模型依赖要有可用的 venv，模型文件要先有模型依赖（含 modelscope）；
  前置没满足时按钮禁用并写明原因，后端 `buildPlan` 同样拦截。
  开发版/外部环境没有插件托管项时，占用区会直接写明「当前没有插件托管的已安装内容」和外部只读说明，
  不显示成「托管占用约 0KB」造成接口没数据的误会。**旧版第六项 BGE 基座缓存兼容**：当前推理只读
  `_storage/fine_tuned`，不再安装/要求 BGE；但旧用户 `engine\core\nn\models` 里遗留下来的 BGE 缓存
  （ModelScope 快照或本地平铺目录）存在时，清单末尾多一行「旧版基座模型（BGE）· 旧版缓存」，
  计入托管占用且可删除（`target=bge` 只删这个缓存目录，模型/venv/依赖保留），它不是必装步骤、
  不影响五步 `ready`/`blockers`；目录不在时该行不出现，npm 新用户看不到它。开发版仓库自己的
  `core\nn\models` 同样只展示不能删。
- 右栏有两个定时动作：任务清单（`/tasks`）与运行记录（`/jobs`）一起每 1.5~5 秒刷一次
  （功能卡的状态是从 `task.runs` 算出来的，只刷其中一个，跑完的功能会一直显示等复核），
  另外页签从后台切回来、窗口重新聚焦时立刻再刷一次。
- 右栏宽度可拖（260–460，默认 288），拖过就记住（`localStorage`）。复核表宽
  不够时往右拖一下就行。
- 点功能后，主区换成那个功能的阶段时间线 + 复核表 + 结果，右栏不动。
- **结果页只有两件东西：产物的表和下载**。统计条、业务桶分布那些汇总都拿掉了——
  表里本来就有，摆两遍只是让人多划两屏。每个功能因此长得一样：跑完就是
  「这里有一份产物，看，或者拿走」。
- **表就铺在页面上**：sheet 页签、搜索（在整张表上搜，窗口跳到命中行，行号仍是
  原表位置）、点单元格复制、滚到哪儿读哪儿。虚拟滚动只渲看得见的那几十行，
  滚起来是顺的。**但预览只给前 300 行**：结果表动辄几千行，整表铺开没人真去
  看第 4,000 行，页脚会写明"只预览了多少行"，要看全部就下载。只读；改结论仍旧
  走复核表。
  **HTML 报告走另一种读法**：直接 iframe 在页面上打开（`/download?...&inline=1`，
  iframe 带 sandbox），不用先下载；PDF 是归档件，只给下载。
  能预览的表格是 xlsx/xls/xlsm/ods/csv；parquet 之类只给下载。
- 功能页右上角只有一个「▶ 开始处理」：进哪个功能就只跑哪个，不给"还能改选别的"。
  在跑的时候按钮变成「■ 中止」——关掉页面不会停进程，必须点它（后端先杀进程、
  再写 `aborted`；`resume` 从断点继续，已完成的阶段不重算）。
- 同一份账上同一个功能只允许一个没跑完的运行：连点两下会被后端挡下来，
  并告诉你那个运行在哪儿。
- **功能之间自动衔接**：管线是「对方科目分析 → 序时账清洗 → 现金流 / 分录测试」，
  顺序在 `journal_io/contracts.py` 的 `DOMAINS.features` 里定（也是卡片的左右顺序）。
  后一个接同一任务里最近一次跑完的前置（功能的 `accepts_upstream` 声明），
  `link` 阶段把上游产物搬进来，`read`、`clean` 显示"跳过"。
  清洗接对方科目时**不跳读表**——它自己读账，只把对方科目那张行表接过来，
  原样留给下游分录测试的「科目对」；它自己的交付物里**不贴**对方科目两列
  （行级表装不下一对多的配对，贴着只会"像却不对"）。
- **复核会话按任务绑**（`task.json` 的 `session`）：同一份账上先判清洗、再判
  现金流、再判分录测试，都在同一个会话里，口径不用重讲；换任务才换会话。
  AI 上传与复核共用这一个绑定。若绑的 DSH 会话被归档或删除/无法恢复，下次
  需要 AI 时不再往旧会话投：新建一个会话并把 `session`、`session_preset` 改绑过去。
  归档的旧会话不会被删除、取消归档或自动切回；它以后就算取消归档，也只是旧历史。

页面不认功能名：功能框、阶段链、必需字段、复核表的取值全部来自
`/plugin/journal/features` 与 `/plugin/journal/review`。加一个功能不用改前端。

进度不用问 Python：时间线读 `state.json`，在跑时再叠上后台进程的 stderr 尾巴，
所以刷新页面不会触发任何 Python 调用。

## 页面用的接口（排障用）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/plugin/journal/jobs` | 任务清单 + 项目根 |
| GET | `/plugin/journal/job?id=` | 状态、阶段链、在跑进度、产物 |
| GET | `/plugin/journal/review?id=&stage=` | 待办条目 + 合法取值 + 已交结论 |
| GET | `/plugin/journal/features` | 功能清单（含阶段链） |
| GET | `/plugin/journal/download?id=&key=` | 产物（只认 state 里登记过的路径） |
| GET | `/plugin/journal/preview?id=&key=&sheet=&q=&offset=&limit=` | 产物预览：一页表格（默认 500 行，整表最多给前 300 行）+ 搜索 |
| POST | `/plugin/journal/upload?name=&task=` | 上传原件（写进当前工作区的 `uploads/`，保存工作区后自动删） |
| POST | `/plugin/journal/scan` | 扫描上传文件的所有 Sheet：表头行、列名、按完整列名分组（不选类型、不建任务） |
| POST | `/plugin/journal/map` | 列名 + 资料类型 → 字段映射（纯函数，不读文件） |
| POST | `/plugin/journal/rescan` | 改表头行后带覆盖重扫这一张（只读表头区） |
| POST | `/plugin/journal/inspect` | 读表（不加载模型） |
| POST | `/plugin/journal/tasks` | 建工作区 / 加资料：按 files / sheets / groups 落盘 + **解析一次账**（`ledger/prepared/`）+ 算科目组合 + 报出对不上的科目；同类资料第二份直接拒绝 |
| POST | `/plugin/journal/tasks/subjects` | 把「账上写法 → 标准科目」写进别名表，再重新解析这份账 |
| POST | `/plugin/journal/tasks/delete` | 删任务：目录 + 它名下的运行记录一起删（没有回收站） |
| POST | `/plugin/journal/tasks/trash/purge` | 清空旧版本留下的 `.trash`（页面上点了才做） |
| POST | `/plugin/journal/start` | 在这个任务上跑一个功能（默认载入任务已解析的账） |
| POST | `/plugin/journal/decide` | 交结论 / 弃权 |
| POST | `/plugin/journal/resume` | 失败/中止后重试 |
| POST | `/plugin/journal/stop` | 中止：先杀进程、再写 `aborted` |
| GET/POST | `/plugin/journal/assets/*` | 实验区功能目录：`GET /assets/list` 返回全部功能摘要（`assets`，按更新时间倒序，每项有 `slug`、`title`、`status`、`run_count` 等）以及未归属功能的进行中运行 `pending_runs`；`GET /assets/view?slug=` 看当前方法、`files`、已收集脚本 `scripts` 与运行记录 `runs`；`GET /assets/run?run_id=&slug=` 看一次运行的完整只读详情（作用域、目录、原件副本、冻结验收、最近回执、`files` 文件清单）；`GET /assets/download?slug=&file=` 导出四个派生文件之一（白名单 `SKILL.md`／`references/lessons.md`／`assets/presentation.json`／`checks/contracts.json`）。`POST /assets/save` 按 `slug` 直接覆盖方法（人工修改也立即生效）、`/assets/archive` 停用/重新启用、`/assets/delete` 永久删除整个功能目录（含 `scripts/` 与 `runs/`）；`POST /assets/run/delete` 只删除单次运行的现场目录（带 `slug` 时校验归属），已收集到该运行 `scripts/` 的脚本保留。无 `/lab/*`、无 `/assets/confirm`、无 `/assets/restore` 等旧接口；AI 只经会话绑定工具写，不能删除或停用 |

只读接口不强制 `sid`：侧栏那条入口没有会话，插件按 `repoRoot` 或当前工作目录找项目；
从对话页签进来时带 `sid`，既能按会话目录找项目，也让 agent 侧的"叫醒"知道该叫谁。

## 工具

`journal_load` 加载后的 11 个工具（分组见上表，`journal_intake_*` 详见下面 AI 上传说明）：

| 工具 | 什么时候用 |
|---|---|
| `journal_features` | 先看有哪些功能、每个功能的阶段链与必需字段 |
| `journal_inspect` | 读一份表：列名/建议映射/缺哪些必需字段；`kind` 决定按哪套字段看。表头不在第一行会自动探，`sheet`/`header_row` 可指定（与页面同一条路）；两个输入的功能把流水放 `bank` 一次看两份 |
| `journal_start` | 建**一条功能线运行**并后台跑，立刻返 `run_id`；按 `upstream_required` 自动补前置（起 cleaning 先跑 contra），一个功能停在复核位、提交后继续下一个；同一条线上加功能并进已有 Run。银行流水用 `bank`（可重复）/ `bank_options` 传，每张的 sheet/表头行/映射按 `文件!sheet`（或 `文件名`、`sheet名`）给——逐张都给全了，合并就照它读，不再探表头；配不上的账号用 `pairing`（账号 → 科目）指一次 |
| `journal_next` | 给 `job_id` → 阶段链 + **待办全貌**（组数/张数、桶与置信度分布）+ 本次 `limit` 条（带整张凭证的分录）；不给 → 列在等的任务 |
| `journal_todos` | **只读**翻页（offset/limit）：把 100 多条待办一次读完，不改变任务状态，也不用先交前一批 |
| `journal_submit` | 交一批结论（或 `waive` 不改），然后后台继续 |
| `journal_report` | 结果摘要（清洗/现金流：改判 / 确认 / 弃权 / 未复核；entry_test：误报 / 保留 / 疑似 / 未复核）+ 产物路径 |
| `journal_lessons` | 把这次复核的"怎么判"追加进 `_storage_jobs/.lessons/<功能>.md`（会话没有文件工具时也能写） |

定制模式的五个会话绑定工具（由 Host 直接挂进 `custom` 预设的 agent scope，不在 `journal_load` 的 11 个里；参数均不传运行 id）：

| 工具 | 什么时候用 |
|---|---|
| `journal_custom_brief` | 只读入口：按当前会话绑定返回本次运行目录的原件绝对路径与哈希、专属 `work/` 目录、答案格式、冻结验收、最近回执、`method_assets`（所有未停用功能的完整方法全文，带 `slug`）、`experiment_functions`（现有功能目录的 `slug`/`title`/`status`/`purpose`）和 `input_errors`。运行目录在保存功能前为 `.labs/_runs/<run_id>/`，保存后为 `.labs/<slug>/runs/<run_id>/`。已有功能的短元数据另行自动注入定制模式上下文，不必等到调用它才看见 |
| `journal_custom_acceptance` | AI 为这次任务自定验收准则并冻结到本次运行目录；`check` 需 `work/` 下 Python 检查脚本，`review` 如实记为无法机械验证的局限，不冒充通过也不当审批闸门；验收定义只此一版，不覆盖不放宽 |
| `journal_custom_submit` | 交 `work/` 下答案 JSON；平台结构校验、原件副本哈希复核、运行冻结检查、返回逐条回执；`accepted`／`accepted_with_warnings`／`needs_review` 时程序渲染到独立交付目录并在回执 `render.path` 给绝对路径；`rejected` 可修正答案重交，`render_failed` 是平台渲染器自身失败；同一运行重交覆盖当前答案副本和本运行交付件，不保留提交历史 |
| `journal_custom_include` | 把用户在会话里明确提供的本机文件路径复制进本次运行的原件副本区，逐条返回入档/已存在/失败及哈希；只收用户提到的资料，不代替原生附件自动留存，不用于扫描无关文件 |
| `journal_custom_asset` | 取得成功回执（`accepted`／`accepted_with_warnings`／`needs_review`）后必须调用：把可迁移方法保存为 `.labs/<function_slug>/` 功能目录（目标/适用边界/所需资料、流程、经验、用户表列呈现规格、机械校验）。`function_slug` 必填（小写英文目录名，如 `bank_match`），同类沿用已有功能的 slug，同一 slug 直接覆盖 `manifest.json`/`SKILL.md`/references/assets/checks，不留旧版本；`SKILL.md` 的英文规范 `name` 自动由 `function_slug` 派生（下划线转连字符，如 `bank-match`）。只写方法，不固化本次行号/数量/金额/答案或业务脚本，平台同时把本次 `work/` 下业务脚本收集到该功能 `scripts/<run_id>/`，并把本次运行现场整体归入该功能 `runs/<run_id>/`；不用人工确认 |

**AI 上传的探查引导与纠错**：叫醒消息、页面可复制指令和工具说明都引导 AI
**优先用 xl 工具 + 自由发挥**。探查原始表格首选当前会话可用的 `xl_load` / `xl_*`
（`dsh-excel-use` 是可选的；工具表只有 `xl_load` 时先用它加载 xl 系列——`xl_load`
只是加载入口，不等于已经用过 xl，加载后按需真正调用 `xl_*`；没装、没挂或调用不了就跳过，
不影响流程）。xl 工具本身就可以批量盘点文件/工作簿/Sheet、看结构/
表头/样例、读值、查找/汇总等，能做什么、怎么组合都按需使用，不人为限定它只做某类检查，
也不规定 Python 专门负责盘点文件或 Sheet。可以只用 xl，也可以把它与 Python/openpyxl/pandas、
`journal_inspect` 或其它可用工具自由搭配；Python 不是必需。某种读取方式给出可疑结果
（大面积空表、只读到极少行、列明显缺失）时，先换读取方式或用另一工具交叉核实——例如
`openpyxl` 的 `read_only` 可能被不可靠的缓存 dimension 截断，要 `reset_dimensions()`
或换普通模式/其它工具，不能拿第一次盘点直接判空。建议映射和历史命中都要核对原表实际
非空率与值的分布，发现可选字段或合成列不合适时按实际数据改映射或说明风险。读取原件自由，
但不得直接改原件或绕过校验改草稿。自动扫描表头行/层数明显不对（`confident=false`、
只有一列、缺建议、warning、解析失败）时，先核实原始文件，再用 `journal_intake_rescan`
只提交本批已扫描表的 `header_row`（0 基）/ `header_rows`；它只重扫本批上传副本并返回新
brief，AI 必须按新 `group_id` 和列名再 `journal_intake_submit`，不能为可修正问题直接
`ignore`。`{}` 恢复自动识别；`proposed` 后拒绝重扫；修正记录进草稿并在最终提案里保留
`scan_overrides` 供审计。契约确实表达不了、源数据缺失或重扫后仍不自洽才 ignore，且 note
要写核实的依据；保存仍只走用户在页面点「加入工作区」。

**可选字段的自动建议**：`scan` 在表头窗口内顺带统计每列非空计数（`column_stats`，
只覆盖扫描窗口里的样例行，不是全表完整率）；brief 按组汇总并在 `column_stats_note`
说明口径，`/map` 也接受这份统计。银行流水的摘要候选（摘要/用途/客户附言/备注等）
在有样本时优先非空率更高的列，打平保留原列名优先项；流水号优先交易流水号/账户明细编号，
`凭证号`只在没有真正流水号可提供非空值时才退回；`客户附言`作为摘要、`对方账号名称`
作为交易方也有别名，不再只给核心字段。这些只影响自动建议：历史确认映射仍按签名覆盖，
最终校验/读表只认提交的映射；统计不写工作区、不替代 AI 对原表分布的核实。

**复核的粒度是"业务等价组"不是"张"**（清洗/现金流的桶复核位）：同一科目组合、摘要去掉
数字后相同的凭证被引擎压成一组、判一次抄全组，复核也按组问——一条待办带「张数」「样张」，
交一条整组跟着改。1 万张同模板凭证 = 1 条待办，不是 1 万条。

典型一轮：

```text
journal_load     group=workflow          → 先加载从读表到复核汇报的工具
journal_features                       → 知道有哪些功能（cleaning / cashflow / contra / entry_test / bank_merge / bank_match）
journal_inspect  case/序时账1.xlsx      → 确认映射（--feature 决定要哪些字段）
journal_start    feature=cleaning file=case/序时账1.xlsx
journal_next     job_id=...            → 停在 review_bucket，12 条
  （逐条判：分录 > 摘要 > 模型 Top3；拿不准的不要写进 decisions）
journal_submit   job_id=... decisions=[...]
journal_next     job_id=...            → 下一批 / 已完成
journal_report   job_id=...            → 结果摘要 + 产物路径
```

判据细节在 `features/<功能>/review-guide.md`——复核会话被叫醒时会整份发给它。

## 自动交接（M3）

任务是后台跑的，跑到 AI 阶段会停下。插件在那一刻**叫醒这个任务自己的复核会话**：

```
agent.followup(message)   → 投进 inbox 的 next-turn 并唤醒 driver
```

于是整条链不需要任何人粘一句话：页面上点「开始」→ 程序跑完 → 复核会话自己接上
「有 29 条待办」→ 判 → 交 → 程序继续 → 出结果。

**叫醒的时候给全上下文，不是只丢一句"有 N 条待办"**：账多大、停在哪个阶段、
这个功能的**复核指导整份**（`features/<id>/review-guide.md`，路径由 `journal env` 给出，见下）、
可选值是什么（从待办的 `value_enum` 来，定义从引擎的桶表来——也是 `journal env` 报的位置）、
这一批要你做什么（待办里的 `help`）、经验文件与全量待办的路径。
只给一句"去判吧"，AI 第一轮还得自己猜这是什么账、桶是什么意思。

### 复核套件（每个功能一套）

| 东西 | 放哪 | 谁维护 | 共享范围 |
|---|---|---|---|
| **复核指导**：任务、流程、工具、判定口径、交付 | `features/<功能>/review-guide.md` | 人（改完下一次叫醒就生效，不用发版） | 功能之间**隔离**，所有会话共享同一份 |
| **经验**：跨任务攒下来的"怎么判" | `_storage_jobs/.lessons/<功能>.md` | 复核会话自己追加 | 功能之间**隔离**，所有会话共享 |
| **工具**：`journal_load(group="review")` 加载的 `journal_next/submit/report/todos/lessons/features` + 读写文件 / grep / shell / python | `reviewPreset`（默认 standard）给的组合 + 工具加载器 | DSH / 插件 | preset 共享；加载结果只在**当前复核会话**有效 |

指导文件里用 `{{feature}}` `{{ledger}}` `{{task}}` `{{job_id}}` `{{stage}}`
`{{stage_id}}` `{{count}}` `{{dir}}` `{{request}}` `{{lessons}}` 占位，叫醒时替换成
这次运行的实际值——同一份文件，每份账、每个任务都能直接用。
`features/cleaning`、`features/cashflow`、`features/entry_test` 已有；对方科目还没写，
它退回一段通用流程说明（只讲流程，不讲判定口径——口径得功能自己给）。

**复核会话带 `agentPreset`（默认 `standard`）**：它和普通会话一样有读写文件、grep、
跑 shell/python 的工具。不带 preset 建出来的会话只挂得住插件自己注册的 `journal_*`
工具——AI 只能一条条肉眼看，条目一多就只能硬熬。老会话（`task.json` 里没有
`session_preset`）不会接着用，下次叫醒会换一个带工具的。

**归档或删除后的换绑**：DSH 归档会话后，旧会话可能仍留在 live agent 里，但归档门会
拦住发给它的新回合；所以插件先看 `workspaceRegistry.archivedSessionIds`，已归档就
直接新建，不 `resume`、不投递，也不把“还活着”当成可用。已删除/持久化丢失则
`resume` 失败后同样新建并改绑。换绑成功后，后续复核与 AI 上传都继续复用新会话。

- **只叫自己人**：任务由哪个会话发起（工具调用里的 agent、页面带来的 `sessionId`），
  就只叫那个 agent；命令行起的任务没有归属，不叫（叫错人比不叫更糟）。
- **同一处且同一绑定会话只叫一次**：键是 `运行:阶段:条数:已答条数:接收会话`。
  同一会话里 agent 交完结论、下游又停回同一处且条数没变（比如弃权后又停回来），
  不再叫——否则会自己叫自己转圈。归档/删除换绑后接收会话变了，旧会话叫过的待办点
  手动再叫仍会送进新会话；换绑后的新会话自己仍只叫一次。
- **agent 正在开车时不叫**：提交/轮询/续跑之后 90 秒内不再投提醒。它在复核循环里
  本来就会自己接着看，这时候再投一条，只会在它下一轮开工时冒出来，而且往往已经过时。
  `start` 不算开车——建完任务它就该走了，正需要有人叫它回来。
- **提醒自带"先核对"**：`followup` 是排队投递，排进去的时候任务确实停在复核位，
  送到时可能已经跑完。所以每条提醒末尾都写着"先 journal_next 看当前状态"。
- **失败也叫**：任务 `failed` 时发一条带 error 的消息，不然没人知道它挂了。
- 不想被"主动打断"就配 `autoWake: false`；页面上的「叫 AI 复核」是手动版本。

## 前提

- 目标仓库里有 `journal.py` 与 `.venv`（兼容旧 `venv`，或配置 `python`）；
- 分类阶段要模型交付物（`core/nn/_storage/`）齐备，否则 `clean` 阶段会失败并写明原因；
- 后台跑并发固定 1（分类吃 GPU），排队执行。

## 已知限制

- 长任务靠轮询：页面在跑的时候 0.5~1 秒读一次 `state.json`（刚建好 0.5s、跑起来
  1s、停在复核位 4s），`journal_next` 在跑的时候会等最多 40 秒等阶段推进。
  **每个状态都要继续问**——`created` 也算"还在跑"：`journal create` 建完就返回，
  python 写下 `running` 还要一两秒，这段空档里停掉轮询，页面就永远停在"刚建好"
  那一页（只能退出功能再进来才刷新，踩过）。读失败会 2 秒后重试，不放弃。
- 页面只覆盖"从零建任务 + 复核 + 下载"；批量删任务、看历史导出还没做。
- 预览是**一次性把整张表读进 Host 内存**（按文件缓存两份，切 sheet 不用重读）：
  42,683 行 × 22 列 约 2 秒、之后翻页与搜索是毫秒级。闸门是 120 万格 / 6 万行，
  超过的只留前若干行；**页面只露前 300 行**（所有功能一样，`PREVIEW_ROWS`），
  两种截断都会在页脚说明——完整内容仍以下载为准。
- 虚拟滚动的行高写死在两处（`client.js` 的 `PREVIEW_ROW_H` 与 CSS 的
  `.jw-sheet tbody tr`），改样式要一起改：只改一边，滚到底会差出几十行。
- 还没做的：多份流水的人工配对界面、低置信「时序兜底」匹配的二轮复核。

## 目前接进来的六个功能

按管线的顺序（也是页面上的顺序）：

| 功能 id | 名字 | 接谁 | 复核的是什么 | 典型待办条数 |
|---|---|---|---|---|
| `contra` | 对方科目分析 | —（第一棒，不要模型） | 多借多贷模式的配对方案（每模式一条） | 136 模式 → 91 条候选 |
| `cleaning` | 序时账清洗 | `contra` | 中/低置信凭证的业务桶 | 2,216 凭证 → 29 条 |
| `cashflow` | 现金流量表编写 | `cleaning` | 业务桶方向冲突 + 现金流条目 | 视账而定 |
| `entry_test` | 会计分录测试 | `cleaning`（它已带对方科目） | 科目组合异常 / 活动科目是不是误报 | 视账而定 |
| `bank_merge` | 银行流水合并 | —（银行流水的基座） | 无（认列错了在配置页改映射） | 0 |
| `bank_match` | 银行流水匹配 | `bank_merge` | 匹配完剩下的：流水与候选是不是同一笔 / 未达 | 视账而定 |

`entry_test` 出一份 HTML：完整性 → 画像 → 异常线索。AI 复核并进 03 表，不另开
一节；表里原列原序不动，最前面多五列
`异常原因 / 是否超过重要性水平 / AI复核后修改 / 最终异常凭证 / 业务群`，
工具条可按「仅超重要性水平 / 仅最终异常」筛，并可导出全量 CSV。
误报不删除：它留在表里标「AI复核后修改=是」「最终异常凭证=否」。
「AI复核后修改=未复核」是没交结论（保持原判），不是 AI 保留；=程序直出 是金额 /
跨期 / 现金三类，不进 AI 队列。

六个功能都是"程序阶段跑完 → 停在 AI 阶段 → agent 判 → 程序继续出表"。
银行流水这一层是两步：`bank_merge` 把多份流水（多银行 / 同银行多月 / 多 sheet）
读成一张规范表，`bank_match` **只从这张表取数**，没合并会直接报"先跑合并"。
建任务时按声明的输入角色给上传槽，流水那份可以加多份；起跑时动作层拼
`--input bank=<流水>`（可重复），新工作区再把派生资料的**字段组**（组映射 +
每张表的表头行/参与）作为 `bank_groups` 交给合并，读表计划 `source=groups`；
老工作区 / 老 agent 仍可走 `--bank-options`（`文件!sheet` 的逐张读法）兼容，
两者都没有（命令行直接给文件）才回退到探针；
表头映射与账号台账记在全局库 `_storage_jobs/.bank/`，`journal bank-lib` 可查看/删除。
加一个功能
不用改插件：功能清单、阶段链、必需字段、复核取值全部从 `journal features` 与
`review.request.json` 读。待办里插件不认识的字段会原样输出（`候选方案`、`异常类型`
就是这么显示出来的），页面复核表把「模型桶 / 置信度」并成一列「现状」，其余字段
跟在「分录」下面。
