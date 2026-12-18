/**
 * 离线渲染 `client.js` 里的组件。
 *
 * 这个仓库里没有浏览器、插件也要装进 DSH 才能跑起来，所以"页面改完有没有炸"
 * 只能靠把组件真的渲一遍：`react-dom/server` 出 HTML，再用字符串断言关键结构。
 * 抓不到样式好不好看，但能抓到"少一个括号""props 名字写错""依赖 undefined
 * 的字段"这类一进去就白屏的错——这正是改布局最容易犯的那类。
 *
 * 用法：
 *     node _dev/tests/render_client.mjs
 *
 * 依赖 `web/node_modules` 里的 react/react-dom（就是老前端那一份，不额外装包）。
 */
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const CLIENT = join(ROOT, 'dsh_plugin', 'journal-workbench', 'client.js')

// react/react-dom 还是旧前端那一份。旧 web/ 已归档到 _archive/legacy-web/web，
// 两处都找一下，归档前后都能跑。
const webRoot = ['web', join('_archive', 'legacy-web', 'web')]
  .map((rel) => join(ROOT, rel))
  .find((dir) => existsSync(join(dir, 'package.json')))
if (!webRoot) throw new Error('找不到 react/react-dom（web/ 或 _archive/legacy-web/web/）')
const webRequire = createRequire(join(webRoot, 'package.json'))
const React = webRequire('react')
const { renderToStaticMarkup } = webRequire('react-dom/server')

// client.js 是个"注册进模块加载器"的脚本，不是普通模块：进门前先给它一个
// 假的 loader，把 factory 接住，然后自己喂一份 react 进去。
let captured = null
globalThis.window = {
  __ModuleLoader__: {
    load(spec) { captured = spec },
  },
}
await import(pathToFileURL(CLIENT).href)
if (!captured) throw new Error('client.js 没有调用 __ModuleLoader__.load')

const mod = captured.factory((name) => {
  if (name === 'react') return React
  throw new Error(`client.js 只该 require('react')，实际要了 ${name}`)
})
const I = mod.__internals

const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }
const render = (element) => renderToStaticMarkup(element)
const t = (key) => I.DICT.zh[key] ?? key

// ── 假数据：四功能、两工作区，覆盖"没跑过 / 跑完 / 复核中 / 失败"──
const kinds = [
  {
    id: 'ledger', label: '序时账', reader: 'journal', many: false,
    required: ['voucher_id', 'date', 'subject_l1', 'subject_l2', 'summary', 'debit', 'credit', 'maker'],
    optional: ['period', 'subject_code'], features: ['contra', 'cleaning', 'cashflow', 'entry_test', 'bank_match'],
    hint: '凭证号 / 日期 / 一级科目 / 明细科目 / 摘要 / 借方 / 贷方 / 制单人',
  },
  {
    id: 'bank', label: '银行流水', reader: 'bank', many: true,
    required: ['tx_date', 'account', 'income', 'expense'],
    optional: ['summary', 'serial_no', 'balance'], features: ['bank_merge', 'bank_match'],
    hint: '交易日期 / 银行账号 / 收入 / 支出（交易方可选）',
  },
  {
    id: 'purchase', label: '采购明细', reader: 'journal', many: true,
    required: ['item', 'qty', 'price'], optional: [], features: ['cost'], hint: '物料 / 数量 / 单价',
  },
]
const features = [
  { id: 'cleaning', name: '序时账清洗', description: '模型判业务桶', needs: ['ledger'], upstream_required: ['contra'], stages: [] },
  { id: 'cashflow', name: '现金流量表编写', description: '桶+方向 → 项目', needs: ['ledger'], upstream_required: ['cleaning'], stages: [] },
  { id: 'contra', name: '对方科目分析', description: '拆一对一', needs: ['ledger'], stages: [] },
  { id: 'entry_test', name: '会计分录测试', description: '异常打分', needs: ['ledger'], upstream_required: ['cleaning'], stages: [] },
  { id: 'bank_merge', name: '银行流水合并', description: '多份流水合成规范表', needs: ['bank'], stages: [] },
]
const datasetsOf = (name, rows) => ([{
  kind: 'ledger',
  files: [{ filename: name, file: `/tmp/${name}` }],
  mapping: { voucher_id: '凭证号' },
  combo: { ok: true, rows, l1_patterns: 136, l1l2_patterns: 402 },
}])
const tasks = [
  {
    id: 'task_a', name: '11 月账', kinds: ['ledger'],
    datasets: datasetsOf('序时账1.xlsx', 11604),
    created_at: '2026-11-13T02:00:00Z',
    combo: { ok: true, rows: 11604, l1_patterns: 136, l1l2_patterns: 402 },
    session: 'session-abc',
    runs: {
      cleaning: { job_id: 'j1', feature: 'cleaning', status: 'done', created_at: '1' },
      cashflow: { job_id: 'j2', feature: 'cashflow', status: 'awaiting_review', created_at: '2', awaiting: 'review_bucket' },
      contra: { job_id: 'j3', feature: 'contra', status: 'failed', created_at: '3' },
    },
  },
  {
    id: 'task_b', name: '全年账', kinds: ['ledger'],
    datasets: datasetsOf('序时账-全年.xlsx', 0),
    created_at: '2026-11-12T02:00:00Z', combo: { ok: false }, runs: {},
  },
]
const api = {
  get: async () => ({}),
  post: async () => ({}),
  upload: async () => ({}),
  downloadUrl: (id, key) => `/plugin/journal/download?id=${id}&key=${key}`,
  openUrl: (id, key) => `/plugin/journal/download?id=${id}&key=${key}&inline=1`,
  preview: async () => ({ preview: {} }),
}
const env = {
  ready: { basic: true, model: true }, pythonVersion: '3.13.5',
  venv: { exists: true }, packages: { torch: { version: '2.13.0+cu126' } }, torchCuda: '12.6',
}
const stateOf = (feature) => I.featureState(t, feature, { env, task: tasks[0], features, kinds })

// ── ① 缺资料的功能：当前工作区只有账，核对还要流水（藏了等于功能不存在）──
const bankFeature = {
  id: 'bank_match', name: '银行流水匹配', description: '一份账 + 一份流水对照',
  needs: ['ledger', 'bank'], upstream_required: ['bank_merge'], available: true, stages: [],
}
const crossCostFeature = { id: 'cost', name: '成本计算', description: '占位', needs: ['purchase'], available: false, stages: [] }

const bankState = I.featureState(t, bankFeature, {
  env, task: tasks[0], features, kinds,
})
check(bankState.disabled && bankState.startDisabled, '缺资料的功能卡还能点进去开跑')
check(bankState.chip === '缺资料', '缺资料的功能卡没说"缺资料"')
check(bankState.note.includes('银行流水'), '缺资料的提示没点名缺哪一类')
check((bankState.missingKinds || []).includes('bank'), '没给出缺的是哪类资料')
const bankTile = render(React.createElement(I.FeatureTile, {
  feature: bankFeature, state: bankState, active: false, onOpen() {},
}))
check(bankTile.includes('银行流水匹配') && bankTile.includes('缺资料'), '功能列表里看不到银行流水匹配')
check(bankTile.includes('jw-tile off'), '缺资料的功能卡没有置灰')

// 有流水的工作区：资料齐了就不再挡
const withBank = { ...tasks[0], kinds: ['ledger', 'bank'], datasets: [
  ...tasks[0].datasets,
  { kind: 'bank', files: [{ filename: '建行.xlsx', file: '/tmp/建行.xlsx' }], mapping: {}, combo: null },
] }
const bankReady = I.featureState(t, bankFeature, { env, task: withBank, features, kinds })
// 资料齐了，但硬依赖「银行流水合并」还没跑：这时候该挡在"先跑合并"，不是"缺资料"
check(bankReady.chip === '依赖未完成', `资料齐了却报缺资料：${bankReady.chip}`)
check(bankReady.note.includes('银行流水合并'), '硬依赖提示没点名要先跑哪个功能')

// ── 管线依赖：资料齐了也不能跳过前置（声明的 upstream_required 就是"要先跑"）──
const byId = (id) => features.find((item) => item.id === id)
const onlyContra = { ...tasks[0], runs: { contra: { status: 'done' } } }
const cleaningReady = I.featureState(t, byId('cleaning'), { env, task: onlyContra, features, kinds })
check(!cleaningReady.disabled, '对方科目跑完了，清洗还挡着')
const cashBlocked = I.featureState(t, byId('cashflow'), { env, task: onlyContra, features, kinds })
check(cashBlocked.chip === '依赖未完成' && cashBlocked.note.includes('序时账清洗'),
  `现金流没等清洗就解锁了：${cashBlocked.chip} / ${cashBlocked.note}`)
const etBlocked = I.featureState(t, byId('entry_test'), { env, task: onlyContra, features, kinds })
check(etBlocked.chip === '依赖未完成' && etBlocked.note.includes('序时账清洗'),
  `分录测试没等清洗就解锁了：${etBlocked.chip} / ${etBlocked.note}`)
const chainDone = { ...tasks[0], runs: { contra: { status: 'done' }, cleaning: { status: 'done' } } }
for (const id of ['cashflow', 'entry_test']) {
  const st = I.featureState(t, byId(id), { env, task: chainDone, features, kinds })
  check(!st.disabled, `${id} 的前置都跑完了还挡着`)
}

