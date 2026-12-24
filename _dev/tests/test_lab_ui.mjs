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
