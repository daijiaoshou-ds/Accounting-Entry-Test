// -*- coding: utf-8 -*-
/**
 * AI 上传的结构纠错逃生口：journal_intake_rescan。
 *
 * 为什么需要它：自动扫描不可能认识所有银行导出。AI 用 xl/openpyxl/journal
 * 核实出真正表头后，必须能通过受校验的工具把修正交回插件，而不是只能 ignore
 * 或绕过流程偷改草稿。钉住：
 *   - 只接受本批已扫描到的「文件名!sheet名」，只允许 header_row(0基)/header_rows；
 *   - 坏的修改被拒时不改动原 scan；
 *   - 重扫更新草稿、保留 analyzing 状态、返回新 brief（新 group_id/columns）；
 *   - 用新列名提交被真实 tasks.validateIntake 接受，提案保留 scan_overrides 审计；
 *   - 确认保存后正式读表用的是修正后的 header_row/columns；
 *   - {} 可恢复自动识别；提交后再改会被拒；提示词里的工具优先级不是硬门槛。
 *
 *     node _dev/tests/test_intake_rescan.mjs
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createIntake } from '../../dsh_plugin/journal-workbench/src/intake.js'
import { createTasks } from '../../dsh_plugin/journal-workbench/src/tasks.js'
import { createTools } from '../../dsh_plugin/journal-workbench/src/tools.js'

const REPO = process.cwd()
const PYTHON = join(REPO, '.venv', 'Scripts', 'python.exe')
const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

const work = mkdtempSync(join(tmpdir(), 'intake-rescan-'))
const jobs = join(work, 'jobs')
process.env.JOURNAL_INTAKE_LIB = join(work, 'library')

const settings = {
  repoFor: async () => REPO,
  pythonFor: () => PYTHON,
  jobsFor: () => jobs,
  timeoutMs: 300_000,
  reviewLimit: 20,
}
const tasks = createTasks({ settings })
const prompts = []
const intake = createIntake({
  settings,
  tasks,
  notify: {
    wakeTask: async (...args) => {
      prompts.push(args)
      return true
    },
  },
})

const run = async () => {
  const book = join(work, '陌生表头.xlsx')
  const sheet = '数据'
  const rows = [
    ['某银行明细导出'],
    ['D1', 'OUT', 'IN', 'ACCT', 'CP', 'MEMO'],
    ['2025-01-02', 0, 100, '6222000011112222', '客户甲', '收款'],
    ['2025-01-03', 30.5, 0, '6222000011112222', '供应商乙', '付款'],
  ]
  const built = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import json, sys
from openpyxl import Workbook
wb = Workbook()
ws = wb.active
ws.title = ${JSON.stringify(sheet)}
for row in json.loads(sys.argv[1]):
    ws.append(row)
wb.save(sys.argv[2])
`, JSON.stringify(rows), book], { cwd: REPO, encoding: 'utf8' })
  check(built.status === 0, `造陌生列名工作簿失败：${built.stderr?.slice(-300)}`)

  const task = await tasks.save(null, { name: 'AI 重扫测试' })
  const folder = join(jobs, '.tasks', task.id)
  const opened = await intake.open(null, { task: task.id })
  const uploaded = intake.saveUpload(folder, opened.batch, '陌生表头.xlsx', readFileSync(book))
  check(uploaded.ok && !uploaded.ignored, `上传副本失败：${JSON.stringify(uploaded)}`)

  // 初始自动扫描：完全不认识这几个自定义列名，只拿到标题一格
  let draft = await intake.scan(null, { task: task.id, batch: opened.batch })
  const initial = draft.scan?.groups?.[0] || {}
  check(draft.status === 'scanned'
    && same(draft.scan_overrides, {})
    && draft.scan.sheets?.[0]?.header_row === 0
    && draft.scan.sheets?.[0]?.confident === false
    && same(initial.columns, ['某银行明细导出']),
  `初始自动扫描夹具应只看到标题一格：${JSON.stringify({ overrides: draft.scan_overrides, groups: draft.scan?.groups?.[0]?.columns, sheet: draft.scan?.sheets?.[0] })}`)
  const initialId = String(initial.id || '')
  const initialScanJson = JSON.stringify(draft.scan)
  const key = `陌生表头.xlsx!${sheet}`

  // 坏的修改：键不在本批、字段越权、0基/整数不合、只给层数 → 明确拒绝且不改 scan
  const badCases = [
    [{ '别的文件.xlsx!数据': { header_row: 1 } }, '不是这批扫描到的表'],
    [{ [key]: { header_row: 1, include: false } }, '不支持字段 include'],
    [{ [key]: { header_row: -1 } }, 'header_row 必须是 ≥0 的整数'],
    [{ [key]: { header_row: 1.5 } }, 'header_row 必须是 ≥0 的整数'],
    [{ [key]: { header_row: null } }, 'header_row 必须是 ≥0 的整数'],
    [{ [key]: { header_row: 1, header_rows: 0 } }, 'header_rows 必须是 1~10 的整数'],
    [{ [key]: { header_row: 1, header_rows: 11 } }, 'header_rows 必须是 1~10 的整数'],
    [{ [key]: { header_rows: 2 } }, '必须给 header_row'],
    [['not-an-object'], 'overrides 必须是对象'],
    [[], 'overrides 必须是对象'],
  ]
  for (const [bad, fragment] of badCases) {
    let message = ''
    try {
      await intake.rescan(null, { task: task.id, batch: opened.batch, overrides: bad })
    } catch (error) { message = String(error?.message || error) }
    check(message.includes(fragment), `坏 overrides 没被明确拒绝：${JSON.stringify(bad)} → ${message}`)
  }
  draft = await intake.state(null, { task: task.id, batch: opened.batch })
  check(JSON.stringify(draft.scan) === initialScanJson
    && same(draft.scan_overrides, {}) && draft.status === 'scanned',
  '被拒绝的重扫不该改动草稿里的 scan/状态')

  // 模拟 AI 正在分析时核实原表：只有表头行识别错了
  await intake.ask(null, { task: task.id, batch: opened.batch })
  draft = await intake.state(null, { task: task.id, batch: opened.batch })
  check(draft.status === 'analyzing', `ask 后应为 analyzing：${draft.status}`)
  const prompt = prompts[0]?.[2] || ''
  check(prompt.includes('journal_intake_rescan')
    && prompt.includes('xl_*') && prompt.includes('dsh-excel-use')
    && prompt.includes('可选') && prompt.includes('跳过') && prompt.includes('不影响流程')
    && prompt.includes('批量盘点文件/工作簿/Sheet') && prompt.includes('xl 工具 + 自由发挥')
    && prompt.includes('不要人为限定') && prompt.includes('不规定分工')
    && prompt.includes('Python 不是必需') && prompt.includes('不规定它专门负责')
    && prompt.includes('openpyxl') && prompt.includes('journal_inspect')
    && prompt.includes('xl_load 只是加载入口') && prompt.includes('真正调用 xl_*')
    && prompt.includes('read_only') && prompt.includes('交叉核实')
    && prompt.includes('历史命中也要核对')
    && prompt.includes('不要为可修正的结构问题直接 ignore'),
  `AI 提示词没写清 xl 可选优先 + 自由发挥与结构纠错：${prompt}`)
  check(!prompt.includes('xl 看单个工作簿') && !prompt.includes('自己写 Python 批量盘点')
    && !prompt.includes('openpyxl/pandas 批量盘点') && !prompt.includes('不要当成硬门槛'),
  `AI 提示词还在人为规定 xl/Python 分工：${prompt}`)

  const tools = createTools({}, intake)
  const rescanTool = tools.find((tool) => tool.name === 'journal_intake_rescan')
  const submitTool = tools.find((tool) => tool.name === 'journal_intake_submit')
  check(!!rescanTool && Array.isArray(rescanTool.parameters?.required)
    && rescanTool.parameters.required.includes('overrides')
    && rescanTool.parameters.properties.overrides.additionalProperties?.properties?.header_row?.minimum === 0
    && rescanTool.description.includes('journal_intake_submit')
    && rescanTool.description.includes('0 基'),
  `journal_intake_rescan 的工具 schema/说明不对：${JSON.stringify(rescanTool?.parameters)}`)

  const badWrapped = await rescanTool.execute({
    task: task.id, batch: opened.batch, overrides: { '不存在!表': { header_row: 0 } },
  }, { agent: null })
  check(badWrapped.startsWith('失败：') && badWrapped.includes('不是这批扫描到的表'),
    `工具包装失败文本不对：${badWrapped}`)

  // 通过工具按真实表头重扫：只接受 header_row/header_rows 并规范化默认层数=1
  const rescanText = await rescanTool.execute({
    task: task.id,
    batch: opened.batch,
    overrides: { [key]: { header_row: 1 } },
  }, { agent: null })
  let rescanned = {}
  try { rescanned = JSON.parse(rescanText) } catch { /* 下面报错 */ }
  const fixedGroup = rescanned.groups?.[0] || {}
  check(rescanned.ok === true && rescanned.rescanned === true
    && same(rescanned.scan_overrides, { [key]: { header_row: 1, header_rows: 1 } }),
  `重扫回执不对：${rescanText.slice(0, 500)}`)
  check(rescanned.groups?.length === 1
    && same(fixedGroup.columns, ['D1', 'OUT', 'IN', 'ACCT', 'CP', 'MEMO'])
    && fixedGroup.group_id !== initialId
    && fixedGroup.sheets?.[0]?.header_row === 1
    && fixedGroup.sheets?.[0]?.header_rows === 1
    && fixedGroup.sheets?.[0]?.confident === true,
  `重扫后的 brief 没变成真实表头：${JSON.stringify({ groups: rescanned.groups?.map((g) => ({ id: g.group_id, columns: g.columns, sheets: g.sheets })) })}`)
  draft = await intake.state(null, { task: task.id, batch: opened.batch })
  check(draft.status === 'analyzing'
    && same(draft.scan_overrides, { [key]: { header_row: 1, header_rows: 1 } })
    && draft.proposal === null
    && same(draft.scan.groups?.[0]?.columns, ['D1', 'OUT', 'IN', 'ACCT', 'CP', 'MEMO']),
  `重扫没写进草稿或破坏了 analyzing：${JSON.stringify({ status: draft.status, overrides: draft.scan_overrides })}`)
  const againBrief = await intake.brief(null, { task: task.id, batch: opened.batch })
  check(againBrief.groups?.[0]?.group_id === fixedGroup.group_id
    && same(againBrief.groups?.[0]?.columns, fixedGroup.columns)
    && againBrief.groups?.[0]?.sheets?.[0]?.header_row === 1,
  '重扫后的 brief 没沿用修正后的 scan')

  // {} 恢复自动识别（可来回试，不锁死）；再改回来用于后续提交
  const cleared = await intake.rescan(null, { task: task.id, batch: opened.batch, overrides: {} })
  check(cleared.rescanned === true && same(cleared.scan_overrides, {})
    && same(cleared.groups?.[0]?.columns, ['某银行明细导出'])
    && cleared.groups?.[0]?.group_id === initialId,
  `overrides={} 没恢复自动扫描：${JSON.stringify({ overrides: cleared.scan_overrides, cols: cleared.groups?.[0]?.columns })}`)
  draft = await intake.state(null, { task: task.id, batch: opened.batch })
  check(draft.status === 'analyzing' && same(draft.scan_overrides, {}),
    `清空 overrides 后草稿不对：${JSON.stringify({ status: draft.status, overrides: draft.scan_overrides })}`)
  rescanned = JSON.parse(await rescanTool.execute({
    task: task.id, batch: opened.batch, overrides: { [key]: { header_row: 1, header_rows: '1' } },
  }, { agent: null }))
  const finalGroup = rescanned.groups?.[0] || {}
  check(rescanned.ok === true && rescanned.rescanned === true
    && same(finalGroup.columns, ['D1', 'OUT', 'IN', 'ACCT', 'CP', 'MEMO']),
  `二次修正重扫不对：${JSON.stringify(rescanned).slice(0, 400)}`)

  // AI 按新 brief 的组 id / 列名配自定义字段；真实校验 + 正式保存都必须接受
  const mapping = {
    tx_date: 'D1', expense: 'OUT', income: 'IN', account: 'ACCT',
    counterparty: 'CP', summary: 'MEMO',
  }
  const submitted = JSON.parse(await submitTool.execute({
    task: task.id,
    batch: opened.batch,
    groups: [{ group_id: finalGroup.group_id, kind: 'bank', mapping, note: '按原表表头重扫后配置' }],
  }, { agent: null }))
  check(submitted.ok === true && submitted.accepted === true
    && (submitted.warnings || []).length === 0
    && same(submitted.scan_overrides, { [key]: { header_row: 1, header_rows: 1 } }),
  `按重扫结果提交没通过：${JSON.stringify(submitted).slice(0, 1200)}`)
  draft = await intake.state(null, { task: task.id, batch: opened.batch })
  check(draft.status === 'proposed'
    && same(draft.proposal?.scan_overrides, { [key]: { header_row: 1, header_rows: 1 } })
    && draft.proposal?.groups?.[0]?.group_id === finalGroup.group_id
    && same(draft.proposal?.groups?.[0]?.mapping, mapping),
  `proposal 没保留重扫修正/最终映射：${JSON.stringify(draft.proposal)}`)

  let proposedError = ''
  try {
    await intake.rescan(null, { task: task.id, batch: opened.batch, overrides: {} })
  } catch (error) { proposedError = String(error?.message || error) }
  check(proposedError.includes('已经提交过方案') && proposedError.includes('不能再重扫'),
    `proposed 后重扫该拒绝：${proposedError}`)

  // 页面确认：tasks.save 使用修正后的真实表头和 columns 正式读表
  const savedSheets = (draft.scan.sheets || [])
    .filter((item) => item.group_id === finalGroup.group_id || item.group === finalGroup.group)
    .map((item) => ({
      file: item.path, name: item.sheet, header_row: item.header_row,
      header_rows: item.header_rows, include: true, hidden: false, columns: item.columns,
    }))
  const saved = await tasks.save(null, {
    id: task.id,
    groups: [{
      kind: 'bank', signature: finalGroup.signature, columns: finalGroup.columns,
      mapping, sheets: savedSheets,
    }],
    source: 'ai-confirmed',
  })
  const doc = JSON.parse(readFileSync(join(folder, 'task.json'), 'utf8'))
  const savedGroup = doc.groups?.[0] || {}
  const savedSheet = (doc.sheets || []).find((item) => item.id === savedGroup.sheets?.[0]) || {}
  check(saved.datasets?.some((item) => item.kind === 'bank')
    && savedGroup.kind === 'bank'
    && savedSheet.header_row === 1 && savedSheet.header_rows === 1
    && same(savedSheet.columns, ['D1', 'OUT', 'IN', 'ACCT', 'CP', 'MEMO'])
    && same(savedGroup.mapping, mapping),
  `确认保存没用修正后的扫描/映射：${JSON.stringify({ group: savedGroup, sheet: savedSheet })}`)
  check(readFileSync(join(folder, 'task.json'), 'utf8').includes('"header_row": 1'),
    '落盘的 task.json 没记修正后的 header_row')
}

try {
  await run()
} catch (error) {
  failures.push(`测试异常：${error?.stack || error}`)
} finally {
  try { rmSync(work, { recursive: true, force: true }) } catch { /* 临时目录 */ }
}

if (failures.length) {
  console.error(`❌ AI 上传重扫纠错 ${failures.length} 项失败：`)
  for (const item of failures) console.error(`   - ${item}`)
  process.exit(1)
}
console.log('✅ AI 上传重扫纠错：受限 overrides / 新 brief / 正式校验与保存 / 可清空恢复 / submitted 后拒绝')
