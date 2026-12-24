/**
 * 定制实验客户端离线渲染：入口只引导去 DSH 选「定制模式」，不再有填表/上传/
 * 复制提示词的旧路径；状态词含自动建账后的“已接单 · 待提交”。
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
const html = renderToStaticMarkup(h(I.LabSpace, { api: {}, onJournal() {} }))
const assetHtml = renderToStaticMarkup(h(I.AssetSpace, { api: {}, onJournal() {}, onLab() {} }))
const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }

check(html.includes('定制模式 · Custom') && html.includes('定制实验') && html.includes('说清目标和材料'),
  '定制实验首页离线渲染缺少新命名/入口')
check(html.includes('在 DSH 新会话里选「定制模式」') && html.includes('首条任务消息进来时，平台自动建实验并绑定会话')
  && html.includes('自动刷新'),
'首页未说清从 DSH 定制模式会话自动落盘的主流程')
check(!html.includes('复制提示词') && !html.includes('新建实验') && !html.includes('<textarea') && !html.includes('type="file"'),
  '工作台仍暴露旧的复制提示词、填目标或上传入口')
check(!html.includes('jw-journal-only'), '实验区混入了正式工作区标记')
check(I.buildLabPrompt === undefined, '复制给 AI 的大段提示词构造器应已删除')
check(I.labOrigin({ origin: 'custom' }) === '定制模式会话' && I.labOrigin({}) === '旧版工作台实验', '来源标识不对')
check(I.labSourceOrigin({ origin: { kind: 'local_path' } }) === '本机路径入档'
  && I.labSourceOrigin({ origin: { kind: 'file' } }) === '会话附件'
  && I.labSourceOrigin({ origin: { kind: 'image' } }) === '会话图片'
  && I.labSourceOrigin({}) === '', '原件来源标签没有区分本机路径入档、会话文件附件与会话图片')
check(html.includes('功能资产') && assetHtml.includes('功能资产 · Assets')
  && assetHtml.includes('把一次做成') && assetHtml.includes('AI 草稿只写可迁移的方法')
  && assetHtml.includes('人工新建资产') && assetHtml.includes('可机械复算的校验'),
  '功能资产管理页未渲染定位、草稿边界、新建入口或工作区/定制实验切换')
for (const [key, [label]] of Object.entries(I.ASSET_STATUS)) {
  check(renderToStaticMarkup(h(I.AssetStatus, { status: key })).includes(label), `AssetStatus ${key} 未渲染`)
}
check(I.ASSET_STATUS.draft[0].includes('待确认') && I.ASSET_STATUS.confirmed[0] === '人工已确认'
  && I.ASSET_STATUS.reconfirm[0].includes('已确认旧版') && I.ASSET_STATUS.archived[0] === '已停用',
  '功能资产状态词未区分 AI 草稿、人工确认、已确认旧版有新草稿、停用')
const freshForm = I.assetFormFromDetail(null, true)
const payload = I.assetPayloadFromForm({
  ...freshForm, title: '测试资产', purpose: '核对覆盖', applicability: '仅限已给资料', materials: '两批记录',
  workflow: '先读表，再核对，再披露。', lessons: '金额一致不代表同一业务。',
  presentationText: JSON.stringify({ tables: [{ name: 'detail', label: '明细', columns: [{ key: 'id', label: '编号', type: 'text' }] }] }),
  checksText: 'coverage_once｜每条记录恰好处理一次\namount_check｜金额按分重算', note: '人工新建',
})
check(payload.title === '测试资产' && payload.content.checks.length === 2
  && payload.content.checks[1].id === 'amount_check' && payload.content.presentation.tables[0].name === 'detail',
  '功能资产编辑表单未正确转成可保存的草稿版本')
let formError = ''
try {
  I.assetPayloadFromForm({ ...freshForm, presentationText: '{坏 JSON' })
} catch (caught) { formError = caught.message }
check(formError.includes('合法 JSON'), '呈现规格 JSON 写坏时编辑端未给出明确错误')
const sampleContent = {
  purpose: '核对流水与序时账', applicability: '仅限给定资料', materials: '两本工作簿',
  workflow: '先确认范围，再逐笔核对。', lessons: '同额不等于同一业务。',
  presentation: { tables: [{ name: 'detail', label: '核对明细', description: '只给业务看结果',
    columns: [{ key: 'serial_no', label: '流水号', type: 'text', format: '', note: '' }] }] },
  checks: [{ id: 'coverage_once', statement: '每条源记录恰好覆盖一次。' }],
}
const detailHtml = renderToStaticMarkup(h(I.AssetContentView, { content: sampleContent }))
check(detailHtml.includes('功能目标') && detailHtml.includes('核对明细') && detailHtml.includes('流水号')
  && detailHtml.includes('字段 key') && detailHtml.includes('可跨批次复算的机械校验') && detailHtml.includes('coverage_once'),
  '功能资产详情未呈现 SKILL、用户表字段/顺序/类型与机械校验')
const editorHtml = renderToStaticMarkup(h(I.AssetEditor, {
  editing: { ...I.assetFormFromDetail(null, true), id: 'ast_1234abcd', title: '样例' },
  setEditing() {}, onSave() {}, onCancel() {}, busy: '',
}))
check(editorHtml.includes('保存为新草稿版本') && editorHtml.includes('呈现规格 JSON')
  && editorHtml.includes('机械校验（每行 id｜要求）') && editorHtml.includes('不会自动替换已经人工确认的版本'),
  '功能资产编辑表单缺少修订/呈现/校验或版本保留说明')
for (const [key, label] of Object.entries(I.LAB_STATUS)) {
  check(renderToStaticMarkup(h(I.LabStatus, { status: key })).includes(label[0]), `LabStatus ${key} 未渲染`)
}
check(I.LAB_STATUS.in_progress?.[0] === '已接单 · 待提交' && I.LAB_STATUS.needs_review?.[0] === '待人工复核',
  '自动建账状态或人工复核状态缺失')
const outcomeLabels = Object.keys(I.LAB_OUTCOME)
check(outcomeLabels.includes('review') && outcomeLabels.includes('warning') && outcomeLabels.includes('missing'),
  '回执结果状态不全')

if (failures.length) {
  console.error(`❌ 实验区界面离线渲染 ${failures.length} 项失败：`)
  failures.forEach((item) => console.error(`   - ${item}`))
  process.exit(1)
}
console.log('✅ 定制实验界面离线渲染：只从 DSH 定制模式会话自动落盘、旧复制/填表/上传入口已移除、状态词齐全')
