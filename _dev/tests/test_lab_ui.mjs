/**
 * 实验区界面离线渲染：工作台只保留「工作区 / 实验区」，实验区按功能框展示；
 * 加号框调用 DSH 的 uiWorkspace.startSession(undefined,{agentPreset:'custom'})；
 * 资产没有审批/采用/草稿状态，只有生效与停用。
 * node _dev/tests/test_lab_ui.mjs
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const CLIENT = join(ROOT, 'dsh_plugin', 'journal-workbench', 'client.js')
const webRoot = ['web', join('_archive', 'legacy-web', 'web')]
  .map((rel) => join(ROOT, rel)).find((dir) => existsSync(join(dir, 'package.json')))
const webRequire = createRequire(join(webRoot, 'package.json'))
const React = webRequire('react')
const { renderToStaticMarkup } = webRequire('react-dom/server')
let captured = null
globalThis.window = { __ModuleLoader__: { load(spec) { captured = spec } } }
await import(pathToFileURL(CLIENT).href)
const mod = captured.factory(() => React)
const I = mod.__internals
const h = React.createElement
const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }
const visible = (html) => html.replace(/<style[\s\S]*?<\/style>/g, '')

const api = {
  get: async () => ({ assets: [], functions: [] }), post: async () => ({}),
  assetDownloadUrl: (id, version, file) => `/download?id=${id}&version=${version}&file=${file}`,
}
const homeHtml = renderToStaticMarkup(h(I.ExperimentSpace, { api, onJournal() {}, onStartCustom() {} }))
const homeText = visible(homeHtml)
check(homeText.includes('审计工作台') && homeText.includes('实验区') && homeText.includes('工作区')
  && homeText.includes('新建功能') && homeText.includes('打开定制会话'),
'实验区首页未渲染两入口、加号框或定制会话提示')
check(!homeText.includes('功能资产') && !homeText.includes('定制实验') && !homeText.includes('采用')
  && !homeText.includes('待你') && !homeText.includes('草稿') && !homeText.includes('待确认'),
'实验区首页仍混入第三个入口或审批/草稿式文案')
check(homeText.includes('不需要审批') && homeText.includes('相关做法归在同一个功能下'),
  '实验区没有说明自动归到功能、不需要审批')

const bankTile = renderToStaticMarkup(h(I.ExperimentFunctionTile, {
  group: { id: 'fn_1234abcd', title: '银行流水匹配', purpose: '把银行流水与账载逐笔对应。', active_count: 2, archived_count: 1 },
  onOpen() {},
}))
check(bankTile.includes('jw-tile') && bankTile.includes('银行流水匹配') && bankTile.includes('2 项资产')
  && bankTile.includes('jw-chip on'), '功能框未按工作台卡片样式显示功能名与可用资产数')
const archivedOnly = renderToStaticMarkup(h(I.ExperimentFunctionTile, {
  group: { id: 'fn_1234abcd', title: '停用的功能', active_count: 0, archived_count: 1 }, onOpen() {},
}))
check(archivedOnly.includes('已停用') && archivedOnly.includes('jw-tile off'), '全部停用的功能框没有停用状态')
check(I.experimentIcon('银行流水匹配') === 'bank' && I.experimentIcon('固定资产折旧重算') === 'calculator'
  && I.experimentIcon('奇怪的新功能') === 'layers', '功能框图标没有按功能语义选择')
const openingTile = renderToStaticMarkup(h(I.ExperimentAddTile, { opening: true, onStart() {} }))
check(openingTile.includes('正在打开…') && openingTile.includes('disabled'), '加号框在打开会话时没有防重复点击状态')

// ── 加号框真正调用 DSH 客户端服务：不带 workspaceId，继承当前工作区；预设为 custom ──
const calls = []
const result = I.startCustomSession({ startSession(...args) { calls.push(args); return 'opened' } })
check(result === 'opened' && calls.length === 1 && calls[0][0] === undefined
  && calls[0][1]?.agentPreset === 'custom' && Object.keys(calls[0][1]).length === 1,
'加号框没有以空目标会话 + agentPreset=custom 调用 uiWorkspace.startSession')
let noService = ''
try { I.startCustomSession(null) } catch (caught) { noService = caught.message }
check(noService.includes('入口') || noService.includes('就绪'), '没有 DSH 会话服务时未给出明确失败')

// apply() 的 slot 注册必须真的把 DSH 的 uiWorkspace 服务接到工作台的加号动作上。
const registered = []
const appliedCalls = []
const mockUiWorkspace = { startSession(...args) { appliedCalls.push(args) } }
const mockCtx = {
  effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
  locale: { bind() { return () => '' }, register() { return () => {} } },
  slots: {
    inject(_key, callback) { return callback() },
    register(descriptor, component) { registered.push({ descriptor, component }); return () => {} },
  },
  get(name) { return name === 'uiWorkspace' ? mockUiWorkspace : undefined },
}
mod.apply(mockCtx)
const mainEntry = registered.find((item) => item.descriptor.name === 'main')
check(registered.length === 3 && registered.some((item) => item.descriptor.name === 'conversation.view')
  && registered.some((item) => item.descriptor.name === 'sidebar.panellist'),
'客户端入口注册的 slot 数量不对')
check(typeof mainEntry?.component === 'function', '工作台没有注册到 main slot')
if (typeof mainEntry?.component === 'function') {
  const wrapper = mainEntry.component({})
  check(typeof wrapper?.props?.onStartCustom === 'function', 'main slot 包装没有向工作台注入 onStartCustom')
  wrapper?.props?.onStartCustom?.()
  check(appliedCalls.length === 1 && appliedCalls[0][0] === undefined
    && appliedCalls[0][1]?.agentPreset === 'custom',
  '工作台的加号动作没有接到 DSH 的 uiWorkspace.startSession(custom)')
}

// ── 资产状态只有生效/停用；保存直接生效，没有审批/草稿 ──
check(Object.keys(I.ASSET_STATUS).sort().join(',') === 'active,archived'
  && I.ASSET_STATUS.active[0] === '生效中' && I.ASSET_STATUS.archived[0] === '已停用',
'资产状态仍包含草稿、待确认或采用')
for (const [key, [label]] of Object.entries(I.ASSET_STATUS)) {
  check(renderToStaticMarkup(h(I.AssetStatus, { status: key })).includes(label), `AssetStatus ${key} 未渲染`)
}
const sampleContent = {
  purpose: '核对流水与序时账', applicability: '仅限给定资料', materials: '两本工作簿',
  workflow: '先确认范围，再逐笔核对。', lessons: '同额不等于同一业务。',
  presentation: { tables: [{ name: 'detail', label: '核对明细', description: '只给业务看结果',
    columns: [{ key: 'serial_no', label: '流水号', type: 'text', format: '', note: '' }] }] },
  checks: [{ id: 'coverage_once', statement: '每条源记录恰好覆盖一次。' }],
}
const form = I.assetFormFromDetail({ id: 'ast_1234abcd', title: '样例', selected: { title: '样例', version: 1, content: sampleContent } })
const editorHtml = visible(renderToStaticMarkup(h(I.AssetEditor, {
  editing: { ...form, note: '' }, setEditing() {}, onSave() {}, onCancel() {}, busy: '',
})))
check(editorHtml.includes('修改内容会保存为新的生效版本') && editorHtml.includes('保存为新版本')
  && editorHtml.includes('立即成为当前生效版本') && editorHtml.includes('旧版本都保留')
  && !editorHtml.includes('草稿') && !editorHtml.includes('采用') && !editorHtml.includes('人工确认'),
'编辑端仍要求审批/草稿，或没有说清保存即生效、旧版保留')
const detailHtml = visible(renderToStaticMarkup(h(I.AssetContentView, { content: sampleContent })))
check(detailHtml.includes('功能目标') && detailHtml.includes('核对明细') && detailHtml.includes('流水号')
  && detailHtml.includes('coverage_once') && detailHtml.includes('可跨批次复算的机械校验'),
'方法详情未呈现目标、用户表列或可复算校验')
const formPayload = I.assetPayloadFromForm({ ...form, title: '人工修订名称' })
check(formPayload.id === 'ast_1234abcd' && formPayload.title === '人工修订名称'
  && formPayload.content.checks[0].id === 'coverage_once', '编辑表单转换丢了资产 id / 标题 / 校验')
let formError = ''
try { I.assetPayloadFromForm({ ...form, presentationText: '{坏 JSON' }) } catch (caught) { formError = caught.message }
check(formError.includes('合法 JSON'), '呈现规格 JSON 写坏时编辑端未给出明确错误')

// ── 有数据状态的真实组件渲染：功能首页、功能内资产切换、历史版本与停用态 ──
const EXP_STATE_LINES = [
  "      const [assets, setAssets] = useState([])",
  "      const [functions, setFunctions] = useState([])",
  "      const [loading, setLoading] = useState(true)",
  "      const [functionId, setFunctionId] = useState('')",
  "      const [assetId, setAssetId] = useState('')",
  "      const [viewVersion, setViewVersion] = useState('')",
  "      const [detail, setDetail] = useState(null)",
  "      const [editing, setEditing] = useState(null)",
  "      const [busy, setBusy] = useState('')",
  "      const [error, setError] = useState('')",
  "      const [notice, setNotice] = useState('')",
  "      const [removeConfirm, setRemoveConfirm] = useState(false)",
  "      const [opening, setOpening] = useState(false)",
].join('\n')
const bankFn = {
  id: 'fn_1234abcd', title: '银行流水匹配', purpose: '把银行流水与账载逐笔对应。',
  asset_count: 2, active_count: 2, archived_count: 0,
  created_at: '2026-12-24T08:00:00.000Z', updated_at: '2026-12-24T09:00:00.000Z',
}
const otherFn = {
  id: 'fn_8765dcba', title: '固定资产折旧重算', purpose: '按卡片重算折旧并与账载比较。',
  asset_count: 1, active_count: 0, archived_count: 1,
  created_at: '2026-12-24T07:00:00.000Z', updated_at: '2026-12-23T08:00:00.000Z',
}
const bankAssets = [
  { id: 'ast_aaaa1111', title: '流水逐笔入账核对', function_id: bankFn.id, function_title: bankFn.title,
    status: 'active', current_version: 2, version_count: 2, table_count: 2, column_count: 7, check_count: 3,
    updated_at: '2026-12-24T09:00:00.000Z' },
  { id: 'ast_bbbb2222', title: '同客同额分组核对', function_id: bankFn.id, function_title: bankFn.title,
    status: 'archived', current_version: 1, version_count: 1, table_count: 1, column_count: 3, check_count: 1,
    updated_at: '2026-12-24T08:30:00.000Z' },
  { id: 'ast_cccc3333', title: '折旧重算方法', function_id: otherFn.id, function_title: otherFn.title,
    status: 'archived', current_version: 1, version_count: 1, table_count: 1, column_count: 3, check_count: 1,
    updated_at: '2026-12-23T08:00:00.000Z' },
]
const seededDetail = (version = 2, archived = false) => ({
  id: 'ast_aaaa1111', title: '流水逐笔入账核对', function_id: bankFn.id, function_title: bankFn.title,
  status: archived ? 'archived' : 'active', archived, current_version: 2, version_count: 2,
  origin: { lab_id: 'lab_3858ba18', lab_name: '银行流水与账载核对' },
  versions: [
    { version: 1, author: 'ai', current: false, created_at: '2026-12-24T08:10:00.000Z' },
    { version: 2, author: 'human', current: true, created_at: '2026-12-24T08:50:00.000Z' },
  ],
  files: ['SKILL.md', 'references/lessons.md', 'assets/presentation.json', 'checks/contracts.json'],
  selected: {
    version, author: version === 2 ? 'human' : 'ai', current: version === 2,
    created_at: version === 2 ? '2026-12-24T08:50:00.000Z' : '2026-12-24T08:10:00.000Z',
    title: '流水逐笔入账核对', source: { lab_id: 'lab_3858ba18', lab_name: '银行流水与账载核对' },
    content: sampleContent, note: '',
  },
})
const seededExperiment = async (state) => {
  const lines = [
    `      const [assets, setAssets] = useState(${JSON.stringify(state.assets || [])})`,
    `      const [functions, setFunctions] = useState(${JSON.stringify(state.functions || [])})`,
    `      const [loading, setLoading] = useState(${JSON.stringify(state.loading ?? false)})`,
    `      const [functionId, setFunctionId] = useState(${JSON.stringify(state.functionId || '')})`,
    `      const [assetId, setAssetId] = useState(${JSON.stringify(state.assetId || '')})`,
    `      const [viewVersion, setViewVersion] = useState(${JSON.stringify(state.viewVersion || '')})`,
    `      const [detail, setDetail] = useState(${JSON.stringify(state.detail || null)})`,
    '      const [editing, setEditing] = useState(null)',
    "      const [busy, setBusy] = useState('')",
    "      const [error, setError] = useState('')",
    "      const [notice, setNotice] = useState('')",
    '      const [removeConfirm, setRemoveConfirm] = useState(false)',
    '      const [opening, setOpening] = useState(false)',
  ].join('\n')
  let src = readFileSync(CLIENT, 'utf8')
  const hits = src.split(EXP_STATE_LINES).length - 1
  if (hits !== 1) throw new Error(`实验区状态种子应只出现一次，实际 ${hits} 次`)
  src = src.replace(EXP_STATE_LINES, lines)
  const file = join(tmpdir(), `jw_exp_seed_${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2)}.mjs`)
  writeFileSync(file, src, 'utf8')
  try {
    let cap = null
    globalThis.window = { __ModuleLoader__: { load(spec) { cap = spec } } }
    await import(pathToFileURL(file).href)
    const Space = cap.factory(() => React).__internals.ExperimentSpace
    return visible(renderToStaticMarkup(h(Space, { api, onJournal() {}, onStartCustom() {} })))
  } finally {
    rmSync(file, { force: true })
  }
}

const populated = await seededExperiment({ assets: bankAssets, functions: [bankFn, otherFn] })
check(populated.includes('银行流水匹配') && populated.includes('2 项资产')
  && populated.includes('固定资产折旧重算') && populated.includes('已停用')
  && populated.includes('新建功能') && /class="jw-tile[^"]*off/.test(populated),
'实验区有数据时没有渲染功能框、资产数量、停用态和加号框')
check(populated.includes('jw-board-count">2<') || populated.includes('jw-board-count">2'),
  '实验区功能数量显示不对')

const insideFunction = await seededExperiment({
  assets: bankAssets, functions: [bankFn, otherFn], functionId: bankFn.id, assetId: 'ast_aaaa1111',
  detail: seededDetail(2),
})
check(insideFunction.includes('全部功能') && insideFunction.includes('2 项可用资产')
  && insideFunction.includes('生效中') && insideFunction.includes('流水逐笔入账核对')
  && insideFunction.includes('同客同额分组核对') && insideFunction.includes('修改内容')
  && insideFunction.includes('停用') && insideFunction.includes('删除资产')
  && insideFunction.includes('当前生效 v2') && insideFunction.includes('v2') && insideFunction.includes('v1'),
'功能内资产页未呈现面包屑、相关资产列表、生效状态、版本或管理动作')
check(!insideFunction.includes('采用') && !insideFunction.includes('批准') && !insideFunction.includes('草稿')
  && !insideFunction.includes('待确认') && !insideFunction.includes('另存为新草稿'),
'功能内资产页仍出现审批/采用/草稿文案')
check(insideFunction.includes('具体业务脚本不固化在资产里')
  && insideFunction.includes('可跨批次复算的机械校验'), '资产页未说明脚本不固化或详情渲染异常')

const historyView = await seededExperiment({
  assets: bankAssets, functions: [bankFn, otherFn], functionId: bankFn.id, assetId: 'ast_aaaa1111',
  viewVersion: '1', detail: seededDetail(1),
})
check(historyView.includes('历史版本 v1') && historyView.includes('以 v1 为底另存为新版本')
  && !historyView.includes('>修改内容<'), '查看旧版本时未区分历史状态或未提供以旧版另存为新生效版本')
const archivedView = await seededExperiment({
  assets: bankAssets, functions: [bankFn, otherFn], functionId: bankFn.id, assetId: 'ast_aaaa1111',
  detail: seededDetail(2, true),
})
check(archivedView.includes('已停用') && archivedView.includes('重新启用')
  && !archivedView.includes('修改内容') && !archivedView.includes('另存为新版本'),
'停用资产仍暴露修改/另存，或没有重新启用入口')

if (failures.length) {
  console.error(`❌ 实验区界面离线渲染 ${failures.length} 项失败：`)
  failures.forEach((item) => console.error(`   - ${item}`))
  process.exit(1)
}
console.log('✅ 实验区界面离线渲染：两入口 / 同款功能框 / 加号调用 uiWorkspace.startSession(custom) / 保存即生效且无审批')
