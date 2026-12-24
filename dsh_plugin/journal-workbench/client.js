/* 会计分录工作台 —— 浏览器半边（`conversation.view` 里的一个页签）。
 *
 * 它只做「人的界面」这一件事：选功能、传账、确认字段映射、看阶段时间线、
 * 在复核表里改几条、下载产物。程序阶段在 Host 后台跑，AI 复核由同一个会话的
 * agent 在对话里做——两边写的是同一份 `decisions/<stage>.json`。
 *
 * 没有编译步骤：手写 `React.createElement`（`h`），因为这份代码装在一个
 * 不可构建的目录里，改一次就要能立刻被 loader 读到。
 */
window.__ModuleLoader__.load({
  id: 'dsh-journal-workbench',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useMemo, useRef, useState } = React
    const h = React.createElement

    const NS = 'dsh-journal-workbench'
    const API = '/plugin/journal'

    /** 哪些功能要模型（torch + 四件交付物）；其余只要有基础库就能跑。 */
    const NEEDS_MODEL = new Set(['cleaning', 'cashflow'])

    /**
     * 依赖关系的真相在功能声明里（`features/declarations.py`）：
     * `upstream_required` 是硬依赖（没跑完卡片置灰），`upstream_optional`
     * 是软依赖（跑完了自动接上，没有也能自己跑）。页面不另写一张表——
     * 以前这里手抄过一份 `FEATURE_DEPS`，和声明迟早对不上。
     */

    /** 资料类型的图标：按 kind id 认，认不出的给一张表。 */
    const KIND_ICON = { ledger: 'table', bank: 'bank', purchase: 'calculator' }

    /** 能上传的后缀。文件夹里常混着 .DS_Store / 说明.txt，先滤掉再传。 */
    const ACCEPT_FILE = /\.(xlsx|xls|xlsm|csv)$/i

    /** 一次最多几份：整本账拆成几百个文件不现实，多半是拖错目录了。 */
    const MAX_FILES = 200

    /** AI 配置等太久就给出口：10 分钟没有结果提示复制指令 / 重新叫 / 取消。 */
    const AI_TIMEOUT_MS = 10 * 60 * 1000

    const readEntries = (reader) => new Promise((resolve, reject) => reader.readEntries(resolve, reject))

    /**
     * 拖进来的是一个**文件夹**时，DataTransfer 里给的是 entry，不是文件：
     * 必须递归读一遍才拿得到里面的 xlsx。支持文件夹这件事对银行流水很实用
     * （一个目录放 12 个月），所以拖拽和"选文件夹"两条路都走这里。
     */
    async function filesFromDrop(dataTransfer) {
      const items = Array.from(dataTransfer?.items || [])
      const entries = items
        .map((item) => (item.webkitGetAsEntry ? item.webkitGetAsEntry() : null))
        .filter(Boolean)
      if (!entries.length) return Array.from(dataTransfer?.files || [])
      const out = []
      const walk = async (entry) => {
        if (entry.isFile) {
          const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
          out.push(file)
          return
        }
        if (!entry.isDirectory) return
        const reader = entry.createReader()
        let batch = await readEntries(reader)
        while (batch.length) {
          for (const child of batch) await walk(child)
          batch = await readEntries(reader)
        }
      }
      for (const entry of entries) await walk(entry)
      return out
    }

    // ── 文案 ──────────────────────────────────────────────────────────────
    // 注册进 Client 的 locale 服务；其中 zh 同时充当兜底（键缺了也别渲染成空）。
    const DICT = {
      zh: {
        tab: '审计工作台',
        title: '审计工作台',
        newJob: '新建工作区',
        noRuns: '这个功能在这份账上还没跑过。',
        startRun: '开始处理',
        collapse: '收起工作区栏',
        fieldsAuto: '字段读表时自动识别',
        // ── 新建工作区：资料类型 → 文件 → 字段 ──
        pickKind: '这批是什么资料？',
        flowKind: '选资料类型',
        flowUpload: '上传文件',
        flowFields: '确认字段',
        flowCreate: '建工作区',
        flowReadyOne: '可以加入',
        flowReady: '已备好 {n} 份',
        flowGaps: '还缺 {n} 个',
        kindNeeds: '要认这些列：{fields}',
        pickKindHint: '同一类资料一个工作区只放一份；功能自己声明要哪些资料、哪些字段',
        uploadTo: '上传{name}',
        uploadHint: '把文件拖到这里，或点击选择；一个工作区只放一份（多月分表请先合成一份）',
        uploadHintMany: '可一次选多份；工作簿里的封面、说明页会自动跳过，也能逐张改',
        uploadHintAny: 'xlsx / xls / csv；可以一次选多个，也可以整个文件夹一起传',
        stagedFiles: '已选 {n} 份文件',
        thenDrop: '把文件拖到下面，传完自动认列',
        kindAdded: '已添加',
        kindMust: '必须 {n} 字段',
        kindOptional: '可选 {n}',
        fieldsDone: '个字段已配置',
        fieldsShort: '个字段',
        fieldsAutoShort: '字段自动识别',
        addToWorkspace: '加入工作区',
        addDataset: '给「{name}」加资料',
        addDatasetBtn: '加资料',
        addFirstDataset: '加第一份资料',
        sheetsIncluded: '{n} 张参与',
        sheetsPending: '{n} 张待确认',
        showAllSheets: '展开全部 {n} 张',
        showOptional: '可选字段 {n} 个',
        foldOptional: '收起可选字段',
        datasetCount: '{n} 份',
        filesCount: '{n} 份文件',
        filesMore: '等 {n} 份',
        datasetTitle: '资料',
        datasetNoTask: '还没有工作区',
        datasetNoTaskHint: '先在右上角新建一个工作区，再往里加资料。',
        datasetEmpty: '这个工作区还没有资料。',
        datasetEmptyShort: '还没有资料',
        datasetEmptyHint: '功能要的东西都从这儿来：先加一份序时账，再按需要加银行流水。',
        datasetHint: '资料被工作区里的所有功能共用；同一类资料只能有一份，要换就新建工作区。',
        newWorkspaceHint: '先建一个空工作区，资料建好之后再往里加',
        newWorkspaceAfter: '建好后会回到工作区，在「资料」里加文件',
        taskGone: '这个工作区已经不在了（可能被删了）。回首页重新选一个。',
        addDatasetHint: '工作区里每类资料最多一份；已经有的类型不会再出现',
        needOneDataset: '至少要先加一份资料，工作区才能建起来',
        needOneDatasetAdd: '先选一类资料、确认字段，才能加进这个工作区',
        needFields: '还缺：{labels}',
        shareMapping: '这 {n} 份文件共用同一套映射（表头一致时才这样；不一致请分开建）',
        changeKind: '换类型',
        cancel: '取消',
        back: '返回',
        anyFile: '文件',
        chooseFiles: '选择文件',
        chooseFolder: '选择文件夹',
        orPick: '也可以：',
        folderHint: '整个文件夹一起传（多份流水按目录放的场景）',
        pickKindBelow: '这批文件是什么？选一类，我按它的字段认列',
        pickGroup: '按列名自动分组，逐组选类型',
        pickGroupHint: '一份文件里可以同时有序时账、流水、说明页；一组只配一次映射',
        ignoreGroup: '不加入（忽略）',
        flowScan: '识别结构',
        groupSheets: '{n} 张表',
        groupNeedSheet: '至少要有一张表参与',
        flowGroups: '{n} 组',
        hiddenSheet: '隐藏表',
        uploadFirst: '先传文件；类型等扫完再选',
        dropTitle: '点击选择文件，或把文件拖到这里',
        directionHint: '收支方向：{col}（{values}）',
        directionSignHint: '收支：按「{col}」正负折算（正→收入 / 负→支出）',
        directionAssumedHint: '收支：交易金额全为正数且没有方向列，按全部收入处理',
        partyHint: '交易方：按方向取（收入→{payer} / 支出→{payee}）',
        preambleSource: '标题区「{label}」{value}',
        derivedBy: '按「{col}」折算',
        derivedBySign: '按「{col}」正负折算（正→收入 / 负→支出）',
        partyByDirection: '按「{col}」取：收入→{payer} / 支出→{payee}',
        partyBySign: '按「{col}」正负取：正→{payer} / 负→{payee}',
        scanning: '正在识别表头…',
        needOneGroup: '至少给一组选类型、配齐字段，才能加进这个工作区',
        oneLedgerGroup: '账只支持同表头：一个工作区只能选一组序时账；列名不同的账请分开建工作区',
        noUsableFiles: '这些文件里没有能读的表（只支持 xlsx / xls / xlsm / csv）',
        tooManyFiles: '一次最多 {n} 份；整本账请先合成一份，别把整个目录拖进来',
        kindsMissing: '后端还没返回资料类型。这次改的是 Host 侧代码：把插件关掉再打开一次，然后刷新这个页面（只刷新页面不够）。',
        stagedRemove: '清空',
        cardNeedKind: '缺资料',
        cardNeedKindHint: '这个工作区里还没有「{name}」，先加一份再来跑。',
        cardDeps: '先跑：',
        changeFile: '换文件',
        needFiles: '还差：{names}',
        addFiles: '再加一份',
        removeFile: '移除',
        sheetName: '（默认表）',
        headerRow: '表头行',
        headerHint: '表头不在第一行时改这里，列会按新行重认',
        sheetsTotal: '{n} 张表',
        sheetBad: '缺 {labels}',
        sheetCheck: '表头待确认',
        sheetOk: '表头已识别',
        sheetSkipped: '不参与合并',
        bankNeedSheet: '至少要有一张表参与合并',
        changeDomain: '换类型',
        reqDone: '必需字段已识别',
        reqMissing: '还缺',
        expand: '展开调整',
        fold: '收起',
        unusedCols: '列未使用',
        andMore: '等',
        cols: '列',
        unusedHint: '不参与计算，导出时原样保留',
        soon: '未接入',
        soonHint: '这个功能还没接入，先把位置占上',
        domainNoFeature: '这类资料还没有可用的功能，加进来暂时没人能跑',
        newJobShort: '新建',
        domainCount: '{n} 个功能',
        refresh: '刷新',
        job: '运行',
        none: '（还没有工作区）',
        feature: '功能',
        file: '序时账',
        chooseFile: '点击选择文件，或把账拖到这里',
        orPath: '或者用本机路径（免上传）',
        localPath: '例如 case/序时账1.xlsx',
        inspect: '读表并确认字段',
        inspecting: '读表中…',
        uploading: '正在上传…',
        mapping: '字段映射',
        mappingHint: '必需字段认不全就没法开始',
        required: '必需',
        start: '开始',
        starting: '起跑中…',
        usesUpstream: '接着「{name}」的结果跑，已经做过的不再重做',
        stages: '阶段',
        running: '正在跑',
        logTitle: '运行日志',
        awaiting: '等你复核',
        done: '已完成',
        failed: '失败',
        pending: '未开始',
        skipped: '跳过',
        todo: '条待办',
        changed: '已改',
        reviewTag: '复核',
        submittedN: '已交 {n} 条',
        submit: '提交改判',
        reviewChoice: '这一批怎么处理：可以让这个工作区的 AI 复核，也可以不复核、直接按原判出结果。',
        waive: '不复核，直接用',
        stop: '中止',
        stopping: '中止中…',
        stopped: '已中止',
        stalled: '这个运行的进程已经不在了（被中止过，或者插件重启过），它不会再往前走。',
        stalledHint: '可以重试（已跑完的阶段不会重算），或者中止它、重新开始。',
        wake: 'AI 复核这批',
        waked: '已交给这个工作区的 AI 复核会话，它会接手这批待办',
        wakeFailed: '叫不醒复核会话（可能还没建起来）。再点一次，或让工作区自己的会话接手。',
        resume: '重试（resume）',
        download: '下载',
        result: '结果',
        noFiles: '还没有产物',
        // ── 产物预览 ──
        preview: '预览',
        previewLoading: '正在读这张表…',
        previewFail: '读不出这张表',
        previewRetry: '再试一次',
        previewSearch: '搜索这张表',
        previewEmpty: '这张表没有数据',
        previewNone: '没搜到「{q}」',
        previewRange: '第 {a}–{b} 行 / 共 {n} 行',
        previewHits: '命中 {n} 行',
        previewTruncated: '表太大，预览只含前 {n} 行（原表 {m} 行）；完整内容用下载',
        previewHitsCap: '命中较多，只显示前 {n} 行；完整内容用下载',
        previewReadonly: '只读 · 点单元格复制',
        previewCopied: '已复制：{text}',
        reportNote: '报告就在下面，看完用 PDF 归档',
        reportFrame: '会计分录测试报告',
        detailFile: '序时账（含异常标记）',
        // ── 配账：科目对应（归一化之后仍不是标准科目的写法）──
        alignTitle: '先对一下科目',
        alignHint: '这些写法不是标准一级科目（客户名、银行账户名、临时科目…）。挑一个标准科目，'
          + '点确认就写进全局别名表——以后别的账里同样的写法也按它归一。不确认也能往下跑，'
          + '只是这些行少了科目信号。',
        alignVouchers: '{n} 张凭证',
        alignProgress: '已选 {picked}/{total}',
        alignPick: '—— 选标准科目 ——',
        alignApply: '写入别名表并重新识别',
        alignSkip: '先不管，直接开始',
        alignFailed: '写入别名表失败',
        rows: '行',
        empty: '选一个工作区，或新建一个。',
        connecting: '正在连接工作台（应用刚启动时要等几秒）…',
        envTab: '环境配置',
        envTitle: '环境配置',
        envHint: '插件本身不带模型和 Python 库。第一次用先在这里装好，再去用上面的功能。',
        envRecheck: '重新检测',
        envBase: '安装基础依赖',
        envNn: '安装模型依赖',
        envModel: '下载模型',
        envMode: '安装模式',
        envCpu: 'CPU（体积小，够用）',
        envGpu: 'GPU（要显卡，包大得多）',
        envMirror: '安装源',
        envReady: '可以用了',
        envNotReady: '还不能用',
        envPackages: '依赖包',
        envModelFiles: '模型交付物',
        envLog: '安装日志',
        envRunning: '正在装…',
        envLeave: '装的时候可以离开这个页面，进度在后台；回来会接着显示（别退出 DSH）。',
        envNone: '还没开始。',
        envNeedSetup: '环境还没配好，先去「环境配置」把缺的装上。',
        envGoSetup: '去配环境',
        envModelNote: '模型来自 ModelScope：daijiaoshou/hajishou-V2.0',
        envBlockers: '还缺：',
        envSteps: '配置步骤',
        envPython: '安装 Python',
        envVenv: '创建虚拟环境',
        envVenvMove: '迁移虚拟环境',
        envAlready: '已就绪',
        envConfirmTip: '即将开始：',
        envStart: '开始',
        envInstallAll: '一键安装',
        envInstallAllHint: '按顺序把缺的装完，不用一步步点',
        envInstallAllDone: '五步都齐了，不需要再装',
        envInstallAllLeft: '还缺 {n} 步',
        envInstallCta: '开始安装',
        envManual: '也可以单独装某一步（已经就绪的会跳过）',
        envCancel: '取消',
        envStop: '中止',
        envNoCancel: '正在删除文件，这一步不能中途停止，请等它完成。',
        envCancelled: '已中止',
        envDo_python: '下载并安装 Python 3.13.5（约 28MB）',
        envDo_venv: '准备 venv：数据目录里创建；已有旧 venv 就改名迁过去（依赖不重装）',
        envDo_base: '安装基础依赖（requirements.txt，约 2 分钟）',
        envDo_nn: '安装模型版依赖（torch + transformers 等，按上面的模式与源）',
        envDo_model: '从 ModelScope 下载模型 daijiaoshou/hajishou-V2.0',
        envDo_all: '按顺序把缺的步骤装完（解释器 → venv → 依赖 → 模型，可以先离开页面）',
        envManageTitle: '已安装内容管理',
        envManageHint: '插件托管的组件可以删除，需要时再装回来；账和工作区不受影响。跑审计任务时先别删。',
        envManageLoading: '正在读取组件和磁盘占用…',
        envManageFailed: '读取组件信息失败：',
        envManageTotal: '托管占用约 {size}',
        envUsageNote: '基础依赖、模型依赖装在 venv 里，已计入其中',
        envUsageNone: '当前没有插件托管的已安装内容',
        envUsageExternal: '现在用的是开发版或外部环境（例如项目自己的 .venv、系统 Python）：插件只读取状态，不计算托管占用，也不提供删除。npm 安装版装到用户数据目录里的组件，才会在这里显示占用和删除/重装入口。',
        envUsageEmpty: '还没有由插件托管的已安装内容；装好组件后，会在这里显示占用和管理入口。',
        envRowRemoving: '正在删除…',
        envRowInstalling: '正在安装…',
        envRemovedDone: '已清理',
        envMgr_python: 'Python 解释器',
        envMgr_venv: '虚拟环境（venv）',
        envMgr_base: '基础依赖',
        envMgr_nn: '模型依赖',
        envMgr_model: '模型文件',
        envMgr_bge: '旧版基座模型（BGE）',
        envMgrInstalled: '已安装',
        envMgrPartial: '安装不完整',
        envMgrLegacy: '旧版缓存',
        envMgrMissing: '未安装',
        envMgrSystem: '系统已有',
        envMgrExternal: '外部环境',
        envMgrInVenv: '计入 venv',
        envMgrUnmanaged: '由系统或外部环境管理，这里不提供删除。',
        envMgrInstall: '安装',
        envMgrRepair: '补齐安装',
        envMgrDelete: '删除',
        envMgrConfirmDelete: '确认删除',
        envMgrDeleteAsk: '确认永久删除「{name}」？',
        envMgrDeleteFree: '约可释放 {size}。',
        envMgrDeleteNoUndo: '删除后不可恢复，需要时可重新安装；账和任务不受影响。',
        envMgrEffect_python: '会删除插件下载的 Python 解释器。',
        envMgrEffect_venv: '虚拟环境里装的全部依赖包也会一起删除（包括模型依赖）；模型文件、账和任务保留。',
        envMgrEffect_base: '会从虚拟环境中卸载基础依赖包；模型文件、模型依赖和任务保留。',
        envMgrEffect_nn: '会从虚拟环境中卸载模型依赖（含 torch）；模型文件保留，之后可重新安装并选择 CPU/GPU。',
        envMgrEffect_model: '会删除已下载的模型交付物；Python 虚拟环境和依赖包保留，下次使用需重新下载。',
        envMgrEffect_bge: '会删除旧版环境安装的 BGE 基座模型缓存；当前版本推理不再需要它，只有重新训练时才可能用到。Python、venv、依赖和当前模型交付物保留。',
        back: '返回',
        sectionConfig: '配置',
        sectionFeature: '功能',
        resizeHint: '拖动调整宽度，双击复位',
        open: '打开',
        fix: '去配置',
        connectingShort: '检测中',
        envSpecPython: '解释器',
        envSpecVenv: '虚拟环境',
        envSpecTorch: '模型依赖',
        cardEnv: '环境还没配好',
        cardNoTask: '还没建工作区',
        cardNoTaskHint: '先去「新建工作区」建一个，它的资料就是这几个功能要用的',
        cardBlocked: '依赖未完成',
        cardDeps: '需要先完成：',
        cardReady: '可以开始',
        cardOtherTask: '换工作区',
        cardOtherTaskHint: '这个功能要「{layer}」：当前工作区「{task}」里没有，先加资料。',
        createForKind: '加「{name}」资料',
        taskTab: '工作区',
        taskNew: '新建工作区',
        taskNewHint: '先起个名字，再把这份账传上来；创建时会解析一次（认列、读表、算科目组合），之后四个功能都直接用这份解析结果',
        taskList: '已有工作区',
        taskCurrent: '当前工作区',
        taskNone: '还没有工作区',
        taskNoneHint: '一个工作区装一批资料（序时账 / 银行流水 / 采购明细），功能都从这批资料起跑。',
        taskCreate: '创建工作区',
        creating: '创建中…',
        taskName: '工作区名',
        taskNameHint: '例如：11 月账',
        taskRuns: '跑过的功能',
        taskDeleteNote: '永久删除「{name}」？它的账、{n} 次运行记录和产物会一起删掉，不能恢复。',
        trashLeft: '回收站残留 {n} 项 · {size}',
        trashNote: '旧版本删工作区时留下的；现在删除是直接删干净，不会再往这里放东西',
        trashPurge: '清空',
        trashPurgeSure: '确认清空',
        trashPurged: '已清空回收站，释放 {size}',
        reviewSession: 'AI 复核会话',
        needTask: '还没有工作区。先建一个：它装一批资料，功能都从这批资料起跑。',
        useTask: '当前任务',
        use: '用它',
        inUse: '当前',
        delete: '删除',
        save: '保存',
        combo: '科目组合',
        comboNone: '组合还没算',
        search: '搜索待办',
        more: '条未显示',
        why: '为什么要看',
        entries: '分录',
        current: '现状',
        modelBucket: '模型桶',
        confidenceCol: '置信度',
        changeTo: '改为',
        note: '依据（可选）',
        keep: '不改（按默认走）',
        loadFailed: '读取失败',
        // ── 资料接入：AI 上传 / 改配置 / 运行过期 ──
        uploadData: '上传资料',
        uploadAi: 'AI 上传',
        aiUploadTitle: 'AI 上传资料',
        aiUploadHint: '整批上传，不用选类型；AI 会读文件并给出每组类型与字段映射，你确认后才加入工作区。',
        aiSelectHint: '选择文件或文件夹开始一批上传；AI 只负责定类型和配字段，不会直接写入工作区。',
        aiUploading: '正在上传整批资料…',
        aiScanning: '正在识别结构…',
        aiResuming: '正在接上上次的 AI 上传批次…',
        aiScanned: '已识别 {groups} 组 / {sheets} 张表',
        aiScanNone: '没有识别出可用的字段组；换一批文件，或取消这次上传。',
        aiScanHint: '检查扫描摘要；确认结构没问题后让 AI 配置。',
        aiAskAi: '让 AI 配置',
        aiAnalyzing: 'AI 正在配置…',
        aiAnalyzingHint: '可以先去这个工作区的会话看进度；页面每 2 秒会自动接上。',
        aiTimeout: '还没收到 AI 的结果。可以复制指令贴进这个工作区的会话，或重新让 AI 配置。',
        aiTimeoutChip: '等待超时',
        aiPromptTitle: '把这段指令发给这个工作区的 AI 会话：',
        aiCopyPrompt: '复制指令',
        aiCopied: '已复制',
        aiReask: '重新让 AI 配置',
        aiProposed: '已拿到 AI 方案，请确认',
        aiProposedHint: 'AI 只负责定类型和配字段；数据不会在你点「加入工作区」前进入工作区。',
        aiConfigFailed: 'AI 配置失败',
        aiCancel: '取消这次上传',
        aiNote: 'AI 说明',
        aiHistory: '历史命中：{text}',
        aiFromHistory: '来自历史配置',
        aiIgnoreHint: 'AI 建议忽略这一组',
        aiGroupSummary: '{cols} 列 · {sheets} 张表',
        aiPendingProposed: '有一批 AI 方案已就绪，等你确认后才加入工作区（{n} 份文件）',
        aiPendingAnalyzing: 'AI 正在配置上一批资料（{n} 份文件）',
        aiPendingScanned: '上一批 AI 上传已扫描完，待让 AI 配置（{n} 份文件）',
        aiPendingUploaded: '上一批 AI 上传还没扫描（{n} 份文件）',
        aiPendingView: '查看方案',
        aiPendingContinue: '继续',
        aiPendingDiscard: '丢弃',
        editConfig: '改字段配置',
        configTitle: '改字段配置',
        configHint: '只改已有组的类型和字段映射；数据、文件与表头行不可改（换数据请新建工作区）。',
        configSave: '保存配置',
        configSaved: '配置已更新，已有结果需重新运行',
        configLocked: '有运行还没结束，先等它跑完或中止再改配置',
        configKind: '资料类型',
        configFailed: '配置没保存',
        configNoGroups: '这个工作区没有可改的字段组',
        configEmpty: '这个工作区还没有资料',
        configHistoryHint: '历史建议',
        configAutoHint: '自动建议',
        runStale: '需重跑',
        runStaleHint: '配置已更新，已有结果基于旧配置；重新运行才会用新配置',
        oldConfig: '旧配置',
      },
      en: {
        tab: 'Journal',
        title: 'Journal workbench',
        newJob: 'New workspace',
        noRuns: 'This feature has not run on this ledger yet.',
        startRun: 'Start',
        collapse: 'Collapse task list',
        fieldsAuto: 'columns auto-detected on read',
        pickKind: 'What kind of data is this?',
        flowKind: 'Pick a kind',
        flowUpload: 'Upload files',
        flowFields: 'Confirm columns',
        flowCreate: 'Create workspace',
        flowReadyOne: 'ready to add',
        flowReady: '{n} ready',
        flowGaps: '{n} missing',
        kindNeeds: 'Columns to match: {fields}',
        pickKindHint: 'One dataset per kind per workspace; each feature declares what it needs',
        uploadTo: 'Upload {name}',
        uploadHint: 'Drop files here or click to choose; one dataset per workspace',
        uploadHintMany: 'Select several at once; cover pages are skipped, and every sheet can be adjusted',
        uploadHintAny: 'xlsx / xls / csv; pick several at once or drop a whole folder',
        stagedFiles: '{n} file(s) selected',
        thenDrop: 'Drop the files below; columns are detected right after upload',
        kindAdded: 'Added',
        kindMust: '{n} required',
        kindOptional: '{n} optional',
        fieldsDone: 'fields mapped',
        fieldsShort: 'fields',
        fieldsAutoShort: 'fields auto-detected',
        addToWorkspace: 'Add to workspace',
        addDataset: 'Add data to “{name}”',
        addDatasetBtn: 'Add data',
        addFirstDataset: 'Add the first dataset',
        sheetsIncluded: '{n} included',
        sheetsPending: '{n} to check',
        showAllSheets: 'Show all {n}',
        showOptional: 'Optional fields ({n})',
        foldOptional: 'Hide optional fields',
        datasetCount: '{n} dataset(s)',
        filesCount: '{n} files',
        filesMore: 'and {n} more',
        datasetTitle: 'Datasets',
        datasetNoTask: 'No workspace yet',
        datasetNoTaskHint: 'Create a workspace first, then add datasets to it.',
        datasetEmpty: 'This workspace has no data yet.',
        datasetEmptyShort: 'No data yet',
        datasetEmptyHint: 'Every feature reads from here: add a ledger first, then bank statements as needed.',
        datasetHint: 'Datasets are shared by every feature; one per kind — create another workspace to change data.',
        newWorkspaceHint: 'Create an empty workspace first, then add datasets',
        newWorkspaceAfter: 'You will land in the workspace and add files under “Datasets”',
        taskGone: 'That workspace no longer exists (maybe deleted). Go back and pick another one.',
        addDatasetHint: 'One dataset per kind; kinds already present are not offered again',
        needOneDataset: 'Add at least one dataset before creating the workspace',
        needOneDatasetAdd: 'Pick a kind and confirm its columns before adding it here',
        needFields: 'Missing: {labels}',
        shareMapping: 'These {n} files share one mapping (same header); otherwise create separate workspaces',
        changeKind: 'Change kind',
        cancel: 'Cancel',
        back: 'Back',
        anyFile: 'files',
        chooseFiles: 'Choose files',
        chooseFolder: 'Choose folder',
        orPick: 'Or: ',
        folderHint: 'a whole folder at once (one month per file)',
        pickKindBelow: 'What are these files? Pick a kind and I will map its fields',
        pickGroup: 'Grouped by column names — pick a kind for each group',
        pickGroupHint: 'One file can hold a ledger, bank statements and notes; mapping is configured once per group',
        ignoreGroup: 'Do not add (ignore)',
        flowScan: 'Scan structure',
        groupSheets: '{n} sheets',
        groupNeedSheet: 'Pick at least one sheet',
        flowGroups: '{n} group(s)',
        hiddenSheet: 'hidden',
        uploadFirst: 'Upload first; pick the kind after the scan',
        dropTitle: 'Click to pick files, or drop them here',
        directionHint: 'Direction column: {col} ({values})',
        directionSignHint: 'Income/expense by sign of "{col}" (positive→income / negative→expense)',
        directionAssumedHint: 'All amounts are positive with no direction column: treated as income',
        partyHint: 'Counterparty by direction: income→{payer} / expense→{payee}',
        preambleSource: 'From header block "{label}": {value}',
        derivedBy: 'Split by "{col}"',
        derivedBySign: 'Split by sign of "{col}" (positive→income / negative→expense)',
        partyByDirection: 'Pick by "{col}": income→{payer} / expense→{payee}',
        partyBySign: 'Pick by sign of "{col}": positive→{payer} / negative→{payee}',
        scanning: 'Detecting headers…',
        needOneGroup: 'Give at least one group a kind and a complete mapping to add it here',
        oneLedgerGroup: 'A ledger has one header structure per workspace; different headers need separate workspaces',
        noUsableFiles: 'No readable tables in these files (only xlsx / xls / xlsm / csv)',
        tooManyFiles: 'At most {n} files at once; merge multi-month ledgers first',
        kindsMissing: 'The backend did not return dataset kinds. Host-side code changed — disable and re-enable the plugin, then reload this page.',
        stagedRemove: 'Clear',
        cardNeedKind: 'Missing data',
        cardNeedKindHint: 'This workspace has no “{name}” yet — add one first.',
        cardDeps: 'Run first: ',
        changeFile: 'Change file',
        needFiles: 'Missing: {names}',
        addFiles: 'Add file',
        removeFile: 'Remove',
        sheetName: '(default sheet)',
        headerRow: 'Header row',
        headerHint: 'If the header is not on the first row, change it here',
        sheetsTotal: '{n} sheets',
        sheetBad: 'Missing {labels}',
        sheetCheck: 'Check header',
        sheetOk: 'Header found',
        sheetSkipped: 'Not merged',
        bankNeedSheet: 'Pick at least one sheet',
        changeDomain: 'Change kind',
        reqDone: 'Required fields found',
        reqMissing: 'Still missing',
        expand: 'Adjust',
        fold: 'Done',
        unusedCols: 'columns unused',
        andMore: 'and',
        cols: 'columns',
        unusedHint: 'not used in the calculation, kept as-is on export',
        soon: 'Not wired',
        soonHint: 'This feature is not wired up yet',
        domainNoFeature: 'No usable feature for this kind yet, so the data would have nothing to run',
        newJobShort: 'New',
        domainCount: '{n} features',
        refresh: 'Refresh',
        job: 'Run',
        none: '(no workspace yet)',
        feature: 'Feature',
        file: 'Ledger',
        chooseFile: 'Click to choose a file, or drop the ledger here',
        orPath: 'Or use a local path (no upload)',
        localPath: 'e.g. case/journal1.xlsx',
        inspect: 'Read and confirm fields',
        inspecting: 'Reading…',
        uploading: 'Uploading…',
        mapping: 'Field mapping',
        mappingHint: 'Required fields must all be mapped to start',
        required: 'required',
        start: 'Start',
        starting: 'Creating…',
        usesUpstream: 'Runs on the results of "{name}" — finished steps are not redone',
        stages: 'Stages',
        running: 'Running',
        logTitle: 'Run log',
        awaiting: 'Awaiting review',
        done: 'Done',
        failed: 'Failed',
        pending: 'Pending',
        skipped: 'Skipped',
        todo: 'to review',
        changed: 'changed',
        reviewTag: 'Review',
        submittedN: 'Submitted {n}',
        submit: 'Submit changes',
        reviewChoice: 'Two ways out of this stop: hand the batch to this task\'s AI reviewer, or skip review and use the model\'s own answers.',
        waive: 'Skip review, use as is',
        stop: 'Stop',
        stopping: 'Stopping…',
        stopped: 'Stopped',
        stalled: 'The process behind this run is gone (stopped earlier, or the plugin restarted), so it will not move on.',
        stalledHint: 'Retry (finished stages are not recomputed), or stop it and start over.',
        wake: 'AI review this batch',
        waked: 'Handed over to this task\'s review session; it will take these items',
        wakeFailed: 'Could not wake the review session. Try again, or use "Copy for AI"',
        resume: 'Retry (resume)',
        download: 'Download',
        result: 'Result',
        noFiles: 'No artifacts yet',
        preview: 'Preview',
        previewLoading: 'Reading the sheet…',
        previewFail: 'Could not read this sheet',
        previewRetry: 'Try again',
        previewSearch: 'Search this sheet',
        previewEmpty: 'This sheet is empty',
        previewNone: 'No match for "{q}"',
        previewRange: 'Rows {a}–{b} of {n}',
        previewHits: '{n} matches',
        previewTruncated: 'Too large: preview holds the first {n} of {m} rows. Download for the rest',
        previewHitsCap: 'Too many hits: showing the first {n} rows. Download for the rest',
        previewReadonly: 'Read-only · click a cell to copy',
        previewCopied: 'Copied: {text}',
        reportNote: 'The report is below; take the PDF for the file',
        reportFrame: 'Journal entry testing report',
        detailFile: 'Ledger with flags (Excel)',
        alignTitle: 'Map unknown subjects',
        alignHint: 'These names are not standard level-1 subjects (customer names, bank accounts, '
          + 'temporary accounts...). Pick the standard subject they belong to and confirm — the '
          + 'mapping goes into the global alias table, so other ledgers with the same wording fold '
          + 'the same way. You can also skip it and run as is; those rows just lose the subject signal.',
        alignVouchers: '{n} vouchers',
        alignProgress: '{picked}/{total} picked',
        alignPick: '— pick a standard subject —',
        alignApply: 'Save mapping and re-read',
        alignSkip: 'Skip, start anyway',
        alignFailed: 'Could not save the mapping',
        rows: 'rows',
        empty: 'Pick a workspace, or create one.',
        connecting: 'Connecting to the workbench (a few seconds right after the app starts)…',
        envTab: 'Setup',
        envTitle: 'Environment',
        envHint: 'The plugin ships without models or Python packages. Install them here once, then use the features above.',
        envRecheck: 'Re-check',
        envBase: 'Install base packages',
        envNn: 'Install model packages',
        envModel: 'Download model',
        envMode: 'Mode',
        envCpu: 'CPU (small, enough)',
        envGpu: 'GPU (needs a graphics card, much larger)',
        envMirror: 'Index',
        envReady: 'Ready',
        envNotReady: 'Not ready',
        envPackages: 'Packages',
        envModelFiles: 'Model files',
        envLog: 'Install log',
        envRunning: 'Installing…',
        envLeave: 'You can leave this page while it installs; progress continues in the background and resumes here when you come back (just do not quit DSH).',
        envNone: 'Not started.',
        envNeedSetup: 'Environment is not ready. Install what is missing under "Setup" first.',
        envGoSetup: 'Open Setup',
        envModelNote: 'Model: daijiaoshou/hajishou-V2.0 on ModelScope',
        envBlockers: 'Missing: ',
        envSteps: 'Setup steps',
        envPython: 'Install Python',
        envVenv: 'Create venv',
        envVenvMove: 'Migrate venv',
        envAlready: 'ready',
        envConfirmTip: 'About to run: ',
        envStart: 'Start',
        envInstallAll: 'One-click install',
        envInstallAllHint: 'runs the missing steps in order, no clicking one by one',
        envInstallAllDone: 'all five steps are ready',
        envInstallAllLeft: '{n} step(s) missing',
        envInstallCta: 'Install now',
        envManual: 'or install one step at a time (ready steps are skipped)',
        envCancel: 'Cancel',
        envStop: 'Abort',
        envNoCancel: 'Files are being removed; this step cannot be stopped midway — please wait for it to finish.',
        envCancelled: 'Aborted',
        envDo_python: 'download and install Python 3.13.5 (~28MB)',
        envDo_venv: 'prepare the venv in the user data directory (an existing legacy one is renamed over, no reinstall)',
        envDo_base: 'install base requirements (~2 minutes)',
        envDo_nn: 'install model packages (torch + transformers, per mode and index above)',
        envDo_model: 'download daijiaoshou/hajishou-V2.0 from ModelScope',
        envDo_all: 'run the missing steps in order (Python → venv → packages → model; you can leave this page)',
        envManageTitle: 'Installed components',
        envManageHint: 'Plugin-managed components can be deleted and reinstalled later; ledgers and workspaces are untouched. Do not remove anything while an audit task is running.',
        envManageLoading: 'Reading components and disk usage…',
        envManageFailed: 'Could not read components: ',
        envManageTotal: 'Managed: about {size}',
        envUsageNote: 'Base and model packages live inside the venv and are already counted there',
        envUsageNone: 'No installed components are managed by the plugin',
        envUsageExternal: 'This is the development or an external environment (such as the project’s own .venv or system Python). The plugin only reads its status; it does not count it as managed storage or delete it. Only components installed into the user data directory by the npm bundle appear here with delete/reinstall actions.',
        envUsageEmpty: 'Nothing is installed under plugin management yet. Installed components will appear here with disk usage and management actions.',
        envRowRemoving: 'Removing…',
        envRowInstalling: 'Installing…',
        envRemovedDone: 'Cleaned',
        envMgr_python: 'Python interpreter',
        envMgr_venv: 'Virtual environment (venv)',
        envMgr_base: 'Base packages',
        envMgr_nn: 'Model packages',
        envMgr_model: 'Model files',
        envMgr_bge: 'Legacy base model (BGE)',
        envMgrInstalled: 'Installed',
        envMgrPartial: 'Incomplete',
        envMgrLegacy: 'Legacy cache',
        envMgrMissing: 'Not installed',
        envMgrSystem: 'System Python',
        envMgrExternal: 'External environment',
        envMgrInVenv: 'counted in venv',
        envMgrUnmanaged: 'Managed by the system or another environment; cannot be deleted here.',
        envMgrInstall: 'Install',
        envMgrRepair: 'Complete install',
        envMgrDelete: 'Delete',
        envMgrConfirmDelete: 'Delete permanently',
        envMgrDeleteAsk: 'Delete “{name}” permanently?',
        envMgrDeleteFree: 'Frees about {size}.',
        envMgrDeleteNoUndo: 'This cannot be undone; you can reinstall it later. Ledgers and tasks are kept.',
        envMgrEffect_python: 'removes the Python interpreter downloaded by the plugin.',
        envMgrEffect_venv: 'removes the venv and every package installed inside it (including model packages). Model files, ledgers and tasks are kept.',
        envMgrEffect_base: 'uninstalls the base packages from the venv. Model files, model packages and tasks are kept.',
        envMgrEffect_nn: 'uninstalls the model packages (including torch) from the venv. Model files are kept; reinstall CPU or GPU later.',
        envMgrEffect_model: 'removes the downloaded model artifacts. Python, the venv and packages are kept; the model must be downloaded again.',
        envMgrEffect_bge: 'removes the legacy BGE base-model cache installed by older versions. Current inference no longer needs it; only retraining may use it. Python, the venv, packages and the current model artifacts are kept.',
        back: 'Back',
        sectionConfig: 'Setup',
        sectionFeature: 'Features',
        resizeHint: 'Drag to resize, double-click to reset',
        open: 'Open',
        fix: 'Fix',
        connectingShort: 'checking',
        envSpecPython: 'Interpreter',
        envSpecVenv: 'Virtual env',
        envSpecTorch: 'Model deps',
        cardEnv: 'Environment not ready',
        cardNoTask: 'No workspace yet',
        cardNoTaskHint: 'Create a workspace first — its datasets are what every feature reads',
        cardBlocked: 'Dependencies pending',
        cardDeps: 'Finish first: ',
        cardReady: 'Ready',
        cardOtherTask: 'Other workspace',
        cardOtherTaskHint: 'This feature needs “{layer}”; workspace “{task}” does not carry it — add the data first.',
        createForKind: 'Add {name} data',
        taskTab: 'Workspaces',
        taskNew: 'New workspace',
        taskNewHint: 'Pick what the files are, upload them, map the required fields; the ledger is parsed once and every feature reads that result',
        taskList: 'Tasks',
        taskCurrent: 'Current task',
        taskNone: 'No workspace yet',
        taskNoneHint: 'One workspace holds one dataset per kind (ledger / bank / purchase); every feature runs on it.',
        taskCreate: 'Create workspace',
        creating: 'Creating…',
        taskName: 'Workspace name',
        taskNameHint: 'e.g. November ledger',
        taskRuns: 'Runs',
        taskDeleteNote: 'Delete “{name}” for good? Its ledger, {n} run(s) and artifacts are removed — this cannot be undone.',
        trashLeft: 'Old trash: {n} item(s) · {size}',
        trashNote: 'Left over from older versions. Deleting a task now removes it outright.',
        trashPurge: 'Empty',
        trashPurgeSure: 'Empty it',
        trashPurged: 'Trash emptied, {size} freed',
        reviewSession: 'AI review session',
        needTask: 'No workspace yet. Create one: it holds the datasets every feature reads.',
        useTask: 'Current task',
        use: 'Use',
        inUse: 'active',
        delete: 'Delete',
        save: 'Save',
        combo: 'Subject combos',
        comboNone: 'combos not computed',
        search: 'Search items',
        more: 'not shown',
        why: 'Why review',
        entries: 'Entries',
        current: 'Current',
        modelBucket: 'Model bucket',
        confidenceCol: 'Confidence',
        changeTo: 'Change to',
        note: 'Reason (optional)',
        keep: 'keep default',
        loadFailed: 'Load failed',
        uploadData: 'Upload data',
        uploadAi: 'AI upload',
        aiUploadTitle: 'AI upload',
        aiUploadHint: 'Upload a whole batch without picking kinds; AI reads the files and proposes kind + mapping per group — you confirm before it joins the workspace.',
        aiSelectHint: 'Pick files or a folder to start a batch; AI only proposes kind and mapping, it never writes the workspace.',
        aiUploading: 'Uploading the batch…',
        aiScanning: 'Scanning structure…',
        aiResuming: 'Restoring the last AI upload batch…',
        aiScanned: '{groups} group(s) / {sheets} sheet(s) detected',
        aiScanNone: 'No usable field groups found — pick another batch or cancel.',
        aiScanHint: 'Review the scan summary, then ask AI to configure.',
        aiAskAi: 'Ask AI to configure',
        aiAnalyzing: 'AI is configuring…',
        aiAnalyzingHint: 'You can watch this workspace’s session; this page polls every 2s and picks up the result.',
        aiTimeout: 'No AI result yet. Copy the instructions into this workspace’s session, or ask AI again.',
        aiTimeoutChip: 'Timed out',
        aiPromptTitle: 'Send these instructions to this workspace’s AI session:',
        aiCopyPrompt: 'Copy instructions',
        aiCopied: 'Copied',
        aiReask: 'Ask AI again',
        aiProposed: 'AI proposal received — please confirm',
        aiProposedHint: 'AI only picks kinds and maps fields; data joins the workspace only when you click “Add to workspace”.',
        aiConfigFailed: 'AI configuration failed',
        aiCancel: 'Cancel upload',
        aiNote: 'AI note',
        aiHistory: 'History: {text}',
        aiFromHistory: 'from history',
        aiIgnoreHint: 'AI suggests ignoring this group',
        aiGroupSummary: '{cols} cols · {sheets} sheets',
        aiPendingProposed: 'An AI proposal is ready — confirm it before it joins the workspace ({n} files)',
        aiPendingAnalyzing: 'AI is configuring the last batch ({n} files)',
        aiPendingScanned: 'The last AI upload is scanned and waiting for AI configuration ({n} files)',
        aiPendingUploaded: 'The last AI upload has not been scanned yet ({n} files)',
        aiPendingView: 'Review proposal',
        aiPendingContinue: 'Continue',
        aiPendingDiscard: 'Discard',
        editConfig: 'Edit fields',
        configTitle: 'Edit field config',
        configHint: 'Only kind and field mapping of existing groups can change; data, files and header rows stay fixed (create a new workspace to change data).',
        configSave: 'Save config',
        configSaved: 'Config updated — existing results need a rerun',
        configLocked: 'A run is still active; wait for it to finish or stop it first',
        configKind: 'Kind',
        configFailed: 'Could not save config',
        configNoGroups: 'No field groups to edit in this workspace',
        configEmpty: 'This workspace has no data yet',
        configHistoryHint: 'History hint',
        configAutoHint: 'Auto hint',
        runStale: 'Rerun needed',
        runStaleHint: 'Config changed; existing results used the old config and must be rerun',
        oldConfig: 'old config',
      },
    }

    let translate = (key) => DICT.zh[key] ?? key

    function fill(template, vars) {
      return String(template).replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : ''))
    }

    // ── HTTP ──────────────────────────────────────────────────────────────

    function qs(params) {
      const parts = []
      for (const [key, value] of Object.entries(params || {})) {
        if (value === undefined || value === null || value === '') continue
        parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      }
      return parts.length ? `?${parts.join('&')}` : ''
    }

    function makeApi(getSessionId) {
      async function read(response) {
        let data = null
        try {
          data = await response.json()
        } catch {
          throw new Error(`服务返回的不是 JSON（HTTP ${response.status}）`)
        }
        if (!response.ok || data?.ok === false) {
          throw new Error(data?.error || `HTTP ${response.status}`)
        }
        return data
      }

      const get = (path, params) => fetch(`${API}${path}${qs({ ...params, sid: getSessionId() })}`, {
        headers: { accept: 'application/json' },
      }).then(read)

      return {
        get,
        post(path, payload) {
          return fetch(`${API}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...payload, sid: getSessionId() }),
          }).then(read)
        },
        upload(file, taskId, batch) {
          return fetch(`${API}/upload${qs({
            name: file.name, task: taskId, batch: batch || '', sid: getSessionId(),
          })}`, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: file,
          }).then(read)
        },
        /** 旧实验入口的 HTTP 上传兼容：任意文件按原始字节；定制模式由 Host 从会话附件自动留存。 */
        labUpload(file, labId) {
          return fetch(`${API}/lab/upload${qs({
            name: file.name, lab: labId, sid: getSessionId(),
          })}`, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream' },
            body: file,
          }).then(read)
        },
        labDownloadUrl(labId, submissionId, kind) {
          return `${API}/lab/download${qs({
            lab: labId, submission: submissionId, kind: kind || 'render', sid: getSessionId(),
          })}`
        },
        assetDownloadUrl(assetId, version, file) {
          return `${API}/assets/download${qs({
            id: assetId, version, file: file || 'SKILL.md', sid: getSessionId(),
          })}`
        },
        downloadUrl(jobId, key) {
          return `${API}/download${qs({ id: jobId, key, sid: getSessionId() })}`
        },
        /** 同一份产物的"打开"版本：不带头部的 attachment，给 iframe 用。 */
        openUrl(jobId, key) {
          return `${API}/download${qs({ id: jobId, key, sid: getSessionId(), inline: 1 })}`
        },
        /** 产物预览的一窗数据：`sheet` 给空就落在这份文件的第一张表。 */
        preview(jobId, key, params) {
          return get('/preview', { id: jobId, key, ...params })
        },
      }
    }

    // ── 小工具 ────────────────────────────────────────────────────────────

    function statusWord(t, status) {
      if (status === 'done') return t('done')
      if (status === 'awaiting_review') return t('awaiting')
      if (status === 'aborted') return t('stopped')
      if (status === 'running' || status === 'created') return t('running')
      if (status === 'failed') return t('failed')
      return t('pending')
    }

    /**
     * 一个运行的轮询间隔（0 = 不用再问了）。
     *
     * `created` 必须算"还在跑"：`journal create` 建完就返回，python 真正写下
     * `running` 还要一两秒（起进程 + import + 读表），而页面第一次问恰好落在
     * 这中间。以前没算 created → 间隔 0 → 轮询停住，页面永远停在"刚建好"那一页，
     * 只能退出功能再进来才刷新（用户看到的就是"页面滞后"）。
     */
    function pollDelay(status) {
      if (status === 'created') return 500
      if (status === 'running') return 1000
      if (status === 'awaiting_review') return 4000
      return 0
    }

    /** 运行是不是基于旧配置（老任务缺 config_rev 按 0 比）。 */
    function runIsStale(task, run) {
      if (!run) return false
      const taskRev = Number(task?.config_rev ?? 0) || 0
      const runRev = Number(run?.config_rev ?? 0) || 0
      return runRev !== taskRev
    }

    /** 工作区有没有未结束的运行（created / running / awaiting_review）。 */
    function hasActiveRun(task, jobs) {
      const busy = (status) => status === 'created' || status === 'running'
        || status === 'awaiting_review'
      if (!task) return false
      if ((jobs || []).some((job) => job?.task === task.id && (busy(job.status)
        || (Array.isArray(job.features) && job.features.some((f) => busy(f.status)))))) {
        return true
      }
      return Object.values(task.runs || {}).some((run) => busy(run?.status))
    }

    function fmtNumber(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
    }

    function fmtBytes(bytes) {
      if (!bytes) return ''
      if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`
      return `${Math.round(bytes / 1024)}KB`
    }

    /**
     * 右侧栏宽度：默认 300，夹在 [260, 460]，记在 localStorage 里——拖过的人
     * 下次进这个页面还是那么宽。
     */
    const SIDE_MIN = 260
    const SIDE_MAX = 460
    const SIDE_DEFAULT = 288
    const SIDE_KEY = 'jw.sideWidth'
    const COLLAPSE_KEY = 'jw.sideCollapsed'

    const clampSide = (value) => {
      const n = Number(value)
      if (!Number.isFinite(n)) return SIDE_DEFAULT
      return Math.min(SIDE_MAX, Math.max(SIDE_MIN, Math.round(n)))
    }

    function readSideWidth() {
      try {
        const saved = window.localStorage?.getItem(SIDE_KEY)
        return saved ? clampSide(saved) : SIDE_DEFAULT
      } catch {
        return SIDE_DEFAULT      // 隐私模式/localStorage 被禁：用默认值，别炸
      }
    }

    /** 右栏收没收起：记在本地，下次进来还是上次那个状态。 */
    function readSideCollapsed() {
      try {
        return window.localStorage?.getItem(COLLAPSE_KEY) === '1'
      } catch {
        return false
      }
    }

    // ── 样式（只引主题 token；`color-mix` 用来做 hover / 淡色底）──────────

    const CSS = `/* 会计分录工作台 · 界面层
 *
 * 只描述外观与页面的展开/收起：类名、组件、接口与任务逻辑仍由 client.js 决定。
 * 颜色全部从 DSH 主题 token 推导（color-mix），深浅主题自动跟随；
 * DSH 浅色主题的边框 token 近乎透明，所以线自己按标签色算，不直接用 border-l1。
 * 功能卡按序循环五种低饱和色，加功能不会花，也不会一片同色。 */

.jw-root{
  /* 语义色：只认 DSH 里已验证存在的 token，其余一律 color-mix 推导 */
  --jw-ink:var(--dsw-alias-label-primary);
  --jw-dim:var(--dsw-alias-label-secondary);
  --jw-line:color-mix(in srgb,var(--jw-ink) 9%,transparent);
  --jw-line-strong:color-mix(in srgb,var(--jw-ink) 16%,transparent);
  --jw-surface:var(--dsw-alias-bg-layer-1);
  --jw-sunken:color-mix(in srgb,var(--jw-ink) 3.5%,var(--dsw-alias-bg-base));
  --jw-brand:color-mix(in srgb,#4c63c4 95%,var(--jw-ink) 5%);
  --jw-brand-2:color-mix(in srgb,#2f8f88 94%,var(--jw-ink) 6%);
  --jw-brand-soft:color-mix(in srgb,var(--jw-brand) 9%,transparent);
  --jw-brand-line:color-mix(in srgb,var(--jw-brand) 38%,transparent);
  --jw-brand-ring:color-mix(in srgb,var(--jw-brand) 55%,transparent);
  /* 状态色都掺一点中性灰：不复读系统色，也不会在浅底上发刺 */
  --jw-good:color-mix(in srgb,var(--dsw-alias-state-success-primary) 94%,var(--jw-dim) 6%);
  --jw-warn:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 86%,var(--jw-dim) 14%);
  --jw-bad:color-mix(in srgb,var(--dsw-alias-state-error-primary) 94%,var(--jw-dim) 6%);
  --jw-good-soft:color-mix(in srgb,var(--jw-good) 9%,transparent);
  --jw-warn-soft:color-mix(in srgb,var(--jw-warn) 10%,transparent);
  --jw-bad-soft:color-mix(in srgb,var(--jw-bad) 9%,transparent);
  /* 字号 / 行高：正文 14，卡标题 15，页标题 22 */
  --jw-fs-11:11px;--jw-fs-12:12px;--jw-fs-13:13px;--jw-fs-14:14px;
  --jw-fs-15:15px;--jw-fs-18:18px;--jw-fs-22:22px;
  --jw-lh-tight:1.35;--jw-lh:1.6;--jw-lh-loose:1.75;
  /* 字重 */
  --jw-fw-regular:400;--jw-fw-medium:500;--jw-fw-semibold:600;--jw-fw-display:680;
  /* 间距 */
  --jw-s1:4px;--jw-s2:6px;--jw-s3:8px;--jw-s4:10px;--jw-s5:12px;
  --jw-s6:16px;--jw-s7:20px;--jw-s8:24px;--jw-s9:32px;
  /* 圆角 */
  --jw-r-ctl:9px;--jw-r-row:12px;--jw-r-tile:14px;--jw-r:16px;--jw-r-pill:999px;
  /* 阴影三级：静止 / 浮起 / 浮层与粘性头 */
  --jw-shadow:0 1px 2px color-mix(in srgb,var(--jw-ink) 3%,transparent),
    0 6px 16px -12px color-mix(in srgb,var(--jw-ink) 20%,transparent);
  --jw-lift:0 2px 6px color-mix(in srgb,var(--jw-ink) 5%,transparent),
    0 20px 40px -28px color-mix(in srgb,var(--jw-ink) 32%,transparent);
  --jw-overlay:0 1px 2px color-mix(in srgb,var(--jw-ink) 4%,transparent),
    0 12px 26px -16px color-mix(in srgb,var(--jw-ink) 30%,transparent);
  /* 动效 */
  --jw-ease:cubic-bezier(.33,0,.2,1);
  --jw-dur-fast:140ms;--jw-dur:220ms;--jw-dur-slow:380ms;
  display:flex;flex-direction:column;height:100%;min-height:0;
  background:var(--dsw-alias-bg-base);color:var(--jw-ink);
  font-size:var(--jw-fs-14);line-height:var(--jw-lh);letter-spacing:.005em;
}

/* ──  Basics  ─────────────────────────────────────────────────────── */
.jw-spacer{flex:1;min-width:8px}
.jw-muted{color:var(--jw-dim)}
.jw-small{font-size:12.5px}
.jw-mono{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px}
.jw-ok{color:var(--jw-good)}
.jw-bad{color:var(--jw-bad)}
.jw-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.jw-stack{display:flex;flex-direction:column;gap:14px}
.jw-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:16px}
/* 一键安装：从一排按钮里提出来，单独一条横幅（已就绪时收成灰底） */
.jw-installbar{display:flex;align-items:center;gap:12px;flex-wrap:wrap;
  padding:14px 16px;margin-bottom:14px;border-radius:var(--jw-r-tile);
  border:1px solid var(--jw-brand-line);
  background:linear-gradient(120deg,color-mix(in srgb,var(--jw-brand) 12%,transparent),transparent 62%),
    var(--jw-surface)}
.jw-installbar.ok{border-color:color-mix(in srgb,var(--jw-good) 26%,var(--jw-line));
  background:linear-gradient(120deg,color-mix(in srgb,var(--jw-good) 8%,transparent),transparent 62%),
    var(--jw-surface)}
.jw-installbar-icon{width:34px;height:34px;flex:none;border-radius:11px;
  display:inline-flex;align-items:center;justify-content:center;
  background:linear-gradient(135deg,color-mix(in srgb,var(--jw-brand) 86%,#fff 14%),var(--jw-brand));
  color:#fff;box-shadow:0 8px 16px -10px var(--jw-brand)}
.jw-installbar.ok .jw-installbar-icon{background:var(--jw-good);box-shadow:none}
.jw-installbar-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.jw-installbar-text strong{font-size:15px;font-weight:650;line-height:1.3}
.jw-installbar-left{font-size:12.5px;color:var(--jw-warn);white-space:nowrap}
.jw-installbar-btn{min-height:36px;padding:6px 18px;font-size:13.5px}

/* ──  页头：标题带一枚小印记，底边一道渐变收口  ─────────────────── */
.jw-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:none;
  padding:14px 22px;border-bottom:1px solid var(--jw-line);
  background:var(--dsw-alias-bg-base);position:relative;z-index:2}
.jw-head::after{content:'';position:absolute;left:0;right:0;bottom:-1px;height:1px;
  background:linear-gradient(90deg,var(--jw-brand),transparent 46%);opacity:.5;
  pointer-events:none}
.jw-title{margin:0;font-size:20px;font-weight:680;letter-spacing:-.02em;line-height:1.35}
.jw-title::before{content:'';display:inline-block;width:10px;height:10px;margin-right:11px;
  border-radius:50%;vertical-align:1px;
  background:linear-gradient(135deg,var(--jw-brand),
    color-mix(in srgb,#2f8f88 65%,var(--jw-brand) 35%));
  box-shadow:0 0 0 4px var(--jw-brand-soft)}
.jw-head>.jw-muted.jw-small{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:12px;color:var(--jw-dim);opacity:.82;
  padding-left:11px;margin-left:3px;border-left:1px solid var(--jw-line-strong);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:40%}

/* ──  控件：统一高度与圆角，hover 只给一点点颜色  ───────────────── */
.jw-btn{font:inherit;font-size:13px;font-weight:500;line-height:1.5;
  min-height:33px;padding:4px 14px;border-radius:10px;
  border:1px solid var(--jw-line-strong);background:var(--jw-surface);color:var(--jw-ink);
  cursor:pointer;white-space:nowrap;
  transition:border-color .22s var(--jw-ease),background .22s var(--jw-ease),
    color .22s var(--jw-ease),box-shadow .22s var(--jw-ease),
    transform .22s var(--jw-ease),opacity .22s}
.jw-btn:hover:enabled{border-color:color-mix(in srgb,var(--jw-brand) 38%,var(--jw-line-strong));
  background:color-mix(in srgb,var(--jw-brand) 5%,var(--jw-surface));color:var(--jw-brand)}
.jw-btn:active:enabled{transform:translateY(1px)}
.jw-btn:disabled{opacity:.45;cursor:not-allowed}
.jw-btn-primary{background:linear-gradient(180deg,
  color-mix(in srgb,var(--jw-brand) 86%,#fff 14%),var(--jw-brand));
  border-color:transparent;color:#fff;font-weight:600;
  box-shadow:0 1px 2px color-mix(in srgb,var(--jw-brand) 25%,transparent),
    0 10px 20px -14px color-mix(in srgb,var(--jw-brand) 70%,transparent)}
.jw-btn-primary:hover:enabled{background:linear-gradient(180deg,
  color-mix(in srgb,var(--jw-brand) 78%,#fff 22%),
  color-mix(in srgb,var(--jw-brand) 94%,var(--jw-ink) 6%));
  border-color:transparent;color:#fff}
.jw-btn-primary:disabled{background:var(--jw-sunken);border-color:var(--jw-line);
  color:var(--jw-dim);box-shadow:none;opacity:1}
.jw-btn-ghost{background:transparent;border-color:transparent;color:var(--jw-dim)}
.jw-btn-ghost:hover:enabled{background:var(--jw-sunken);border-color:transparent;
  color:var(--jw-ink)}
.jw-btn-tiny{min-height:27px;padding:2px 9px;font-size:12.5px;border-radius:9px}
.jw-btn-icon{width:24px;min-width:24px;padding:0;font-size:14px;line-height:1;
  display:inline-flex;align-items:center;justify-content:center}
/* 破坏性操作：平时是淡红的「可以点」，确认后变成实心红「真的要删」 */
.jw-btn-danger{color:var(--jw-bad);
  border-color:color-mix(in srgb,var(--jw-bad) 26%,transparent);
  background:color-mix(in srgb,var(--jw-bad) 6%,transparent)}
.jw-btn-danger:hover:enabled{color:var(--jw-bad);
  border-color:color-mix(in srgb,var(--jw-bad) 46%,transparent);
  background:color-mix(in srgb,var(--jw-bad) 12%,transparent)}
.jw-btn-danger-solid{background:linear-gradient(180deg,
  color-mix(in srgb,var(--jw-bad) 88%,#fff 12%),var(--jw-bad));
  border-color:transparent;color:#fff;font-weight:600;
  box-shadow:0 1px 2px color-mix(in srgb,var(--jw-bad) 30%,transparent),
    0 8px 16px -12px color-mix(in srgb,var(--jw-bad) 70%,transparent)}
.jw-btn-danger-solid:hover:enabled{background:linear-gradient(180deg,
  color-mix(in srgb,var(--jw-bad) 82%,#fff 18%),
  color-mix(in srgb,var(--jw-bad) 94%,var(--jw-ink) 6%));
  border-color:transparent;color:#fff}
.jw-btn-hint{font-size:11.5px;opacity:.6;margin-left:6px}
.jw-btn-hint.ok{color:var(--jw-good);opacity:1}
.jw-select,.jw-input{font:inherit;font-size:13px;min-height:33px;padding:4px 10px;
  border-radius:9px;border:1px solid var(--jw-line-strong);outline:none;
  background:var(--jw-surface);color:var(--jw-ink);max-width:100%;
  transition:border-color .22s var(--jw-ease),box-shadow .22s var(--jw-ease)}
.jw-select:focus,.jw-input:focus{border-color:var(--jw-brand);
  box-shadow:0 0 0 3px var(--jw-brand-soft)}
.jw-table .jw-select,.jw-table .jw-input{min-height:0;padding:3px 8px;font-size:12.5px}

/* ──  分区标题：短竖线 + 一条延伸的细线，给内容一个边界  ─────────── */
.jw-section{display:flex;align-items:center;gap:10px;margin:8px 0 0;
  font-size:12px;font-weight:650;letter-spacing:.12em;color:var(--jw-dim)}
.jw-section::before{content:'';width:3px;height:13px;border-radius:2px;flex:none;
  background:linear-gradient(180deg,var(--jw-brand),
    color-mix(in srgb,#2f8f88 70%,var(--jw-brand) 30%))}
.jw-section::after{content:'';flex:1;height:1px;background:var(--jw-line)}

/* ──  面：卡片、侧栏卡、提示块  ───────────────────────────────────── */
.jw-card{background:var(--jw-surface);border:1px solid var(--jw-line);
  border-radius:var(--jw-r);padding:18px 20px;box-shadow:var(--jw-shadow)}
.jw-card>header{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:12px}
.jw-card h3{margin:0;font-size:15px;font-weight:660;letter-spacing:.005em}
.jw-split{flex:1;min-height:0;display:flex;align-items:stretch;
  background:var(--jw-sunken);position:relative}
.jw-main{flex:1;min-width:0;overflow:auto;padding:22px clamp(18px,2.2vw,30px) 56px;
  display:flex;flex-direction:column;gap:14px}
.jw-split.collapsed .jw-main{padding-left:clamp(24px,3vw,44px);
  padding-right:clamp(24px,3vw,44px)}
.jw-gutter{flex:none;width:13px;cursor:col-resize;position:relative;background:transparent}
.jw-gutter::before{content:'';position:absolute;left:50%;top:20px;bottom:20px;width:1px;
  transform:translateX(-50%);background:var(--jw-line);
  transition:background .22s var(--jw-ease),width .22s var(--jw-ease)}
.jw-gutter:hover::before,.jw-gutter.dragging::before{width:2px;background:var(--jw-brand)}
.jw-side{flex:none;overflow:auto;padding:22px 20px 40px 10px;
  display:flex;flex-direction:column;gap:12px}
.jw-side-card{background:var(--jw-surface);border:1px solid var(--jw-line);
  border-radius:var(--jw-r);padding:16px 14px;box-shadow:var(--jw-shadow);
  display:flex;flex-direction:column;gap:12px}
.jw-side-head{display:flex;align-items:center;gap:7px;min-width:0;
  padding-bottom:11px;border-bottom:1px solid var(--jw-line)}
.jw-side-title{font-size:14.5px;font-weight:660;letter-spacing:.005em}
.jw-side-head .jw-btn-tiny{min-width:28px;padding:0;font-size:15px;line-height:1;
  border-radius:9px;color:var(--jw-dim);
  background:var(--jw-sunken);border-color:var(--jw-line)}
.jw-side-head .jw-btn-tiny:hover:enabled{color:var(--jw-brand);
  border-color:color-mix(in srgb,var(--jw-brand) 40%,transparent);
  background:var(--jw-brand-soft)}

/* 任务栏的开合：顶栏一个常驻开关，栏头一个「收起」 */
.jw-side-toggle{display:inline-flex;align-items:center;gap:6px;min-height:31px;
  padding:3px 10px 3px 9px;font-size:12.5px;color:var(--jw-dim);
  background:var(--jw-sunken);border-color:var(--jw-line)}
.jw-side-toggle .jw-toggle-icon{font-size:13px;line-height:1;margin-top:-1px}
.jw-side-toggle .jw-count{display:inline-flex;align-items:center;justify-content:center;
  min-width:18px;height:18px;padding:0 5px;border-radius:9px;font-size:11.5px;
  background:var(--jw-sunken);color:var(--jw-dim)}
.jw-side-toggle.on{color:var(--jw-brand);
  border-color:color-mix(in srgb,var(--jw-brand) 40%,transparent);
  background:var(--jw-brand-soft)}
.jw-side-toggle.on .jw-count{background:var(--jw-surface);color:var(--jw-brand)}

/* ──  标签与状态：一颗小圆点比一整块颜色轻得多  ─────────────────── */
.jw-chip{display:inline-flex;align-items:center;gap:5px;font-size:12.5px;font-weight:500;
  line-height:1.7;padding:1px 9px;border-radius:999px;white-space:nowrap;
  border:1px solid var(--jw-line);background:var(--jw-sunken);color:var(--jw-dim)}
.jw-chip::before{content:'';width:5px;height:5px;border-radius:50%;
  background:currentColor;opacity:.8;flex:none}
.jw-chip.on{color:var(--jw-good);border-color:color-mix(in srgb,var(--jw-good) 35%,transparent);
  background:color-mix(in srgb,var(--jw-good) 9%,transparent)}
.jw-chip.warn{color:var(--jw-warn);border-color:color-mix(in srgb,var(--jw-warn) 38%,transparent);
  background:color-mix(in srgb,var(--jw-warn) 10%,transparent)}
.jw-chip.bad{color:var(--jw-bad);border-color:color-mix(in srgb,var(--jw-bad) 35%,transparent);
  background:color-mix(in srgb,var(--jw-bad) 9%,transparent)}
/* 「当前任务」是身份，不是状态：用品牌色，才不会被绿色当成"成功" */
.jw-chip.current{color:var(--jw-brand);
  border-color:color-mix(in srgb,var(--jw-brand) 32%,transparent);
  background:var(--jw-brand-soft)}
.jw-tag{display:inline-flex;align-items:center;font-size:12px;line-height:1.7;
  padding:0 7px;border-radius:6px;border:1px solid var(--jw-line);
  background:var(--jw-sunken);color:var(--jw-dim);white-space:nowrap}
.jw-tag.on{color:var(--jw-good);border-color:color-mix(in srgb,var(--jw-good) 40%,transparent);
  background:color-mix(in srgb,var(--jw-good) 9%,transparent)}
.jw-banner{position:relative;border:1px solid var(--jw-line);border-radius:12px;
  padding:10px 13px 10px 15px;font-size:13px;line-height:1.6;
  background:var(--jw-sunken);color:var(--jw-dim)}
.jw-banner::before{content:'';position:absolute;left:0;top:9px;bottom:9px;width:3px;
  border-radius:0 2px 2px 0;background:var(--jw-line-strong)}
.jw-banner.err{color:var(--jw-bad);font-weight:500;
  border-color:color-mix(in srgb,var(--jw-bad) 38%,transparent);
  background:color-mix(in srgb,var(--jw-bad) 9%,transparent)}
.jw-banner.err::before{background:var(--jw-bad)}
.jw-banner.ok{color:var(--jw-good);border-color:color-mix(in srgb,var(--jw-good) 32%,transparent);
  background:color-mix(in srgb,var(--jw-good) 8%,transparent)}
.jw-banner.ok::before{background:var(--jw-good)}

/* ──  环境卡：一条横向的状态条，两格规格并排，不占半屏  ─────────── */
.jw-env{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 10px;
  padding:15px 18px;position:relative;overflow:hidden}
.jw-env::before{content:'';position:absolute;left:0;top:16px;bottom:16px;width:2px;
  border-radius:2px;opacity:.6;
  background:linear-gradient(180deg,var(--jw-brand),
    color-mix(in srgb,var(--jw-brand) 20%,transparent))}
.jw-env:has(.jw-chip.on)::before{background:linear-gradient(180deg,var(--jw-good),
  color-mix(in srgb,var(--jw-good) 20%,transparent))}
.jw-env:has(.jw-chip.warn)::before{background:linear-gradient(180deg,var(--jw-warn),
  color-mix(in srgb,var(--jw-warn) 20%,transparent))}
.jw-env>header{grid-column:1/-1;align-items:center;margin-bottom:11px}
.jw-env>header .jw-btn-ghost{border-color:var(--jw-line);background:var(--jw-surface);color:var(--jw-ink)}
.jw-env>header .jw-btn-ghost:hover:enabled{border-color:var(--jw-brand);
  background:var(--jw-brand-soft);color:var(--jw-brand)}
.jw-env>.jw-env-line{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:12.5px;line-height:1.5;color:var(--jw-dim);background:var(--jw-sunken);
  border:1px solid var(--jw-line);border-radius:9px;padding:8px 11px;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}

/* ── 功能层：一层 = 一份可共用的数据 ────────────────────────────────
   四个功能的簇画一条细分隔标题；单例层（solo）标题退成灰色小字、不画框——
   层是数据概念，不该在页面上先占一个空盒子。 */
.jw-domain{margin-top:18px}
.jw-domain-head{display:flex;align-items:center;gap:9px;margin:0 0 9px;
  padding-bottom:7px;border-bottom:1px solid var(--jw-line);min-width:0}
.jw-domain.solo .jw-domain-head{border-bottom:1px solid var(--jw-line)}
.jw-domain-name{font-size:13.5px;font-weight:660;letter-spacing:.005em;white-space:nowrap}
.jw-domain.solo .jw-domain-name{font-size:12.5px;font-weight:500;color:var(--jw-dim)}
.jw-domain-count{font-size:11.5px;color:var(--jw-dim);padding:1px 7px;
  border-radius:999px;background:var(--jw-sunken);border:1px solid var(--jw-line);
  white-space:nowrap}
.jw-domain-desc{font-size:12.5px;color:var(--jw-dim);overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap;min-width:0}
.jw-domain-head .jw-btn-tiny{min-height:24px;padding:1px 8px;font-size:11.5px}

/* ── 工作区里的资料卡（每类一份，最多一份）────────────────────────── */
.jw-datalist{display:flex;flex-direction:column;gap:6px;margin:0 0 12px}
.jw-datarow{display:flex;align-items:center;gap:9px;padding:9px 12px;
  border:1px solid var(--jw-line);border-radius:10px;background:var(--jw-sunken);
  min-width:0;font-size:13px}
.jw-datarow-name{font-weight:640;white-space:nowrap;flex:none}
/* 文件那一段吃掉所有余量并自己省略；统计永远不缩——流水一加十几份，
   原来两边一起挤，"17 个字段"就被压成一列竖排的字 */
.jw-datarow-files{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;
  white-space:nowrap;min-width:0}
.jw-datarow-stats{flex:none;white-space:nowrap;font-size:12.5px;color:var(--jw-dim);
  font-variant-numeric:tabular-nums}
/* 表清单：排成一张表（列对齐、行间有细线），默认只摆前几张 */
.jw-sheets{margin-top:8px}
.jw-sheets-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:2px}
.jw-sheetrow{display:grid;grid-template-columns:minmax(0,1fr) auto auto auto;
  gap:12px;align-items:center;padding:5px 2px;font-size:13px}
.jw-sheetrow+.jw-sheetrow{border-top:1px solid var(--jw-line)}
.jw-sheetrow-name{display:flex;align-items:center;gap:6px;min-width:0;cursor:pointer}
.jw-sheetrow-name>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jw-sheetrow-head{display:flex;align-items:center;gap:6px;color:var(--jw-dim);
  font-size:12.5px;white-space:nowrap}
.jw-sheetrow-head .jw-input{width:64px;min-height:28px;padding:2px 8px}
.jw-sheetrow-flags{display:flex;align-items:center;gap:6px}
.jw-sheetrow-cols{color:var(--jw-dim);font-size:12.5px;text-align:right;
  white-space:nowrap;min-width:56px}
.jw-sheetrow.off{opacity:.6}
.jw-optbtn{margin-top:6px}
.jw-map-sample{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* ── 资料 / 功能：同一块板上的两行 ───────────────────────────────
   两行共用 .jw-grid（4 列、8px 缝），所以资料格和功能卡左右对得齐：
   一眼看得出「这条流水喂给哪个功能」。加资料收成标题右边一颗小按钮，
   不再单独占一格——资料最多三份，那一格多半时间是空的。 */
.jw-board{display:flex;flex-direction:column;gap:8px}
.jw-board-head{display:flex;align-items:center;gap:10px;min-width:0}
.jw-board-head>.jw-section{flex:1;min-width:0;margin:0}
.jw-board-count{font-size:11.5px;font-weight:500;letter-spacing:0;color:var(--jw-dim);
  padding:1px 7px;border-radius:999px;background:var(--jw-sunken);
  border:1px solid var(--jw-line);white-space:nowrap}
.jw-board-add{min-height:26px;padding:1px 10px;font-size:12px;border-radius:8px;
  color:var(--jw-brand);border-color:color-mix(in srgb,var(--jw-brand) 30%,transparent);
  background:var(--jw-brand-soft)}
.jw-board-add:hover:enabled{color:var(--jw-brand);
  border-color:color-mix(in srgb,var(--jw-brand) 52%,transparent);
  background:color-mix(in srgb,var(--jw-brand) 16%,transparent)}
/* 说明退成一行小字：它是注解，不是内容 */
.jw-board-note{font-size:12px;line-height:1.55;color:var(--jw-dim);margin:0}
.jw-board-empty{padding:14px 12px;border:1px dashed var(--jw-line-strong);
  border-radius:12px;color:var(--jw-dim);font-size:12.5px;text-align:center}
/* 资料格：尺寸与功能卡一致（76px 高、14px 圆角、同一套列宽），
   但底色带一点它那个类型的色、图标块实心——资料是数据，不是可以点的动作。
   左边那条竖线留给功能卡：有没有竖线，就是「数据 / 动作」的区别。 */
.jw-datatile{--jw-tone:var(--jw-brand);
  position:relative;display:flex;align-items:center;gap:10px;min-width:0;
  box-sizing:border-box;width:100%;
  min-height:76px;padding:12px 12px 12px 14px;
  border:1px solid color-mix(in srgb,var(--jw-tone) 30%,var(--jw-line));
  border-radius:14px;
  background:
    linear-gradient(135deg,color-mix(in srgb,var(--jw-tone) 16%,transparent),
      color-mix(in srgb,var(--jw-tone) 5%,transparent) 64%,transparent),
    var(--jw-surface);
  box-shadow:0 1px 2px color-mix(in srgb,var(--jw-ink) 3%,transparent),
    0 10px 22px -20px color-mix(in srgb,var(--jw-tone) 55%,transparent)}
.jw-datatile.kind-bank{--jw-tone:color-mix(in srgb,#2f8f88 94%,var(--jw-ink) 6%)}
.jw-datatile.kind-purchase{--jw-tone:color-mix(in srgb,#c08a3e 94%,var(--jw-ink) 6%)}
.jw-datatile>.jw-tile-icon{width:32px;height:32px;border-radius:10px;color:#fff;
  border-color:transparent;
  background:linear-gradient(135deg,
    color-mix(in srgb,var(--jw-tone) 84%,#fff 16%),var(--jw-tone));
  box-shadow:0 6px 14px -10px color-mix(in srgb,var(--jw-tone) 90%,transparent)}
.jw-datatile>.jw-tile-body{flex:1;gap:3px}
.jw-datatile .jw-tile-title{font-size:14px}
.jw-datatile-meta{font-size:11.5px;line-height:1.5;color:var(--jw-dim);
  font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis;max-width:calc(100% - 24px)}
/* 新建工作区：名字和按钮同一行 */
.jw-newrow{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:6px 0 10px}
.jw-newrow-label{display:flex;align-items:center;gap:8px;flex:1;min-width:0;max-width:520px}
.jw-newrow-label .jw-input{flex:1;min-width:180px}
/* 资料空态：一条状态 + 一个动作。原来竖着摆三行、撑到 370px 高，把下面的
   功能区整个挤出首屏——而空工作区恰恰是功能都还不能跑的时候，更该一眼看到。 */
.jw-dataempty{display:flex;align-items:center;gap:14px;padding:14px 16px;
  border:1px dashed color-mix(in srgb,var(--jw-brand) 32%,var(--jw-line-strong));
  border-radius:14px;
  background:
    linear-gradient(120deg,color-mix(in srgb,var(--jw-brand) 6%,transparent),transparent 60%),
    color-mix(in srgb,var(--jw-surface) 82%,transparent)}
.jw-dataempty-text{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.jw-dataempty-title{color:var(--jw-ink);font-size:13.5px;font-weight:600}
.jw-dataempty-hint{color:var(--jw-dim);font-size:12.5px;line-height:1.5}
.jw-dataempty .jw-btn{flex:none}
@media (max-width:720px){
  .jw-dataempty{flex-wrap:wrap}
  .jw-dataempty .jw-btn{width:100%}}
.jw-section-label{font-size:12px;font-weight:600;color:var(--jw-dim);
  margin:2px 0 8px;letter-spacing:.01em}
.jw-dropzone{margin-top:10px}
.jw-dropzone .jw-drop{margin-top:0}
/* 四步进度：给它一条自己的带子，别和标题、名称输入挤在同一片。
   选择器带上 .jw-stepper：那条规则定义在后面，同优先级会把 margin/padding 吃掉。 */
.jw-stepper.jw-flow{margin:4px 0 18px;padding:12px 16px;border-radius:12px;
  background:var(--jw-sunken);border:1px solid var(--jw-line)}
.jw-stepper.jw-flow .jw-stepnode{font-variant-numeric:tabular-nums}
/* 科目对齐：一条一行，行与行之间靠线分开；选中几条直接写在标题右边 */
.jw-alignhint{margin:0 0 12px;max-width:78ch}
.jw-alignlist{border:1px solid var(--jw-line);border-radius:12px;overflow:hidden}
.jw-alignrow{display:grid;grid-template-columns:minmax(0,1.3fr) auto minmax(200px,300px);
  gap:12px;align-items:center;padding:10px 12px}
.jw-alignrow+.jw-alignrow{border-top:1px solid var(--jw-line)}
.jw-alignrow-name{display:flex;flex-direction:column;gap:1px;min-width:0}
.jw-alignrow-n{white-space:nowrap}
/* 流水某张表展开后的映射：往里缩一格并挂一条竖线，看得出属于哪张表 */
.jw-banksheet>.jw-map{margin:8px 0 12px 26px;padding-left:14px;
  border-left:2px solid var(--jw-line)}

/* 新建工作区第一步：选这批文件是什么资料。
   做成一行一条而不是卡片墙：类型会跟着功能一起变多（存货、发票…），卡片一多就铺成
   一片；行式列表加多少条都还是一张表。 */
.jw-kindlist{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));
  gap:8px;align-items:start}
.jw-kindrow{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;
  padding:11px 13px;border:1px solid var(--jw-line);border-radius:12px;
  background:var(--jw-surface);color:var(--jw-ink);font:inherit;text-align:left;
  cursor:pointer;min-width:0;
  transition:border-color .18s var(--jw-ease),background .18s var(--jw-ease),
    box-shadow .18s var(--jw-ease)}
.jw-kindrow:hover:enabled{border-color:color-mix(in srgb,var(--jw-brand) 45%,var(--jw-line));
  box-shadow:var(--jw-shadow)}
.jw-kindrow-main{display:flex;align-items:center;gap:9px;min-width:0;flex:1}
.jw-kindrow-main>.jw-icon{color:var(--jw-brand);flex:none}
.jw-kindrow-name{font-size:13.5px;font-weight:640;white-space:nowrap;flex:none;
  overflow:hidden;text-overflow:ellipsis}
.jw-kindrow-meta{font-size:12px;color:var(--jw-dim);white-space:nowrap;
  min-width:0;overflow:hidden;text-overflow:ellipsis}
.jw-kindrow-side{display:flex;align-items:center;gap:6px;color:var(--jw-dim);flex:none}
.jw-kindrow.sel{border-color:var(--jw-brand);background:var(--jw-brand-soft);
  box-shadow:0 0 0 1px var(--jw-brand) inset}
.jw-kindrow.sel .jw-kindrow-name{color:var(--jw-brand)}
.jw-kindrow.sel .jw-kindrow-side{color:var(--jw-brand)}
.jw-kindrow.off{opacity:.55;cursor:default}
.jw-kindrow.dead{background:var(--jw-sunken)}
/* 只有选中的那一行展开写清要认哪些列：每行都写就成了另一堵墙 */
.jw-kindrow-hint{flex-basis:100%;display:flex;align-items:flex-start;gap:6px;
  font-size:12.5px;line-height:1.6;color:var(--jw-dim)}
.jw-kindrow-hint>.jw-icon{margin-top:3px;color:var(--jw-brand);flex:none}

/* ──  功能卡：横向紧凑一块，一行能放四个，加功能只多一行  ─────────
   高度约 70px：图标在左、名字与状态在右；颜色按序循环，靠左一条竖线认功能。
   **列数写死 4 列**：成本计算单独一层、只有一张卡，用 auto-fit 的话它会占满
   整行（被 max-width 截住后又比别的卡宽一截），写死 4 列它就落在第一列、
   和上面那排一样宽。窄屏再退回 auto-fit。 */
.jw-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
@media (max-width:820px){.jw-grid{grid-template-columns:repeat(auto-fit,minmax(160px,1fr))}}
.jw-tile{--jw-tone:var(--jw-brand);
  position:relative;display:flex;flex-direction:row;align-items:center;gap:8px;
  text-align:left;min-height:0;padding:12px 11px 12px 15px;overflow:hidden;
  border:1px solid var(--jw-line);border-radius:14px;
  background:var(--jw-surface);color:var(--jw-ink);font:inherit;cursor:pointer;
  box-shadow:var(--jw-shadow);
  transition:border-color .2s var(--jw-ease),box-shadow .2s var(--jw-ease),
    transform .2s var(--jw-ease),background .2s var(--jw-ease),opacity .2s}
.jw-tile::before{content:'';position:absolute;left:0;top:10px;bottom:10px;width:2px;
  border-radius:2px;opacity:.85;
  background:linear-gradient(180deg,var(--jw-tone),
    color-mix(in srgb,var(--jw-tone) 30%,transparent))}
.jw-tile:hover{transform:translateY(-2px);box-shadow:var(--jw-lift);
  border-color:color-mix(in srgb,var(--jw-tone) 45%,var(--jw-line))}
.jw-tile:hover .jw-tile-icon{background:color-mix(in srgb,var(--jw-tone) 18%,transparent)}
.jw-tile:focus-visible{outline:2px solid var(--jw-brand);outline-offset:2px}
.jw-tile.off{opacity:.6}
.jw-tile.on{border-color:color-mix(in srgb,var(--jw-brand) 55%,transparent);
  background:color-mix(in srgb,var(--jw-brand) 4%,var(--jw-surface))}
.jw-tile-icon{width:28px;height:28px;flex:none;border-radius:8px;
  display:flex;align-items:center;justify-content:center;
  font-size:15px;font-weight:650;margin:0;
  background:color-mix(in srgb,var(--jw-tone) 12%,transparent);color:var(--jw-tone);
  border:1px solid color-mix(in srgb,var(--jw-tone) 22%,transparent);
  transition:background .2s var(--jw-ease)}
.jw-tile-body{flex:1;display:flex;flex-direction:column;align-items:flex-start;
  gap:4px;min-width:0}
.jw-tile-title{font-size:14px;font-weight:650;letter-spacing:.005em;line-height:1.35;
  max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.jw-tile-body .jw-chip{margin-top:0;font-size:12px;padding:1px 8px}
/* 五个一循环的低饱和色：加功能也不至于整页一个颜色 */
.jw-tile:nth-child(5n+2){--jw-tone:color-mix(in srgb,#2f8f88 94%,var(--jw-ink) 6%)}
.jw-tile:nth-child(5n+3){--jw-tone:color-mix(in srgb,#8a63b8 94%,var(--jw-ink) 6%)}
.jw-tile:nth-child(5n+4){--jw-tone:color-mix(in srgb,#c08a3e 94%,var(--jw-ink) 6%)}
.jw-tile:nth-child(5n+5){--jw-tone:color-mix(in srgb,#4a86b8 94%,var(--jw-ink) 6%)}
/* 「还没建工作区 / 缺资料 / 依赖未完成」不是错误：颜色只留给状态胶囊 */
.jw-tile.tone-warn .jw-tile-icon{background:color-mix(in srgb,var(--jw-tone) 12%,transparent);
  color:var(--jw-tone);border-color:color-mix(in srgb,var(--jw-tone) 22%,transparent)}
.jw-tile.tone-good{--jw-tone:var(--jw-good)}
.jw-tile.tone-bad{--jw-tone:var(--jw-bad)}

/* ──  右栏任务：当前任务一条竖线，其余只有细边框  ───────────────── */
.jw-tasks{display:flex;flex-direction:column;gap:8px}
/* 旧回收站的残留提示：一行小字 + 一个"清空"，平时不出现 */
.jw-trash{display:flex;align-items:center;gap:8px;margin-top:10px;padding-top:8px;
  border-top:1px dashed var(--jw-line);font-size:11.5px;color:var(--jw-dim)}
.jw-taskrow{position:relative;display:flex;flex-direction:column;gap:5px;
  padding:9px 10px 9px 13px;border-radius:12px;overflow:hidden;
  border:1px solid var(--jw-line);background:var(--dsw-alias-bg-base);
  cursor:pointer;transition:border-color .22s var(--jw-ease),
    background .22s var(--jw-ease),box-shadow .22s var(--jw-ease)}
.jw-taskrow:hover{border-color:var(--jw-line-strong);box-shadow:var(--jw-shadow)}
.jw-taskrow.on{border-color:color-mix(in srgb,var(--jw-brand) 42%,transparent);
  background:color-mix(in srgb,var(--jw-brand) 5%,var(--jw-surface))}
.jw-taskrow.on::before{content:'';position:absolute;left:0;top:12px;bottom:12px;width:2px;
  border-radius:2px;background:linear-gradient(180deg,var(--jw-brand),
    color-mix(in srgb,var(--jw-brand) 25%,transparent))}
/* 点了删除、正等你确认的那一张：整卡转淡红，别让人删错 */
.jw-taskrow.doomed{border-color:color-mix(in srgb,var(--jw-bad) 45%,transparent);
  background:color-mix(in srgb,var(--jw-bad) 5%,var(--jw-surface))}
.jw-taskrow.doomed::before{content:'';position:absolute;left:0;top:12px;bottom:12px;width:2px;
  border-radius:2px;background:var(--jw-bad)}
/* 名字与操作同一行：名字自己省略，按钮不换行——一张卡只占三行 */
.jw-taskrow-head{display:flex;align-items:center;gap:5px;min-width:0;flex-wrap:wrap;
  row-gap:5px}
.jw-taskrow-head>.jw-spacer{flex:1;min-width:4px}
.jw-taskrow-name{flex:0 1 auto;min-width:0;font-size:13.5px;font-weight:660;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jw-taskrow .jw-chip{font-size:11.5px;padding:0 7px;gap:4px}
.jw-taskrow .jw-btn-tiny{min-height:24px;padding:1px 7px;font-size:11.5px;border-radius:7px}
.jw-taskrow .jw-btn-icon{width:24px;min-width:24px;padding:0;font-size:14px}
.jw-taskrow-meta{font-size:12px;line-height:1.5;color:var(--jw-dim);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jw-runs{display:flex;flex-wrap:wrap;gap:4px;margin-top:2px}
.jw-runchip{display:inline-flex;align-items:center;gap:5px;font:inherit;font-size:11.5px;
  padding:1px 7px;border-radius:999px;border:1px solid var(--jw-line);
  background:var(--jw-sunken);color:var(--jw-dim);cursor:pointer;
  transition:border-color .22s var(--jw-ease),color .22s var(--jw-ease),
    background .22s var(--jw-ease)}
/* 状态不靠颜色独扛：一颗符号就能读懂，色弱也分得清 */
.jw-runchip::before{content:'·';flex:none;font-size:12px;line-height:1;opacity:.8}
.jw-runchip.done::before{content:'✓'}
.jw-runchip.await::before{content:'!'}
.jw-runchip.failed::before{content:'✕'}
.jw-runchip:hover{border-color:var(--jw-brand);color:var(--jw-brand);
  background:var(--jw-brand-soft)}
/* 任务卡里的状态是这一栏最先要读到的东西：给底色和字重，不只是描边 */
.jw-runchip.done{color:var(--jw-good);font-weight:600;
  border-color:color-mix(in srgb,var(--jw-good) 30%,transparent);
  background:color-mix(in srgb,var(--jw-good) 8%,transparent)}
.jw-runchip.await{color:var(--jw-warn);font-weight:600;
  border-color:color-mix(in srgb,var(--jw-warn) 34%,transparent);
  background:color-mix(in srgb,var(--jw-warn) 10%,transparent)}
.jw-runchip.failed{color:var(--jw-bad);font-weight:600;
  border-color:color-mix(in srgb,var(--jw-bad) 30%,transparent);
  background:color-mix(in srgb,var(--jw-bad) 8%,transparent)}
.jw-runchip.stale{color:var(--jw-warn);font-weight:600;
  border-color:color-mix(in srgb,var(--jw-warn) 34%,transparent);
  background:color-mix(in srgb,var(--jw-warn) 10%,transparent)}
.jw-runchip.stale::before{content:'↻'}
.jw-datatile-edit{position:absolute;top:8px;right:8px;width:24px;min-width:24px;
  height:24px;min-height:24px;padding:0;border-radius:8px;color:var(--jw-dim);z-index:1}
.jw-datatile-edit:hover:enabled{color:var(--jw-brand)}
.jw-ai-panel{margin-top:10px;padding:12px 14px;border:1px solid var(--jw-line);
  border-radius:12px;background:var(--jw-sunken);display:flex;flex-direction:column;gap:8px}
.jw-ai-panel-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.jw-ai-summary{margin:0;padding-left:18px;font-size:12.5px;color:var(--jw-dim);
  display:flex;flex-direction:column;gap:3px}
.jw-ai-prompt{margin:0;padding:10px 12px;border:1px solid var(--jw-line);border-radius:10px;
  background:var(--jw-surface);white-space:pre-wrap;word-break:break-word;
  font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:12px;
  line-height:1.55;max-height:240px;overflow:auto}
.jw-ai-marks{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}
.jw-ai-mark{font-size:11.5px;padding:1px 8px;border-radius:999px;
  border:1px solid color-mix(in srgb,var(--jw-warn) 32%,transparent);
  background:color-mix(in srgb,var(--jw-warn) 9%,transparent);color:var(--jw-warn)}
.jw-ai-mark.history{border-color:color-mix(in srgb,var(--jw-brand) 30%,transparent);
  background:var(--jw-brand-soft);color:var(--jw-brand)}
.jw-pending-list{display:flex;flex-direction:column;gap:8px;margin-bottom:10px}
.jw-pending-banner{align-items:center;gap:8px;padding:8px 12px;flex-wrap:wrap}
.jw-pending-banner .jw-pending-text{font-size:12.5px;color:var(--jw-text);min-width:0;flex:1 1 220px}
.jw-config-fields{display:grid;grid-template-columns:minmax(90px,1fr) minmax(160px,2fr);
  gap:6px 10px;align-items:center;margin-top:8px}
.jw-config-fields label{font-size:12.5px;color:var(--jw-dim)}
.jw-config-fields select{width:100%}
.jw-config-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px}

/* ──  空状态：一张纸、一句话、一个明确的动作  ───────────────────── */
.jw-empty{display:flex;flex-direction:column;align-items:center;gap:11px;
  padding:24px 14px 18px;border:1px dashed var(--jw-line-strong);border-radius:12px;
  text-align:center;color:var(--jw-dim);font-size:13px;line-height:1.65;
  background:var(--jw-sunken)}
.jw-empty::before{content:'';width:32px;height:36px;flex:none;border-radius:8px;
  border:1.5px solid color-mix(in srgb,var(--jw-brand) 45%,var(--jw-line-strong));
  background:
    linear-gradient(var(--jw-line-strong),var(--jw-line-strong)) 8px 10px/15px 1.5px no-repeat,
    linear-gradient(var(--jw-line-strong),var(--jw-line-strong)) 8px 16px/15px 1.5px no-repeat,
    linear-gradient(var(--jw-line-strong),var(--jw-line-strong)) 8px 22px/9px 1.5px no-repeat,
    var(--jw-surface);
  box-shadow:0 6px 16px -12px color-mix(in srgb,var(--jw-brand) 70%,transparent);
  margin-bottom:2px}
.jw-empty>div:first-of-type{color:var(--jw-ink);font-size:13.5px;
  font-weight:500;max-width:230px}
.jw-empty .jw-btn{width:100%;margin-top:4px}

/* ──  阶段链 / 配置步骤 / 表单  ───────────────────────────────────── */
/* 步骤条：节点 + 连接线。胶囊读起来像标签，流程要读得出先后与卡在哪一步。 */
.jw-stepper{list-style:none;margin:0;padding:0;display:flex;flex-wrap:wrap;gap:var(--jw-s4) 0}
.jw-stepitem{display:flex;align-items:center;gap:var(--jw-s3);flex:1 1 150px;min-width:150px}
.jw-stepnode{width:22px;height:22px;flex:none;border-radius:50%;display:flex;
  align-items:center;justify-content:center;font-size:var(--jw-fs-11);
  font-weight:var(--jw-fw-semibold);border:1.5px solid var(--jw-line-strong);
  background:var(--jw-surface);color:var(--jw-dim);
  transition:border-color var(--jw-dur) var(--jw-ease),
    background var(--jw-dur) var(--jw-ease),color var(--jw-dur) var(--jw-ease)}
.jw-stepbody{display:flex;flex-direction:column;gap:1px;min-width:0}
.jw-steplabel{display:flex;align-items:center;gap:6px;font-size:var(--jw-fs-13);
  font-weight:var(--jw-fw-medium);color:var(--jw-dim);line-height:var(--jw-lh-tight)}
.jw-stepmeta{display:flex;gap:8px;font-size:var(--jw-fs-12);color:var(--jw-dim);opacity:.85}
.jw-stepmeta:empty{display:none}
.jw-stepconn{flex:1;min-width:16px;height:1px;margin:0 var(--jw-s3);
  background:var(--jw-line-strong)}
.jw-stepitem.done .jw-stepnode{border-color:color-mix(in srgb,var(--jw-good) 45%,transparent);
  background:var(--jw-good-soft);color:var(--jw-good)}
.jw-stepitem.done .jw-steplabel{color:var(--jw-ink)}
.jw-stepitem.done .jw-stepconn{background:color-mix(in srgb,var(--jw-good) 40%,transparent)}
.jw-stepitem.running .jw-stepnode{border-color:var(--jw-brand);color:var(--jw-brand);
  background:var(--jw-brand-soft)}
.jw-stepitem.running .jw-steplabel{color:var(--jw-ink);font-weight:var(--jw-fw-semibold)}
.jw-stepitem.awaiting .jw-stepnode{border-color:color-mix(in srgb,var(--jw-warn) 55%,transparent);
  background:var(--jw-warn-soft);color:var(--jw-warn);animation:jw-pulse 1.8s var(--jw-ease) infinite}
.jw-stepitem.awaiting .jw-steplabel{color:var(--jw-ink);font-weight:var(--jw-fw-semibold)}
.jw-stepitem.failed .jw-stepnode{border-color:color-mix(in srgb,var(--jw-bad) 45%,transparent);
  background:var(--jw-bad-soft);color:var(--jw-bad)}
.jw-stepitem.failed .jw-steplabel{color:var(--jw-bad)}
.jw-stepitem.skipped{opacity:.55}
@keyframes jw-pulse{
  0%,100%{box-shadow:0 0 0 0 color-mix(in srgb,var(--jw-warn) 34%,transparent)}
  50%{box-shadow:0 0 0 5px color-mix(in srgb,var(--jw-warn) 0%,transparent)}}
/* 窄屏改竖排：连接线在换行处没法画得干净，索性不画，靠间距读先后 */
@media (max-width:720px){
  .jw-stepper{flex-direction:column;gap:var(--jw-s3)}
  .jw-stepitem{flex:1 1 auto;min-width:0}
  .jw-stepconn{display:none}}
.jw-dot{font-size:11px;color:var(--jw-dim)}
.jw-dot.on{color:var(--jw-good)}
.jw-tabs{display:flex;gap:2px;padding:0 16px;border-bottom:1px solid var(--jw-line);
  flex:none;overflow-x:auto}
.jw-tab{font:inherit;font-size:13px;padding:9px 15px;border:0;
  border-bottom:2px solid transparent;background:transparent;
  color:var(--jw-dim);cursor:pointer;white-space:nowrap;
  transition:color .22s var(--jw-ease),border-color .22s var(--jw-ease)}
.jw-tab:hover{color:var(--jw-ink)}
.jw-tab.on{color:var(--jw-brand);border-bottom-color:var(--jw-brand);font-weight:600}
.jw-drop{display:block;border:1px dashed var(--jw-line-strong);border-radius:14px;
  padding:14px 16px;cursor:pointer;background:var(--jw-sunken);
  font-size:13.5px;
  transition:border-color .22s var(--jw-ease),background .22s var(--jw-ease)}
.jw-drop:hover{border-color:var(--jw-brand);background:var(--jw-brand-soft)}
/* 正在上传/读表：整块不接点击也不接拖拽，免得连点两次传两遍 */
.jw-drop.busy{pointer-events:none;opacity:.78}
.jw-drop.busy .jw-drop-mark{color:var(--jw-brand)}
.jw-drop-alt{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px}
.jw-drop{cursor:pointer}
.jw-drop-actions{display:flex;gap:8px;margin-top:6px;flex-wrap:wrap}
.jw-pickfolder{cursor:pointer}
.jw-filecard{border:1px solid var(--jw-line);border-radius:12px;padding:10px 12px;
  margin-top:10px;background:var(--jw-sunken)}
/* 页脚：工作区名 + 创建按钮，上面一条细线把它和流程分开 */
.jw-footer{display:flex;align-items:center;gap:12px;flex-wrap:wrap;
  margin-top:20px;padding-top:16px;border-top:1px solid var(--jw-line)}
.jw-footer-name{display:flex;align-items:center;gap:8px;min-width:0}
.jw-footer-name .jw-input{width:220px;max-width:100%}
/* 一个输入角色一块：账务层只有一块，银行流水核对是两块（账 + 流水）。
   分隔线用虚线，读起来是"同一张表单里的两段"，不是两个独立卡片。 */
.jw-inputblock{border-top:1px dashed var(--jw-line-strong);padding-top:12px;margin-top:12px}
.jw-inputblock:first-child{border-top:none;padding-top:0;margin-top:0}
.jw-inputlist{margin-top:4px}
/* 中间那列必须有下限：样本列原来按最长样本撑（auto），摘要一长就把下拉框挤成
   一条缝——看起来像"配置被缩起来了"，点都没法点。样本该缩，别让控件缩。 */
.jw-map{display:grid;grid-template-columns:minmax(96px,140px) minmax(200px,1.15fr) minmax(0,1fr);
  gap:8px 10px;align-items:center}
.jw-map .jw-req{color:var(--jw-bad);margin-left:2px}
/* 配置页第一行：已认出多少 / 还缺什么 / 展开调整。默认折叠，人只看结论。 */
.jw-maphead{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin-bottom:11px}
.jw-unused{margin-top:12px;font-size:12.5px;line-height:1.7;color:var(--jw-dim)}
.jw-unused b{font-weight:500;color:var(--jw-ink)}
.jw-step-title{font-weight:600;font-size:13px}
.jw-step-hint{font-size:12px;line-height:1.5;color:var(--jw-warn)}
.jw-confirm{display:flex;gap:8px;align-items:center;flex-wrap:wrap;
  margin-top:12px;padding:10px 12px;border-radius:12px;
  background:var(--jw-sunken);border:1px dashed var(--jw-line-strong);font-size:13px}
.jw-choice{margin-top:14px;padding:12px 14px;border-radius:12px;
  border:1px dashed var(--jw-line-strong);background:var(--jw-sunken)}

/* ──  选功能 / 上传 / 结果里的块  ────────────────────────────────── */
.jw-picks{display:flex;flex-direction:column;gap:9px}
.jw-pick{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 10px;
  align-items:center;width:100%;text-align:left;padding:11px 14px;border-radius:14px;
  border:1px solid var(--jw-line);background:var(--jw-surface);
  color:var(--jw-ink);font:inherit;cursor:pointer;
  transition:border-color .22s var(--jw-ease),box-shadow .22s var(--jw-ease),
    background .22s var(--jw-ease),opacity .18s}
.jw-pick:hover:not(.off){border-color:color-mix(in srgb,var(--jw-brand) 50%,var(--jw-line))}
.jw-pick.on{border-color:var(--jw-brand);background:var(--jw-brand-soft);
  box-shadow:0 0 0 3px var(--jw-brand-soft)}
.jw-pick.off{opacity:.55;cursor:not-allowed}
.jw-pick-name{font-size:13.5px;font-weight:650}
.jw-pick-desc{grid-column:1/-1;font-size:12.5px;line-height:1.5;color:var(--jw-dim)}
.jw-pick-note{grid-column:1/-1;font-size:12px;color:var(--jw-warn)}
.jw-log,.jw-code{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:12px;color:var(--jw-dim);background:var(--jw-sunken);
  border:1px solid var(--jw-line);border-radius:10px}
.jw-log{margin:0;padding:9px 11px;max-height:180px;overflow:auto;white-space:pre-wrap}
.jw-code{display:block;padding:8px 11px;white-space:pre-wrap;word-break:break-all;
  flex:1;min-width:0}
.jw-env-row{display:grid;grid-template-columns:minmax(120px,180px) minmax(0,1fr) auto;
  gap:4px 12px;align-items:baseline;padding:5px 0;border-bottom:1px solid var(--jw-line);
  font-size:13px}
.jw-env-row:last-child{border-bottom:0}

/* ──  环境配置页：组件清单、占用条、安装选项、任务条  ─────────────── */
.jw-mgr-head{display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-bottom:10px}
.jw-mgr-head-main{min-width:210px;flex:1}
.jw-mgr-head .jw-section{margin-top:0;margin-bottom:4px}
/* 占用：数字一行、条一行、图例一行。只画真占了盘的托管组件，依赖包不重复计 */
.jw-usage{margin:2px 0 12px;padding:10px 12px;border-radius:12px;
  background:var(--jw-sunken);border:1px solid var(--jw-line)}
.jw-usage-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.jw-usage-total{font-size:13px;font-weight:600;color:var(--jw-ink)}
.jw-usage-bar{display:flex;gap:2px;height:8px;margin-top:8px;border-radius:999px;
  overflow:hidden;background:color-mix(in srgb,var(--jw-ink) 6%,transparent)}
.jw-usage-seg{height:100%;min-width:4px;flex-basis:0;border-radius:2px;background:var(--jw-brand)}
.jw-usage-seg.venv,.jw-usage-legend i.venv{background:var(--jw-brand-2)}
.jw-usage-seg.model,.jw-usage-legend i.model{
  background:color-mix(in srgb,#8a63c9 88%,var(--jw-ink) 12%)}
.jw-usage-seg.bge,.jw-usage-legend i.bge{
  background:color-mix(in srgb,#c78933 88%,var(--jw-ink) 12%)}
.jw-usage-empty{margin-top:6px;line-height:1.65}
.jw-usage-legend{display:flex;flex-wrap:wrap;gap:3px 14px;margin-top:8px;
  font-size:12px;line-height:1.6;color:var(--jw-dim)}
.jw-usage-legend>span{display:inline-flex;align-items:center;gap:5px}
.jw-usage-legend i{width:7px;height:7px;border-radius:2px;flex:none;background:var(--jw-brand)}
.jw-usage-legend b{font-weight:500;color:var(--jw-ink);font-variant-numeric:tabular-nums}
.jw-mgr-list{display:flex;flex-direction:column;gap:8px}
.jw-mgr-row{border:1px solid var(--jw-line);border-radius:12px;padding:10px 12px;
  background:var(--jw-surface);transition:border-color .2s var(--jw-ease),background .2s var(--jw-ease)}
.jw-mgr-row.off{background:var(--jw-sunken)}
/* 正在动的那一行整行提起来：别让人再去页面另一头找进度 */
.jw-mgr-row.active{border-color:color-mix(in srgb,var(--jw-brand) 42%,var(--jw-line));
  box-shadow:0 0 0 3px var(--jw-brand-soft)}
.jw-mgr-main{display:flex;align-items:flex-start;gap:10px}
.jw-mgr-icon{width:28px;height:28px;flex:none;border-radius:9px;display:flex;align-items:center;
  justify-content:center;color:var(--jw-dim);background:var(--jw-sunken);
  border:1px solid var(--jw-line)}
.jw-mgr-icon.on{color:var(--jw-brand);background:var(--jw-brand-soft);
  border-color:color-mix(in srgb,var(--jw-brand) 16%,var(--jw-line))}
.jw-mgr-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.jw-mgr-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.jw-mgr-name{font-size:13.5px;font-weight:650;color:var(--jw-ink)}
.jw-tag.busy{gap:5px;color:var(--jw-brand);
  border-color:color-mix(in srgb,var(--jw-brand) 34%,transparent);background:var(--jw-brand-soft)}
.jw-mgr-detail{font-size:12.5px;line-height:1.55;color:var(--jw-dim);overflow-wrap:anywhere}
.jw-mgr-path{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:11.5px;line-height:1.5;color:var(--jw-dim);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.jw-mgr-meta{font-size:12px;line-height:1.5;color:var(--jw-dim)}
.jw-mgr-block,.jw-mgr-note{display:flex;align-items:flex-start;gap:5px;
  font-size:12px;line-height:1.5;margin-top:2px}
.jw-mgr-block{color:var(--jw-warn)}
.jw-mgr-note{color:var(--jw-dim)}
.jw-mgr-block>.jw-icon,.jw-mgr-note>.jw-icon{margin-top:2px}
.jw-mgr-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;flex:none}
.jw-mgr-actions .jw-btn{min-height:30px;padding:4px 11px;font-size:12.5px}
/* 行里的「删除」是入口不是决定：平时安静，展开的确认框才是红的 */
.jw-btn-quiet{color:var(--jw-dim);background:transparent;border-color:var(--jw-line)}
.jw-btn-quiet:hover:enabled{color:var(--jw-bad);
  border-color:color-mix(in srgb,var(--jw-bad) 38%,transparent);
  background:color-mix(in srgb,var(--jw-bad) 7%,transparent)}
.jw-mgr-confirm{margin-top:9px;margin-left:38px;align-items:flex-start}
.jw-mgr-confirm.danger{border-style:solid;
  border-color:color-mix(in srgb,var(--jw-bad) 34%,var(--jw-line));
  background:color-mix(in srgb,var(--jw-bad) 5%,var(--jw-surface))}
.jw-mgr-confirm-text{display:flex;flex-direction:column;gap:2px;flex:1;min-width:180px;line-height:1.55}
.jw-mgr-confirm-text .warn{color:var(--jw-warn)}
/* 安装选项压成一行：模式只决定 torch 装哪种轮子（122MB / 2.4GB） */
.jw-opts{display:flex;align-items:center;gap:8px 10px;flex-wrap:wrap}
.jw-opts-label{font-size:12.5px;color:var(--jw-dim)}
.jw-seg{display:inline-flex;gap:2px;padding:2px;border-radius:10px;
  background:var(--jw-sunken);border:1px solid var(--jw-line)}
.jw-seg-item{display:inline-flex;align-items:center;gap:6px;font:inherit;font-size:12.5px;
  padding:4px 10px;border:0;border-radius:8px;background:transparent;color:var(--jw-dim);
  cursor:pointer;white-space:nowrap;
  transition:background .2s var(--jw-ease),color .2s var(--jw-ease)}
.jw-seg-item strong{font-weight:600}
.jw-seg-item:hover:enabled{color:var(--jw-ink)}
.jw-seg-item.on{background:var(--jw-surface);color:var(--jw-ink);
  box-shadow:0 1px 2px color-mix(in srgb,var(--jw-ink) 8%,transparent)}
.jw-seg-item:disabled{opacity:.5;cursor:not-allowed}
.jw-seg-dot{width:6px;height:6px;border-radius:50%;flex:none;background:var(--jw-line-strong)}
.jw-seg-dot.on{background:var(--jw-good)}
.jw-opts-hint{display:flex;align-items:center;gap:8px;margin-top:7px}
.jw-envhint{margin:0 0 12px}
.jw-envblock{margin-bottom:12px}
.jw-env-repo{margin-top:3px;opacity:.85;overflow-wrap:anywhere}
/* 任务条粘在主区顶上：删除是在页面下半截点的，反馈得跟着人走 */
.jw-taskbar{position:sticky;top:8px;z-index:3;display:flex;align-items:center;gap:10px;
  flex-wrap:wrap;padding:10px 14px;border-radius:12px;background:var(--jw-surface);
  border:1px solid color-mix(in srgb,var(--jw-brand) 30%,var(--jw-line));
  box-shadow:var(--jw-overlay)}
.jw-taskbar-icon{width:26px;height:26px;flex:none;border-radius:8px;display:flex;
  align-items:center;justify-content:center;color:var(--jw-brand);background:var(--jw-brand-soft)}
.jw-taskbar-text{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.jw-taskbar-text strong{font-size:13px;font-weight:650}
.jw-taskbar-log{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:11.5px;color:var(--jw-dim);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.jw-taskbar-note{max-width:44%}
.jw-terminal-empty{padding:12px;font-size:12.5px;color:var(--jw-dim)}
@media (max-width:680px){
  .jw-mgr-main{flex-wrap:wrap}
  .jw-mgr-actions{width:100%;justify-content:flex-start;padding-left:38px}
  .jw-mgr-confirm{margin-left:0}
  .jw-taskbar-note{max-width:100%}
}

/* ──  复核表：表头吸附、按内容自适应，不锁列宽  ───────────────────
   锁了就会顶出卡片（格子有 padding，算不准）。只保两件必须的：
   凭证号不折行（折了就看不出是哪张）、依据框别被压成一条缝。 */
.jw-tablewrap{max-height:58vh;overflow:auto;background:var(--jw-surface);
  border:1px solid var(--jw-line);border-radius:12px;
  scrollbar-width:thin;scrollbar-color:var(--jw-line-strong) transparent}
.jw-table{width:100%;border-collapse:collapse;font-size:13px}
.jw-table th,.jw-table td{border-bottom:1px solid var(--jw-line);
  padding:7px 9px;text-align:left;vertical-align:top}
.jw-table td:first-child .jw-mono{white-space:nowrap}
.jw-table td:nth-child(3){min-width:150px}
/* 现状一列是「桶 + 置信度 + 概率」的短词，字变大后不能被挤成竖排 */
.jw-table td:nth-child(4){min-width:92px;white-space:nowrap}
.jw-table td:nth-child(6){min-width:106px}
.jw-table td:nth-child(6) .jw-input{width:100%;min-width:84px}
.jw-table th{position:sticky;top:0;z-index:1;background:var(--jw-sunken);
  font-weight:600;font-size:12.5px;white-space:nowrap}
.jw-table tr:last-child td{border-bottom:0}
.jw-table td.jw-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.jw-table tbody tr:nth-child(even){background:color-mix(in srgb,var(--jw-ink) 2%,transparent)}
.jw-table tbody tr:hover{background:color-mix(in srgb,var(--jw-brand) 6%,transparent)}
.jw-entries{margin:0;padding-left:15px;color:var(--jw-dim);white-space:pre-wrap;font-size:12.5px}
.jw-entries li{list-style:disc}

/* ──  产物预览：表头吸附、行号固定、格子截断  ─────────────────────
   为什么不用上面那张复核表：那是"列固定、行几十条"的编辑表。这里列数由文件
   决定、行可能四万，要的是 Excel 的读法——横向能滚、表头不跟着跑、数字右对齐。
   滚动容器只有一个，表头与行号靠 sticky 固定在里面。 */
.jw-sheet{margin-top:14px;border:1px solid var(--jw-line);border-radius:12px;
  overflow:hidden;background:var(--jw-surface)}
.jw-sheet-files{display:flex;gap:6px;flex-wrap:wrap;padding:8px 10px 0}
.jw-sheet-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;
  padding:6px 8px 0;background:var(--jw-sunken);border-bottom:1px solid var(--jw-line)}
.jw-sheet-tabs{display:flex;gap:3px;flex-wrap:wrap;min-width:0}
.jw-sheet-tab{font:inherit;font-size:12.5px;line-height:1.5;padding:4px 10px;
  border:1px solid transparent;border-bottom:none;border-radius:8px 8px 0 0;
  background:transparent;color:var(--jw-dim);cursor:pointer;white-space:nowrap}
.jw-sheet-tab:hover{color:var(--jw-ink)}
.jw-sheet-tab.on{background:var(--jw-surface);border-color:var(--jw-line);
  color:var(--jw-ink);font-weight:600}
.jw-sheet-tab b{font-weight:500;color:var(--jw-dim);font-variant-numeric:tabular-nums}
.jw-sheet-head .jw-input{width:190px;margin-left:auto;margin-bottom:5px}
.jw-sheet-scroll{height:clamp(300px,56vh,640px);overflow:auto;overflow-anchor:none;
  scrollbar-width:thin;scrollbar-color:var(--jw-line-strong) transparent}
.jw-sheet table{border-collapse:separate;border-spacing:0;font-size:12.5px;
  font-variant-numeric:tabular-nums}
/* 行高锁死 26px（与 client.js 的 PREVIEW_ROW_H 一致）：虚拟滚动的留白靠它算。
   padding 2 + line-height 22 = 26，字号再大就撑破——改字号要一起改这两个值。 */
.jw-sheet td,.jw-sheet th{padding:5px 9px;text-align:left;white-space:nowrap;
  overflow:hidden;text-overflow:ellipsis;max-width:260px}
.jw-sheet td{padding:2px 9px;line-height:22px;
  box-shadow:inset 0 -1px 0 var(--jw-line)}
.jw-sheet tbody tr{height:26px}
.jw-sheet tbody tr.jw-sheet-padrow td{box-shadow:none;padding:0;border:0}
.jw-sheet thead th{position:sticky;top:0;z-index:2;background:var(--jw-sunken);
  color:var(--jw-dim);font-size:12px;font-weight:600;
  border-bottom:1px solid var(--jw-line-strong)}
.jw-sheet .jw-rn{position:sticky;left:0;z-index:1;background:var(--jw-surface);
  color:var(--jw-dim);font-size:11px;text-align:right;user-select:none;
  border-right:1px solid var(--jw-line)}
.jw-sheet thead .jw-rn{z-index:3;background:var(--jw-sunken)}
.jw-sheet tbody tr:hover td{background:color-mix(in srgb,var(--jw-brand) 5%,transparent)}
.jw-sheet td.jw-num{text-align:right}
.jw-sheet td.was-copied{background:color-mix(in srgb,var(--jw-good) 16%,transparent)}
.jw-sheet-foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;
  padding:7px 10px;background:var(--jw-sunken);border-top:1px solid var(--jw-line);
  font-size:12px;color:var(--jw-dim)}
.jw-sheet-msg{padding:22px 12px;text-align:center;font-size:12.5px;color:var(--jw-dim)}
.jw-sheet-msg.error{color:var(--jw-bad)}
/* 报告：iframe 铺满卡片宽度，高度跟窗口走；脚注说明"PDF 是归档件" */
.jw-report{margin-top:14px;border:1px solid var(--jw-line);border-radius:12px;
  overflow:hidden;background:var(--jw-surface)}
.jw-report-frame{display:block;width:100%;height:clamp(420px,72vh,980px);
  border:0;background:var(--jw-surface)}
.jw-report-foot{display:flex;align-items:center;gap:10px;padding:7px 10px;
  background:var(--jw-sunken);border-top:1px solid var(--jw-line)}

/* ──  全局基础：焦点环、滚动条、选中态、图标、骨架、入场  ─────────── */
.jw-root ::selection{background:color-mix(in srgb,var(--jw-brand) 18%,transparent)}
/* 焦点环统一：键盘走到哪都看得见（以前只有功能卡有） */
.jw-root :focus-visible{outline:2px solid var(--jw-brand);outline-offset:2px}
.jw-icon{display:block;flex:none}
.jw-icon.spin{animation:jw-spin 1s linear infinite}
@keyframes jw-spin{to{transform:rotate(360deg)}}
/* 滚动条统一成细的、跟着线色走 */
.jw-main,.jw-side,.jw-tablewrap,.jw-sheet-scroll,.jw-log{
  scrollbar-width:thin;scrollbar-color:var(--jw-line-strong) transparent}
/* 入场：只播一次（React 复用 DOM，轮询不会重播），不要用 key 强制重挂载 */
.jw-main>*{animation:jw-rise var(--jw-dur-slow) var(--jw-ease) both}
.jw-main>*:nth-child(2){animation-delay:40ms}
.jw-main>*:nth-child(3){animation-delay:80ms}
.jw-main>*:nth-child(4){animation-delay:120ms}
.jw-main>*:nth-child(5){animation-delay:160ms}
.jw-main>*:nth-child(6){animation-delay:200ms}
@keyframes jw-rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
/* 骨架：连接中不摆一行字，摆三块正在读的形状 */
.jw-skeleton{display:flex;flex-direction:column;gap:var(--jw-s4);
  padding:18px 20px;border:1px solid var(--jw-line);border-radius:var(--jw-r);
  background:var(--jw-surface);box-shadow:var(--jw-shadow)}
.jw-skeleton-line{display:block;height:12px;border-radius:6px;
  background:linear-gradient(90deg,var(--jw-sunken) 25%,
    color-mix(in srgb,var(--jw-ink) 7%,var(--jw-surface)) 37%,var(--jw-sunken) 63%);
  background-size:400% 100%;animation:jw-shimmer 1.4s ease-in-out infinite}
.jw-skeleton-line:nth-child(1){width:38%}
.jw-skeleton-line:nth-child(2){width:64%}
.jw-skeleton-line:nth-child(3){width:52%}
@keyframes jw-shimmer{from{background-position:100% 50%}to{background-position:0 50%}}
/* 系统要求少动就都别动 */
@media (prefers-reduced-motion:reduce){
  .jw-root *,.jw-root *::before,.jw-root *::after{
    animation-duration:.01ms!important;animation-iteration-count:1!important;
    transition-duration:.01ms!important;scroll-behavior:auto!important}
}
/* ──  页头：路径胶囊 + 任务切换器 + 图标按钮  ─────────────────────── */
.jw-head{gap:var(--jw-s3);padding:12px 22px;
  box-shadow:inset 0 1px 0 color-mix(in srgb,var(--jw-ink) 4%,transparent)}
.jw-head::after{content:none}
.jw-path{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:var(--jw-fs-12);color:var(--jw-dim);padding:2px 10px;
  border-radius:var(--jw-r-pill);background:var(--jw-sunken);
  border:1px solid var(--jw-line);max-width:min(34vw,420px);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jw-switcher{position:relative;display:inline-flex;align-items:center}
.jw-switcher>.jw-icon:first-child{position:absolute;left:9px;color:var(--jw-dim);pointer-events:none}
.jw-switcher-caret{position:absolute;right:8px;color:var(--jw-dim);pointer-events:none}
.jw-switcher-select{appearance:none;padding-left:28px;padding-right:26px;min-width:136px}
/* 按钮里 icon + 文字：改成 flex 才不会一个偏上一个偏下 */
.jw-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px}
.jw-btn-hint{margin-left:0}

/* ──  环境卡：三格规格  ─────────────────────────────────────────── */
.jw-env{grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--jw-s4) var(--jw-s5)}
.jw-env-spec{display:flex;flex-direction:column;gap:3px;min-width:0;
  padding:8px 11px;border:1px solid var(--jw-line);border-radius:var(--jw-r-ctl);
  background:var(--jw-sunken)}
.jw-env-spec-label{font-size:var(--jw-fs-11);color:var(--jw-dim);letter-spacing:.04em}
.jw-env-spec-value{display:flex;align-items:center;gap:5px;
  font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:var(--jw-fs-13);color:var(--jw-ink);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@media (max-width:720px){.jw-env{grid-template-columns:minmax(0,1fr)}}

/* ──  功能卡：图标块放大一点、竖条加粗、选中态带环  ─────────────── */
.jw-tile{min-height:76px;padding:12px 12px 12px 16px;gap:var(--jw-s4)}
.jw-tile::before{width:3px;top:12px;bottom:12px}
.jw-tile-icon{width:32px;height:32px;border-radius:10px}
.jw-tile.on{box-shadow:0 0 0 3px var(--jw-brand-soft),var(--jw-shadow)}

/* ──  右栏：标题粘住、任务卡与 run chip 收一收  ─────────────────── */
.jw-side-head{position:sticky;top:0;z-index:1;background:var(--jw-surface)}
.jw-taskrow{padding:10px 10px 10px 14px}
.jw-taskrow.on{box-shadow:var(--jw-shadow)}
.jw-taskrow.on::before{width:3px}
.jw-runchip::before,.jw-runchip.done::before,.jw-runchip.await::before,
.jw-runchip.failed::before{content:none}
.jw-runchip .jw-icon{opacity:.9}
.jw-empty::before{content:none}
.jw-empty-art{color:color-mix(in srgb,var(--jw-brand) 55%,var(--jw-dim));margin-bottom:2px}
/* ──  作业头 / 状态徽标 / 运行进度 / 日志面板  ───────────────────── */
.jw-jobhead{align-items:center;gap:var(--jw-s3)}
.jw-jobid{padding:1px 7px;border-radius:6px;background:var(--jw-sunken);
  border:1px solid var(--jw-line)}
.jw-status{display:inline-flex;align-items:center;gap:5px;font-size:var(--jw-fs-12);
  font-weight:var(--jw-fw-medium);line-height:1.7;padding:1px 9px;
  border-radius:var(--jw-r-pill);border:1px solid var(--jw-line);
  background:var(--jw-sunken);color:var(--jw-dim);white-space:nowrap}
.jw-status.good{color:var(--jw-good);border-color:color-mix(in srgb,var(--jw-good) 35%,transparent);
  background:var(--jw-good-soft)}
.jw-status.warn{color:var(--jw-warn);border-color:color-mix(in srgb,var(--jw-warn) 38%,transparent);
  background:var(--jw-warn-soft)}
.jw-status.bad{color:var(--jw-bad);border-color:color-mix(in srgb,var(--jw-bad) 35%,transparent);
  background:var(--jw-bad-soft)}
.jw-status.brand{color:var(--jw-brand);border-color:var(--jw-brand-line);
  background:var(--jw-brand-soft)}
.jw-progress{margin-top:var(--jw-s5);display:flex;flex-direction:column;gap:var(--jw-s3)}
.jw-progress-bar{height:3px;border-radius:2px;overflow:hidden;
  background:color-mix(in srgb,var(--jw-ink) 6%,transparent)}
.jw-progress-bar::after{content:'';display:block;width:34%;height:100%;border-radius:2px;
  background:linear-gradient(90deg,var(--jw-brand),var(--jw-brand-2));
  animation:jw-slide 1.5s var(--jw-ease) infinite}
@keyframes jw-slide{from{transform:translateX(-100%)}to{transform:translateX(320%)}}
.jw-progress-line{display:flex;align-items:center;gap:7px;font-size:var(--jw-fs-12);
  color:var(--jw-dim)}
.jw-terminal{margin-top:var(--jw-s5);border:1px solid var(--jw-line);
  border-radius:var(--jw-r-row);overflow:hidden;background:var(--jw-sunken)}
.jw-terminal-head{display:flex;align-items:center;gap:6px;padding:6px 10px;
  font-size:var(--jw-fs-12);color:var(--jw-dim);border-bottom:1px solid var(--jw-line)}
.jw-terminal .jw-log{border:0;border-radius:0;background:transparent;max-height:200px}
/* 横幅统一带图标：图标在最左，文字自己换行 */
.jw-banner{display:flex;align-items:flex-start;gap:8px}
.jw-banner>.jw-icon{margin-top:2px}
/* ──  复核表：置信度条、小账页、已改判行  ─────────────────────────── */
/* 列宽交给 colgroup：原来 nth-child 的最小宽度和内容互相顶，窄屏就挤出卡片 */
.jw-table td:nth-child(3),.jw-table td:nth-child(4),.jw-table td:nth-child(6){min-width:0}
.jw-table td:nth-child(4){white-space:normal}
.jw-reason{display:inline-block;font-size:var(--jw-fs-12);line-height:1.55;
  padding:2px 8px;border-radius:8px;color:var(--jw-warn);background:var(--jw-warn-soft);
  border-left:2px solid color-mix(in srgb,var(--jw-warn) 55%,transparent)}
.jw-now{display:flex;flex-direction:column;gap:5px;align-items:flex-start}
.jw-now-conf{display:flex;align-items:center;gap:6px}
.jw-meter{display:inline-block;width:56px;height:4px;border-radius:2px;overflow:hidden;
  flex:none;background:color-mix(in srgb,var(--jw-ink) 9%,transparent)}
.jw-meter-fill{display:block;height:100%;border-radius:2px;background:var(--jw-dim)}
.jw-meter.good .jw-meter-fill{background:var(--jw-good)}
.jw-meter.warn .jw-meter-fill{background:var(--jw-warn)}
.jw-meter.bad .jw-meter-fill{background:var(--jw-bad)}
.jw-tabnum{font-variant-numeric:tabular-nums}
.jw-ledger{display:flex;flex-direction:column;gap:2px}
.jw-ledger-row{display:grid;grid-template-columns:minmax(0,1fr) auto auto;
  gap:8px;align-items:baseline;font-size:var(--jw-fs-12);line-height:1.6}
.jw-ledger-subject{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jw-ledger-side{font-size:var(--jw-fs-11);padding:0 5px;border-radius:5px;
  background:var(--jw-sunken);color:var(--jw-dim)}
.jw-ledger-side.debit{color:var(--jw-ink)}
.jw-ledger-amount{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.jw-ledger-note{margin-left:4px;color:var(--jw-dim);font-size:var(--jw-fs-11)}
.jw-ledger-raw{display:block;white-space:pre-wrap;color:var(--jw-dim)}
/* 改过判的行整行标出来，扫一眼就知道哪几条已经动过手 */
.jw-row-touched>td{background:color-mix(in srgb,var(--jw-brand) 5%,transparent)}
.jw-row-touched>td:first-child{box-shadow:inset 2px 0 0 var(--jw-brand)}
.jw-table tbody tr.jw-row-touched:hover>td{background:color-mix(in srgb,var(--jw-brand) 9%,transparent)}
.jw-search{position:relative;display:inline-flex;align-items:center}
.jw-search>.jw-icon{position:absolute;left:9px;color:var(--jw-dim);pointer-events:none}
.jw-search-input{padding-left:28px;width:180px}
/* ──  结果页：产物头、表格预览、报告框  ───────────────────────────── */
.jw-sheet-head .jw-search{margin-left:auto;margin-bottom:5px}
.jw-sheet-head .jw-search-input{width:190px}
/* 斑马纹按行号奇偶给（虚拟滚动只渲一屏，nth-child 数不准） */
.jw-sheet tbody tr.jw-sheet-odd td{background:color-mix(in srgb,var(--jw-ink) 2%,transparent)}
.jw-sheet tbody tr:hover td{background:color-mix(in srgb,var(--jw-brand) 5%,transparent)}
/* 表头与行号列吸住时给一点阴影，滚起来才分得清哪是表头 */
.jw-sheet thead th{box-shadow:0 1px 0 var(--jw-line-strong),
  0 8px 14px -12px color-mix(in srgb,var(--jw-ink) 34%,transparent)}
.jw-sheet .jw-rn{box-shadow:inset 0 -1px 0 var(--jw-line),
  3px 0 8px -6px color-mix(in srgb,var(--jw-ink) 28%,transparent)}
.jw-sheet thead .jw-rn{box-shadow:0 1px 0 var(--jw-line-strong),
  3px 0 8px -6px color-mix(in srgb,var(--jw-ink) 28%,transparent)}
/* 复制过的格子闪一下，比一直挂着底色更像"刚点过" */
.jw-sheet td.was-copied{animation:jw-flash 600ms var(--jw-ease)}
@keyframes jw-flash{from{background:color-mix(in srgb,var(--jw-good) 34%,transparent)}
  to{background:color-mix(in srgb,var(--jw-good) 14%,transparent)}}
.jw-report{border-radius:var(--jw-r-row);box-shadow:var(--jw-shadow)}
.jw-report-head{display:flex;align-items:center;gap:7px;padding:7px 10px;
  background:var(--jw-sunken);border-bottom:1px solid var(--jw-line);
  font-size:var(--jw-fs-12);color:var(--jw-dim)}
.jw-report-name{color:var(--jw-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jw-report-foot{justify-content:flex-end}
/* ──  新建工作区：资料卡片、拖拽上传、未使用列  ───────────────────── */
.jw-domcard.off .jw-domcard-head>.jw-icon{color:var(--jw-dim)}
/* 上传区压成一条：图标块 + 两行字。原来竖着摆三行，框里空得能跑马 */
.jw-drop{display:flex;align-items:center;gap:14px;text-align:left}
.jw-drop-mark{width:38px;height:38px;flex:none;border-radius:12px;display:flex;
  align-items:center;justify-content:center;background:var(--jw-surface);
  border:1px solid var(--jw-line);color:var(--jw-dim);
  transition:color var(--jw-dur) var(--jw-ease),border-color var(--jw-dur) var(--jw-ease)}
.jw-drop-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.jw-drop-title{font-size:13.5px;font-weight:600;color:var(--jw-ink)}
.jw-drop:hover .jw-drop-mark,.jw-drop.drag .jw-drop-mark{color:var(--jw-brand);
  border-color:color-mix(in srgb,var(--jw-brand) 40%,var(--jw-line))}
.jw-drop.drag{border-color:var(--jw-brand);background:var(--jw-brand-soft)}
/* 样例值等宽 + 截断：长摘要不该把选择器挤走 */
.jw-map>.jw-muted.jw-small{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:var(--jw-fs-12);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.jw-unused{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.jw-unused-hint{flex-basis:100%;color:var(--jw-dim)}

/* ──  色彩重音：品牌徽标、背景晕染、状态色上结构  ─────────────────── */
/* 页头：徽标 + 一条带品牌味的底线 */
.jw-head-brand{display:flex;align-items:center;gap:11px;min-width:0}
.jw-title::before{content:none}
.jw-mark{width:26px;height:26px;flex:none;border-radius:8px;display:flex;
  align-items:center;justify-content:center;color:#fff;
  background:linear-gradient(135deg,var(--jw-brand),var(--jw-brand-2));
  box-shadow:0 2px 10px -4px color-mix(in srgb,var(--jw-brand) 75%,transparent)}
.jw-head{border-bottom-color:color-mix(in srgb,var(--jw-brand) 16%,var(--jw-line))}
/* 背景：极淡的品牌晕染，卡片才浮得出来（原来是白底白卡） */
.jw-split{background:
  radial-gradient(1100px 380px at 12% -8%,color-mix(in srgb,var(--jw-brand) 8%,transparent),transparent 62%),
  radial-gradient(900px 320px at 100% 0%,color-mix(in srgb,var(--jw-brand-2) 6%,transparent),transparent 60%),
  var(--jw-sunken)}
/* 环境卡是首页唯一「配一次就不动」的东西：给它品牌淡底，当主卡 */
.jw-env{background:
  linear-gradient(120deg,color-mix(in srgb,var(--jw-brand) 7%,transparent),transparent 58%),
  var(--jw-surface);
  border-color:color-mix(in srgb,var(--jw-brand) 20%,var(--jw-line))}
.jw-env::before{width:3px;opacity:.9}
/* 功能卡：图标块底色加一档，hover 时整卡带一点 tone */
.jw-tile-icon{background:color-mix(in srgb,var(--jw-tone) 16%,transparent);
  border-color:color-mix(in srgb,var(--jw-tone) 30%,transparent)}
.jw-tile:hover{background:color-mix(in srgb,var(--jw-tone) 4%,var(--jw-surface))}
.jw-tile:hover .jw-tile-icon{background:color-mix(in srgb,var(--jw-tone) 22%,transparent)}
/* 状态色上结构：节点实心、当前任务底色更明显、已改判行更显眼 */
.jw-stepitem.done .jw-stepnode{background:var(--jw-good);border-color:var(--jw-good);
  color:var(--dsw-alias-bg-base)}
.jw-stepitem.awaiting .jw-stepnode{background:var(--jw-warn);border-color:var(--jw-warn);
  color:var(--dsw-alias-bg-base)}
.jw-stepitem.failed .jw-stepnode{background:var(--jw-bad);border-color:var(--jw-bad);
  color:var(--dsw-alias-bg-base)}
.jw-stepitem.done .jw-stepconn{background:color-mix(in srgb,var(--jw-good) 55%,transparent)}
.jw-taskrow.on{background:color-mix(in srgb,var(--jw-brand) 8%,var(--jw-surface));
  border-color:var(--jw-brand-line)}
.jw-row-touched>td{background:color-mix(in srgb,var(--jw-brand) 8%,transparent)}
.jw-btn-primary{box-shadow:0 1px 2px color-mix(in srgb,var(--jw-brand) 30%,transparent),
  0 12px 22px -14px color-mix(in srgb,var(--jw-brand) 80%,transparent)}
/* ──  氛围层：渐变晕染、玻璃质感、带色阴影  ───────────────────────── */
/* 背景：一道自上而下的光。角落各抹一团会像污渍，一个方向才像光 */
.jw-split{background:
  linear-gradient(180deg,color-mix(in srgb,var(--jw-brand) 7%,transparent) 0%,
    color-mix(in srgb,var(--jw-brand) 2.5%,transparent) 34%,transparent 58%),
  var(--jw-sunken)}
/* 页头：一条从左往右淡出的品牌带，标题放大一号 */
.jw-head{background:
  linear-gradient(90deg,color-mix(in srgb,var(--jw-brand) 11%,transparent),transparent 44%),
  var(--dsw-alias-bg-base);
  border-bottom-color:color-mix(in srgb,var(--jw-brand) 24%,var(--jw-line))}
.jw-title{font-size:var(--jw-fs-22);font-weight:var(--jw-fw-display)}
.jw-mark{width:30px;height:30px;border-radius:9px;
  box-shadow:0 2px 12px -3px color-mix(in srgb,var(--jw-brand) 85%,transparent)}
/* 卡片：半透明 + 顶部一线高光 + 带品牌味的阴影；支持才上毛玻璃 */
.jw-card,.jw-side-card{
  background:
    linear-gradient(180deg,color-mix(in srgb,var(--jw-ink) 2.5%,transparent),transparent 38%),
    color-mix(in srgb,var(--jw-surface) 92%,transparent);
  border-color:color-mix(in srgb,var(--jw-ink) 10%,transparent);
  box-shadow:0 1px 2px color-mix(in srgb,var(--jw-ink) 4%,transparent),
    0 14px 30px -20px color-mix(in srgb,var(--jw-brand) 45%,transparent)}
@supports ((backdrop-filter:blur(2px)) or (-webkit-backdrop-filter:blur(2px))){
  .jw-card,.jw-side-card{
    -webkit-backdrop-filter:blur(10px) saturate(1.15);
    backdrop-filter:blur(10px) saturate(1.15)}
}
/* 功能卡：图标块渐变、竖条渐变、hover 抬得更高并带自己那个色的光 */
.jw-tile{border-color:color-mix(in srgb,var(--jw-tone) 18%,var(--jw-line))}
.jw-tile-icon{background:linear-gradient(135deg,
  color-mix(in srgb,var(--jw-tone) 24%,transparent),
  color-mix(in srgb,var(--jw-tone) 9%,transparent));
  border-color:color-mix(in srgb,var(--jw-tone) 34%,transparent)}
.jw-tile::before{background:linear-gradient(180deg,var(--jw-tone),
  color-mix(in srgb,var(--jw-tone) 18%,transparent))}
.jw-tile:hover{transform:translateY(-3px);
  border-color:color-mix(in srgb,var(--jw-tone) 48%,var(--jw-line));
  box-shadow:0 2px 6px color-mix(in srgb,var(--jw-ink) 5%,transparent),
    0 18px 34px -22px color-mix(in srgb,var(--jw-tone) 75%,transparent)}
.jw-tile:hover .jw-tile-icon{background:linear-gradient(135deg,
  color-mix(in srgb,var(--jw-tone) 34%,transparent),
  color-mix(in srgb,var(--jw-tone) 14%,transparent))}
/* 主按钮：斜向渐变 + 更实的光 */
.jw-btn-primary{background:linear-gradient(135deg,
  color-mix(in srgb,var(--jw-brand) 86%,#fff 14%),var(--jw-brand));
  box-shadow:0 1px 2px color-mix(in srgb,var(--jw-brand) 35%,transparent),
    0 14px 26px -14px color-mix(in srgb,var(--jw-brand) 88%,transparent)}
.jw-btn-primary:hover:enabled{background:linear-gradient(135deg,
  color-mix(in srgb,var(--jw-brand) 78%,#fff 22%),
  color-mix(in srgb,var(--jw-brand) 94%,var(--jw-ink) 6%))}
/* 步骤条：已完成的连接线走渐变 */
.jw-stepitem.done .jw-stepconn{background:linear-gradient(90deg,var(--jw-good),
  color-mix(in srgb,var(--jw-good) 28%,transparent))}
/* 当前任务：品牌淡底 + 带品牌味的阴影 */
.jw-taskrow.on{background:
  linear-gradient(120deg,color-mix(in srgb,var(--jw-brand) 13%,transparent),transparent 62%),
  var(--jw-surface);
  box-shadow:0 10px 24px -20px color-mix(in srgb,var(--jw-brand) 85%,transparent)}
/* 置信度条：填充走渐变 */
.jw-meter.good .jw-meter-fill{background:linear-gradient(90deg,
  color-mix(in srgb,var(--jw-good) 50%,transparent),var(--jw-good))}
.jw-meter.warn .jw-meter-fill{background:linear-gradient(90deg,
  color-mix(in srgb,var(--jw-warn) 50%,transparent),var(--jw-warn))}
.jw-meter.bad .jw-meter-fill{background:linear-gradient(90deg,
  color-mix(in srgb,var(--jw-bad) 50%,transparent),var(--jw-bad))}
/* 环境卡：主卡再实一点 */
.jw-env{background:
  linear-gradient(90deg,color-mix(in srgb,var(--jw-brand) 9%,transparent),transparent 46%),
  color-mix(in srgb,var(--jw-surface) 92%,transparent);
  border-color:color-mix(in srgb,var(--jw-brand) 26%,var(--jw-line))}
/* 环境就绪之后收成一条状态条：首页首屏要让给「资料」 */
.jw-env.jw-env-compact{padding:11px 16px}
.jw-env.jw-env-compact>header{margin-bottom:0}
.jw-env-sum{font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:12.5px;color:var(--jw-dim);white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis;min-width:0}

/* ── 定制实验：与固定资料/功能卡片分开的一套冷色实验台 ── */
.jw-lab{overflow:auto;background:
  radial-gradient(1100px 380px at 8% -8%,color-mix(in srgb,#6366f1 11%,transparent),transparent 68%),
  var(--dsw-alias-bg-base)}
.jw-lab-head{background:color-mix(in srgb,var(--dsw-alias-bg-base) 90%,transparent);
  backdrop-filter:blur(12px);position:sticky;top:0;z-index:4}
.jw-lab-badge{display:inline-flex;align-items:center;gap:5px;font-size:11px;font-weight:650;
  letter-spacing:.06em;text-transform:uppercase;border-radius:999px;padding:3px 9px;
  color:color-mix(in srgb,#4338ca 80%,var(--jw-ink));background:color-mix(in srgb,#6366f1 11%,transparent);
  border:1px solid color-mix(in srgb,#6366f1 24%,var(--jw-line))}
.jw-mode-nav{display:inline-flex;padding:3px;gap:2px;border-radius:11px;background:var(--jw-sunken);
  border:1px solid var(--jw-line);flex-wrap:wrap}
.jw-mode-btn{font:inherit;font-size:12.5px;border:0;background:transparent;color:var(--jw-dim);
  padding:6px 11px;border-radius:8px;cursor:pointer;display:inline-flex;align-items:center;gap:5px}
.jw-mode-btn:hover{color:var(--jw-ink)}
.jw-mode-btn.on{background:var(--jw-surface);color:var(--jw-ink);font-weight:600;box-shadow:var(--jw-shadow)}
.jw-mode-btn.lab.on{color:color-mix(in srgb,#4338ca 85%,var(--jw-ink))}
.jw-lab-wrap{width:100%;max-width:1360px;margin:0 auto;padding:24px 26px 54px;box-sizing:border-box}
.jw-lab-hero{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(280px,.65fr);gap:24px;
  padding:30px 32px;border-radius:20px;border:1px solid color-mix(in srgb,#6366f1 20%,var(--jw-line));
  background:linear-gradient(125deg,color-mix(in srgb,#6366f1 11%,var(--jw-surface)),var(--jw-surface) 58%);
  box-shadow:var(--jw-lift);margin-bottom:22px}
.jw-lab-hero h1{margin:8px 0 9px;font-size:28px;line-height:1.28;letter-spacing:-.025em;font-weight:680}
.jw-lab-hero p{margin:0;color:var(--jw-dim);font-size:13.5px;max-width:650px;line-height:1.8}
.jw-lab-route{display:grid;gap:9px;align-content:center}
.jw-lab-route-item{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:11px;
  background:color-mix(in srgb,var(--jw-surface) 75%,transparent);border:1px solid var(--jw-line);font-size:12.5px}
.jw-lab-route-num{width:22px;height:22px;border-radius:7px;display:inline-flex;align-items:center;justify-content:center;
  font:12px var(--ds-font-family-code,ui-monospace,monospace);font-weight:700;color:#4338ca;
  background:color-mix(in srgb,#6366f1 14%,transparent);flex:none}
.jw-lab-section{margin:24px 0 10px;display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.jw-lab-section h3{margin:0;font-size:15px;font-weight:640;letter-spacing:-.01em}
.jw-lab-section .jw-count{margin-left:2px}
.jw-lab-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(295px,1fr));gap:13px}
.jw-lab-card{position:relative;text-align:left;background:var(--jw-surface);border:1px solid var(--jw-line);
  border-radius:15px;padding:17px 18px;box-shadow:var(--jw-shadow);transition:.16s ease}
button.jw-lab-card{font:inherit;color:inherit;cursor:pointer;display:flex;flex-direction:column;gap:8px;min-height:142px}
button.jw-lab-card:hover{transform:translateY(-1px);border-color:color-mix(in srgb,#6366f1 36%,var(--jw-line));box-shadow:var(--jw-lift)}
.jw-lab-card h3{margin:0;font-size:15px;line-height:1.4;font-weight:640}
.jw-lab-card p{margin:0;color:var(--jw-dim);font-size:12.5px;line-height:1.65;
  display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.jw-lab-card-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:auto;padding-top:4px;
  font-size:11.5px;color:var(--jw-dim)}
.jw-lab-panel{background:var(--jw-surface);border:1px solid var(--jw-line);border-radius:16px;padding:20px 22px;
  box-shadow:var(--jw-shadow);margin-bottom:15px}
.jw-lab-panel>header{display:flex;align-items:flex-start;gap:10px;margin-bottom:12px;flex-wrap:wrap}
.jw-lab-panel h3{margin:0;font-size:15.5px;font-weight:640}
.jw-lab-panel .jw-lab-kicker{font-size:11px;letter-spacing:.09em;text-transform:uppercase;color:var(--jw-dim);margin-bottom:3px}
.jw-lab-goal{font-size:14px;line-height:1.8;white-space:pre-wrap;margin:0}
.jw-lab-empty{padding:20px;text-align:center;border:1px dashed var(--jw-line-strong);border-radius:13px;
  color:var(--jw-dim);font-size:12.5px;line-height:1.8;background:var(--jw-sunken)}
.jw-lab-path{font:11.5px/1.6 var(--ds-font-family-code,ui-monospace,monospace);color:var(--jw-dim);
  word-break:break-all;background:var(--jw-sunken);padding:7px 9px;border-radius:8px}
.jw-lab-source{display:flex;gap:9px;align-items:flex-start;padding:9px 0;border-bottom:1px solid var(--jw-line)}
.jw-lab-source:last-child{border-bottom:0}
.jw-lab-source-icon{width:27px;height:27px;border-radius:8px;background:var(--jw-sunken);display:inline-flex;
  align-items:center;justify-content:center;flex:none;color:var(--jw-dim)}
.jw-lab-source-name{font-size:13px;font-weight:560;word-break:break-all}
.jw-lab-source-meta{font-size:11px;color:var(--jw-dim);margin-top:2px;word-break:break-all}
.jw-lab-drop{padding:12px 14px;border:1px dashed color-mix(in srgb,#6366f1 35%,var(--jw-line));border-radius:11px;
  background:color-mix(in srgb,#6366f1 4%,transparent);font-size:12.5px;color:var(--jw-dim);line-height:1.7}
.jw-lab-critical{padding:8px 0;border-top:1px solid var(--jw-line)}
.jw-lab-critical:first-of-type{margin-top:9px}
.jw-lab-status{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:3px 9px;
  font-size:11.5px;font-weight:600;white-space:nowrap;background:var(--jw-sunken);color:var(--jw-dim)}
.jw-lab-status.good{color:var(--jw-good);background:var(--jw-good-soft)}
.jw-lab-status.warn{color:var(--jw-warn);background:var(--jw-warn-soft)}
.jw-lab-status.bad{color:var(--jw-bad);background:var(--jw-bad-soft)}
.jw-lab-status.brand{color:color-mix(in srgb,#4338ca 85%,var(--jw-ink));background:color-mix(in srgb,#6366f1 11%,transparent)}
.jw-lab-crit{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 14px;padding:10px 0;border-top:1px solid var(--jw-line)}
.jw-lab-crit:first-child{border-top:0;padding-top:0}
.jw-lab-crit-id{font:11.5px var(--ds-font-family-code,ui-monospace,monospace);font-weight:650;color:var(--jw-dim)}
.jw-lab-crit-statement{font-size:13px;line-height:1.65}
.jw-lab-crit-detail{grid-column:1/-1;color:var(--jw-dim);font-size:12px;line-height:1.65}
.jw-lab-samples{grid-column:1/-1;margin:2px 0 0;padding:7px 10px;background:var(--jw-bad-soft);border-radius:8px;
  color:var(--jw-bad);font:11.5px/1.65 var(--ds-font-family-code,ui-monospace,monospace);white-space:pre-wrap;word-break:break-word}
.jw-lab-tag{display:inline-flex;border-radius:6px;padding:1px 6px;font-size:11px;background:var(--jw-sunken);color:var(--jw-dim);margin-left:5px}
.jw-lab-sub{margin-bottom:12px}
.jw-lab-sub:last-child{margin-bottom:0}
.jw-lab-subhead{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
.jw-lab-subhead strong{font-size:14px}
.jw-lab-lesson{padding:12px 14px;border:1px solid var(--jw-line);border-radius:12px;background:var(--jw-surface)}
.jw-lab-lesson+.jw-lab-lesson{margin-top:8px}
.jw-lab-lesson p{margin:4px 0 0;font-size:12.5px;line-height:1.7;color:var(--jw-dim)}
.jw-lab-inline{display:inline-flex;gap:8px;align-items:center;flex-wrap:wrap}
@media(max-width:780px){.jw-lab-hero{grid-template-columns:1fr;padding:23px 20px}.jw-lab-hero h1{font-size:23px}
  .jw-lab-wrap{padding:16px 13px 42px}.jw-lab-panel{padding:16px}.jw-lab-crit{grid-template-columns:1fr}}
/* ── 定制实验：阶段条、下一步、结论卡、版本切换 ─────────────────────── */
/* 有实验之后引导收成一条：它每屏都占三分之一，说的还是同一件事 */
.jw-lab-strip{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 14px;
  border-radius:12px;border:1px solid color-mix(in srgb,#6366f1 20%,var(--jw-line));
  background:color-mix(in srgb,#6366f1 5%,var(--jw-surface));margin-bottom:18px}
.jw-lab-strip-text{font-size:12.5px;color:var(--jw-dim);line-height:1.6}
.jw-lab-hero-note{grid-column:1/-1;margin-top:2px;padding:10px 12px;border-radius:11px;
  border:1px dashed color-mix(in srgb,#6366f1 32%,var(--jw-line));
  background:color-mix(in srgb,#6366f1 4%,transparent);font-size:12.5px;color:var(--jw-dim);line-height:1.7}
.jw-lab-filters{display:inline-flex;gap:6px;flex-wrap:wrap}
.jw-lab-filter{display:inline-flex;align-items:center;gap:5px;font:inherit;font-size:12.5px;
  padding:4px 10px;border-radius:999px;border:1px solid var(--jw-line);background:var(--jw-surface);
  color:var(--jw-dim);cursor:pointer;
  transition:border-color .2s var(--jw-ease),color .2s var(--jw-ease),background .2s var(--jw-ease)}
.jw-lab-filter:hover{color:var(--jw-ink);border-color:var(--jw-line-strong)}
.jw-lab-filter.on{color:color-mix(in srgb,#4338ca 85%,var(--jw-ink));font-weight:600;
  border-color:color-mix(in srgb,#6366f1 38%,var(--jw-line));
  background:color-mix(in srgb,#6366f1 10%,transparent)}
.jw-lab-filter-n{font-size:11px;opacity:.75;font-variant-numeric:tabular-nums}
.jw-lab-card-top{display:flex;align-items:center;gap:8px}
/* 该人判断的卡片整张提一层：按时间排的卡片里，它不该和别的长得一样 */
.jw-lab-card.mine{border-color:color-mix(in srgb,#6366f1 34%,var(--jw-line));
  background:linear-gradient(180deg,color-mix(in srgb,#6366f1 7%,var(--jw-surface)),var(--jw-surface) 48%)}
/* 阶段条：五个节点，done / current / bad / todo；mini 只画点，给列表卡片用 */
.jw-lab-rail{list-style:none;display:flex;align-items:center;margin:12px 0 0;padding:0}
.jw-lab-rail-node{display:flex;align-items:center;gap:6px;flex:1;min-width:0}
.jw-lab-rail-node::after{content:'';flex:1;height:1px;margin:0 8px;background:var(--jw-line-strong)}
.jw-lab-rail-node:last-child::after{display:none}
.jw-lab-rail-node.done::after{background:color-mix(in srgb,var(--jw-good) 35%,transparent)}
.jw-lab-rail-dot{width:20px;height:20px;flex:none;border-radius:50%;display:inline-flex;align-items:center;
  justify-content:center;border:1.5px solid var(--jw-line-strong);background:var(--jw-surface);color:var(--jw-dim)}
.jw-lab-rail-node.done .jw-lab-rail-dot{border-color:color-mix(in srgb,var(--jw-good) 45%,transparent);
  background:var(--jw-good-soft);color:var(--jw-good)}
.jw-lab-rail-node.bad .jw-lab-rail-dot{border-color:color-mix(in srgb,var(--jw-bad) 45%,transparent);
  background:var(--jw-bad-soft);color:var(--jw-bad)}
.jw-lab-rail-node.current .jw-lab-rail-dot{border-color:color-mix(in srgb,#6366f1 55%,transparent);
  background:color-mix(in srgb,#6366f1 12%,transparent);color:color-mix(in srgb,#4338ca 85%,var(--jw-ink))}
.jw-lab-rail-label{font-size:12px;color:var(--jw-dim);white-space:nowrap}
.jw-lab-rail-node.current .jw-lab-rail-label{color:var(--jw-ink);font-weight:600}
.jw-lab-rail-node.bad .jw-lab-rail-label{color:var(--jw-bad)}
.jw-lab-rail.mini{margin:0}
.jw-lab-rail.mini .jw-lab-rail-label{display:none}
.jw-lab-rail.mini .jw-lab-rail-node{flex:0 0 auto}
.jw-lab-rail.mini .jw-lab-rail-node::after{width:9px;flex:none;margin:0 3px}
.jw-lab-rail.mini .jw-lab-rail-dot{width:15px;height:15px;border-width:1.2px}
/* 接下来该谁做什么：整个页面的主线索，别让人自己从状态词里猜 */
.jw-lab-next{display:flex;align-items:flex-start;gap:8px;margin-top:12px;padding:9px 11px;
  border-radius:10px;font-size:12.5px;line-height:1.6;background:var(--jw-sunken);
  border:1px solid var(--jw-line);color:var(--jw-dim)}
.jw-lab-next-who{flex:none;font-size:11px;font-weight:650;padding:1px 7px;border-radius:999px;
  background:var(--jw-surface);border:1px solid var(--jw-line-strong);color:var(--jw-dim)}
.jw-lab-next.you{background:color-mix(in srgb,#6366f1 8%,var(--jw-surface));color:var(--jw-ink);
  border-color:color-mix(in srgb,#6366f1 28%,var(--jw-line))}
.jw-lab-next.you .jw-lab-next-who{color:color-mix(in srgb,#4338ca 85%,var(--jw-ink));
  border-color:color-mix(in srgb,#6366f1 40%,transparent);background:color-mix(in srgb,#6366f1 12%,transparent)}
.jw-lab-next.platform{background:var(--jw-bad-soft);border-color:color-mix(in srgb,var(--jw-bad) 28%,var(--jw-line))}
.jw-lab-next.platform .jw-lab-next-who{color:var(--jw-bad);border-color:color-mix(in srgb,var(--jw-bad) 40%,transparent)}
.jw-lab-card .jw-lab-next{margin-top:2px;padding:7px 9px;font-size:12px}
/* 结论卡：状态、走到哪一步、该谁做、这一版的交付件都在第一屏 */
.jw-lab-verdict{border-color:color-mix(in srgb,#6366f1 24%,var(--jw-line))}
.jw-lab-name{margin:3px 0 8px;font-size:20px;line-height:1.35;font-weight:660;letter-spacing:-.01em}
.jw-lab-goal.clamp{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.jw-lab-meta{display:flex;flex-wrap:wrap;gap:5px;margin-top:11px}
.jw-lab-meta .jw-lab-tag{margin-left:0}
.jw-lab-deliver{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:12px;
  padding-top:12px;border-top:1px solid var(--jw-line)}
.jw-lab-deliver-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.jw-lab-deliver-text strong{font-size:13px;font-weight:650}
.jw-lab-issues{border-color:color-mix(in srgb,var(--jw-bad) 28%,var(--jw-line))}
/* 版本切换：默认看最新一版，旧版也能翻——每版各摊一遍准则会把页面撑爆 */
.jw-lab-vers{display:inline-flex;gap:4px;flex-wrap:wrap}
.jw-lab-ver{display:inline-flex;align-items:center;gap:5px;font:inherit;font-size:12px;
  padding:3px 9px;border-radius:999px;border:1px solid var(--jw-line);background:var(--jw-sunken);
  color:var(--jw-dim);cursor:pointer}
.jw-lab-ver:hover{color:var(--jw-ink)}
.jw-lab-ver.on{background:var(--jw-surface);color:var(--jw-ink);font-weight:600;
  border-color:color-mix(in srgb,#6366f1 40%,var(--jw-line));box-shadow:var(--jw-shadow)}
.jw-lab-ver-dot{width:6px;height:6px;border-radius:50%;background:var(--jw-line-strong)}
.jw-lab-ver-dot.good{background:var(--jw-good)}
.jw-lab-ver-dot.warn{background:var(--jw-warn)}
.jw-lab-ver-dot.bad{background:var(--jw-bad)}
.jw-lab-ver-dot.brand{background:#6366f1}
.jw-lab-counts{display:flex;flex-wrap:wrap;gap:4px 12px;margin:2px 0 6px;font-size:12px;color:var(--jw-dim)}
.jw-lab-counts .good{color:var(--jw-good)}
.jw-lab-counts .bad{color:var(--jw-bad);font-weight:600}
.jw-lab-counts .warn{color:var(--jw-warn)}
.jw-lab-counts .brand{color:color-mix(in srgb,#4338ca 85%,var(--jw-ink));font-weight:600}
.jw-lab-crit.review{background:color-mix(in srgb,#6366f1 5%,transparent);
  border-radius:10px;padding-left:10px;padding-right:10px}
.jw-lab-crit-you{grid-column:1/-1;font-size:12px;line-height:1.6;
  color:color-mix(in srgb,#4338ca 80%,var(--jw-ink))}
.jw-lab-tech{margin-top:10px}
.jw-lab-tech-body{display:flex;flex-direction:column;gap:6px;margin-top:8px}
/* 删除放最后：默认只摆一个按钮，真要删再展开说清楚删掉什么 */
.jw-lab-danger{display:flex;justify-content:flex-end;margin-top:4px}
.jw-lab-danger-box{display:flex;align-items:center;gap:10px;flex-wrap:wrap;width:100%;
  padding:12px 14px;border-radius:12px;border:1px solid color-mix(in srgb,var(--jw-bad) 30%,var(--jw-line));
  background:color-mix(in srgb,var(--jw-bad) 5%,var(--jw-surface))}
.jw-lab-danger-text{display:flex;flex-direction:column;gap:2px;flex:1;min-width:200px;line-height:1.6}
/* ── 功能资产库：从一次做成到下一次可复用；编辑/确认/版本都是可见的人工动作 ── */
.jw-assets-stats{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-bottom:15px}
.jw-assets-layout{display:grid;grid-template-columns:minmax(260px,330px) minmax(0,1fr);gap:16px;align-items:start}
.jw-asset-list{display:flex;flex-direction:column;gap:9px;max-height:calc(100vh - 150px);overflow:auto;padding:2px 3px 8px 1px}
.jw-asset-card{font:inherit;color:inherit;text-align:left;width:100%;padding:14px 15px;border-radius:14px;
  background:var(--jw-surface);border:1px solid var(--jw-line);cursor:pointer;box-shadow:var(--jw-shadow);
  display:flex;flex-direction:column;gap:7px;transition:.15s ease}
.jw-asset-card:hover{border-color:color-mix(in srgb,#6366f1 35%,var(--jw-line));transform:translateY(-1px)}
.jw-asset-card.on{border-color:color-mix(in srgb,#6366f1 50%,var(--jw-line));
  background:linear-gradient(145deg,color-mix(in srgb,#6366f1 8%,var(--jw-surface)),var(--jw-surface) 70%)}
.jw-asset-card h3{margin:0;font-size:14.5px;line-height:1.45;font-weight:650}
.jw-asset-card p{margin:0;color:var(--jw-dim);font-size:12px;line-height:1.65;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.jw-asset-card-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--jw-dim)}
.jw-asset-status{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:3px 8px;
  font-size:11px;font-weight:650;white-space:nowrap;background:var(--jw-sunken);color:var(--jw-dim)}
.jw-asset-status.draft{color:#8a5a00;background:color-mix(in srgb,#f59e0b 15%,var(--jw-surface))}
.jw-asset-status.confirmed{color:var(--jw-good);background:var(--jw-good-soft)}
.jw-asset-status.active{color:var(--jw-good);background:var(--jw-good-soft)}
.jw-asset-status.reconfirm{color:#8a5a00;background:color-mix(in srgb,#f59e0b 13%,var(--jw-surface))}
.jw-asset-status.archived{color:var(--jw-dim);background:var(--jw-sunken)}
.jw-asset-detail{min-width:0}
.jw-asset-actions{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin:12px 0 4px}
.jw-asset-versions{display:flex;gap:5px;flex-wrap:wrap;margin-top:8px}
.jw-asset-ver{font:inherit;font-size:11.5px;padding:4px 9px;border-radius:999px;border:1px solid var(--jw-line);
  background:var(--jw-sunken);color:var(--jw-dim);cursor:pointer;display:inline-flex;align-items:center;gap:5px}
.jw-asset-ver.on{background:var(--jw-surface);color:var(--jw-ink);font-weight:650;
  border-color:color-mix(in srgb,#6366f1 42%,var(--jw-line));box-shadow:var(--jw-shadow)}
.jw-asset-block+.jw-asset-block{margin-top:19px;padding-top:17px;border-top:1px solid var(--jw-line)}
.jw-asset-kicker{font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--jw-dim);margin-bottom:4px}
.jw-asset-block h4{margin:0 0 8px;font-size:14px;font-weight:650}
.jw-asset-text{white-space:pre-wrap;word-break:break-word;font-size:13px;line-height:1.82;color:var(--jw-ink)}
.jw-asset-muted{color:var(--jw-dim);font-size:12px;line-height:1.7}
.jw-asset-spec{display:grid;gap:11px}
.jw-asset-tablecard{border:1px solid var(--jw-line);border-radius:12px;overflow:hidden;background:var(--jw-sunken)}
.jw-asset-tablecard-head{padding:10px 12px;background:var(--jw-surface);border-bottom:1px solid var(--jw-line)}
.jw-asset-tablecard-head strong{font-size:13px}
.jw-asset-tablecard-head .jw-asset-muted{margin-top:2px}
.jw-asset-cols{width:100%;border-collapse:collapse;font-size:12px}
.jw-asset-cols th,.jw-asset-cols td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--jw-line);vertical-align:top}
.jw-asset-cols th{font-weight:600;color:var(--jw-dim);background:var(--jw-surface)}
.jw-asset-cols tr:last-child td{border-bottom:0}
.jw-asset-code{font:11px var(--ds-font-family-code,ui-monospace,monospace);color:var(--jw-dim)}
.jw-asset-form{display:grid;gap:15px}
.jw-asset-grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.jw-asset-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.jw-asset-field>span{font-size:12px;font-weight:650;color:var(--jw-ink)}
.jw-asset-field small{font-size:11px;color:var(--jw-dim);line-height:1.55}
.jw-asset-input{font:inherit;font-size:13px;line-height:1.65;color:var(--jw-ink);background:var(--jw-surface);
  border:1px solid var(--jw-line-strong);border-radius:9px;padding:8px 10px;box-sizing:border-box;width:100%}
.jw-asset-input:focus{outline:2px solid color-mix(in srgb,#6366f1 35%,transparent);outline-offset:1px;
  border-color:color-mix(in srgb,#6366f1 55%,var(--jw-line))}
textarea.jw-asset-input{resize:vertical;min-height:86px;font-family:inherit}
textarea.jw-asset-code-input{font:12px/1.65 var(--ds-font-family-code,ui-monospace,monospace);min-height:190px;white-space:pre;overflow:auto}
.jw-asset-form-foot{display:flex;gap:8px;align-items:center;flex-wrap:wrap;position:sticky;bottom:0;
  padding:11px 0 3px;background:linear-gradient(transparent,var(--jw-surface) 28%)}
.jw-asset-provenance{font:11.5px/1.7 var(--ds-font-family-code,ui-monospace,monospace);color:var(--jw-dim);
  padding:8px 10px;background:var(--jw-sunken);border-radius:8px;word-break:break-word}
/* ── 实验区：工作台之外的第二块地。功能框沿用 .jw-tile，加号框是唯一的新入口 ── */
.jw-tile.jw-tile-add{--jw-tone:var(--jw-brand);border-style:dashed;
  background:color-mix(in srgb,var(--jw-brand) 3%,var(--jw-surface));box-shadow:none}
.jw-tile.jw-tile-add::before{display:none}
.jw-tile.jw-tile-add .jw-tile-icon{background:color-mix(in srgb,var(--jw-brand) 10%,transparent);
  color:var(--jw-brand);border-color:color-mix(in srgb,var(--jw-brand) 26%,transparent)}
.jw-tile.jw-tile-add:hover{border-color:color-mix(in srgb,var(--jw-brand) 55%,var(--jw-line));
  background:color-mix(in srgb,var(--jw-brand) 6%,var(--jw-surface));box-shadow:var(--jw-shadow)}
.jw-tile.jw-tile-add:disabled{opacity:.68;cursor:default;transform:none}
.jw-exp-board{width:100%}
.jw-exp-note{display:flex;align-items:flex-start;gap:7px;margin:0;font-size:12px;line-height:1.7;color:var(--jw-dim)}
.jw-exp-note>.jw-icon{flex:none;margin-top:3px;color:color-mix(in srgb,#6366f1 76%,var(--jw-ink))}
.jw-exp-crumbs{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0}
.jw-exp-slash{color:var(--jw-dim);opacity:.55;user-select:none}
.jw-exp-fn-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none;
  border-radius:8px;color:var(--jw-brand);background:color-mix(in srgb,var(--jw-brand) 10%,transparent);
  border:1px solid color-mix(in srgb,var(--jw-brand) 24%,transparent)}
.jw-exp-fn-name{font-size:16px;font-weight:660;line-height:1.4;min-width:0;overflow-wrap:anywhere}
.jw-exp-return{flex:none}
.jw-assets-layout.solo{grid-template-columns:minmax(0,1fr)}
@media(max-width:780px){
  .jw-lab-rail-label{display:none}
  .jw-lab-rail-node::after{margin:0 4px}
  .jw-lab-deliver{align-items:flex-start}
  .jw-assets-layout{grid-template-columns:1fr}.jw-asset-list{max-height:270px}
  .jw-asset-grid2{grid-template-columns:1fr}
  .jw-exp-crumbs{gap:6px}
}
/* ── 实验区：首页统计、功能头、资产头部与内容导航 ─────────────────── */
.jw-exp-stats{display:inline-flex;align-items:center;gap:10px;font-size:12px;color:var(--jw-dim);
  font-variant-numeric:tabular-nums}
.jw-exp-stats .on{color:var(--jw-good)}
.jw-exp-fn-purpose{margin:8px 0 0;font-size:13px;line-height:1.7;color:var(--jw-dim);max-width:780px}
.jw-asset-head-top{display:flex;align-items:flex-start;gap:10px 14px;flex-wrap:wrap}
.jw-asset-head-main{flex:1;min-width:220px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.jw-asset-head-main .jw-lab-name{margin:0}
.jw-asset-head-top .jw-asset-actions{margin:0}
.jw-asset-head-meta{margin-top:2px;font-size:12px;line-height:1.7;color:var(--jw-dim)}
/* 正文一屏只摆一段：五段全摊开时，页面比内容还长 */
.jw-asset-tabs{display:flex;gap:2px;flex-wrap:wrap;width:fit-content;max-width:100%;
  margin:0 0 16px;padding:3px;border-radius:11px;background:var(--jw-sunken);border:1px solid var(--jw-line)}
.jw-asset-tab{font:inherit;font-size:12.5px;padding:5px 12px;border:0;border-radius:8px;
  background:transparent;color:var(--jw-dim);cursor:pointer;white-space:nowrap;
  transition:background .2s var(--jw-ease),color .2s var(--jw-ease)}
.jw-asset-tab:hover{color:var(--jw-ink)}
.jw-asset-tab.on{background:var(--jw-surface);color:var(--jw-ink);font-weight:600;box-shadow:var(--jw-shadow)}
.jw-asset-pane[hidden]{display:none}
.jw-asset-pane h4{margin:18px 0 8px;font-size:14px;font-weight:650}
.jw-asset-pane h4:first-child{margin-top:0}
.jw-asset-colname{font-weight:560;margin-bottom:1px}
.jw-asset-files{margin-top:18px;border-top:1px solid var(--jw-line);padding-top:12px}
.jw-asset-files>summary{cursor:pointer;font-size:12.5px;color:var(--jw-dim);list-style:none;
  display:flex;align-items:center;gap:6px}
.jw-asset-files>summary::-webkit-details-marker{display:none}
.jw-asset-files>summary::before{content:'▸';font-size:11px}
.jw-asset-files[open]>summary::before{content:'▾'}
.jw-asset-files>summary:hover{color:var(--jw-ink)}
.jw-asset-files-body{display:flex;flex-direction:column;gap:10px;margin-top:10px}
.jw-asset-files-body .jw-asset-actions{margin:0}
/* ── 实验区视觉层：冷光实验台 ───────────────────────────────────────
   渐变只走一个方向（自上而下 / 自左向右），读起来是光，不是角落抹一滩。 */
.jw-lab{background:
  linear-gradient(180deg,color-mix(in srgb,#6366f1 9%,transparent) 0%,
    color-mix(in srgb,#6366f1 3%,transparent) 30%,transparent 56%),
  var(--dsw-alias-bg-base)}
/* 顶栏：一条从左淡出的品牌带 + 渐变发丝线 */
.jw-lab-head{background:
  linear-gradient(90deg,color-mix(in srgb,#6366f1 13%,transparent),transparent 46%),
  color-mix(in srgb,var(--dsw-alias-bg-base) 88%,transparent);
  border-bottom:1px solid color-mix(in srgb,#6366f1 18%,var(--jw-line))}
.jw-lab-head::after{content:'';position:absolute;left:0;right:0;bottom:-1px;height:1px;
  background:linear-gradient(90deg,#6366f1,color-mix(in srgb,#8b5cf6 70%,transparent) 34%,transparent 72%);
  opacity:.55;pointer-events:none}
.jw-lab-head .jw-mark{background:linear-gradient(135deg,#6366f1,#8b5cf6);
  box-shadow:0 2px 12px -3px color-mix(in srgb,#6366f1 80%,transparent)}
.jw-lab-badge{color:color-mix(in srgb,#4338ca 82%,var(--jw-ink));
  background:linear-gradient(120deg,color-mix(in srgb,#6366f1 16%,transparent),
    color-mix(in srgb,#8b5cf6 10%,transparent));
  border-color:color-mix(in srgb,#6366f1 30%,var(--jw-line))}
.jw-lab-badge::before{content:'';width:5px;height:5px;border-radius:50%;flex:none;
  background:linear-gradient(135deg,#6366f1,#8b5cf6);
  box-shadow:0 0 0 3px color-mix(in srgb,#6366f1 18%,transparent)}
/* 引导条、说明条、英雄区：同一套淡彩 */
.jw-lab-strip{background:linear-gradient(100deg,color-mix(in srgb,#6366f1 9%,var(--jw-surface)),
  var(--jw-surface) 58%);border-color:color-mix(in srgb,#6366f1 22%,var(--jw-line))}
.jw-lab-hero{background:linear-gradient(125deg,color-mix(in srgb,#6366f1 13%,var(--jw-surface)),
  color-mix(in srgb,#8b5cf6 6%,var(--jw-surface)) 46%,var(--jw-surface) 72%)}
.jw-lab-hero h1{background:linear-gradient(100deg,var(--jw-ink) 28%,#6366f1 98%);
  -webkit-background-clip:text;background-clip:text;color:transparent}
/* 功能框：进场淡入上浮；加号框的图标轻轻呼吸 */
.jw-exp-board .jw-tile{animation:jw-rise 420ms var(--jw-ease) backwards}
.jw-exp-board .jw-tile:nth-child(2){animation-delay:40ms}
.jw-exp-board .jw-tile:nth-child(3){animation-delay:80ms}
.jw-exp-board .jw-tile:nth-child(4){animation-delay:120ms}
.jw-exp-board .jw-tile:nth-child(n+5){animation-delay:160ms}
.jw-tile.jw-tile-add .jw-tile-icon{animation:jw-breathe 2.4s var(--jw-ease) infinite}
@keyframes jw-breathe{0%,100%{box-shadow:0 0 0 0 color-mix(in srgb,#6366f1 24%,transparent)}
  50%{box-shadow:0 0 0 7px color-mix(in srgb,#6366f1 0%,transparent)}}
/* 功能页：面包屑里的功能图标带光，名字放大一号 */
.jw-exp-fn-icon{color:#fff;border-color:transparent;
  background:linear-gradient(135deg,#6366f1,#8b5cf6);
  box-shadow:0 6px 14px -8px color-mix(in srgb,#6366f1 90%,transparent)}
.jw-exp-fn-name{font-size:18px;letter-spacing:-.01em}
/* 资产头：左缘一条渐变轨 + 自左向右的淡彩，这张卡就是「当前这一份」 */
.jw-asset-head{position:relative;overflow:hidden;
  background:linear-gradient(100deg,color-mix(in srgb,#6366f1 8%,var(--jw-surface)),
    var(--jw-surface) 52%);border-color:color-mix(in srgb,#6366f1 22%,var(--jw-line))}
.jw-asset-head::before{content:'';position:absolute;left:0;top:14px;bottom:14px;width:3px;
  border-radius:0 3px 3px 0;background:linear-gradient(180deg,#6366f1,#8b5cf6)}
.jw-asset-head .jw-lab-name{font-size:19px;letter-spacing:-.012em}
/* 版本条：一条时间线串起来，当前这版用渐变实底 */
.jw-asset-versions{position:relative;gap:6px}
.jw-asset-versions::before{content:'';position:absolute;left:10px;right:10px;top:50%;height:1px;
  background:linear-gradient(90deg,color-mix(in srgb,#6366f1 42%,transparent),
    color-mix(in srgb,#8b5cf6 22%,transparent));opacity:.6}
.jw-asset-ver{position:relative;background:var(--jw-surface);
  transition:border-color .2s var(--jw-ease),box-shadow .2s var(--jw-ease),transform .2s var(--jw-ease)}
.jw-asset-ver:hover{border-color:color-mix(in srgb,#6366f1 40%,var(--jw-line));transform:translateY(-1px)}
.jw-asset-ver.on{color:#fff;border-color:transparent;
  background:linear-gradient(135deg,#6366f1,#8b5cf6);
  box-shadow:0 6px 16px -8px color-mix(in srgb,#6366f1 90%,transparent)}
.jw-asset-ver.on .jw-lab-ver-dot{background:#fff}
/* 页签：当前这段用渐变实底，一眼看出在读哪一段 */
.jw-asset-tabs{padding:4px;border-radius:12px}
.jw-asset-tab{padding:6px 13px;border-radius:9px}
.jw-asset-tab.on{color:#fff;border-color:transparent;
  background:linear-gradient(135deg,#6366f1,#8b5cf6);
  box-shadow:0 8px 18px -10px color-mix(in srgb,#6366f1 95%,transparent)}
/* 正文小标题前挂一截渐变竖条 */
.jw-asset-pane h4{display:flex;align-items:center;gap:8px}
.jw-asset-pane h4::before{content:'';width:3px;height:13px;border-radius:2px;flex:none;
  background:linear-gradient(180deg,#6366f1,#8b5cf6)}
.jw-asset-text{font-size:13.5px;line-height:1.9}
/* 交付表：表头淡彩，行 hover 提亮 */
.jw-asset-tablecard{border-color:color-mix(in srgb,#6366f1 16%,var(--jw-line))}
.jw-asset-tablecard-head{background:linear-gradient(100deg,
  color-mix(in srgb,#6366f1 9%,var(--jw-surface)),var(--jw-surface) 60%)}
.jw-asset-cols th{background:color-mix(in srgb,#6366f1 5%,var(--jw-surface));
  font-size:11.5px;letter-spacing:.04em}
.jw-asset-cols tbody tr:hover td{background:color-mix(in srgb,#6366f1 4%,transparent)}
.jw-asset-cols td:first-child{white-space:nowrap}
/* 左侧资产列表：选中的那张带轨带光 */
.jw-asset-card{position:relative;
  transition:transform .2s var(--jw-ease),box-shadow .2s var(--jw-ease),border-color .2s var(--jw-ease)}
.jw-asset-card:hover{box-shadow:var(--jw-lift)}
.jw-asset-card.on{border-color:color-mix(in srgb,#6366f1 45%,var(--jw-line));
  background:linear-gradient(100deg,color-mix(in srgb,#6366f1 9%,var(--jw-surface)),
    var(--jw-surface) 58%);
  box-shadow:0 0 0 3px color-mix(in srgb,#6366f1 12%,transparent),var(--jw-shadow)}
.jw-asset-card.on::before{content:'';position:absolute;left:0;top:14px;bottom:14px;width:3px;
  border-radius:0 3px 3px 0;background:linear-gradient(180deg,#6366f1,#8b5cf6)}
/* 文件与存储：折叠条做成一颗淡彩胶囊 */
.jw-asset-files>summary{width:fit-content;padding:5px 12px;border-radius:999px;
  background:var(--jw-sunken);border:1px solid var(--jw-line)}
.jw-asset-files>summary:hover{border-color:color-mix(in srgb,#6366f1 34%,var(--jw-line))}
/* 面板进场 */
.jw-lab-panel{animation:jw-rise 380ms var(--jw-ease) backwards}
`

    // ── 图标 ──────────────────────────────────────────────────────────────
    /**
     * 一套内联线性图标：24 视框、1.6 描边、圆头圆角，和侧栏那个图标的画法一致，
     * 所以整套看下来是一家人。不引图标库、不发网络请求——插件装在不可构建的目录里，
     * 多一个依赖就多一份装不上的风险。
     */
    const ICONS = {
      plus: 'M12 5v14M5 12h14',
      refresh: 'M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4v4.5H15',
      'chevron-left': 'M14.5 6.5L9 12l5.5 5.5',
      'chevron-right': 'M9.5 6.5L15 12l-5.5 5.5',
      'chevron-down': 'M6.5 9.5L12 15l5.5-5.5',
      'panel-right': 'M4 5.5h16v13H4zM15 5.5v13',
      play: 'M8.5 5.8v12.4L19 12z',
      stop: 'M7.5 7.5h9v9h-9z',
      check: 'M5 12.5l4.5 4.5L19 7.5',
      x: 'M6.5 6.5l11 11M17.5 6.5l-11 11',
      pause: 'M9 6.5v11M15 6.5v11',
      minus: 'M7 12h10',
      bang: 'M12 6.5v7M12 16.8v.01',
      alert: 'M12 4.5l8.5 14.5h-17zM12 10v4M12 17v.01',
      info: 'M12 4.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15zM12 11v5M12 8v.01',
      clock: 'M12 4.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15zM12 8.5V12l2.8 1.8',
      file: 'M6.5 3.5h7l4 4v13h-11zM13.5 3.5v4h4',
      folder: 'M4 6.5h5.5l2 2.5H20v10.5H4z',
      sheet: 'M6.5 3.5h7l4 4v13h-11zM13.5 3.5v4h4M9 12h6M9 15.5h4',
      table: 'M4 5.5h16v13H4zM4 10h16M9.5 5.5v13',
      edit: 'M4.5 19.5h4l9.5-9.5-4-4-9.5 9.5zM13 6l4 4',
      download: 'M12 4.5v11M7.5 11.5L12 16l4.5-4.5M5 19.5h14',
      upload: 'M12 15.5V5M7.5 9.5L12 5l4.5 4.5M5 19.5h14',
      search: 'M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM15.8 15.8L20 20',
      trash: 'M4.5 7h15M10 7V4.5h4V7M6.5 7l1 12.5h9L17.5 7M10.5 11v5M13.5 11v5',
      'rotate-ccw': 'M5 12a7 7 0 1 0 2.1-5M5 4.5V9h4.5',
      'arrow-left': 'M19 12H6M11 6.5L5.5 12 11 17.5',
      layers: 'M12 4.5l8 4.2-8 4.2-8-4.2zM4 12.8l8 4.2 8-4.2',
      link: 'M10.5 13.5a3.5 3.5 0 0 0 5 0l2.5-2.5a3.5 3.5 0 0 0-5-5l-1 1M13.5 10.5a3.5 3.5 0 0 0-5 0L6 13a3.5 3.5 0 0 0 5 5l1-1',
      'shield-check': 'M12 3.8l7 2.4v5.4c0 4.2-2.8 7.4-7 8.6-4.2-1.2-7-4.4-7-8.6V6.2zM9 12l2.2 2.2L15.5 10',
      bank: 'M12 4l8 5H4zM4 9h16M6.5 9v8M12 9v8M17.5 9v8M4 20h16',
      calculator: 'M6.5 4h11v16h-11zM9.5 8h5M9.5 12h1.5M13 12h1.5M9.5 16h1.5M13 16h1.5',
      sparkle: 'M12 4.5l1.5 4 4 1.5-4 1.5-1.5 4-1.5-4-4-1.5 4-1.5zM18.5 15.5l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z',
      cpu: 'M8 8h8v8H8zM5 10h3M5 14h3M16 10h3M16 14h3M10 5v3M14 5v3M10 16v3M14 16v3',
      zap: 'M13 4L6 13.5h5L10 20l7.5-9.5h-5z',
      terminal: 'M5 6.5h14v11H5zM8.5 10l2 1.8-2 1.8M13 14h3',
      circle: 'M12 5a7 7 0 1 0 0 14 7 7 0 0 0 0-14z',
      loader: 'M12 4.5a7.5 7.5 0 1 0 7.5 7.5',
    }

    /** 图标只是装饰：文案与 title/aria-label 留在按钮上，屏幕阅读器不读它。 */
    function Icon({ name, size = 16, className }) {
      return h('svg', {
        className: className ? `jw-icon ${className}` : 'jw-icon',
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        'data-icon': name,
      }, h('path', { d: ICONS[name] || ICONS.table }))
    }

    // ── 组件 ──────────────────────────────────────────────────────────────

    function StyleTag() {
      return h('style', { 'data-plugin': NS }, CSS)
    }

    /** 步骤节点：完成打勾、在跑转圈、等你复核停下来、失败打叉、没轮到给序号。 */
    function stepNode(status, index) {
      if (status === 'done') return h(Icon, { name: 'check', size: 13 })
      if (status === 'running') return h(Icon, { name: 'loader', size: 13, className: 'spin' })
      if (status === 'awaiting') return h(Icon, { name: 'pause', size: 13 })
      if (status === 'failed') return h(Icon, { name: 'x', size: 13 })
      if (status === 'skipped') return h(Icon, { name: 'minus', size: 13 })
      return String(index + 1)
    }

    function Stages({ chain, t }) {
      if (!chain.length) return null
      return h('ol', { className: 'jw-stepper' },
        chain.map((stage, index) => {
          const status = stage.status || 'pending'
          const label = status === 'awaiting' ? t('awaiting') : statusWord(t, mapStatus(status))
          return h('li', {
            key: stage.id,
            className: `jw-stepitem jw-stage ${status}`,
            title: stage.note || '',
          },
          h('span', { className: 'jw-stepnode', 'aria-hidden': 'true' }, stepNode(status, index)),
          h('span', { className: 'jw-stepbody' },
            h('span', { className: 'jw-steplabel' },
              stage.title || stage.id,
              stage.actor === 'ai' && h('span', { className: 'jw-tag' }, t('reviewTag'))),
            h('span', { className: 'jw-stepmeta' },
              stage.count ? `${stage.count} ${t('todo')}` : null,
              stage.elapsed ? `${stage.elapsed}s` : null,
              status === 'failed' ? label : null)),
          index < chain.length - 1
            && h('span', { className: 'jw-stepconn', 'aria-hidden': 'true' }))
        }))
    }

    function mapStatus(status) {
      if (status === 'awaiting') return 'awaiting'
      if (status === 'done') return 'done'
      if (status === 'skipped') return 'skipped'
      if (status === 'failed') return 'failed'
      if (status === 'running') return 'running'
      return 'pending'
    }

    // 待办里已经在表格上单独展示的字段；其余字段（对方科目分析的「候选方案」、
    // 分录测试的「风险等级」…）按「名字：值」原样放在「分录」下面，新功能加字段
    // 不用再改这张表。
    const REVIEW_KNOWN = new Set(['key', '凭证号', '为什么要看', '原因', 'help', '模式',
      '模型桶', '业务分类', '置信度', '校准概率', '模型Top3',
      '科目', '金额', '摘要', '组内张数', '分录'])

    const currentValue = (item) => String(item?.['模型桶'] || item?.['业务分类'] || '')

    function extraFields(item) {
      return Object.entries(item || {}).filter(([name, value]) =>
        !REVIEW_KNOWN.has(name) && value !== null && value !== undefined && value !== '')
    }

    /** 单值渲染：数字带千分位，其余原样（金额按原样打印会读错位）。 */
    function cellValue(value) {
      return typeof value === 'number' ? fmtNumber(value) : String(value)
    }

    /** 分录行解析成「科目 | 方向 | 金额」；认不出的写法原样回退，不猜。 */
    const LEDGER_RE = /^(.+?)\s+(借|贷)\s+([-\d.,]+)(（.*）)?$/

    function parseEntry(line) {
      const hit = LEDGER_RE.exec(String(line ?? '').trim())
      if (!hit) return null
      return { subject: hit[1], side: hit[2], amount: hit[3], note: hit[4] || '' }
    }

    /**
     * 置信度条：宽度就是校准概率，颜色跟着「高 / 中 / 低」走。
     * 没有概率就不画条——画一条长度不明的条比不画更糟。
     */
    function confidenceMeter(item) {
      const raw = item?.['校准概率']
      const prob = typeof raw === 'number' ? raw : Number(raw)
      if (!Number.isFinite(prob)) return null
      const level = String(item?.['置信度'] || '')
      const tone = level.includes('高') ? 'good'
        : level.includes('低') ? 'bad'
          : level.includes('中') ? 'warn'
            : prob >= 0.8 ? 'good' : prob >= 0.5 ? 'warn' : 'bad'
      const width = Math.max(3, Math.min(100, Math.round(prob * 100)))
      return h('span', { className: `jw-meter ${tone}`, title: String(raw) },
        h('span', { className: 'jw-meter-fill', style: { width: `${width}%` } }))
    }

    /** 分录一栏：能解析的排成小账页（借贷分栏、金额右对齐），解析不了的原样列出。 */
    function entriesCell(item) {
      const lines = Array.isArray(item['分录']) ? item['分录'] : []
      if (!lines.length) {
        return h('span', { className: 'jw-muted jw-small' },
          String(item['摘要'] || '').slice(0, 80))
      }
      return h('div', { className: 'jw-ledger' },
        lines.map((line, index) => {
          const parsed = parseEntry(line)
          // 原始串留在 title 上：悬停能看到它原本怎么写的，也好对着账查
          if (!parsed) {
            return h('div', {
              key: index, className: 'jw-ledger-row jw-ledger-raw', title: String(line),
            }, String(line))
          }
          return h('div', { key: index, className: 'jw-ledger-row', title: String(line) },
            h('span', { className: 'jw-ledger-subject' }, parsed.subject),
            h('span', {
              className: `jw-ledger-side ${parsed.side === '借' ? 'debit' : 'credit'}`,
            }, parsed.side),
            h('span', { className: 'jw-ledger-amount' },
              parsed.amount,
              parsed.note && h('span', { className: 'jw-ledger-note' }, parsed.note)))
        }))
    }

    /** 现状一栏：桶 + 置信度（文字 + 条 + 概率），不再拼成一行让人自己拆。 */
    function currentCell(item, now) {
      const level = item['置信度']
      const prob = item['校准概率']
      const meter = confidenceMeter(item)
      return h('div', { className: 'jw-now' },
        now ? h('span', { className: 'jw-chip' }, now)
          : h('span', { className: 'jw-muted' }, '—'),
        (level || meter || prob != null) && h('div', { className: 'jw-now-conf' },
          level ? h('span', { className: 'jw-small jw-muted' }, level) : null,
          meter,
          prob != null
            ? h('span', { className: 'jw-small jw-muted jw-tabnum' }, String(prob))
            : null))
    }

    function ReviewTable({ review, submitted, t, onSubmit, onWaive, onWake, busy }) {
      const [edits, setEdits] = useState({})
      const [query, setQuery] = useState('')

      useEffect(() => {
        setEdits({})
      }, [review?.stage, review?.job_id])

      const items = review?.items || []
      const filtered = useMemo(() => {
        const needle = query.trim().toLowerCase()
        if (!needle) return items
        return items.filter((item) => Object.values(item || {})
          .some((value) => String(value ?? '').toLowerCase().includes(needle)))
      }, [items, query])

      const changed = useMemo(() => {
        const current = {}
        for (const item of items) current[String(item.key)] = currentValue(item)
        const out = []
        for (const [key, edit] of Object.entries(edits)) {
          if (!edit?.value) continue
          // 选回原判就别交：多一条同值 decision 只会让审计文件变长
          if (edit.value === current[key]) continue
          out.push({ key, value: edit.value, note: edit.note || '' })
        }
        return out
      }, [edits, items])

      if (!review || !review.stage) return null

      return h('div', { className: 'jw-card' },
        h('header', null,
          h('h3', null, t('awaiting')),
          h('span', { className: 'jw-muted jw-small' }, `${review.title || review.stage}`),
          h('span', { className: 'jw-tag' }, `${review.total} ${t('todo')}`),
          h('span', { className: 'jw-spacer' }),
          h('div', { className: 'jw-search' },
            h(Icon, { name: 'search', size: 14 }),
            h('input', {
              className: 'jw-input jw-search-input',
              placeholder: t('search'),
              value: query,
              onChange: (event) => setQuery(event.target.value),
            }))),

        review.help && h('p', { className: 'jw-muted jw-small', style: { whiteSpace: 'pre-wrap', marginTop: 0 } },
          review.help),

        h('div', { className: 'jw-tablewrap' },
          h('table', { className: 'jw-table' },
            h('colgroup', null,
              h('col', { style: { width: '16%' } }),
              h('col', { style: { width: '17%' } }),
              h('col', { style: { width: '27%' } }),
              h('col', { style: { width: '14%' } }),
              h('col', { style: { width: '13%' } }),
              h('col', { style: { width: '13%' } })),
            h('thead', null, h('tr', null,
              h('th', null, review.key_name || 'key'),
              h('th', null, t('why')),
              h('th', null, t('entries')),
              h('th', null, t('current')),
              h('th', null, t('changeTo')),
              h('th', null, t('note')))),
            h('tbody', null, filtered.map((item) => {
              const key = String(item.key)
              const done = submitted[key]
              const edit = edits[key] || {}
              const selected = edit.value || submitted[key] || ''
              const now = currentValue(item)
              // 改过判的行整行标出来：扫一眼就知道哪几条已经动过手
              const touched = !!(edit.value && edit.value !== now) || !!done
              const why = item['为什么要看'] || item['原因'] || ''
              return h('tr', { key, className: touched ? 'jw-row-touched' : undefined },
                h('td', null,
                  h('div', { className: 'jw-mono' }, key),
                  done && h('span', { className: 'jw-tag on' }, `${t('changed')} ${done}`)),
                h('td', null,
                  why
                    ? h('span', { className: 'jw-reason' }, why)
                    : h('span', { className: 'jw-muted' }, '—')),
                h('td', null,
                  entriesCell(item),
                  extraFields(item).map(([name, value]) => h('div', { key: name, className: 'jw-small' },
                    h('span', { className: 'jw-muted' }, `${name}：`),
                    Array.isArray(value)
                      ? h('ul', { className: 'jw-entries jw-small' },
                        value.map((row, index) => h('li', { key: index }, String(row))))
                      : cellValue(value)))),
                h('td', null, currentCell(item, now)),
                h('td', null, h('select', {
                  className: 'jw-select',
                  value: selected,
                  onChange: (event) => {
                    const value = event.target.value
                    setEdits((current) => ({
                      ...current,
                      [key]: { value, note: current[key]?.note || '' },
                    }))
                  },
                },
                h('option', { value: '' }, t('keep')),
                (review.value_enum || []).map((value) => h('option', { key: value, value }, value)))),
                h('td', null, h('input', {
                  className: 'jw-input',
                  value: edit.note || '',
                  onChange: (event) => {
                    const note = event.target.value
                    setEdits((current) => {
                      const prev = current[key] || {}
                      if (!prev.value && !note) return current
                      return { ...current, [key]: { value: prev.value || '', note } }
                    })
                  },
                })))
            })))),

        h('div', { className: 'jw-row', style: { marginTop: 10 } },
          // 有改动才亮：这一颗是表格里唯一的"落地"动作
          h('button', {
            className: 'jw-btn jw-btn-primary',
            disabled: !!busy || changed.length === 0,
            onClick: () => onSubmit(changed),
          }, `${t('submit')} (${changed.length})`),
          review.truncated && h('span', { className: 'jw-muted jw-small' },
            `${review.total - filtered.length} ${t('more')}`)),

        // 停到复核位不会自动叫人：要么点这里让 AI 接手，要么直接往下走
        h('div', { className: 'jw-choice' },
          h('div', { className: 'jw-muted jw-small' }, t('reviewChoice')),
          h('div', { className: 'jw-row', style: { marginTop: 8 } },
            h('button', {
              className: 'jw-btn jw-btn-primary',
              disabled: !!busy,
              onClick: onWake,
            }, t('wake')),
            h('button', {
              className: 'jw-btn',
              disabled: !!busy,
              onClick: onWaive,
            }, t('waive')))))
    }

    /** 能预览的产物：和 Host 的名单一致（`src/preview.js`）。parquet 只给下载。 */
    const PREVIEW_EXT = new Set(['xlsx', 'xlsm', 'xlsb', 'xls', 'ods', 'csv'])

    /**
     * 一页多少行：滚动到哪儿取哪一块（500 行 ≈ 100KB，本机是毫秒级）。
     * 页大一点换请求少一点，但拖滚动条时多余的行也要跟着读，500 是个折中。
     */
    const PREVIEW_CHUNK = 500

    /**
     * 行高，单位 px。**必须与 CSS 里 `.jw-sheet tbody tr` 的 height 一致**：
     * 虚拟滚动的上下留白全靠它算，改了样式不改这里，滚到底会差出几十行。
     */
    const PREVIEW_ROW_H = 26

    function extOf(name) {
      const hit = /\.([A-Za-z0-9]+)$/.exec(String(name || ''))
      return hit ? hit[1].toLowerCase() : ''
    }

    /** 显示宽度：中文占两格，列宽才不会把「摘要」压成一条缝。 */
    function textWidth(text) {
      let width = 0
      for (const char of String(text ?? '')) width += char.charCodeAt(0) > 255 ? 2 : 1
      return width
    }

    /**
     * 列宽与对齐：按表头 + 前几十行的内容估，数字列右对齐。
     *
     * 用样本而不是全量：四万行只为了量列宽扫一遍不划算，而且前 40 行已经能看出
     * "这一列是金额还是摘要"。超过 30 字的内容截断——要看全文点一下复制。
     */
    function columnLayout(header, sample) {
      return (header || []).map((name, index) => {
        let wide = textWidth(name)
        let numeric = 0
        let seen = 0
        for (const row of sample || []) {
          const text = String(row?.[index] ?? '')
          if (!text) continue
          seen += 1
          wide = Math.max(wide, Math.min(30, textWidth(text)))
          if (/^-?[\d,]+(\.\d+)?$/.test(text)) numeric += 1
        }
        return {
          width: Math.max(64, Math.min(260, Math.round(wide * 7) + 18)),
          numeric: seen > 0 && numeric / seen > 0.7,
        }
      })
    }

    /**
     * 结果页的表格预览。只读、只认 `state.json` 里登记过的产物。
     *
     * 数据按页要（`PREVIEW_CHUNK` 行一页），**只渲当前看得见的那几十行**：
     * 四万行乘二十几列整块进 DOM，浏览器先卡死再说；只渲可见窗口，滚动条仍然
     * 按整表长度画，"滚到第 3 万行"和"滚到第 3 行"一样顺。
     *
     * 搜索不在已加载的页里找，而是交给 Host 在整张表上找——否则"搜不到"只是
     * 因为你没滚到那儿。命中行的行号仍是原表位置（从 1 重数会对着 Excel 找不着）。
     *
     * 换 sheet 要重新读文件（一次 1~2 秒），所以有「正在读这张表…」；
     * 同一次会话里再切回来是毫秒级，Host 侧按文件缓存着。
     */
    function SheetPreview({ job, api, t }) {
      const files = useMemo(
        () => (job.files || []).filter((file) => PREVIEW_EXT.has(extOf(file.filename))),
        [job.files],
      )
      const defaultKey = useMemo(() => {
        const first = files.find((file) => file.key === 'result') || files[0]
        return first ? first.key : ''
      }, [files])

      const [picked, setPicked] = useState('')
      const [sheet, setSheet] = useState('')
      const [meta, setMeta] = useState(null)   // { sheets, sheet, header, truncated }
      const [pages, setPages] = useState({})   // 页码 → { rows, rowIndexes }
      const [total, setTotal] = useState(0)
      const [range, setRange] = useState(null) // 眼下看得见的行区间（1 基）
      const [error, setError] = useState('')
      const [query, setQuery] = useState('')
      const [needle, setNeedle] = useState('')
      const [copied, setCopied] = useState(null)
      const [nonce, setNonce] = useState(0)
      const token = useRef(0)                  // 换表/换搜索：在飞的旧请求作废
      const pending = useRef(new Set())

      const activeKey = picked || defaultKey

      // 换产物、换表、换搜索条件：已读的页全丢掉，从头开始
      useEffect(() => {
        token.current += 1
        pending.current.clear()
        setPages({})
        setTotal(0)
        setMeta(null)
        setRange(null)
        setError('')
        setCopied(null)
      }, [job.job_id, activeKey, sheet, needle, nonce])

      // 搜索防抖：敲一个字发一次请求没必要，停手 320ms 再问
      useEffect(() => {
        const value = query.trim()
        if (value === needle) return undefined
        const timer = window.setTimeout(() => setNeedle(value), 320)
        return () => window.clearTimeout(timer)
      }, [query, needle])

      /** 要第 `index` 页。同一页不重复要；答案回来时按 token 判断还算不算数。 */
      const loadPage = useCallback(async (index) => {
        if (!activeKey || pending.current.has(index)) return
        pending.current.add(index)
        const stamp = token.current
        try {
          const res = await api.preview(job.job_id, activeKey, {
            sheet, offset: index * PREVIEW_CHUNK, limit: PREVIEW_CHUNK, q: needle,
          })
          if (stamp !== token.current) return
          const view = res.preview || {}
          setMeta({
            sheets: view.sheets || [],
            sheet: view.sheet || '',
            header: view.header || [],
            truncated: !!view.truncated,
            hits: Number(view.hits) || 0,
          })
          setTotal(Number(view.total) || 0)
          setPages((prev) => ({
            ...prev,
            [index]: { rows: view.rows || [], rowIndexes: view.rowIndexes || null },
          }))
        } catch (err) {
          if (stamp === token.current) setError(err?.message || String(err))
        } finally {
          // 只清理自己那一轮：reset 已经清过空集合，这里再删会把新一轮的同号页
          // 标记成"没在要"，于是重复发请求
          if (stamp === token.current) pending.current.delete(index)
        }
      }, [api, job.job_id, activeKey, sheet, needle])

      useEffect(() => {
        if (!activeKey) return undefined
        loadPage(0)
        return undefined
        // nonce：按了「再试一次」要真的再要一次，不能因为 loadPage 没变就跳过
      }, [loadPage, activeKey, nonce])

      // 行区间只在真的变了的时候回传，否则每滚 1px 都要父组件重画一遍
      const keepRange = useCallback((next) => {
        setRange((prev) => (prev && prev.from === next.from && prev.to === next.to ? prev : next))
      }, [])

      const copy = useCallback((rowIndex, colIndex, text) => {
        const value = String(text ?? '')
        if (!value) return
        try {
          navigator.clipboard?.writeText(value)
        } catch {
          // 没有剪贴板权限就算了，别把点单元格变成报错
        }
        setCopied({ row: rowIndex, col: colIndex, text: value })
        window.setTimeout(() => setCopied(null), 1400)
      }, [])

      const current = meta?.sheet || sheet
      const sheets = meta?.sheets || []
      const header = meta?.header || []
      // 列宽按第一页估，够用了；真要逐页量，滚动时会一顿一顿地改列宽
      const firstPage = pages[0]
      const layout = useMemo(
        () => columnLayout(header, firstPage?.rows?.slice(0, 40) || []),
        [header, firstPage],
      )
      // 页签名上是原表行数；被闸门砍过时两者不一样，页脚要说清楚
      const realRows = sheets.find((item) => item.name === current)?.rows

      // 早返回必须在所有 hook 之后：产物列表从"有"变"没有"时 hook 数量一变就炸
      if (!files.length) return null

      let body = null
      if (error && !meta) {
        body = h('div', { className: 'jw-sheet-msg error' },
          `${t('previewFail')}：${error}`,
          h('div', { style: { marginTop: 8 } },
            h('button', {
              className: 'jw-btn jw-btn-ghost',
              onClick: () => setNonce((n) => n + 1),
            }, t('previewRetry'))))
      } else if (!meta) {
        body = h('div', { className: 'jw-sheet-msg' }, t('previewLoading'))
      } else if (!total) {
        body = h('div', { className: 'jw-sheet-msg' },
          needle ? fill(t('previewNone'), { q: needle }) : t('previewEmpty'))
      } else {
        body = h(SheetTable, {
          // 换表/换搜索时重挂一次：滚动位置回到表头，而不是停在上一张表的第 3 万行
          key: `${current}|${needle}|${nonce}`,
          pages,
          total,
          header,
          layout,
          copied,
          onCopy: copy,
          onNeed: loadPage,
          onRange: keepRange,
        })
      }

      return h('div', { className: 'jw-sheet' },
        files.length > 1 && h('div', { className: 'jw-sheet-files' },
          files.map((file) => h('button', {
            key: file.key,
            className: `jw-btn ${file.key === activeKey ? 'jw-btn-primary' : 'jw-btn-ghost'}`,
            onClick: () => setPicked(file.key),
          }, file.filename))),

        h('div', { className: 'jw-sheet-head' },
          h('div', { className: 'jw-sheet-tabs' },
            sheets.map((item) => h('button', {
              key: item.name,
              className: `jw-sheet-tab${item.name === current ? ' on' : ''}`,
              title: item.name,
              onClick: () => setSheet(item.name),
            }, item.name, h('b', null, ` ${fmtNumber(item.rows)}`)))),
          h('div', { className: 'jw-search' },
            h(Icon, { name: 'search', size: 14 }),
            h('input', {
              className: 'jw-input jw-search-input',
              placeholder: t('previewSearch'),
              value: query,
              onChange: (event) => setQuery(event.target.value),
            }))),

        body,

        meta && h('div', { className: 'jw-sheet-foot' },
          needle
            ? h('span', null, fill(t('previewHits'), { n: fmtNumber(meta.hits || total) }))
            : range && h('span', null, fill(t('previewRange'), {
              a: fmtNumber(range.from), b: fmtNumber(range.to),
              // 被截断时「共 N 行」说的是原表，不是预览这 300 行
              n: fmtNumber(meta.truncated && realRows ? realRows : total),
            })),
          meta.truncated && h('span', null, needle
            ? fill(t('previewHitsCap'), { n: fmtNumber(total) })
            : fill(t('previewTruncated'), {
              n: fmtNumber(total), m: fmtNumber(realRows || total),
            })),
          h('span', { className: 'jw-spacer' }),
          copied
            ? h('span', { className: 'jw-ok' }, fill(t('previewCopied'), {
              text: copied.text.length > 30 ? `${copied.text.slice(0, 30)}…` : copied.text,
            }))
            : h('span', null, t('previewReadonly')),
          error && meta && h('span', { className: 'jw-bad' }, error)))
    }

    /**
     * 虚拟滚动的窗口：滚到哪儿，该渲哪几行。
     *
     * 抽成纯函数是为了能验："滚到底看不看得到最后一行""上下留白加起来等不等于
     * 整表高度"这类错，在浏览器里几乎发现不了（只会觉得滚动条短了一点），
     * 但算术上是能断言的。
     */
    function windowOf({ scrollTop, boxH, headH, total, rowH = PREVIEW_ROW_H, overscan = 10 }) {
      const scrolled = Math.max(0, scrollTop - headH)
      const visible = Math.ceil(boxH / rowH) + overscan * 2
      // 起点不能越过"最后一屏"：否则人会滚进一片没有行的空白（拖滚动条时最容易撞上）
      const maxFirst = Math.max(0, total - visible)
      const first = Math.min(maxFirst, Math.max(0, Math.floor(scrolled / rowH) - overscan))
      const last = Math.min(total, first + visible)
      return {
        first,
        last,
        topPad: first * rowH,
        bottomPad: Math.max(0, (total - last) * rowH),
      }
    }

    /**
     * 表格本体：虚拟滚动，只渲看得见的那几十行。
     *
     * 做法是老实的"上下留白"：tbody 前面一排空行撑出 `起点 × 行高`，后面一排撑出
     * 剩下的高度，滚动条长度因此等于整表长度；真正渲染的行只有窗口那一段。
     *
     * 行高必须与 CSS 里的 `.jw-sheet tbody tr` 一致（`PREVIEW_ROW_H`）。格子之间
     * 那道线用 inset 阴影画、不用 border：border 会让每行实高比设定值多 1px，
     * 四万行之后滚动条就对不上了。
     */
    function SheetTable({ pages, total, header, layout, copied, onCopy, onNeed, onRange }) {
      const boxRef = useRef(null)
      const [scrollTop, setScrollTop] = useState(0)
      const [boxH, setBoxH] = useState(420)
      const [headH, setHeadH] = useState(32)

      // 容器高度由 CSS 定（clamp），这里量一次，并跟着窗口尺寸变
      useEffect(() => {
        const box = boxRef.current
        if (!box) return undefined
        const sync = () => {
          setBoxH(box.clientHeight || 420)
          setHeadH(box.querySelector('thead')?.offsetHeight || 32)
        }
        sync()
        if (typeof ResizeObserver === 'function') {
          const observer = new ResizeObserver(sync)
          observer.observe(box)
          return () => observer.disconnect()
        }
        window.addEventListener('resize', sync)
        return () => window.removeEventListener('resize', sync)
      }, [])

      const { first, last, topPad, bottomPad } = windowOf({ scrollTop, boxH, headH, total })

      // 窗口落到哪几页就取哪几页：拖到第 3 万行只读那一块，不从头读
      useEffect(() => {
        if (!total) return
        const from = Math.floor(first / PREVIEW_CHUNK)
        const to = Math.floor(Math.max(first, last - 1) / PREVIEW_CHUNK)
        for (let page = from; page <= to; page += 1) onNeed?.(page)
      }, [first, last, total, onNeed])

      useEffect(() => {
        if (!total) return
        onRange?.({ from: first + 1, to: last })
      }, [first, last, total, onRange])

      /** 第 `index` 行：没读到的页先空着，等它自己回来填上。 */
      const rowAt = (index) => {
        const page = pages[Math.floor(index / PREVIEW_CHUNK)]
        if (!page) return null
        const local = index % PREVIEW_CHUNK
        return {
          row: page.rows[local] || [],
          number: page.rowIndexes ? page.rowIndexes[local] : index,
        }
      }

      const rows = []
      for (let index = first; index < last; index += 1) {
        const hit = rowAt(index)
        const number = hit ? hit.number : index
        const row = hit ? hit.row : []
        rows.push(h('tr', { key: index, className: index % 2 ? 'jw-sheet-odd' : undefined },
          h('td', { className: 'jw-rn' }, fmtNumber(number + 1)),
          layout.map((col, colIndex) => h('td', {
            key: colIndex,
            className: [
              col.numeric ? 'jw-num' : '',
              copied && copied.row === number && copied.col === colIndex ? 'was-copied' : '',
            ].filter(Boolean).join(' ') || undefined,
            title: row[colIndex] || '',
            onClick: () => onCopy?.(number, colIndex, row[colIndex]),
          }, row[colIndex] ?? ''))))
      }

      const span = header.length + 1

      return h('div', {
        className: 'jw-sheet-scroll',
        ref: boxRef,
        onScroll: (event) => setScrollTop(event.currentTarget.scrollTop),
      },
      h('table', null,
        h('colgroup', null,
          h('col', { style: { width: 52 } }),
          layout.map((col, index) => h('col', { key: index, style: { width: col.width } }))),
        h('thead', null, h('tr', null,
          h('th', { className: 'jw-rn' }, '#'),
          header.map((name, index) => h('th', {
            key: index,
            title: name,
            className: layout[index]?.numeric ? 'jw-num' : undefined,
          }, name)))),
        h('tbody', null,
          topPad > 0 && h('tr', { key: 'pad-top', className: 'jw-sheet-padrow' },
            h('td', { colSpan: span, style: { height: topPad } })),
          rows,
          bottomPad > 0 && h('tr', { key: 'pad-bottom', className: 'jw-sheet-padrow' },
            h('td', { colSpan: span, style: { height: bottomPad } })))))
    }

    /**
     * 结果页：**只有预览和下载**。
     *
     * 统计条（凭证/行/改判/置信度）、业务桶分布、facts.summary 都拿掉了：那些数
     * 是"表里本来就有"的汇总，看一眼表就知道，摆两遍只是让人多划两屏。
     * 功能之间的结果形态也因此统一——不管哪个功能，跑完都是同一件事：
     * 这里有一份产物，看，或者拿走。
     */
    /** 下载按钮的图标：按后缀认，认不出的给一个下载箭头。 */
    function fileIcon(name) {
      const ext = extOf(name)
      if (ext === 'html' || ext === 'pdf') return 'file'
      if (['xlsx', 'xls', 'xlsm', 'xlsb', 'csv', 'ods'].includes(ext)) return 'table'
      return 'download'
    }

    function ResultPanel({ job, t, api }) {
      const all = job.files || []
      // 功能线 Run 的产物带 `功能:` 前缀（上游功能的结果也在里面）。
      // 结果页只摆**当前功能**的产物：在「银行流水匹配」里不该冒出上游
      // 「银行流水合并」的 result，否则一排两个下载按钮也分不清谁是谁。
      const featureIds = new Set((job.features || []).map((step) => step.id))
      const prefixed = featureIds.size > 0 && all.some((file) => {
        const head = String(file.key || '').split(':')[0]
        return featureIds.has(head)
      })
      const scoped = String(job.feature || '')
      const files = prefixed && scoped
        ? all.filter((file) => !scoped
          || String(file.key || '').startsWith(`${scoped}:`))
        : all
      // 报告优先：这份产物的正文就是它，别让人先点下载
      const report = files.find((file) => extOf(file.filename) === 'html')
      // 下载按钮直接写**文件名**（带前缀的 key 如 bank_match:result 是给
      // 下载接口用的，不该出现在界面上）；报告按后缀标（"下载 html" /
      // "下载 pdf"）；标记表按用途标——否则并排出现「下载 result」「下载
      // detail」谁也认不出哪个是哪个
      const labelOf = (file) => {
        const ext = extOf(file.filename)
        const key = String(file.key || '').split(':').pop()
        if (key === 'detail') return t('detailFile')
        if (ext === 'html' || ext === 'pdf') return ext
        return file.filename || file.label || key
      }
      return h('div', { className: 'jw-card' },
        h('header', null,
          h('h3', null, t('result')),
          h('span', { className: 'jw-muted jw-small' },
            `${job.feature_name} · ${job.input?.filename || ''}`),
          files.length
            ? h('span', { className: 'jw-spacer' })
            : null,
          files.map((file) => h('a', {
            key: file.key,
            className: 'jw-btn',
            href: api.downloadUrl(job.job_id, file.key),
            download: file.filename,
          }, h(Icon, { name: fileIcon(file.filename), size: 14 }),
          `${t('download')} ${labelOf(file)}${file.bytes ? ` · ${fmtBytes(file.bytes)}` : ''}`))),

        report
          ? h(ReportFrame, { api, t, job, file: report })
          : files.length
            ? h(SheetPreview, { job: { ...job, files }, api, t })
            : h('p', { className: 'jw-muted jw-small', style: { margin: 0 } }, t('noFiles')))
    }

    /**
     * HTML 报告的现场版：一个 iframe，直接读 `/download?...&inline=1`。
     *
     * 为什么不复用表格预览器：报告是**文档**（三节、段落、宽表），不是一张可
     * 分页的表；用 iframe 算是把"报告怎么写"整个交还给生成方，插件不再认识它的
     * 结构。`sandbox` 置空是刻意的：报告是静态 HTML，不需要脚本、表单、跳转，
     * 关掉它们之后，就算产物被谁换成了一个坏页面，也翻不出浪。
     */
    function ReportFrame({ api, t, job, file }) {
      return h('div', { className: 'jw-report' },
        h('div', { className: 'jw-report-head' },
          h(Icon, { name: 'file', size: 14 }),
          h('span', { className: 'jw-report-name' }, file.filename),
          file.bytes ? h('span', { className: 'jw-muted jw-small' }, fmtBytes(file.bytes)) : null),
        h('iframe', {
          className: 'jw-report-frame',
          title: t('reportFrame'),
          src: api.openUrl(job.job_id, file.key),
          sandbox: '',
          loading: 'lazy',
        }),
        h('div', { className: 'jw-report-foot' },
          h('span', { className: 'jw-muted jw-small' }, t('reportNote'))))
    }

    /**
     * 环境配置页。
     *
     * 只做"看一眼 + 点按钮"：真正的安装在 Host 侧起子进程（pip / modelscope），
     * 页面每 1.2 秒拉一次任务日志。装完自动重新检测。
     *
     * 为什么要给 CPU / GPU 两种模式：pip 镜像里的 torch 在 Windows 上是 CUDA 版
     * （2.4GB、装完 4GB+），而只做推理的话 CPU 版只有 122MB。装错了不是"慢一点"，
     * 是白下两个 G。
     */
    /**
     * 环境配置页。
     *
     * 五步走：解释器 → 虚拟环境 → 基础依赖 → 模型依赖 → 模型文件。
     * 每一步都先看"是不是已经好了"：好了就把按钮变成灰的、写明"已就绪"，
     * 点不动——避免"点一下就把 60 个包重装一遍"。
     *
     * 真要装的时候还要再点一次「开始」：pip 一跑就是几分钟，不该因为手滑就开始。
     * 跑起来之后有「中止」，杀的是整棵进程树。
     *
     * CPU / GPU 的差别只有 torch 的轮子（122MB vs 2.4GB），所以按模式分别看
     * 就绪状态：GPU 模式还要求当前 torch 是 CUDA 版。
     */
    function EnvPanel({ api, t, env, onReload, onError, initialInventory }) {
      const [mode, setMode] = useState('cpu')
      const [mirror, setMirror] = useState('aliyun')
      const [task, setTask] = useState(null)
      const [confirm, setConfirm] = useState('')
      const [inventory, setInventory] = useState(initialInventory || null)
      const [manageConfirm, setManageConfirm] = useState('')
      const [manageError, setManageError] = useState('')
      const [busy, setBusy] = useState(false)

      // 离开页面再回来：Host 里可能还有一件在装，先把它接上，
      // 否则看起来就像"一离开就停了"。
      useEffect(() => {
        let alive = true
        api.get('/env/task').then((data) => {
          if (!alive || !data?.task) return
          setTask(data.task)
          if (data.task.status !== 'running') onReload()
        }).catch(() => {})
        return () => { alive = false }
      }, [api, onReload])

      useEffect(() => {
        if (!task || task.status !== 'running') return undefined
        const id = window.setTimeout(async () => {
          try {
            const data = await api.get('/env/task', { id: task.id })
            setTask(data.task)
            if (data.task.status !== 'running') onReload()
          } catch {
            // 轮询失败就等下一次；任务本身在 Host 里跑，不受影响
          }
        }, 1200)
        return () => window.clearTimeout(id)
      }, [task, api, onReload])

      // 管理面板的组件清单与占用单独拉：大小要遍历目录，不拖慢首页的 /env 探测。
      // 安装/清理任务结束后父层 onReload 会换 env.checkedAt，这里随之重拉。
      useEffect(() => {
        if (initialInventory) {
          setInventory(initialInventory)
          return undefined
        }
        let alive = true
        setManageError('')
        api.get('/env/inventory').then((data) => {
          if (!alive) return
          if (data?.inventory) setInventory(data.inventory)
        }).catch((error) => {
          if (alive) setManageError(error?.message || String(error))
        })
        return () => { alive = false }
      }, [api, env?.checkedAt, initialInventory])

      const run = useCallback(async (action) => {
        setBusy(true)
        setConfirm('')
        setManageConfirm('')
        onError('')
        try {
          const data = await api.post('/env/start', { action, mode, mirror })
          setTask(data.task)
        } catch (error) {
          onError(error.message)
        } finally {
          setBusy(false)
        }
      }, [api, mode, mirror, onError])

      const stop = useCallback(async () => {
        if (!task?.id) return
        try {
          await api.post('/env/cancel', { id: task.id })
          const data = await api.get('/env/task', { id: task.id })
          setTask(data.task)
        } catch (error) {
          onError(error.message)
        }
      }, [api, task, onError])

      const removeComponent = useCallback(async (target) => {
        setBusy(true)
        setManageConfirm('')
        setManageError('')
        onError('')
        try {
          const data = await api.post('/env/remove', { target })
          setTask(data.task)
          if (data.task?.status !== 'running') onReload()
        } catch (error) {
          onError(error?.message || String(error))
        } finally {
          setBusy(false)
        }
      }, [api, onReload, onError])

      if (!env) {
        return h('div', { className: 'jw-card' }, h('span', { className: 'jw-muted' }, t('connecting')))
      }
      if (env.error) {
        return h('div', { className: 'jw-card' }, h('div', { className: 'jw-banner err' }, env.error))
      }

      const running = task?.status === 'running'
      const allReady = !!env.ready?.model
      const missing = (env.steps || []).filter((step) => !step.ok).length
      const sizeText = (bytes) => {
        if (!bytes) return '0KB'
        if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
        return fmtBytes(bytes)
      }
      const mgrIcon = { python: 'terminal', venv: 'layers', base: 'folder', nn: 'cpu', model: 'download', bge: 'clock' }
      const mgrStatus = (item) => {
        if (item.legacy) return t('envMgrLegacy')
        if (item.ready) {
          if (!item.installed) return t('envMgrSystem')
          if (!item.managed) return t('envMgrExternal')
          return t('envMgrInstalled')
        }
        return item.installed ? t('envMgrPartial') : t('envMgrMissing')
      }
      // 正在动的是哪一行：删除任务带 target，安装任务就是那一步本身。
      // 点下去之后这一行自己转起来——反馈不能只出现在页面另一头。
      const removing = String(task?.action || '').startsWith('remove:')
      const activeId = !running ? ''
        : removing ? String(task.target || task.action.slice(7))
          : (task.action === 'all' ? '' : String(task.action || ''))
      const lastLog = [...(task?.log || [])].reverse().find((line) => String(line || '').trim()) || ''

      // 一份清单两用：占用、路径、能不能删只有 inventory 有；它还在读（要遍历目录）
      // 的时候先用 steps 顶上，状态先给全，别整块空着等。
      const components = inventory?.components || []
      const rows = components.length > 0
        ? components.map((item) => ({ ...item, listed: true }))
        : (env.steps || []).map((step) => ({
          id: step.id, listed: false, ready: !!step.ok, installed: false, managed: false,
          deletable: false, detail: step.detail, hint: step.hint, path: '', bytes: null,
          blockedReason: '', installBlockedReason: '',
        }))

      // 占用条只画插件托管、且真占了盘的那几块：依赖包装在 venv 里，不重复计。
      const segments = components
        .filter((item) => item.managed && item.installed && item.bytes > 0)
        .map((item) => ({ id: item.id, name: t(`envMgr_${item.id}`), bytes: item.bytes }))
      const segTotal = segments.reduce((sum, item) => sum + item.bytes, 0)
      const anyExternal = components.some((item) => (item.installed || item.ready) && !item.managed)

      return h('div', { className: 'jw-stack' },
        // 任务条粘在主区顶上：删除是在页面下半截点的，反馈得跟着人走，
        // 不能只出现在页面另一头的日志里。
        running && h('div', { className: 'jw-taskbar' },
          h('span', { className: 'jw-taskbar-icon' },
            h(Icon, { name: 'loader', size: 15, className: 'spin' })),
          h('div', { className: 'jw-taskbar-text' },
            h('strong', null, task?.label || t('envRunning')),
            lastLog && h('span', { className: 'jw-taskbar-log' }, lastLog)),
          task?.cancellable === false
            ? h('span', { className: 'jw-muted jw-small jw-taskbar-note' }, t('envNoCancel'))
            : h('button', { className: 'jw-btn jw-btn-danger jw-btn-tiny', onClick: stop },
              h(Icon, { name: 'stop', size: 12 }), t('envStop'))),

        h('div', { className: 'jw-card' },
          // 标题由外层 Detail 给（返回 +「环境配置」），这里不再重复一遍；
          // 首次引导那句只在还没装齐时出现——装好了它就是噪音。
          !allReady && h('p', { className: 'jw-muted jw-small jw-envhint' }, t('envHint')),
          (env.blockers || []).length > 0 && h('div', { className: 'jw-banner err jw-envblock' },
            h(Icon, { name: 'alert', size: 15 }),
            h('span', null, t('envBlockers') + env.blockers.join('；'))),
          h('div', { className: `jw-installbar${allReady ? ' ok' : ''}` },
            h('span', { className: 'jw-installbar-icon' },
              h(Icon, { name: allReady ? 'check' : 'download', size: 17 })),
            h('div', { className: 'jw-installbar-text' },
              h('strong', null, t('envInstallAll')),
              h('span', { className: 'jw-muted jw-small' },
                allReady ? t('envInstallAllDone') : t('envInstallAllHint'))),
            h('span', { className: 'jw-spacer' }),
            !allReady && h('span', { className: 'jw-installbar-left' },
              fill(t('envInstallAllLeft'), { n: missing })),
            allReady
              ? h('span', { className: 'jw-tag on' },
                h(Icon, { name: 'check', size: 12 }), t('envReady'))
              : h('button', {
                className: 'jw-btn jw-installbar-btn jw-btn-primary',
                disabled: busy || running,
                onClick: () => setConfirm(confirm === 'all' ? '' : 'all'),
              }, running ? t('envRunning') : t('envInstallCta'))),
          confirm === 'all' && h('div', { className: 'jw-confirm' },
            h('span', null, `${t('envConfirmTip')}${t('envDo_all')}`),
            h('button', { className: 'jw-btn jw-btn-primary', disabled: busy, onClick: () => run('all') },
              t('envStart')),
            h('button', { className: 'jw-btn', onClick: () => setConfirm('') }, t('envCancel'))),

          // 安装选项压成一行：模式只决定 torch 装哪种轮子（122MB / 2.4GB），
          // 平时用不着占半屏。
          h('div', { className: 'jw-opts' },
            h('span', { className: 'jw-opts-label' }, t('envMode')),
            h('div', { className: 'jw-seg' },
              ['cpu', 'gpu'].map((id) => h('button', {
                key: id,
                className: `jw-seg-item${mode === id ? ' on' : ''}`,
                disabled: running,
                title: env.modes?.[id]?.ready ? t('envReady') : t('envNotReady'),
                onClick: () => setMode(id),
              },
              h(Icon, { name: id === 'cpu' ? 'cpu' : 'zap', size: 14 }),
              h('strong', null, id === 'cpu' ? 'CPU' : 'GPU'),
              h('span', { className: `jw-seg-dot${env.modes?.[id]?.ready ? ' on' : ''}` })))),
            h('span', { className: 'jw-spacer' }),
            h('span', { className: 'jw-opts-label' }, t('envMirror')),
            h('select', {
              className: 'jw-select', value: mirror, disabled: running,
              onChange: (event) => setMirror(event.target.value),
            }, (env.mirrors || []).map((item) => h('option', { key: item.id, value: item.id }, item.name)))),
          h('div', { className: 'jw-muted jw-small jw-opts-hint' },
            h('span', { className: `jw-dot${env.modes?.[mode]?.ready ? ' on' : ''}` },
              env.modes?.[mode]?.ready ? t('envReady') : t('envNotReady')),
            h('span', null, env.modes?.[mode]?.detail || ''))),

        // 组件清单：五步状态和「已安装内容管理」合成一份。原来两处各摆一遍五个组件，
        // 状态、路径、占用要对着看，页面还长一倍。
        h('div', { className: 'jw-card jw-mgr' },
          h('div', { className: 'jw-mgr-head' },
            h('div', { className: 'jw-mgr-head-main' },
              h('div', { className: 'jw-section' }, t('envManageTitle')),
              h('div', { className: 'jw-muted jw-small' }, t('envManageHint'))),
            h('button', {
              className: 'jw-btn', disabled: busy || running, onClick: () => onReload(),
            }, h(Icon, { name: 'refresh', size: 13 }), t('envRecheck'))),

          manageError && h('div', { className: 'jw-banner err' },
            h(Icon, { name: 'alert', size: 15 }),
            h('span', null, `${t('envManageFailed')}${manageError}`)),

          h('div', { className: 'jw-usage' },
            h('div', { className: 'jw-usage-head' },
              h('span', { className: 'jw-usage-total' },
                inventory
                  ? (segTotal > 0 ? fill(t('envManageTotal'), { size: sizeText(segTotal) }) : t('envUsageNone'))
                  : t('envManageLoading')),
              h('span', { className: 'jw-spacer' }),
              segTotal > 0 && h('span', { className: 'jw-muted jw-small' }, t('envUsageNote'))),
            inventory && components.length > 0 && segTotal === 0 && h('div', { className: 'jw-usage-empty jw-muted jw-small' },
              anyExternal ? t('envUsageExternal') : t('envUsageEmpty')),
            segTotal > 0 && h('div', { className: 'jw-usage-bar' },
              segments.map((seg) => h('span', {
                key: seg.id, className: `jw-usage-seg ${seg.id}`,
                style: { flexGrow: seg.bytes }, title: `${seg.name} · ${sizeText(seg.bytes)}`,
              }))),
            segTotal > 0 && h('div', { className: 'jw-usage-legend' },
              segments.map((seg) => h('span', { key: seg.id },
                h('i', { className: seg.id }),
                h('span', null, seg.name),
                h('b', null, sizeText(seg.bytes)))))),

          h('div', { className: 'jw-mgr-list' },
            rows.map((item) => {
              const name = t(`envMgr_${item.id}`)
              const installOpen = manageConfirm === `install:${item.id}`
              const deleteOpen = manageConfirm === `delete:${item.id}`
              const installable = !item.ready && !item.legacy
              const ownedReady = item.ready && item.managed && !item.legacy
              const statusText = item.listed ? mgrStatus(item)
                : (item.ready ? t('envReady') : t('envNotReady'))
              const showUnmanaged = item.listed && (item.installed || item.ready) && !item.managed
              const installBlocked = !item.ready && !!item.installBlockedReason
              const metaParts = []
              if (item.listed && item.installed && item.bytes != null) metaParts.push(sizeText(item.bytes))
              if (item.listed && item.installed && (item.id === 'base' || item.id === 'nn')) {
                metaParts.push(t('envMgrInVenv'))
              }
              const showPath = item.path && !String(item.detail || '').includes(item.path)
              const active = activeId === item.id
              return h('div', {
                key: item.id,
                className: `jw-mgr-row${item.ready && !item.legacy ? '' : ' off'}${active ? ' active' : ''}${item.legacy ? ' legacy' : ''}`,
                'data-component': item.id,
              },
              h('div', { className: 'jw-mgr-main' },
                h('span', { className: `jw-mgr-icon${ownedReady ? ' on' : ''}`, 'aria-hidden': 'true' },
                  active ? h(Icon, { name: 'loader', size: 15, className: 'spin' })
                    : h(Icon, { name: mgrIcon[item.id] || 'folder', size: 15 })),
                h('div', { className: 'jw-mgr-info' },
                  h('div', { className: 'jw-mgr-title' },
                    h('span', { className: 'jw-mgr-name' }, name),
                    h('span', { className: `jw-tag${ownedReady ? ' on' : ''}` }, statusText),
                    active && h('span', { className: 'jw-tag busy' },
                      removing ? t('envRowRemoving') : t('envRowInstalling')),
                    metaParts.length > 0 && h('span', { className: 'jw-mgr-meta' }, metaParts.join(' · '))),
                  item.detail && h('div', { className: 'jw-mgr-detail' }, item.detail),
                  !item.listed && item.hint && h('div', { className: 'jw-mgr-block' }, item.hint),
                  showPath && h('div', { className: 'jw-mgr-path', title: item.path }, item.path),
                  item.listed && item.installed && item.managed && item.blockedReason
                    && h('div', { className: 'jw-mgr-block' },
                      h(Icon, { name: 'alert', size: 12 }), h('span', null, item.blockedReason)),
                  installBlocked && h('div', { className: 'jw-mgr-block' },
                    h(Icon, { name: 'alert', size: 12 }), h('span', null, item.installBlockedReason)),
                  showUnmanaged && h('div', { className: 'jw-mgr-note' },
                    h(Icon, { name: 'shield-check', size: 12 }), h('span', null, t('envMgrUnmanaged')))),
                (installable || item.deletable) && h('div', { className: 'jw-mgr-actions' },
                  installable && h('button', {
                    className: 'jw-btn jw-btn-primary',
                    disabled: busy || running || installBlocked,
                    title: installBlocked ? item.installBlockedReason : '',
                    onClick: () => setManageConfirm(installOpen ? '' : `install:${item.id}`),
                  }, item.installed ? t('envMgrRepair') : t('envMgrInstall')),
                  item.deletable && h('button', {
                    className: 'jw-btn jw-btn-quiet',
                    disabled: busy || running,
                    onClick: () => setManageConfirm(deleteOpen ? '' : `delete:${item.id}`),
                  }, h(Icon, { name: 'trash', size: 13 }), t('envMgrDelete')))),

              installOpen && installable && h('div', { className: 'jw-confirm jw-mgr-confirm' },
                h('span', { className: 'jw-mgr-confirm-text' },
                  `${t('envConfirmTip')}${t(`envDo_${item.id}`)}`),
                h('button', {
                  className: 'jw-btn jw-btn-primary', disabled: busy,
                  onClick: () => run(item.id),
                }, t('envStart')),
                h('button', {
                  className: 'jw-btn', disabled: busy,
                  onClick: () => setManageConfirm(''),
                }, t('envCancel'))),

              deleteOpen && item.deletable && h('div', { className: 'jw-confirm danger jw-mgr-confirm' },
                h('div', { className: 'jw-mgr-confirm-text' },
                  h('strong', null, fill(t('envMgrDeleteAsk'), { name })),
                  h('span', { className: 'jw-muted' }, t(`envMgrEffect_${item.id}`)),
                  item.bytes > 0 && h('span', { className: 'warn' },
                    fill(t('envMgrDeleteFree'), { size: sizeText(item.bytes) })),
                  h('span', { className: 'jw-muted' }, t('envMgrDeleteNoUndo'))),
                h('button', {
                  className: 'jw-btn jw-btn-danger-solid', disabled: busy,
                  onClick: () => removeComponent(item.id),
                }, t('envMgrConfirmDelete')),
                h('button', {
                  className: 'jw-btn', disabled: busy,
                  onClick: () => setManageConfirm(''),
                }, t('envCancel'))))
            }))),
        h('div', { className: 'jw-card' },
          // 日志做成终端面板：标题栏带状态，正文等宽、限高、跟着滚到底
          h('div', { className: 'jw-terminal' },
            h('div', { className: 'jw-terminal-head' },
              h(Icon, { name: 'terminal', size: 13 }),
              h('span', null, t('envLog')),
              h('span', { className: 'jw-spacer' }),
              task && h('span', { className: `jw-tag${task.status === 'done' ? ' on' : ''}` },
                task.status === 'running' ? h(Icon, { name: 'loader', size: 12, className: 'spin' })
                  : task.status === 'done' ? h(Icon, { name: 'check', size: 12 })
                    : task.status === 'cancelled' ? h(Icon, { name: 'minus', size: 12 })
                      : h(Icon, { name: 'x', size: 12 }),
                task.status === 'running' ? t('envRunning')
                  : task.status === 'done'
                    ? t(String(task.action || '').startsWith('remove:') ? 'envRemovedDone' : 'envReady')
                    : task.status === 'cancelled' ? t('envCancelled')
                      : (task.error || ''))),
            task?.log?.length
              ? h('pre', { className: 'jw-log' }, task.log.join('\n'))
              : h('div', { className: 'jw-terminal-empty' }, t('envNone'))),

          h('div', { className: 'jw-muted jw-small', style: { marginTop: 10 } },
            h('div', null, t('envLeave')),
            h('div', null, `${t('envModelNote')}`),
            h('div', { className: 'jw-row' },
              h('span', null, `Python ${env.pythonVersion || '—'}`),
              h('span', { className: 'jw-row' }, 'venv',
                h(Icon, { name: env.venv?.ok ? 'check' : 'x', size: 12,
                  className: env.venv?.ok ? 'jw-ok' : 'jw-bad' })),
              h('span', null, `torch ${env.packages?.torch?.version || '—'}`
                + `${env.torchCuda ? `（CUDA ${env.torchCuda}）` : ''}`)),
            h('div', { className: 'jw-mono jw-env-repo' }, env.repo))))
    }

    // ── 详情页的通用外壳：标题 + 返回 ───────────────────────────────────
    function Detail({ title, hint, t, onBack, children }) {
      return h('div', { className: 'jw-stack' },
        h('div', { className: 'jw-row' },
          h('button', { className: 'jw-btn jw-btn-ghost', onClick: onBack },
            h(Icon, { name: 'arrow-left', size: 15 }), t('back')),
          h('strong', null, title),
          hint && h('span', { className: 'jw-muted jw-small' }, hint)),
        children)
    }

    // ── 主区：功能框 ────────────────────────────────────────────────────
    /**
     * 一个功能一个框，框里只有名字和状态。
     *
     * 点开之后那一页才讲描述、阶段链和"为什么现在不能跑"，框里放这些只会让
     * 四个框挤成一堵墙。不能跑的时候也照样能点——那一页会把原因写清楚，
     * 把按钮做成死的，人只会觉得"点了没反应"。
     */
    /** 功能图标按 id 认；认不出的（以后新加的功能）给一张表，别让方块里空着。 */
    const FEATURE_ICON = {
      cleaning: 'sparkle',
      cashflow: 'layers',
      contra: 'link',
      entry_test: 'shield-check',
      bank_match: 'bank',
      cost: 'calculator',
    }

    function FeatureTile({ feature, state, active, onOpen }) {
      return h('button', {
        className: `jw-tile${state.disabled ? ' off' : ''}${active ? ' on' : ''}`
          + `${state.tone ? ` tone-${state.tone}` : ' tone-ready'}`,
        title: [feature.description, state.note].filter(Boolean).join(' · '),
        onClick: onOpen,
      },
      h('span', { className: 'jw-tile-icon', 'aria-hidden': 'true' },
        h(Icon, { name: FEATURE_ICON[feature.id] || 'table', size: 16 })),
      h('span', { className: 'jw-tile-body' },
        h('span', { className: 'jw-tile-title' }, feature.name),
        h('span', { className: chipClass(state) }, state.chip)))
    }

    // ── 右栏：任务 ──────────────────────────────────────────────────────
    /**
     * 环境卡：配一次就不动的东西，放主区左上角，不占右栏（右栏全是任务）。
     */
    function EnvCard({ t, env, onOpen }) {
      const ok = !!env?.ready?.model
      const torch = env?.packages?.torch?.version
      const venvOk = !!env?.venv?.ok
      // 三格规格：标签在上、等宽值在下。值里带上「Python 3.13.5」这种整串，
      // 眼睛一眼能对上，也不用再把两行文本在脑子里拼起来。
      const spec = (label, value) => h('div', { className: 'jw-env-spec' },
        h('span', { className: 'jw-env-spec-label' }, label),
        h('span', { className: 'jw-env-spec-value' }, value))
      // 配好之后它就是一条状态：首页首屏要让给「资料」。没配好才把三格规格摆出来，
      // 因为那时候眼睛要看的是「还缺什么」。
      if (ok) {
        return h('section', { className: 'jw-card jw-env jw-env-compact' },
          h('header', null,
            h('h3', null, t('envTab')),
            h('span', { className: 'jw-chip on' }, t('envReady')),
            h('span', { className: 'jw-env-sum' },
              `Python ${env?.pythonVersion || '—'} · venv · torch ${torch || '—'}`
              + `${env?.torchCuda ? `（CUDA ${env.torchCuda}）` : ''}`),
            h('span', { className: 'jw-spacer' }),
            h('button', { className: 'jw-btn jw-btn-ghost', onClick: onOpen }, t('open'))))
      }
      return h('section', { className: 'jw-card jw-env' },
        h('header', null,
          h('h3', null, t('envTab')),
          h('span', { className: `jw-chip${ok ? ' on' : ' warn'}` },
            !env ? t('connectingShort') : ok ? t('envReady') : t('envNotReady')),
          h('span', { className: 'jw-spacer' }),
          // 没配好时「去配置」是这一页唯一该点的东西：给它主按钮的分量
          h('button', { className: `jw-btn${ok ? ' jw-btn-ghost' : ' jw-btn-primary'}`,
            onClick: onOpen }, ok ? t('open') : t('fix'))),
        spec(t('envSpecPython'), `Python ${env?.pythonVersion || '—'}`),
        spec(t('envSpecVenv'), ['venv',
          h(Icon, { key: 'venv', name: venvOk ? 'check' : 'x', size: 13,
            className: venvOk ? 'jw-ok' : 'jw-bad' })]),
        spec(t('envSpecTorch'),
          `torch ${torch || '—'}${env?.torchCuda ? `（CUDA ${env.torchCuda}）` : ''}`))
    }

    // ── 工作区：资料 + 它名下的运行记录 ──────────────────────────────
    /**
     * 新建工作区 / 给已有工作区加一份资料。
     *
     * 顺序：选「这批是什么」（资料类型）→ 拖入文件 → 按这类资料的门槛配字段
     * → 资料卡进工作区。**字段门槛不在这写**：`kinds[].required` 是所有功能声明
     * 的并集（`features/declarations.py` 的 `gate_of`），页面只是照着问。
     *
     * 同类型只能有一份（用户拍板）：已经有这类资料，卡片上直接写「已添加」；
     * 要换数据就新建工作区，不做替换 / 追加两套分支。
     */
    function DatasetAdd({ api, t, kinds, features, task,
                          onCreated, onCancel, onError, setBusy, busy, preset, ai }) {
      // 加资料：**先上传，再扫全部 Sheet**，按完整列名分组；每组单独选类型、配映射。
      // 类型贴在组上，不贴文件：一份文件里可以同时有序时账、流水、说明页。
      // 建工作区和加资料是两件事：这里只往已有工作区里加，空工作区由 WorkspaceCreate 建。
      const [staged, setStaged] = useState(preset?.staged || null)
      const [scan, setScan] = useState(preset?.scan || null)
      const [groups, setGroups] = useState(preset?.groups || [])
      const [working, setWorking] = useState(preset?.working || "")
      const [drag, setDrag] = useState(false)
      const [align, setAlign] = useState(preset?.align || null)
      const isAi = !!ai
      const taskIdValue = task?.id || ""
      const [aiBatch, setAiBatch] = useState(preset?.aiBatch || "")
      const [aiDir, setAiDir] = useState(preset?.aiDir || "")
      const [aiStatus, setAiStatus] = useState(preset?.aiStatus || (isAi ? "idle" : ""))
      const [aiPrompt, setAiPrompt] = useState(preset?.aiPrompt || "")
      const [aiState, setAiState] = useState(preset?.aiState || null)
      const [aiCopied, setAiCopied] = useState(false)
      const [aiResuming, setAiResuming] = useState(false)
      const boot = useRef(false)
      const resumeBoot = useRef(false)
      // 两个动作各有一个 input：文件 / 整个文件夹。按钮点它们，卡片点文件那个。
      const fileInput = useRef(null)
      const folderInput = useRef(null)

      const kindOf = useCallback(
        (id) => (kinds || []).find((item) => item.id === id) || null, [kinds])
      const taken = new Set((task && task.kinds) || [])
      const keyOf = (sheet) => `${sheet.file}\u0000${sheet.name || ""}`
      const baseName = (path) => String(path || "").split(/[\\/]/).pop()
      const fieldsOf = (keys, labels) => (keys || []).map((key, index) => ({
        key, label: (labels || [])[index] || key,
      }))

      /** Python scan 的 sheets + groups → 页面可编辑的组；重扫时按组 / 表延续已配的东西。 */
      const groupsFromScan = useCallback((value, previous = []) => {
        const oldById = new Map(previous.map((group) => [group.id, group]))
        const oldBySheet = new Map()
        for (const group of previous) {
          for (const sheet of group.sheets || []) oldBySheet.set(keyOf(sheet), group)
        }
        return (value?.groups || []).map((group) => {
          const sheets = (value.sheets || [])
            .filter((item) => item.group === group.group)
            .map((item) => ({
              file: item.file,
              path: item.path,
              name: item.sheet || "",
              header_row: item.header_row === undefined ? 0 : item.header_row,
              header_rows: item.header_rows || 1,
              include: (item.columns || []).length > 0,
              hidden: !!item.hidden,
              columns: item.columns || [],
              samples: item.samples || [],
              // 表头区找到的本方账号（列里没有账号时后端会给）
              account: item.account || null,
              // 按值认出的收支方向列 / 按方向取交易方（值级识别，另有映射）
              direction: item.direction || null,
              party: item.party || null,
              confident: item.confident !== false,
              reason: item.reason || "",
              read_row: item.header_row === undefined ? 0 : item.header_row,
            }))
          const carry = oldById.get(group.id)
            || (sheets.length ? oldBySheet.get(keyOf(sheets[0])) : null)
          const columns = new Set(group.columns || [])
          const mapping = {}
          const dropped = []
          // 保留列名（账号(标题区) / 对方名称(按方向)）不是真列，重扫时不能被过滤掉
          const reserved = new Set(Object.values(carry?.sources || {})
            .map((item) => item && item.column).filter(Boolean))
          for (const column of carry?.synthetic || []) reserved.add(String(column))
          for (const [key, column] of Object.entries(carry?.mapping || {})) {
            if (columns.has(column) || reserved.has(column)) {
              mapping[key] = column
            } else {
              dropped.push(key)
            }
          }
          return {
            id: group.id,
            group: group.group,
            signature: group.signature || "",
            columns: group.columns || [],
            sheets,
            accounts: group.accounts || [],
            account_conflict: !!group.account_conflict,
            account_by_sheet: group.account_by_sheet === undefined
              ? undefined : !!group.account_by_sheet,
            account_ambiguous: !!group.account_ambiguous,
            column_stats: group.column_stats || null,
            direction: group.direction || null,
            direction_conflict: !!group.direction_conflict,
            party: group.party || null,
            party_conflict: !!group.party_conflict,
            kind: carry?.kind || "",
            mapping,
            sources: carry?.sources || {},
            required: carry?.required || [],
            required_labels: carry?.required_labels || [],
            optional: carry?.optional || [],
            optional_labels: carry?.optional_labels || [],
            expanded: carry?.expanded !== false,
            sheetsOpen: carry?.sheetsOpen === true,
            optionalOpen: carry?.optionalOpen === true,
            synthetic: carry?.synthetic || [],
            history: carry?.history || [],
            autoMapping: carry?.autoMapping || {},
            aiBase: carry?.aiBase || null,
            aiNote: carry?.aiNote || "",
            aiIgnored: carry?.aiIgnored === true,
            error: dropped.length && carry?.kind
              ? `重扫后这些字段的原映射列已不存在，请重新选择：${dropped.join("、")}`
              : "",
          }
        })
      }, [])

      useEffect(() => {
        if (boot.current) return
        boot.current = true
        if (!groups.length && scan) setGroups(groupsFromScan(scan, []))
      }, [groups.length, scan, groupsFromScan])

      const patchGroup = (id, patch) => setGroups((current) => current.map((group) => (
        group.id === id ? { ...group, ...patch } : group)))

      const patchSheet = (id, key, patch) => setGroups((current) => current.map((group) => {
        if (group.id !== id) return group
        return {
          ...group,
          sheets: group.sheets.map((sheet) => (
            keyOf(sheet) === key ? { ...sheet, ...patch } : sheet)),
        }
      }))

      const scanFiles = useCallback(async (uploaded, previous = null, overrides = {}) => {
        setWorking("scan")
        onError("")
        try {
          const data = await api.post("/scan", {
            files: uploaded.map((file) => ({ path: file.path, name: file.name })),
            overrides,
          })
          const value = data.scan
          if (!value) throw new Error("后端没有返回扫描结果")
          setScan(value)
          setGroups((current) => groupsFromScan(value, previous || current))
          return value
        } catch (error) {
          onError(`${t("loadFailed")}: ${error.message}`)
          return null
        } finally {
          setWorking("")
        }
      }, [api, groupsFromScan, onError, t])

      /** 调 `/map` 拿这个组的字段元数据（必须/可选、合成列、自动建议、历史命中）。 */
      const fetchMapMeta = useCallback(async (group, kind) => {
        const accounts = group.accounts || []
        let account = ""
        if (accounts.length === 1 && !group.account_conflict
            && group.account_by_sheet !== false) {
          account = accounts[0]
        } else if (accounts.length > 1 && group.account_by_sheet === true
            && !group.account_ambiguous) {
          // 每张表各有自己的标题区账号：只是借这个提示选保留列，读表逐表兑现
          account = {
            ...accounts[0],
            by_sheet: true,
            values: accounts.map((item) => item.value),
          }
        }
        const direction = group.direction && !group.direction_conflict
          ? group.direction : null
        const party = group.party && !group.party_conflict ? group.party : null
        const data = await api.post("/map", {
          kind, columns: group.columns, account, direction, party,
          column_stats: group.column_stats || undefined,
        })
        const value = data.map || {}
        if (value.ok === false) throw new Error(value.error || "映射失败")
        return value
      }, [api])

      const metaFieldsOf = (value) => ({
        mapping: { ...(value?.mapping || {}) },
        sources: value?.sources || {},
        required: value?.required || [],
        required_labels: value?.required_labels || [],
        optional: value?.optional || [],
        optional_labels: value?.optional_labels || [],
        synthetic: value?.synthetic || [],
        history: value?.history || [],
        autoMapping: value?.mapping || {},
        expanded: true,
        error: "",
      })

      const stageFiles = useCallback(async (fileList) => {
        const all = Array.from(fileList || [])
        if (!all.length) return
        const list = all.filter((file) => ACCEPT_FILE.test(String(file?.name || "")))
        if (!list.length) {
          onError(t("noUsableFiles"))
          return
        }
        if (list.length > MAX_FILES) {
          onError(fill(t("tooManyFiles"), { n: MAX_FILES }))
          return
        }
        setWorking("upload")
        onError("")
        if (isAi) {
          let batchId = aiBatch
          let openedBatch = false
          try {
            if (!batchId) {
              const opened = await api.post("/intake/open", { task: task.id })
              batchId = opened.batch
              openedBatch = true
              setAiBatch(batchId)
              setAiDir(opened.dir || "")
            }
            setAiStatus("uploading")
            const uploaded = [...(staged?.files || [])]
            for (const file of list) {
              const result = await api.upload(file, task.id, batchId)
              if (result.ignored) continue
              uploaded.push({ name: result.name, path: result.path, bytes: result.bytes })
            }
            if (!uploaded.length) {
              await api.post("/intake/cancel", { task: task.id, batch: batchId }).catch(() => {})
              setAiBatch(""); setAiDir(""); setAiStatus("idle"); setStaged(null)
              onError(t("noUsableFiles"))
              return
            }
            setStaged({ files: uploaded })
            setWorking("scan")
            setAiStatus("scanning")
            const data = await api.post("/intake/scan", { task: task.id, batch: batchId })
            const stateDoc = data.state || {}
            setAiState(stateDoc)
            setScan(stateDoc.scan || null)
            setGroups(groupsFromScan(stateDoc.scan || { groups: [], sheets: [] }, []))
            setAiPrompt("")
            setAiStatus("scanned")
          } catch (error) {
            if (openedBatch && batchId) {
              await api.post("/intake/cancel", { task: task.id, batch: batchId }).catch(() => {})
              setAiBatch("")
            }
            setAiStatus("idle")
            onError(`${t("loadFailed")}: ${error.message}`)
          } finally {
            setWorking("")
          }
          return
        }
        try {
          const uploaded = []
          for (const file of list) uploaded.push(await api.upload(file, task.id))
          setStaged({ files: uploaded })
          await scanFiles(uploaded, groups)
        } catch (error) {
          onError(`${t("loadFailed")}: ${error.message}`)
        } finally {
          setWorking("")
        }
      }, [aiBatch, api, groups, isAi, onError, scanFiles, staged, t, task])

      /**
       * 放弃这次加资料：把已经传到服务端的临时批次一起删掉。
       * 不删的话 `_storage_jobs/.tasks/<ws>/uploads/` 会一直留着原件副本，
       * 反复试几轮就攒成几十份（保存成功 / 删工作区本来就会清，只有"放弃"这条路漏）。
       */
      const dropUploads = useCallback(() => {
        if (!task?.id) return
        api.post("/uploads/clear", { id: task.id }).catch(() => {})
      }, [api, task])

      const cancelAi = useCallback(async () => {
        if (aiBatch && task?.id) {
          try {
            await api.post("/intake/cancel", { task: task.id, batch: aiBatch })
          } catch { /* 批次可能已被清理 */ }
        }
        setAiBatch("")
        setAiDir("")
        setAiStatus("idle")
        setAiPrompt("")
        setAiState(null)
        setAiResuming(false)
        setStaged(null)
        setScan(null)
        setGroups([])
      }, [aiBatch, api, task])

      const closeDialog = useCallback(() => {
        if (isAi) {
          // 返回工作区只离开页面，不删草稿：AI 可能还在配置，或方案已就绪等确认。
          // 首页会列出未完成批次，点「查看方案 / 继续」能原样接上；明确丢弃走「取消」。
          onCancel?.()
        } else {
          dropUploads()
          onCancel?.()
        }
      }, [dropUploads, isAi, onCancel])

      const promptTextOf = () => aiPrompt || [
        `工作区「${task?.name || task?.id}」（${task?.id}）新上传了一批资料（批次 ${aiBatch}，目录 ${aiDir}）。`,
        '若工具列表里还没有 journal_intake_brief / journal_intake_rescan / journal_intake_submit，先调用 '
          + 'journal_load(group="intake") 加载 AI 上传所需工具（只影响当前会话）。',
        "先用 journal_intake_brief 拿字段组、字段契约和建议映射，判断每组的 kind"
          + "（ledger/bank/purchase/ignore）并配好 mapping，再用 journal_intake_submit 提交。",
        "探查原始表格：首选当前会话可用的 xl_* 工具（dsh-excel-use 是可选的第三方插件；"
          + "工具表里只有 xl_load 时先用它加载 xl 系列——xl_load 只是加载入口，不等于已经"
          + "用过 xl，加载后按实际需要真正调用 xl_*；没装、没挂或调用不了就跳过，"
          + "不影响流程，直接用其它可用方式即可）。",
        "xl 工具 + 自由发挥：xl 本身就可以批量盘点文件/工作簿/Sheet、看结构/表头/样例、"
          + "读值、查找/汇总等，能做什么、怎么组合都按实际需要来，不要人为限定它只做某类检查。"
          + "探查方式不设限、不规定分工：可以只用 xl，也可以把 xl 与 Python/openpyxl/pandas、"
          + "journal_inspect 或其它当前可用工具自由搭配；Python 不是必需，也不规定它专门负责"
          + "盘点文件或 Sheet。以可靠、高效地核实原表为准。"
          + "某种读取方式给出可疑结果（大面积空表、只读到极少行、列明显缺失）时，先换读取"
          + "方式或用另一工具交叉核实，例如 openpyxl read_only 可能受缓存 dimension 截断，"
          + "可 reset_dimensions() 或换普通模式/其它工具，不要直接据第一次盘点判空或下结论。"
          + "建议映射和历史命中也要核对原表实际值；可选字段、合成列在样本里为空或分布异常时，"
          + "按实际数据选更合适的真实列或说明风险。"
          + "读取批次目录里的原件自由，但不要直接改原件或绕过插件校验改草稿。",
        "如果 brief 的表头/列不可信（如 confident=false、只有一列、缺建议、warning 或解析失败），"
          + "先核实原始文件；若只是表头行或表头层数识别不对，用 journal_intake_rescan 提交"
          + "该表的 header_row / header_rows 修正，再用它返回的新 brief 配映射和提交，"
          + "不要为可修正的结构问题直接 ignore。",
        "只提交草稿，不要改工作区/不要调用保存；提交成功后提醒用户回到审计工作台该工作区的"
          + "「AI 上传」页确认方案并点「加入工作区」。确认契约确实表达不了、源数据缺失，"
          + "或修正结构后仍不自洽的，再标为 ignore 并在 note 里写清核实的依据；不要硬配错列。",
      ].join("\n")

      const askAi = useCallback(async () => {
        if (!isAi || !aiBatch || !task?.id || working) return
        setWorking("ask")
        onError("")
        setAiStatus("asking")
        try {
          const data = await api.post("/intake/ask", { task: task.id, batch: aiBatch })
          setAiPrompt(data.woke ? "" : (data.prompt || ""))
          setAiStatus("analyzing")
        } catch (error) {
          setAiStatus("scanned")
          onError(`${t("aiConfigFailed")}: ${error.message}`)
        } finally {
          setWorking("")
        }
      }, [aiBatch, api, isAi, onError, t, task, working])

      const applyProposal = useCallback(async (stateDoc) => {
        if (!stateDoc?.scan) return
        const base = groupsFromScan(stateDoc.scan, [])
        const proposed = new Map((stateDoc.proposal?.groups || [])
          .map((item) => [String(item.group_id || ""), item]))
        const next = await Promise.all(base.map(async (group) => {
          const prop = proposed.get(String(group.id || ""))
          if (!prop) return group
          const kind = String(prop.kind || "").trim() || "ignore"
          const info = {
            aiBase: { kind, mapping: { ...(prop.mapping || {}) } },
            aiNote: prop.note || "",
            aiIgnored: kind === "ignore",
          }
          if (kind === "ignore") {
            return { ...group, ...info, kind: "", mapping: {} }
          }
          try {
            const value = await fetchMapMeta(group, kind)
            const meta = metaFieldsOf(value)
            return {
              ...group, ...info,
              kind,
              mapping: { ...(prop.mapping || {}) },
              sources: meta.sources || {},
              required: meta.required || [],
              required_labels: meta.required_labels || [],
              optional: meta.optional || [],
              optional_labels: meta.optional_labels || [],
              synthetic: meta.synthetic || [],
              history: meta.history || [],
              autoMapping: meta.autoMapping || {},
              expanded: true,
              error: "",
            }
          } catch (error) {
            return {
              ...group, ...info, kind, mapping: { ...(prop.mapping || {}) },
              error: error.message,
            }
          }
        }))
        setGroups(next)
      }, [fetchMapMeta, groupsFromScan])

      /** 从服务端草稿恢复一批 AI 上传：扫描结果、文件、状态与已就绪方案一起接上。 */
      const loadBatchState = useCallback(async (batchId) => {
        if (!isAi || !task?.id || !batchId) return
        setAiResuming(true)
        onError("")
        try {
          const data = await api.get("/intake/state", { task: task.id, batch: batchId })
          let doc = data.state || {}
          if (!doc.batch) throw new Error(t("loadFailed"))
          setAiBatch(batchId)
          setAiDir(doc.dir || "")
          setStaged({ files: Array.isArray(doc.files) ? doc.files : [] })
          setAiState(doc)
          setAiPrompt("")
          let scanValue = doc.scan || null
          if (!scanValue && (doc.files || []).length) {
            setAiStatus("scanning")
            const scanned = await api.post("/intake/scan", { task: task.id, batch: batchId })
            const nextDoc = scanned.state || doc
            doc = { ...nextDoc, dir: nextDoc.dir || doc.dir || "" }
            setAiState(doc)
            scanValue = doc.scan || null
          }
          setScan(scanValue)
          setGroups(scanValue ? groupsFromScan(scanValue, []) : [])
          if (doc.status === "proposed" && doc.proposal) {
            await applyProposal(doc)
            setAiStatus("proposed")
          } else if (doc.status === "analyzing") {
            setAiStatus("analyzing")
          } else if (doc.status === "error") {
            setAiStatus("error")
            onError(doc.error || t("aiConfigFailed"))
          } else {
            setAiStatus("scanned")
          }
        } catch (error) {
          setAiStatus("error")
          setAiState((current) => ({ ...(current || {}), error: error.message }))
          onError(error.message)
        } finally {
          setAiResuming(false)
        }
      }, [api, applyProposal, groupsFromScan, isAi, onError, t, task?.id])

      // 页面重开 / 切去 AI 会话再回来：草稿还在就自动接上（优先已就绪方案），
      // 不再让「AI 已经配置完、工作区却还是空的」无处可找。
      useEffect(() => {
        if (!isAi || !task?.id || resumeBoot.current) return
        if (preset?.staged || preset?.scan || preset?.aiStatus) return
        resumeBoot.current = true
        ;(async () => {
          try {
            let batchId = String(preset?.aiBatch || aiBatch || "").trim()
            if (!batchId) {
              const data = await api.get("/intake/pending", { task: task.id })
              const list = Array.isArray(data.pending) ? data.pending : []
              let hit = null
              for (const status of ["proposed", "analyzing", "scanned", "uploaded"]) {
                hit = list.find((item) => item.status === status) || null
                if (hit) break
              }
              hit = hit || list[0] || null
              batchId = hit ? String(hit.batch || "") : ""
            }
            if (batchId) await loadBatchState(batchId)
          } catch (error) {
            onError(error.message)
          }
        })()
      }, [aiBatch, api, isAi, loadBatchState, onError, preset, task?.id])

      // 轮询 analyze 状态：每 2 秒问一次草稿；proposed 后停并预填，10 分钟无结果给出口。
      useEffect(() => {
        if (!isAi || !aiBatch || aiStatus !== "analyzing" || !taskIdValue) return undefined
        let stopped = false
        let timer = null
        const started = Date.now()
        const tick = async () => {
          if (stopped) return
          try {
            const data = await api.get("/intake/state", { task: taskIdValue, batch: aiBatch })
            if (stopped) return
            const stateDoc = data.state || {}
            setAiState(stateDoc)
            if (stateDoc.status === "proposed" && stateDoc.proposal) {
              setAiStatus("proposed")
              await applyProposal(stateDoc)
              return
            }
            if (stateDoc.status === "error") {
              setAiStatus("error")
              onError(stateDoc.error || t("aiConfigFailed"))
              return
            }
            if (Date.now() - started >= AI_TIMEOUT_MS) {
              setAiStatus("timeout")
              return
            }
            timer = window.setTimeout(tick, 2000)
          } catch {
            if (stopped) return
            if (Date.now() - started >= AI_TIMEOUT_MS) {
              setAiStatus("timeout")
              return
            }
            timer = window.setTimeout(tick, 2000)
          }
        }
        tick()
        return () => {
          stopped = true
          if (timer) window.clearTimeout(timer)
        }
      }, [aiBatch, aiStatus, applyProposal, api, isAi, onError, t, taskIdValue])

      /** 一组选类型：类型定了才出映射；纯函数，不再读文件。 */
      const chooseKind = useCallback(async (id, kind) => {
        if (!kind) {
          patchGroup(id, {
            kind: "", mapping: {}, required: [], required_labels: [],
            optional: [], optional_labels: [], sources: {}, error: "",
          })
          return
        }
        if (kind === "ledger"
            && groups.some((group) => group.id !== id && group.kind === "ledger")) {
          onError(t("oneLedgerGroup"))
          return
        }
        const group = groups.find((item) => item.id === id)
        if (!group) return
        setWorking(id)
        onError("")
        try {
          const value = await fetchMapMeta(group, kind)
          patchGroup(id, {
            kind,
            mapping: { ...(value.mapping || {}) },
            sources: value.sources || {},
            required: value.required || [],
            required_labels: value.required_labels || [],
            optional: value.optional || [],
            optional_labels: value.optional_labels || [],
            synthetic: value.synthetic || [],
            history: value.history || [],
            autoMapping: value.mapping || {},
            expanded: true,
            error: "",
          })
        } catch (error) {
          patchGroup(id, {
            kind, mapping: {}, required: [], required_labels: [],
            optional: [], optional_labels: [], error: error.message,
          })
          onError(`${t("loadFailed")}: ${error.message}`)
        } finally {
          setWorking("")
        }
      }, [fetchMapMeta, groups, onError, t])

      const setGroupField = (id, key, column) => setGroups((current) => current.map((group) => {
        if (group.id !== id) return group
        const mapping = { ...group.mapping }
        if (column) mapping[key] = column
        else delete mapping[key]
        return { ...group, mapping }
      }))

      /** 改表头行 → 带覆盖重扫（只读表头区）；分组变了就按同组 / 同表延续已配的类型。 */
      const rescanSheet = useCallback(async (id, sheet) => {
        if (!staged?.files?.length) return
        const overrides = {}
        overrides[`${baseName(sheet.path || sheet.file)}!${sheet.name || ""}`] = {
          header_row: Number(sheet.header_row),
          ...(Number(sheet.header_rows) > 1
            ? { header_rows: Number(sheet.header_rows) } : {}),
        }
        const value = await scanFiles(staged.files, groups, overrides)
        if (!value) {
          // 重读失败：表头行退回"上一次真读出来的行"，别拿着没读成功的行号去提交
          patchSheet(id, keyOf(sheet), { header_row: sheet.read_row })
        }
      }, [groups, scanFiles, staged])

      const dropZone = () => h("div", { className: "jw-dropzone" },
        // 两个隐藏 input 是卡片的**兄弟**，不是子元素——别挪进去。
        // `input.click()` 派发的 click 会冒泡：input 挂在卡片里时，点「选择文件夹」
        // → 程序化 click 冒回卡片 → 卡片 onClick 又点了「选文件」，最后弹出来的是
        // 文件框，看着就像"文件夹按钮只能选文件"。
        h("input", {
          ref: fileInput,
          type: "file", accept: ".xlsx,.xls,.xlsm,.csv", multiple: true,
          disabled: !!working, style: { display: "none" },
          onChange: (event) => {
            stageFiles(event.target.files)
            event.target.value = ""
          },
        }),
        // 整张卡片点一下就选文件。两个动作（文件 / 文件夹）各有一个显式按钮：
        // 按钮自己 stopPropagation，点按钮不会再连带卡片的点击。
        h("div", {
          className: `jw-drop${drag ? " drag" : ""}${working ? " busy" : ""}`,
          onClick: () => { if (!working) fileInput.current?.click() },
          onDragOver: (event) => { event.preventDefault(); setDrag(true) },
          onDragLeave: () => setDrag(false),
          onDrop: async (event) => {
            event.preventDefault()
            setDrag(false)
            const files = await filesFromDrop(event.dataTransfer)
            stageFiles(files)
          },
        },
        h("span", { className: "jw-drop-mark" },
          h(Icon, { name: working ? "loader" : "upload", size: 18,
            className: working ? "spin" : "" })),
        h("span", { className: "jw-drop-text" },
          h("span", { className: "jw-drop-title" }, working === "upload"
            ? (isAi ? t("aiUploading") : t("uploading"))
            : working ? (isAi ? t("aiScanning") : t("scanning")) : t("dropTitle")),
          h("span", { className: "jw-muted jw-small" },
            isAi ? t("aiSelectHint") : t("uploadHintAny")),
          // 两个动作摆在同一行、分量一样：文件夹以前掉到卡片外面那一行「也可以：…」，
          // 读起来像 afterthought，而它其实是多份流水最常用的入口
          h("span", { className: "jw-drop-actions" },
            h("button", {
              type: "button", className: "jw-btn jw-btn-tiny",
              disabled: !!working,
              onClick: (event) => {
                event.preventDefault()
                event.stopPropagation()
                fileInput.current?.click()
              },
            }, h(Icon, { name: "upload", size: 13 }), t("chooseFiles")),
            h("button", {
              type: "button", className: "jw-btn jw-btn-tiny",
              disabled: !!working, title: t("folderHint"),
              onClick: (event) => {
                event.preventDefault()
                event.stopPropagation()
                folderInput.current?.click()
              },
            }, h(Icon, { name: "folder", size: 13 }), t("chooseFolder"))))),
        h("input", {
          ref: folderInput,
          type: "file", accept: ".xlsx,.xls,.xlsm,.csv", multiple: true,
          disabled: !!working,
          webkitdirectory: "", directory: "", style: { display: "none" },
          onChange: (event) => {
            stageFiles(event.target.files)
            event.target.value = ""
          },
        }))

      /** 组里的字段映射：一个组一套，改一次全组生效。 */
      /** 保留列名的人话：账号来自标题区 / 收支按方向折算 / 交易方按方向取。 */
      const sourceText = (key, src) => {
        if (!src || !src.column) return ""
        if (key === "account") {
          return fill(t("preambleSource"),
            { label: src.label || "", value: src.value || "" })
        }
        if (key === "income" || key === "expense") {
          if (src.basis === "sign") {
            const base = fill(t("derivedBySign"), { col: src.by || "" })
            return src.assumed ? `${base}（全正数按收入）` : base
          }
          const values = (src.values || []).join(" / ")
          const base = fill(t("derivedBy"), { col: src.by || "" })
          return values ? `${base}：${values}` : base
        }
        if (key === "counterparty") {
          if (src.basis === "sign") {
            return fill(t("partyBySign"), {
              col: src.by || "", payer: src.income || "", payee: src.expense || "",
            })
          }
          return fill(t("partyByDirection"), {
            col: src.by || "", payer: src.income || "", payee: src.expense || "",
          })
        }
        return ""
      }

      /**
       * 这一列在前两行数据里长什么样：确认「选对没选对」比把列名再重复一遍有用。
       * 样本行按列补齐过（probe 里 `cells` 补到 `len(columns)`），所以下标对得上；
       * 只取前 8 列，再往后样本里就没有了。
       */
      const sampleOf = (group, column) => {
        if (!column) return ""
        const sheet = (group.sheets || []).find((item) => item.include
          && (item.columns || []).includes(column))
        if (!sheet) return ""
        const index = (sheet.columns || []).indexOf(column)
        const values = (sheet.samples || [])
          .map((row) => (Array.isArray(row) ? row[index] : ""))
          .filter((value) => value !== "" && value !== null && value !== undefined)
        return values.slice(0, 2).join(" / ")
      }

      const fieldRow = (group, field) => {
        const current = group.mapping[field.key] || ""
        const src = (group.sources || {})[field.key]
        const fromRule = !!src && current === src.column
        const note = fromRule ? sourceText(field.key, src) : ""
        // 保留列名（如「账号(标题区)」）不是真列：已经选上了，也要能出现在下拉里
        const columns = [...(group.columns || [])]
        for (const extra of group.synthetic || []) {
          if (!columns.includes(extra)) columns.push(extra)
        }
        if (current && !columns.includes(current)) columns.unshift(current)
        return h(React.Fragment, { key: field.key },
          h("span", { className: "jw-muted jw-small" }, field.label),
          h("select", {
            className: "jw-select",
            value: current,
            onChange: (event) => setGroupField(group.id, field.key, event.target.value),
          },
          h("option", { value: "" }, "—"),
          columns.map((column) => h("option", {
            key: column, value: column,
          }, fromRule && column === current ? `${column}（${note}）` : column))),
          h("span", {
            className: "jw-muted jw-small jw-map-sample",
            title: fromRule ? note : sampleOf(group, current),
          }, fromRule ? note : sampleOf(group, current)))
      }

      const mappingBlock = (group) => {
        if (!group.kind) {
          return h("div", { className: "jw-muted jw-small", style: { marginTop: 6 } },
            t("pickGroupHint"))
        }
        const required = fieldsOf(group.required, group.required_labels)
        const optional = fieldsOf(group.optional, group.optional_labels)
        const miss = required.filter((field) => !group.mapping[field.key])
        const used = new Set(Object.values(group.mapping || {}))
        const unused = (group.columns || []).filter((column) => !used.has(column))
        const open = group.expanded !== false
        const optOpen = group.optionalOpen === true
        return h("div", null,
          h("div", { className: "jw-maphead" },
            h("span", { className: `jw-chip${miss.length ? " warn" : " on"}` },
              miss.length
                ? `${t("reqMissing")} ${miss.length}`
                : `${t("reqDone")} ${required.length}/${required.length}`),
            miss.length > 0 && h("span", { className: "jw-muted jw-small" },
              miss.map((field) => field.label).join("、")),
            h("span", { className: "jw-spacer" }),
            h("button", {
              className: "jw-btn jw-btn-ghost jw-btn-tiny",
              "aria-expanded": open ? "true" : "false",
              onClick: () => patchGroup(group.id, { expanded: !open }),
            }, h(Icon, { name: open ? "chevron-down" : "chevron-right", size: 13 }),
              open ? t("fold") : t("expand"))),
          (open || miss.length > 0) && h("div", { className: "jw-map" },
            required.map((field) => fieldRow(group, field)),
            optOpen && optional.map((field) => fieldRow(group, field))),
          // 可选字段默认收起：它们读表时已经自动认好了，人多半不会去动，
          // 而一组摊开六七个可选字段，页面就长了一倍
          open && optional.length > 0 && h("button", {
            className: "jw-btn jw-btn-ghost jw-btn-tiny jw-optbtn",
            "aria-expanded": optOpen ? "true" : "false",
            onClick: () => patchGroup(group.id, { optionalOpen: !optOpen }),
          }, h(Icon, { name: optOpen ? "chevron-down" : "chevron-right", size: 13 }),
            optOpen ? t("foldOptional") : fill(t("showOptional"), { n: optional.length })),
          unused.length > 0 && h("div", { className: "jw-unused" },
            h("b", null, `${unused.length} ${t("unusedCols")}`),
            unused.slice(0, 8).map((column) => h("span", {
              key: column, className: "jw-tag",
            }, column)),
            unused.length > 8
              && h("span", null, `${t("andMore")} ${unused.length} ${t("cols")}`),
            h("div", { className: "jw-unused-hint" }, t("unusedHint"))),
          group.error && h("div", { className: "jw-banner err" },
            h(Icon, { name: "alert", size: 14 }), h("span", null, group.error)))
      }

      /**
       * 组里的表清单：默认只摆前几张，其余收在「展开全部」后面。
       *
       * 12 个月的流水就是 12 行，原来一张表一行全摊开，把下面的字段映射挤到
       * 屏幕外面去了——而人真正要配的是映射，表头行只在探测没把握时才要逐张看。
       * 上面那一行先报总数和「几张待确认」，要看再展开。
       */
      const SHEETS_SHOWN = 4
      const sheetsBlock = (group) => {
        const sheets = group.sheets || []
        const included = sheets.filter((sheet) => sheet.include).length
        const pending = sheets.filter((sheet) => !sheet.confident
          || !sheet.columns.length).length
        const open = sheets.length <= SHEETS_SHOWN || group.sheetsOpen === true
        const shown = open ? sheets : sheets.slice(0, SHEETS_SHOWN)
        return h("div", { className: "jw-sheets" },
          // 只有一张表时不摆这一行：卡片头上已经写着「1 张表」了
          sheets.length > 1 && h("div", { className: "jw-sheets-head" },
            h("span", { className: "jw-muted jw-small" },
              fill(t("groupSheets"), { n: sheets.length })),
            h("span", { className: "jw-muted jw-small" },
              fill(t("sheetsIncluded"), { n: included })),
            pending > 0 && h("span", { className: "jw-chip warn" },
              fill(t("sheetsPending"), { n: pending })),
            h("span", { className: "jw-spacer" }),
            sheets.length > SHEETS_SHOWN && h("button", {
              className: "jw-btn jw-btn-ghost jw-btn-tiny",
              "aria-expanded": open ? "true" : "false",
              onClick: () => patchGroup(group.id, { sheetsOpen: !open }),
            }, h(Icon, { name: open ? "chevron-down" : "chevron-right", size: 13 }),
              open ? t("fold") : fill(t("showAllSheets"), { n: sheets.length }))),
          shown.map((sheet) => {
            const key = keyOf(sheet)
            const bad = !sheet.columns.length
            const label = sheet.name
              ? `${sheet.file || ""} · ${sheet.name}`
              : (sheet.file || t("sheetName"))
            return h("div", { key, className: `jw-sheetrow${bad ? " off" : ""}` },
              h("label", { className: "jw-sheetrow-name", title: label },
                h("input", {
                  type: "checkbox", checked: !!sheet.include && !bad,
                  disabled: bad,
                  onChange: (event) => patchSheet(group.id, key, {
                    include: event.target.checked,
                  }),
                }),
                h("span", null, label)),
              h("span", { className: "jw-sheetrow-head" },
                t("headerRow"),
                h("input", {
                  className: "jw-input", type: "number", min: 0,
                  value: sheet.header_row,
                  disabled: bad,
                  onChange: (event) => patchSheet(group.id, key, {
                    header_row: Number(event.target.value),
                  }),
                  onBlur: (event) => {
                    if (Number(event.target.value) !== sheet.read_row) {
                      rescanSheet(group.id, {
                        ...sheet, header_row: Number(event.target.value),
                      })
                    }
                  },
                })),
              h("span", { className: "jw-sheetrow-flags" },
                sheet.hidden && h("span", { className: "jw-chip" }, t("hiddenSheet")),
                sheet.confident
                  ? h("span", { className: "jw-chip on" }, t("sheetOk"))
                  : h("span", { className: "jw-chip warn" }, t("sheetCheck"))),
              h("span", { className: "jw-sheetrow-cols" },
                bad ? (sheet.reason || "没有列名") : `${sheet.columns.length} 列`))
          }))
      }

      const groupCard = (group) => {
        const included = group.sheets.filter((sheet) => sheet.include).length
        // 账只允许一组表头：已经有一组账时，别的组不能再选账
        const ledgerTaken = taken.has("ledger")
          || groups.some((item) => item.id !== group.id && item.kind === "ledger")
        return h("div", { key: group.id, className: "jw-filecard" },
          h("div", { className: "jw-row" },
            h(Icon, { name: "table", size: 15 }),
            h("strong", null, `${group.columns.length} 列`),
            h("span", { className: "jw-muted jw-small" },
              fill(t("groupSheets"), { n: group.sheets.length })),
            h("span", { className: "jw-spacer" }),
            h("select", {
              className: "jw-select", value: group.kind || "",
              onChange: (event) => chooseKind(group.id, event.target.value),
            },
            h("option", { value: "" }, t("ignoreGroup")),
            (kinds || []).map((item) => h("option", {
              key: item.id, value: item.id,
              disabled: taken.has(item.id)
                || (item.id === "ledger" && ledgerTaken),
            }, `${item.label}${taken.has(item.id) ? ` · ${t("kindAdded")}` : ""}`)))),
          h("div", { className: "jw-muted jw-small", style: { marginTop: 4 } },
            group.columns.slice(0, 8).join(" · ")
            + (group.columns.length > 8 ? " …" : "")),
          (group.aiIgnored || group.aiNote) && h("div", {
            className: "jw-ai-marks",
          },
          group.aiIgnored && h("span", { className: "jw-ai-mark" }, t("aiIgnoreHint")),
          group.aiNote && h("span", { className: "jw-ai-mark history" },
            `${t("aiNote")}：${group.aiNote}`)),
          (group.history || []).length > 0 && h("div", { className: "jw-ai-marks" },
            h("span", { className: "jw-ai-mark history" }, fill(t("aiHistory"), {
              text: group.history.map((item) => (
                `${item.kind} · ${item.source === "ai-confirmed" ? "AI 确认" : "人工"} · ×${item.hits || 0}`))
                .join("；"),
            })),
            group.history.some((item) => item.kind === group.kind
              && JSON.stringify(item.mapping || {}) === JSON.stringify(group.mapping || {}))
              && h("span", { className: "jw-ai-mark history" }, t("aiFromHistory"))),
          (group.accounts || []).length > 0 && h("div", {
            className: "jw-muted jw-small", style: { marginTop: 4 },
          }, group.account_conflict
            ? `表头区找到 ${group.accounts.length} 个账号：`
              + group.accounts.map((item) => `${item.value}（${item.label}）`).join("、")
              + (group.account_by_sheet
                ? "；表内没有账号列时，按各表标题区账号分别读取"
                : "；列里有账号时以列为准")
            : `表头区账号：${group.accounts[0].value}（${group.accounts[0].label}）`),
          group.direction && !group.direction_conflict && h("div", {
            className: "jw-muted jw-small", style: { marginTop: 4 },
          }, group.direction.basis === "sign"
            ? (group.direction.assumed
              ? t("directionAssumedHint")
              : fill(t("directionSignHint"), { col: group.direction.column }))
            : fill(t("directionHint"), {
              col: group.direction.column,
              values: [...(group.direction.income || []),
                ...(group.direction.expense || [])].join("/"),
            })),
          group.party && !group.party_conflict && h("div", {
            className: "jw-muted jw-small", style: { marginTop: 4 },
          }, fill(t("partyHint"), {
            payer: group.party.income, payee: group.party.expense,
          })),
          sheetsBlock(group),
          mappingBlock(group),
          group.kind && included === 0
            && h("div", { className: "jw-chip warn", style: { marginTop: 6 } },
              t("groupNeedSheet")))
      }

      // 配好的组：选了类型、至少一张表参与、必须字段齐
      const selected = groups.filter((group) => group.kind
        && group.sheets.some((sheet) => sheet.include))
      const gaps = []
      for (const group of selected) {
        const required = fieldsOf(group.required, group.required_labels)
        const groupLabel = kindOf(group.kind)?.label || group.kind
        for (const field of required) {
          if (!group.mapping[field.key]) {
            gaps.push({ key: `${group.id}:${field.key}`,
                        label: `${groupLabel}：${field.label}`, n: 1 })
          }
        }
      }
      const ledgerCount = selected.filter((group) => group.kind === "ledger").length
      const oneLedger = ledgerCount <= 1
      const canCreate = !!selected.length && gaps.length === 0
        && oneLedger && !working && (!isAi || aiStatus === "proposed")

      const flowAt = working === "upload" || working === "scan" ? 1
        : canCreate ? 3
          : groups.length ? 2
            : staged ? 1 : 0
      const flowSteps = [
        { key: "flowUpload", meta: staged
          ? fill(t("stagedFiles"), { n: staged.files.length }) : "" },
        { key: "flowScan", meta: groups.length
          ? fill(t("flowGroups"), { n: groups.length }) : "" },
        { key: "flowFields", meta: selected.length
          ? (gaps.length ? fill(t("flowGaps"), { n: gaps.length }) : t("reqDone")) : "" },
        { key: "flowCreate", label: t("addToWorkspace"),
          meta: canCreate ? t("flowReadyOne") : "" },
      ]
      const flow = () => h("ol", { className: "jw-stepper jw-flow" },
        flowSteps.map((step, index) => h("li", {
          key: step.key,
          className: `jw-stepitem${index < flowAt ? " done" : index === flowAt ? " running" : ""}`,
        },
        h("span", { className: "jw-stepnode" },
          index < flowAt ? h(Icon, { name: "check", size: 12 }) : String(index + 1)),
        h("span", { className: "jw-stepbody" },
          h("span", { className: "jw-steplabel" }, step.label || t(step.key)),
          h("span", { className: "jw-stepmeta" }, step.meta)),
        index < flowSteps.length - 1 && h("span", { className: "jw-stepconn" }))))

      const cleanMappingOf = (mapping) => {
        const out = {}
        for (const [key, value] of Object.entries(mapping || {})) {
          if (value === undefined || value === null) continue
          const column = String(value).trim()
          if (column) out[String(key).trim()] = column
        }
        return out
      }
      const mapSig = (mapping) => JSON.stringify(
        Object.keys(cleanMappingOf(mapping)).sort()
          .map((key) => [key, cleanMappingOf(mapping)[key]]))

      /** 最终提交是否与 AI 方案一致（含忽略组、参与表与表头行）→ source=ai-confirmed。 */
      const aiUnchanged = () => {
        if (!isAi) return false
        const baseScan = aiState?.scan || scan
        const proposed = aiState?.proposal?.groups || []
        const scanGroups = baseScan?.groups || []
        if (!proposed.length || !scanGroups.length) return false
        const propBy = new Map(proposed.map((item) => [String(item.group_id || ""), item]))
        const finalBy = new Map(groups.map((group) => [String(group.id || ""), group]))
        for (const scanGroup of scanGroups) {
          const sid = String(scanGroup.id || "")
          const prop = propBy.get(sid)
          if (!prop) return false
          const finalGroup = finalBy.get(sid)
          const propKind = String(prop.kind || "").trim() || "ignore"
          const finalKind = String(finalGroup?.kind || "").trim() || "ignore"
          if (propKind !== finalKind) return false
          if (propKind !== "ignore"
              && mapSig(prop.mapping) !== mapSig(finalGroup?.mapping)) {
            return false
          }
          const origSheets = (baseScan?.sheets || []).filter((item) => (
            String(item.group_id || "") === sid || item.group === scanGroup.group))
          const expected = new Map(origSheets.map((item) => [
            `${item.file}\u0000${item.sheet || ""}`, item]))
          if ((finalGroup?.sheets || []).length !== origSheets.length) return false
          for (const sheet of finalGroup?.sheets || []) {
            const orig = expected.get(`${sheet.file}\u0000${sheet.name || ""}`)
            if (!orig) return false
            if (Number(sheet.header_row ?? 0) !== Number(orig.header_row ?? 0)) return false
            const origInclude = (orig.columns || []).length > 0 && !orig.error
            if (!!sheet.include !== !!origInclude) return false
          }
        }
        return true
      }

      const create = async () => {
        if (!canCreate) return
        setBusy(true)
        onError("")
        try {
          const payloadGroups = selected.map((group) => ({
            kind: group.kind,
            signature: group.signature,
            columns: group.columns,
            mapping: group.mapping,
            sheets: group.sheets.filter((sheet) => sheet.include).map((sheet) => ({
              file: sheet.path || sheet.file,
              name: sheet.name,
              header_row: sheet.header_row,
              header_rows: sheet.header_rows,
              include: true,
              hidden: sheet.hidden,
              columns: sheet.columns,
            })),
          }))
          const data = await api.post("/tasks", {
            id: task.id,
            groups: payloadGroups,
            ...(isAi ? { source: aiUnchanged() ? "ai-confirmed" : "manual" } : {}),
          })
          setGroups([])
          setScan(null)
          setStaged(null)
          const unknown = (data.task.datasets || [])
            .filter((item) => item.kind === "ledger")
            .flatMap((item) => item.unknown || [])
          // 归一化之后还有对不上的科目：先停下让人对一遍（这一步改的是全局别名表，
          // 所以只在配账时问，跑起来之后再问就晚了）
          if (unknown.length) {
            setAlign({ task: data.task, standard: data.task.standard || [], picks: {} })
            return
          }
          await onCreated(data.task)
        } catch (error) {
          onError(`${t("taskCreate")}: ${error.message}`)
        } finally {
          setBusy(false)
        }
      }

      // 把选好的对应关系写进别名表，然后重新解析这份账（还剩的继续对）
      const applySubjects = async () => {
        if (!align) return
        const pairs = Object.fromEntries(
          Object.entries(align.picks).filter(([, target]) => target))
        if (!Object.keys(pairs).length) return
        setBusy(true)
        onError("")
        try {
          const data = await api.post("/tasks/subjects", { id: align.task.id, pairs })
          const unknown = (data.task.datasets || [])
            .filter((item) => item.kind === "ledger")
            .flatMap((item) => item.unknown || [])
          if (unknown.length) {
            setAlign({
              ...align, task: data.task,
              standard: data.task.standard || align.standard, picks: {},
            })
          } else {
            setAlign(null)
            await onCreated(data.task)
          }
        } catch (error) {
          onError(`${t("alignFailed")}: ${error.message}`)
        } finally {
          setBusy(false)
        }
      }
      const skipAlign = () => {
        const saved = align?.task
        setAlign(null)
        if (saved) onCreated(saved)
      }

      if (align) {
        const rows = align.task.unknown || []
        const picked = Object.values(align.picks || {}).filter(Boolean).length
        return h("div", { className: "jw-card" },
          h("header", null,
            h("h3", null, t("alignTitle")),
            h("span", { className: "jw-muted jw-small" }, align.task.name),
            h("span", { className: "jw-spacer" }),
            h("span", { className: `jw-chip${picked ? " on" : " warn"}` },
              fill(t("alignProgress"), { picked, total: rows.length }))),
          h("p", { className: "jw-muted jw-small jw-alignhint" }, t("alignHint")),
          h("div", { className: "jw-alignlist" },
            rows.map((item) => {
              const raw = (item.raw_names || []).filter((name) => name !== item.name)
              return h("div", { key: item.name, className: "jw-alignrow" },
                h("div", { className: "jw-alignrow-name" },
                  h("span", null, item.name),
                  raw.length > 0 && h("span", { className: "jw-muted jw-small" }, raw.join(" / "))),
                h("span", { className: "jw-muted jw-small jw-alignrow-n" },
                  fill(t("alignVouchers"), { n: item.vouchers })),
                h("select", {
                  className: "jw-select",
                  value: align.picks[item.name] || "",
                  onChange: (event) => setAlign((current) => ({
                    ...current,
                    picks: { ...current.picks, [item.name]: event.target.value },
                  })),
                },
                h("option", { value: "" }, t("alignPick")),
                (align.standard || []).map((name) => h("option", { key: name, value: name }, name))))
            })),
          h("div", { className: "jw-actions" },
            h("button", {
              className: "jw-btn jw-btn-primary",
              disabled: !!busy || !picked,
              onClick: applySubjects,
            }, busy ? t("creating") : t("alignApply")),
            h("button", {
              className: "jw-btn jw-btn-ghost", disabled: !!busy, onClick: skipAlign,
            }, t("alignSkip"))))
      }

      // 后端还是旧版本（`/features` 没带 kinds）：页面画不出类型选择，
      // 也没法算门槛。直接说清楚要重启插件，别让人对着一片空白猜。
      if (!(kinds || []).length) {
        return h("div", { className: "jw-card" },
          h("header", null,
            h("h3", null, fill(t("addDataset"), { name: task.name })),
            h("span", { className: "jw-spacer" }),
            onCancel && h("button", {
              className: "jw-btn jw-btn-ghost jw-btn-tiny",
              onClick: () => { dropUploads(); onCancel() },
            }, t("back"))),
          h("div", { className: "jw-banner err" },
            h(Icon, { name: "alert", size: 15 }),
            h("span", null, t("kindsMissing"))))
      }

      /** 一份资料的卡：已经在这个工作区里。 */
      const datasetCard = ({ kindId, files, rows, mapping }) => {
        const target = kindOf(kindId)
        const fields = Object.keys(mapping || {}).length
        // 流水一加就是十几份文件，全列出来会把这一行撑成一条、还把统计挤成竖排。
        // 只报首份 + 份数，全名留在悬停里（工作区栏和详情页也看得到）
        const names = files.map((file) => file.name)
        const filesText = names.length > 1
          ? `${names[0]} ${fill(t("filesMore"), { n: names.length })}`
          : (names[0] || "")
        return h("div", { key: kindId, className: "jw-datarow", title: names.join(" · ") },
          h(Icon, { name: KIND_ICON[kindId] || "table", size: 16 }),
          h("span", { className: "jw-datarow-name" }, target?.label || kindId),
          h("span", { className: "jw-muted jw-small jw-datarow-files" }, filesText),
          h("span", { className: "jw-datarow-stats" }, [
            rows ? `${fmtNumber(rows)} ${t("rows")}` : "",
            fields ? `${fields} ${t("fieldsShort")}` : t("fieldsAutoShort"),
          ].filter(Boolean).join(" · ")))
      }

      const scanSummaryOf = (value) => {
        const groupList = value?.groups || []
        const sheetList = value?.sheets || []
        const warnings = []
        for (const item of sheetList) {
          const label = item.sheet ? `${item.file} · ${item.sheet}` : (item.file || "")
          if (item.error) warnings.push(`${label}：${item.error}`)
          else if (!(item.columns || []).length) warnings.push(`${label}：${item.reason || "没有列名"}`)
          else if (item.confident === false) {
            warnings.push(`表头置信度低：${label}（第 ${Number(item.header_row || 0) + 1} 行）`)
          } else if (item.reason) warnings.push(`${label}：${item.reason}`)
        }
        for (const group of groupList) {
          if (group.account_conflict && !group.account_by_sheet) {
            warnings.push(`表头区有多个不同账号：${(group.accounts || []).map((item) => item.value).join("、")}`)
          }
          if (group.direction_conflict) warnings.push("组内不同表的收支方向列不一致")
          if (group.party_conflict) warnings.push("组内不同表的交易方列不一致")
        }
        return { groups: groupList.length, sheets: sheetList.length, warnings: [...new Set(warnings)] }
      }

      const copyAiText = async (text) => {
        try {
          await navigator.clipboard.writeText(text)
          setAiCopied(true)
          window.setTimeout(() => setAiCopied(false), 2000)
        } catch {
          // 剪贴板不可用：文本仍在 pre 里，人可以手动选
        }
      }

      const promptBlock = (text) => h("div", { style: { marginTop: 4 } },
        h("div", { className: "jw-muted jw-small" }, t("aiPromptTitle")),
        h("pre", { className: "jw-ai-prompt" }, text),
        h("div", { className: "jw-actions", style: { marginTop: 6 } },
          h("button", {
            type: "button", className: "jw-btn jw-btn-tiny",
            onClick: () => copyAiText(text),
          }, h(Icon, { name: "link", size: 13 }),
          aiCopied ? t("aiCopied") : t("aiCopyPrompt"))))

      const aiPanel = () => {
        if (!isAi) return null
        if (aiResuming) {
          return h("div", { className: "jw-ai-panel" },
            h("div", { className: "jw-ai-panel-head" },
              h(Icon, { name: "loader", size: 15, className: "spin" }),
              h("span", { className: "jw-chip warn" }, t("aiResuming"))))
        }
        if (aiStatus === "idle" || aiStatus === "uploading" || aiStatus === "scanning") {
          return null
        }
        const summary = scanSummaryOf(scan)
        const prompt = promptTextOf()
        const showPrompt = aiStatus === "timeout"
          || (["asking", "analyzing", "error", "scanned"].includes(aiStatus) && !!aiPrompt)
        const warnings = aiStatus === "proposed"
          ? (aiState?.validation?.warnings || [])
          : []
        const chip = (() => {
          if (aiStatus === "scanned") {
            return h("span", {
              className: `jw-chip${summary.groups > 0 ? " on" : " warn"}`,
            }, fill(t("aiScanned"), { groups: summary.groups, sheets: summary.sheets }))
          }
          if (aiStatus === "asking" || aiStatus === "analyzing") {
            return h("span", { className: "jw-chip warn" },
              h(Icon, { name: "loader", size: 12, className: "spin" }),
              ` ${t("aiAnalyzing")}`)
          }
          if (aiStatus === "timeout") return h("span", { className: "jw-chip warn" }, t("aiTimeoutChip"))
          if (aiStatus === "proposed") return h("span", { className: "jw-chip on" }, t("aiProposed"))
          return h("span", { className: "jw-chip bad" }, t("aiConfigFailed"))
        })()
        const actions = []
        if (aiStatus === "scanned") {
          actions.push(h("button", {
            key: "ask", className: "jw-btn jw-btn-primary jw-btn-tiny",
            disabled: !!working || summary.groups === 0,
            onClick: askAi,
          }, h(Icon, { name: "sparkle", size: 13 }), t("aiAskAi")))
        }
        if (["timeout", "error", "proposed", "asking", "analyzing"].includes(aiStatus)) {
          actions.push(h("button", {
            key: "reask", className: "jw-btn jw-btn-tiny",
            disabled: !!working, onClick: askAi,
          }, h(Icon, { name: "rotate-ccw", size: 13 }), t("aiReask")))
        }
        actions.push(h("button", {
          key: "cancel", className: "jw-btn jw-btn-ghost jw-btn-tiny",
          disabled: !!working && aiStatus !== "asking",
          onClick: () => { cancelAi().finally(() => onCancel?.()) },
        }, t("aiCancel")))
        return h("div", { className: "jw-ai-panel" },
          h("div", { className: "jw-ai-panel-head" },
            h(Icon, { name: "sparkle", size: 15 }),
            chip,
            h("span", { className: "jw-spacer" }),
            actions),
          aiStatus === "scanned" && (summary.groups === 0
            ? h("div", { className: "jw-muted jw-small" }, t("aiScanNone"))
            : h("div", null,
              h("div", { className: "jw-muted jw-small" }, t("aiScanHint")),
              h("ul", { className: "jw-ai-summary" },
                (scan?.groups || []).map((groupItem) => h("li", { key: groupItem.id },
                  `${(groupItem.columns || []).length} ${t("cols")} · `
                  + `${fill(t("groupSheets"), { n: (groupItem.sheets || []).length })}`
                  + `${(groupItem.columns || []).length
                    ? ` · ${groupItem.columns.slice(0, 6).join(" · ")}` : ""}`))),
              summary.warnings.length > 0 && h("div", { className: "jw-ai-marks" },
                summary.warnings.slice(0, 6).map((warning, index) => h("span", {
                  key: `${index}-${warning}`, className: "jw-ai-mark", title: warning,
                }, warning))))),
          (aiStatus === "asking" || aiStatus === "analyzing")
            && h("div", { className: "jw-muted jw-small" }, t("aiAnalyzingHint")),
          aiStatus === "timeout" && h("div", { className: "jw-banner", style: { margin: 0 } },
            h(Icon, { name: "clock", size: 14 }), h("span", null, t("aiTimeout"))),
          aiStatus === "error" && h("div", { className: "jw-banner err", style: { margin: 0 } },
            h(Icon, { name: "alert", size: 14 }),
            h("span", null, aiState?.error || t("aiConfigFailed"))),
          aiStatus === "proposed" && h("div", { className: "jw-muted jw-small" }, t("aiProposedHint")),
          aiStatus === "proposed" && warnings.length > 0 && h("div", { className: "jw-ai-marks" },
            warnings.slice(0, 6).map((item, index) => h("span", {
              key: `${index}-${item.message || item}`,
              className: "jw-ai-mark",
            }, String(item.message || item)))),
          showPrompt && promptBlock(aiPrompt || prompt))
      }

      const showAiGroups = !isAi || aiStatus === "proposed"

      return h("div", { className: "jw-card" },
        h("header", null,
          h("h3", null, isAi ? t("aiUploadTitle") : fill(t("addDataset"), { name: task.name })),
          h("span", { className: "jw-muted jw-small" }, isAi ? t("aiUploadHint") : t("addDatasetHint")),
          h("span", { className: "jw-spacer" }),
          onCancel && h("button", {
            className: "jw-btn jw-btn-ghost jw-btn-tiny",
            onClick: closeDialog,
          }, h(Icon, { name: "arrow-left", size: 14 }), t("back"))),

        !isAi && flow(),

        // 工作区里已经有的资料：一眼看到还缺什么
        (task.datasets || []).length > 0 && h("div", { className: "jw-datalist" },
          (task.datasets || []).map((item) => datasetCard({
            kindId: item.kind,
            files: (item.files || []).map((file) => ({ name: file.filename })),
            rows: item.prepared?.rows || (item.combo && item.combo.rows) || 0,
            mapping: item.mapping || {},
          }))),

        dropZone(),

        staged && h("div", { className: "jw-row", style: { marginTop: 8 } },
          h("span", { className: "jw-chip on" },
            fill(t("stagedFiles"), { n: staged.files.length })),
          // 一次 21 份流水时把名字全摊开会变成一堵字墙：只留前两份，其余报个数
          h("span", {
            className: "jw-muted jw-small",
            title: staged.files.map((file) => file.name).join(" · "),
          }, staged.files.length > 2
            ? `${staged.files.slice(0, 2).map((file) => file.name).join(" · ")} `
              + fill(t("filesMore"), { n: staged.files.length })
            : staged.files.map((file) => file.name).join(" · ")),
          h("span", { className: "jw-spacer" }),
          h("button", {
            className: "jw-btn jw-btn-ghost jw-btn-tiny",
            disabled: !!working,
            onClick: () => {
              if (isAi) cancelAi()
              else { setStaged(null); setScan(null); setGroups([]); dropUploads() }
            },
          }, isAi ? t("cancel") : t("removeFile"))),

        aiPanel(),

        showAiGroups && groups.length > 0
          ? h("div", null,
            h("div", { className: "jw-section-label" }, isAi ? t("aiProposed") : t("pickGroup")),
            h("div", { className: "jw-muted jw-small", style: { marginBottom: 6 } },
              isAi ? t("aiProposedHint") : t("pickGroupHint")),
            groups.map(groupCard))
          : !isAi && working === "scan" && h("div", {
            className: "jw-muted jw-small", style: { marginTop: 10 },
          }, t("scanning")),

        showAiGroups && gaps.length > 0 && h("div", { className: "jw-chip warn", style: { marginTop: 8 } },
          fill(t("needFields"), { labels: gaps.map((item) => item.label).join("、") })),

        showAiGroups && !oneLedger && h("div", { className: "jw-chip warn", style: { marginTop: 8 } },
          t("oneLedgerGroup")),

        showAiGroups && h("div", { className: "jw-footer" },
          h("span", { className: "jw-spacer" }),
          !canCreate && h("span", { className: "jw-muted jw-small" },
            t("needOneGroup")),
          h("button", {
            className: "jw-btn jw-btn-primary",
            disabled: !canCreate || !!working || !!busy,
            onClick: create,
          }, busy ? t("creating") : t("addToWorkspace"))))
    }

    /**
     * 改已加入工作区的字段配置（v1 只改已有组的 kind + mapping）。
     *
     * 数据 / 文件 / 表头行不可改；保存走 `POST /tasks/config`，服务器校验并
     * 重算派生。这里只做即时提示（缺必须字段时按钮禁用），最终以服务端为准。
     */
    function ConfigEdit({ api, t, task, kinds, busy, setBusy, onSaved, onCancel, onError, preset }) {
      const labelOfKind = (id) => (kinds || []).find((item) => item.id === id)?.label || id
      const rowsFromTask = useCallback(() => {
        const out = []
        for (const dataset of task?.datasets || []) {
          for (const group of dataset.groups || []) {
            const kind = group.kind || dataset.kind || ''
            out.push({
              key: group.id || `${kind}-${out.length}`,
              id: group.id || '',
              kind,
              columns: Array.isArray(group.columns) ? group.columns : [],
              mapping: { ...(group.mapping || {}) },
              required: [], requiredLabels: [], optional: [], optionalLabels: [],
              sources: {}, synthetic: [], autoMapping: {}, history: [],
              loading: !!group.id, error: '',
            })
          }
        }
        return out
      }, [task])
      const [rows, setRows] = useState(() => (
        Array.isArray(preset?.rows) ? preset.rows : rowsFromTask()))
      const booted = useRef(false)

      const metaFields = (value) => ({
        required: Array.isArray(value?.required) ? value.required : [],
        requiredLabels: Array.isArray(value?.required_labels) ? value.required_labels : [],
        optional: Array.isArray(value?.optional) ? value.optional : [],
        optionalLabels: Array.isArray(value?.optional_labels) ? value.optional_labels : [],
        sources: (value?.sources && typeof value.sources === 'object') ? value.sources : {},
        synthetic: Array.isArray(value?.synthetic) ? value.synthetic : [],
        autoMapping: (value?.mapping && typeof value.mapping === 'object') ? value.mapping : {},
        history: Array.isArray(value?.history) ? value.history : [],
      })

      const loadMeta = useCallback(async (row, kind) => {
        if (!row?.id) return null
        const data = await api.post("/map", { kind, columns: row.columns || [] })
        const value = data.map || {}
        if (value.ok === false) throw new Error(value.error || "字段映射读取失败")
        return metaFields(value)
      }, [api])

      useEffect(() => {
        if (booted.current) return
        booted.current = true
        let stopped = false
        const initial = Array.isArray(preset?.rows) ? preset.rows : rowsFromTask()
        ;(async () => {
          for (const row of initial) {
            if (stopped || !row.id) continue
            try {
              const meta = await loadMeta(row, row.kind)
              if (stopped || !meta) continue
              setRows((current) => current.map((item) => (
                item.key === row.key ? { ...item, ...meta, loading: false } : item)))
            } catch (error) {
              if (stopped) return
              setRows((current) => current.map((item) => (
                item.key === row.key ? { ...item, loading: false, error: error.message } : item)))
            }
          }
        })()
        return () => { stopped = true }
      }, [loadMeta, preset, rowsFromTask])

      const patchRow = (key, patch) => setRows((current) => current.map((row) => (
        row.key === key ? { ...row, ...patch } : row)))

      const setKind = useCallback(async (row, kind) => {
        if (!kind || kind === row.kind) return
        patchRow(row.key, { kind, loading: true, error: "" })
        try {
          const meta = await loadMeta(row, kind)
          setRows((current) => current.map((item) => (
            item.key === row.key && item.kind === kind
              ? { ...item, ...(meta || {}), mapping: { ...((meta && meta.autoMapping) || {}) }, loading: false }
              : item)))
        } catch (error) {
          setRows((current) => current.map((item) => (
            item.key === row.key ? { ...item, loading: false, error: error.message } : item)))
        }
      }, [loadMeta])

      const setField = (key, field, column) => setRows((current) => current.map((row) => {
        if (row.key !== key) return row
        const mapping = { ...row.mapping }
        if (column) mapping[field] = column
        else delete mapping[field]
        return { ...row, mapping }
      }))

      const fieldsOf = (keys, labels) => (keys || []).map((key, index) => ({
        key, label: (labels || [])[index] || key,
      }))

      const columnsOf = (row) => {
        const set = new Set([...(row.columns || []), ...(row.synthetic || [])])
        for (const value of Object.values(row.mapping || {})) {
          if (value) set.add(String(value))
        }
        return [...set]
      }

      const historyOfField = (row, key) => {
        for (const item of row.history || []) {
          const column = item?.mapping?.[key]
          if (column && column !== row.mapping?.[key]) return String(column)
        }
        return ""
      }

      const fieldRow = (row, field) => {
        const columns = columnsOf(row)
        const current = row.mapping?.[field.key] || ""
        const auto = row.autoMapping?.[field.key] || ""
        const history = historyOfField(row, field.key)
        return [
          h("label", { key: `${field.key}-label`, className: "jw-muted jw-small" }, field.label),
          h("div", { key: `${field.key}-ctl`, className: "jw-row" },
            h("select", {
              className: "jw-select",
              value: current,
              disabled: !!busy || row.loading,
              onChange: (event) => setField(row.key, field.key, event.target.value),
            },
            h("option", { value: "" }, "—"),
            columns.map((column) => h("option", { key: column, value: column }, column))),
            auto && auto !== current && h("button", {
              type: "button", className: "jw-btn jw-btn-ghost jw-btn-tiny",
              disabled: !!busy,
              onClick: () => setField(row.key, field.key, auto),
            }, `${t("configAutoHint")}：${auto}`),
            history && h("button", {
              type: "button", className: "jw-btn jw-btn-ghost jw-btn-tiny",
              disabled: !!busy,
              onClick: () => setField(row.key, field.key, history),
            }, `${t("configHistoryHint")}：${history}`)),
        ]
      }

      const rowCard = (row) => {
        const required = fieldsOf(row.required, row.requiredLabels)
        const optional = fieldsOf(row.optional, row.optionalLabels)
        const historyText = (row.history || []).map((item) => (
          `${item.kind} · ${item.source === "ai-confirmed" ? "AI 确认" : "人工"} · ×${item.hits || 0}`))
        return h("div", { key: row.key, className: "jw-filecard" },
          h("div", { className: "jw-row" },
            h(Icon, { name: KIND_ICON[row.kind] || "table", size: 15 }),
            h("strong", null, labelOfKind(row.kind)),
            h("span", { className: "jw-muted jw-small" },
              `${(row.columns || []).length} ${t("cols")} · ${row.id}`),
            h("span", { className: "jw-spacer" }),
            h("span", { className: "jw-muted jw-small" }, t("configKind")),
            h("select", {
              className: "jw-select",
              value: row.kind,
              disabled: !!busy || row.loading,
              onChange: (event) => setKind(row, event.target.value),
            }, (kinds || []).map((item) => h("option", {
              key: item.id, value: item.id,
            }, item.label)))),
          historyText.length > 0 && h("div", { className: "jw-ai-marks" },
            h("span", { className: "jw-ai-mark history" },
              fill(t("aiHistory"), { text: historyText.join("；") }))),
          h("div", { className: "jw-config-fields" },
            required.flatMap((field) => fieldRow(row, field)),
            optional.flatMap((field) => fieldRow(row, field))),
          row.error && h("div", { className: "jw-banner err", style: { marginTop: 8 } },
            h(Icon, { name: "alert", size: 14 }), h("span", null, row.error)))
      }

      const gaps = []
      for (const row of rows) {
        const required = fieldsOf(row.required, row.requiredLabels)
        for (const field of required) {
          if (!row.mapping?.[field.key]) {
            gaps.push(`${labelOfKind(row.kind)}：${field.label}`)
          }
        }
      }
      const canSave = rows.length > 0 && !rows.some((row) => row.loading || row.error)
        && gaps.length === 0 && !busy

      const save = async () => {
        if (!canSave) return
        setBusy(true)
        onError?.("")
        try {
          const data = await api.post("/tasks/config", {
            id: task.id,
            groups: rows.map((row) => ({
              id: row.id, kind: row.kind, mapping: row.mapping || {},
            })),
          })
          await onSaved(data.task)
        } catch (error) {
          onError?.(`${t("configFailed")}：${error.message}`)
        } finally {
          setBusy(false)
        }
      }

      return h("div", { className: "jw-card" },
        h("header", null,
          h("h3", null, t("configTitle")),
          h("span", { className: "jw-muted jw-small" }, task?.name || ""),
          h("span", { className: "jw-spacer" }),
          h("button", {
            className: "jw-btn jw-btn-ghost jw-btn-tiny", onClick: onCancel,
          }, h(Icon, { name: "arrow-left", size: 14 }), t("back"))),
        h("p", { className: "jw-muted jw-small", style: { margin: "4px 0 10px" } },
          t("configHint")),
        rows.length === 0
          ? h("div", { className: "jw-banner err" },
            h(Icon, { name: "alert", size: 15 }), h("span", null, t("configEmpty")))
          : h("div", { className: "jw-stack" }, rows.map(rowCard)),
        h("div", { className: "jw-config-actions" },
          gaps.length > 0 && h("span", { className: "jw-chip warn" },
            fill(t("needFields"), { labels: gaps.slice(0, 6).join("、") })),
          h("span", { className: "jw-spacer" }),
          h("button", {
            className: "jw-btn", disabled: !!busy || rows.length === 0, onClick: onCancel,
          }, t("cancel")),
          h("button", {
            className: "jw-btn jw-btn-primary", disabled: !canSave, onClick: save,
          }, busy ? t("creating") : t("configSave"))))
    }

    /**
     * 工作区首页提示未完成的 AI 上传批次。
     *
     * AI 只写草稿、不写 task.json；页面重开或切去会话再看回来时，如果首页没有
     * 入口，就会像"AI 配置完了但工作区什么都没有"。草稿还在 uploads/b_* 里，
     * 这里提示它并一键接回 AI 上传页；丢弃只删草稿，不影响工作区数据。
     */
    function IntakePendingBanner({ t, items, busy, onResume, onDiscard }) {
      if (!Array.isArray(items) || !items.length) return null
      const labelKey = (status) => {
        if (status === "proposed") return "aiPendingProposed"
        if (status === "analyzing") return "aiPendingAnalyzing"
        if (status === "scanned") return "aiPendingScanned"
        return "aiPendingUploaded"
      }
      return h("div", { className: "jw-pending-list" },
        items.map((item) => {
          const count = Array.isArray(item.files) ? item.files.length : 0
          const proposed = item.status === "proposed"
          const spinning = item.status === "analyzing"
          return h("div", { key: item.batch, className: "jw-banner jw-pending-banner" },
            h(Icon, {
              name: proposed ? "sparkle" : spinning ? "loader" : "clock",
              size: 15, className: spinning ? "spin" : "",
            }),
            h("span", { className: "jw-pending-text" },
              fill(t(labelKey(item.status)), { n: count })),
            h("span", { className: "jw-spacer" }),
            h("button", {
              className: "jw-btn jw-btn-tiny jw-btn-primary",
              disabled: !!busy,
              onClick: () => onResume?.(item.batch),
            }, proposed ? t("aiPendingView") : t("aiPendingContinue")),
            h("button", {
              className: "jw-btn jw-btn-tiny jw-btn-ghost",
              disabled: !!busy,
              onClick: () => onDiscard?.(item.batch),
            }, t("aiPendingDiscard")))
        }))
    }

    /**
     * 新建工作区：先建一个**空**的，再往里加资料。
     *
     * 为什么先空着：工作区是"一次分析的隔离边界"（每个工作区绑一个复核会话），
     * 资料是后来陆续加的（先账、再流水）。要求建的时候就传齐，等于把"加资料"
     * 堵死在创建流程里——真机上就是建完工作区，再想加流水找不到入口。
     */
    function WorkspaceCreate({ api, t, onCreated, onCancel, onError, setBusy, busy }) {
      const [name, setName] = useState("")
      // 名字必填：工作区建好之后没有改名的地方，空名字会被后端兜成
      // 「工作区 12-11 14:22」，而且要跟着它一辈子
      const named = name.trim().length > 0
      const create = useCallback(async () => {
        if (busy || !name.trim()) return
        setBusy(true)
        onError("")
        try {
          const data = await api.post("/tasks", { name, datasets: [] })
          setName("")
          await onCreated(data.task)
        } catch (error) {
          onError(`${t("taskCreate")}: ${error.message}`)
        } finally {
          setBusy(false)
        }
      }, [api, busy, name, onCreated, onError, setBusy, t])

      return h("div", { className: "jw-card" },
        h("header", null,
          h("h3", null, t("taskNew")),
          h("span", { className: "jw-muted jw-small" }, t("newWorkspaceHint")),
          h("span", { className: "jw-spacer" }),
          onCancel && h("button", {
            className: "jw-btn jw-btn-ghost jw-btn-tiny", onClick: onCancel,
          }, h(Icon, { name: "arrow-left", size: 14 }), t("back"))),

        // 名字和按钮同一行：它们是一次动作的两半，隔着半张卡就散了
        h("div", { className: "jw-newrow" },
          h("label", { className: "jw-newrow-label" },
            h("span", { className: "jw-muted jw-small" }, t("taskName")),
            h("input", {
              className: "jw-input", placeholder: t("taskNameHint"), value: name,
              autoFocus: true,
              onChange: (event) => setName(event.target.value),
              onKeyDown: (event) => { if (event.key === "Enter") create() },
            })),
          h("button", {
            className: "jw-btn jw-btn-primary", disabled: !!busy || !named, onClick: create,
          }, busy ? t("creating") : t("taskCreate"))),

        h("div", { className: "jw-muted jw-small" }, t("newWorkspaceAfter")))
    }

    /**
     * 当前工作区的资料条：功能要的东西都从这儿来。
     *
     * 和功能用同一块板（`.jw-grid`，同宽同高）：资料格和功能卡左右对得齐，
     * 一眼看得出「这条流水喂给哪个功能」。加资料的入口收成标题右边一颗小按钮，
     * 不再单独占一格——资料最多三份，那一格大半时间是空的。
     */
    function DatasetPanel({ api, t, task, kinds, busy, onAdd, onAddAi, onResumeAi,
                            onEditConfig, onError, pendingBatches, configLocked }) {
      const datasets = task?.datasets || []
      const labelOf = (id) => (kinds || []).find((item) => item.id === id)?.label || id
      const [pending, setPending] = useState(() => (
        Array.isArray(pendingBatches) ? pendingBatches : []))
      const pendingSeq = useRef(0)
      useEffect(() => {
        if (Array.isArray(pendingBatches)) return undefined
        const taskId = task?.id || ""
        if (!taskId) { setPending([]); return undefined }
        const seq = ++pendingSeq.current
        ;(async () => {
          try {
            const data = await api.get("/intake/pending", { task: taskId })
            if (seq === pendingSeq.current) {
              setPending(Array.isArray(data.pending) ? data.pending : [])
            }
          } catch {
            if (seq === pendingSeq.current) setPending([])
          }
        })()
        return undefined
      }, [api, pendingBatches, task?.id, task?.config_rev, task?.modified_at])
      const discardPending = useCallback(async (batch) => {
        if (!task?.id || !batch) return
        try {
          await api.post("/intake/cancel", { task: task.id, batch })
          setPending((list) => list.filter((item) => item.batch !== batch))
        } catch (error) {
          // 丢弃失败时把批次留在列表里，避免假装删掉了
          onError?.(error.message)
        }
      }, [api, onError, task?.id])
      // 每类资料只能有一份：全都加过了就不再摆「加资料」——点进去是个所有类型
      // 都禁用的页面，等于让人对着一扇打不开的门站一会儿
      const allTaken = (kinds || []).length > 0
        && (kinds || []).every((item) => datasets.some((one) => one.kind === item.id))

      // 一行说完「多大、字段配没配全、几份文件」：文件名只留在悬停里，
      // 一格里塞四行就成了一张空卡片
      const tile = (item) => {
        const files = (item.files || []).map((file) => file.filename)
        const fields = Object.keys(item.mapping || {}).length
        const rows = Number(item.combo?.rows || 0)
        const meta = [
          rows ? `${fmtNumber(rows)} ${t("rows")}` : "",
          fields ? `${fields} ${t("fieldsShort")}` : t("fieldsAutoShort"),
          files.length > 1 ? fill(t("filesCount"), { n: files.length }) : "",
        ].filter(Boolean).join(" · ")
        return h("div", {
          key: item.kind,
          className: `jw-datatile kind-${item.kind}`,
          title: [labelOf(item.kind), meta, files.join(" · ")].filter(Boolean).join("\n"),
        },
        h("span", { className: "jw-tile-icon", "aria-hidden": "true" },
          h(Icon, { name: KIND_ICON[item.kind] || "table", size: 16 })),
        h("span", { className: "jw-tile-body" },
          h("span", { className: "jw-tile-title" }, labelOf(item.kind)),
          h("span", { className: "jw-datatile-meta" }, meta)),
        h("button", {
          className: "jw-btn jw-btn-ghost jw-datatile-edit",
          disabled: !!busy || !!configLocked,
          title: configLocked ? t("configLocked") : t("editConfig"),
          "aria-label": configLocked ? t("configLocked") : t("editConfig"),
          onClick: (event) => {
            event.stopPropagation()
            onEditConfig?.(item.kind)
          },
        }, h(Icon, { name: "edit", size: 13 })))
      }

      return h("section", { className: "jw-board" },
        h("div", { className: "jw-board-head" },
          h("div", { className: "jw-section" }, t("datasetTitle"),
            datasets.length > 0 && h("span", { className: "jw-board-count" },
              fill(t("datasetCount"), { n: datasets.length }))),
          // 空工作区不摆这颗按钮：下面那条空态里的大按钮才是这一步该点的东西
          task && datasets.length > 0 && !allTaken && h(React.Fragment, null,
            h("button", {
              className: "jw-btn jw-btn-tiny jw-board-add", disabled: !!busy,
              onClick: () => onAdd(),
            }, h(Icon, { name: "upload", size: 13 }), t("uploadData")),
            h("button", {
              className: "jw-btn jw-btn-tiny jw-board-add", disabled: !!busy,
              onClick: () => onAddAi?.(),
            }, h(Icon, { name: "sparkle", size: 13 }), t("uploadAi")))),

        h(IntakePendingBanner, {
          t, items: pending, busy,
          onResume: (batch) => onResumeAi?.(batch),
          onDiscard: discardPending,
        }),

        !task
          ? h("div", { className: "jw-board-empty" }, t("datasetNoTaskHint"))
          : datasets.length === 0
            // 空工作区：这一页唯一该做的事就是加第一份资料，按钮要给足分量
            ? h("div", { className: "jw-dataempty" },
              h(Icon, { name: "sheet", size: 26, className: "jw-empty-art" }),
              h("div", { className: "jw-dataempty-text" },
                h("div", { className: "jw-dataempty-title" }, t("datasetEmpty")),
                h("div", { className: "jw-dataempty-hint" }, t("datasetEmptyHint"))),
              h("button", {
                className: "jw-btn jw-btn-primary", disabled: !!busy, onClick: () => onAdd(),
              }, h(Icon, { name: "upload", size: 14 }), t("addFirstDataset")),
              h("button", {
                className: "jw-btn", disabled: !!busy, onClick: () => onAddAi?.(),
              }, h(Icon, { name: "sparkle", size: 14 }), t("uploadAi")))
            : h("div", { className: "jw-grid" }, datasets.map(tile)),

        // 说明是注解，不是内容：一行小字垫在格子底下，不占格子
        task && datasets.length > 0
          && h("div", { className: "jw-board-note" }, t("datasetHint")))
    }

    /**
     * 右栏：工作区列表（窄栏里一块一个工作区）。
     *
     * 一个工作区 = 一批资料 + 在它上面跑过的功能。切工作区是**换一批资料**，不是换视图，
     * 所以每块先讲账（文件名、多少行、组合算没算），再把四个功能摆成可点的 chip——
     * 从任务直接跳进那个功能，不用先"选中"再回主区点一次。
     *
     * 删除要点两下：会连同账和运行记录一起收走，页面上找不回来。
     */
    function TaskRail({ api, t, tasks, features, kinds, trash, activeId, onChanged, onUse, onOpenFeature, onNew, onCollapse, onError }) {
      const [confirmId, setConfirmId] = useState("")
      const [trashSure, setTrashSure] = useState(false)
      const [purged, setPurged] = useState("")
      const doomed = tasks.find((item) => item.id === confirmId) || null

      const remove = useCallback(async (id) => {
        try {
          await api.post("/tasks/delete", { id })
          setConfirmId("")
          await onChanged()
        } catch (error) {
          onError(error.message)
        }
      }, [api, onChanged, onError])

      // 清空旧回收站：这是"删掉那堆已经没人能恢复的东西"，所以也要点两下
      const purge = useCallback(async () => {
        try {
          const data = await api.post("/tasks/trash/purge", {})
          setTrashSure(false)
          setPurged(fmtBytes(data.purged?.bytes || 0) || "0KB")
          await onChanged()
        } catch (error) {
          onError(error.message)
        }
      }, [api, onChanged, onError])

      const comboLine = (task) => (task.combo?.ok
        ? `${task.combo.l1_patterns} 种一级组合 · ${task.combo.l1l2_patterns} 种明细组合`
        : (task.combo?.error ? `${t("combo")}：${task.combo.error}` : t("comboNone")))

      /** run chip 的图标：状态不靠颜色独扛，色弱也分得清。 */
      const RUN_ICON = { done: "check", failed: "x", await: "bang", stale: "rotate-ccw" }

      /** 运行状态 → chip 的语气（只影响颜色，不影响文字）。 */
      const toneOf = (owner, run) => {
        if (!run) return ""
        if (run.status === "done" && runIsStale(owner, run)) return " stale"
        if (run.status === "done") return " done"
        if (run.status === "failed") return " failed"
        if (run.status === "awaiting_review") return " await"
        return " await"
      }

      const stop = (fn) => (event) => { event.stopPropagation(); fn() }

      return h("section", { className: "jw-side-card" },
        h("div", { className: "jw-side-head" },
          h("span", { className: "jw-side-title" }, t("taskTab")),
          tasks.length > 0 && h("span", { className: "jw-muted jw-small" }, String(tasks.length)),
          h("span", { className: "jw-spacer" }),
          // 点一下整栏收掉，主区拿回全部宽度；顶栏那个开关负责再叫回来
          h("button", {
            className: "jw-btn jw-btn-ghost jw-btn-tiny",
            onClick: () => onCollapse?.(),
            title: t("collapse"),
            "aria-label": t("collapse"),
          }, h(Icon, { name: "chevron-right", size: 15 })),
          h("button", {
            className: "jw-btn jw-btn-ghost jw-btn-tiny", onClick: onNew, title: t("taskNew"),
            "aria-label": t("taskNew"),
          }, h(Icon, { name: "plus", size: 15 }))),

        doomed && h("div", { className: "jw-banner err" },
          fill(t("taskDeleteNote"), {
            name: doomed.name,
            n: Object.keys(doomed.runs || {}).length,
          })),

        tasks.length === 0
          ? h("div", { className: "jw-empty" },
            h(Icon, { name: "sheet", size: 34, className: "jw-empty-art" }),
            h("div", null, t("taskNoneHint")),
            h("button", { className: "jw-btn jw-btn-primary jw-btn-tiny", onClick: onNew },
              t("newJob")))
          : h("div", { className: "jw-tasks" }, tasks.map((task) => {
            // 只列跑过的功能：没跑过的四个「—」是同一句话重复四遍，白占两行
            const runFeatures = features.filter((feature) => (task.runs || {})[feature.id])
            return h("div", {
              key: task.id,
              className: `jw-taskrow${task.id === activeId ? " on" : ""}`
                + `${confirmId === task.id ? " doomed" : ""}`,
              // 这个任务的 AI 复核在自己那个会话里跑（数据隔离）；会话 id 挂在提示上
              title: task.session ? `${t("reviewSession")}：${task.session}` : undefined,
              onClick: () => onUse(task.id),
            },
            h("div", { className: "jw-taskrow-head" },
              h("span", { className: "jw-taskrow-name" }, task.name),
              task.id === activeId && h("span", { className: "jw-chip current" }, t("inUse")),
              h("span", { className: "jw-spacer" }),
              confirmId === task.id
                ? h(React.Fragment, null,
                  h("button", {
                    className: "jw-btn jw-btn-tiny jw-btn-danger-solid",
                    onClick: stop(() => remove(task.id)),
                  }, `${t("delete")} ✓`),
                  h("button", {
                    className: "jw-btn jw-btn-ghost jw-btn-tiny",
                    onClick: stop(() => setConfirmId("")),
                  }, t("cancel")))
                : h("button", {
                  className: "jw-btn jw-btn-ghost jw-btn-tiny jw-btn-danger jw-btn-icon",
                  title: t("delete"),
                  "aria-label": t("delete"),
                  onClick: stop(() => setConfirmId(task.id)),
                }, h(Icon, { name: "trash", size: 14 }))),

            // 一行装完：文件名 + 行数；组合数与字段数退到悬停里，不再各占一行
            h("div", {
              className: "jw-taskrow-meta",
              title: `${taskLine(t, task, kinds)} · ${comboLine(task)}`,
            }, taskLine(t, task, kinds)),

            runFeatures.length > 0 && h("div", { className: "jw-runs" },
              runFeatures.map((feature) => {
                const run = task.runs[feature.id]
                // 名字留全，状态退成一颗颜色点：完整状态在悬停里
                const tone = toneOf(task, run)
                const stale = run.status === "done" && runIsStale(task, run)
                return h("button", {
                  key: feature.id,
                  className: `jw-runchip${tone}`,
                  title: `${feature.name}：${stale ? t("runStale") : statusWord(t, run.status)}`,
                  onClick: stop(() => onOpenFeature(task.id, feature.id)),
                }, h(Icon, { name: RUN_ICON[tone.trim()] || "circle", size: 12 }), feature.name)
              })))
          })),

        // 旧版本留下的 .trash：不当回收站用，只报个数、给一次清空
        purged
          ? h("div", { className: "jw-trash" },
            h("span", { className: "jw-ok" }, fill(t("trashPurged"), { size: purged })))
          : trash?.count > 0 && h("div", { className: "jw-trash" },
            h("span", { title: t("trashNote") },
              fill(t("trashLeft"), { n: trash.count, size: fmtBytes(trash.bytes) || "0KB" })),
            h("span", { className: "jw-spacer" }),
            trashSure
              ? h("button", {
                className: "jw-btn jw-btn-tiny jw-btn-danger-solid",
                onClick: purge,
              }, t("trashPurgeSure"))
              : h("button", {
                className: "jw-btn jw-btn-ghost jw-btn-tiny jw-btn-danger",
                onClick: () => setTrashSure(true),
              }, t("trashPurge"))))
    }

    // ── 一个功能现在能不能跑 ────────────────────────────────────────────
    /**
     * 判断顺序：环境 → 任务（有没有账） → 上游依赖 → 自己跑到哪了。
     *
     * 抽成纯函数是因为功能框、"跑一个功能"面板、功能页的横幅要说同一句话——
     * 三处各写一遍，迟早出现"框里说能跑、面板说不能"。
     */
    function featureState(t, feature, { env, task, features, kinds }) {
      // 占位功能（成本计算）：卡片留在列表里，但不给"能点"的错觉。建工作区那边
      // 用同一个判据（`available`）挡住，两处口径一致。
      if (feature.available === false) {
        return {
          chip: t('soon'), chipOn: false, disabled: true, startDisabled: true,
          note: t('soonHint'), tone: 'warn',
        }
      }
      const needsModel = NEEDS_MODEL.has(feature.id)
      const envOk = !env || env.error || !env.ready
        ? true
        : (needsModel ? !!env.ready.model : !!env.ready.basic)
      if (!envOk) {
        return { chip: t('envNotReady'), chipOn: false, disabled: true, startDisabled: true, note: t('cardEnv'), tone: 'warn' }
      }
      if (!task) {
        return { chip: t('cardNoTask'), chipOn: false, disabled: true, startDisabled: true, note: t('cardNoTaskHint'), tone: 'warn' }
      }
      // 资料齐不齐：功能的 needs 是它自己声明的，工作区里有没有这类资料是事实。
      // 缺了就置灰并说清缺哪一类——藏起来等于这个功能不存在，让人点进去再报错
      // 又太晚（跑到 read 才发现没有流水）。
      const haveKinds = new Set(task.kinds || (task.datasets || []).map((item) => item.kind))
      const labelOf = (id) => (kinds || []).find((item) => item.id === id)?.label || id
      const missingKinds = (feature.needs || []).filter((kind) => !haveKinds.has(kind))
      if (missingKinds.length) {
        const names = missingKinds.map(labelOf).join('、')
        return {
          chip: t('cardNeedKind'), chipOn: false, disabled: true, startDisabled: true,
          note: fill(t('cardNeedKindHint'), { name: names }),
          tone: 'warn', missingKinds,
        }
      }
      const runs = task.runs || {}
      // 硬依赖（`upstream_required`）没跑完就不能开始；软依赖（`upstream_optional`）
      // 只是"有就接"，不挡路——清洗没有对方科目也能自己跑。
      // 旧配置跑完的结果视为过期：不算满足上游，得按新配置重跑
      const missing = (feature.upstream_required || [])
        .filter((dep) => runs[dep]?.status !== 'done' || runIsStale(task, runs[dep]))
      if (missing.length) {
        const names = missing.map((dep) => (features || []).find((item) => item.id === dep)?.name || dep)
        return {
          chip: t('cardBlocked'), chipOn: false, disabled: true, startDisabled: true,
          note: `${t('cardDeps')}${names.join('、')}`, tone: 'warn',
        }
      }
      const run = runs[feature.id]
      if (!run) return { chip: t('cardReady'), chipOn: false, disabled: false, startDisabled: false, note: '', tone: '' }
      if (run.status === 'done' && runIsStale(task, run)) {
        return {
          chip: t('runStale'), chipOn: false, disabled: false, startDisabled: false,
          note: t('runStaleHint'), tone: 'warn', stale: true,
        }
      }
      // 没跑完（刚建 / 在跑 / 等复核）就不要再点第二个：后端的会挡，但让按钮先说话。
      // 注意只挡「开始处理」，不挡点开这个功能——等复核时正是要进去看。
      const active = run.status === 'created' || run.status === 'running'
        || run.status === 'awaiting_review'
      return {
        chip: statusWord(t, run.status),
        chipOn: run.status === 'done',
        disabled: false,
        startDisabled: active,
        note: run.awaiting ? `${t('awaiting')}：${run.awaiting}` : '',
        // 等你复核也是"要你动手"，和失败一样该有色；只有"在跑"留中性
        tone: run.status === 'failed' ? 'bad'
          : run.status === 'done' ? 'good'
            : active || run.status === 'aborted' ? 'warn' : '',
      }
    }

    const chipClass = (state) => `jw-chip${state.chipOn ? ' on' : ''}`
      + `${state.tone === 'warn' ? ' warn' : state.tone === 'bad' ? ' bad' : ''}`

    /** 行数不在任务文件顶层，在配置时算好的组合摘要里。 */
    const rowsOf = (task) => Number(task?.combo?.rows || 0) || 0

    /** 工作区的一行摘要：有哪些资料、多少行、字段配了几个。 */
    function taskLine(t, task, kinds) {
      const datasets = task?.datasets || []
      if (!datasets.length) return t('datasetEmptyShort')
      const labelOf = (id) => (kinds || []).find((item) => item.id === id)?.label || id
      // 一份资料一个文件时直接显示文件名：这一栏第一眼要回答"这是哪本账"
      const names = datasets.length === 1 && (datasets[0].files || []).length === 1
        ? datasets[0].files[0].filename
        : datasets.map((item) => labelOf(item.kind)).join(' + ')
      const rows = datasets.reduce((sum, item) => sum + Number(item.combo?.rows || 0), 0)
      const fields = datasets.reduce((sum, item) => sum + Object.keys(item.mapping || {}).length, 0)
      return [
        names,
        rows ? `${fmtNumber(rows)} ${t('rows')}` : '',
        fields ? `${fields} 个字段已配置` : t('fieldsAuto'),
      ].filter(Boolean).join(' · ')
    }

    // ── 定制实验：定制模式会话自动落盘；AI 交机器答案，平台冻结验收、执行回执、程序渲染 ──

    const LAB_STATUS = {
      draft: ['草稿', ''],
      in_progress: ['已接单 · 待提交', 'brand'],
      acceptance_set: ['验收已冻结', 'brand'],
      accepted: ['已验收', 'good'],
      accepted_with_warnings: ['通过·有提示', 'warn'],
      needs_review: ['待人工复核', 'brand'],
      rejected: ['未通过', 'bad'],
      render_failed: ['渲染失败', 'bad'],
    }

    const LAB_OUTCOME = {
      pass: ['通过', 'good'], fail: ['未通过', 'bad'], warning: ['提示', 'warn'],
      review: ['待你复核', 'brand'], error: ['检查异常', 'bad'], missing: ['检查缺失', 'bad'],
    }

    function LabStatus({ status }) {
      const [label, tone] = LAB_STATUS[status] || [status || '未知', '']
      return h('span', { className: `jw-lab-status${tone ? ` ${tone}` : ''}` }, label)
    }

    const labOrigin = (lab) => lab.origin === 'custom' ? '定制模式会话' : '旧版工作台实验'
    const labSourceOrigin = (item) => item?.origin?.kind === 'image' ? '会话图片'
      : item?.origin?.kind === 'local_path' ? '本机路径入档'
        : item?.origin ? '会话附件' : ''

    // 实验区没有审批/采用状态：AI 或人的最新保存立即生效，只有停用与启用。
    const ASSET_STATUS = {
      active: ['生效中', 'active'],
      archived: ['已停用', 'archived'],
    }
    function AssetStatus({ status }) {
      const [label, tone] = ASSET_STATUS[status] || [status || '未知', '']
      return h('span', { className: `jw-asset-status ${tone}` }, label)
    }

    function assetFormFromDetail(asset, fresh = false) {
      if (fresh) {
        return {
          id: '', title: '', purpose: '', applicability: '', materials: '', workflow: '', lessons: '',
          presentationText: JSON.stringify({ tables: [{
            name: 'main', label: '主表', description: '给用户看的主结果表',
            columns: [{ key: 'item', label: '项目', type: 'text', format: '', note: '' }],
          }] }, null, 2),
          checksText: '', note: '',
        }
      }
      const c = asset.selected.content
      return {
        id: asset.id, title: asset.selected.title || asset.title, purpose: c.purpose || '',
        applicability: c.applicability || '', materials: c.materials || '', workflow: c.workflow || '',
        lessons: c.lessons || '', presentationText: JSON.stringify(c.presentation || { tables: [] }, null, 2),
        checksText: (c.checks || []).map((item) => `${item.id}｜${item.statement}`).join('\n'), note: '',
      }
    }

    function assetPayloadFromForm(form) {
      let presentation
      try {
        presentation = JSON.parse(form.presentationText || '{}')
      } catch (caught) {
        throw new Error(`呈现规格必须是合法 JSON：${caught.message}`)
      }
      const checks = []
      for (const [index, raw] of String(form.checksText || '').split(/\r?\n/).entries()) {
        const line = raw.trim()
        if (!line) continue
        const match = /^([^｜|]+)[｜|](.+)$/.exec(line)
        if (!match) throw new Error(`机械校验第 ${index + 1} 行请写成「id｜检查要求」`)
        checks.push({ id: match[1].trim(), statement: match[2].trim() })
      }
      return {
        ...(form.id ? { id: form.id } : {}),
        title: form.title, note: form.note || '',
        content: {
          purpose: form.purpose, applicability: form.applicability, materials: form.materials,
          workflow: form.workflow, lessons: form.lessons, presentation, checks,
        },
      }
    }

    /** 任务列表按「谁该动手」分堆：待复核的只有 needs_review，已交付的不再标成该你动手。 */
    const LAB_FILTERS = [
      { id: 'all', label: '全部', match: () => true },
      { id: 'mine', label: '待我复核', match: (s) => s === 'needs_review' },
      { id: 'ai', label: 'AI 在做', match: (s) => ['in_progress', 'acceptance_set', 'rejected'].includes(s) },
      { id: 'done', label: '已交付', match: (s) => ['accepted', 'accepted_with_warnings'].includes(s) },
      { id: 'broken', label: '出问题', match: (s) => s === 'render_failed' },
    ]

    /**
     * 一条实验走到哪一步、接下来该谁做什么。
     *
     * 列表只有摘要（状态 + 计数），详情才有逐版回执，两边都用同一套推断：
     * 有验收 → 验收冻结做完；有过提交 → 交答案做完；回执状态决定平台验收是好是坏；
     * 交付件在不在决定最后一步。页面上永远要能回答「现在到哪了、该谁动手」。
     */
    function labProgress(lab) {
      const subs = lab.submissions || []
      const last = subs.length ? subs[subs.length - 1] : null
      // 详情用最新提交的完整回执；列表只有后端摘要，就带同样的计数来，避免多条待复核被显示成 1 条。
      const receipt = last?.receipt || lab.last_receipt || null
      const status = receipt?.status || last?.status || lab.status || 'draft'
      const hasContract = !!(lab.acceptance || lab.acceptance_version)
      const subCount = subs.length || Number(lab.submission_count || 0)
      const rendered = last ? !!last.render_exists
        : ['accepted', 'accepted_with_warnings', 'needs_review'].includes(status)
      const nodes = [
        { key: 'open', label: '接单', state: 'done' },
        { key: 'accept', label: '验收冻结', state: hasContract ? 'done' : 'todo' },
        { key: 'answer', label: '交答案', state: subCount ? 'done' : 'todo' },
        { key: 'receipt', label: '平台验收',
          state: subCount ? (status === 'rejected' ? 'bad' : 'done') : 'todo' },
        { key: 'render', label: '交付',
          state: rendered ? 'done' : (status === 'render_failed' ? 'bad' : 'todo') },
      ]
      if (status === 'rejected') {
        nodes[2].note = '等 AI 修正后重交'
      } else {
        const next = nodes.findIndex((node) => node.state === 'todo')
        if (next >= 0) nodes[next].state = 'current'
      }
      const review = Number(receipt?.pending_review ?? (status === 'needs_review' ? 1 : 0))
      const warnings = Number(receipt?.warnings ?? (status === 'accepted_with_warnings' ? 1 : 0))
      let next = null
      if (lab.origin && lab.origin !== 'custom') {
        next = { actor: 'none', text: '旧版工作台实验：只读留档，不再接受新答案' }
      } else if (status === 'rejected') {
        next = { actor: 'ai', text: '回执已退回会话，AI 按阻断项修正后会重交一版；你不用做什么' }
      } else if (status === 'render_failed') {
        next = { actor: 'platform', text: '平台渲染交付件失败：让 AI 重交一次，或删掉这个实验重开' }
      } else if (status === 'needs_review') {
        next = { actor: 'you',
          text: `这版有 ${review || 1} 条要你复核：机器判断不了的主张，看交付件后把意见直接告诉会话里的 AI` }
      } else if (status === 'accepted') {
        next = { actor: 'none', text: '机器验收已通过，可下载交付件；这一步不用你判断' }
      } else if (status === 'accepted_with_warnings') {
        next = { actor: 'none', text: `机器验收已通过，但有 ${warnings || 1} 条提示级检查未过：下载前看一眼` }
      } else if (!hasContract) {
        next = { actor: 'ai', text: 'AI 正在看原件、定做法，并先写验收标准；你不用做什么' }
      } else if (!subCount) {
        next = { actor: 'ai', text: '验收已冻结，AI 正在交机器答案；你不用做什么' }
      } else {
        next = { actor: 'ai', text: '平台正在处理这一版' }
      }
      return { status, nodes, next, receipt, last, hasContract, subCount, rendered }
    }

    const LAB_ACTOR = { you: '该你了', ai: 'AI 在做', platform: '平台', none: '留档' }

    /** 阶段条：五个节点，done / current / bad / todo；mini 只画点，给列表卡片用。 */
    function LabRail({ nodes, mini }) {
      return h('ol', { className: `jw-lab-rail${mini ? ' mini' : ''}` },
        nodes.map((node) => h('li', {
          key: node.key,
          className: `jw-lab-rail-node ${node.state}`,
          title: node.note ? `${node.label}：${node.note}` : node.label,
        },
        h('span', { className: 'jw-lab-rail-dot' },
          node.state === 'done' ? h(Icon, { name: 'check', size: 11 })
            : node.state === 'bad' ? h(Icon, { name: 'x', size: 11 })
              : node.state === 'current' ? h(Icon, { name: 'loader', size: 11, className: 'spin' }) : null),
        !mini && h('span', { className: 'jw-lab-rail-label' }, node.label))))
    }

    /** 接下来该谁做什么：这一行是整个页面的主线索，别让人自己去猜状态词。 */
    function LabNext({ next }) {
      if (!next) return null
      return h('div', { className: `jw-lab-next ${next.actor}` },
        h('span', { className: 'jw-lab-next-who' }, LAB_ACTOR[next.actor] || ''),
        h('span', { className: 'jw-lab-next-text' }, next.text))
    }

    const LAB_TONE = {
      accepted: 'good', accepted_with_warnings: 'warn', needs_review: 'brand',
      rejected: 'bad', render_failed: 'bad', acceptance_set: 'brand', in_progress: 'brand',
    }

    function LabSpace({ api, onJournal, onAssets }) {
      const [labs, setLabs] = useState([])
      const [selectedId, setSelectedId] = useState('')
      const [detail, setDetail] = useState(null)
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      // 列表按「谁该动手」筛；详情默认看最新一版，可以翻旧版
      const [filter, setFilter] = useState('all')
      const [subId, setSubId] = useState('')
      // 目标原文可能上万字：默认只给三行；路径、哈希、工作目录默认不摆出来
      const [goalOpen, setGoalOpen] = useState(false)
      const [showTech, setShowTech] = useState(false)
      const [confirmDelete, setConfirmDelete] = useState(false)

      const loadList = useCallback(async () => {
        try {
          const data = await api.get('/lab/list')
          setLabs(data.labs || [])
        } catch (caught) {
          setError(caught.message)
        } finally {
          setLoading(false)
        }
      }, [api])

      const loadDetail = useCallback(async (id) => {
        if (!id) return
        try {
          const data = await api.get('/lab/view', { id })
          setDetail(data.lab)
        } catch (caught) {
          setError(caught.message)
        }
      }, [api])

      useEffect(() => {
        loadList()
        const timer = window.setInterval(() => { loadList() }, 4000)
        return () => window.clearInterval(timer)
      }, [loadList])
      useEffect(() => {
        setDetail(null)
        if (!selectedId) return undefined
        loadDetail(selectedId)
        const timer = window.setInterval(() => { loadDetail(selectedId) }, 4000)
        return () => window.clearInterval(timer)
      }, [selectedId, loadDetail])
      // 换一条实验：翻版、展开目标、删除确认都收回去，别把上一条的展开态带过来
      useEffect(() => {
        setSubId('')
        setGoalOpen(false)
        setShowTech(false)
        setConfirmDelete(false)
      }, [selectedId])

      const run = async (label, fn) => {
        setBusy(label)
        setError('')
        try { await fn() } catch (caught) { setError(caught.message) } finally { setBusy('') }
      }

      const removeLab = (id) => {
        run('remove', async () => {
          await api.post('/lab/delete', { lab: id })
          setSelectedId('')
          setDetail(null)
          setConfirmDelete(false)
          await loadList()
          setNotice('实验已删除。')
        })
      }

      const head = h('div', { className: 'jw-head jw-lab-head' },
        h('div', { className: 'jw-head-brand' },
          h('span', { className: 'jw-mark', 'aria-hidden': 'true' }, h(Icon, { name: 'sparkle', size: 15 })),
          h('h2', { className: 'jw-title' }, '审计工作台'),
          h('span', { className: 'jw-lab-badge' }, '定制模式 · Custom')),
        h('span', { className: 'jw-spacer' }),
        h('div', { className: 'jw-mode-nav' },
          h('button', { className: 'jw-mode-btn', onClick: onJournal }, h(Icon, { name: 'table', size: 13 }), '正式工作区'),
          h('button', { className: 'jw-mode-btn lab on', 'aria-current': 'page' }, h(Icon, { name: 'sparkle', size: 13 }), '定制实验'),
          h('button', { className: 'jw-mode-btn', onClick: onAssets }, h(Icon, { name: 'layers', size: 13 }), '功能资产')),
        h('button', {
          className: 'jw-btn jw-btn-ghost jw-btn-icon', title: '刷新实验', 'aria-label': '刷新实验',
          onClick: () => { loadList(); if (selectedId) loadDetail(selectedId) },
        }, h(Icon, { name: 'refresh', size: 15 })))

      const body = []
      body.push(error && h('div', { className: 'jw-banner err' }, h(Icon, { name: 'alert', size: 15 }), h('span', null, error)))
      body.push(notice && !error && h('div', { className: 'jw-banner ok' }, h(Icon, { name: 'check', size: 15 }), h('span', null, notice)))

      if (!selectedId) {
        // 引导只在还没有实验时摆开：有了实验之后它每屏都占三分之一，说的还是同一件事。
        if (!labs.length) {
          body.push(h('section', { className: 'jw-lab-hero' },
            h('div', null,
              h('span', { className: 'jw-lab-badge' }, 'Custom mode · 按这一次定制'),
              h('h1', null, '说清目标和材料，', h('br'), 'AI 把这件活定制出来。'),
              h('p', null, '在 DSH 新会话里选「定制模式」，附上资料、告诉 AI 要什么。它自己看原件、定办法、先写验收；平台替这次会话建实验、执行回执并调用程序渲染。结果自动落在这里，不用来页面填表，也不用再来回复制指令。')),
            h('div', { className: 'jw-lab-route' },
              [['1', 'DSH 新会话 → 选「定制模式」→ 给资料、说目标'],
                ['2', 'AI 针对这一次定制做法，提交前先定并冻结验收'],
                ['3', '答案由平台验收、程序渲染；全过程自动落入定制实验']]
                .map(([n, text]) => h('div', { key: n, className: 'jw-lab-route-item' },
                  h('span', { className: 'jw-lab-route-num' }, n), h('span', null, text)))),
            h('div', { className: 'jw-lab-hero-note' },
              '首条任务消息进来时，平台自动建实验并绑定会话；附件按原始字节留存。工作台只负责看账、人工复核和取交付件。')))
        } else {
          body.push(h('div', { className: 'jw-lab-strip' },
            h('span', { className: 'jw-lab-badge' }, '定制模式'),
            h('span', { className: 'jw-lab-strip-text' },
              '要开新的一件：去 DSH 新会话选「定制模式」，给资料、说目标；这一次的实验自动落到这里。'),
            h('span', { className: 'jw-spacer' }),
            h('span', { className: 'jw-muted jw-small' }, '页面自动刷新')))
        }

        const counted = labs.map((item) => ({ item, progress: labProgress(item) }))
        const active = LAB_FILTERS.find((item) => item.id === filter) || LAB_FILTERS[0]
        const shown = counted.filter((row) => active.match(row.progress.status))
        body.push(h('div', { className: 'jw-lab-section' },
          h('h3', null, '定制实验'), h('span', { className: 'jw-count' }, String(labs.length)),
          h('span', { className: 'jw-muted jw-small' }, '页面自动刷新'),
          h('span', { className: 'jw-spacer' }),
          // 一条实验都没有时不摆筛选：只有「全部 0」一颗，像个坏掉的开关
          labs.length > 0 && h('div', { className: 'jw-lab-filters' }, LAB_FILTERS.map((item) => {
            const total = counted.filter((row) => item.match(row.progress.status)).length
            if (!total && item.id !== 'all') return null
            return h('button', {
              key: item.id,
              className: `jw-lab-filter${item.id === filter ? ' on' : ''}`,
              onClick: () => setFilter(item.id),
            }, item.label, h('span', { className: 'jw-lab-filter-n' }, String(total)))
          }))))
        if (loading) body.push(h('div', { className: 'jw-lab-empty' }, '正在读取定制实验…'))
        else if (!labs.length) {
          body.push(h('div', { className: 'jw-lab-empty' },
            '还没有定制实验。去 DSH 新建会话，模式选「定制模式」，把目标和资料直接交给 AI；它开始工作前，这里就会出现这一次的实验。'))
        } else if (!shown.length) {
          body.push(h('div', { className: 'jw-lab-empty' }, `「${active.label}」这一堆现在是空的。`))
        } else {
          body.push(h('div', { className: 'jw-lab-grid' }, shown.map(({ item, progress }) => h('button', {
            key: item.id,
            className: `jw-lab-card${progress.next?.actor === 'you' ? ' mine' : ''}`,
            onClick: () => { setSelectedId(item.id); setNotice(''); setError('') },
          },
          h('div', { className: 'jw-lab-card-top' },
            h(LabStatus, { status: item.status }),
            h('span', { className: 'jw-spacer' }),
            h(LabRail, { nodes: progress.nodes, mini: true })),
          h('h3', null, item.name),
          h('p', null, item.goal),
          h(LabNext, { next: progress.next }),
          h('div', { className: 'jw-lab-card-meta' },
            h('span', null, `原件 ${item.source_count}`),
            h('span', null, `提交 ${item.submission_count}`),
            h('span', null, item.acceptance_version ? `验收 v${item.acceptance_version}` : '验收待定'),
            h('span', { className: 'jw-spacer' }),
            h('span', null, String(item.updated_at || '').slice(0, 16).replace('T', ' ')))))))
        }
      } else {
        const active = detail && detail.id === selectedId ? detail : null
        body.push(h('div', { className: 'jw-row', style: { marginBottom: 12 } },
          h('button', { className: 'jw-btn jw-btn-ghost', onClick: () => { setSelectedId(''); setNotice(''); setError('') } },
            h(Icon, { name: 'arrow-left', size: 14 }), '全部实验'),
          h('span', { className: 'jw-muted jw-small' }, selectedId)))
        if (!active) {
          body.push(h('div', { className: 'jw-lab-empty' }, '正在读取实验详情…'))
        } else {
          const progress = labProgress(active)
          const contract = active.acceptance || null
          const issues = active.input_errors || []
          const ordered = active.submissions || []
          const chosen = ordered.find((item) => item.id === subId) || ordered[ordered.length - 1] || null
          const receipt = chosen?.receipt || null
          const version = chosen ? ordered.indexOf(chosen) + 1 : 0
          const isLatest = !!chosen && chosen.id === ordered[ordered.length - 1].id
          // 只有一版时不必写「最新」；翻到旧版才标「历史版本」
          const versionNote = !chosen || ordered.length < 2 ? '' : (isLatest ? '（最新）' : '（历史版本）')
          const criteriaRows = contract
            ? contract.criteria.map((item) => ({
              ...item, hit: (receipt?.criteria || []).find((hit) => hit.id === item.id) || null,
            }))
            : (receipt?.criteria || []).map((item) => ({ ...item, hit: item }))
          const counts = receipt ? {
            passed: Number(receipt.passed ?? (receipt.criteria || []).filter((item) => item.outcome === 'pass').length),
            blocking: Number(receipt.blocking ?? (receipt.criteria || []).filter((item) => ['fail', 'error', 'missing'].includes(item.outcome)).length),
            warnings: Number(receipt.warnings ?? (receipt.criteria || []).filter((item) => item.outcome === 'warning').length),
            review: Number(receipt.pending_review ?? (receipt.criteria || []).filter((item) => item.outcome === 'review').length),
          } : null
          const goalText = String(active.goal || '')
          const goalLong = goalText.length > 150 || goalText.split('\n').length > 3
          const renderMeta = receipt?.render || null

          // ① 结论卡：状态、走到哪一步、接下来该谁做、这一版的交付件——都在第一屏。
          // 以前这些埋在页面最底下，要滚过四块面板才看得到「下载 Excel」。
          body.push(h('div', { className: 'jw-lab-panel jw-lab-verdict' },
            h('header', null,
              h('div', { style: { flex: 1, minWidth: 240 } },
                h('div', { className: 'jw-lab-kicker' }, active.id),
                h('h3', { className: 'jw-lab-name' }, active.name)),
              h(LabStatus, { status: progress.status })),
            h('p', { className: `jw-lab-goal${goalLong && !goalOpen ? ' clamp' : ''}` }, goalText),
            goalLong && h('button', {
              className: 'jw-btn jw-btn-ghost jw-btn-tiny',
              onClick: () => setGoalOpen(!goalOpen),
            }, goalOpen ? '收起目标原文' : '展开目标原文'),
            h(LabRail, { nodes: progress.nodes }),
            h(LabNext, { next: progress.next }),
            h('div', { className: 'jw-lab-meta' },
              h('span', { className: 'jw-lab-tag', style: { marginLeft: 0 } }, labOrigin(active)),
              active.session_id && h('span', { className: 'jw-lab-tag' }, `会话 ${active.session_id}`),
              h('span', { className: 'jw-lab-tag' }, `原件 ${active.sources.length} 份`),
              h('span', { className: 'jw-lab-tag' }, `提交 ${ordered.length} 版`),
              contract && h('span', { className: 'jw-lab-tag' }, `验收 v${contract.version}`)),
            chosen && h('div', { className: 'jw-lab-deliver' },
              h('div', { className: 'jw-lab-deliver-text' },
                h('strong', null, `第 ${version} 版${versionNote}`),
                h('span', { className: 'jw-muted jw-small' },
                  [receipt?.answer_title, renderMeta && Array.isArray(renderMeta.sheets)
                    ? `交付件 ${renderMeta.sheets.length} 张表` : '',
                  renderMeta?.bytes ? fmtBytes(renderMeta.bytes) : '']
                    .filter(Boolean).join(' · '))),
              h('span', { className: 'jw-spacer' }),
              chosen.render_exists && h('a', {
                className: 'jw-btn jw-btn-primary', href: api.labDownloadUrl(active.id, chosen.id, 'render'),
              }, h(Icon, { name: 'download', size: 14 }), '下载交付件'),
              chosen.answer_exists && h('a', {
                className: 'jw-btn jw-btn-ghost', href: api.labDownloadUrl(active.id, chosen.id, 'answer'),
              }, h(Icon, { name: 'file', size: 13 }), '机器答案'),
              h('a', {
                className: 'jw-btn jw-btn-ghost', href: api.labDownloadUrl(active.id, chosen.id, 'receipt'),
              }, h(Icon, { name: 'shield-check', size: 13 }), '验收回执')),
            chosen && !chosen.render_exists && receipt?.status !== 'rejected' && h('div', { className: 'jw-muted jw-small', style: { marginTop: 8 } },
              '这一版没有交付件：先解决回执里的阻断项或渲染异常。'),
            // 翻到旧版时，上面的状态和「接下来该谁做」说的仍是最新一版，别让人对不上
            !isLatest && ordered.length > 1 && h('div', { className: 'jw-muted jw-small', style: { marginTop: 8 } },
              '正在看历史版本：上面的状态和「接下来该谁做」以最新一版为准。')))

          // ② 没入档的附件：它决定这次工作算不算数，要放在结论下面、资料上面。
          issues.length > 0 && body.push(h('div', { className: 'jw-lab-panel jw-lab-issues' },
            h('header', null, h('div', { style: { flex: 1 } },
              h('div', { className: 'jw-lab-kicker' }, '没进原件的附件'),
              h('h3', null, `${issues.length} 个附件没存下来`))),
            h('div', { className: 'jw-banner err', style: { marginBottom: 0 } },
              h(Icon, { name: 'alert', size: 15 }),
              h('span', null, '这些附件不在这次实验的证据快照里，AI 也看得到这条提示；别把它们当成已经留底的资料。在会话里重发一次，或让 AI 按本机路径补收。')),
            h('div', { style: { marginTop: 9 } }, issues.map((item, index) => h('div', {
              key: `${item.at}-${index}`, className: 'jw-lab-critical',
            },
              h('div', { className: 'jw-lab-source-meta' }, String(item.at || '').slice(0, 19).replace('T', ' ')),
              h('div', { className: 'jw-lab-crit-statement' }, item.message))))))

          // ③ 验收准则与回执合成一张表：准则只写一遍，右边跟着「这一版的结果」。
          // 以前验收定义一遍、每版回执再各写一遍，三个版本就是九行几乎一样的字。
          body.push(h('div', { className: 'jw-lab-panel' },
            h('header', null,
              h('div', { style: { flex: 1 } },
                h('div', { className: 'jw-lab-kicker' }, 'AI 定验收 · 平台冻结执行'),
                h('h3', null, contract ? (contract.title || active.name) : '还没有验收定义')),
              ordered.length > 1 && h('div', { className: 'jw-lab-vers' }, ordered.map((item, index) => h('button', {
                key: item.id,
                className: `jw-lab-ver${chosen && item.id === chosen.id ? ' on' : ''}`,
                onClick: () => setSubId(item.id),
              }, `第 ${index + 1} 版`,
              h('span', { className: `jw-lab-ver-dot ${LAB_TONE[item.receipt?.status || item.status] || ''}` })))),
              h('span', { className: 'jw-muted jw-small' },
                contract ? (contract.status === 'self_authored' ? 'AI 自拟 · 未经人工预先确认' : contract.status)
                  : '还没有验收定义')),
            !contract && h('div', { className: 'jw-lab-empty' },
              'AI 看完目标和原件后会自己提出验收标准，提交前先冻结；平台不预置标准答案，也不能被作答者事后放宽。你现在不用做什么。'),
            contract && contract.scope && h('p', { className: 'jw-muted jw-small', style: { margin: '0 0 6px' } }, `范围：${contract.scope}`),
            contract && contract.notes && h('p', { className: 'jw-muted jw-small', style: { margin: '0 0 10px' } }, `说明：${contract.notes}`),
            counts && h('div', { className: 'jw-lab-counts' },
              h('span', null, `第 ${version} 版 · ${criteriaRows.length} 条准则`),
              h('span', { className: 'good' }, `${counts.passed} 通过`),
              counts.blocking > 0 && h('span', { className: 'bad' }, `${counts.blocking} 阻断`),
              counts.warnings > 0 && h('span', { className: 'warn' }, `${counts.warnings} 提示`),
              counts.review > 0 && h('span', { className: 'brand' }, `${counts.review} 待你复核`)),
            criteriaRows.map((item) => {
              const hit = item.hit
              const [outcomeLabel, outcomeTone] = hit ? (LAB_OUTCOME[hit.outcome] || [hit.outcome, '']) : ['', '']
              const needsYou = item.method === 'review'
              return h('div', { key: item.id, className: `jw-lab-crit${needsYou ? ' review' : ''}` },
                h('div', null,
                  h('span', { className: 'jw-lab-crit-id' }, item.id),
                  h('span', { className: 'jw-lab-tag' }, needsYou ? '需你复核' : '自动检查'),
                  h('span', { className: 'jw-lab-tag' }, item.severity === 'warning' ? '提示级' : '阻断级'),
                  hit && h('span', { className: `jw-lab-status${outcomeTone ? ` ${outcomeTone}` : ''}` }, outcomeLabel),
                  h('div', { className: 'jw-lab-crit-statement' }, item.statement)),
                hit?.detail && h('div', { className: 'jw-lab-crit-detail' }, hit.detail),
                needsYou && h('div', { className: 'jw-lab-crit-you' },
                  '平台不替人下结论：这条要你看交付件后自己判断，再把意见直接告诉会话里的 AI。'),
                (hit?.samples || []).length > 0 && h('pre', { className: 'jw-lab-samples' },
                  (hit.samples || []).slice(0, 6).join('\n') + ((hit.samples || []).length > 6 ? `\n…共 ${hit.samples.length} 条样本` : '')))
            }),
            (receipt?.structural_errors || []).length > 0 && h('pre', { className: 'jw-lab-samples' },
              receipt.structural_errors.map((item) => `${item.path}：${item.message}`).join('\n')),
            receipt?.checker_note && h('div', { className: 'jw-banner err' }, h(Icon, { name: 'alert', size: 15 }), h('span', null, receipt.checker_note)),
            receipt?.reviewer_error && h('div', { className: 'jw-banner err' }, h(Icon, { name: 'alert', size: 15 }), h('span', null, receipt.reviewer_error)),
            receipt?.renderer_error && h('div', { className: 'jw-banner err' }, h(Icon, { name: 'alert', size: 15 }), h('span', null, receipt.renderer_error))))

          // ④ 原始资料：默认只给名字、大小、来源；路径和哈希收在「技术细节」里。
          body.push(h('div', { className: 'jw-lab-panel' },
            h('header', null,
              h('div', { style: { flex: 1 } },
                h('div', { className: 'jw-lab-kicker' }, '原始资料'),
                h('h3', null, `${active.sources.length} 份原件`)),
              h('span', { className: 'jw-muted jw-small' },
                contract ? '验收已冻结，输入快照不再变' : '验收冻结前还可以在会话里补资料')),
            active.sources.length
              ? h('div', null, active.sources.map((item) => h('div', { key: item.id, className: 'jw-lab-source' },
                h('span', { className: 'jw-lab-source-icon' }, h(Icon, { name: 'file', size: 14 })),
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', { className: 'jw-lab-source-name' }, item.name),
                  h('div', { className: 'jw-lab-source-meta' },
                    [fmtBytes(item.bytes), `快照 v${item.version}`,
                      labSourceOrigin(item), `SHA-256 ${String(item.sha256).slice(0, 12)}…`]
                      .filter(Boolean).join(' · ')),
                  showTech && h('div', { className: 'jw-lab-path', title: item.path }, item.path)))))
              : h('div', { className: 'jw-lab-empty' },
                active.origin === 'custom'
                  ? '这次会话没有可自动留存的附件。如果给的是本机路径，AI 会让平台按原始字节补收进来。'
                  : '旧版实验没有绑定定制模式会话；原件按当时上传的快照保留，不再提供页面补传。'),
            h('div', { className: 'jw-lab-tech' },
              h('button', {
                className: 'jw-btn jw-btn-ghost jw-btn-tiny',
                onClick: () => setShowTech(!showTech),
              }, showTech ? '收起技术细节' : '技术细节：路径、脚本、哈希'),
              showTech && h('div', { className: 'jw-lab-tech-body' },
                h('div', { className: 'jw-lab-path' }, `AI 的工作目录：${active.work_dir || ''}`),
                contract?.checker && h('div', { className: 'jw-lab-path' },
                  `验收脚本快照：${contract.checker.file} · SHA-256 ${String(contract.checker.sha256).slice(0, 16)}… · 由平台执行，作答者不能改`),
                h('div', { className: 'jw-lab-path' }, `实验目录：${active.work_dir ? active.work_dir.replace(/[\\/]work$/, '') : ''}`)))))

          // ⑤ 方法草稿放最后、用中性提示：它是“以后要不要留着用”，不是本次结果待复核，不抢结论区的动作。
          if (active.asset) {
            const asset = active.asset
            const adopted = asset.confirmed_version != null && !asset.archived
            body.push(h('div', { className: 'jw-lab-panel' },
              h('div', { className: 'jw-lab-kicker' }, '额外留档 · 与本次复核无关'),
              h('div', { className: 'jw-row', style: { alignItems: 'flex-start', gap: 12 } },
                h('div', { style: { flex: 1, minWidth: 220 } },
                  h('h3', { style: { margin: '0 0 4px', fontSize: 15 } }, asset.title || '未命名方法'),
                  h('div', { className: 'jw-muted jw-small', style: { lineHeight: 1.7 } },
                    adopted
                      ? `这套做法已经采用为功能资产（v${asset.confirmed_version}），以后的同类任务可以参考。它不影响这次结果的复核。`
                      : `AI 顺手把这次的做法整理成了方法草稿 v${asset.current_version}。这不需要你现在处理，也不影响交付件下载；以后想复用时，再去「功能资产」决定要不要采用。`)),
                onAssets && h('button', { className: 'jw-btn jw-btn-ghost jw-btn-tiny', onClick: onAssets }, '去功能资产看看')))
            )
          }

          // ⑥ 删除：放最后，默认只摆一个按钮；真要删再展开说清楚删掉什么。
          body.push(h('div', { className: 'jw-lab-danger' },
            confirmDelete
              ? h('div', { className: 'jw-lab-danger-box' },
                h('div', { className: 'jw-lab-danger-text' },
                  h('strong', null, '删除这个实验？'),
                  h('span', { className: 'jw-muted jw-small' },
                    '原件快照、AI 的工作目录、验收记录、每一版答案和交付件都会删掉，删了找不回来。已另存的方法草稿保留。')),
                h('button', {
                  className: 'jw-btn jw-btn-danger-solid', disabled: !!busy,
                  onClick: () => removeLab(active.id),
                }, busy === 'remove' ? '删除中…' : '确认删除'),
                h('button', { className: 'jw-btn', onClick: () => setConfirmDelete(false) }, '取消'))
              : h('button', {
                className: 'jw-btn jw-btn-quiet', onClick: () => setConfirmDelete(true),
              }, h(Icon, { name: 'trash', size: 13 }), '删除这个实验')))
        }
      }

      return h('div', { className: 'jw-root jw-lab' }, h(StyleTag, null), head,
        h('main', { className: 'jw-lab-wrap' }, body.filter(Boolean).map((node, index) => React.cloneElement(node, {
          key: node.key || `lab-block-${index}`,
        }))))
    }

    /** 功能资产详情：只读呈现某一版的方法内容；不在这里跑任何业务脚本。 */
    function AssetContentView({ content: c }) {
      // 五段内容一屏只摆一段。整篇摊开时，光是五段的英文小标题加两张列定义表
      // 就把页面撑满了，真正要读的那段反而被挤到下面。
      const [tab, setTab] = useState('goal')
      const tables = c.presentation?.tables || []
      const checks = c.checks || []
      const panes = [
        {
          key: 'goal', label: '目标与资料',
          node: h(React.Fragment, null,
            h('h4', null, '功能目标'), h('div', { className: 'jw-asset-text' }, c.purpose),
            c.applicability && h(React.Fragment, null,
              h('h4', null, '适用条件与边界'),
              h('div', { className: 'jw-asset-text' }, c.applicability)),
            h('h4', null, '所需资料'), h('div', { className: 'jw-asset-text' }, c.materials)),
        },
        {
          key: 'workflow', label: '执行流程',
          node: h(React.Fragment, null,
            h('h4', null, '执行流程'), h('div', { className: 'jw-asset-text' }, c.workflow)),
        },
        {
          key: 'lessons', label: '判断经验',
          node: h(React.Fragment, null,
            h('h4', null, '判断经验'),
            c.lessons
              ? h('div', { className: 'jw-asset-text' }, c.lessons)
              : h('div', { className: 'jw-asset-muted' }, '这一版还没有可复用判断经验；后续由实测和人工补充。')),
        },
        {
          key: 'tables', label: `交付表 ${tables.length}`,
          node: h(React.Fragment, null,
            h('h4', null, '用户看到的表与字段'),
            tables.length
              ? h('div', { className: 'jw-asset-spec' }, tables.map((table) => h('div', {
                key: table.name, className: 'jw-asset-tablecard',
              },
              h('div', { className: 'jw-asset-tablecard-head' },
                h('strong', null, table.label),
                table.description && h('div', { className: 'jw-asset-muted' }, table.description)),
              h('table', { className: 'jw-asset-cols' },
                h('thead', null, h('tr', null, h('th', null, '显示列名'), h('th', null, '类型'), h('th', null, '格式 / 口径'))),
                h('tbody', null, (table.columns || []).map((col, index) => h('tr', { key: `${col.key}-${index}` },
                  h('td', null, h('div', { className: 'jw-asset-colname' }, col.label),
                    h('span', { className: 'jw-asset-code' }, col.key)),
                  h('td', null, h('span', { className: 'jw-lab-tag', style: { marginLeft: 0 } }, col.type)),
                  h('td', null, [col.format, col.note].filter(Boolean).join(' · ') || '—'))))))))
              : h('div', { className: 'jw-asset-muted' }, '这一版没有定义给用户看的表。')),
        },
        {
          key: 'checks', label: `机械校验 ${checks.length}`,
          node: h(React.Fragment, null,
            h('h4', null, '可跨批次复算的机械校验'),
            checks.length
              ? h('div', null, checks.map((item) => h('div', { key: item.id, className: 'jw-lab-crit', style: { padding: '9px 0' } },
                h('div', null, h('span', { className: 'jw-lab-crit-id' }, item.id),
                  h('div', { className: 'jw-lab-crit-statement' }, item.statement)))))
              : h('div', { className: 'jw-asset-muted' }, '这一版没有登记机械校验规则；不要把“没写校验”理解为已经自动验证通过。')),
        },
      ]
      return h('div', { className: 'jw-asset-content' },
        h('div', { className: 'jw-asset-tabs', role: 'tablist' }, panes.map((pane) => h('button', {
          key: pane.key, type: 'button', role: 'tab', 'aria-selected': pane.key === tab,
          className: `jw-asset-tab${pane.key === tab ? ' on' : ''}`,
          onClick: () => setTab(pane.key),
        }, pane.label))),
        // 面板都渲染、只显示当前这一段：读屏和离线测试照样能拿到全文
        panes.map((pane) => h('section', {
          key: pane.key, className: 'jw-asset-pane', role: 'tabpanel', hidden: pane.key !== tab,
        }, pane.node)))
    }
    function AssetEditor({ editing, setEditing, onSave, onCancel, busy }) {
      const field = (key, label, hint, props = {}) => h('label', { className: 'jw-asset-field' },
        h('span', null, label),
        hint && h('small', null, hint),
        props.multiline
          ? h('textarea', {
            className: `jw-asset-input${props.code ? ' jw-asset-code-input' : ''}`,
            value: editing[key] || '', rows: props.rows || 6, spellCheck: false,
            onChange: (event) => setEditing({ ...editing, [key]: event.target.value }),
          })
          : h('input', {
            className: 'jw-asset-input', type: 'text', value: editing[key] || '',
            onChange: (event) => setEditing({ ...editing, [key]: event.target.value }),
          }))
      return h('div', { className: 'jw-lab-panel' },
        h('div', { className: 'jw-asset-kicker' }, editing.id ? `修订 ${editing.id}` : '人工新建 · 可复用方法'),
        h('h3', { style: { margin: '0 0 12px' } }, editing.id ? '修改内容会保存为新的生效版本' : '新建功能资产'),
        h('div', { className: 'jw-asset-form' },
          field('title', '资产名称', '例如：银行流水入账核对。名称要说明能反复解决的那一类问题，不是本次项目名。'),
          field('purpose', '功能目标', '它替用户解决什么、交付什么结果。', { multiline: true, rows: 3 }),
          field('applicability', '适用条件与边界', '什么时候适用、哪些资料下不能外推；可留空但建议写清。', { multiline: true, rows: 3 }),
          field('materials', '所需资料', '需要哪些资料、各自角色和质量/口径前提。', { multiline: true, rows: 3 }),
          field('workflow', '执行流程', '写清每一步拿什么、产生什么、满足什么门槛才能继续；只写可迁移的方法，不写本次行号、笔数或金额。', { multiline: true, rows: 12 }),
          field('lessons', '判断经验', '适用条件、判断规则、反例、歧义或例外处理；来自实测要说明证据范围，不把一次结果当普遍规律。', { multiline: true, rows: 12 }),
          field('presentationText', '呈现规格 JSON', '定义用户实际看到的表和列、顺序、显示名、类型、格式；中间候选和计算细节不要放这里。', { multiline: true, code: true, rows: 14 }),
          field('checksText', '机械校验（每行 id｜要求）', '只写可跨批次复算的约束，例如覆盖恰好一次、方向金额守恒、未分配行必须披露；不要写死本次数量或答案。', { multiline: true, rows: 6 }),
          field('note', '本次修改说明（可选）', editing.id ? '记录为什么改；只作版本历史说明，不写进业务规则。' : '例如：基于某次实测人工整理。'),
          h('div', { className: 'jw-asset-form-foot' },
            h('button', { className: 'jw-btn jw-btn-primary', disabled: !!busy, onClick: onSave },
              busy === 'asset-save' ? '保存中…' : (editing.id ? '保存为新版本' : '创建并生效')),
            h('button', { className: 'jw-btn jw-btn-ghost', disabled: !!busy, onClick: onCancel }, '取消编辑'),
            h('span', { className: 'jw-asset-muted' },
              editing.id ? '保存后立即成为当前生效版本，后续定制任务直接参考它；旧版本都保留，可随时回看或另存。' : '保存后立即出现在实验区对应功能下，不需要审批。'))))
    }

    const ASSET_FILTERS = [
      { id: 'all', label: '全部', match: () => true },
      { id: 'pending', label: '未采用的草稿', match: (item) => ['draft', 'reconfirm'].includes(item.status) },
      { id: 'confirmed', label: '已采用', match: (item) => item.status === 'confirmed' },
      { id: 'archived', label: '已停用', match: (item) => item.status === 'archived' },
    ]

    /** 功能资产库：这里只决定一套做法要不要留作以后复用（采用），不复核某次任务的结果。 */
    function AssetSpace({ api, onJournal, onLab }) {
      const [assets, setAssets] = useState([])
      const [detail, setDetail] = useState(null)
      const [selectedId, setSelectedId] = useState('')
      const [assetFilter, setAssetFilter] = useState('all')
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [editing, setEditing] = useState(null)
      const [assetConfirmDelete, setAssetConfirmDelete] = useState(false)

      const loadList = useCallback(async () => {
        try {
          const data = await api.get('/assets/list')
          const list = data.assets || []
          setAssets(list)
          setSelectedId((current) => (current && list.some((item) => item.id === current) ? current : (list[0]?.id || '')))
        } catch (caught) {
          setError(caught.message)
        } finally {
          setLoading(false)
        }
      }, [api])
      const fetchAsset = useCallback(async (id, version = '') => {
        const data = await api.get('/assets/view', { id, ...(version ? { version } : {}) })
        return data.asset
      }, [api])

      useEffect(() => {
        loadList()
        const timer = window.setInterval(() => { loadList() }, 5000)
        return () => window.clearInterval(timer)
      }, [loadList])
      useEffect(() => {
        if (!selectedId || (detail && detail.id === selectedId)) return undefined
        let stopped = false
        fetchAsset(selectedId).then((asset) => { if (!stopped) setDetail(asset) }).catch((caught) => { if (!stopped) setError(caught.message) })
        return () => { stopped = true }
      }, [selectedId, detail, fetchAsset])
      useEffect(() => {
        setAssetConfirmDelete(false)
        setEditing(null)
      }, [selectedId])

      const run = async (label, fn) => {
        setBusy(label); setError(''); setNotice('')
        try { await fn() } catch (caught) { setError(caught.message) } finally { setBusy('') }
      }
      const openAsset = async (id, version = '') => {
        if (editing) { setError('先保存或取消当前编辑，再切换、刷新或翻看其它版本。'); return }
        await run(`open:${id}`, async () => {
          setEditing(null)
          const asset = await fetchAsset(id, version)
          setSelectedId(id); setDetail(asset)
        })
      }
      const refreshAll = () => {
        setError(''); setNotice('')
        loadList()
        if (selectedId && !editing) fetchAsset(selectedId).then(setDetail).catch((caught) => setError(caught.message))
      }
      const startEdit = (fresh = false) => {
        if (!fresh && !detail) return
        setNotice(''); setError('')
        setEditing(fresh ? assetFormFromDetail(null, true) : assetFormFromDetail(detail, false))
      }
      const save = () => run('asset-save', async () => {
        const saved = await api.post('/assets/save', assetPayloadFromForm(editing))
        setEditing(null); setDetail(saved.asset_view); setSelectedId(saved.asset.id)
        await loadList()
        setNotice(saved.asset.status === 'reconfirm'
          ? `已保存新草稿 v${saved.version.version}。已采用的 v${saved.asset.confirmed_version} 保持不变；新版本在你点「采用」前，不会被后续任务参考。`
          : `已保存 v${saved.version.version} 为未采用草稿；看过内容、确认可以复用后，点「采用这一版」。`)
      })
      const confirmSelected = () => run('asset-confirm', async () => {
        const version = detail.selected.version
        const saved = await api.post('/assets/confirm', {
          id: detail.id, version, note: '由人工在功能资产页采用此版本，供后续同类任务作为可复用方法参考。',
        })
        setDetail(saved.asset_view); await loadList()
        setNotice(`已采用 v${version}。之后的定制任务会参考这一版；AI 再写草稿也不能替换它。`)
      })
      const toggleArchive = () => run('asset-archive', async () => {
        await api.post('/assets/archive', { id: detail.id, archived: !detail.archived })
        const asset = await fetchAsset(detail.id); setDetail(asset); await loadList()
        setNotice(asset.archived ? '已停用：后续任务不再参考它，各版本仍保留。' : '已重新启用；之前采用的版本保持不变。')
      })
      const restoreVersion = () => run('asset-restore', async () => {
        const from = detail.selected.version
        const saved = await api.post('/assets/restore', { id: detail.id, version: from, note: `由人工在功能资产页从 v${from} 恢复为新的草稿版本。` })
        setDetail(saved.asset_view); await loadList()
        setNotice(`已从 v${from} 另存为新草稿 v${saved.version.version}；旧版本都保留，已采用的版本不受影响。`)
      })
      const removeSelected = () => run('asset-delete', async () => {
        const id = detail.id
        await api.post('/assets/delete', { id })
        setSelectedId(''); setDetail(null); setAssetConfirmDelete(false); await loadList()
        setNotice(`功能资产 ${id} 及其所有版本已永久删除；来源任务不受影响。`)
      })

      const head = h('div', { className: 'jw-head jw-lab-head' },
        h('div', { className: 'jw-head-brand' },
          h('span', { className: 'jw-mark', 'aria-hidden': 'true' }, h(Icon, { name: 'layers', size: 15 })),
          h('h2', { className: 'jw-title' }, '审计工作台'),
          h('span', { className: 'jw-lab-badge' }, '功能资产 · 可复用方法')),
        h('span', { className: 'jw-spacer' }),
        h('div', { className: 'jw-mode-nav' },
          h('button', { className: 'jw-mode-btn', onClick: onJournal }, h(Icon, { name: 'table', size: 13 }), '正式工作区'),
          h('button', { className: 'jw-mode-btn', onClick: onLab }, h(Icon, { name: 'sparkle', size: 13 }), '定制实验'),
          h('button', { className: 'jw-mode-btn lab on', 'aria-current': 'page' }, h(Icon, { name: 'layers', size: 13 }), '功能资产')),
        h('button', {
          className: 'jw-btn jw-btn-ghost jw-btn-icon', title: '刷新功能资产', 'aria-label': '刷新功能资产',
          onClick: refreshAll,
        }, h(Icon, { name: 'refresh', size: 15 })))

      const body = []
      body.push(error && h('div', { className: 'jw-banner err' }, h(Icon, { name: 'alert', size: 15 }), h('span', null, error)))
      body.push(notice && !error && h('div', { className: 'jw-banner ok' }, h(Icon, { name: 'check', size: 15 }), h('span', null, notice)))

      if (!assets.length) {
        body.push(h('section', { className: 'jw-lab-hero' },
          h('div', null,
            h('span', { className: 'jw-lab-badge' }, '功能资产 · 把做成过的方法留下来'),
            h('h1', null, '好用的做法，', h('br'), '留下来下次接着用。'),
            h('p', null, '这里存的是可复用的做事方法，像一份操作说明，不是某一次的结果。AI 在定制交付后可能起草一份：目标与所需资料、流程、经验、给用户看的表、可复算的校验。AI 只负责起草；要不要留作以后复用，由你决定。')),
          h('div', { className: 'jw-lab-route' },
            [['1', 'AI 起草可迁移的做法，不写死当次行号、答案或业务脚本'],
              ['2', '你可以直接改，也可以采用它；不想用就放着或停用'],
              ['3', '只有你点「采用」的版本，后续定制任务才会参考']]
              .map(([n, text]) => h('div', { key: n, className: 'jw-lab-route-item' },
                h('span', { className: 'jw-lab-route-num' }, n), h('span', null, text)))),
          h('div', { className: 'jw-lab-hero-note' },
            '这里只管理可复用方法：不在这里复核某一次交付结果，也不会把你的方法自动改成正式工作区的固定功能。')))
        body.push(h('div', { className: 'jw-row', style: { marginTop: 14 } },
          h('button', { className: 'jw-btn jw-btn-primary', onClick: () => startEdit(true) }, h(Icon, { name: 'plus', size: 14 }), '人工新建资产'),
          h('span', { className: 'jw-asset-muted' }, '库还是空的。AI 起草的和你手工写的都会放在这里。')))
        if (loading) body.push(h('div', { className: 'jw-lab-empty', style: { marginTop: 12 } }, '正在读取功能资产库…'))
        if (editing) body.push(h('div', { style: { marginTop: 18 } },
          h(AssetEditor, { editing, setEditing, onSave: save, onCancel: () => { setEditing(null); setError('') }, busy })))
      } else {
        if (assets.length) {
          body.push(h('div', { className: 'jw-lab-strip' },
            h('span', { className: 'jw-lab-badge' }, '功能资产'),
            h('span', { className: 'jw-lab-strip-text' },
              '这里只决定「这套做法要不要留作以后复用」，不是复核某次交付的结果。AI 只负责起草；只有你点「采用」的版本，后续任务才会参考，新草稿不会盖掉它。'),
            h('span', { className: 'jw-spacer' }),
            h('button', { className: 'jw-btn jw-btn-tiny', onClick: () => startEdit(true) }, h(Icon, { name: 'plus', size: 12 }), '人工新建资产')))
        }
        const counted = assets.map((item) => ({ item }))
        const activeFilter = ASSET_FILTERS.find((item) => item.id === assetFilter) || ASSET_FILTERS[0]
        const shown = counted.filter((row) => activeFilter.match(row.item))
        body.push(h('div', { className: 'jw-lab-section' },
          h('h3', null, '可复用功能资产'), h('span', { className: 'jw-count' }, String(assets.length)),
          h('span', { className: 'jw-muted jw-small' }, '草稿 → 你采用 → 后续任务可参考；不是正式工作区功能'),
          h('span', { className: 'jw-spacer' }),
          h('div', { className: 'jw-lab-filters' }, ASSET_FILTERS.map((item) => {
            const total = counted.filter((row) => item.match(row.item)).length
            if (!total && item.id !== 'all') return null
            return h('button', {
              key: item.id, className: `jw-lab-filter${item.id === assetFilter ? ' on' : ''}`,
              onClick: () => setAssetFilter(item.id),
            }, item.label, h('span', { className: 'jw-lab-filter-n' }, String(total)))
          }))))
        if (loading) body.push(h('div', { className: 'jw-lab-empty' }, '正在读取功能资产库…'))
        else if (!shown.length) body.push(h('div', { className: 'jw-lab-empty' }, `「${activeFilter.label}」这一堆现在是空的。`))
        else {
          const detailNode = editing
            ? h(AssetEditor, { editing, setEditing, onSave: save, onCancel: () => { setEditing(null); setError('') }, busy })
            : (!detail || detail.id !== selectedId)
                ? h('div', { className: 'jw-lab-empty' }, '正在读取资产版本…')
                : (() => {
                  const selected = detail.selected
                  const oldSelected = selected.version !== detail.current_version
                  const sourceName = selected.source?.lab_name || detail.origin?.lab_name || ''
                  return h('div', null,
                    h('div', { className: 'jw-lab-panel' },
                      h('div', { className: 'jw-row', style: { alignItems: 'flex-start', flexWrap: 'wrap', gap: 8 } },
                        h('div', { style: { flex: 1, minWidth: 220 } },
                          h('div', { className: 'jw-lab-kicker' }, detail.id),
                          h('h3', { className: 'jw-lab-name', style: { marginBottom: 4 } }, selected.title || detail.title),
                          h('div', { className: 'jw-asset-muted' },
                            `你正在看 v${selected.version}${oldSelected ? '（历史版本）' : '（当前最新）'} · 当前版本 v${detail.current_version}`
                            + (detail.confirmed_version ? ` · 已采用 v${detail.confirmed_version}` : ' · 尚未采用')
                            + (detail.archived ? ' · 已停用' : ''))),
                        h(AssetStatus, { status: detail.status })),
                      detail.status === 'reconfirm' && h('div', { className: 'jw-lab-next', style: { marginTop: 11 } },
                        h('span', { className: 'jw-lab-next-who' }, '已采用旧版'),
                        h('span', { className: 'jw-lab-next-text' },
                          `你已经采用 v${detail.confirmed_version}；最新 v${detail.current_version} 还只是未采用的草稿。点「采用」之前，后续任务仍只参考 v${detail.confirmed_version}。`)),
                      detail.archived && h('div', { className: 'jw-lab-next platform', style: { marginTop: 11 } },
                        h('span', { className: 'jw-lab-next-who' }, '已停用'),
                        h('span', { className: 'jw-lab-next-text' }, '停用后，后续定制任务不再参考它；历史版本仍可查看，重新启用后才能采用或保存。')),
                      h('div', { className: 'jw-asset-versions' }, (detail.versions || []).slice().reverse().map((item) => h('button', {
                        key: item.version,
                        className: `jw-asset-ver${item.version === selected.version ? ' on' : ''}`,
                        onClick: () => openAsset(detail.id, item.version),
                      }, `v${item.version}`, h('span', { className: `jw-lab-ver-dot ${item.confirmed ? 'good' : item.current ? 'brand' : ''}` }),
                      item.author === 'ai' ? 'AI' : '人工', item.current ? ' · 最新' : '', item.confirmed ? ' · 已采用' : ''))),
                      h('div', { className: 'jw-asset-actions' },
                        !detail.archived && !selected.confirmed && h('button', {
                          className: 'jw-btn jw-btn-primary', disabled: !!busy, onClick: confirmSelected,
                        }, h(Icon, { name: 'shield-check', size: 14 }), busy === 'asset-confirm' ? '采用中…' : `采用 v${selected.version} 这一版`),
                        selected.confirmed && h('button', { className: 'jw-btn jw-btn-ghost', disabled: true },
                          h(Icon, { name: 'shield-check', size: 14 }), '此版本已采用'),
                        !detail.archived && !oldSelected && !editing && h('button', {
                          className: 'jw-btn', disabled: !!busy, onClick: () => startEdit(false),
                        }, h(Icon, { name: 'edit', size: 13 }), '修改并另存为新草稿'),
                        !detail.archived && oldSelected && h('button', {
                          className: 'jw-btn', disabled: !!busy, onClick: restoreVersion,
                        }, h(Icon, { name: 'rotate-ccw', size: 13 }), busy === 'asset-restore' ? '正在另存…' : `以 v${selected.version} 为底另存为新草稿`),
                        h('span', { className: 'jw-spacer' }),
                        h('button', {
                          className: 'jw-btn jw-btn-ghost', disabled: !!busy, onClick: toggleArchive,
                        }, h(Icon, { name: detail.archived ? 'rotate-ccw' : 'pause', size: 13 }),
                        detail.archived ? '重新启用' : '停用资产'),
                        !assetConfirmDelete && h('button', {
                          className: 'jw-btn jw-btn-quiet', disabled: !!busy, onClick: () => setAssetConfirmDelete(true),
                        }, h(Icon, { name: 'trash', size: 13 }), '删除资产')),
                      assetConfirmDelete && h('div', { className: 'jw-banner err', style: { marginTop: 12, marginBottom: 0, flexWrap: 'wrap' } },
                        h(Icon, { name: 'alert', size: 15 }),
                        h('span', { style: { flex: 1, minWidth: 220 } },
                          `永久删除 ${detail.id} 的全部版本？已采用、已停用和草稿版本都会删掉，不能恢复；来源任务会保留。`),
                        h('button', { className: 'jw-btn jw-btn-danger-solid jw-btn-tiny', disabled: !!busy, onClick: removeSelected },
                          busy === 'asset-delete' ? '删除中…' : '确认永久删除'),
                        h('button', { className: 'jw-btn jw-btn-tiny', onClick: () => setAssetConfirmDelete(false) }, '取消')),
                      h('div', { className: 'jw-asset-muted', style: { marginTop: 10 } },
                        `v${selected.version} 由${selected.author === 'ai' ? ' AI 提交草稿' : '人工编辑'} · ${String(selected.created_at || '').slice(0, 16).replace('T', ' ')}`
                        + (selected.note ? ` · 说明：${selected.note}` : '')
                        + (sourceName ? ` · 来源实验「${sourceName}」` : '')),
                      h('div', { className: 'jw-asset-actions', style: { marginTop: 11, paddingTop: 10, borderTop: '1px solid var(--jw-line)' } },
                        h('span', { className: 'jw-asset-muted' }, `查看或导出 v${selected.version} 的文件：`),
                        (detail.files || ['SKILL.md']).map((file) => h('a', {
                          key: file, className: 'jw-btn jw-btn-ghost jw-btn-tiny', style: { textDecoration: 'none' },
                          href: api.assetDownloadUrl(detail.id, selected.version, file),
                        }, h(Icon, { name: 'download', size: 12 }), file)))),
                    h('div', { className: 'jw-lab-panel' },
                      h(AssetContentView, { content: selected.content }),
                      h('div', { className: 'jw-asset-provenance', style: { marginTop: 18 } },
                        `存储：${detail.id}/versions/v${String(selected.version).padStart(4, '0')}/ · 不变版本快照\n`
                        + '包含：SKILL.md、references/lessons.md、assets/presentation.json、checks/contracts.json\n'
                        + '业务实现脚本不固化在本资产中；执行时由 AI 按当次资料和本资产方法现场编写。')))
                })()
          body.push(h('div', { className: 'jw-assets-layout' },
            h('div', { className: 'jw-asset-list' }, shown.map(({ item }) => h('button', {
              key: item.id, className: `jw-asset-card${item.id === selectedId ? ' on' : ''}`,
              onClick: () => openAsset(item.id),
            },
            h('div', { className: 'jw-row', style: { justifyContent: 'space-between', flexWrap: 'nowrap' } },
              h(AssetStatus, { status: item.status }),
              h('span', { className: 'jw-asset-muted' }, `v${item.current_version}`)),
            h('h3', null, item.title), h('p', null, item.purpose || '（尚未写功能目标）'),
            h('div', { className: 'jw-asset-card-meta' },
              h('span', null, `${item.table_count} 张表 · ${item.column_count} 列`),
              h('span', null, `${item.check_count} 条校验`),
              h('span', { className: 'jw-spacer' }),
              h('span', null, item.origin?.lab_id ? `来自 ${item.origin.lab_id}` : '人工新建'))))),
            h('div', { className: 'jw-asset-detail' }, detailNode)))
        }
      }
      return h('div', { className: 'jw-root jw-lab' }, h(StyleTag, null), head,
        h('main', { className: 'jw-lab-wrap' }, body.filter(Boolean).map((node, index) => React.cloneElement(node, {
          key: node.key || `asset-block-${index}`,
        }))))
    }
    /** 实验区的功能框：和「工作区」的功能卡同一套外观，点击后进入这个功能的资产页。 */
    const experimentIcon = (title) => {
      const text = String(title || '')
      if (/流水|银行|收付|收付款|对账|入账/.test(text)) return 'bank'
      if (/折旧|成本|费用|税|计算/.test(text)) return 'calculator'
      if (/序时|凭证|分录|科目|总账/.test(text)) return 'table'
      if (/核对|匹配|比对|勾稽/.test(text)) return 'shield-check'
      return 'layers'
    }

    function ExperimentFunctionTile({ group, onOpen }) {
      const active = Number(group.active_count || 0)
      return h('button', {
        className: `jw-tile${active === 0 ? ' off' : ''}`,
        title: group.purpose || `${group.title}：${active} 项可用资产`,
        onClick: onOpen,
      },
      h('span', { className: 'jw-tile-icon', 'aria-hidden': 'true' },
        h(Icon, { name: experimentIcon(group.title), size: 16 })),
      h('span', { className: 'jw-tile-body' },
        h('span', { className: 'jw-tile-title' }, group.title || '未命名功能'),
        h('span', { className: `jw-chip${active > 0 ? ' on' : ' warn'}` },
          active > 0 ? `${active} 项资产` : '已停用')))
    }

    function ExperimentAddTile({ onStart, opening }) {
      return h('button', {
        className: 'jw-tile jw-tile-add',
        title: '打开 DSH 新会话并切到定制模式',
        disabled: !!opening,
        onClick: onStart,
      },
      h('span', { className: 'jw-tile-icon', 'aria-hidden': 'true' }, h(Icon, { name: 'plus', size: 16 })),
      h('span', { className: 'jw-tile-body' },
        h('span', { className: 'jw-tile-title' }, opening ? '正在打开…' : '新建功能'),
        h('span', { className: 'jw-chip' }, '打开定制会话')))
    }

    /**
     * 实验区：只摆功能框和「＋」。
     * 一次定制交付后 AI 自动把可复用方法写进对应功能；点功能框只看/管理这个功能的资产。
     * 当前不做人工审批：没有草稿审批、采用、待复核闸门，停用/修订/旧版另存立即生效。
     */
    function ExperimentSpace({ api, onJournal, onStartCustom }) {
      const [assets, setAssets] = useState([])
      const [functions, setFunctions] = useState([])
      const [loading, setLoading] = useState(true)
      const [functionId, setFunctionId] = useState('')
      const [assetId, setAssetId] = useState('')
      const [viewVersion, setViewVersion] = useState('')
      const [detail, setDetail] = useState(null)
      const [editing, setEditing] = useState(null)
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [removeConfirm, setRemoveConfirm] = useState(false)
      const [opening, setOpening] = useState(false)

      const fetchAsset = useCallback(async (id, version = '') => {
        const data = await api.get('/assets/view', { id, ...(version ? { version } : {}) })
        return data.asset
      }, [api])

      const loadList = useCallback(async () => {
        try {
          const data = await api.get('/assets/list')
          setAssets(data.assets || [])
          setFunctions(data.functions || [])
        } catch (caught) {
          setError(caught.message)
        } finally {
          setLoading(false)
        }
      }, [api])

      useEffect(() => {
        loadList()
        const timer = window.setInterval(loadList, 4000)
        return () => window.clearInterval(timer)
      }, [loadList])

      useEffect(() => {
        if (!functionId || !functions.length) return
        if (!functions.some((item) => item.id === functionId)) {
          setFunctionId(''); setAssetId(''); setDetail(null); setEditing(null); setRemoveConfirm(false)
        }
      }, [functions, functionId])

      // 详情跟随正在看的资产/版本；编辑时暂停轮询，免得把用户的输入冲掉。
      useEffect(() => {
        if (!assetId || editing) return undefined
        let alive = true
        const pull = () => fetchAsset(assetId, viewVersion)
          .then((asset) => { if (alive) setDetail(asset) })
          .catch((caught) => { if (alive) setError(caught.message) })
        pull()
        const timer = window.setInterval(pull, 4000)
        return () => { alive = false; window.clearInterval(timer) }
      }, [assetId, viewVersion, editing, fetchAsset])

      useEffect(() => { setRemoveConfirm(false) }, [assetId, viewVersion])

      const run = async (label, fn) => {
        setBusy(label); setError(''); setNotice('')
        try { await fn() } catch (caught) { setError(caught.message) } finally { setBusy('') }
      }

      const currentFunction = functions.find((item) => item.id === functionId) || null
      const groupAssets = currentFunction
        ? assets.filter((item) => item.function_id === currentFunction.id).sort((a, b) =>
          (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1)
          || String(b.updated_at).localeCompare(String(a.updated_at)))
        : []

      const openFunction = (group) => {
        if (editing) { setError('先保存或取消当前修改，再切换功能。'); return }
        const first = assets.filter((item) => item.function_id === group.id)
          .sort((a, b) => (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1))[0]
        setError(''); setNotice(''); setRemoveConfirm(false); setEditing(null)
        setFunctionId(group.id); setAssetId(first?.id || ''); setViewVersion(''); setDetail(null)
      }

      const backToFunctions = () => {
        if (editing) { setError('先保存或取消当前修改，再返回全部功能。'); return }
        setError(''); setNotice(''); setRemoveConfirm(false); setEditing(null)
        setFunctionId(''); setAssetId(''); setViewVersion(''); setDetail(null)
      }

      const openAsset = (id, version = '') => {
        if (editing) { setError('先保存或取消当前修改，再切换资产或版本。'); return }
        setError(''); setNotice(''); setRemoveConfirm(false); setEditing(null)
        setAssetId(id); setViewVersion(version); setDetail(null)
      }

      const openVersion = (version) => {
        if (editing) { setError('先保存或取消当前修改，再查看其它版本。'); return }
        setError(''); setNotice(''); setRemoveConfirm(false); setViewVersion(String(version))
      }

      const startEdit = () => {
        if (!detail || detail.archived) return
        setNotice(''); setError('')
        setEditing(assetFormFromDetail(detail, false))
      }

      const refreshAll = () => {
        setError(''); setNotice('')
        loadList()
        if (assetId && !editing) fetchAsset(assetId, viewVersion).then(setDetail).catch((caught) => setError(caught.message))
      }

      const startNewFunction = () => {
        setError(''); setNotice('')
        if (opening) return
        if (typeof onStartCustom !== 'function') {
          setError('当前页面没有连接到 DSH 会话入口。请从 DSH 新建会话，并把模式选为「定制模式」。')
          return
        }
        try {
          onStartCustom()
          setOpening(true)
          window.setTimeout(() => setOpening(false), 1600)
        } catch (caught) {
          setError(`没能打开新会话：${caught?.message || String(caught)}`)
        }
      }

      const save = () => run('asset-save', async () => {
        const saved = await api.post('/assets/save', assetPayloadFromForm(editing))
        setEditing(null); setDetail(saved.asset_view); setAssetId(saved.asset.id); setViewVersion('')
        await loadList()
        setNotice(`已保存 v${saved.version.version}，立即生效；旧版本都保留，可随时回看或另存。`)
      })

      const restoreVersion = () => run('asset-restore', async () => {
        const from = detail.selected.version
        const saved = await api.post('/assets/restore', {
          id: detail.id, version: from, note: `由人工在实验区以 v${from} 为底另存为新版本。`,
        })
        setEditing(null); setDetail(saved.asset_view); setViewVersion('')
        await loadList()
        setNotice(`已从 v${from} 另存为新版本 v${saved.version.version}，立即生效；旧版本都保留。`)
      })

      const toggleArchive = () => run('asset-archive', async () => {
        const target = !detail.archived
        await api.post('/assets/archive', { id: detail.id, archived: target })
        const asset = await fetchAsset(detail.id, viewVersion)
        setDetail(asset); await loadList()
        setNotice(target
          ? '已停用：后续定制任务不再参考这份资产；历史版本仍保留，可重新启用。'
          : '已重新启用：当前版本立即恢复生效，后续任务会参考它。')
      })

      const removeSelected = () => run('asset-delete', async () => {
        const id = detail.id
        const owner = detail.function_id
        await api.post('/assets/delete', { id })
        setRemoveConfirm(false); setEditing(null); setDetail(null)
        const remaining = assets.filter((item) => item.function_id === owner && item.id !== id)
        const next = remaining.find((item) => item.status === 'active') || remaining[0]
        if (next) { setAssetId(next.id); setViewVersion('') } else { setFunctionId(''); setAssetId(''); setViewVersion('') }
        await loadList()
        setNotice(`已删除资产 ${id} 及其全部版本；同功能的其他资产和来源任务不受影响。`)
      })

      const head = h('div', { className: 'jw-head jw-lab-head' },
        h('div', { className: 'jw-head-brand' },
          h('span', { className: 'jw-mark', 'aria-hidden': 'true' }, h(Icon, { name: 'sparkle', size: 15 })),
          h('h2', { className: 'jw-title' }, '审计工作台'),
          h('span', { className: 'jw-lab-badge' }, '实验区')),
        h('span', { className: 'jw-spacer' }),
        h('div', { className: 'jw-mode-nav' },
          h('button', { className: 'jw-mode-btn', onClick: onJournal }, h(Icon, { name: 'table', size: 13 }), '工作区'),
          h('button', { className: 'jw-mode-btn lab on', 'aria-current': 'page' }, h(Icon, { name: 'sparkle', size: 13 }), '实验区')),
        h('button', {
          className: 'jw-btn jw-btn-ghost jw-btn-icon', title: '刷新实验区', 'aria-label': '刷新实验区',
          onClick: refreshAll,
        }, h(Icon, { name: 'refresh', size: 15 })))

      const body = []
      body.push(error && h('div', { className: 'jw-banner err' }, h(Icon, { name: 'alert', size: 15 }), h('span', null, error)))
      body.push(notice && !error && h('div', { className: 'jw-banner ok' }, h(Icon, { name: 'check', size: 15 }), h('span', null, notice)))

      if (!currentFunction) {
        const activeTotal = assets.filter((item) => item.status === 'active').length
        // 第一次进来先讲清这是什么、东西怎么来的；有了功能就收成一条，把位置让给功能框。
        if (!functions.length) {
          body.push(h('section', { className: 'jw-lab-hero' },
            h('div', null,
              h('span', { className: 'jw-lab-badge' }, '实验区 · 按功能收方法'),
              h('h1', null, 'AI 做成的方法，', h('br'), '按功能收在这里。'),
              h('p', null, '在 DSH 新会话里选「定制模式」做一件事，AI 会把这次可复用的做法写下来：目标与所需资料、执行流程、判断经验、给用户看的表、能复算的校验。它按功能归好，你不用先建框。')),
            h('div', { className: 'jw-lab-route' },
              [['1', 'DSH 新会话 → 选「定制模式」→ 给资料、说目标'],
                ['2', 'AI 做成后，把可复用的做法写进对应功能框'],
                ['3', '你可以直接改，也可以停用；保存即生效，旧版本都留着']]
                .map(([n, text]) => h('div', { key: n, className: 'jw-lab-route-item' },
                  h('span', { className: 'jw-lab-route-num' }, n), h('span', null, text)))),
            h('div', { className: 'jw-lab-hero-note' },
              '点下面的「新建功能」会打开 DSH 新会话并切到定制模式。')))
        } else {
          body.push(h('div', { className: 'jw-lab-strip' },
            h('span', { className: 'jw-lab-badge' }, '实验区'),
            h('span', { className: 'jw-lab-strip-text' },
              'AI 做成的方法按功能收在这里：点功能框看做法，可以改、可以停用，保存即生效。'),
            h('span', { className: 'jw-spacer' }),
            h('span', { className: 'jw-exp-stats' },
              h('span', null, `资产 ${assets.length}`),
              h('span', { className: 'on' }, `生效 ${activeTotal}`),
              activeTotal < assets.length && h('span', null, `停用 ${assets.length - activeTotal}`))))
        }
        body.push(h('section', { className: 'jw-board jw-exp-board' },
          h('div', { className: 'jw-board-head' },
            h('div', { className: 'jw-section' }, '功能'),
            h('span', { className: 'jw-board-count' }, String(functions.length)),
            h('span', { className: 'jw-spacer' }),
            h('span', { className: 'jw-muted jw-small' }, loading ? '正在读取实验区…' : 'AI 做成的方法，按功能收在这里')),
          h('div', { className: 'jw-grid' },
            functions.map((group) => h(ExperimentFunctionTile, {
              key: group.id, group, onOpen: () => openFunction(group),
            })),
            h(ExperimentAddTile, { key: '__add__', opening, onStart: startNewFunction }))))
        body.push(h('p', { className: 'jw-board-note jw-exp-note', style: { marginTop: 12 } },
          h(Icon, { name: 'plus', size: 13 }),
          h('span', null, '点「新建功能」会打开 DSH 新会话并切到定制模式。AI 做成后，功能框和资产会自动出现在这里，相关做法归在同一个功能下，不需要审批。')))
      } else {
        body.push(h('div', { className: 'jw-exp-crumbs' },
          h('button', { className: 'jw-btn jw-btn-ghost jw-btn-tiny jw-exp-return', disabled: !!editing, onClick: backToFunctions },
            h(Icon, { name: 'arrow-left', size: 13 }), '全部功能'),
          h('span', { className: 'jw-exp-slash' }, '/'),
          h('span', { className: 'jw-exp-fn-icon', 'aria-hidden': 'true' }, h(Icon, { name: experimentIcon(currentFunction.title), size: 16 })),
          h('strong', { className: 'jw-exp-fn-name' }, currentFunction.title),
          h('span', { className: `jw-chip${currentFunction.active_count > 0 ? ' on' : ' warn'}` },
            currentFunction.active_count > 0 ? `${currentFunction.active_count} 项可用资产` : '已全部停用'),
          currentFunction.archived_count > 0 && h('span', { className: 'jw-muted jw-small' },
            `停用 ${currentFunction.archived_count} 项`)))
        if (currentFunction.purpose) {
          body.push(h('p', { className: 'jw-exp-fn-purpose' }, currentFunction.purpose))
        }

        const editor = editing
          ? h(AssetEditor, { editing, setEditing, onSave: save, onCancel: () => { setEditing(null); setError('') }, busy })
          : null
        const detailNode = editor || (!detail || detail.id !== assetId
          ? h('div', { className: 'jw-lab-panel jw-muted jw-small' }, '正在读取资产…')
          : (() => {
            const selected = detail.selected
            const oldSelected = selected.version !== detail.current_version
            const sourceName = selected.source?.lab_name || detail.origin?.lab_name || ''
            return h(React.Fragment, null,
              h('div', { className: 'jw-lab-panel jw-asset-head' },
                // 标题、状态、动作放一行；下面一行说清「看的是哪一版、谁改的、来自哪次任务」
                h('div', { className: 'jw-asset-head-top' },
                  h('div', { className: 'jw-asset-head-main' },
                    h('h3', { className: 'jw-lab-name' }, selected.title || detail.title),
                    h(AssetStatus, { status: detail.status })),
                  h('div', { className: 'jw-asset-actions' },
                    !detail.archived && oldSelected && h('button', {
                      className: 'jw-btn jw-btn-primary', disabled: !!busy, onClick: restoreVersion,
                    }, h(Icon, { name: 'rotate-ccw', size: 13 }),
                    busy === 'asset-restore' ? '正在另存…' : `以 v${selected.version} 为底另存为新版本`),
                    !detail.archived && !oldSelected && !editing && h('button', {
                      className: 'jw-btn', disabled: !!busy, onClick: startEdit,
                    }, h(Icon, { name: 'edit', size: 13 }), '修改内容'),
                    h('button', {
                      className: 'jw-btn jw-btn-ghost', disabled: !!busy, onClick: toggleArchive,
                      title: detail.archived ? '重新启用后当前版本立即生效' : '停用后后续任务不再参考这份资产，可重新启用',
                    }, h(Icon, { name: detail.archived ? 'rotate-ccw' : 'pause', size: 13 }),
                    detail.archived ? '重新启用' : '停用'),
                    !removeConfirm && h('button', {
                      className: 'jw-btn jw-btn-quiet', disabled: !!busy, onClick: () => setRemoveConfirm(true),
                    }, h(Icon, { name: 'trash', size: 13 }), '删除资产'))),
                h('div', { className: 'jw-asset-head-meta' },
                  `当前生效 v${detail.current_version}`
                  + (oldSelected ? ` · 你正在看历史版本 v${selected.version}` : '')
                  + (detail.archived ? ' · 已停用：后续任务不再参考它，历史版本仍可查看' : '')
                  + ` · v${selected.version} 由${selected.author === 'ai' ? ' AI 提交' : '人工修订'}`
                  + ` · ${String(selected.created_at || '').slice(0, 16).replace('T', ' ')}`
                  + (sourceName ? ` · 来源任务「${sourceName}」` : '')),
                h('div', { className: 'jw-asset-versions' }, (detail.versions || []).slice().reverse().map((item) => h('button', {
                  key: item.version,
                  className: `jw-asset-ver${item.version === selected.version ? ' on' : ''}`,
                  title: `查看 v${item.version}`,
                  onClick: () => openVersion(item.version),
                }, `v${item.version}`, h('span', { className: `jw-lab-ver-dot ${item.current ? 'good' : ''}` }),
                item.author === 'ai' ? 'AI' : '人工', item.current ? ' · 最新' : ' · 历史'))),
                removeConfirm && h('div', { className: 'jw-banner err', style: { marginTop: 12, marginBottom: 0, flexWrap: 'wrap' } },
                  h(Icon, { name: 'alert', size: 15 }),
                  h('span', { style: { flex: 1, minWidth: 220 } },
                    `永久删除这份资产及全部版本？不能恢复；已保存的旧版本也会一起删掉。`
                    + (groupAssets.length <= 1 ? '这是该功能最后一份资产，删除后功能框也会消失。' : '同一功能下的其他资产会保留。')),
                  h('button', {
                    className: 'jw-btn jw-btn-danger-solid jw-btn-tiny', disabled: !!busy, onClick: removeSelected,
                  }, busy === 'asset-delete' ? '删除中…' : '确认永久删除'),
                  h('button', { className: 'jw-btn jw-btn-tiny', onClick: () => setRemoveConfirm(false) }, '取消'))),
              h('div', { className: 'jw-lab-panel jw-asset-body' },
                h(AssetContentView, { content: selected.content }),
                // 文件导出和存储说明是给要接手的人看的：默认折起来，别挡在内容前面
                h('details', { className: 'jw-asset-files' },
                  h('summary', null, `文件与存储 · v${selected.version}`),
                  h('div', { className: 'jw-asset-files-body' },
                    h('div', { className: 'jw-asset-actions' },
                      (detail.files || ['SKILL.md']).map((file) => h('a', {
                        key: file, className: 'jw-btn jw-btn-ghost jw-btn-tiny', style: { textDecoration: 'none' },
                        href: api.assetDownloadUrl(detail.id, selected.version, file),
                      }, h(Icon, { name: 'download', size: 12 }), file))),
                    h('div', { className: 'jw-asset-provenance' },
                      `存储：${detail.id}/versions/v${String(selected.version).padStart(4, '0')}/ · 版本快照只增不改\n`
                      + '包含：SKILL.md、references/lessons.md、assets/presentation.json、checks/contracts.json\n'
                      + '具体业务脚本不固化在资产里；执行时由 AI 按当次资料和这份方法现场编写。')))))
          })())
        if (groupAssets.length > 1) {
          body.push(h('div', { className: 'jw-assets-layout' },
            h('div', { className: 'jw-asset-list' }, groupAssets.map((item) => h('button', {
              key: item.id,
              className: `jw-asset-card${item.id === assetId ? ' on' : ''}`,
              disabled: !!editing && item.id !== assetId,
              onClick: () => openAsset(item.id),
            },
            h('div', { className: 'jw-row', style: { justifyContent: 'space-between', flexWrap: 'nowrap' } },
              h(AssetStatus, { status: item.status }),
              h('span', { className: 'jw-asset-muted' }, `v${item.current_version} · ${item.version_count} 个版本`)),
            h('h3', null, item.title), h('p', null, item.purpose || '（尚未写功能目标）'),
            h('div', { className: 'jw-asset-card-meta' },
              h('span', null, `${item.table_count} 张表 · ${item.column_count} 列`),
              h('span', null, `${item.check_count} 条校验`))))),
            h('div', { className: 'jw-asset-detail' }, detailNode)))
        } else body.push(h('div', { className: 'jw-assets-layout solo' }, h('div', { className: 'jw-asset-detail' }, detailNode)))
      }

      return h('div', { className: 'jw-root jw-lab' }, h(StyleTag, null), head,
        h('main', { className: 'jw-lab-wrap' }, body.filter(Boolean).map((node, index) => React.cloneElement(node, {
          key: node.key || `experiment-block-${index}`,
        }))))
    }

    /**
     * 首页 = 配置区 + 功能区。
     *
     * 为什么不用顶部横向页签：功能会越来越多，横排最后要点半天，还看不见层次。
     * 现在上下两层：配置（环境、序时账）在上，功能卡片在下，一行五个、多了换行。
     */
    function Workbench(props) {
      const t = translate
      const sessionId = props?.sessionId || ''
      const api = useMemo(() => makeApi(() => sessionId), [sessionId])

      const [features, setFeatures] = useState([])
      // 资料类型：纯数据（不拉 torch），决定上传什么、配哪些字段、门槛是什么
      const [kinds, setKinds] = useState([])
      // 给已有工作区加资料：记下是哪个工作区
      const [addTo, setAddTo] = useState('')
      const [aiPick, setAiPick] = useState('')
      const [jobs, setJobs] = useState([])
      const [tasks, setTasks] = useState([])
      // 旧版本删任务留下的 .trash：页面只报个数、给一次清空，不当回收站用
      const [trash, setTrash] = useState({ count: 0, bytes: 0 })
      const [taskId, setTaskId] = useState('')
      // 只有两边：工作区沿用资料门槛/固定功能；实验区是按功能归集的自建方法资产。
      // 两边互不读写 task.json，自建功能也不自动改动工作区的固定功能。
      const [space, setSpace] = useState('journal')
      const [env, setEnv] = useState(null)
      const [repo, setRepo] = useState('')
      const [view, setView] = useState('home')
      // 功能页看功能线上的哪个功能：/job 带上它，Run 里的多个功能各看各的阶段/结果
      const jobFeature = view.startsWith('feature:') ? view.slice(8) : ''
      // 右栏宽度：拖一下就能给功能区让出空间，宽度记在本地
      const [sideW, setSideW] = useState(readSideWidth)
      // 右栏也可以整个收掉：账跑完、只想点功能的时候，把宽度全让给主区
      const [sideCollapsed, setSideCollapsed] = useState(readSideCollapsed)
      const [jobId, setJobId] = useState('')
      const [job, setJob] = useState(null)
      const [review, setReview] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState(false)
      const [epoch, setEpoch] = useState(0)
      const [booting, setBooting] = useState(true)
      const [dragOn, setDragOn] = useState(false)
      const timer = useRef(null)
      const bootRef = useRef({ tries: 0, done: false })

      const loadJobs = useCallback(async () => {
        try {
          const data = await api.get('/jobs')
          const list = data.jobs || []
          setJobs(list)
          setRepo(data.repo || '')
          setBooting(false)
          setError('')
          bootRef.current.done = true
          return list
        } catch (caught) {
          // 应用刚启动时插件的路由可能还没挂上：404 表示"还没起来"，自己重试
          if (!bootRef.current.done) {
            bootRef.current.tries += 1
            if (bootRef.current.tries <= 60) {
              window.setTimeout(() => { loadJobs() }, 1000)
            } else {
              setBooting(false)
              setError(caught.message)
            }
            return null
          }
          setError(caught.message)
          return null
        }
      }, [api])

      const loadFeatures = useCallback(async () => {
        try {
          const data = await api.get('/features')
          setFeatures(data.features || [])
          setKinds(data.kinds || [])
          if (!(data.kinds || []).length) setError(t('kindsMissing'))
        } catch (caught) {
          setError(caught.message)
        }
      }, [api])

      const loadTasks = useCallback(async (selectId) => {
        try {
          const data = await api.get('/tasks')
          const list = data.tasks || []
          setTasks(list)
          setTrash(data.trash || { count: 0, bytes: 0 })
          setTaskId((current) => {
            const want = selectId || current
            // 删掉当前任务后要落到别的任务上，不能指着已经不存在的 id
            if (want && list.some((item) => item.id === want)) return want
            return list[0]?.id || ''
          })
        } catch (caught) {
          setError(caught.message)
        }
      }, [api])

      const loadEnv = useCallback(async (fresh) => {
        try {
          const data = await api.get('/env', fresh ? { fresh: '1' } : {})
          setEnv(data.env)
        } catch (caught) {
          setEnv({ error: caught.message })
        }
      }, [api])

      useEffect(() => {
        loadFeatures()
        loadJobs()
        loadTasks()
        loadEnv(false)
      }, [loadFeatures, loadJobs, loadTasks, loadEnv])

      // 轮询：有东西在算就快一点（1.5s），闲着就慢（5s）。
      // 功能之间的依赖（"清洗跑完现金流才能开始"）也从这份结果里算，
      // 所以清洗一跑完，下一个 tick 就能开始——不用等下一次别的东西刷新。
      useEffect(() => {
        let stopped = false
        let timer = null
        const tick = async () => {
          if (stopped) return
          const list = await loadJobs()
          if (stopped) return
          // **任务清单也得跟着刷**：功能卡上的"待复核/已完成"是从 `task.runs` 来的
          // （/tasks 由 jobs 现算），只刷 /jobs 的话，清洗跑完了页面还显示"等复核"，
          // 得手动点刷新才对——这就是那个 bug。
          await loadTasks()
          if (stopped) return
          const busy = (list || []).some((item) => item.status === 'running'
            || item.status === 'created')
          timer = window.setTimeout(tick, busy ? 1500 : 5000)
        }
        timer = window.setTimeout(tick, 5000)
        return () => {
          stopped = true
          if (timer) window.clearTimeout(timer)
        }
      }, [loadJobs, loadTasks])

      // 切回这个页面（窗口重新聚焦、页签从后台回来）时立刻刷一次：
      // 后台的定时器会被浏览器节流，回来时不该还盯着几分钟前的状态
      useEffect(() => {
        const refresh = () => {
          if (document.visibilityState === 'hidden') return
          loadJobs()
          loadTasks()
        }
        document.addEventListener('visibilitychange', refresh)
        window.addEventListener('focus', refresh)
        return () => {
          document.removeEventListener('visibilitychange', refresh)
          window.removeEventListener('focus', refresh)
        }
      }, [loadJobs, loadTasks])

      useEffect(() => {
        if (!jobId) {
          setJob(null)
          setReview(null)
          return undefined
        }
        let stopped = false
        let misses = 0
        const tick = async () => {
          if (stopped) return
          try {
            const data = await api.get('/job', { id: jobId, feature: jobFeature })
            if (stopped) return
            misses = 0
            setJob(data.job)
            if (data.job.status === 'awaiting_review') {
              const rev = await api.get('/review', { id: jobId })
              if (!stopped) setReview(rev.review)
            } else if (data.job.status !== 'running' && data.job.status !== 'created') {
              setReview(null)
            }
            const delay = pollDelay(data.job.status)
            if (delay > 0 && !stopped) timer.current = window.setTimeout(tick, delay)
          } catch (caught) {
            if (stopped) return
            setError(caught.message)
            // 抢在写 state.json 的那一瞬读、或者网络抖一下，都不该让页面停在这
            // ——以前这里不重排，一次失败就永远不动了。连续失败才放弃。
            misses += 1
            if (misses < 30) timer.current = window.setTimeout(tick, 2000)
          }
        }
        tick()
        return () => {
          stopped = true
          if (timer.current) window.clearTimeout(timer.current)
        }
      }, [api, jobId, epoch, jobFeature])

      // 拖完才落盘（拖动过程中写 localStorage 会卡手）
      useEffect(() => {
        try {
          window.localStorage?.setItem(SIDE_KEY, String(sideW))
        } catch {
          // 存不了就算了，下次用默认宽度
        }
      }, [sideW])

      // 收起状态也要记住：下次进页面还是窄/宽的那个选择
      useEffect(() => {
        try {
          window.localStorage?.setItem(COLLAPSE_KEY, sideCollapsed ? '1' : '0')
        } catch {
          // 存不了就算了，下次默认展开
        }
      }, [sideCollapsed])

      /**
       * 拖分隔条：改的是**右栏**的宽度，所以往左拖 = 右栏变宽。
       *
       * 监听挂在 window 上，是因为鼠标很容易甩出那 11px 的条——只挂在分隔条自己
       * 身上，指针一离开就断；松手时必须摘掉，否则下一次点击会继续改宽度。
       */
      const startDrag = useCallback((event) => {
        if (event.button !== 0) return
        event.preventDefault()
        const startX = event.clientX
        const startW = sideW
        setDragOn(true)
        const move = (ev) => setSideW(clampSide(startW - (ev.clientX - startX)))
        const up = () => {
          setDragOn(false)
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          window.removeEventListener('pointercancel', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        window.addEventListener('pointercancel', up)
      }, [sideW])

      /**
       * 每个任务"跑过哪些功能、到哪一步"——从 `jobs` 现算，不等 `/tasks`。
       *
       * `/tasks` 只在建/删任务、交结论、中止时拉一次；靠它的话"清洗跑完了，
       * 现金流还显示不能开始"，要等下一次拉任务才知道。`jobs` 是每 1.5~5 秒
       * 轮询的，永远比它新——依赖状态用它算，就不会有那段空等。
       *
       * 老运行（没有 task 归属的）从 `/tasks` 带的 runs 里留着，不被覆盖掉。
       */
      const viewTasks = useMemo(() => tasks.map((doc) => {
        const runs = { ...(doc.runs || {}) }
        for (const job of jobs) {
          if (job.task !== doc.id) continue
          const prev = runs[job.feature]
          if (!prev || String(job.created_at) > String(prev.created_at)) {
            runs[job.feature] = job
          }
        }
        return { ...doc, runs }
      }), [tasks, jobs])

      const task = viewTasks.find((item) => item.id === taskId) || viewTasks[0] || null

      const decide = useCallback(async (decisions) => {
        if (!review?.stage) return
        setBusy(true)
        setError('')
        try {
          const data = await api.post('/decide', { job_id: jobId, stage: review.stage, decisions })
          const receipt = data.receipt || {}
          const rejected = receipt.rejected || []
          if (rejected.length) {
            setError(rejected.map((item) => `${item.key}: ${item.reason}`).join('；'))
          } else {
            setNotice(fill(t('submittedN'), { n: receipt.accepted || 0 }))
          }
          setReview(null)
          setEpoch((value) => value + 1)
          loadTasks()
        } catch (caught) {
          setError(caught.message)
        } finally {
          setBusy(false)
        }
      }, [api, jobId, review, loadTasks])

      const waive = useCallback(async () => {
        if (!review?.stage) return
        setBusy(true)
        try {
          await api.post('/decide', { job_id: jobId, stage: review.stage, decisions: [], waive: true })
          setReview(null)
          setEpoch((value) => value + 1)
          loadTasks()
        } catch (caught) {
          setError(caught.message)
        } finally {
          setBusy(false)
        }
      }, [api, jobId, review, loadTasks])

      const resume = useCallback(async () => {
        setBusy(true)
        try {
          await api.post('/resume', { job_id: jobId })
          setEpoch((value) => value + 1)
        } catch (caught) {
          setError(caught.message)
        } finally {
          setBusy(false)
        }
      }, [api, jobId])

      /**
       * 中止：先杀进程再改状态（后端保证顺序），这里只管按下去。
       *
       * 中止之后 `epoch` 加一，轮询按新状态重新开始——aborted 不是"还在跑"，
       * 轮询会自己停下来，不会留一个永远转的圈。
       */
      const stop = useCallback(async () => {
        if (!jobId) return
        setBusy(true)
        setError('')
        try {
          await api.post('/stop', { job_id: jobId })
          setNotice(t('stopped'))
          setEpoch((value) => value + 1)
          loadJobs()
          if (task) loadTasks(task.id)
        } catch (caught) {
          setError(caught.message)
        } finally {
          setBusy(false)
        }
      }, [api, jobId, loadJobs, loadTasks, t, task])

      const wake = useCallback(async () => {
        if (!jobId) return
        setBusy(true)
        try {
          const data = await api.post('/wake', { job_id: jobId })
          setNotice(data.woken ? t('waked') : t('wakeFailed'))
        } catch (caught) {
          setError(caught.message)
        } finally {
          setBusy(false)
        }
      }, [api, jobId, t])

      const chain = useMemo(() => {
        if (!job) return []
        const feature = features.find((item) => item.id === job.feature)
        const runtime = new Map((job.stages || []).map((stage) => [stage.id, stage]))
        if (!feature?.stages?.length) return job.stages || []
        return feature.stages.map((decl) => ({
          ...decl,
          ...(runtime.get(decl.id) || {}),
          title: decl.title || runtime.get(decl.id)?.title || decl.id,
        }))
      }, [features, job])

      // ── 功能卡片的状态（和「新建工作区」面板共用 featureState）──
      const cardState = (feature) => featureState(t, feature, { env, task, features, kinds })

      const currentFeature = view.startsWith('feature:')
        ? features.find((item) => item.id === view.slice(8)) || null
        : null

      /** 打开某个功能；`owner` 用来从别的任务下面的 chip 直接跳过来。 */
      const openFeature = (id, owner) => {
        const which = owner || task
        setView(`feature:${id}`)
        setJobId('')
        setJob(null)
        setReview(null)
        if (which && which.id !== task?.id) setTaskId(which.id)
        // 已有运行就直接打开最近那个：只认这个任务的，别把别的任务的运行翻出来
        const run = which?.runs?.[id]
        const latest = run?.job_id
          || (which ? jobs.find((item) => item.task === which.id
            && (item.feature === id
              || (Array.isArray(item.features) && item.features.some((f) => f.id === id))))?.job_id : '')
          || ''
        if (latest) setJobId(latest)
      }

      const openFeatureFor = (ownerId, featureId) => {
        openFeature(featureId, viewTasks.find((item) => item.id === ownerId) || null)
      }

      /** 新建工作区：先起个名字，建好之后再往里加资料。 */
      const openCreate = () => {
        setAddTo('')
        setAiPick('')
        setView('new')
        setJobId('')
        setJob(null)
        setReview(null)
      }

      /** 给某个工作区加资料（上传后再按组选类型）。 */
      const openAdd = (owner = '') => {
        setAddTo(String(owner || ''))
        setAiPick('')
        setView('add')
        setJobId('')
        setJob(null)
        setReview(null)
      }

      /** 给某个工作区走 AI 上传（整批上传 → AI 出方案 → 人确认）。 */
      const openAi = (owner = '', batch = '') => {
        setAddTo(String(owner || ''))
        setAiPick(String(batch || ''))
        setView('ai')
        setJobId('')
        setJob(null)
        setReview(null)
      }

      /** 改某个工作区已加入资料的字段配置。 */
      const openConfig = (owner = '') => {
        setAddTo(String(owner || ''))
        setAiPick('')
        setView('config')
        setJobId('')
        setJob(null)
        setReview(null)
      }

      if (space === 'lab') {
        return h(ExperimentSpace, {
          api, onStartCustom: props?.onStartCustom,
          onJournal: () => { setError(''); setNotice(''); setSpace('journal') },
        })
      }

      const head = h('div', { className: 'jw-head' },
        h('div', { className: 'jw-head-brand' },
          h('span', { className: 'jw-mark', 'aria-hidden': 'true' }, h(Icon, { name: 'table', size: 15 })),
          h('h2', { className: 'jw-title' }, t('title')),
          repo && h('span', { className: 'jw-path', title: repo }, repo)),
        h('span', { className: 'jw-spacer' }),
        // 当前任务放页头：所有功能都在这份账上跑，随时能看清现在是谁、也能直接切
        tasks.length > 0 && h('div', { className: 'jw-switcher' },
          h(Icon, { name: 'file', size: 14 }),
          h('select', {
            className: 'jw-select jw-switcher-select',
            value: task?.id || '',
            title: t('taskCurrent'),
            onChange: (event) => setTaskId(event.target.value),
          }, tasks.map((item) => h('option', { key: item.id, value: item.id }, item.name))),
          h(Icon, { name: 'chevron-down', size: 13, className: 'jw-switcher-caret' })),
        // 没有全局「开始处理」：开始是功能自己的事，进到哪个功能就只跑哪个
        h('button', {
          className: 'jw-btn jw-btn-primary',
          onClick: () => openCreate(),
        }, h(Icon, { name: 'plus', size: 15 }), t('newJob')),
        h('div', { className: 'jw-mode-nav' },
          h('button', { className: 'jw-mode-btn on', 'aria-current': 'page' }, h(Icon, { name: 'table', size: 12 }), '工作区'),
          h('button', {
            className: 'jw-mode-btn lab', title: '实验区：AI 做成的方法自动按功能收好；点功能框查看和管理资产',
            onClick: () => { setError(''); setNotice(''); setSpace('lab') },
          }, h(Icon, { name: 'sparkle', size: 12 }), '实验区')),
        h('button', {
          className: 'jw-btn jw-btn-ghost jw-btn-icon',
          title: t('refresh'),
          'aria-label': t('refresh'),
          onClick: () => { loadJobs(); loadTasks(); loadEnv(true) },
        }, h(Icon, { name: 'refresh', size: 15 })),
        // 常驻开关：右栏收起后就靠它把工作区列表叫回来
        h('button', {
          className: `jw-btn jw-btn-ghost jw-side-toggle${sideCollapsed ? ' on' : ''}`,
          title: sideCollapsed ? t('taskTab') : t('collapse'),
          'aria-expanded': sideCollapsed ? 'false' : 'true',
          onClick: () => setSideCollapsed((value) => !value),
        },
        h(Icon, { name: 'panel-right', size: 15 }),
        h('span', null, t('taskTab')),
        tasks.length > 0 && h('span', { className: 'jw-count' }, String(tasks.length))))

      const body = []
      // 连接中不摆一行字：摆三块正在读的形状，文案留给读屏
      body.push(booting && !error && h('div', { className: 'jw-skeleton', 'aria-label': t('connecting') },
        h('span', { className: 'jw-skeleton-line' }),
        h('span', { className: 'jw-skeleton-line' }),
        h('span', { className: 'jw-skeleton-line' })))
      body.push(error && h('div', { className: 'jw-banner err' },
        h(Icon, { name: 'alert', size: 15 }), h('span', null, error)))
      body.push(notice && !error && h('div', { className: 'jw-banner ok' },
        h(Icon, { name: 'check', size: 15 }), h('span', null, notice)))

      if (view === 'home') {
        // 主区 = 环境 + 资料 + 功能。右栏全是工作区：切工作区是换一批资料，
        // 跟功能不是一回事。资料卡放在功能上面：先有资料，功能才谈得上跑。
        body.push(h(EnvCard, { t, env, onOpen: () => setView('env') }))
        body.push(h(DatasetPanel, {
          api, t, task, kinds, busy, onError: setError,
          configLocked: hasActiveRun(task, jobs),
          onAdd: () => (task ? openAdd(task.id) : openCreate()),
          onAddAi: () => (task ? openAi(task.id) : openCreate()),
          onResumeAi: (batch) => (task ? openAi(task.id, batch) : openCreate()),
          onEditConfig: () => openConfig(task?.id || ''),
        }))
        // 和资料同一块板：两行格子同宽，资料在上、功能在下，一眼对得上
        body.push(h('section', { className: 'jw-board' },
          h('div', { className: 'jw-board-head' },
            h('div', { className: 'jw-section' }, t('sectionFeature'))),
          // 一组卡片，顺序就是功能声明的顺序（对方科目 → 清洗 → 现金流 / 分录测试
          // → 合并 → 核对）。工作区可以同时装账和流水，所以不再按"层"分区；
          // 缺资料的卡片自己会说缺哪一类，并给一个加资料的入口。
          h('div', { className: 'jw-grid' },
            features.map((feature) => h(FeatureTile, {
              key: feature.id,
              feature,
              state: cardState(feature),
              active: false,
              onOpen: () => openFeature(feature.id),
            })))))
      }

      if (view === 'new') {
        body.push(h(WorkspaceCreate, {
          api, t, busy, setBusy,
          onError: setError,
          onCancel: () => {
            setView('home')
            setAiPick('')
            setJobId(''); setJob(null); setReview(null)
          },
          onCreated: async (created) => {
            if (created?.id) {
              setTasks((list) => [created, ...list.filter((item) => item.id !== created.id)])
              setTaskId(created.id)
            }
            await loadTasks(created?.id)
            setView('home')
          },
        }))
      }

      if (view === 'add') {
        const owner = tasks.find((item) => item.id === addTo) || null
        if (!owner) {
          // 工作区被删了/切走了：给个出口，别对着一片空白配字段。
          // （不能在渲染里 setView：那是渲染期改状态，React 会警告并可能死循环）
          body.push(h('div', { className: 'jw-card' },
            h('header', null, h('h3', null, t('taskGone'))),
            h('div', { className: 'jw-actions' },
              h('button', {
                className: 'jw-btn jw-btn-primary',
                onClick: () => { setView('home'); setAddTo(''); setAiPick('') },
              }, t('back')))))
        } else {
          body.push(h(DatasetAdd, {
            api, t, busy, setBusy,
            kinds, features, task: owner,
            onCancel: () => { setView('home'); setAddTo(''); setAiPick('') },
            onError: setError,
            onCreated: async (created) => {
              if (created?.id) {
                setTasks((list) => [created, ...list.filter((item) => item.id !== created.id)])
                setTaskId(created.id)
              }
              await loadTasks(created?.id)
              setView('home')
              setAddTo('')
              setAiPick('')
            },
          }))
        }
      }

      if (view === 'ai') {
        const owner = tasks.find((item) => item.id === addTo) || null
        if (!owner) {
          body.push(h('div', { className: 'jw-card' },
            h('header', null, h('h3', null, t('taskGone'))),
            h('div', { className: 'jw-actions' },
              h('button', {
                className: 'jw-btn jw-btn-primary',
                onClick: () => { setView('home'); setAddTo(''); setAiPick('') },
              }, t('back')))))
        } else {
          body.push(h(DatasetAdd, {
            ai: true,
            preset: aiPick ? { aiBatch: aiPick } : undefined,
            api, t, busy, setBusy,
            kinds, features, task: owner,
            onCancel: () => { setView('home'); setAddTo(''); setAiPick('') },
            onError: setError,
            onCreated: async (created) => {
              if (created?.id) {
                setTasks((list) => [created, ...list.filter((item) => item.id !== created.id)])
                setTaskId(created.id)
              }
              await loadTasks(created?.id)
              setView('home')
              setAddTo('')
              setAiPick('')
            },
          }))
        }
      }

      if (view === 'config') {
        const owner = tasks.find((item) => item.id === addTo) || null
        if (!owner) {
          body.push(h('div', { className: 'jw-card' },
            h('header', null, h('h3', null, t('taskGone'))),
            h('div', { className: 'jw-actions' },
              h('button', {
                className: 'jw-btn jw-btn-primary',
                onClick: () => { setView('home'); setAddTo(''); setAiPick('') },
              }, t('back')))))
        } else {
          body.push(h(ConfigEdit, {
            api, t, kinds, busy, setBusy, task: owner,
            onCancel: () => { setView('home'); setAddTo(''); setAiPick('') },
            onError: setError,
            onSaved: async (updated) => {
              if (updated?.id) {
                setTasks((list) => [updated, ...list.filter((item) => item.id !== updated.id)])
                setTaskId(updated.id)
              }
              await loadTasks(updated?.id)
              await loadJobs()
              setNotice(t('configSaved'))
              setError('')
              setView('home')
              setAddTo('')
              setAiPick('')
            },
          }))
        }
      }

      /** 在这个功能里开工：用**当前工作区**的资料跑这一个功能。 */
      const startFeature = async (featureId) => {
        if (!task) return
        setBusy(true)
        setError('')
        try {
          // 资料清单 → 输入：kind 就是 jobflow 的角色，一份资料可以有多个文件
          // （12 个月的流水）。后端只管拼 `--input 角色=路径`。
          // 只传这个功能真正需要的资料：bank_merge 只要流水，别把账也塞进去
          // （那会让它的输入哈希受账本变化影响，也白复制一份）。
          const feature = (features || []).find((item) => item.id === featureId)
          const needed = new Set(feature?.needs || [])
          const inputs = []
          const mappings = {}
          const bankGroups = []
          let bankGroupsReady = true
          for (const dataset of task.datasets || []) {
            if (needed.size && !needed.has(dataset.kind)) continue
            for (const file of dataset.files || []) {
              inputs.push({ role: dataset.kind, file: file.file, options: file.options })
            }
            if (dataset.mapping && Object.keys(dataset.mapping).length) {
              mappings[dataset.kind] = dataset.mapping
            }
            if (dataset.kind === 'bank') {
              // 新路径：整组读法（组映射 + 每张表）。老工作区的组没有组映射，
              // 就别硬塞，退回 options → bank-options 的兼容路。
              for (const group of dataset.groups || []) {
                if (!group.mapping || !Object.keys(group.mapping).length) {
                  bankGroupsReady = false
                }
                bankGroups.push(group)
              }
            }
          }
          const data = await api.post('/start', {
            feature: featureId,
            inputs,
            mapping: mappings.ledger || {},
            bank_mapping: mappings.bank || {},
            bank_groups: bankGroupsReady ? bankGroups : [],
            task: task.id,
          })
          setJobId(data.job_id)
          setEpoch((value) => value + 1)
          loadJobs()
          loadTasks(task.id)
        } catch (error) {
          setError(`${t('start')}: ${error.message}`)
        } finally {
          setBusy(false)
        }
      }

      if (view === 'env') {
        body.push(h(Detail, { title: t('envTab'), t, onBack: () => setView('home') },
          h(EnvPanel, { api, t, env, onReload: () => loadEnv(true), onError: setError })))
      }

      if (currentFeature) {
        const state = cardState(currentFeature)
        // 只列**这个任务**在这份账上跑出来的运行：全局列表里混着别的任务和
        // 命令行留下的一堆运行，看起来就像"任务删了东西还在"
        const tabJobs = task
          ? jobs.filter((item) => item.task === task.id
            && (item.feature === currentFeature.id
              || (Array.isArray(item.features)
                && item.features.some((f) => f.id === currentFeature.id))))
          : []
        // 这个功能会接谁的结果：功能自己声明（`accepts_upstream`），那份跑完了就接
        const up = (currentFeature.accepts_upstream || [])
          .map((id) => ({
            id,
            name: (features.find((item) => item.id === id) || {}).name || id,
            run: task?.runs?.[id],
          }))
          .find((item) => item.run?.status === 'done' && !runIsStale(task, item.run)) || null
        const jobStale = !!job && job.status === 'done' && runIsStale(task, job)
        body.push(h(Detail, {
          title: currentFeature.name,
          hint: currentFeature.description,
          t,
          onBack: () => { setView('home'); setJobId(''); setJob(null); setReview(null) },
        },
        h('div', { className: 'jw-row' },
          tabJobs.length > 0
            ? h(React.Fragment, null,
              h('span', { className: 'jw-muted jw-small' }, t('job')),
              h('select', {
                className: 'jw-select', value: jobId || tabJobs[0].job_id, style: { maxWidth: 380 },
                onChange: (event) => { setError(''); setNotice(''); setJobId(event.target.value) },
              },
              tabJobs.map((item) => h('option', { key: item.job_id, value: item.job_id },
                `${statusWord(t, item.status)} · ${String(item.created_at || '').slice(5, 16)} · ${item.job_id.slice(-6)}`
                + `${item.status === 'done' && runIsStale(task, item) ? ` · ${t('oldConfig')}` : ''}`))))
            : h('span', { className: 'jw-muted jw-small' }, t('noRuns')),
          h('span', { className: 'jw-spacer' }),
          // 在跑就给一个停的出口。以前只能关页面，进程还在吃 GPU。
          (job?.status === 'running' || job?.stalled) && h('button', {
            className: 'jw-btn jw-btn-ghost jw-btn-danger',
            disabled: !!busy,
            onClick: stop,
          }, h(Icon, { name: 'stop', size: 13 }), busy ? t('stopping') : t('stop')),
          h('button', {
            className: 'jw-btn jw-btn-primary',
            disabled: state.disabled || state.startDisabled || !!busy,
            onClick: () => startFeature(currentFeature.id),
          }, h(Icon, { name: 'play', size: 13 }), busy ? t('starting') : t('startRun')),
          // 跨层功能：这一页能做的不止"知道为什么不能跑"，直接把该建的任务开了
          // 缺资料：直接带到加资料页（不用回首页再猜该加什么）
          (state.missingKinds || []).length > 0 && h('button', {
            // 缺资料时「开始处理」是死的，这个按钮是这一页唯一能做的事
            className: 'jw-btn jw-btn-primary',
            onClick: () => { openAdd(task.id) },
          }, fill(t('createForKind'), {
            name: (kinds.find((item) => item.id === state.missingKinds[0]) || {}).label
              || state.missingKinds[0],
          }))),
        up && h('div', { className: 'jw-muted jw-small' },
          fill(t('usesUpstream'), { name: up.name })),
        !job && !tabJobs.length && state.note
          && h('div', { className: `jw-banner${state.missingKinds ? '' : ' err'}` },
            h(Icon, { name: state.missingKinds ? 'info' : 'alert', size: 15 }),
            h('span', null, state.note)),
        !job && tabJobs.length > 0 && h('div', { className: 'jw-muted jw-small' }, t('empty')),
        jobStale && h('div', { className: 'jw-banner', style: { marginBottom: 10 } },
          h(Icon, { name: 'alert', size: 15 }), h('span', null, t('runStaleHint'))),
        job && h(JobView, {
          job, chain, review, api, t, busy,
          onDecide: decide, onWaive: waive, onWake: wake,
          onResume: resume, onStop: stop,
        })))
      }

      return h('div', { className: 'jw-root' }, h(StyleTag, null), head,
        h('div', { className: `jw-split${sideCollapsed ? ' collapsed' : ''}` },
          h('main', { className: 'jw-main' },
            // body 是个动态数组：不补 key，React 每轮都警告一遍
            body.filter(Boolean).map((node, index) => React.cloneElement(node, {
              key: node.key || `block-${index}`,
            }))),
          // 收起后连分隔条一起拿掉：该占满就占满，不留一条假边框
          !sideCollapsed && h('div', {
            className: `jw-gutter${dragOn ? ' dragging' : ''}`,
            role: 'separator',
            'aria-orientation': 'vertical',
            title: t('resizeHint'),
            onPointerDown: startDrag,
            onDoubleClick: () => setSideW(SIDE_DEFAULT),
          }),
          !sideCollapsed && h('aside', { className: 'jw-side', style: { width: sideW } },
            h(TaskRail, {
              kinds,
              api, t, tasks: viewTasks, features, trash,
              activeId: task?.id || '',
              onChanged: async (selectId) => {
                await loadTasks(selectId)
                const list = await loadJobs()
                // 删掉的任务连同它名下的运行记录一起没了：详情还挂在那条 job 上的话，
                // 轮询会一直报"找不到任务"，所以退回首页
                if (jobId && !(list || []).some((item) => item.job_id === jobId)) {
                  setJobId('')
                  setView('home')
                }
              },
              onUse: (id) => setTaskId(id),
              onOpenFeature: openFeatureFor,
              onNew: () => openCreate(),
              onCollapse: () => setSideCollapsed(true),
              onError: setError,
            }))))
    }

    /**
     * 一次运行的整块视图：头部 + 阶段链 + （在跑 / 待办 / 结果）。
     *
     * 单独抽出来是为了能离线渲染：这个仓库里没有浏览器，`Workbench` 的数据靠
     * effect 拉，SSR 不会跑 effect——只有把它做成纯组件，才能拿真账的 JSON
     * 渲染一遍确认不炸。
     */
    /** 作业头的状态徽标：图标 + 词，颜色只是辅助。 */
    const JOB_ICON = {
      done: 'check', failed: 'x', awaiting_review: 'pause', aborted: 'minus',
      running: 'loader', created: 'loader',
    }

    function JobView({ job, chain, review, api, t, busy, onDecide, onWaive, onWake, onResume, onStop }) {
      const live = job.status === 'running' || job.status === 'created'
      const tone = job.status === 'done' ? 'good'
        : job.status === 'failed' ? 'bad'
          : job.status === 'awaiting_review' ? 'warn'
            : live ? 'brand' : ''
      const lastLog = (job.running?.log || []).slice(-1)[0] || job.running?.label || ''
      return h(React.Fragment, null,
        h('div', { className: 'jw-card jw-jobcard' },
          h('header', { className: 'jw-jobhead' },
            h('h3', null, job.pipeline_name || job.feature_name || job.feature),
            h('span', { className: `jw-status${tone ? ` ${tone}` : ''}` },
              h(Icon, { name: JOB_ICON[job.status] || 'circle', size: 13,
                className: live ? 'spin' : undefined }),
              statusWord(t, job.status)),
            h('span', { className: 'jw-spacer' }),
            h('span', { className: 'jw-mono jw-muted jw-jobid' }, job.job_id),
            h('span', { className: 'jw-muted jw-small' },
              `${job.input?.filename || ''}${job.created_at ? ` · ${job.created_at}` : ''}`)),
          // 一条功能线的步骤：外层是一个 job，点开能看见它跑到哪一段。
          // 单功能的老 job 没有 features，不显示这一条。
          Array.isArray(job.features) && job.features.length > 1
            && h('div', { className: 'jw-row', style: { flexWrap: 'wrap', marginTop: 8 } },
              job.features.map((step) => h('span', {
                key: step.id,
                className: `jw-chip${step.id === job.feature ? ' on' : ''}`
                  + `${step.status === 'failed' ? ' bad' : ''}`
                  + `${step.status === 'awaiting_review' ? ' warn' : ''}`,
              }, `${step.name || step.id} · ${statusWord(t, step.status)}`))),
          h(Stages, { chain: chain || job.stages || [], t }),
          // 在跑的这一步：把最新一行进度垫在步骤条下面。CPU 上模型识别要
          // 几分钟，只显示一个"正在跑"人会以为卡死了。
          job.running && h('div', { className: 'jw-progress' },
            h('div', { className: 'jw-progress-bar' }),
            h('div', { className: 'jw-progress-line' },
              h(Icon, { name: 'loader', size: 13, className: 'spin' }),
              h('span', null, `${t('running')}：${lastLog} · ${job.running.seconds}s`))),
          job.status === 'failed' && h('div', { className: 'jw-banner err', style: { marginTop: 10 } },
            h(Icon, { name: 'alert', size: 15 }),
            h('span', null, job.error || t('failed'))),
          // 状态还说"正在跑"、后台却没有这个进程：多半是被中止过或插件重启过。
          // 不写清楚，页面就一直转圈，人只会以为"卡了"。
          job.stalled && h('div', { className: 'jw-banner err', style: { marginTop: 10 } },
            h(Icon, { name: 'alert', size: 15 }),
            h('span', null,
              h('strong', null, t('stalled')),
              h('div', { className: 'jw-small' }, t('stalledHint')))),
          (job.status === 'failed' || job.status === 'aborted' || job.stalled)
            && h('div', { className: 'jw-row', style: { marginTop: 8 } },
              h('button', { className: 'jw-btn', disabled: !!busy, onClick: onResume },
                h(Icon, { name: 'rotate-ccw', size: 14 }), t('resume')),
              job.stalled && h('button', {
                className: 'jw-btn jw-btn-ghost jw-btn-danger', disabled: !!busy, onClick: onStop,
              }, h(Icon, { name: 'stop', size: 13 }), t('stop'))),
          job.status === 'running' && !job.stalled && h('div', { className: 'jw-row', style: { marginTop: 8 } },
            h('button', { className: 'jw-btn jw-btn-ghost jw-btn-danger', disabled: !!busy, onClick: onStop },
              h(Icon, { name: 'stop', size: 13 }), t('stop'))),
          job.status === 'aborted' && h('div', { className: 'jw-muted jw-small', style: { marginTop: 10 } },
            `${t('stopped')}。${t('stalledHint')}`),
          job.running?.log?.length
            && h('div', { className: 'jw-terminal' },
              h('div', { className: 'jw-terminal-head' },
                h(Icon, { name: 'terminal', size: 13 }),
                h('span', null, t('logTitle'))),
              h('pre', { className: 'jw-log' }, job.running.log.join('\n')))),

        job.status === 'awaiting_review' && review && h(ReviewTable, {
          review,
          submitted: review.submitted || {},
          t,
          busy,
          onSubmit: onDecide,
          onWaive,
          onWake,
        }),

        job.status === 'done' && h(ResultPanel, { job, t, api }),

        !job.running && !['awaiting_review', 'done', 'failed', 'aborted'].includes(job.status)
          && h('div', { className: 'jw-card' },
            h('p', { className: 'jw-muted jw-small', style: { margin: 0 } }, t('empty'))))
    }

    // ── 插件入口 ──────────────────────────────────────────────────────────

    /** 实验区的加号：走 DSH 自己的会话入口，新建/复用空白会话并预选定制模式。 */
    function startCustomSession(uiWorkspace) {
      if (!uiWorkspace || typeof uiWorkspace.startSession !== 'function') {
        throw new Error('DSH 的会话入口还没有就绪，请稍后再试')
      }
      return uiWorkspace.startSession(undefined, { agentPreset: 'custom' })
    }

    function apply(ctx) {
      ctx.effect(() => {
        try {
          const bound = ctx.locale?.bind?.(NS)
          translate = (key) => {
            const value = typeof bound === 'function' ? bound(key) : undefined
            if (typeof value === 'string' && value && value !== key) return value
            return DICT.zh[key] ?? key
          }
        } catch {
          translate = (key) => DICT.zh[key] ?? key
        }
        const register = ctx.locale?.register?.(NS, DICT)
        return () => {
          translate = (key) => DICT.zh[key] ?? key
          if (typeof register === 'function') register()
        }
      }, `${NS}: dictionary`)

      // 两处都挂：
      //   · 左侧边栏一个图标（主区整页）——工作台不属于某个对话，它是账自己的地方；
      //   · 对话里一个页签——就在当前会话里看，不用先离开对话。
      // 用的是同一个组件，数据、任务、进度完全同一份；区别只在进的门。
      const openCustomSession = () => startCustomSession(
        typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : ctx.uiWorkspace)
      /** 只给工作台补一个动作；其余 slot props 原样传下去。 */
      const WorkbenchWithSession = (props) => h(Workbench, { ...props, onStartCustom: openCustomSession })

      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: NS,
        locale: NS,
      }, WorkbenchWithSession))

      ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: 'journal',
        order: 40,
        label: () => translate('tab'),
        locale: NS,
      }, WorkbenchWithSession))

      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: NS,
        order: 30,
        label: () => translate('tab'),
        locale: NS,
      }, function JournalPanelIcon(props) {
        const size = typeof props?.size === 'number' ? props.size : 18
        return h('svg', {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
        h('path', { d: 'M5 3h11l3 4v14H5z' }),
        h('path', { d: 'M9 9h6M9 13h6M9 17h4' }))
      }))
    }

    return {
      name: NS,
      inject: ['slots', 'locale'],
      apply,
      // 离线渲染测试用（浏览器里没人读它）：没有浏览器时靠它验证组件不炸。
      __internals: { Icon, ICONS, Workbench, JobView, Stages, ReviewTable, ResultPanel, EnvPanel,
        SheetPreview, SheetTable, ReportFrame, windowOf, columnLayout, textWidth, WorkspaceCreate, DatasetAdd, DatasetPanel, TaskRail, EnvCard,
        FeatureTile, Detail, featureState, chipClass, pollDelay, runIsStale, hasActiveRun,
        ConfigEdit, IntakePendingBanner, DICT, translate, LabSpace, LabStatus, labOrigin, labSourceOrigin, LAB_STATUS, LAB_OUTCOME,
        LAB_FILTERS, labProgress,
        ExperimentSpace, ExperimentFunctionTile, ExperimentAddTile, experimentIcon, startCustomSession,
        AssetSpace, AssetStatus, ASSET_STATUS, ASSET_FILTERS, assetFormFromDetail, assetPayloadFromForm, AssetEditor, AssetContentView },
    }
  },
})
