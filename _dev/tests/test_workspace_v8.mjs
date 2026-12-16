// -*- coding: utf-8 -*-
/**
 * 资料接入 v8 · P1：scan → 分组选类型/映射 → 新存储形状 → 派生 datasets → 起跑。
 *
 * 钉的是这条链：
 *   - 一份文件里同时有账（两个月）、流水、说明页：scan 分出三组，只把前两组存下来；
 *   - 存储是 files / sheets / groups，不再落 datasets；datasets 是派生视图；
 *   - 账用 prepare.json 把两个月拼成一份；银行流水按派生的字段组
 *     （组映射 + 每张表）成 plan，不再摊 `bank_options`；
 *   - 已有类型再加 → 整批拒绝，task.json 一个字节都不动；门槛缺字段 → 新工作区不落地。
 *
 *     node _dev/tests/test_workspace_v8.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createOps } from '../../dsh_plugin/journal-workbench/src/ops.js'
import { createTasks } from '../../dsh_plugin/journal-workbench/src/tasks.js'

const REPO = process.cwd()
const PYTHON = join(REPO, '.venv', 'Scripts', 'python.exe')
const work = mkdtempSync(join(tmpdir(), 'workspace-v8-'))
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

const LEDGER_HEADER = ['凭证号', '制单日期', '一级科目', '明细科目', '摘要',
  '借方金额', '贷方金额', '制单人']
const LEDGER_MAPPING = {
  voucher_id: '凭证号', date: '制单日期', subject_l1: '一级科目',
  subject_l2: '明细科目', summary: '摘要', debit: '借方金额',
  credit: '贷方金额', maker: '制单人',
}
const BANK_HEADER = ['交易日期', '交易方名称', '借方金额', '贷方金额', '摘要',
  '流水号', '账号']
const BANK_MAPPING = {
  tx_date: '交易日期', counterparty: '交易方名称', income: '贷方金额',
  expense: '借方金额', summary: '摘要', serial_no: '流水号', account: '账号',
}

const build = join(work, '混排.xlsx')
const built = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import sys
import pandas as pd
book = sys.argv[1]
ledger_head = ${JSON.stringify(LEDGER_HEADER)}
bank_head = ${JSON.stringify(BANK_HEADER)}

def ledger(rows, month):
    return [["某某公司序时账"], [f"期间：2025-{month:02d}"], [None] * 8, ledger_head] + rows

jan = [["记-1", "2025-01-05", "银行存款", "银行存款-建行", "收款", 100, 0, "张三"],
       ["记-1", "2025-01-05", "管理费用", "管理费用-办公费", "付款", 0, 100, "张三"]]
feb = [["记-2", "2025-02-05", "银行存款", "银行存款-建行", "收款", 200, 0, "李四"],
       ["记-2", "2025-02-05", "原材料", "原材料-钢材", "付款", 0, 200, "李四"]]
bank = [["中国建设银行账户交易明细"] + [None] * 6,
        ["账号：442501000056", "户名：某公司", "期间：2025-01"] + [None] * 4,
        [None] * 7,
        bank_head,
        ["2025-01-05", "甲", 100, 0, "货款", "S1", "442501000056"],
        ["2025-01-06", "乙", 0, 200, "收款", "S2", "442501000056"]]

with pd.ExcelWriter(book) as w:
    pd.DataFrame(ledger(jan, 1)).to_excel(w, sheet_name="1月", index=False, header=False)
    pd.DataFrame(ledger(feb, 2)).to_excel(w, sheet_name="2月", index=False, header=False)
    pd.DataFrame(bank).to_excel(w, sheet_name="流水", index=False, header=False)
    pd.DataFrame([["本文件说明"], ["含序时账和银行流水"]]).to_excel(
        w, sheet_name="说明", index=False, header=False)
`, build], { cwd: REPO, encoding: 'utf8' })
check(built.status === 0, `造测试文件失败：${built.stderr?.slice(-400)}`)

const scanOf = (scan) => Object.fromEntries((scan.sheets || []).map((item) => [item.sheet, item]))
const groupOf = (scan, word) => (scan.groups || []).find((group) => group.columns.includes(word))
const sheetsOfGroup = (scan, group) => (scan.sheets || []).filter((item) => item.group === group.group)

const run = async () => {
  // ① 扫全部 Sheet：账两个月一组、流水一组、说明一组
  const scan = await ops.scanRaw({ files: [{ path: build, name: '混排.xlsx' }] }, null)
  check(scan.groups?.length === 3, `该扫出 3 组：${JSON.stringify(scan.groups?.map((g) => g.columns))}`)
  const ledgerGroup = groupOf(scan, '凭证号')
  const bankGroup = groupOf(scan, '交易日期')
  const noteGroup = groupOf(scan, '本文件说明')
  check(ledgerGroup && ledgerGroup.count === 2, '账的两个月该并成一组')
  check(bankGroup && bankGroup.count === 1, '流水该单独一组')
  check(noteGroup && noteGroup.count === 1, '说明页该单独一组')
  const bySheet = scanOf(scan)
  check(bySheet['1月']?.header_row === 3 && bySheet['2月']?.header_row === 3,
    `账的表头行不对：${bySheet['1月']?.header_row}/${bySheet['2月']?.header_row}`)
  check(bySheet['流水']?.header_row === 3,
    `流水的表头行不对：${bySheet['流水']?.header_row}`)

  // 改表头行 = 带覆盖重扫：不重新选类型，也不读整张表
  const rescanned = await ops.scanRaw({
    files: [{ path: build, name: '混排.xlsx' }],
    overrides: { '混排.xlsx!流水': { header_row: 0 } },
  }, null)
  check(rescanned.sheets.find((item) => item.sheet === '流水')?.header_row === 0,
    `覆盖重扫没生效：${rescanned.sheets.find((item) => item.sheet === '流水')?.header_row}`)

  // ② 类型定了才出映射：纯函数，不读文件
  const ledgerMap = await ops.mapRaw({ kind: 'ledger', columns: ledgerGroup.columns }, null)
  const bankMap = await ops.mapRaw({ kind: 'bank', columns: bankGroup.columns }, null)
  check(ledgerMap.missing?.length === 0, `账映射缺字段：${ledgerMap.missing}`)
  check(bankMap.missing?.length === 0, `流水映射缺字段：${bankMap.missing}`)

  const ledgerSheets = sheetsOfGroup(scan, ledgerGroup).map((item) => ({
    file: build, name: item.sheet, header_row: item.header_row,
    header_rows: item.header_rows, include: true, columns: item.columns,
  }))
  const bankSheets = sheetsOfGroup(scan, bankGroup).map((item) => ({
    file: build, name: item.sheet, header_row: item.header_row,
    header_rows: item.header_rows, include: true, columns: item.columns,
  }))

  // ③ 保存：说明页（ignore）不提交；一份文件只存一份
  const task = await tasks.save(null, {
    name: '混排资料',
    groups: [
      { kind: 'ledger', signature: ledgerGroup.signature, columns: ledgerGroup.columns,
        mapping: ledgerMap.mapping, sheets: ledgerSheets },
      { kind: 'bank', signature: bankGroup.signature, columns: bankGroup.columns,
        mapping: bankMap.mapping, sheets: bankSheets },
    ],
  })
  check(JSON.stringify(task.kinds) === JSON.stringify(['ledger', 'bank']),
    `派生资料不对：${task.kinds}`)

  const folder = join(jobs, '.tasks', task.id)
  const meta = JSON.parse(readFileSync(join(folder, 'task.json'), 'utf8'))
  check(!Array.isArray(meta.datasets), '新形状不该再存 datasets')
  check(meta.groups?.length === 2, `groups 该有 2 个：${meta.groups?.length}`)
  check(meta.files?.length === 1, `一份文件只该存一份：${meta.files?.length}`)
  check(meta.sheets?.length === 3, `只该存提交的三张表：${meta.sheets?.map((s) => s.name)}`)
  check(existsSync(join(folder, 'files', '混排.xlsx')),
    `原件没复制进 files/：${readdirSync(folder)}`)
  check(!meta.sheets.some((sheet) => sheet.name === '说明'), '说明页不该进工作区')

  // ④ 派生 datasets：账一张文件两张表、流水一张表；读法随资料走
  const ledger = task.datasets.find((item) => item.kind === 'ledger')
  const bank = task.datasets.find((item) => item.kind === 'bank')
  check(ledger?.files?.[0]?.options?.sheets?.['1月']?.header_row === 3,
    `账的读法没派生出来：${JSON.stringify(ledger?.files?.[0]?.options)}`)
  check(ledger?.files?.[0]?.options?.sheets?.['2月']?.header_row === 3,
    `账的第二个月没派生出来：${JSON.stringify(ledger?.files?.[0]?.options)}`)
  check(bank?.files?.[0]?.options?.sheets?.['流水']?.mapping?.account === '账号',
    `流水的映射没派生出来：${JSON.stringify(bank?.files?.[0]?.options)}`)
  check(task.prepared?.rows === 4, `配账该拼 4 行：${JSON.stringify(task.prepared)}`)

  // 列表页也从新形状派生，不能因为没存 datasets 就白屏
  const listed = await tasks.list(null)
  const found = (listed.tasks || []).find((item) => item.id === task.id)
  check(found && JSON.stringify(found.kinds) === JSON.stringify(['ledger', 'bank']),
    `列表页没从新形状派生资料：${JSON.stringify(found?.kinds)}`)
  check(found?.datasets?.[0]?.files?.[0]?.options?.sheets,
    '列表页的派生资料没有逐张读法')

  // 老工作区（只有 datasets，没有 groups）读时适配：不迁磁盘，也能显示
  const oldId = 'task_old'
  mkdirSync(join(jobs, '.tasks', oldId), { recursive: true })
  writeFileSync(join(jobs, '.tasks', oldId, 'task.json'), JSON.stringify({
    id: oldId, name: '老工作区', created_at: '2025-01-01T00:00:00.000Z',
    datasets: [{
      kind: 'bank', mapping: {},
      files: [{
        filename: '旧流水.xlsx', file: build, bytes: 1,
        options: { sheets: { 流水: { header_row: 3, include: true } } },
      }],
    }],
  }), 'utf8')
  const oldListed = await tasks.list(null)
  const oldFound = (oldListed.tasks || []).find((item) => item.id === oldId)
  check(oldFound && JSON.stringify(oldFound.kinds) === JSON.stringify(['bank']),
    `老工作区没被适配出来：${JSON.stringify(oldFound?.kinds)}`)
  check(oldFound?.datasets?.[0]?.files?.[0]?.options?.sheets?.['流水']?.header_row === 3,
    '老工作区的逐张读法没被适配出来')

  // ⑤ 配账计划：两张同表头的表拼成一份
  const planPath = join(folder, 'ledger', 'prepare.json')
  check(existsSync(planPath), '没写 prepare.json')
  const plan = JSON.parse(readFileSync(planPath, 'utf8'))
  check(plan.sheets?.length === 2, `计划里该有两张表：${plan.sheets?.length}`)
  check(plan.mapping?.voucher_id === '凭证号', `计划映射不对：${plan.mapping}`)
  const prepared = await tasks.ensure(null, task.id)
  check(prepared && existsSync(join(prepared, 'raw.parquet')),
    `ensure 没给 prepared：${prepared}`)
  const rawRows = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import sys, pandas as pd
print(len(pd.read_parquet(sys.argv[1])))
`, join(prepared, 'raw.parquet')], { cwd: REPO, encoding: 'utf8' })
  check(rawRows.stdout.trim() === '4', `prepared 该有 4 行：${rawRows.stdout}${rawRows.stderr}`)

  // ⑥ 起跑：派生的字段组直接交给 bank_merge，只读流水那张
  const inputs = (task.datasets || []).flatMap((item) => (item.files || []).map((file) => ({
    role: item.kind, file: file.file, options: file.options,
  })))
  check(Array.isArray(bank?.groups) && bank.groups.length === 1,
    `派生资料没带字段组：${JSON.stringify(bank?.groups)}`)
  check(bank?.groups?.[0]?.mapping?.account === '账号',
    `字段组没带映射：${JSON.stringify(bank?.groups?.[0]?.mapping)}`)
  const merged = await ops.startRaw({
    feature: 'bank_merge', task: task.id, inputs,
    bank_groups: bank.groups,
  }, null)
  const statePath = join(jobs, '.tasks', task.id, 'jobs', merged.job_id,
    'features', 'bank_merge', 'state.json')
  const state = JSON.parse(readFileSync(statePath, 'utf8'))
  check(String(state.options?.bank_groups || '').includes('tx_date'),
    `bank_groups 没带过去：${JSON.stringify(state.options?.bank_groups)}`)
  check(!state.options?.bank_options,
    `新路径不该再传 bank_options：${JSON.stringify(state.options?.bank_options)}`)

  const env = { ...process.env, JOURNAL_JOBS_DIR: jobs,
                JOURNAL_BANK_LIB: join(work, 'bank_lib') }
  const proc = spawnSync(PYTHON, ['-X', 'utf8', 'journal.py', 'resume', merged.job_id],
    { cwd: REPO, env, encoding: 'utf8' })
  check(proc.status === 0, `合并 resume 失败：${proc.stderr?.slice(-400)}`)
  const finalState = JSON.parse(readFileSync(statePath, 'utf8'))
  check(finalState.status === 'done', `合并该跑完：${finalState.status} ${finalState.error || ''}`)
  check(finalState.stages?.read?.facts?.plan?.source === 'groups',
    `该按字段组读：${JSON.stringify(finalState.stages?.read?.facts?.plan)}`)
  // 页面的功能卡读 task.runs：功能线 Run 也必须能映射回 feature → run
  const afterList = await tasks.list(null)
  const afterTask = (afterList.tasks || []).find((item) => item.id === task.id)
  check(afterTask?.runs?.bank_merge?.job_id === merged.job_id,
    `功能卡没映射到 Run：${JSON.stringify(afterTask?.runs?.bank_merge)}`)

  // ⑦ 已有银行流水再加一组：整批拒绝，文件/内容都不动
  const before = readFileSync(join(folder, 'task.json'), 'utf8')
  const beforeFiles = readdirSync(join(folder, 'files')).sort()
  let rejected = ''
  try {
    await tasks.save(null, {
      id: task.id,
      groups: [{ kind: 'bank', signature: bankGroup.signature, columns: bankGroup.columns,
                 mapping: bankMap.mapping, sheets: bankSheets }],
    })
  } catch (error) {
    rejected = error.message
  }
  check(rejected.includes('已经有一份'), `同类型再加入该拒绝：${rejected}`)
  check(readFileSync(join(folder, 'task.json'), 'utf8') === before, '拒绝后 task.json 被改了')
  check(JSON.stringify(readdirSync(join(folder, 'files')).sort()) === JSON.stringify(beforeFiles),
    '拒绝后文件目录被改了')

  // ⑧ 门槛缺字段：新工作区不落地（连目录都不留）
  const beforeTasks = readdirSync(join(jobs, '.tasks')).length
  let gap = ''
  try {
    await tasks.save(null, {
      name: '缺字段',
      groups: [{ kind: 'ledger', signature: ledgerGroup.signature,
                 columns: ledgerGroup.columns, mapping: {}, sheets: ledgerSheets }],
    })
  } catch (error) {
    gap = error.message
  }
  check(gap.includes('缺必须字段'), `缺字段该拒绝：${gap}`)
  check(readdirSync(join(jobs, '.tasks')).length === beforeTasks, '失败的新工作区目录没删')

  // ⑨ 整批原子：好账 + 坏流水，两个都不留
  let atomic = ''
  try {
    await tasks.save(null, {
      name: '半批',
      groups: [
        { kind: 'ledger', signature: ledgerGroup.signature, columns: ledgerGroup.columns,
          mapping: ledgerMap.mapping, sheets: ledgerSheets },
        { kind: 'bank', signature: bankGroup.signature, columns: bankGroup.columns,
          mapping: {}, sheets: bankSheets },
      ],
    })
  } catch (error) {
    atomic = error.message
  }
  check(atomic.includes('缺必须字段'), `坏流水该拦下：${atomic}`)
  check(readdirSync(join(jobs, '.tasks')).length === beforeTasks, '半批失败后目录没删')

  // ⑩ 列名不同就是不同结构：即使只差一两个字，也不猜“意思相同”
  const otherLedger = {
    kind: 'ledger', signature: 'sig-other-ledger',
    columns: ['凭证编号', '记账日期', '科目编码', '科目名称', '摘要',
              '借方', '贷方', '制单'],
    mapping: {
      voucher_id: '凭证编号', date: '记账日期', subject_l1: '科目编码',
      subject_l2: '科目名称', summary: '摘要', debit: '借方', credit: '贷方',
      maker: '制单',
    },
    sheets: [{
      file: build, name: '1月', header_row: 3, header_rows: 1,
      include: true, hidden: false,
      columns: ['凭证编号', '记账日期', '科目编码', '科目名称', '摘要',
                '借方', '贷方', '制单'],
    }],
  }
  let cross = ''
  try {
    await tasks.save(null, {
      name: '跨表头',
      groups: [
        { kind: 'ledger', signature: ledgerGroup.signature,
          columns: ledgerGroup.columns, mapping: ledgerMap.mapping, sheets: ledgerSheets },
        otherLedger,
      ],
    })
  } catch (error) {
    cross = error.message
  }
  check(cross.includes('不同结构') && cross.includes('语义合并'),
    `列名不同该拒绝且不做语义合并：${cross}`)
  check(readdirSync(join(jobs, '.tasks')).length === beforeTasks,
    '跨表头被拒后目录没删')

  // ⑪ 映射指向合成列（账号(标题区) / 收入金额(折算) / 支出金额(折算) /
  // 对方名称(按方向)）：这些列原表里没有、读表时才兑现，保存门槛必须放行，
  // 且整条链（保存 → 起跑 → 合并）要能兑现出账号、收支和交易方。
  const synthBook = join(work, '来账往账.xlsx')
  const synthAccount = '0075591859311050318'
  const synthBuilt = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import sys
import pandas as pd
rows = [
    ["某银行流水"],
    ["查询账号", ${JSON.stringify(synthAccount)}],
    [None, None],
    ["交易日期", "交易类型", "交易金额", "付款人名称", "收款人名称"],
    ["2025-01-03", "来账", 1000, "甲公司", "本公司"],
    ["2025-01-04", "往账", 200, "本公司", "乙公司"],
    ["2025-01-05", "往账", 50, "本公司", ""],
]
pd.DataFrame(rows).to_excel(sys.argv[1], sheet_name="流水", index=False, header=False)
`, synthBook], { cwd: REPO, encoding: 'utf8' })
  check(synthBuilt.status === 0, `造来账往账文件失败：${synthBuilt.stderr?.slice(-400)}`)
  const synthScan = await ops.scanRaw({
    files: [{ path: synthBook, name: '来账往账.xlsx' }],
  }, null)
  const synthSheet = (synthScan.sheets || [])[0] || {}
  const synthGroup = (synthScan.groups || [])[0] || {}
  check(synthSheet.account?.value === synthAccount,
    `表头区账号没扫出来：${JSON.stringify(synthSheet.account)}`)
  const synthMap = await ops.mapRaw({
    kind: 'bank', columns: synthGroup.columns,
    account: (synthGroup.accounts || []).length === 1 ? synthGroup.accounts[0] : '',
    direction: synthGroup.direction, party: synthGroup.party,
  }, null)
  check(synthMap.mapping?.account === '账号(标题区)',
    `账号映射没落到合成列：${JSON.stringify(synthMap.mapping)}`)
  check(synthMap.mapping?.income === '收入金额(折算)'
    && synthMap.mapping?.expense === '支出金额(折算)',
  `收支映射没落到折算列：${JSON.stringify(synthMap.mapping)}`)
  check(synthMap.mapping?.counterparty === '对方名称(按方向)',
    `交易方映射没落到按方向取：${JSON.stringify(synthMap.mapping)}`)
  check((synthMap.synthetic || []).includes('账号(标题区)'),
    `/map 输出没带 synthetic 放行清单：${JSON.stringify(synthMap.synthetic)}`)

  const synthSheets = sheetsOfGroup(synthScan, synthGroup).map((item) => ({
    file: synthBook, name: item.sheet, header_row: item.header_row,
    header_rows: item.header_rows, include: true, columns: item.columns,
  }))
  let synthTask = null
  let synthError = ''
  try {
    synthTask = await tasks.save(null, {
      name: '合成列',
      groups: [{ kind: 'bank', signature: synthGroup.signature,
                 columns: synthGroup.columns, mapping: synthMap.mapping,
                 sheets: synthSheets }],
    })
  } catch (error) {
    synthError = error.message
  }
  check(synthTask, `映射指向合成列时保存被拒了：${synthError}`)
  if (synthTask) {
    const synthBank = (synthTask.datasets || []).find((item) => item.kind === 'bank')
    check(synthBank?.groups?.[0]?.mapping?.account === '账号(标题区)',
      `保存后字段组没带合成列映射：${JSON.stringify(synthBank?.groups?.[0]?.mapping)}`)
    const synthInputs = (synthTask.datasets || []).flatMap((item) => (item.files || []).map((file) => ({
      role: item.kind, file: file.file, options: file.options,
    })))
    const synthMerge = await ops.startRaw({
      feature: 'bank_merge', task: synthTask.id, inputs: synthInputs,
      bank_groups: synthBank.groups,
    }, null)
    const synthStatePath = join(jobs, '.tasks', synthTask.id, 'jobs', synthMerge.job_id,
      'features', 'bank_merge', 'state.json')
    const synthProc = spawnSync(PYTHON, ['-X', 'utf8', 'journal.py', 'resume', synthMerge.job_id],
      { cwd: REPO, env, encoding: 'utf8' })
    check(synthProc.status === 0, `合成列合并 resume 失败：${synthProc.stderr?.slice(-400)}`)
    const synthState = JSON.parse(readFileSync(synthStatePath, 'utf8'))
    check(synthState.status === 'done',
      `合成列合并该跑完：${synthState.status} ${synthState.error || ''}`)
    const facts = synthState.stages?.read?.facts || {}
    check(facts.rows === 3, `合成列合并该读 3 行：${facts.rows}`)
    check(facts.bad_dates === 0, `合成列合并不该有解析不出的日期：${facts.bad_dates}`)
    const stored = facts.per_sheet?.[0] || {}
    check(stored.account_source?.value === synthAccount,
      `表头区账号没兑现：${JSON.stringify(stored.account_source)}`)
    check(stored.direction_source?.column === '交易类型',
      `收支方向没兑现：${JSON.stringify(stored.direction_source)}`)
    check(stored.party_source?.income === '付款人名称',
      `交易方按方向取没兑现：${JSON.stringify(stored.party_source)}`)
    const mergedPath = join(jobs, '.tasks', synthTask.id, 'jobs', synthMerge.job_id,
      'features', 'bank_merge', 'out', 'read', 'merged.parquet')
    const probe = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import json, sys, pandas as pd
df = pd.read_parquet(sys.argv[1])
print(json.dumps({
    "rows": len(df),
    "account_dtype": str(df["account"].dtype),
    "accounts": sorted({str(x) for x in df["account"].tolist()}),
    "income": float(df["income"].sum()),
    "expense": float(df["expense"].sum()),
    "party": ["" if pd.isna(x) else str(x) for x in df["party"].tolist()],
    "dates": [str(x)[:10] for x in df["date"].tolist()],
}, ensure_ascii=False))
`, mergedPath], { cwd: REPO, encoding: 'utf8' })
    check(probe.status === 0, `读合并结果失败：${probe.stderr?.slice(-300)}`)
    const got = probe.status === 0 ? JSON.parse(probe.stdout.trim()) : {}
    check(got.rows === 3, `合并结果该 3 行：${got.rows}`)
    check(got.account_dtype?.startsWith('string'),
      `合并结果里的账号该是文本类型（不能变数字）：${got.account_dtype}`)
    check(JSON.stringify(got.accounts) === JSON.stringify([synthAccount]),
      `合并结果的账号不对：${JSON.stringify(got.accounts)}`)
    check(got.income === 1000 && got.expense === 250,
      `合并结果的收入/支出不对：${got.income}/${got.expense}`)
    check(JSON.stringify(got.party) === JSON.stringify(['甲公司', '乙公司', '']),
      `合并结果的交易方不对：${JSON.stringify(got.party)}`)
    check(got.dates?.[0] === '2025-01-03', `合并结果的日期不对：${JSON.stringify(got.dates)}`)
    // 导出的 xlsx：账号列要写文本格、列宽撑开（否则 Excel 里显示成 7.56E+14）
    const exportDir = join(jobs, '.tasks', synthTask.id, 'jobs', synthMerge.job_id,
      'features', 'bank_merge', 'out', 'export')
    const exportFile = readdirSync(exportDir).find((name) => name.endsWith('.xlsx'))
    check(!!exportFile, `合并结果没导出 xlsx：${readdirSync(exportDir)}`)
    if (exportFile) {
      const xlProbe = spawnSync(PYTHON, ['-X', 'utf8', '-c', `
import json, sys
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter
wb = load_workbook(sys.argv[1])
ws = wb["流水"]
col = [c.value for c in ws[1]].index("账号") + 1
cell = ws.cell(row=2, column=col)
out = {
    "value": cell.value,
    "type": cell.data_type,
    "width": ws.column_dimensions[get_column_letter(col)].width,
    "filter": bool(ws.auto_filter.ref),
}
wb.close()
print(json.dumps(out, ensure_ascii=False))
`, join(exportDir, exportFile)], { cwd: REPO, encoding: 'utf8' })
      check(xlProbe.status === 0, `读导出 xlsx 失败：${xlProbe.stderr?.slice(-300)}`)
      const xl = xlProbe.status === 0 ? JSON.parse(xlProbe.stdout.trim()) : {}
      check(xl.value === synthAccount && xl.type === 's',
        `导出的账号不是完整文本格：${JSON.stringify(xl)}`)
      check((xl.width || 0) >= 22, `导出的账号列宽不够显示整串：${JSON.stringify(xl)}`)
    }
  }
  // 合成列放行不等于放开校验：指向表里真没有的列仍然要拒
  let badColumn = ''
  try {
    await tasks.save(null, {
      name: '坏列',
      groups: [{ kind: 'bank', signature: synthGroup.signature,
                 columns: synthGroup.columns,
                 mapping: { ...synthMap.mapping, summary: '并不存在的列' },
                 sheets: synthSheets }],
    })
  } catch (error) {
    badColumn = error.message
  }
  check(badColumn.includes('没有的列'), `指向不存在列的映射该照旧拒绝：${badColumn}`)

  // ⑫ 功能线 Run 里两个功能各看各的：指定 feature 时返回该功能自己的阶段/状态/产物，
  // 不指定时仍按 Run 的当前功能（老调用方行为不变）。
  const runId = '20261215_000000_aaaaaa'
  const runDir = join(jobs, '.tasks', 'task_fake', 'jobs', runId)
  mkdirSync(join(runDir, 'features', 'bank_merge'), { recursive: true })
  mkdirSync(join(runDir, 'features', 'bank_match'), { recursive: true })
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({
    run_id: runId, task: 'task_fake', pipeline: 'bank_merge', pipeline_name: '银行核对',
    status: 'awaiting_review', current: 'bank_match', plan: ['bank_merge', 'bank_match'],
    features: {
      bank_merge: { job_id: `${runId}__bank_merge`, name: '银行流水合并', status: 'done' },
      bank_match: { job_id: `${runId}__bank_match`, name: '银行流水匹配', status: 'awaiting_review' },
    },
  }), 'utf8')
  const mergeFile = join(runDir, 'features', 'bank_merge', 'merged.xlsx')
  const matchFile = join(runDir, 'features', 'bank_match', 'matched.xlsx')
  writeFileSync(mergeFile, 'x')
  writeFileSync(matchFile, 'y')
  writeFileSync(join(runDir, 'features', 'bank_merge', 'state.json'), JSON.stringify({
    feature: 'bank_merge', feature_name: '银行流水合并', status: 'done',
    stages: { export: { status: 'done', artifacts: { result: mergeFile } } },
  }), 'utf8')
  writeFileSync(join(runDir, 'features', 'bank_match', 'state.json'), JSON.stringify({
    feature: 'bank_match', feature_name: '银行流水匹配', status: 'awaiting_review',
    stages: {
      match: { status: 'done' },
      review: { status: 'awaiting' },
      export: { status: 'pending', artifacts: { result: matchFile } },
    },
  }), 'utf8')

  const viewMatch = await ops.jobView({ job_id: runId, feature: 'bank_match' }, null)
  check(viewMatch.feature === 'bank_match' && viewMatch.feature_name === '银行流水匹配',
    `指定 bank_match 没返回匹配功能：${viewMatch.feature} / ${viewMatch.feature_name}`)
  check(viewMatch.status === 'awaiting_review',
    `指定 bank_match 该用它自己的状态：${viewMatch.status}`)
  check(!(viewMatch.files || []).some((item) => item.key === 'bank_merge:result'),
    `bank_match 的产物里不该有上游合并结果：${JSON.stringify(viewMatch.files)}`)
  const viewMerge = await ops.jobView({ job_id: runId, feature: 'bank_merge' }, null)
  check(viewMerge.feature === 'bank_merge' && viewMerge.feature_name === '银行流水合并',
    `指定 bank_merge 没返回合并功能：${viewMerge.feature} / ${viewMerge.feature_name}`)
  check(viewMerge.status === 'done',
    `bank_merge 已完成，不该被 Run 里另一个功能的待复核状态拖住：${viewMerge.status}`)
  check((viewMerge.files || []).map((item) => item.key).includes('bank_merge:result'),
    `bank_merge 的产物里该有自己的合并结果：${JSON.stringify(viewMerge.files)}`)
  const viewDefault = await ops.jobView({ job_id: runId }, null)
  check(viewDefault.feature === 'bank_match',
    `不指定 feature 时该保持原行为（返回 Run 当前功能）：${viewDefault.feature}`)
}

run().then(() => {
  if (failures.length) {
    console.error(`❌ ${failures.length} 项失败：`)
    for (const item of failures) console.error(`   - ${item}`)
    process.exit(1)
  }
  console.log('✅ 资料接入 v8：scan → 分组 → 新存储 → 派生 datasets → 起跑')
}).catch((error) => {
  console.error('❌ 测试异常：', error)
  process.exit(1)
})
