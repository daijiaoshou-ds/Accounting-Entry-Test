// -*- coding: utf-8 -*-
/**
 * 多文件 × 多 sheet 的插件链路：建任务时逐张确认 sheet → 起跑时摊成
 * `文件!sheet` 的 --bank-options → Python 按计划读。
 *
 * 钉的是这一层拼接：`tasks.save` 把逐张的读法存进输入的 options，
 * `ops.inspectRaw` 能按 sheet/表头行回读，`ops.startRaw` 把它们摊成
 * `{"建行.xlsx!1月": {"header_row": 3}, "建行.xlsx!销售明细": {"include": false}}`。
 * 拼错一个键，Python 那边会回到自动探测——页面勾掉的销售明细又被读进来。
 *
 *     node _dev/tests/test_bank_sheets.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createOps } from '../../dsh_plugin/journal-workbench/src/ops.js'
import { createTasks } from '../../dsh_plugin/journal-workbench/src/tasks.js'

const REPO = process.cwd()
const PYTHON = join(REPO, '.venv', 'Scripts', 'python.exe')
const work = mkdtempSync(join(tmpdir(), 'bank-sheets-'))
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
writeFileSync(journalCsv, '\ufeff凭证号,记账日期,摘要,一级科目,明细科目,借方金额,贷方金额,制单人\n'
  + '记-0001,2025-01-05,付货款,银行存款,银行存款-建行442501000056,0,1019.55,张三\n'
  + '记-0001,2025-01-05,付货款,原材料,原材料-钢材,1019.55,0,张三\n', 'utf8')

const ccb = join(work, '建行.xlsx')
const cmb = join(work, '招行.xlsx')
const built = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import sys, pandas as pd
ccb, cmb = sys.argv[1], sys.argv[2]
header = ["交易日期", "交易方名称", "借方金额", "贷方金额", "摘要", "流水号", "账号"]

def month(rows):
    return pd.DataFrame([
        ["中国建设银行账户交易明细"] + [None] * 6,
        ["账号：442501000056", "户名：某公司", "期间：2025-01"] + [None] * 4,
        [None] * 7,
        header,
    ] + rows)

with pd.ExcelWriter(ccb) as w:
    pd.DataFrame([["封面"], ["说明"]]).to_excel(w, sheet_name="封面", index=False, header=False)
    month([["2025-01-05", "甲", 1019.55, 0, "货款", "SN1", "442501000056"],
           ["2025-01-06", "乙", 0, 5000, "收款", "SN2", "442501000056"]]
          ).to_excel(w, sheet_name="1月", index=False, header=False)
    month([["2025-02-03", "丙", 800, 0, "收款", "SN3", "442501000056"]]
          ).to_excel(w, sheet_name="2月", index=False, header=False)
    pd.DataFrame([["交易日期", "客户名称", "商品名称", "数量", "单价", "金额"],
                  ["2025-01-05", "甲", "钢材", 10, 100, 1000]]
                 ).to_excel(w, sheet_name="销售明细", index=False, header=False)

pd.DataFrame({"账号": ["755918593110503"], "交易日": ["2025-01-07"],
              "交易方名称": ["丁"], "收入金额": [200], "支出金额": [0],
              "摘要": ["收"], "流水号": ["SN4"]}).to_excel(cmb, index=False, sheet_name="明细")
`, ccb, cmb], { cwd: REPO, encoding: 'utf8' })
check(built.status === 0, `造测试文件失败：${built.stderr?.slice(-400)}`)

const run = async () => {
  // ① 回读：指定 sheet + 表头行，拿到的是这张表的列
  const inspected = await ops.inspectRaw({
    file: ccb, kind: 'bank', sheet: '1月', header_row: 3,
  }, null)
  check(Array.isArray(inspected.sheets) && inspected.sheets.length === 4,
    `探针该看全 4 张表：${inspected.sheets?.map((s) => s.sheet)}`)
  check(inspected.sheet === '1月' && inspected.header_row === 3,
    `回读没落到指定表：${inspected.sheet}/${inspected.header_row}`)
  check((inspected.columns || []).includes('交易日期'), `列不对：${inspected.columns}`)
  const sales = (inspected.sheets || []).find((s) => s.sheet === '销售明细') || {}
  check(sales.include === false, `销售明细不该参与：${JSON.stringify(sales)}`)

  // ② 建任务：逐张确认的读法跟着输入存下来
  const task = await tasks.save(null, {
    name: '多表流水',
    datasets: [
      {
        kind: 'ledger',
        files: [{ file: journalCsv }],
        mapping: {},
      },
      {
        kind: 'bank',
        files: [
          {
            file: ccb,
            options: {
              sheets: {
                '1月': { header_row: 3 },
                '2月': { header_row: 3 },
                '封面': { include: false },
                '销售明细': { include: false },
              },
            },
          },
          {
            file: cmb,
            options: {
              sheets: {
                '明细': {
                  header_row: 0,
                  mapping: { tx_date: '交易日', account: '账号', counterparty: '交易方名称',
                             income: '收入金额', expense: '支出金额', summary: '摘要',
                             serial_no: '流水号' },
                },
              },
            },
          },
        ],
        mapping: {},
      },
    ],
  })
  const saved = (task.datasets || []).find((item) => item.kind === 'bank')
  check(saved?.files?.[0]?.options?.sheets?.['1月']?.header_row === 3,
    `逐张读法没存进工作区：${JSON.stringify(saved?.files?.[0]?.options)}`)

  // ③ 起跑：摊成 `文件!sheet` 的 --bank-options
  const inputs = (task.datasets || []).flatMap((item) => (item.files || []).map((file) => ({
    role: item.kind, file: file.file, options: file.options,
  })))
  const merged = await ops.startRaw({
    feature: 'bank_merge',
    task: task.id,
    inputs,
  }, null)
  const statePath = join(jobs, '.tasks', task.id, 'jobs', merged.job_id,
    'features', 'bank_merge', 'state.json')
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  const bankOptions = state.options?.bank_options || {}
  check(bankOptions['建行.xlsx!1月']?.header_row === 3,
    `1月 的表头行没传下去：${JSON.stringify(bankOptions)}`)
  check(bankOptions['建行.xlsx!销售明细']?.include === false,
    `勾掉的销售明细没传下去：${JSON.stringify(bankOptions)}`)
  check(!bankOptions['建行.xlsx'], '整份文件的键不该再出现（逐张传才对）')

  // ④ 跑完 → 只读参与的三张表
  const env = { ...process.env, JOURNAL_JOBS_DIR: jobs,
                JOURNAL_BANK_LIB: join(work, 'bank_lib') }
  const proc = spawnSync(PYTHON, ['-X', 'utf8', 'journal.py', 'resume', merged.job_id],
    { cwd: REPO, env, encoding: 'utf8' })
  check(proc.status === 0, `合并 resume 失败：${proc.stderr?.slice(-400)}`)

  const finalState = JSON.parse(readFileSync(statePath, 'utf8'))
  check(finalState.status === 'done', `合并该跑完：${finalState.status} ${finalState.error || ''}`)
  // 逐张都确认过 → 跑的时候照确认读，不再探一遍表头
  check(finalState.stages?.read?.facts?.plan?.source === 'workspace',
    `该按工作区确认的读法读：${JSON.stringify(finalState.stages?.read?.facts?.plan)}`)
  const out = finalState.stages?.export?.artifacts?.result
  check(out && existsSync(out), `没导出结果：${out}`)
  if (!out || !existsSync(out)) return

  const read = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import json, sys
import pandas as pd
book = pd.ExcelFile(sys.argv[1])
rows = json.loads(book.parse("流水").to_json(orient="records", force_ascii=False))
files = json.loads(book.parse("文件清单").to_json(orient="records", force_ascii=False))
accounts = json.loads(book.parse("账号清单").to_json(orient="records", force_ascii=False))
print("RESULT", json.dumps({"rows": len(rows), "sources": sorted({r["来源文件"] for r in rows}),
                            "files": len(files), "accounts": accounts}, ensure_ascii=False))
`, out], { cwd: REPO, encoding: 'utf8' })
  const line = (read.stdout || '').split(/\r?\n/).reverse()
    .find((text) => text.startsWith('RESULT '))
  check(Boolean(line), `读不出导出：${read.stderr?.slice(-400)}`)
  if (!line) return
  const doc = JSON.parse(line.slice('RESULT '.length))
  check(doc.rows === 4, `该读 3 张表共 4 行（销售明细不算）：${doc.rows}`)
  check(JSON.stringify(doc.sources) === JSON.stringify(
    ['建行.xlsx!1月', '建行.xlsx!2月', '招行.xlsx!明细']),
  `来源该细到 sheet：${JSON.stringify(doc.sources)}`)
  check(doc.files === 3, `文件清单该按表列 3 行：${doc.files}`)
  check(doc.accounts?.some((item) => String(item['账号']) === '442501000056'),
    `账号清单不对：${JSON.stringify(doc.accounts)}`)
}

run().then(() => {
  if (failures.length) {
    console.error(`❌ ${failures.length} 项失败：`)
    for (const item of failures) console.error(`   - ${item}`)
    process.exit(1)
  }
  console.log('✅ 多文件多 sheet：逐张确认 → bank-options → 按计划读')
}).catch((error) => {
  console.error('❌ 测试异常：', error)
  process.exit(1)
})