const costState = I.featureState(t, crossCostFeature, { env, task: tasks[0], features, kinds })
check(costState.chip === '未接入', '成本计算的占位卡又没了')
const noTaskBank = I.featureState(t, bankFeature, { env, task: null, features, kinds })
check(noTaskBank.chip === '还没建工作区', '没有工作区时功能卡状态说错了')

// ── ② 功能框：只有名字 + 状态，不带描述 ──
const tile = render(React.createElement(I.FeatureTile, {
  feature: features[0], state: stateOf(features[0]), active: false, onOpen() {},
}))
check(tile.includes('序时账清洗'), '功能框没有功能名')
check(tile.includes('jw-chip'), '功能框没有状态')
check(!tile.includes('>模型判业务桶<'), '功能框不该把描述当正文写出来')

const blocked = render(React.createElement(I.FeatureTile, {
  feature: features[1], state: stateOf(features[1]), active: false, onOpen() {},
}))
check(blocked.includes('jw-tile'), '功能框没有 jw-tile 样式')
check(!blocked.includes('jw-tile off'), '现金流已跑完，不该是置灰态')

// ── ② 右栏：环境卡 + 任务列表 ──
const envCard = render(React.createElement(I.EnvCard, { t, env, onOpen() {} }))
check(envCard.includes('环境配置') && envCard.includes('可以用了'), '环境卡没有标题与状态')
const envPanel = render(React.createElement(I.EnvPanel, {
  api, t, env, onReload() {}, onError() {},
}))
check(envPanel.includes('一键安装'), '环境页没有「一键安装」')
check(envPanel.includes('jw-installbar'), '一键安装没做成独立横幅')
check(envCard.includes('Python 3.13.5'), '环境卡没显示解释器')
check(envCard.includes('CUDA 12.6'), '环境卡没显示 CUDA')

// 已安装内容管理：每项状态/位置/占用一出，托管组件有删除、缺失组件有安装，
// 依赖阻断和非托管环境都写明原因，而不是给一个点了才报错的按钮。
const MB = 1024 * 1024
const inventory = {
  checkedAt: '2026-12-17T13:00:00.000Z',
  totalBytes: 1730 * MB,
  components: [
    { id: 'python', label: 'Python 解释器', installed: false, ready: true, managed: false,
      deletable: false, detail: 'Python 3.13.5', path: 'C:\\Python313\\python.exe', bytes: null,
      blockedReason: '' },
    { id: 'venv', label: '虚拟环境', installed: true, ready: true, managed: true,
      deletable: true, detail: 'C:\\dsh-auditor\\venv', path: 'C:\\dsh-auditor\\venv',
      bytes: 1108 * MB, blockedReason: '' },
    { id: 'base', label: '基础依赖', installed: true, ready: true, managed: true,
      deletable: false, detail: '5 个包齐', path: '', bytes: null,
      blockedReason: '模型依赖已经安装并依赖这些基础包：请先删除模型依赖。' },
    { id: 'nn', label: '模型依赖', installed: true, ready: true, managed: true,
      deletable: true, detail: 'torch 2.16.0+cpu · CPU 版', path: '', bytes: null, blockedReason: '' },
    { id: 'model', label: '模型文件', installed: true, ready: true, managed: true,
      deletable: true, detail: 'daijiaoshou/hajishou-V2.0',
      path: 'C:\\dsh-auditor\\engine\\core\\nn\\_storage', bytes: 622 * MB, blockedReason: '' },
  ],
}
const managedPanel = render(React.createElement(I.EnvPanel, {
  api, t, env, onReload() {}, onError() {}, initialInventory: inventory,
}))
check(managedPanel.includes('已安装内容管理') && managedPanel.includes('托管占用约 1.69 GB'),
  '环境管理卡没渲染标题/总占用（GB 格式）')
for (const label of ['Python 解释器', '虚拟环境（venv）', '基础依赖', '模型依赖', '模型文件']) {
  check(managedPanel.includes(label), `环境管理卡漏了组件：${label}`)
}
check(managedPanel.includes('1.08 GB') && managedPanel.includes('622.0MB')
  && managedPanel.includes('计入 venv'),
  '环境管理卡没显示组件占用或“计入 venv”说明')
check(managedPanel.includes('系统已有') && managedPanel.includes('不提供删除'),
  '系统已有的 Python 没标成非托管/不可删')
check(managedPanel.includes('模型依赖已经安装并依赖这些基础包'),
  '被依赖挡住的基础依赖没显示阻断原因')
const mgrHtml = managedPanel.slice(managedPanel.indexOf('已安装内容管理'))
const deleteButtons = (mgrHtml.match(/删除<\/button>/g) || []).length
check(deleteButtons === 3, `只有 venv / nn / model 该出现删除按钮，实际 ${deleteButtons} 个`)
check(!mgrHtml.includes('jw-mgr-unmanaged'), '不该出现空的占位样式')
check(managedPanel.includes('data-component="venv"') && managedPanel.includes('data-component="model"'),
  '环境管理行缺少组件标识')

// 缺组件/半装：显示「安装」「补齐安装」，装完的给「删除」，不用等交互才看得到按钮。
const partialPanel = render(React.createElement(I.EnvPanel, {
  api, t, env, onReload() {}, onError() {}, initialInventory: {
    totalBytes: 64 * MB,
    components: [
      { id: 'python', installed: true, ready: false, managed: true, deletable: true,
        detail: '解释器文件不完整', path: 'C:\\dsh-auditor\\python', bytes: 64 * MB, blockedReason: '' },
      { id: 'venv', installed: false, ready: false, managed: false, deletable: false,
        detail: '还没有 venv', path: 'C:\\dsh-auditor\\venv', bytes: null, blockedReason: '' },
      { id: 'base', installed: true, ready: false, managed: true, deletable: true,
        detail: '缺 pyarrow', path: '', bytes: null, blockedReason: '' },
      { id: 'nn', installed: false, ready: false, managed: true, deletable: false,
        detail: '缺 torch', path: '', bytes: null, blockedReason: '',
        installBlockedReason: '还没有可用的虚拟环境：先创建或修复虚拟环境，再装模型依赖。' },
      { id: 'model', installed: true, ready: false, managed: true, deletable: true,
        detail: '缺 finance_classifier.pt', path: 'C:\\dsh-auditor\\model', bytes: null, blockedReason: '',
        installBlockedReason: '模型依赖还没装齐：先装模型依赖（含 modelscope），再下载模型。' },
    ],
  },
}))
check(partialPanel.includes('安装不完整') && partialPanel.includes('未安装'),
  '半装/未装状态标签没区分')
check(partialPanel.includes('补齐安装') && partialPanel.includes('>安装</button>'),
  '半装组件没有「补齐安装」或缺失组件没有「安装」')
check(partialPanel.includes('先创建或修复虚拟环境') && partialPanel.includes('disabled="" title="还没有可用的虚拟环境'),
  '依赖未满足的安装按钮没禁用或没写明原因')
check(partialPanel.includes('>删除</button>'), '已装的半成品组件没有删除出口')

// 旧版 npm 用户：第六项 BGE 只作为「旧版缓存」出现，可清理但不要求安装，也不占五步门槛。
const MB_LEGACY = 1600 * MB
const legacyInventory = {
  ...inventory,
  totalBytes: inventory.totalBytes + MB_LEGACY,
  components: [
    ...inventory.components,
    { id: 'bge', legacy: true, installed: true, ready: false, managed: true, deletable: true,
      detail: '旧版安装的 BGE 基座模型缓存（只有重新训练才可能用到，当前推理不读取）',
      path: 'C:\\dsh-auditor\\engine\\core\\nn\\models', bytes: MB_LEGACY,
      blockedReason: '', installBlockedReason: '' },
  ],
}
const legacyPanel = render(React.createElement(I.EnvPanel, {
  api, t, env, onReload() {}, onError() {}, initialInventory: legacyInventory,
}))
check(legacyPanel.includes('旧版基座模型（BGE）') && legacyPanel.includes('旧版缓存')
  && legacyPanel.includes('当前推理不读取'),
  '旧版 BGE 缓存行没显示名称/旧版状态/用途说明')
check(legacyPanel.includes('托管占用约 3.25 GB') && legacyPanel.includes('jw-usage-seg bge')
  && legacyPanel.includes('jw-usage-legend'),
  '旧版 BGE 应计入托管占用分段并画出第三段')
const legacyRowAt = legacyPanel.lastIndexOf('<div class="jw-mgr-row off legacy"', legacyPanel.indexOf('data-component="bge"'))
const legacyRowHtml = legacyRowAt >= 0 ? legacyPanel.slice(legacyRowAt) : ''
check(legacyRowHtml.includes('data-component="bge"') && legacyRowHtml.includes('删除</button>')
  && !legacyRowHtml.includes('补齐安装') && !legacyRowHtml.includes('>安装</button>'),
`旧版 BGE 应有删除入口、不能出现安装按钮，且用历史态样式：${legacyRowHtml.slice(0, 240)}`)
check((legacyPanel.match(/删除<\/button>/g) || []).length === 4,
  '旧版 BGE 应使可删按钮多一个（venv/nn/model/bge）')
