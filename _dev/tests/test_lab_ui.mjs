/**
 * 实验区界面离线渲染：工作台只保留「工作区 / 实验区」，实验区按功能框展示；
 * 加号框调用 DSH 的 uiWorkspace.startSession(undefined,{agentPreset:'custom'})；
 * 资产没有审批/采用/草稿状态，只有生效与停用。
 * node _dev/tests/test_lab_ui.mjs
 */
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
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

const api = { get: async () => ({ assets: [], functions: [] }), post: async () => ({}) }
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
let clickError = ''
const added = h(I.ExperimentAddTile, { opening: false, onStart() { throw new Error('服务未就绪') } })
// React SSR 不触发点击；通过导出动作的纯函数验证，真实点击由 CUA 实测覆盖。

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

if (failures.length) {
  console.error(`❌ 实验区界面离线渲染 ${failures.length} 项失败：`)
  failures.forEach((item) => console.error(`   - ${item}`))
  process.exit(1)
}
console.log('✅ 实验区界面离线渲染：两入口 / 同款功能框 / 加号调用 uiWorkspace.startSession(custom) / 保存即生效且无审批')
