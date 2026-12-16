// -*- coding: utf-8 -*-
/**
 * 银行流水匹配的插件链路：双文件建任务 → 两份表各自认列 → 起跑 → 停在复核 →
 * 交一条「配候选1」→ 往下跑到导出。
 *
 * 钉的是 **JS 那层拼接**（不是 Python 的匹配算法）：`tasks.save` 收两份文件、
 * `ops.inspect` 分角色看两份表、`ops.startRaw` 拼出 `--input bank=…`、
 * 页面起跑时把任务里的 inputs 原样传下去。这层拼错了 Python 那边全对也没用：
 * 打出来的命令少一个参数，任务会以"缺少银行流水"失败。
 *
 *     node _dev/tests/test_bank_plugin.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createOps } from '../../dsh_plugin/journal-workbench/src/ops.js'
import { createTasks } from '../../dsh_plugin/journal-workbench/src/tasks.js'

const REPO = process.cwd()
const PYTHON = join(REPO, '.venv', 'Scripts', 'python.exe')
const work = mkdtempSync(join(tmpdir(), 'bank-plugin-'))
const jobs = join(work, 'jobs')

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

const journalCsv = join(work, '序时账.csv')
// 序时账要过工作区门槛（8 个必须字段：凭证号/日期/一级/明细/摘要/借/贷/制单人）
writeFileSync(journalCsv, '\ufeff凭证号,记账日期,摘要,一级科目,明细科目,借方金额,贷方金额,客商,制单人\n'
  + '记-0001,2025-01-03,收货款,银行存款,银行存款-建行0911,100000,0,甲,张三\n'
  + '记-0001,2025-01-03,收货款,应收账款,应收账款-甲,0,100000,,张三\n'
  + '记-0002,2025-01-20,付运费,银行存款,银行存款-建行0911,0,5000,丙物流,张三\n'
  + '记-0002,2025-01-20,付运费,销售费用,销售费用-运费,5000,0,,张三\n', 'utf8')

const bankCsv = join(work, '银行流水.csv')
writeFileSync(bankCsv, '\ufeff交易日期,交易方,收入金额,支出金额,摘要,流水号,账号\n'
  + '2025-01-03,甲,100000,0,货款,SN001,442501000056\n'
  + '2025-01-20,丁物流,0,4800,运费,SN002,442501000056\n', 'utf8')

const run = async () => {
  // ① 一个任务装两份文件：角色、副本、prepared 都要对
  const task = await tasks.save(null, {
    name: '银行流水测试',
    datasets: [
      { kind: 'ledger', files: [{ file: journalCsv }], mapping: {} },
      { kind: 'bank', files: [{ file: bankCsv }], mapping: {} },
    ],
  })
  const datasets = task.datasets || []
  check(datasets.length === 2, `工作区应登记两份资料：${JSON.stringify(datasets)}`)
  check(datasets[0]?.kind === 'ledger' && datasets[1]?.kind === 'bank',
    `资料类型/顺序不对：${JSON.stringify(datasets.map((item) => item.kind))}`)
  check(datasets[0]?.files?.[0]?.file && existsSync(datasets[0].files[0].file),
    '账的副本不存在')
  check(datasets[1]?.files?.[0]?.file && existsSync(datasets[1].files[0].file),
    '流水的副本不存在')
  check(task.prepared, `配账没跑成：${JSON.stringify(task.combo)}`)
  const inputsOf = (doc) => (doc.datasets || []).flatMap((item) => (item.files || []).map((file) => ({
    role: item.kind, file: file.file, options: file.options,
  })))
  const inputs = inputsOf(task)
  const mappingOf = (doc, kind) => ((doc.datasets || []).find((item) => item.kind === kind) || {}).mapping || {}

  // ①b 门槛是**服务端**也拦的：缺制单人的账建不出工作区（页面拦过一次，
  //    直连接口那一道也必须拦——不然会建出一份"所有功能都跑不动"的工作区）
  const weak = join(work, '缺字段账.csv')
  writeFileSync(weak, '\ufeff凭证号,记账日期,摘要,一级科目,明细科目,借方金额,贷方金额\n'
    + '记-0001,2025-01-03,收货款,银行存款,银行存款-建行0911,100000,0\n', 'utf8')
  let gateError = ''
  try {
    await tasks.save(null, {
      name: '缺字段',
      datasets: [{ kind: 'ledger', files: [{ file: weak }], mapping: {} }],
    })
  } catch (error) {
    gateError = error.message
  }
  check(gateError.includes('制单人'), `门槛没拦住缺字段的账：${gateError}`)
  const leftover = readdirSync(join(jobs, '.tasks')).filter((name) => {
    const meta = join(jobs, '.tasks', name, 'task.json')
    if (!existsSync(meta)) return false
    try {
      return JSON.parse(readFileSync(meta, 'utf8')).name === '缺字段'
    } catch {
      return false
    }
  })
  check(leftover.length === 0, '被门槛拒绝的工作区还留在列表里')

  // ①c 先建**空工作区**，再往里加资料（真机上的主流程：建完工作区才加流水）
  const empty = await tasks.save(null, { name: '空工作区' })
  check(empty.datasets?.length === 0, `空工作区不该带资料：${JSON.stringify(empty.datasets)}`)
  check(empty.kinds?.length === 0, '空工作区不该有资料类型')
  const added = await tasks.save(null, {
    id: empty.id,
    datasets: [{ kind: 'bank', files: [{ file: bankCsv }], mapping: {} }],
  })
  check(added.datasets?.length === 1 && added.datasets[0].kind === 'bank',
    `建好之后加不进资料：${JSON.stringify(added.kinds)}`)
  let dup = ''
  try {
    await tasks.save(null, {
      id: empty.id,
      datasets: [{ kind: 'bank', files: [{ file: bankCsv }], mapping: {} }],
    })
  } catch (error) {
    dup = error.message
  }
  check(dup.includes('已经有一份'), `同类型第二份没被拒绝：${dup}`)

  // ② 两份表各自认列：一份看借方/贷方，一份看收入/支出
  const inspected = await ops.inspect({ file: journalCsv, bank: bankCsv }, null)
  check(inspected.includes('银行存款') || inspected.includes('交易方'),
    `inspect 没给出两份表的识别结果：${inspected.slice(0, 200)}`)
  check(inspected.includes('交易日期'), 'inspect 漏了流水那份表')

  // ③ 先跑「银行流水合并」：核对只认合并出来的规范表，没上游会直接失败
  const merged = await ops.startRaw({
    feature: 'bank_merge',
    task: task.id,
    inputs,
    mapping: mappingOf(task, 'ledger'),
  }, null)
  check(Boolean(merged.job_id), `合并没建出任务：${JSON.stringify(merged)}`)
  const resumeJob = (jobId) => spawnSync(
    PYTHON, ['-X', 'utf8', 'journal.py', 'resume', jobId],
    { cwd: REPO, env: { ...process.env, JOURNAL_JOBS_DIR: jobs,
                        JOURNAL_BANK_LIB: join(work, 'bank_lib') }, encoding: 'utf8' })
  let proc = resumeJob(merged.job_id)
  check(proc.status === 0, `合并 resume 失败：${proc.stderr?.slice(-400)}`)
  const childStatePath = (runId, feature) => join(
    jobs, '.tasks', task.id, 'jobs', runId, 'features', feature, 'state.json')
  const mergedState = JSON.parse(readFileSync(childStatePath(merged.job_id, 'bank_merge'), 'utf8'))
  check(mergedState.status === 'done',
    `合并应跑完：${mergedState.status} ${mergedState.error || ''}`)

  // ④ 起跑核对（页面走的就是这条：任务里的 inputs 原样传下去，上游自动接上）
  const started = await ops.startRaw({
    feature: 'bank_match',
    task: task.id,
    inputs,
    mapping: mappingOf(task, 'ledger'),
    bank_mapping: mappingOf(task, 'bank'),
  }, null)
  check(Boolean(started.job_id), `没建出任务：${JSON.stringify(started)}`)
  check(runner.started.length === 2, '两次起跑都该交给后台执行')

  const state = JSON.parse(readFileSync(childStatePath(started.job_id, 'bank_match'), 'utf8'))
  check((state.input.files || []).length === 2,
    `state 里应有两份输入：${JSON.stringify(state.input)}`)
  check(String(state.options?.upstream || '').startsWith(merged.job_id),
    `核对没接上合并结果：${state.options?.upstream}`)

  // 后台执行在测试里同步跑：直接 resume 到第一个复核位
  const resume = () => spawnSync(PYTHON, ['-X', 'utf8', 'journal.py', 'resume', started.job_id], {
    cwd: REPO, env: { ...process.env, JOURNAL_JOBS_DIR: jobs,
                    JOURNAL_BANK_LIB: join(work, 'bank_lib') }, encoding: 'utf8',
  })
  proc = resume()
  check(proc.status === 0, `resume 失败：${proc.stderr?.slice(-400)}`)

  const reqPath = join(jobs, '.tasks', task.id, 'jobs', started.job_id,
    'features', 'bank_match', 'reviews', 'review_unmatched.request.json')
  check(existsSync(reqPath), '没停在 review_unmatched（没有待办文件）')
  if (!existsSync(reqPath)) return
  const request = JSON.parse(readFileSync(reqPath, 'utf8'))
  check(request.value_enum?.includes('配候选1'), `取值空间不对：${request.value_enum}`)
  check(request.items?.length === 1, `待办应只有 1 条（另一条流水没有候选）：${request.items?.length}`)
  const item = request.items?.[0] || {}
  check(String(item.key || '').startsWith('B'), `待办 key 应是 B<行号>：${item.key}`)
  check(String(item['候选1'] || '').includes('记-0002'),
    `候选应指向金额最接近的账上记录：${item['候选1']}`)

  // ④ 交一条指认，再跑一步 → 导出
  const receipt = await ops.submitRaw({
    job_id: started.job_id,
    stage: 'review_unmatched',
    decisions: [{ key: item.key, value: '配候选1', note: '金额差 200，同日运费' }],
  }, null)
  check(receipt.value?.accepted === 1, `结论没被采纳：${JSON.stringify(receipt.value)}`)
  proc = resume()
  check(proc.status === 0, `提交后 resume 失败：${proc.stderr?.slice(-400)}`)

  const finalState = JSON.parse(readFileSync(
    childStatePath(started.job_id, 'bank_match'), 'utf8'))
  check(finalState.status === 'done', `任务应跑完：${finalState.status} ${finalState.error || ''}`)
  const output = (finalState.stages?.export?.artifacts || {}).result
  check(output && existsSync(output), `没导出结果：${output}`)

  if (output && existsSync(output)) {
    // 导出里 AI 指认的那一行该在「核对结果」，另一条没有候选的流水在「未达账项」
    const read = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import json, pandas as pd
book = pd.ExcelFile(r'''${output}''')
out = {"sheets": book.sheet_names}
out["matched"] = json.loads(book.parse("核对结果").to_json(orient="records", force_ascii=False))
out["unmatched"] = json.loads(book.parse("未达账项").to_json(orient="records", force_ascii=False))
out["review"] = json.loads(book.parse("复核结论").to_json(orient="records", force_ascii=False))
print("RESULT", json.dumps(out, ensure_ascii=False))
`], { cwd: REPO, encoding: 'utf8' })
    const line = (read.stdout || '').split(/\r?\n/).reverse()
      .find((text) => text.startsWith('RESULT '))
    check(Boolean(line), `读不出导出：${read.stderr?.slice(-400)}`)
    if (line) {
      const doc = JSON.parse(line.slice('RESULT '.length))
      check(doc.sheets?.[0] === '核对结果', `sheet 顺序不对：${doc.sheets}`)
      const ai = (doc.matched || []).find((row) => row['匹配方式'] === 'AI指认')
      check(Boolean(ai), `导出里缺 AI 指认那一行：${JSON.stringify(doc.matched)}`)
      check(Number(ai?.差额) === 200, `差额应为 200：${ai?.差额}`)
      // 这一轮把唯一一条可配对的流水指认掉了：未达为空、复核结论里有一条
      check((doc.unmatched || []).length === 0,
        `这笔账指认完不该还有未达：${JSON.stringify(doc.unmatched)}`)
      const verdict = (doc.review || [])[0] || {}
      check(verdict['复核结论'] === '配候选1', `复核结论没落表：${JSON.stringify(doc.review)}`)
    }
  }
}

run().then(() => {
  if (failures.length) {
    console.error(`❌ ${failures.length} 项失败：`)
    for (const item of failures) console.error(`   - ${item}`)
    process.exit(1)
  }
  console.log('✅ 银行流水匹配的插件链路：双文件任务 / 分角色认列 / --input 拼接 / 复核与导出')
}).catch((error) => {
  console.error('❌ 测试异常：', error)
  process.exit(1)
})