check(I.DICT.zh.envMgrEffect_bge.includes('重新训练') && !!I.DICT.en.envMgrEffect_bge,
  '旧版 BGE 的删除确认说明缺失')

// 开发版 / 外部环境（就是“0KB 且没有删除按钮”的那一屏）：不该显示成“托管占用约 0KB”
// 让人以为接口断了；明确说明这是外部环境、只读不可删，npm 安装版才有托管入口。
const externalInventory = {
  totalBytes: 0,
  components: [
    { id: 'python', installed: false, ready: true, managed: false, deletable: false,
      detail: 'Python 3.13.5', path: 'D:\\repo\\.venv\\Scripts\\python.exe', bytes: null,
      blockedReason: '', installBlockedReason: '' },
    { id: 'venv', installed: true, ready: true, managed: false, deletable: false,
      detail: 'D:\\repo\\.venv', path: 'D:\\repo\\.venv', bytes: null,
      blockedReason: '', installBlockedReason: '' },
    { id: 'base', installed: true, ready: true, managed: false, deletable: false,
      detail: '5 个包齐', path: '', bytes: null, blockedReason: '', installBlockedReason: '' },
    { id: 'nn', installed: true, ready: true, managed: false, deletable: false,
      detail: 'torch 2.13.0+cu126 · CUDA 12.6', path: '', bytes: null,
      blockedReason: '', installBlockedReason: '' },
    { id: 'model', installed: true, ready: true, managed: false, deletable: false,
      detail: 'daijiaoshou/hajishou-V2.0', path: 'D:\\repo\\core\\nn\\_storage', bytes: null,
      blockedReason: '', installBlockedReason: '' },
    { id: 'bge', legacy: true, installed: true, ready: false, managed: false, deletable: false,
      detail: '旧版安装的 BGE 基座模型缓存（只有重新训练才可能用到，当前推理不读取）',
      path: 'D:\\repo\\core\\nn\\models', bytes: 1633 * MB,
      blockedReason: '', installBlockedReason: '' },
  ],
}
const externalPanel = render(React.createElement(I.EnvPanel, {
  api, t, env, onReload() {}, onError() {}, initialInventory: externalInventory,
}))
check(externalPanel.includes('当前没有插件托管的已安装内容')
  && !externalPanel.includes('托管占用约 0KB'),
  '外部环境不该显示成“托管占用约 0KB”，应说明没有插件托管内容')
check(externalPanel.includes('开发版或外部环境') && externalPanel.includes('.venv')
  && externalPanel.includes('不提供删除') && externalPanel.includes('旧版基座模型（BGE）')
  && externalPanel.includes('1.59 GB'),
  '外部环境没说明只读边界，或没展示旧版 BGE 实际占用')
check(!externalPanel.includes('jw-usage-bar') && !externalPanel.includes('jw-usage-seg')
  && !externalPanel.includes('删除</button>') && !externalPanel.includes('>安装</button>'),
  '外部环境不该画托管占用条，也不该出现删除/安装按钮')

// 环境页只留一份清单：五步状态并进组件清单，安装选项压成一行，占用按托管组件分段。
// 之前步骤条和管理卡各摆一遍五个组件，状态、路径、占用要对着看，页面还长一倍。
check(!envPanel.includes('jw-vsteps') && !managedPanel.includes('jw-vsteps'),
  '环境页还留着独立的五步步骤条（应并入组件清单）')
check(managedPanel.includes('jw-usage-bar') && managedPanel.includes('jw-usage-seg venv')
  && managedPanel.includes('jw-usage-seg model'),
  '环境页没有按托管组件分段的占用条')
check(managedPanel.includes('jw-btn-quiet') && !mgrHtml.includes('jw-btn-danger'),
  '行内「删除」应是安静按钮，红色留给展开后的确认框')
check(managedPanel.includes('jw-opts') && managedPanel.includes('jw-seg'),
  '安装模式 / 安装源没有压成一行')

// 占用还在读（要遍历目录）：清单先用五步状态顶上，不能整块空着等。
const stepsOnlyPanel = render(React.createElement(I.EnvPanel, {
  api, t, onReload() {}, onError() {},
  env: {
    ...env,
    steps: [
      { id: 'python', label: 'Python 解释器', ok: true, detail: 'v3.13.5', hint: '' },
      { id: 'venv', label: '虚拟环境（venv）', ok: false, detail: '还没有 venv', hint: '建在数据目录里' },
    ],
  },
}))
check(stepsOnlyPanel.includes('data-component="venv"') && stepsOnlyPanel.includes('还不能用')
  && stepsOnlyPanel.includes('建在数据目录里') && stepsOnlyPanel.includes('正在读取组件和磁盘占用'),
  '占用还没读回来时，组件清单没有先用五步状态顶上')

const rail = render(React.createElement(I.TaskRail, {
  api, t, tasks, features, activeId: 'task_a',
  onChanged: async () => {}, onUse() {}, onOpenFeature() {}, onNew() {}, onError() {},
}))
check(rail.includes('11 月账') && rail.includes('全年账'), '任务栏少了任务')
check(rail.includes('序时账1.xlsx'), '任务块没显示账名')
check(rail.includes('136 种一级组合'), '任务块没显示科目组合')
check(rail.includes('jw-taskrow on'), '当前任务没有高亮')
check(rail.includes('jw-runchip done'), '跑完的功能没有对应语气')
check(rail.includes('jw-runchip await'), '复核中/在跑的功能没有对应语气')
check(rail.includes('jw-runchip failed'), '失败的功能没有对应语气')
check(rail.includes('删除'), '工作区块少了删除入口')
// 工作区块上不再有「重算组合」：重跑一次结果一样，点错还白等
check(!rail.includes('重算组合'), '工作区块还挂着「重算组合」')

const emptyRail = render(React.createElement(I.TaskRail, {
  api, t, tasks: [], features, activeId: '',
  onChanged: async () => {}, onUse() {}, onOpenFeature() {}, onNew() {}, onError() {},
}))
check(emptyRail.includes('jw-empty'), '没有任务时没有空状态')
check(!emptyRail.includes('jw-trash'), '没有残留时不该出现回收站那一行')

// 旧版本留下的 .trash：只报数 + 一次清空，不当"回收站"用（删任务是真删了）
const railTrash = render(React.createElement(I.TaskRail, {
  api, t, tasks, features, trash: { count: 2, bytes: 33_554_432 },
  activeId: 'task_a',
  onChanged: async () => {}, onUse() {}, onOpenFeature() {}, onNew() {}, onError() {},
}))
check(railTrash.includes('回收站残留 2 项') && railTrash.includes('32.0MB'),
  '右栏没提示旧回收站的残留与大小')
check(railTrash.includes('清空'), '残留那儿没有清空入口')
check(I.DICT.zh.taskDeleteNote.includes('永久删除') && I.DICT.zh.taskDeleteNote.includes('不能恢复'),
  '删除确认只说"删除"，没说是永久的')
check(emptyRail.includes('新建工作区'), '空状态里没有新建工作区入口')

// ── ③ 整个工作台：主区在前、右栏在后，中间有可拖的分隔条 ──
const page = render(React.createElement(I.Workbench, { sessionId: 'session-abc' }))
check(page.includes('jw-split'), '工作台没有左右分栏')
check(page.includes('jw-gutter'), '分栏没有可拖的分隔条')
check(page.includes('jw-main') && page.includes('jw-side'), '主区或右栏没挂上')
check(page.indexOf('jw-main') < page.indexOf('jw-side'), '主区应该在右栏之前')
check(page.includes('width:288px'), '右栏默认宽度没生效')
check(!page.includes('jw-left') && !page.includes('jw-right'), '旧的左右栏结构还在')
// 环境卡在主区（功能那一块），右栏只有任务 —— 用户明确要的顺序
// 注意：<style> 里也有这些类名，所以按 class 属性定位，别按裸类名找
const mainAt = page.indexOf('class="jw-main"')
const sideAt = page.indexOf('class="jw-side"')
const mainHtml = page.slice(mainAt, sideAt)
const sideHtml = page.slice(sideAt)
check(mainHtml.includes('jw-env'), '环境卡不在主区')
check(!sideHtml.includes('jw-env'), '环境卡不该出现在右栏')
check(sideHtml.includes('jw-taskrow') || sideHtml.includes('jw-empty'), '右栏没有任务区')

// ── ④ 任务详情：阶段链 + 待办 + 结果 ──
const job = {
  job_id: 'j2', feature: 'cashflow', feature_name: '现金流量表编写',
  status: 'awaiting_review', input: { filename: '序时账1.xlsx' },
  stages: [
    { id: 'read', title: '读表', status: 'done', elapsed: 3.2 },
    { id: 'review_bucket', title: '复核业务分类', status: 'awaiting', count: 29 },
  ],
  running: null,
}
const view = render(React.createElement(I.JobView, {
  job, chain: job.stages, busy: false,
  review: { stage: 'review_bucket', title: '复核业务分类', total: 1, help: '',
    value_enum: ['销售', '采购'], columns: [], items: [
      { key: '记-1', 为什么要看: '置信度中', 分录: ['银行存款 借 100'], 模型桶: '销售' },
    ], submitted: {} },
  api, t, onDecide() {}, onWaive() {}, onWake() {}, onResume() {},
}))
check(view.includes('现金流量表编写') && view.includes('复核业务分类'), '任务详情没渲染出来')
check(view.includes('银行存款 借 100'), '待办里的分录没渲染')
check(view.includes('AI 复核这批') && view.includes('不复核，直接用'), '复核位缺两条出路')
check(!view.includes('复制给 AI'), '复核位不该再有「复制给 AI」')

