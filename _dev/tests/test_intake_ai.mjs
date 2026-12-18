// -*- coding: utf-8 -*-
/**
 * AI 资料接入与可改配置（后端链路）：
 *
 *   - tasks.save：config_rev 0→1、config_history、成功后沉淀库；
 *   - tasks.configure：改 kind/mapping、config_rev+1、重算/清理 prepared、
 *     活跃运行拒绝、非法配置拒绝且 task.json 字节不变、成功后学库；
 *   - 起跑带 config_rev；scanJobs / tasks.list 的 run 行带 config_rev。
 *
 *     node _dev/tests/test_intake_ai.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { createOps } from '../../dsh_plugin/journal-workbench/src/ops.js'
import { createIntake } from '../../dsh_plugin/journal-workbench/src/intake.js'
import { createTasks } from '../../dsh_plugin/journal-workbench/src/tasks.js'
import { clearUploads, cleanupUpload, registerRoutes } from '../../dsh_plugin/journal-workbench/src/http.js'
import { createTools } from '../../dsh_plugin/journal-workbench/src/tools.js'

const REPO = process.cwd()
const PYTHON = join(REPO, '.venv', 'Scripts', 'python.exe')
const work = mkdtempSync(join(tmpdir(), 'intake-ai-'))
const jobs = join(work, 'jobs')
const libDir = join(work, 'intake_lib')
process.env.JOURNAL_INTAKE_LIB = libDir

const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }

const settings = {
  repoFor: async () => REPO,
  pythonFor: () => PYTHON,
  jobsFor: () => jobs,
  timeoutMs: 300_000,
  reviewLimit: 20,
}
const runner = {
  started: [],
  start(task) { this.started.push(task) },
  isRunning: () => false,
  snapshot: () => null,
}
const tasks = createTasks({ settings })
const ops = createOps(settings, runner, null, tasks)
const notifyCalls = []
let wakeResult = true
const notifyStub = {
  wakeTask: async (...args) => {
    notifyCalls.push(args)
    return wakeResult
  },
}
const intake = createIntake({ settings, notify: notifyStub, tasks })

const HEADER = [
  '凭证号', '制单日期', '一级科目', '明细科目', '摘要', '借方金额', '贷方金额',
  '经手人员', '复核人员', '交易日期', '银行账号', '收入金额', '支出金额',
]
const ROWS = [
  ['记-1', '2025-01-05', '银行存款', '银行存款-建行', '收款', 100, 0,
    '张三', '李四', '2025-01-05', '442501000056', 100, 0],
  ['记-2', '2025-01-06', '管理费用', '管理费用-办公费', '付款', 0, 100,
    '王五', '赵六', '2025-01-06', '442501000056', 0, 100],
  ['记-3', '2025-01-07', '银行存款', '银行存款-建行', '收款', 200, 0,
    '张三', '李四', '2025-01-07', '442501000056', 200, 0],
]
const HEADER_MAPPING = {
  voucher_id: '凭证号', date: '制单日期', subject_l1: '一级科目',
  subject_l2: '明细科目', summary: '摘要', debit: '借方金额',
  credit: '贷方金额', maker: '经手人员',
}

const book = join(work, '混排字段.xlsx')
const built = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import sys, pandas as pd
header = ${JSON.stringify(HEADER)}
rows = ${JSON.stringify(ROWS)}
with pd.ExcelWriter(sys.argv[1]) as w:
    pd.DataFrame([header] + rows).to_excel(w, sheet_name="明细", index=False, header=False)
`, book], { cwd: REPO, encoding: 'utf8' })
check(built.status === 0, `造测试文件失败：${built.stderr?.slice(-300)}`)

const libraryFile = () => join(libDir, 'library.json')
const readLibrary = () => {
  try { return JSON.parse(readFileSync(libraryFile(), 'utf8')) } catch { return {} }
}
const libraryEntries = (kind) => Object.values(readLibrary().signatures || {})
  .filter((item) => item.kind === kind)

const scan = await ops.scanRaw({ files: [{ path: book, name: '混排字段.xlsx' }] }, null)
const group = (scan.groups || [])[0] || {}
const groupSheets = () => (scan.sheets || [])
  .filter((item) => item.group_id === group.id || item.group === group.group)
  .map((item) => ({
    file: book, name: item.sheet, header_row: item.header_row,
    header_rows: item.header_rows, include: true, hidden: false,
    columns: item.columns,
  }))

const run = async () => {
  // ① 新工作区接入：config_rev 1 / config_history / 学库
  const task = await tasks.save(null, {
    name: 'AI 配置测试',
    groups: [{
      kind: 'ledger', signature: group.signature, columns: group.columns,
      mapping: HEADER_MAPPING, sheets: groupSheets(),
    }],
  })
  const folder = join(jobs, '.tasks', task.id)
  const meta = join(folder, 'task.json')
  const doc = JSON.parse(readFileSync(meta, 'utf8'))
  check(task.config_rev === 1 && doc.config_rev === 1,
    `新工作区 config_rev 该为 1：${task.config_rev}/${doc.config_rev}`)
  check(Array.isArray(doc.config_history) && doc.config_history.length === 1
    && doc.config_history[0].action === 'add' && doc.config_history[0].rev === 1
    && doc.config_history[0].by === 'manual',
  `config_history 不对：${JSON.stringify(doc.config_history)}`)
  check(doc.config_history[0].changed?.[0]?.group === doc.groups[0].id
    && doc.config_history[0].changed?.[0]?.fields?.includes('maker'),
  `history.changed 没记字段：${JSON.stringify(doc.config_history[0].changed)}`)
  check(!!doc.modified_at, '保存后没记 modified_at')
  check(task.datasets?.[0]?.kind === 'ledger', '保存后资料派生不对')

  const ledgerEntry = libraryEntries('ledger')[0] || {}
  check(ledgerEntry.kind === 'ledger' && ledgerEntry.source === 'manual'
    && ledgerEntry.mapping?.maker === '经手人员' && ledgerEntry.hits === 1,
  `保存成功后没学进库：${JSON.stringify(ledgerEntry)}`)
  const words = readLibrary().words?.ledger || {}
  check(Object.values(words).some((item) => item.column === '经手人员'
    && Number(item.votes?.maker) === 1),
  `改动字段的词票没记：${JSON.stringify(words)}`)
  check(!Object.values(words).some((item) => item.column === '交易日期'),
    `自动认对的列不该灌票：${JSON.stringify(words)}`)

  // 空工作区：创建即 config_rev 1；加资料后 +1
  const empty = await tasks.save(null, { name: '空工作区' })
  check(empty.config_rev === 1, `空工作区 config_rev 该为 1：${empty.config_rev}`)
  const emptyDoc = JSON.parse(readFileSync(join(jobs, '.tasks', empty.id, 'task.json'), 'utf8'))
  check(emptyDoc.config_history?.[0]?.action === 'add'
    && Array.isArray(emptyDoc.config_history[0].changed)
    && emptyDoc.config_history[0].changed.length === 0,
  `空工作区 history 不对：${JSON.stringify(emptyDoc.config_history)}`)

  // ② 改 mapping：config_rev+1、重算、学库
  const gid = doc.groups[0].id
  const beforePrepare = JSON.parse(readFileSync(join(folder, 'ledger', 'prepare.json'), 'utf8'))
  check(beforePrepare.mapping?.maker === '经手人员',
    `初始 prepare.json 映射不对：${JSON.stringify(beforePrepare.mapping)}`)
  const newMapping = { ...HEADER_MAPPING, maker: '复核人员' }
  const edited = await tasks.configure(null, {
    id: task.id, groups: [{ id: gid, kind: 'ledger', mapping: newMapping }],
  })
  const doc2 = JSON.parse(readFileSync(meta, 'utf8'))
  check(edited.config_rev === 2 && doc2.config_rev === 2,
    `改配置后 config_rev 该为 2：${edited.config_rev}/${doc2.config_rev}`)
  check(doc2.groups[0].mapping.maker === '复核人员', 'task.json 映射没改')
  check(doc2.config_history.length === 2
    && doc2.config_history[1].action === 'edit' && doc2.config_history[1].rev === 2
    && doc2.config_history[1].changed?.[0]?.fields?.includes('maker'),
  `改配置 history 不对：${JSON.stringify(doc2.config_history)}`)
  const afterPrepare = JSON.parse(readFileSync(join(folder, 'ledger', 'prepare.json'), 'utf8'))
  check(afterPrepare.mapping?.maker === '复核人员',
    `改配置后 prepared 没重算：${JSON.stringify(afterPrepare.mapping)}`)
  const ledgerAfter = libraryEntries('ledger')[0] || {}
  check(ledgerAfter.hits === 2 && ledgerAfter.mapping?.maker === '复核人员',
    `改配置成功后没覆盖学库：${JSON.stringify(ledgerAfter)}`)
  check(Object.values(readLibrary().words?.ledger || {})
    .some((item) => item.column === '复核人员' && Number(item.votes?.maker) === 1),
  `改配置后的词票没记：${JSON.stringify(readLibrary().words?.ledger || {})}`)

  // ③ 活跃运行：拒绝改配置
  const jobId = 'run_busy_1'
  const busyDir = join(folder, 'jobs', jobId)
  mkdirSync(busyDir, { recursive: true })
  writeFileSync(join(busyDir, 'state.json'), JSON.stringify({
    job_id: jobId, feature: 'cleaning', status: 'running',
    options: { task: task.id }, stages: {},
  }), 'utf8')
  const beforeBusy = readFileSync(meta, 'utf8')
  let busyError = ''
  try {
    await tasks.configure(null, {
      id: task.id, groups: [{ id: gid, kind: 'ledger', mapping: newMapping }],
    })
  } catch (error) { busyError = error.message }
  check(busyError.includes('运行'), `活跃运行时改配置该拒绝：${busyError}`)
  check(readFileSync(meta, 'utf8') === beforeBusy, '活跃运行拒绝后 task.json 被改了')
  rmSync(busyDir, { recursive: true, force: true })

  // ④ 非法配置：拒绝且 task.json / prepared 字节不变
  const beforeBad = readFileSync(meta, 'utf8')
  const beforeBadLen = readdirSync(join(folder, 'ledger')).length
  const expectReject = async (groups, phrase, label) => {
    let message = ''
    try {
      await tasks.configure(null, { id: task.id, groups })
    } catch (error) { message = error.message }
    check(message.includes(phrase), `${label} 拒绝文案不对：${message}`)
    check(readFileSync(meta, 'utf8') === beforeBad, `${label} 拒绝后 task.json 变了`)
    check(readdirSync(join(folder, 'ledger')).length === beforeBadLen,
      `${label} 拒绝后 ledger 目录变了`)
  }
  const noSummary = { ...newMapping }
  delete noSummary.summary
  await expectReject([{ id: gid, kind: 'ledger', mapping: noSummary }], '缺必须字段', '缺必须字段')
  await expectReject([{ id: gid, kind: 'ledger', mapping: { ...newMapping, summary: '并不存在' } }],
    '没有的列', '未知列')
  await expectReject([{ id: gid, kind: 'ignore', mapping: {} }], '忽略', 'ignore')
  await expectReject([{ id: gid, kind: 'bogus', mapping: newMapping }], '未知资料类型', '未知 kind')
  await expectReject([{ id: 'g_not_exist', kind: 'ledger', mapping: newMapping }],
    '不存在', '未知组 id')
  await expectReject([{ id: gid, kind: 'ledger', mapping: newMapping }, { id: gid, kind: 'ledger', mapping: newMapping }],
    '重复', '重复组 id')
  const beforeMissingGroup = readFileSync(meta, 'utf8')
  let missingGroupError = ''
  try {
    await tasks.configure(null, { id: task.id, groups: [] })
  } catch (error) { missingGroupError = error.message }
  check(missingGroupError.includes('没有要修改') || missingGroupError.includes('缺少组'),
    `空补丁该拒绝：${missingGroupError}`)
  check(readFileSync(meta, 'utf8') === beforeMissingGroup, '空补丁后 task.json 变了')

  // ⑤ 改 kind：ledger → bank（单组工作区）；清掉账派生缓存；学 bank 库
  const bankMap = await ops.mapRaw({ kind: 'bank', columns: group.columns }, null)
  check(bankMap.missing?.length === 0,
    `这些列应能映射出完整流水字段：${JSON.stringify(bankMap.missing)}`)
  const hintColumns = [
    '交易账户', '对方户名', '交易金额', '贷方发生额', '借方发生额', '记账日期',
    '交易方向', '用途', '摘要', '流水号', '凭证号', '记账凭证号', '账户明细编号-交易流水号',
  ]
  const plainMap = await ops.mapRaw({ kind: 'bank', columns: hintColumns }, null)
  const hintedMap = await ops.mapRaw({
    kind: 'bank', columns: hintColumns,
    column_stats: {
      rows: 5,
      nonblank: { 用途: 5, 摘要: 3, 流水号: 5, 凭证号: 0, 记账凭证号: 0, '账户明细编号-交易流水号': 5 },
    },
  }, null)
  check(plainMap.mapping?.summary === '摘要' && plainMap.mapping?.serial_no === '账户明细编号-交易流水号',
    `/map 无统计时摘要应保留列名优先项、流水号应优先真交易流水号：${JSON.stringify(plainMap.mapping)}`)
  check(hintedMap.mapping?.summary === '用途' && hintedMap.mapping?.serial_no === '账户明细编号-交易流水号',
    `/map 没把扫描非空计数转给建议规则：${JSON.stringify(hintedMap.mapping)}`)
  const asBank = await tasks.configure(null, {
    id: task.id,
    groups: [{ id: gid, kind: 'bank', mapping: bankMap.mapping }],
  })
  const doc3 = JSON.parse(readFileSync(meta, 'utf8'))
  check(asBank.config_rev === 3 && doc3.config_rev === 3, '改 kind 后 config_rev 不对')
  check(doc3.groups[0].kind === 'bank'
    && doc3.config_history.at(-1).changed?.[0]?.previous_kind === 'ledger'
    && doc3.config_history.at(-1).changed?.[0]?.kind === 'bank',
  `改 kind 的 history 不对：${JSON.stringify(doc3.config_history.at(-1))}`)
  check(!doc3.prepared?.ledger, `没有账组后 prepared.ledger 还在：${JSON.stringify(doc3.prepared)}`)
  check(!existsSync(join(folder, 'ledger')),
    `没有账组后 ledger 派生目录还在：${readdirSync(folder)}`)
  check(asBank.datasets?.[0]?.kind === 'bank', '改 kind 后派生资料不对')
  check(!readdirSync(folder).some((name) => name.startsWith('.ledger-backup-')),
    `备份目录没清掉：${readdirSync(folder)}`)
  const bankEntry = libraryEntries('bank')[0] || {}
  check(bankEntry.kind === 'bank' && bankEntry.mapping?.account === '银行账号'
    && bankEntry.hits === 1,
  `改 kind 后 bank 库不对：${JSON.stringify(bankEntry)}`)

  // ⑥ 起跑带 config_rev；scanJobs / list 的 run 行带 config_rev
  const bankDataset = (asBank.datasets || []).find((item) => item.kind === 'bank') || {}
  const inputs = (bankDataset.files || []).map((file) => ({
    role: 'bank', file: file.file, options: file.options,
  }))
  const started = await ops.startRaw({
    feature: 'bank_merge', task: task.id, inputs,
    bank_groups: bankDataset.groups || [],
  }, null)
  check(!!started.job_id, `起跑没拿到 job_id：${JSON.stringify(started)}`)
  const statePath = join(jobs, '.tasks', task.id, 'jobs', started.job_id,
    'features', 'bank_merge', 'state.json')
  const runState = JSON.parse(readFileSync(statePath, 'utf8'))
  check(Number(runState.options?.config_rev) === 3,
    `起跑没带当前 config_rev=3：${JSON.stringify(runState.options?.config_rev)}`)
  const listed = await tasks.list(null)
  const listedTask = (listed.tasks || []).find((item) => item.id === task.id) || {}
  check(listedTask.config_rev === 3, `tasks.list summary 没带 config_rev：${listedTask.config_rev}`)
  check(Number(listedTask.runs?.bank_merge?.config_rev) === 3,
    `run 行没带 config_rev：${JSON.stringify(listedTask.runs?.bank_merge)}`)

  // ⑦ 老工作区（task.json 没有 config_rev）：读时视为 0；改配置后变 1
  const legacyId = 'task_oldrev'
  const legacyFolder = join(jobs, '.tasks', legacyId)
  mkdirSync(legacyFolder, { recursive: true })
  writeFileSync(join(legacyFolder, 'task.json'), JSON.stringify({
    id: legacyId, name: '老配置工作区', created_at: new Date().toISOString(),
    files: [], sheets: [], groups: [], prepared: {},
  }), 'utf8')
  const listedOld = await tasks.list(null)
  const oldRow = (listedOld.tasks || []).find((item) => item.id === legacyId) || {}
  check(oldRow.config_rev === 0, `老工作区缺省 config_rev 应为 0：${oldRow.config_rev}`)
  const emptyDocPath = join(jobs, '.tasks', empty.id, 'task.json')
  const emptyDocBefore = JSON.parse(readFileSync(emptyDocPath, 'utf8'))
  check(emptyDocBefore.config_rev === 1, '前置：空工作区 config_rev 应为 1')
  // 老工作区没有组：configure 给出明确错误，不写盘
  let noGroupError = ''
  try {
    await tasks.configure(null, { id: legacyId, groups: [] })
  } catch (error) { noGroupError = error.message }
  check(noGroupError.includes('没有资料') || noGroupError.includes('没有字段配置'),
    `空老工作区 configure 报错不对：${noGroupError}`)

  // ── ⑧ AI 上传批次：open / upload / scan / brief / ask / submit ───────────
  const aiTask = await tasks.save(null, { name: 'AI 上传测试' })
  const aiFolder = join(jobs, '.tasks', aiTask.id)
  const opened = await intake.open(null, { task: aiTask.id })
  check(/^b_[a-z0-9]{8}$/.test(opened.batch), `batch 格式不对：${opened.batch}`)
  check(existsSync(join(opened.dir, '.intake.json')), 'open 没建草稿 .intake.json')
  let draft = await intake.state(null, { task: aiTask.id, batch: opened.batch })
  check(draft.status === 'uploaded' && Array.isArray(draft.files) && draft.files.length === 0
    && draft.dir === opened.dir,
    `open 草稿状态不对：${JSON.stringify(draft)}`)

  const uploadData = readFileSync(book)
  const up1 = intake.saveUpload(aiFolder, opened.batch, '混排字段.xlsx', uploadData)
  check(up1.ok && !up1.ignored && existsSync(up1.path)
    && up1.path.startsWith(join(aiFolder, 'uploads', opened.batch)),
  `批次上传路径不对：${JSON.stringify(up1)}`)
  let dupUpload = ''
  try {
    intake.saveUpload(aiFolder, opened.batch, '混排字段.xlsx', uploadData)
  } catch (error) { dupUpload = error.message }
  check(dupUpload.includes('同名'), `同名二次上传该拒绝：${dupUpload}`)
  for (const ignoredName of ['.DS_Store', '~$混排字段.xlsx', '说明.txt']) {
    const ignored = intake.saveUpload(aiFolder, opened.batch, ignoredName, uploadData)
    check(ignored.ok && ignored.ignored === true, `${ignoredName} 该被忽略：${JSON.stringify(ignored)}`)
  }
  draft = await intake.state(null, { task: aiTask.id, batch: opened.batch })
  check(draft.files.length === 1 && draft.files[0].name === '混排字段.xlsx',
    `草稿 files 不对：${JSON.stringify(draft.files)}`)

  draft = await intake.scan(null, { task: aiTask.id, batch: opened.batch })
  check(draft.status === 'scanned' && draft.scan?.groups?.length === 1,
    `scan 后状态/结果不对：${draft.status} ${JSON.stringify(draft.scan?.groups?.length)}`)
  const scanGroupId = draft.scan.groups[0].id
  const draftSheets = () => (draft.scan.sheets || [])
    .filter((item) => item.group_id === scanGroupId || item.group === draft.scan.groups[0].group)
    .map((item) => ({
      file: item.path, name: item.sheet, header_row: item.header_row,
      header_rows: item.header_rows, include: true, hidden: false, columns: item.columns,
    }))

  // brief
  const brief = await intake.brief(null, { task: aiTask.id, batch: opened.batch })
  check(brief.ok === true && brief.task === aiTask.id && brief.batch === opened.batch
    && brief.task_name === 'AI 上传测试' && brief.dir === opened.dir,
  `brief 头部元信息不对：${JSON.stringify({...brief, groups: undefined, kinds: undefined})}`)
  check(Array.isArray(brief.files) && brief.files[0]?.name === '混排字段.xlsx'
    && brief.files[0]?.path === up1.path,
  `brief files 不对：${JSON.stringify(brief.files)}`)
  check(brief.workspace?.kinds?.length === 0, `brief workspace.kinds 应为空：${brief.workspace}`)
  check(brief.kinds?.some((item) => item.id === 'ledger'
    && item.fields?.required?.includes('maker')), 'brief kinds 合同缺失')
  const bg = brief.groups?.[0] || {}
  check(bg.group_id === scanGroupId && bg.sheets?.length >= 1
    && bg.suggestions?.ledger?.mapping, `brief groups 内容不对：${JSON.stringify(bg).slice(0, 300)}`)
  check(Array.isArray(bg.history), 'brief group 缺 history')
  check(bg.samples?.length === 2, `brief group 样例不对：${JSON.stringify(bg.samples)}`)

  // ask：叫醒成功 / 失败回退可复制指令
  wakeResult = true
  const asked = await intake.ask(null, { task: aiTask.id, batch: opened.batch })
  check(asked.woke === true && asked.prompt === undefined, `ask 成功返回不对：${JSON.stringify(asked)}`)
  check(notifyCalls.length === 1, 'ask 没叫醒工作区会话')
  const promptText = notifyCalls[0]?.[2] || ''
  check(promptText.includes('AI 上传测试') && promptText.includes(opened.batch)
    && promptText.includes('journal_load(group="intake")')
    && promptText.includes('journal_intake_brief') && promptText.includes('journal_intake_rescan')
    && promptText.includes('journal_intake_submit')
    && promptText.includes('不要改工作区') && promptText.includes(opened.dir)
    && promptText.includes('加入工作区'),
  `ask prompt 缺关键信息：${promptText}`)
  check(promptText.includes('xl_*') && promptText.includes('dsh-excel-use')
    && promptText.includes('可选') && promptText.includes('跳过') && promptText.includes('不影响流程')
    && promptText.includes('批量盘点文件/工作簿/Sheet') && promptText.includes('xl 工具 + 自由发挥')
    && promptText.includes('不规定分工') && promptText.includes('Python 不是必需')
    && promptText.includes('openpyxl') && promptText.includes('journal_inspect')
    && promptText.includes('xl_load 只是加载入口') && promptText.includes('真正调用 xl_*')
    && promptText.includes('read_only') && promptText.includes('交叉核实')
    && promptText.includes('历史命中也要核对')
    && !promptText.includes('自己写 Python 批量盘点')
    && promptText.includes('不要为可修正的结构问题直接 ignore'),
  `ask prompt 没写清 xl 可选优先 + 自由发挥及重扫纠错：${promptText}`)
  draft = await intake.state(null, { task: aiTask.id, batch: opened.batch })
  check(draft.status === 'analyzing' && draft.asked_at, 'ask 后草稿状态不对')
  wakeResult = false
  const askedFail = await intake.ask(null, { task: aiTask.id, batch: opened.batch })
  check(askedFail.woke === false && typeof askedFail.prompt === 'string'
    && askedFail.prompt.includes('journal_intake_submit'),
  `ask 失败回退没带 prompt：${JSON.stringify(askedFail)}`)
  wakeResult = true

  // 工具注册：新工具在列表里，journal_submit 未被改动
  const tools = createTools(ops, intake)
  const toolNames = tools.map((tool) => tool.name)
  check(toolNames.includes('journal_intake_brief') && toolNames.includes('journal_intake_rescan')
    && toolNames.includes('journal_intake_submit'),
    `新工具没注册：${toolNames}`)
  check(toolNames.includes('journal_submit'), 'journal_submit 不该被拿掉')
  const libBeforeSubmit = existsSync(libraryFile()) ? readFileSync(libraryFile(), 'utf8') : ''
  const briefTool = tools.find((tool) => tool.name === 'journal_intake_brief')
  const rescanTool = tools.find((tool) => tool.name === 'journal_intake_rescan')
  const submitTool = tools.find((tool) => tool.name === 'journal_intake_submit')
  check(String(briefTool?.description || '').includes('xl_*')
    && String(briefTool?.description || '').includes('xl 工具 + 自由发挥')
    && String(briefTool?.description || '').includes('不规定分工')
    && String(briefTool?.description || '').includes('Python 不是必需')
    && String(briefTool?.description || '').includes('xl_load 只是加载入口')
    && String(briefTool?.description || '').includes('read_only')
    && String(briefTool?.description || '').includes('历史命中也要核对')
    && String(briefTool?.description || '').includes('journal_intake_rescan')
    && String(rescanTool?.description || '').includes('journal_intake_submit')
    && String(submitTool?.description || '').includes('journal_intake_rescan'),
  'intake 工具说明没把优先 xl/配合 openpyxl/结构不对先重扫讲清')

  // submit 校验失败：不写 proposal、不改库；返回逐组错误
  const submitRaw = async (groups) => {
    const text = await submitTool.execute({ task: aiTask.id, batch: opened.batch, groups }, { agent: null })
    return JSON.parse(text)
  }
  const rejections = []
  rejections.push(await submitRaw([]))
  check(rejections[0].ok === false
    && rejections[0].rejected.some((item) => item.code === 'missing_group'
      && item.group_id === scanGroupId),
  `缺组覆盖没拒绝：${JSON.stringify(rejections[0])}`)
  const noSummaryMap = { ...HEADER_MAPPING }
  delete noSummaryMap.summary
  rejections.push(await submitRaw([{ group_id: scanGroupId, kind: 'ledger', mapping: noSummaryMap }]))
  check(rejections[1].rejected.some((item) => item.code === 'missing_required'
    && item.field === 'summary' && Array.isArray(item.columns) && item.columns.length),
  `缺必须字段没带 columns：${JSON.stringify(rejections[1])}`)
  rejections.push(await submitRaw([{
    group_id: scanGroupId, kind: 'ledger', mapping: { ...HEADER_MAPPING, summary: '并不存在' },
  }]))
  check(rejections[2].rejected.some((item) => item.code === 'unknown_column'
    && item.message.includes('没有的列')),
  `未知列没拒绝：${JSON.stringify(rejections[2])}`)
  rejections.push(await submitRaw([{ group_id: scanGroupId, kind: 'bogus', mapping: HEADER_MAPPING }]))
  check(rejections[3].rejected.some((item) => item.code === 'unknown_kind'
    && Array.isArray(item.allowed_kinds) && item.allowed_kinds.includes('ignore')),
  `未知 kind 没带 allowed_kinds：${JSON.stringify(rejections[3])}`)
  rejections.push(await submitRaw([{ group_id: scanGroupId, kind: 'ignore', mapping: {} }]))
  check(rejections[4].rejected.some((item) => item.code === 'nothing_selected'),
    `全 ignore 没拒绝：${JSON.stringify(rejections[4])}`)
  rejections.push(await submitRaw([
    { group_id: scanGroupId, kind: 'ledger', mapping: HEADER_MAPPING },
    { group_id: scanGroupId, kind: 'ledger', mapping: HEADER_MAPPING },
  ]))
  check(rejections[5].rejected.some((item) => item.code === 'duplicate_group'),
    `重复 group_id 没拒绝：${JSON.stringify(rejections[5])}`)
  rejections.push(await submitRaw([{ group_id: scanGroupId, kind: 'ledger', mapping: { ...HEADER_MAPPING, bogus: '凭证号' } }]))
  check(rejections[6].rejected.some((item) => item.code === 'unknown_field'
    && item.field === 'bogus'),
  `未知字段 key 没拒绝：${JSON.stringify(rejections[6])}`)
  const libAfterReject = existsSync(libraryFile()) ? readFileSync(libraryFile(), 'utf8') : ''
  check(libAfterReject === libBeforeSubmit, '被驳回的提交不该写沉淀库')
  draft = await intake.state(null, { task: aiTask.id, batch: opened.batch })
  check(draft.status === 'analyzing' && draft.proposal === null
    && draft.last_errors.length > 0,
  `校验失败后草稿不该变 proposed：${JSON.stringify({status: draft.status, proposal: draft.proposal, last_errors: draft.last_errors?.length})}`)

  // 工具 brief 返回可解析 JSON
  const briefText = await briefTool.execute({ task: aiTask.id, batch: opened.batch }, { agent: null })
  const brief2 = JSON.parse(briefText)
  check(brief2.ok === true && brief2.groups?.[0]?.group_id === scanGroupId,
    'journal_intake_brief 工具返回不对')

  // 通过：写 proposal、status=proposed
  const accepted = await submitRaw([
    { group_id: scanGroupId, kind: 'ledger', mapping: HEADER_MAPPING, note: '8 列序时账' },
  ])
  check(accepted.ok === true && accepted.accepted === true
    && accepted.pending_confirmation === true
    && String(accepted.next || '').includes('加入工作区')
    && accepted.groups?.[0]?.kind === 'ledger' && Array.isArray(accepted.warnings),
  `submit 通过回执不对：${JSON.stringify(accepted)}`)
  draft = await intake.state(null, { task: aiTask.id, batch: opened.batch })
  check(draft.status === 'proposed' && draft.proposal?.groups?.length === 1
    && draft.proposal.groups[0].note === '8 列序时账'
    && draft.validation?.ok === true,
  `submit 后草稿不对：${JSON.stringify({status: draft.status, proposal: draft.proposal, validation: draft.validation})}`)
  const libAfterAccept = existsSync(libraryFile()) ? readFileSync(libraryFile(), 'utf8') : ''
  check(libAfterAccept === libBeforeSubmit, 'submit 通过只写草稿，不该写沉淀库')
  // 页面重开要靠 pending 找回 proposed 批次；state 要带目录供恢复时拼 prompt
  const pendingAfter = await intake.pending(null, { task: aiTask.id })
  const proposedPending = pendingAfter.find((item) => item.batch === opened.batch) || {}
  check(proposedPending.status === 'proposed' && proposedPending.dir === opened.dir
    && proposedPending.files?.[0] === '混排字段.xlsx',
  `pending 没带可恢复的 proposed 批次：${JSON.stringify(pendingAfter)}`)
  let resubmitError = ''
  try {
    await intake.submit(null, {
      task: aiTask.id, batch: opened.batch,
      groups: [{ group_id: scanGroupId, kind: 'ledger', mapping: HEADER_MAPPING }],
    })
  } catch (error) { resubmitError = error.message }
  check(resubmitError.includes('已经提交过') || resubmitError.includes('等待用户'),
    `proposed 后重复 submit 该拒绝：${resubmitError}`)

  // 页面「重新让 AI 配置」：重置 analyzing 并清 proposal；再交一次
  await intake.ask(null, { task: aiTask.id, batch: opened.batch })
  draft = await intake.state(null, { task: aiTask.id, batch: opened.batch })
  check(draft.status === 'analyzing' && draft.proposal === null,
    '重新 ask 没清掉 proposal')
  const accepted2 = await intake.submit(null, {
    task: aiTask.id, batch: opened.batch,
    groups: [{ group_id: scanGroupId, kind: 'ledger', mapping: HEADER_MAPPING, note: '确认' }],
  })
  check(accepted2.ok === true, `重新提交失败：${JSON.stringify(accepted2)}`)
  draft = await intake.state(null, { task: aiTask.id, batch: opened.batch })

  // 工作区已有同 kind：submit 拒绝（整批；不写 proposal）
  const takenTask = await tasks.save(null, {
    name: '已有账的工作区',
    groups: [{
      kind: 'ledger', signature: group.signature, columns: group.columns,
      mapping: HEADER_MAPPING, sheets: groupSheets(),
    }],
  })
  const takenOpen = await intake.open(null, { task: takenTask.id })
  intake.saveUpload(join(jobs, '.tasks', takenTask.id), takenOpen.batch, '混排字段.xlsx', uploadData)
  await intake.scan(null, { task: takenTask.id, batch: takenOpen.batch })
  const takenDraft = await intake.state(null, { task: takenTask.id, batch: takenOpen.batch })
  const takenBrief = await intake.brief(null, { task: takenTask.id, batch: takenOpen.batch })
  check((takenBrief.workspace?.kinds || []).includes('ledger'),
    `brief 没带工作区已有 kinds：${JSON.stringify(takenBrief.workspace)}`)
  const takenSubmit = await intake.submit(null, {
    task: takenTask.id, batch: takenOpen.batch,
    groups: [{ group_id: takenDraft.scan.groups[0].id, kind: 'ledger', mapping: HEADER_MAPPING }],
  })
  check(takenSubmit.ok === false
    && takenSubmit.rejected.some((item) => item.code === 'kind_exists'
      && item.message.includes('已经有一份')),
  `已有同 kind 的 submit 该拒绝：${JSON.stringify(takenSubmit)}`)
  await intake.cancel(null, { task: takenTask.id, batch: takenOpen.batch })
  check(!existsSync(join(jobs, '.tasks', takenTask.id, 'uploads', takenOpen.batch)),
    'cancel 没删批次目录')

  // 页面确认（tasks.save + 清理批次）：source=ai-confirmed；批次目录连同草稿删掉
  const aiGroups = draft.proposal.groups.map((item) => {
    const sg = draft.scan.groups.find((g) => String(g.id) === item.group_id)
    return {
      kind: item.kind, signature: sg.signature, columns: sg.columns,
      mapping: item.mapping, sheets: draftSheets(),
    }
  })
  const aiSaved = await tasks.save(null, {
    id: aiTask.id, groups: aiGroups, source: 'ai-confirmed',
  })
  const aiSavedDoc = JSON.parse(readFileSync(join(aiFolder, 'task.json'), 'utf8'))
  check(aiSaved.config_rev === 2 && aiSavedDoc.groups?.[0]?.kind === 'ledger',
    `AI 确认保存后 config_rev/资料不对：${aiSaved.config_rev} ${JSON.stringify(aiSavedDoc.groups)}`)
  check(aiSavedDoc.config_history?.at(-1)?.by === 'ai-confirmed',
    `AI 确认保存的 history.by 应为 ai-confirmed：${JSON.stringify(aiSavedDoc.config_history?.at(-1))}`)
  const aiLib = libraryEntries('ledger').find((item) => item.source === 'ai-confirmed') || {}
  check(aiLib.source === 'ai-confirmed' && aiLib.mapping?.maker === '经手人员',
    `AI 确认保存后库 source 不对：${JSON.stringify(aiLib)}`)
  // 保存成功后按 payload 的 sheet 路径清理批次目录（含草稿）
  const batchDir = join(aiFolder, 'uploads', opened.batch)
  for (const group0 of aiGroups) {
    for (const sheet of group0.sheets) await cleanupUpload(sheet.file, settings, null)
  }
  check(!existsSync(batchDir), '保存成功后批次目录（含草稿）没删')
  let goneError = ''
  try { await intake.state(null, { task: aiTask.id, batch: opened.batch }) } catch (error) { goneError = error.message }
  check(goneError.includes('不存在') || goneError.includes('已结束'),
    `批次删掉后 state 该报不存在：${goneError}`)

  // clearUploads 只清手动上传，不能误删 AI 批次
  const mixTask = await tasks.save(null, { name: '混合上传清理' })
  const mixFolder = join(jobs, '.tasks', mixTask.id)
  const manualDir = join(mixFolder, 'uploads', String(Date.now()))
  mkdirSync(manualDir, { recursive: true })
  writeFileSync(join(manualDir, 'manual.xlsx'), 'x', 'utf8')
  const aiBatch = await intake.open(null, { task: mixTask.id })
  const cleared = await clearUploads(settings, null, mixTask.id)
  check(cleared === 1, `clearUploads 只该清 1 个手动目录：${cleared}`)
  check(!existsSync(manualDir), 'clearUploads 没删手动上传目录')
  check(existsSync(join(aiBatch.dir, '.intake.json')), 'clearUploads 误删了 AI 批次目录')
  await intake.cancel(null, { task: mixTask.id, batch: aiBatch.batch })

  // ── ⑨ 改配置失败回滚：验证只看前 3 张表，prepare 读第 4 张失败 → 还原 task.json 与 ledger/ ──
  const fourBook = join(work, '四张同表头.xlsx')
  const builtFour = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import sys, pandas as pd
header = ${JSON.stringify(HEADER)}
rows = ${JSON.stringify(ROWS)}
with pd.ExcelWriter(sys.argv[1]) as w:
    for name in ("1月", "2月", "3月", "4月"):
        pd.DataFrame([header] + rows).to_excel(w, sheet_name=name, index=False, header=False)
`, fourBook], { cwd: REPO, encoding: 'utf8' })
  check(builtFour.status === 0, `造四表工作簿失败：${builtFour.stderr?.slice(-200)}`)
  const fourScan = await ops.scanRaw({ files: [{ path: fourBook, name: '四张同表头.xlsx' }] }, null)
  const fourGroup = (fourScan.groups || [])[0] || {}
  const fourSheets = (fourScan.sheets || [])
    .filter((item) => item.group_id === fourGroup.id || item.group === fourGroup.group)
    .map((item) => ({
      file: fourBook, name: item.sheet, header_row: item.header_row,
      header_rows: item.header_rows, include: true, hidden: false, columns: item.columns,
    }))
  const rbTask = await tasks.save(null, {
    name: '回滚测试',
    groups: [{
      kind: 'ledger', signature: fourGroup.signature, columns: fourGroup.columns,
      mapping: HEADER_MAPPING, sheets: fourSheets,
    }],
  })
  const rbFolder = join(jobs, '.tasks', rbTask.id)
  const rbMeta = join(rbFolder, 'task.json')
  const rbDoc = JSON.parse(readFileSync(rbMeta, 'utf8'))
  check(rbDoc.sheets?.length === 4, `四表工作区该存 4 张表：${rbDoc.sheets?.length}`)
  // 篡改第 4 张表的表头行（out of range）：验证只试读前 3 张，会放过；prepare 读全 4 张会炸
  const fourthId = rbDoc.groups[0].sheets.at(-1)
  const fourth = rbDoc.sheets.find((item) => item.id === fourthId)
  if (fourth) fourth.header_row = 99
  writeFileSync(rbMeta, JSON.stringify(rbDoc, null, 2), 'utf8')
  const rbBeforeText = readFileSync(rbMeta, 'utf8')
  const rbPreparePath = join(rbFolder, 'ledger', 'prepare.json')
  const rbBeforePrepare = readFileSync(rbPreparePath, 'utf8')
  let rollbackError = ''
  try {
    await tasks.configure(null, {
      id: rbTask.id,
      groups: [{ id: rbDoc.groups[0].id, kind: 'ledger', mapping: { ...HEADER_MAPPING, maker: '复核人员' } }],
    })
  } catch (error) { rollbackError = error.message }
  check(rollbackError.includes('这份账还不能用'),
    `prepare 失败时改配置该报错：${rollbackError}`)
  check(readFileSync(rbMeta, 'utf8') === rbBeforeText,
    'prepare 失败后 task.json 没回滚')
  check(readFileSync(rbPreparePath, 'utf8') === rbBeforePrepare,
    'prepare 失败后 ledger/ 派生目录没回滚')
  check(!readdirSync(rbFolder).some((name) => name.startsWith('.ledger-backup-')),
    `回滚后还留着备份目录：${readdirSync(rbFolder)}`)

  // ── ⑩ HTTP 路由烟测：/intake/*、/upload?batch=、/tasks/config ──
  let routeConfig = null
  const routeCtx = {
    get(name) {
      if (name === 'webServer') {
        return { register(config) { routeConfig = config; return () => {} } }
      }
      return undefined
    },
  }
  registerRoutes(routeCtx, {
    ops, settings, env: null, tasks, preview: null, intake,
  })
  check(!!routeConfig && typeof routeConfig.handler === 'function', '路由没注册到 webServer')
  const routeCall = async (route, { method = 'POST', body, query = '', raw, headers = {} } = {}) => {
    const data = raw !== undefined
      ? Buffer.from(raw)
      : (body !== undefined ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0))
    const req = Readable.from(data.length && method !== 'GET' && method !== 'HEAD' ? [data] : [])
    req.method = method
    req.url = `/plugin/journal${route}${query}`
    req.headers = { host: '127.0.0.1', ...headers }
    let resolveDone
    const done = new Promise((resolve) => { resolveDone = resolve })
    const res = {
      status: 0,
      headers: {},
      chunks: [],
      writeHead(status, responseHeaders) {
        this.status = status
        this.headers = responseHeaders || {}
      },
      end(chunk) {
        if (chunk) this.chunks.push(Buffer.from(chunk))
        resolveDone()
      },
    }
    await routeConfig.handler(req, res)
    await done
    const text = Buffer.concat(res.chunks).toString('utf8')
    let parsed = {}
    try { parsed = JSON.parse(text) } catch { /* raw response */ }
    return { status: res.status, data: parsed, text }
  }
  const httpTask = await tasks.save(null, { name: 'HTTP 路由测试' })
  const openedRoute = await routeCall('/intake/open', { body: { task: httpTask.id } })
  check(openedRoute.status === 200 && openedRoute.data.ok === true
    && /^b_[a-z0-9]{8}$/.test(openedRoute.data.batch || ''),
  `POST /intake/open 不对：${openedRoute.status} ${openedRoute.text.slice(0, 200)}`)
  const routeBatch = openedRoute.data.batch
  const uploadRoute = await routeCall('/upload', {
    query: `?name=${encodeURIComponent('混排字段.xlsx')}&task=${httpTask.id}&batch=${routeBatch}`,
    raw: uploadData, headers: { 'content-type': 'application/octet-stream' },
  })
  check(uploadRoute.status === 200 && uploadRoute.data.ok === true
    && existsSync(uploadRoute.data.path),
  `POST /upload?batch= 不对：${uploadRoute.status} ${uploadRoute.text.slice(0, 200)}`)
  const dupRoute = await routeCall('/upload', {
    query: `?name=${encodeURIComponent('混排字段.xlsx')}&task=${httpTask.id}&batch=${routeBatch}`,
    raw: uploadData, headers: { 'content-type': 'application/octet-stream' },
  })
  check(dupRoute.status === 400 && dupRoute.data.ok === false
    && String(dupRoute.data.error).includes('同名'),
  `HTTP 同名上传该 400：${dupRoute.status} ${dupRoute.text.slice(0, 200)}`)
  const scanRoute = await routeCall('/intake/scan', { body: { task: httpTask.id, batch: routeBatch } })
  check(scanRoute.status === 200 && scanRoute.data.state?.status === 'scanned'
    && scanRoute.data.state?.scan?.groups?.length === 1,
  `POST /intake/scan 不对：${scanRoute.status} ${scanRoute.text.slice(0, 200)}`)
  const stateRoute = await routeCall('/intake/state', {
    method: 'GET', query: `?task=${httpTask.id}&batch=${routeBatch}`,
  })
  check(stateRoute.status === 200 && stateRoute.data.state?.batch === routeBatch
    && typeof stateRoute.data.state?.dir === 'string' && stateRoute.data.state.dir.includes(routeBatch),
    `GET /intake/state 不对：${stateRoute.status}`)
  const pendingRoute = await routeCall('/intake/pending', {
    method: 'GET', query: `?task=${httpTask.id}`,
  })
  check(pendingRoute.status === 200
    && pendingRoute.data.pending?.some((item) => item.batch === routeBatch
      && typeof item.dir === 'string' && item.dir.includes(routeBatch)),
  `GET /intake/pending 不对：${pendingRoute.status}`)
  const askRoute = await routeCall('/intake/ask', {
    body: { task: httpTask.id, batch: routeBatch },
  })
  check(askRoute.status === 200 && askRoute.data.ok === true
    && askRoute.data.woke === true,
  `POST /intake/ask 不对：${askRoute.status} ${askRoute.text.slice(0, 200)}`)
  const cancelRoute = await routeCall('/intake/cancel', {
    body: { task: httpTask.id, batch: routeBatch },
  })
  check(cancelRoute.status === 200 && cancelRoute.data.cancelled === true,
    `POST /intake/cancel 不对：${cancelRoute.status}`)
  const goneRoute = await routeCall('/intake/state', {
    method: 'GET', query: `?task=${httpTask.id}&batch=${routeBatch}`,
  })
  check(goneRoute.status === 400 && goneRoute.data.ok === false,
    `批次删掉后 GET /intake/state 该 400：${goneRoute.status}`)

  // /tasks/config 路由：返回 {ok, task}
  const routeSave = await tasks.save(null, {
    name: 'HTTP 改配置',
    groups: [{
      kind: 'ledger', signature: group.signature, columns: group.columns,
      mapping: HEADER_MAPPING, sheets: groupSheets(),
    }],
  })
  const routeDoc = JSON.parse(readFileSync(join(jobs, '.tasks', routeSave.id, 'task.json'), 'utf8'))
  const configRoute = await routeCall('/tasks/config', {
    body: {
      id: routeSave.id,
      groups: [{
        id: routeDoc.groups[0].id, kind: 'ledger',
        mapping: { ...HEADER_MAPPING, maker: '复核人员' },
      }],
    },
  })
  check(configRoute.status === 200 && configRoute.data.ok === true
    && configRoute.data.task?.config_rev === 2,
  `POST /tasks/config 不对：${configRoute.status} ${configRoute.text.slice(0, 200)}`)

  // ── ⑪ 复杂导出：多个月同模板、标题区各有账号、符号与方向列混用 ─────────
  const complexBook = join(work, '多账户流水.xlsx')
  const complexHeader = [
    "交易类型[ Transaction Type ]", "付款人名称[ Payer's Name ]",
    "收款人名称[ Payee's Name ]", "交易日期[ Transaction Date ]",
    "交易金额[ Trade Amount ]", "交易后余额[ After-transaction balance ]",
    "摘要[ Reference ]", "交易流水号[ Transaction reference number ]",
    "交易货币[ Trade Currency ]",
  ]
  const complexRows = {
    '1851混合流水': ['744558071851', [
      ['来账', '客户甲', '测试公司', '2025-01-02', 100.0, 1100.0, '往来款', 'TX1', 'USD'],
      ['往账', '测试公司', '供应商乙', '2025-01-03', -30.0, 1070.0, '往来款', 'TX2', 'USD'],
    ]],
    '4714仅收入': ['757557934714', [
      ['来账', '客户丙', '测试公司', '2025-01-05', 10.0, 1010.0, '往来款', 'TX3', 'CNY'],
      ['来账', '客户丁', '测试公司', '2025-01-06', 20.0, 1030.0, '往来款', 'TX4', 'CNY'],
      ['来账', '客户戊', '测试公司', '2025-01-07', 30.0, 1060.0, '往来款', 'TX5', 'CNY'],
    ]],
    '9999空月份': ['9999000011112222', []],
  }
  const complexBuild = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import json, sys
