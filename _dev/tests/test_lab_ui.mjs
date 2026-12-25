/**
 * 实验区界面离线渲染：工作台只保留「工作区 / 实验区」，实验区按“一个功能一个目录”展示；
 * 加号框调用 DSH 的 uiWorkspace.startSession(undefined,{agentPreset:'custom'})；
 * 功能只有生效/停用，保存直接覆盖，不留版本；运行记录按运行 ID 展示并可查看、删除。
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
  get: async () => ({ assets: [] }), post: async () => ({}),
  assetDownloadUrl: (slug, file) => `/assets/download?slug=${slug}&file=${file}`,
}
const homeHtml = renderToStaticMarkup(h(I.ExperimentSpace, { api, onJournal() {}, onStartCustom() {} }))
const homeText = visible(homeHtml)
check(homeText.includes('审计工作台') && homeText.includes('实验区') && homeText.includes('工作区')
  && homeText.includes('新建功能') && homeText.includes('打开定制会话')
  && homeText.includes('一个功能一个目录'),
'实验区首页未渲染两入口、加号框、一个功能一个目录的说明')
check(!homeText.includes('功能资产') && !homeText.includes('定制实验') && !homeText.includes('采用')
  && !homeText.includes('待你') && !homeText.includes('草稿') && !homeText.includes('待确认')
  && !homeText.includes('历史版本'),
'实验区首页仍混入旧资产/审批/版本文案')
check(I.LabSpace === undefined && I.AssetSpace === undefined && I.LAB_FILTERS === undefined && I.labProgress === undefined,
  '旧实验/功能资产页与审批式帮助函数仍导出在客户端')

const bankTile = renderToStaticMarkup(h(I.ExperimentFunctionTile, {
  group: { slug: 'bank_match', title: '银行流水匹配', status: 'active', table_count: 2, check_count: 1 },
  onOpen() {},
}))
check(bankTile.includes('jw-tile') && bankTile.includes('银行流水匹配') && bankTile.includes('生效中 · bank_match')
  && bankTile.includes('jw-chip on') && !bankTile.includes(' 项资产'), '功能卡未按目录 slug/状态显示')
const archivedOnly = renderToStaticMarkup(h(I.ExperimentFunctionTile, {
  group: { slug: 'old_feature', title: '停用的功能', status: 'archived' },
  onOpen() {},
}))
check(archivedOnly.includes('已停用') && archivedOnly.includes('jw-tile off'), '停用的功能卡未显示停用态')
check(I.experimentIcon('银行流水匹配') === 'bank' && I.experimentIcon('固定资产折旧重算') === 'calculator'
  && I.experimentIcon('奇怪的新功能') === 'layers', '功能卡图标没有按功能语义选择')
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

// ── 功能状态只有生效/停用；保存直接覆盖，没有审批/草稿/版本 ──
check(Object.keys(I.ASSET_STATUS).sort().join(',') === 'active,archived'
  && I.ASSET_STATUS.active[0] === '生效中' && I.ASSET_STATUS.archived[0] === '已停用',
'功能状态仍包含草稿、待确认或采用')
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
const form = I.assetFormFromDetail({ slug: 'bank_match', title: '银行流水匹配', content: sampleContent })
const editorHtml = visible(renderToStaticMarkup(h(I.AssetEditor, {
  editing: { ...form, note: '' }, setEditing() {}, onSave() {}, onCancel() {}, busy: '',
})))
check(editorHtml.includes('编辑功能目录 .labs/bank_match/') && editorHtml.includes('修改内容会直接覆盖当前功能')
  && editorHtml.includes('保存并覆盖') && editorHtml.includes('不保留旧版本') && editorHtml.includes('scripts/ 与 runs/ 不动')
  && editorHtml.includes('bank-match')
  && !editorHtml.includes('新版本') && !editorHtml.includes('草稿') && !editorHtml.includes('采用') && !editorHtml.includes('人工确认'),
  '编辑端仍要求审批/草稿或仍说保存为新版本')
const detailHtml = visible(renderToStaticMarkup(h(I.AssetContentView, { content: sampleContent })))
check(detailHtml.includes('功能目标') && detailHtml.includes('核对明细') && detailHtml.includes('流水号')
  && detailHtml.includes('coverage_once') && detailHtml.includes('可跨批次复算的机械校验'),
'方法详情未呈现目标、用户表列或可复算校验')
const formPayload = I.assetPayloadFromForm({ ...form, title: '人工覆盖名称' })
check(formPayload.slug === 'bank_match' && formPayload.title === '人工覆盖名称'
  && formPayload.content.checks[0].id === 'coverage_once' && !('id' in formPayload) && !('version' in formPayload),
'编辑表单转换丢了 slug / 标题 / 校验，或仍带旧 id/version')
let formError = ''
try { I.assetPayloadFromForm({ ...form, presentationText: '{坏 JSON' }) } catch (caught) { formError = caught.message }
check(formError.includes('合法 JSON'), '呈现规格 JSON 写坏时编辑端未给出明确错误')

// ── 有数据状态的真实组件渲染：功能首页、功能目录详情、停用态 ──
const EXP_STATE_LINES = [
  '      const [features, setFeatures] = useState([])',
  '      const [pendingRuns, setPendingRuns] = useState([])',
  '      const [loading, setLoading] = useState(true)',
  "      const [selectedSlug, setSelectedSlug] = useState('')",
  '      const [detail, setDetail] = useState(null)',
  '      const [editing, setEditing] = useState(null)',
  "      const [busy, setBusy] = useState('')",
  "      const [error, setError] = useState('')",
  "      const [notice, setNotice] = useState('')",
  '      const [removeConfirm, setRemoveConfirm] = useState(false)',
  '      const [runDetail, setRunDetail] = useState(null)',
  "      const [runConfirm, setRunConfirm] = useState('')",
  '      const [opening, setOpening] = useState(false)',
].join('\n')
const bankFn = {
  slug: 'bank_match', title: '银行流水匹配', purpose: '把银行流水与账载逐笔对应。', status: 'active', archived: false,
  table_count: 2, check_count: 1, updated_at: '2026-12-24T09:00:00.000Z',
  created_at: '2026-12-24T08:00:00.000Z', author: 'ai',
}
const otherFn = {
  slug: 'fixed_asset_depreciation', title: '固定资产折旧重算', purpose: '按卡片重算折旧并与账载比较。',
  status: 'archived', archived: true, table_count: 1, check_count: 1,
  updated_at: '2026-12-23T08:00:00.000Z', created_at: '2026-12-23T07:00:00.000Z', author: 'ai',
}
const sampleRun = {
  id: 'lab_a1b2c3d4', name: '银行流水核对运行', goal: '核对两批流水并保留无法确认的差异。',
  status: 'accepted_with_warnings', created_at: '2026-12-25T02:00:00.000Z', updated_at: '2026-12-25T03:00:00.000Z',
  source_count: 2, acceptance_frozen: true, input_errors: 0, last_receipt_status: 'accepted_with_warnings',
  rendered: true, feature_slug: 'bank_match', file_count: 12, bytes: 20480,
}
const pendingRun = {
  ...sampleRun, id: 'lab_f0e1d2c3', name: '进行中的定制会话', goal: '还没保存功能的新会话。',
  status: 'in_progress', acceptance_frozen: false, last_receipt_status: '', rendered: false,
  feature_slug: '', source_count: 1, file_count: 3, bytes: 2048,
}
const seededDetail = (archived = false) => ({
  ...bankFn, status: archived ? 'archived' : 'active', archived,
  content: sampleContent, note: '按实测经验覆盖 save。',
  files: ['SKILL.md', 'references/lessons.md', 'assets/presentation.json', 'checks/contracts.json'],
  runs: [sampleRun],
  scripts: [
    { run_id: 'lab_3858ba18', count: 2, bytes: 1200, files: [{ path: 'check.py', bytes: 600 }, { path: 'build.py', bytes: 600 }] },
  ],
  source: { run_id: 'lab_3858ba18', session_id: 'session-x', receipt_status: 'accepted' },
})
const seededExperiment = async (state) => {
  const lines = [
    `      const [features, setFeatures] = useState(${JSON.stringify(state.features || [])})`,
    `      const [pendingRuns, setPendingRuns] = useState(${JSON.stringify(state.pendingRuns || [])})`,
    `      const [loading, setLoading] = useState(${JSON.stringify(state.loading ?? false)})`,
    `      const [selectedSlug, setSelectedSlug] = useState(${JSON.stringify(state.selectedSlug || '')})`,
    `      const [detail, setDetail] = useState(${JSON.stringify(state.detail || null)})`,
    '      const [editing, setEditing] = useState(null)',
    "      const [busy, setBusy] = useState('')",
    "      const [error, setError] = useState('')",
    "      const [notice, setNotice] = useState('')",
    '      const [removeConfirm, setRemoveConfirm] = useState(false)',
    `      const [runDetail, setRunDetail] = useState(${JSON.stringify(state.runDetail || null)})`,
    `      const [runConfirm, setRunConfirm] = useState(${JSON.stringify(state.runConfirm || '')})`,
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

const populated = await seededExperiment({ features: [bankFn, otherFn], pendingRuns: [pendingRun] })
check(populated.includes('银行流水匹配') && populated.includes('生效中 · bank_match')
  && populated.includes('固定资产折旧重算') && populated.includes('已停用')
  && populated.includes('新建功能') && /class="jw-tile[^"]*off/.test(populated)
  && populated.includes('功能 2') && populated.includes('生效 1') && populated.includes('停用 1')
  && populated.includes('未归属运行') && populated.includes('未归属运行 1')
  && populated.includes('进行中的定制会话') && populated.includes('lab_f0e1d2c3')
  && populated.includes('.labs/_runs/lab_f0e1d2c3/') && populated.includes('查看详情') && populated.includes('删除此运行')
  && populated.includes('还没保存功能的新会话。'),
  '实验区有数据时没有渲染功能目录卡片、状态统计、加号框或未归属运行管理')

const homeNoPending = await seededExperiment({ features: [bankFn, otherFn] })
check(homeNoPending.includes('当前没有未归属运行') && !homeNoPending.includes('未归属运行 1'),
  '没有未归属运行时应明确说明，而不是伪造运行')

const insideFunction = await seededExperiment({
  features: [bankFn, otherFn], selectedSlug: 'bank_match', detail: seededDetail(false),
})
check(insideFunction.includes('全部功能') && insideFunction.includes('银行流水匹配')
  && insideFunction.includes('生效中') && insideFunction.includes('修改内容') && insideFunction.includes('停用')
  && insideFunction.includes('删除功能') && insideFunction.includes('.labs/bank_match/')
  && insideFunction.includes('scripts/lab_3858ba18/') && insideFunction.includes('explore') === false
  && insideFunction.includes('check.py') && insideFunction.includes('build.py')
  && insideFunction.includes('不保留旧版本') && insideFunction.includes('manifest.json')
  && insideFunction.includes('references/lessons.md') && insideFunction.includes('checks/contracts.json')
  && insideFunction.includes('最近保存说明')
  && insideFunction.includes('运行记录') && insideFunction.includes('银行流水核对运行')
  && insideFunction.includes('lab_a1b2c3d4') && insideFunction.includes('.labs/bank_match/runs/lab_a1b2c3d4/')
  && insideFunction.includes('通过·有提示') && insideFunction.includes('已渲染交付')
  && insideFunction.includes('查看详情') && insideFunction.includes('删除此运行')
  && insideFunction.includes('bank-match') && insideFunction.includes('runs/&lt;运行id&gt;/')
  && !insideFunction.includes('进行中的定制会话'),
  '功能目录详情未呈现目录名、管理动作、脚本收集、运行记录或覆盖保存说明')
check(!insideFunction.includes('采用') && !insideFunction.includes('批准') && !insideFunction.includes('草稿')
  && !insideFunction.includes('待确认') && !insideFunction.includes('另存') && !insideFunction.includes('历史版本'),
'功能目录详情仍出现审批/采用/草稿/版本历史文案')
check(insideFunction.includes('具体业务脚本不固化') === false && insideFunction.includes('不保留旧版本')
  && insideFunction.includes('可跨批次复算的机械校验'), '功能目录详情仍说旧资产口径或详情渲染异常')

const archivedView = await seededExperiment({
  features: [bankFn, otherFn], selectedSlug: 'bank_match', detail: seededDetail(true),
})
check(archivedView.includes('已停用') && archivedView.includes('重新启用')
  && !archivedView.includes('修改内容') && !archivedView.includes('保存并覆盖'),
  '停用功能仍暴露修改入口，或没有重新启用入口')

// ── 运行记录组件：只读详情（原件/冻结验收/最近回执/目录文件）与删除确认 ──
const runDetailData = {
  ...sampleRun, scope: 'feature', storage: `bank_match/runs/${sampleRun.id}`,
  run_dir: 'D:/repo/_storage_jobs/.labs/bank_match/runs/lab_a1b2c3d4',
  sources: [{
    id: 'src_0001', name: '银行流水.xlsx', bytes: 1024, sha256: 'a'.repeat(64),
    version: 1, origin: { kind: 'attachment', attachment_id: 'att_1' },
  }],
  files: [{ path: 'lab.json', bytes: 200 }, { path: 'work/check.py', bytes: 500 },
    { path: 'sources/files/src_0001__银行流水.xlsx', bytes: 1024 }],
  work_dir: 'D:/repo/_storage_jobs/.labs/bank_match/runs/lab_a1b2c3d4/work',
  acceptance_frozen: true,
  acceptance: {
    lab_id: sampleRun.id, title: '本次验收', criteria: [
      { id: 'coverage', statement: '每条原始流水恰好覆盖一次。', method: 'check' },
    ],
  },
  last_receipt: {
    status: 'accepted_with_warnings', rendered: true, created_at: '2026-12-25T03:00:00.000Z',
    answer_title: '银行流水核对结论',
    criteria: [
      { id: 'coverage', outcome: 'pass', detail: '已覆盖全部流水。' },
      { id: 'notice', outcome: 'warning', detail: '两笔摘要日期有差异，已列待核实。' },
      { id: 'review_conclusion', outcome: 'review', detail: '局限记录：措辞需人工判断。' },
    ],
  },
}
const runDetailHtml = visible(renderToStaticMarkup(h(I.RunDetail, { run: runDetailData })))
check(runDetailHtml.includes(`.labs/bank_match/runs/${sampleRun.id}/`) && runDetailHtml.includes('原件副本 · 1 份')
  && runDetailHtml.includes('银行流水.xlsx') && runDetailHtml.includes('a'.repeat(64))
  && runDetailHtml.includes('会话附件 att_1') && runDetailHtml.includes('冻结验收 · 1 条')
  && runDetailHtml.includes('每条原始流水恰好覆盖一次。') && runDetailHtml.includes('check 自动检查')
  && runDetailHtml.includes('最近回执') && runDetailHtml.includes('已由平台程序渲染')
  && runDetailHtml.includes('银行流水核对结论') && runDetailHtml.includes('已覆盖全部流水')
  && runDetailHtml.includes('已列待核实') && runDetailHtml.includes('局限记录')
  && runDetailHtml.includes('运行目录里的文件 · 3 个') && runDetailHtml.includes('work/check.py'),
  '运行详情未完整呈现原件副本、冻结验收、最近回执或目录文件')

const noop = () => {}
const runRecordsHtml = (runs, extra = {}) => visible(renderToStaticMarkup(h(I.RunRecords, {
  runs, scope: 'feature', slug: 'bank_match', heading: '运行记录',
  runDetail: null, runConfirm: '', busy: '', onInspect: noop, onRequestDelete: noop,
  onConfirmDelete: noop, onCancelDelete: noop, ...extra,
})))
const confirmRun = runRecordsHtml([sampleRun], { runConfirm: sampleRun.id })
check(confirmRun.includes(`.labs/bank_match/runs/${sampleRun.id}/`) && confirmRun.includes('删除这次运行的整个目录')
  && confirmRun.includes('原件副本、work/、冻结验收、当前答案与最近回执都会删除，不可恢复')
  && confirmRun.includes('已收集到 scripts/ 的业务脚本保留，不受影响')
  && confirmRun.includes('确认删除此运行') && confirmRun.includes('取消'),
'功能内运行删除确认没有说清删除范围与 scripts 保留口径')
const openRun = runRecordsHtml([sampleRun], { runDetail: runDetailData })
check(openRun.includes('收起详情') && openRun.includes('局限记录')
  && runRecordsHtml([sampleRun], { busy: `run-view:${sampleRun.id}` }).includes('读取中…'),
'展开的运行详情没有渲染原件/验收/回执内容')
const pendingConfirm = visible(renderToStaticMarkup(h(I.RunRecords, {
  runs: [pendingRun], scope: 'pending', heading: '未归属运行', runDetail: null, runConfirm: pendingRun.id, busy: '',
  onInspect: noop, onRequestDelete: noop, onConfirmDelete: noop, onCancelDelete: noop,
})))
check(pendingConfirm.includes('.labs/_runs/lab_f0e1d2c3/') && pendingConfirm.includes('进行中')
  && pendingConfirm.includes('这次运行尚未归属功能') && pendingConfirm.includes('确认删除此运行'),
'未归属运行的确认框没有说明路径或进行中会话删除后果')
check(visible(renderToStaticMarkup(h(I.RunRecords, {
  runs: [], scope: 'pending', heading: '未归属运行', empty: '当前没有未归属运行。',
  runDetail: null, runConfirm: '', busy: '', onInspect: noop, onRequestDelete: noop,
  onConfirmDelete: noop, onCancelDelete: noop,
}))).includes('当前没有未归属运行'),
'空运行记录没有显示空态说明')

if (failures.length) {
  console.error(`❌ 实验区界面离线渲染 ${failures.length} 项失败：`)
  failures.forEach((item) => console.error(`   - ${item}`))
  process.exit(1)
}
console.log('✅ 实验区界面离线渲染：两入口 / 一功能一目录 / 无版本无审批 / scripts 展示 / 运行记录查看与删除确认 / 未归属运行 / 加号调用 uiWorkspace.startSession(custom)')