// ── ⑤ 在跑 / 进程没了 / 已中止：三种状态各自要有出口 ──
const running = render(React.createElement(I.JobView, {
  job: { ...job, status: 'running', stages: [], running: { label: '开始跑', seconds: 7, log: [] } },
  chain: [], review: null, api, t, busy: false,
  onDecide() {}, onWaive() {}, onWake() {}, onResume() {}, onStop() {},
}))
check(running.includes('中止') && running.includes('data-icon="stop"'), '在跑的任务没有中止按钮')

const stalled = render(React.createElement(I.JobView, {
  job: { ...job, status: 'running', stages: [], running: null, stalled: true },
  chain: [], review: null, api, t, busy: false,
  onDecide() {}, onWaive() {}, onWake() {}, onResume() {}, onStop() {},
}))
check(stalled.includes('进程已经不在了'), '进程没了却没说清楚')
check(stalled.includes('重试') && stalled.includes('中止') && stalled.includes('data-icon="stop"'), '进程没了没有重试/中止两条路')

const stopped = render(React.createElement(I.JobView, {
  job: { ...job, status: 'aborted', stages: [], running: null },
  chain: [], review: null, api, t, busy: false,
  onDecide() {}, onWaive() {}, onWake() {}, onResume() {}, onStop() {},
}))
check(stopped.includes('已中止'), '中止状态没显示')
check(stopped.includes('重试'), '中止后没有重试入口')
check(!stopped.includes('选一个任务，或新建一个'), '中止后不该再显示空状态文案')

// ── ⑥ 轮询间隔：刚建好的任务必须继续问 ──
// `journal create` 建完就返回，python 写下 running 还要一两秒。这段时间页面如果
// 停止轮询，就永远停在"刚建好"那一页——用户报的"跑到等我复核了页面还不更新"。
check(I.pollDelay('created') > 0, '刚建好的任务不该停止轮询（页面会停在刚建那一页）')
check(I.pollDelay('running') > 0 && I.pollDelay('running') <= 1500, '在跑时的轮询间隔不对')
check(I.pollDelay('awaiting_review') > 0, '等你复核时还要问（AI 交完结论页面才跟着走）')
check(I.pollDelay('done') === 0 && I.pollDelay('aborted') === 0, '终态不该继续轮询')

// ── ⑦ 结果页：产物预览（跑完就能看表，不用先下载）──
// SSR 不跑 effect，所以这里验的是"第一屏该说什么"和"什么文件不该出预览框"。
const doneJob = {
  job_id: 'j3', feature: 'cleaning', feature_name: '序时账清洗', status: 'done',
  input: { filename: '序时账1.xlsx' },
  stages: [{ id: 'export', title: '导出', status: 'done', facts: { vouchers: 7883, rows: 42683 } }],
  files: [{ key: 'result', label: 'result', filename: '序时账1_业务分类.xlsx', bytes: 4_100_000 }],
}
const resultPanel = render(React.createElement(I.ResultPanel, { job: doneJob, api, t }))
check(resultPanel.includes('jw-sheet'), '结果页没有产物预览区')
check(resultPanel.includes('正在读这张表'), '预览首屏不是「正在读」（第一次读表要 1~2 秒，不能先显示"没有数据"）')
check(resultPanel.includes('搜索这张表'), '预览没有搜索框')
check(resultPanel.includes('下载 序时账1_业务分类.xlsx'), '下载按钮该写实际文件名，不该写 result')
check(!resultPanel.includes('jw-stat') && !resultPanel.includes('jw-bars'),
  '结果页只留预览 + 下载；统计条与桶分布都该拿掉')

// 功能线 Run：上游功能的产物也在 job.files 里（key 带 bank_merge: 前缀）。
// 在「银行流水匹配」的结果页只摆它自己的产物，不把上游合并的 result 也列出来。
const runJob = {
  ...doneJob,
  job_id: 'jrun', feature: 'bank_match', feature_name: '银行流水匹配',
  features: [
    { id: 'bank_merge', status: 'done' },
    { id: 'bank_match', status: 'done' },
  ],
  files: [
    { key: 'bank_merge:result', label: 'bank_merge:result', filename: '0000流水-10月_银行流水合并.xlsx', bytes: 344_000 },
    { key: 'bank_match:result', label: 'bank_match:result', filename: '0.序时账_银行流水核对.xlsx', bytes: 577_000 },
  ],
}
const runHtml = render(React.createElement(I.ResultPanel, { job: runJob, api, t }))
check(runHtml.includes('下载 0.序时账_银行流水核对.xlsx'),
  '当前功能的结果页下载按钮该写实际文件名')
check(!runHtml.includes('银行流水合并.xlsx'),
  '银行流水匹配的结果页不该列出上游银行流水合并的产物')
check(!runHtml.includes('下载 bank_match:result'),
  '下载按钮不该把内部 key（bank_match:result）摆给用户')

// 报告类产物：在页面里直接读 iframe，不再走表格预览器
const reportJob = {
  ...doneJob,
  files: [
    { key: 'result', label: 'result', filename: '序时账1_会计分录测试.html', bytes: 41_000 },
    { key: 'detail', label: 'detail', filename: '序时账1_会计分录测试_标记.xlsx', bytes: 28_000 },
  ],
}
const reportHtml = render(React.createElement(I.ResultPanel, { job: reportJob, api, t }))
check(reportHtml.includes('jw-report-frame') && reportHtml.includes('inline=1'),
  'HTML 报告没在页面里打开（还要人先下载）')
check(reportHtml.includes('sandbox'), '报告 iframe 该带 sandbox（静态报告不需要脚本）')
check(!reportHtml.includes('jw-sheet'), '报告不该同时走表格预览器')
check(reportHtml.includes('下载 html') && reportHtml.includes('序时账（含异常标记）'),
  '报告与标记表两个下载入口都要在（标记表不能只写 detail）')

const parquetJob = {
  ...doneJob,
  files: [{ key: 'result', label: 'result', filename: 'result.parquet', bytes: 2_000_000 }],
}
check(!render(React.createElement(I.ResultPanel, { job: parquetJob, api, t })).includes('jw-sheet'),
  'parquet 不该出现预览框（读不了就是读不了，别装作能看）')

const csvJob = {
  ...doneJob,
  files: [
    { key: 'sheet:业务分类结果', label: '业务分类结果', filename: 'a_业务分类结果.csv', bytes: 900 },
    { key: 'sheet:凭证明细', label: '凭证明细', filename: 'a_凭证明细.csv', bytes: 900 },
  ],
}
const csvHtml = render(React.createElement(I.ResultPanel, { job: csvJob, api, t }))
check(csvHtml.includes('jw-sheet-files') && csvHtml.includes('a_凭证明细.csv'),
  '一份产物拆成多个 csv 时，要能在这几个文件之间切')

// 表格本体（纯组件）：表头、行号、数字列右对齐，**只渲可见窗口**
const gridHeader = ['制单日期', '凭证编号', '摘要', '金额', '业务分类']
const gridRows = [
  ['2025-01-31', '2025年1月-记-0001号', '2024年终尾牙费用/二等奖（9人/1800元）', '16200', '费用'],
  ['2025-01-31', '2025年1月-记-0002号', '采购包装箱一批', '8430', '采购'],
]
const gridLayout = I.columnLayout(gridHeader, gridRows)
const grid = render(React.createElement(I.SheetTable, {
  pages: { 0: { rows: gridRows, rowIndexes: null } },
  total: 42683,
  header: gridHeader,
  layout: gridLayout,
  copied: null,
  onCopy() {},
  onNeed() {},
  onRange() {},
}))
check(grid.includes('jw-sheet-scroll'), '表格没有滚动容器（表头就吸不住了）')
check(grid.includes('title="摘要"'), '表头少了列名/悬停标题')
check(grid.includes('2024年终尾牙费用'), '单元格内容没渲染')
check(grid.includes('jw-rn">1') && grid.includes('jw-rn">2'), '行号没渲染')
check(grid.includes('jw-num'), '金额列没有右对齐')
check((grid.match(/<col /g) || []).length === 6, '列宽没按「行号 + 每列」出来')
// 虚拟滚动：4 万行的表只该渲染一屏多一点，否则 DOM 会先卡死
const trCount = (grid.match(/<tr/g) || []).length
check(trCount > 2 && trCount < 60, `4 万行只该渲一屏，实际渲了 ${trCount} 个 tr`)
check(grid.includes('jw-sheet-padrow'), '缺了上下留白行，滚动条长度就不等于整表长度')
const pad = /jw-sheet-padrow[^>]*><td[^>]*height:(\d+)px/.exec(grid)
check(pad && Number(pad[1]) > 1_000_000, '底部留白没按「剩余行数 × 行高」算（滚动条会短一大截）')