from openpyxl import Workbook
header, rows = json.loads(sys.argv[1])
wb = Workbook()
wb.remove(wb.active)
for name, pair in rows.items():
    account, data = pair
    ws = wb.create_sheet(name)
    ws.append(["查询账号[ Inquirer account number ]", account])
    ws.append([None] * len(header))
    ws.append(header)
    for row in data:
        ws.append(row)
wb.save(sys.argv[2])
`, JSON.stringify([complexHeader, complexRows]), complexBook], { cwd: REPO, encoding: 'utf8' })
  check(complexBuild.status === 0, `造复杂流水夹具失败：${complexBuild.stderr?.slice(-300)}`)
  const complexTask = await tasks.save(null, { name: '复杂流水上传' })
  const complexFolder = join(jobs, '.tasks', complexTask.id)
  const complexOpen = await intake.open(null, { task: complexTask.id })
  const complexUp = intake.saveUpload(
    complexFolder, complexOpen.batch, '多账户流水.xlsx', readFileSync(complexBook))
  check(complexUp.ok && !complexUp.ignored, `复杂流水上传失败：${JSON.stringify(complexUp)}`)
  const complexScanned = await intake.scan(null, { task: complexTask.id, batch: complexOpen.batch })
  const complexGroup = complexScanned.scan?.groups?.[0] || {}
  check(complexScanned.scan?.groups?.length === 1 && complexGroup.count === 3
    && complexGroup.account_by_sheet === true
    && complexGroup.direction?.basis === 'column'
    && (complexScanned.scan?.sheets || []).every((item) => item.header_rows === 1),
  `JS 链路扫描没拿到逐表账号/混合方向/完整列：${JSON.stringify(complexGroup).slice(0, 500)}`)
  const complexPlan = await intake.brief(null, { task: complexTask.id, batch: complexOpen.batch })
  const complexHint = complexPlan.groups?.[0] || {}
  const complexSuggested = complexHint.suggestions?.bank?.mapping || {}
  check(complexHint.account?.by_sheet === true
    && complexHint.account?.values?.length === 3
    && complexSuggested.account === '账号(标题区)'
    && complexSuggested.counterparty === '对方名称(按方向)'
    && complexSuggested.income === '收入金额(折算)'
    && complexSuggested.dc_flag === '交易类型[ Transaction Type ]',
  `复杂流水 brief 建议不对：${JSON.stringify({ account: complexHint.account, mapping: complexSuggested })}`)
  const complexPass = await intake.submit(null, {
    task: complexTask.id,
    batch: complexOpen.batch,
    groups: [{
      group_id: complexHint.group_id,
      kind: 'bank',
      mapping: complexSuggested,
      note: '多账户按月各自取号，带负数月按符号、纯收入月按方向列',
    }],
  })
  check(complexPass.ok === true && complexPass.accepted === true
    && (complexPass.warnings || []).length === 0,
  `复杂流水建议方案未被接受：${JSON.stringify(complexPass).slice(0, 1000)}`)
  const complexDraft = await intake.state(null, { task: complexTask.id, batch: complexOpen.batch })
  check(complexDraft.status === 'proposed'
    && complexDraft.proposal?.groups?.[0]?.kind === 'bank',
  `复杂流水草稿状态不对：${complexDraft.status}`)
}

run().then(() => {
  if (failures.length) {
    console.error(`❌ ${failures.length} 项失败：`)
    for (const item of failures) console.error(`   - ${item}`)
    process.exit(1)
  }
  console.log('✅ AI 资料接入后端：config_rev / 改配置 / 过期版本 / 沉淀库 / 复杂导出多账户')
}).catch((error) => {
  console.error('❌ 测试异常：', error)
  process.exit(1)
})
