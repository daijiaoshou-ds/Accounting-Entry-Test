/**
 * 定制实验客户端离线渲染：入口只引导去 DSH 选「定制模式」，不再有填表/上传/
 * 复制提示词的旧路径；状态词含自动建账后的“已接单 · 待提交”。
 * node _dev/tests/test_lab_ui.mjs
 */
import { existsSync, readFileSync } from 'node:fs'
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
check(html.includes('功能资产') && assetHtml.includes('功能资产 · 可复用方法')
  && assetHtml.includes('好用的做法') && assetHtml.includes('AI 只负责起草')
  && assetHtml.includes('人工新建资产') && assetHtml.includes('可复算的校验')
  && assetHtml.includes('不在这里复核某一次交付结果'),
  '功能资产管理页未说清“方法采用不是结果复核”、AI 只起草的边界或新建入口')
for (const [key, [label]] of Object.entries(I.ASSET_STATUS)) {
  check(renderToStaticMarkup(h(I.AssetStatus, { status: key })).includes(label), `AssetStatus ${key} 未渲染`)
}
check(I.ASSET_STATUS.draft[0] === '方法草稿 · 未采用' && I.ASSET_STATUS.confirmed[0] === '已采用'
  && I.ASSET_STATUS.reconfirm[0].includes('已采用旧版') && I.ASSET_STATUS.reconfirm[0].includes('新草稿未采用')
  && I.ASSET_STATUS.archived[0] === '已停用',
  '功能资产状态词未区分未采用草稿、已采用、已采用旧版且新草稿未采用、停用')
check(I.ASSET_FILTERS.find((item) => item.id === 'pending')?.label === '未采用的草稿'
  && I.ASSET_FILTERS.find((item) => item.id === 'confirmed')?.label === '已采用',
  '功能资产筛选仍用“待人工确认”这类催促拍板的话，未改成可选的“采用”')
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
  && editorHtml.includes('机械校验（每行 id｜要求）') && editorHtml.includes('不会自动替换已经采用的版本'),
  '功能资产编辑表单缺少修订/呈现/校验或版本保留说明')
const waiting = I.labProgress({
  origin: 'custom', acceptance_version: 1, status: 'needs_review',
  submissions: [{
    id: 's1', status: 'needs_review', render_exists: true, answer_exists: true,
    receipt: { status: 'needs_review', pending_review: 1, criteria: [{ id: 'R1', method: 'review', outcome: 'review' }] },
  }],
})
check(waiting.next.actor === 'you' && waiting.next.text.includes('复核') && waiting.next.text.includes('告诉会话里的 AI'),
  '有需人工判断的验收项时，没有明确且唯一地说清：复核本次结果，并把意见告诉会话里的 AI')
const listedWaiting = I.labProgress({
  origin: 'custom', acceptance_version: 1, status: 'needs_review', source_count: 2, submission_count: 1,
  last_submission: 's0001',
  last_receipt: { status: 'needs_review', pending_review: 2, warnings: 0 },
})
check(listedWaiting.next.actor === 'you' && listedWaiting.next.text.includes('这版有 2 条要你复核'),
  '列表摘要未使用回执的准确待复核条数，把多条待复核误写成 1 条')
const done = I.labProgress({
  origin: 'custom', acceptance_version: 1, status: 'accepted',
  submissions: [{
    id: 's2', status: 'accepted', render_exists: true, answer_exists: true,
    receipt: { status: 'accepted', passed: 2, pending_review: 0, criteria: [] },
  }],
})
check(done.next.actor === 'none' && done.next.text.includes('可下载交付件') && done.next.text.includes('不用你判断'),
  '机器验收已通过的任务仍把它摆成“该你动手”，造成额外的判断压力')
check(I.LAB_FILTERS.find((item) => item.id === 'mine')?.label === '待我复核',
  '任务列表的筛选没改成“待我复核”，仍与功能资产的判断混用词')
const clientSource = readFileSync(CLIENT, 'utf8')
check(!clientSource.includes('沉淀为经验') && !clientSource.includes('/lab/library')
  && !clientSource.includes('promote:') && !clientSource.includes('待人工确认') && !clientSource.includes('正式沉淀'),
  '前端仍残留旧的单条验收经验沉淀入口或“再判断一次才能采用”的文案')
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