// 搜索结果：行号必须是原表位置，不能从 1 重数（否则对着 Excel 找不到那行）
const hitGrid = render(React.createElement(I.SheetTable, {
  pages: { 0: { rows: gridRows, rowIndexes: [29999, 30005] } },
  total: 2,
  header: gridHeader,
  layout: gridLayout,
  copied: null,
  onCopy() {},
  onNeed() {},
  onRange() {},
}))
check(hitGrid.includes('30,000') && hitGrid.includes('30,006'), '搜索出来的行没保留原始行号')

// 虚拟滚动的窗口：滚到底必须看得到最后一行，且留白加起来正好是整表高度
const TOTAL = 42683
const BOX = 420
const HEAD = 32
const top = I.windowOf({ scrollTop: 0, boxH: BOX, headH: HEAD, total: TOTAL })
check(top.first === 0 && top.topPad === 0, '滚在最上面却留了白')
const bottom = I.windowOf({ scrollTop: TOTAL * 26 + HEAD - BOX, boxH: BOX, headH: HEAD, total: TOTAL })
check(bottom.last === TOTAL, '滚到底看不到最后一行')
check(bottom.bottomPad === 0, '滚到底还有底部留白（会滚出一片空白）')
check(top.topPad + (top.last - top.first) * 26 + top.bottomPad === TOTAL * 26,
  '上下留白 + 已渲染行不等于整表高度：滚动条会比内容短或长')
const huge = I.windowOf({ scrollTop: 99999999, boxH: BOX, headH: HEAD, total: 40 })
check(huge.last === 40 && huge.first <= 40, '总行数比一屏还少时窗口算飞了')

// ── ⑦ 新建工作区：先建一个空的，再往里加资料 ──
const singleFeature = { id: 'cleaning', name: '序时账清洗', needs: ['ledger'], available: true, stages: [] }
const bankMatchFeature = {
  id: 'bank_match', name: '银行流水匹配', available: true,
  needs: ['ledger', 'bank'], upstream_required: ['bank_merge'], stages: [],
}
const wsForm = render(React.createElement(I.WorkspaceCreate, {
  api, t, onCreated: async () => {}, onCancel() {}, onError() {}, setBusy() {}, busy: false,
}))
check(wsForm.includes('新建工作区') && wsForm.includes('工作区名') && wsForm.includes('创建工作区'),
  '新建工作区页缺名字或创建按钮')
check(wsForm.includes('先建一个空工作区'), '新建工作区页没说明"先建空的，资料后加"')
check(!wsForm.includes('上传'), '新建工作区页不该在上传上纠缠（资料是建好之后加的）')

// 资料卡：空工作区要说清楚"还没有资料"，并且有加资料入口
const emptyTask = { id: 'task_c', name: '空工作区', kinds: [], datasets: [], runs: {} }
const emptyPanel = render(React.createElement(I.DatasetPanel, {
  t, task: emptyTask, kinds, busy: false, onAdd() {}, onRecalc() {},
}))
check(emptyPanel.includes('还没有资料'), '空工作区没有提示"还没有资料"')
check(emptyPanel.includes('加第一份资料'), '空工作区没有加资料的入口')
check(!emptyPanel.includes('>加资料<'), '空工作区里摆了两个加资料入口（页头一个、空态一个）')
const fullPanel = render(React.createElement(I.DatasetPanel, {
  t, task: tasks[0], kinds, busy: false, onAdd() {}, onRecalc() {},
}))
check(fullPanel.includes('序时账') && fullPanel.includes('jw-datatile kind-ledger'),
  '资料卡没列出已有的资料')
// 一格只留一行统计（行数 / 字段 / 几份文件）；文件名退到悬停里，不占卡片高度
check(fullPanel.includes('11,604 行'), '资料格没显示行数')
check(fullPanel.includes('title="序时账'), '资料格的悬停里没带文件名')
// 加资料是标题右边一颗小按钮，不再单独占一格
check(fullPanel.includes('jw-board-add') && !fullPanel.includes('jw-datatile-add'),
  '加资料入口没做成标题旁的小按钮')
check(fullPanel.includes('jw-board-note'), '资料说明没退成格子底下的小字')
check(fullPanel.indexOf('jw-datatile') < fullPanel.indexOf('jw-board-note'),
  '资料说明不该压在格子上面')

// ── ⑧ 加资料：先上传 → 扫全部 Sheet → 分组选类型 → 配字段 ──
const LEDGER_COLS = ['凭证号', '制单日期', '一级科目', '明细科目', '摘要',
  '借方金额', '贷方金额', '制单人']
const BANK_COLS = ['交易日', '账号', '交易方', '收入金额', '支出金额']
const LEDGER_MAP = {
  voucher_id: '凭证号', date: '制单日期', subject_l1: '一级科目',
  subject_l2: '明细科目', summary: '摘要', debit: '借方金额',
  credit: '贷方金额', maker: '制单人',
}
const BANK_MAP = {
  tx_date: '交易日', account: '账号', counterparty: '交易方',
  income: '收入金额', expense: '支出金额',
}
const sheetOf = (name, columns, extra = {}) => ({
  file: '/tmp/混排.xlsx', name, header_row: 3, header_rows: 1,
  include: true, hidden: false, columns, samples: [], confident: true,
  reason: '', read_row: 3, ...extra,
})
const groupOf = ({ id, kind, columns, sheets, mapping, required,
                   requiredLabels, optional = [], optionalLabels = [],
                   accounts = [], accountConflict = false, accountBySheet = false,
                   direction = null, directionConflict = false,
                   party = null, partyConflict = false, sources = {} }) => ({
  id, group: 0, signature: `sig-${id}`, columns, sheets, kind, mapping,
  accounts, account_conflict: accountConflict, account_by_sheet: accountBySheet,
  direction, direction_conflict: directionConflict,
  party, party_conflict: partyConflict, sources,
  required, required_labels: requiredLabels,
  optional, optional_labels: optionalLabels, expanded: true, error: '',
})
const ledgerGroup = groupOf({
  id: 'g-ledger', kind: 'ledger', columns: LEDGER_COLS,
  sheets: [sheetOf('1月', LEDGER_COLS), sheetOf('2月', LEDGER_COLS)],
  mapping: LEDGER_MAP,
  required: kinds[0].required,
  requiredLabels: ['凭证号', '日期', '一级科目', '明细科目', '摘要', '借方', '贷方', '制单人'],
})
const bankGroup = groupOf({
  id: 'g-bank', kind: 'bank', columns: BANK_COLS,
  sheets: [sheetOf('流水', BANK_COLS)],
  mapping: BANK_MAP,
  accounts: [{ value: '755918593110000', label: '银行账号' }],
  direction: { column: '交易类型', income: ['来账'], expense: ['往账'] },
  party: { by: '交易类型', income: '付款人名称', expense: '收款人名称' },
  required: kinds[1].required,
  requiredLabels: ['交易日期', '银行账号', '收入', '支出'],
})
const noteGroup = groupOf({
  id: 'g-note', kind: '', columns: ['本文件说明'],
  sheets: [sheetOf('说明', ['本文件说明'], { header_row: 0, read_row: 0, confident: false })],
  mapping: {}, required: [], requiredLabels: [],
})
const stagedFiles = { files: [{ name: '混排.xlsx', path: '/tmp/混排.xlsx' }] }
const scanPreset = { staged: stagedFiles, groups: [ledgerGroup, bankGroup, noteGroup] }
const addProps = (extra = {}) => ({
  api, t, kinds, features: [bankMatchFeature, ...features], task: emptyTask,
  onCreated: async () => {}, onCancel() {}, onError() {}, setBusy() {}, busy: false,
  ...extra,
})

// 还没传文件：先给上传区，不先问类型
const addForm = render(React.createElement(I.DatasetAdd, addProps()))
check(addForm.includes('点击选择文件，或把文件拖到这里'), '上传卡片没写清"点这里选文件"')
check(addForm.includes('选择文件夹'), '上传入口缺了"选文件夹"')
check(addForm.includes('选择文件'), '上传入口缺了"选文件"按钮')
check(addForm.includes('webkitdirectory'), '选文件夹的输入框没有 webkitdirectory（等于只能选文件）')
check((addForm.match(/type="file"/g) || []).length >= 2, '上传入口的 file input 不够两处')
check(/<div class="jw-drop[^"]*"/.test(addForm),
  '上传块不是 label 了（改成 div + 隐藏 input，点卡片用 ref 弹框）')
check(addForm.includes('jw-drop-actions'), '上传块里没有"选择文件"按钮')
check(!addForm.includes('jw-pickfolder'),
  '文件夹按钮不该再是嵌在文件块里的 label（嵌套 label 会同时弹两个框）')
// 两个隐藏 input 必须是卡片的**兄弟**。挂在卡片里时 `input.click()` 派发的 click
// 会冒泡回卡片、卡片再点一次"选文件"——真机上点「选择文件夹」弹出来的是文件框
// （浏览器里抓到的点击链：BUTTON → 文件夹 input → 文件 input，默认动作在事件
// 派发之后执行，所以文件框先弹）。
check(addForm.includes('<div class="jw-dropzone"><input type="file"'),
  '选文件的 input 不在上传区开头（应与卡片平级，放进卡片里会被卡片点击连带触发）')
