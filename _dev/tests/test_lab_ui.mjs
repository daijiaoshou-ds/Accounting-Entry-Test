/**
 * 实验区客户端离线渲染：入口、提示词约束、状态词不炸；详情交互走真实页面烟测。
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

check(html.includes('实验区 · Lab') && html.includes('只说你要什么') && html.includes('新建实验'),
  '实验区首页离线渲染缺少标题/入口')
check(html.includes('AI 自己看原件、自己定验收') && html.includes('程序生成的底稿') === false,
  '首页未说清 AI 分析、平台验收、程序渲染的边界')
check(!html.includes('jw-journal-only'), '实验区混入了正式工作区标记')
const prompt = I.buildLabPrompt({ id: 'lab_12345678', name: '测试', goal: '只确认三笔款。' })
check(prompt.includes('journal_lab_brief') && prompt.includes('journal_lab_acceptance') && prompt.includes('journal_lab_submit'),
  '提示词没有告诉 AI 过来加载/制定验收/交机器答案')
check(prompt.includes('不要自己制作最终 Excel') && prompt.includes('只确认三笔款。'), '提示词边界/目标丢失')
check(!/(用 Python|先清洗|先按金额|左右连接|固定映射)/.test(prompt), '提示词偷偷规定了方法')
for (const [key, label] of Object.entries(I.LAB_STATUS)) {
  check(renderToStaticMarkup(h(I.LabStatus, { status: key })).includes(label[0]), `LabStatus ${key} 未渲染`)
}
const outcomeLabels = Object.keys(I.LAB_OUTCOME)
check(outcomeLabels.includes('review') && outcomeLabels.includes('warning') && outcomeLabels.includes('missing'),
  '回执结果状态不全')

if (failures.length) {
  console.error(`❌ 实验区界面离线渲染 ${failures.length} 项失败：`)
  failures.forEach((item) => console.error(`   - ${item}`))
  process.exit(1)
}
console.log('✅ 实验区界面离线渲染：入口、三阶段边界、提示词不规定方法、回执状态词')