const dropZone = addForm.slice(addForm.indexOf('<div class="jw-dropzone">'))
check(/<input type="file"[^>]*webkitdirectory[^>]*\/><\/div>/.test(dropZone),
  '选文件夹的 input 不在上传区末尾（应与卡片平级，同上）')
check(!addForm.includes('序时账'), '还没扫出结构就把类型列表摆出来了')
check(addForm.includes('识别结构'), '加资料页没把"先识别结构"这一步摆出来')
check(addForm.includes('加入工作区'), '加资料页没有提交按钮')
check(/<button[^>]*jw-btn-primary[^>]*disabled/.test(addForm),
  '还没选类型时「加入工作区」不该能点')

// 扫完：按列名分组，每组选类型；类型没选的组不挡路
const scannedForm = render(React.createElement(I.DatasetAdd, addProps({ preset: scanPreset })))
check(scannedForm.includes('jw-filecard'), '扫描后没有按组摆出来')
check((scannedForm.match(/class="jw-filecard"/g) || []).length === 3,
  '三组该摆三张组卡')
check(scannedForm.includes('按列名自动分组'), '没提示"按列名分组"')
check(scannedForm.includes('3 组'), '进度线没写扫出几组')
check(scannedForm.includes('已选 1 份文件'), '没显示已上传的文件')
check(scannedForm.includes('表头区账号：755918593110000'),
  '组卡片没显示表头区找到的账号')
check(scannedForm.includes('收支方向：交易类型（来账/往账）'),
  '组卡片没显示按值认出的收支方向列')
check(scannedForm.includes('交易方：按方向取（收入→付款人名称 / 支出→收款人名称）'),
  '组卡片没显示按方向取交易方')
check(scannedForm.includes('混排.xlsx · 流水'),
  '组里的表清单没显示文件名')
check(scannedForm.includes('序时账') && scannedForm.includes('银行流水'),
  '组里没有类型选择')
check(scannedForm.includes('不加入（忽略）'), '没有"忽略这一组"的选项')
check(/<option value="ledger" selected="">序时账/.test(scannedForm),
  '选了账的组没有标出来')
check(scannedForm.includes('表头行'), '组里没有表头行输入')
check(/<input[^>]*type="number"[^>]*value="3"/.test(scannedForm),
  '表头行输入没带上探测到的行号')
check(scannedForm.includes('表头待确认'), '表头没把握时没有提示人确认')
check(scannedForm.includes('必需字段已识别 8/8'), '账的映射没显示已齐')
check(/<option value="ledger"[^>]*disabled/.test(scannedForm),
  '已经有一组账时，其他组不能再选账')
check(/<button[^>]*class="jw-btn jw-btn-primary"[^>]*>加入工作区/.test(scannedForm),
  '配好之后没有「加入工作区」按钮')

// 带正负号的折叠金额：组卡片与映射依据都说「按交易金额正负折算」，
// 不再写「交易类型（来账/往账）」——那条路只用于无符号金额。
const signedGroup = { ...groupOf({
  id: 'g-bank-sign', kind: 'bank', columns: ['交易日期', '交易金额', '付款人名称', '收款人名称'],
  sheets: [sheetOf('流水', ['交易日期', '交易金额', '付款人名称', '收款人名称'])],
  mapping: {
    tx_date: '交易日期', income: '收入金额(折算)', expense: '支出金额(折算)',
    counterparty: '对方名称(按方向)',
  },
  direction: { basis: 'sign', column: '交易金额', income: ['正数'], expense: ['负数'] },
  party: { by: '交易金额', basis: 'sign', income: '付款人名称', expense: '收款人名称' },
  sources: {
    income: { column: '收入金额(折算)', basis: 'sign', by: '交易金额', values: ['正数', '负数'] },
    counterparty: { column: '对方名称(按方向)', basis: 'sign', by: '交易金额',
                    income: '付款人名称', expense: '收款人名称' },
  },
  required: [...kinds[1].required, 'counterparty'],
  requiredLabels: ['交易日期', '银行账号', '收入', '支出', '交易方'],
}), optionalOpen: true }
const signedForm = render(React.createElement(I.DatasetAdd, addProps({
  preset: { staged: stagedFiles, groups: [signedGroup] },
})))
check(signedForm.includes('收支：按「交易金额」正负折算（正→收入 / 负→支出）'),
  '带符号金额的组卡片没说明按正负折算')
check(signedForm.includes('按「交易金额」正负折算（正→收入 / 负→支出）'),
  '收支映射行没标出按正负折算的依据')
check(signedForm.includes('按「交易金额」正负取：正→付款人名称 / 负→收款人名称'),
  '交易方映射行没标出按正负取方向')
check(!signedForm.includes('交易类型'),
  '带符号金额不该再把交易类型当成拆分依据')

// 同模板多个月、标题区各有一个不同账号：不是冲突；账号列按各表标题区分别取
const bySheetGroup = groupOf({
  id: 'g-bank-by-sheet', kind: 'bank', columns: BANK_COLS,
  sheets: [sheetOf('1月', BANK_COLS), sheetOf('2月', BANK_COLS)],
  mapping: { ...BANK_MAP, account: '账号(标题区)' },
  accounts: [
    { value: '744558071851', label: '查询账号' },
    { value: '757557934714', label: '查询账号' },
  ],
  accountConflict: true, accountBySheet: true,
  required: kinds[1].required,
  requiredLabels: ['交易日期', '银行账号', '收入', '支出'],
})
const bySheetForm = render(React.createElement(I.DatasetAdd, addProps({
  preset: { staged: stagedFiles, groups: [bySheetGroup] },
})))
check(bySheetForm.includes('744558071851（查询账号）')
  && bySheetForm.includes('757557934714（查询账号）'),
  '逐表取号组没列出每张表的标题区账号')
check(bySheetForm.includes('按各表标题区账号分别读取'),
  '逐表取号组没说明账号来自各表标题区')
check(!bySheetForm.includes('列里有账号时以列为准'),
  '逐表取号组不该再提示以列内账号为准')
check(!/<button[^>]*class="jw-btn jw-btn-primary"[^>]*disabled/.test(scannedForm),
  '配好之后「加入工作区」还是灰的')

// 两个账组（表头结构不同）：不猜语义，页面直接拦住
const secondLedger = {
  ...ledgerGroup,
  id: 'g-ledger2',
  signature: 'sig-ledger2',
  sheets: [sheetOf('3月', LEDGER_COLS)],
}
const doubleLedgerForm = render(React.createElement(I.DatasetAdd, addProps({
  preset: { staged: stagedFiles, groups: [ledgerGroup, secondLedger] },
})))
check(doubleLedgerForm.includes('一个工作区只能选一组序时账'),
  '两个账组没有提示"只能选一组"')
check(/<button[^>]*class="jw-btn jw-btn-primary"[^>]*disabled/.test(doubleLedgerForm),
  '两个账组时「加入工作区」不该能点')

// 已有的类型不能再选（同类型一个工作区一份）
const takenForm = render(React.createElement(I.DatasetAdd, addProps({
  task: { ...emptyTask, kinds: ['ledger'] },
  preset: { staged: stagedFiles, groups: [ledgerGroup] },
})))
check(takenForm.includes('已添加'), '已有的资料类型没标"已添加"')
check(/<option value="ledger"[^>]*disabled/.test(takenForm),
  '已有的资料类型还能再选一次')

// 缺字段：按组写清楚缺哪几个，按钮不能点
const gapGroup = { ...bankGroup, mapping: { tx_date: '交易日' } }
const gapForm = render(React.createElement(I.DatasetAdd, addProps({
  preset: { staged: stagedFiles, groups: [gapGroup] },
})))
check(/还缺：[^<]*银行账号/.test(gapForm), '缺字段的提示没写清缺什么')
check(gapForm.includes('还缺：银行流水：银行账号'),
  '缺字段的提示没带组名')
check(/<button[^>]*class="jw-btn jw-btn-primary"[^>]*disabled/.test(gapForm),
  '还缺字段时「加入工作区」不该能点')

// 上传中：整块要有反馈，而且不能再点
const busyForm = render(React.createElement(I.DatasetAdd, addProps({
  preset: { working: 'upload', staged: stagedFiles, groups: [] },
})))
check(busyForm.includes('正在上传'), '上传中没有任何提示（会以为点了没反应）')
check(/jw-drop[^"]*busy/.test(busyForm), '上传中上传区没有进入忙碌态')
check(busyForm.includes('disabled'), '上传中还能再点一次')

// 后端是旧版本（没有 kinds）：不能画一片空白，要直接说清楚要重启插件
const staleFeature = { id: 'cleaning', name: '序时账清洗', needs: ['ledger'], available: true, stages: [] }
const staleForm = render(React.createElement(I.DatasetAdd, addProps({
  kinds: [], features: [staleFeature],
})))
check(staleForm.includes('后端还没返回资料类型'), '后端没返回资料类型时页面没有提示')
check(staleForm.includes('把插件关掉再打开'), '提示没说该怎么修（重启插件）')

// 科目对齐：选了几条要写在标题旁边
const alignForm = render(React.createElement(I.DatasetAdd, {
  api, t, kinds, features: [bankMatchFeature, ...features], task: emptyTask, initialKind: '',
  preset: {
    align: {
      task: {
        id: 'x', name: '11 月账',
        unknown: [{ name: '工行基本户', raw_names: ['工行基本户'], vouchers: 2 }],
        standard: ['银行存款'],
      },
      standard: ['银行存款'],
      picks: {},
    },
  },
  onCreated: async () => {}, onError() {}, setBusy() {}, busy: false,
}))
check(alignForm.includes('已选 0/1'), '科目对齐页没写出选了几条')

// ── ⑨ 资料面板：上传资料 / AI 上传两个入口 + 改字段配置（有活跃运行禁用）──
const fullPanelAi = render(React.createElement(I.DatasetPanel, {
  t, task: tasks[0], kinds, busy: false,
  onAdd() {}, onAddAi() {}, onEditConfig() {}, configLocked: false,
}))
check(fullPanelAi.includes('上传资料'), '资料面板缺「上传资料」入口')
check(fullPanelAi.includes('AI 上传'), '资料面板缺「AI 上传」入口')
check(fullPanelAi.includes('改字段配置'), '资料面板缺「改字段配置」入口')
check(fullPanelAi.includes('aria-label="改字段配置"')
  && fullPanelAi.includes('data-icon="edit"')
  && !fullPanelAi.includes('>改字段配置<'),
  '改字段配置入口该收成右上角图标按钮，别在窄格里挤文字挡住资料名')
check(!/jw-datatile-edit[^>]*disabled/.test(fullPanelAi), '没有活跃运行时改配置入口不该禁用')
const lockedPanel = render(React.createElement(I.DatasetPanel, {
  t, task: tasks[0], kinds, busy: false,
  onAdd() {}, onAddAi() {}, onEditConfig() {}, configLocked: true,
}))
check(/jw-datatile-edit[^>]*disabled/.test(lockedPanel), '有活跃运行时改配置入口没禁用')
check(lockedPanel.includes('有运行还没结束'), '改配置禁用时没说明原因')
const emptyPanelAi = render(React.createElement(I.DatasetPanel, {
  t, task: emptyTask, kinds, busy: false, onAdd() {}, onAddAi() {},
}))
check(emptyPanelAi.includes('AI 上传') && emptyPanelAi.includes('加第一份资料'),
  '空工作区没有两个入口（上传资料 + AI 上传）')

// ── ⑨b 首页恢复未完成的 AI 上传批次（切会话/刷新后不再像什么都没发生）──
const pendingPanel = render(React.createElement(I.DatasetPanel, {
  api, t, task: emptyTask, kinds, busy: false, onError() {},
  pendingBatches: [{
    batch: 'b_330943ea', status: 'proposed',
    files: ['流水1.xlsx', '流水2.xlsx'], created_at: '', updated_at: '',
  }],
  onAdd() {}, onAddAi() {}, onResumeAi() {}, onEditConfig() {},
}))
check(pendingPanel.includes('有一批 AI 方案已就绪，等你确认后才加入工作区（2 份文件）'),
  '首页没提示待确认的 AI 方案')
check(pendingPanel.includes('查看方案') && pendingPanel.includes('丢弃'),
  '待确认 AI 方案缺查看/丢弃入口')
const pendingBanner = render(React.createElement(I.IntakePendingBanner, {
  t, busy: false,
  items: [
    { batch: 'b_1', status: 'proposed', files: ['a.xlsx'] },
    { batch: 'b_2', status: 'analyzing', files: ['b.xlsx', 'c.xlsx'] },
    { batch: 'b_3', status: 'scanned', files: ['d.xlsx'] },
  ],
}))
check(pendingBanner.includes('有一批 AI 方案已就绪')
  && pendingBanner.includes('AI 正在配置上一批资料（2 份文件）')
  && pendingBanner.includes('上一批 AI 上传已扫描完，待让 AI 配置')
  && pendingBanner.includes('查看方案') && pendingBanner.includes('继续'),
  '未完成 AI 批次横幅的状态/按钮不全')
const aiReopen = render(React.createElement(I.DatasetAdd, {
  ai: true, api, t, kinds, features, task: emptyTask,
  preset: { aiBatch: 'b_330943ea' },
  onCreated: async () => {}, onCancel() {}, onError() {}, setBusy() {}, busy: false,
}))
check(aiReopen.includes('AI 上传资料') && aiReopen.includes('选择文件'),
  'AI 页带着批次号重开时白屏')

// ── ⑩ 配置过期：旧 config_rev 的完成运行显示「需重跑」，不满足上游 ──
const staleTask = {
  ...tasks[0], config_rev: 2,
  runs: {
    ...tasks[0].runs,
    contra: { job_id: 'j0', feature: 'contra', status: 'done', config_rev: 2, created_at: '0' },
    cleaning: { job_id: 'j1', feature: 'cleaning', status: 'done', config_rev: 1, created_at: '1' },
  },
}
const staleCleaning = I.featureState(t, byId('cleaning'), { env, task: staleTask, features, kinds })
check(staleCleaning.chip === '需重跑', `旧配置运行没标需重跑：${staleCleaning.chip}`)
check(staleCleaning.note.includes('配置已更新'), '需重跑没解释原因')
check(!staleCleaning.startDisabled && !staleCleaning.disabled, '需重跑时应该还能重新开始')
const freshCleaningTask = {
  ...staleTask,
  runs: {
    ...staleTask.runs,
    cleaning: { ...staleTask.runs.cleaning, config_rev: 2 },
  },
}
const freshCleaning = I.featureState(t, byId('cleaning'), { env, task: freshCleaningTask, features, kinds })
check(freshCleaning.chip === '已完成', `当前 rev 的完成运行不该被标过期：${freshCleaning.chip}`)
const upstreamStale = {
  ...tasks[0], config_rev: 2,
  runs: { contra: { job_id: 'j0', feature: 'contra', status: 'done', config_rev: 1, created_at: '1' } },
}
const blockedByStale = I.featureState(t, byId('cleaning'), { env, task: upstreamStale, features, kinds })
check(blockedByStale.chip === '依赖未完成' && blockedByStale.note.includes('对方科目分析'),
  `过期上游仍被当成满足依赖：${blockedByStale.chip} / ${blockedByStale.note}`)
check(I.runIsStale({ config_rev: 1 }, { config_rev: '1' }) === false, '同版本不该算过期')
check(I.runIsStale({}, {}) === false, '老任务缺省 config_rev 不该算过期')
check(I.runIsStale({ config_rev: 1 }, {}) === true, '老运行基于旧配置应算过期')
check(I.hasActiveRun({ id: 't', runs: { cleaning: { status: 'running' } } }, []) === true,
  '在跑运行没算活跃')
const staleRail = render(React.createElement(I.TaskRail, {
  api, t, tasks: [staleTask], features, activeId: staleTask.id,
  onChanged: async () => {}, onUse() {}, onOpenFeature() {}, onNew() {}, onError() {},
}))
check(staleRail.includes('jw-runchip stale'), '任务栏旧配置运行没有过期语气')
check(staleRail.includes('需重跑'), '任务栏旧配置运行没标需重跑')

// ── ⑪ 改字段配置页（离线渲染 preset；真实数据靠 effect 读取 /map）──
const cfgRequireLabels = ['凭证号', '日期', '一级科目', '明细科目', '摘要', '借方', '贷方', '制单人']
const cfgRow = {
  key: 'g-ledger', id: 'g-ledger', kind: 'ledger', columns: LEDGER_COLS,
  mapping: { ...LEDGER_MAP },
  required: kinds[0].required, requiredLabels: cfgRequireLabels,
  optional: ['period'], optionalLabels: ['会计期间'],
  autoMapping: { maker: '制单', date: '业务日期' },
  history: [{ kind: 'ledger', mapping: { maker: '制单' }, source: 'ai-confirmed', hits: 2 }],
  sources: {}, synthetic: [], loading: false, error: '',
}
const configView = render(React.createElement(I.ConfigEdit, {
  api, t, kinds, task: tasks[0], busy: false, setBusy() {},
  onSaved: async () => {}, onCancel() {}, onError() {},
  preset: { rows: [cfgRow] },
}))
check(configView.includes('改字段配置') && configView.includes('保存配置'),
  '改字段配置页缺标题或保存按钮')
check(configView.includes('只改已有组的类型和字段映射'), '改字段配置页没说明可改范围')
check(configView.includes('历史命中：ledger') && configView.includes('AI 确认'),
  '改字段配置页没显示历史命中')
check(configView.includes('自动建议：制单') && configView.includes('历史建议：制单'),
  '改字段配置页没有自动/历史建议')
check(configView.includes('制单人') && configView.includes('会计期间'),
  '改字段配置页没列出必须/可选字段')
check(!/<button[^>]*jw-btn-primary[^>]*disabled[^>]*>保存配置/.test(configView),
  '字段齐全时保存按钮不该禁用')
const gapConfigView = render(React.createElement(I.ConfigEdit, {
  api, t, kinds, task: tasks[0], busy: false, setBusy() {},
  onSaved: async () => {}, onCancel() {}, onError() {},
  preset: { rows: [{ ...cfgRow, mapping: { ...LEDGER_MAP, maker: '' } }] },
}))
check(gapConfigView.includes('还缺：序时账：制单人')
  && /<button[^>]*jw-btn-primary[^>]*disabled[^>]*>保存配置/.test(gapConfigView),
  '缺必须字段时改配置页没提示/没禁用保存')

// ── ⑫ AI 上传页：扫描完 / analyzing / 超时 / proposed / error ──
const aiScan = {
  groups: [
    { id: 'g-ledger', group: 0, signature: 'sig-ledger', columns: LEDGER_COLS, count: 2 },
    { id: 'g-bank', group: 1, signature: 'sig-bank', columns: BANK_COLS, count: 1 },
    { id: 'g-note', group: 2, signature: 'sig-note', columns: ['本文件说明'], count: 1 },
  ],
  sheets: [
    { file: '混排.xlsx', sheet: '1月', header_row: 3, header_rows: 1, hidden: false,
      confident: true, columns: LEDGER_COLS, rows_head: 2, samples: [], reason: '', error: '',
      group: 0, group_id: 'g-ledger' },
    { file: '混排.xlsx', sheet: '2月', header_row: 3, header_rows: 1, hidden: false,
      confident: true, columns: LEDGER_COLS, rows_head: 2, samples: [], reason: '', error: '',
      group: 0, group_id: 'g-ledger' },
    { file: '混排.xlsx', sheet: '流水', header_row: 3, header_rows: 1, hidden: false,
      confident: true, columns: BANK_COLS, rows_head: 2, samples: [], reason: '', error: '',
      group: 1, group_id: 'g-bank' },
    { file: '混排.xlsx', sheet: '说明', header_row: 0, header_rows: 1, hidden: false,
      confident: false, columns: ['本文件说明'], rows_head: 2, samples: [], reason: '', error: '',
      group: 2, group_id: 'g-note' },
  ],
}
const aiProps = (preset) => ({
  ai: true, api, t, kinds, features, task: emptyTask,
  preset, onCreated: async () => {}, onCancel() {}, onError() {}, setBusy() {}, busy: false,
})
const aiIdle = render(React.createElement(I.DatasetAdd, aiProps({})))
check(aiIdle.includes('AI 上传资料') && aiIdle.includes('整批上传'),
  'AI 上传页缺标题/说明')
check(aiIdle.includes('选择文件') && aiIdle.includes('选择文件夹'),
  'AI 上传页缺文件/文件夹入口')
check(!aiIdle.includes('jw-filecard'), 'AI 上传还没扫描就摆了组卡')

const aiScanned = render(React.createElement(I.DatasetAdd, aiProps({
  aiBatch: 'b_abc12345', aiDir: '/tmp/up', aiStatus: 'scanned',
  staged: stagedFiles, scan: aiScan, groups: [],
})))
check(aiScanned.includes('已识别 3 组 / 4 张表'), 'AI 扫描摘要没报组数/表数')
check(aiScanned.includes('jw-ai-summary') && aiScanned.includes('让 AI 配置'),
  'AI 扫描完没有组摘要或「让 AI 配置」')
check(aiScanned.includes('表头置信度低'), 'AI 扫描摘要没提示低置信表头')
check(aiScanned.includes('取消这次上传'), 'AI 扫描完没有取消入口')
check(!aiScanned.includes('jw-filecard'), 'AI 还没给方案就摆了可编辑组卡')

const aiAnalyzing = render(React.createElement(I.DatasetAdd, aiProps({
  aiBatch: 'b_abc12345', aiDir: '/tmp/up', aiStatus: 'analyzing',
  staged: stagedFiles, scan: aiScan, aiPrompt: '自定义指令文本',
})))
check(aiAnalyzing.includes('AI 正在配置') && aiAnalyzing.includes('自动接上'),
  'analyzing 状态缺进度文案')
check(aiAnalyzing.includes('自定义指令文本') && aiAnalyzing.includes('复制指令'),
  '叫醒失败时没展示可复制指令')
check(aiAnalyzing.includes('重新让 AI 配置') && aiAnalyzing.includes('取消这次上传'),
  'analyzing 状态缺重试/取消')

const aiTimeout = render(React.createElement(I.DatasetAdd, aiProps({
  aiBatch: 'b_abc12345', aiDir: '/tmp/up', aiStatus: 'timeout',
  staged: stagedFiles, scan: aiScan,
})))
check(aiTimeout.includes('等待超时') && aiTimeout.includes('还没收到 AI 的结果'),
  '超时状态没提示')
check(aiTimeout.includes('journal_intake_submit') && aiTimeout.includes('复制指令'),
  '超时状态没给可复制的本地指令')
check(aiTimeout.includes('journal_load(group='),
  '超时状态的默认可复制指令没让新会话先加载 AI 上传工具')
check(aiTimeout.includes('journal_intake_rescan') && aiTimeout.includes('journal_intake_submit')
  && aiTimeout.includes('xl_*') && aiTimeout.includes('dsh-excel-use')
  && aiTimeout.includes('可选') && aiTimeout.includes('跳过') && aiTimeout.includes('不影响流程')
  && aiTimeout.includes('批量盘点文件/工作簿/Sheet') && aiTimeout.includes('xl 工具 + 自由发挥')
  && aiTimeout.includes('不要人为限定') && aiTimeout.includes('不规定分工')
  && aiTimeout.includes('Python 不是必需') && aiTimeout.includes('不规定它专门负责')
  && aiTimeout.includes('openpyxl') && aiTimeout.includes('journal_inspect')
  && aiTimeout.includes('xl_load 只是加载入口') && aiTimeout.includes('真正调用 xl_*')
  && aiTimeout.includes('read_only') && aiTimeout.includes('交叉核实')
  && aiTimeout.includes('历史命中也要核对')
  && !aiTimeout.includes('自己写 Python 批量盘点')
  && aiTimeout.includes('不要为可修正的结构问题直接 ignore'),
  '超时状态默认指令没写清 xl 可选优先 + 自由发挥/不规定分工/结构修正重扫')
check(aiTimeout.includes('重新让 AI 配置') && aiTimeout.includes('取消这次上传'),
  '超时状态缺重新叫 AI / 取消')

const aiLedgerGroup = {
  ...ledgerGroup,
  aiNote: '表头第 4 行',
  aiBase: { kind: 'ledger', mapping: LEDGER_MAP },
  history: [{ kind: 'ledger', mapping: LEDGER_MAP, source: 'ai-confirmed', hits: 2 }],
  synthetic: [],
}
const aiNoteGroup = {
  ...noteGroup,
  id: 'g-note', aiIgnored: true, aiNote: '说明页',
  sheets: [sheetOf('混排.xlsx', '说明', ['本文件说明'], [], { header_row: 0, read_row: 0, confident: false })],
}
const aiProposed = render(React.createElement(I.DatasetAdd, aiProps({
  aiBatch: 'b_abc12345', aiDir: '/tmp/up', aiStatus: 'proposed',
  staged: stagedFiles, scan: aiScan, groups: [aiLedgerGroup, aiNoteGroup],
  aiState: {
    proposal: { groups: [
      { group_id: 'g-ledger', kind: 'ledger', mapping: LEDGER_MAP, note: '表头第 4 行' },
      { group_id: 'g-note', kind: 'ignore', note: '说明页', mapping: {} },
    ] },
    validation: { ok: true, warnings: [{ message: '日期列样本全部解析失败' }] },
  },
})))
check(aiProposed.includes('已拿到 AI 方案') && aiProposed.includes('加入工作区'),
  'proposed 状态缺确认提示/加入按钮')
check(aiProposed.includes('AI 说明：表头第 4 行'), 'proposed 组卡没显示 AI 说明')
check(aiProposed.includes('AI 建议忽略') && aiProposed.includes('说明页'),
  'proposed 组卡没标 AI 建议忽略')
check(aiProposed.includes('历史命中：ledger') && aiProposed.includes('来自历史配置'),
  'proposed 组卡没显示历史命中')
check(aiProposed.includes('日期列样本全部解析失败'), 'proposed 没显示校验警告')
check(!/<button[^>]*class="jw-btn jw-btn-primary"[^>]*disabled[^>]*>加入工作区/.test(aiProposed),
  'AI 方案完整时「加入工作区」不该禁用')
check(aiProposed.includes('重新让 AI 配置') && aiProposed.includes('取消这次上传'),
  'proposed 状态缺重新配置/取消')

const aiError = render(React.createElement(I.DatasetAdd, aiProps({
  aiBatch: 'b_abc12345', aiDir: '/tmp/up', aiStatus: 'error',
  staged: stagedFiles, scan: aiScan, aiState: { error: '扫描没有识别出字段组' },
})))
check(aiError.includes('AI 配置失败') && aiError.includes('扫描没有识别出字段组'),
  'error 状态没显示失败原因')
check(aiError.includes('重新让 AI 配置') && aiError.includes('取消这次上传'),
  'error 状态缺重试/取消')

console.log(failures.length
  ? `\n${failures.map((item) => `FAIL ${item}`).join('\n')}`
  : '✅ 离线渲染全部通过')
process.exit(failures.length ? 1 : 0)
