/**
 * 定制模式后端运行时：原件临时副本 → AI 自拟验收冻结 → 机器答案提交 → 平台执行/回执/渲染。
 *
 * `.labs` 不再存实验/提交/原件快照；一次运行的原件、work/、验收与当前答案只在
 * 系统临时运行区，提交成功的交付工作簿写到 jobs/deliverables/<run_id>.xlsx。
 * node _dev/tests/test_lab.mjs
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLab } from '../../dsh_plugin/journal-workbench/src/lab.js'

const REPO = process.cwd()
const PYTHON = join(REPO, '.venv', 'Scripts', 'python.exe')
const work = mkdtempSync(join(tmpdir(), 'lab-'))
const jobs = join(work, 'jobs')
const runtimeRoot = join(work, 'runtime')
const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }
const settings = {
  repoFor: async () => REPO,
  jobsFor: () => jobs,
  pythonFor: () => PYTHON,
  labRuntimeRootFor: () => runtimeRoot,
  labCheckTimeoutMs: 30_000,
}
const lab = createLab({ settings })

const goodAnswer = () => ({
  title: '三笔款核对结论',
  summary: '三笔均找到对应依据，合计 12.50 元。',
  findings: ['C 的金额需要人工注意四舍五入'],
  assumptions: ['仅按资料内标识对应'],
  limitations: ['未查验原始合同'],
  tables: {
    matches: {
      label: '逐笔对应',
      columns: [
        { key: 'source', label: '源标识', type: 'text' },
        { key: 'counterpart', label: '对应依据', type: 'text' },
        { key: 'amount', label: '金额', type: 'amount' },
      ],
      rows: [
        { source: 'A', counterpart: '甲', amount: 10.25 },
        { source: 'B', counterpart: '乙', amount: 2 },
        { source: 'C', counterpart: '丙', amount: '0.25' },
      ],
    },
    notes: {
      label: '备注/细节',
      columns: [{ key: 'text', label: '文本', type: 'text' }],
      rows: [{ text: '任意脏资料里的内容由 AI 自己提取；程序不关心它原来是什么格式。' }],
    },
  },
})

const checkerSource = `# -*- coding: utf-8 -*-
import json, os
from decimal import Decimal

answer_path = os.environ["LAB_ANSWER_PATH"]
with open(answer_path, encoding="utf-8") as fh:
    answer = json.load(fh)
rows = answer.get("tables", {}).get("matches", {}).get("rows", [])
coverage_ok = len(rows) == 3 and [r.get("source") for r in rows] == ["A", "B", "C"]
total = sum((Decimal(str(r.get("amount", "0"))) for r in rows), Decimal("0"))
result = {
    "coverage": {
        "ok": coverage_ok,
        "detail": f"已处置 {len(rows)} 条，期望 A/B/C 各一次",
        "samples": [] if coverage_ok else [r.get("source") for r in rows],
    },
    "total": {
        "ok": total == Decimal("12.50"),
        "detail": f"十进制重算合计 {total}，期望 12.50",
        "samples": [] if total == Decimal("12.50") else [str(total)],
    },
    "decimal_note": {"ok": False, "detail": "小数位展示口径只作提示，不阻断", "samples": ["金额展示保留两位小数"]},
}
with open(os.environ["LAB_CHECK_RESULT"], "w", encoding="utf-8") as fh:
    json.dump({"results": result}, fh, ensure_ascii=False)
`

const expectThrow = async (fn, phrase, label) => {
  let message = ''
  try { await fn() } catch (error) { message = error.message }
  check(message.includes(phrase), `${label}：应报含「${phrase}」的错，实际 ${message || '没报错'}`)
}
const readPython = (script, args = []) => {
  const run = spawnSync(PYTHON, ['-X', 'utf8', '-c', script, ...args], { cwd: REPO, encoding: 'utf8' })
  check(run.status === 0, `检查用 Python 失败：${run.stderr?.slice(-500)}`)
  return run
}
const writeJSON = (path, value) => {
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
  return path
}

try {
  // ── ① 运行时只在临时区；原件字节/哈希留档，不写 .labs ──
  const aRun = await lab.openForSession(null, { sessionId: 'session-test-a', name: '脏资料通用运行', goal: '把三条记录对应上并说明合计，不能确定的留给人工。' })
  const a = aRun
  check(/^lab_[a-f0-9]{8}$/.test(a.id) && a.status === 'in_progress'
    && existsSync(join(runtimeRoot, a.id, 'lab.json'))
    && a.work_dir === undefined && !existsSync(join(jobs, '.labs')),
  `新建运行应只在临时运行区，不写 .labs：${JSON.stringify(a)}`)
  const up1 = await lab.addSource(null, { lab: a.id, name: '乱码资料.dat', data: Buffer.from([0, 1, 2, 255, 10, 13]) })
  const up2 = await lab.addSource(null, { lab: a.id, name: '说明 (1).pdf', data: Buffer.from('%PDF-1.4\n不是真的PDF也可以作为原件留存\n') })
  const up3 = await lab.addSource(null, { lab: a.id, name: '明细.csv', data: Buffer.from('\ufeffA,10.25\nB,2.00\nC,0.25\n', 'utf8') })
  check(up1.source.id === 'src_0001' && up1.source.version === 1, '第一份原件编号/入档顺序不对')
  check(up3.source.version === 3 && existsSync(up3.source.path)
    && up3.source.path.startsWith(runtimeRoot), '第三份原件没落在临时原件区')
  check(readFileSync(up3.source.path, 'utf8').startsWith('\ufeffA,10.25'), '原件字节/中文名保存不对')
  await expectThrow(() => lab.addSource(null, { lab: a.id, name: '乱码资料.dat', data: Buffer.from('x') }), '同名', '同名原件不覆盖')
  await expectThrow(() => lab.addSource(null, { lab: a.id, name: '空.txt', data: Buffer.alloc(0) }), '0 字节', '拒绝空文件')
  const aView = await lab.view(null, a.id)
  const workdir = join(runtimeRoot, a.id, 'work')
  check(aView.source_count === 3 && aView.sources.every((s) => s.sha256.length === 64)
    && aView.work_dir === workdir, '原件清单/哈希或运行时工作目录不对')
  check(!existsSync(join(jobs, '.labs')), '上传原件即使用后也不应在 .labs 下创建实验目录')

  // ── ② AI 自拟验收；未传/校验不过不冻结 ──
  const criteria = [
    { id: 'coverage', statement: '三条源记录每条恰好处置一次，标识完整。', method: 'check', severity: 'error' },
    { id: 'total', statement: '金额用十进制复核，合计必须等于 12.50。', method: 'check', severity: 'error' },
    { id: 'decimal_note', statement: '分位舍入写清为提示，不阻断底稿。', method: 'check', severity: 'warning' },
  ]
  await expectThrow(() => lab.registerAcceptance(null, { lab: a.id, criteria }), 'checker_path', '自动验收必须给检查脚本')
  await expectThrow(() => lab.registerAcceptance(null, {
    lab: a.id, checker_path: 'work/check.py', criteria: [{ id: 'bad', statement: 'x', method: 'guess' }],
  }), 'method', '非法验收方法')
  await expectThrow(() => lab.registerAcceptance(null, {
    lab: a.id, checker_path: '../outside.py', criteria: [{ id: 'x', statement: 'x', method: 'check' }],
  }), 'work/ 目录内', '检查脚本不能越出 work')
  check((await lab.view(null, a.id)).acceptance === null, '失败验收登记不该冻结')

  writeFileSync(join(workdir, 'check.py'), checkerSource, 'utf8')
  const contract = await lab.registerAcceptance(null, {
    lab: a.id, title: '三笔款验收单', scope: '只验三条源记录与十进制合计',
    notes: '由作答 AI 从目标推导；金额格式差异只提示。', checker_path: 'work/check.py', criteria,
  })
  check(contract.criteria.length === 3 && contract.authored_by === 'ai'
    && contract.status === 'self_authored' && contract.checker.sha256.length === 64
    && !('version' in contract),
  `验收契约内容不对：${JSON.stringify(contract)}`)
  check(existsSync(join(runtimeRoot, a.id, 'acceptance', 'checker.py')), '检查脚本未冻结到临时验收区')
  await expectThrow(() => lab.addSource(null, { lab: a.id, name: '后补.txt', data: Buffer.from('x') }), '冻结', '验收后本次运行的原件不能再变')
  await expectThrow(() => lab.registerAcceptance(null, {
    lab: a.id, checker_path: 'work/check.py', criteria: [{ id: 'weaker', statement: '随便', method: 'check' }],
  }), '冻结', '验收定义不能事后放宽')

  // ── ③ 提交：warning 不阻断，程序渲染交付件到独立交付目录；无提交历史/版本目录 ──
  writeFileSync(join(workdir, 'answer.json'), JSON.stringify(goodAnswer(), null, 2), 'utf8')
  const r1 = await lab.submit(null, { lab: a.id, answer_path: 'work/answer.json', note: '首版' })
  check(r1.status === 'accepted_with_warnings' && r1.rendered === true && r1.passed === 2
    && r1.criteria.find((c) => c.id === 'decimal_note').outcome === 'warning'
    && !('submission_id' in r1) && !('acceptance_version' in r1),
  `first receipt 不对：${JSON.stringify(r1)}`)
  const deliverable1 = join(jobs, 'deliverables', `${a.id}.xlsx`)
  check(r1.render?.file === `${a.id}.xlsx` && r1.render?.path === deliverable1
    && existsSync(deliverable1) && readdirSync(join(jobs, 'deliverables')).join(',') === `${a.id}.xlsx`,
  `交付件应写到 jobs/deliverables/<run_id>.xlsx：${JSON.stringify(r1.render)}`)
  check(!existsSync(join(jobs, '.labs')), '.labs 不应出现运行/提交目录')
  const runtimeEntries = readdirSync(join(runtimeRoot, a.id)).sort()
  check(runtimeEntries.includes('current-answer.json') && runtimeEntries.includes('check-output.json')
    && !runtimeEntries.includes('submissions') && !runtimeEntries.includes('renders')
    && !existsSync(join(jobs, '.labs', a.id, 'submissions')),
  `运行时只应有临时当前答案/检查输出，不应保留 submissions/renders 结构：${runtimeEntries}`)
  check(readFileSync(join(runtimeRoot, a.id, 'current-answer.json'), 'utf8') === JSON.stringify(goodAnswer(), null, 2),
    '临时答案副本不是提交时的原始 JSON')
  const inspect = readPython(`
import json, openpyxl, sys
p = sys.argv[1]
wb = openpyxl.load_workbook(p, data_only=True)
out = {"sheets": wb.sheetnames, "a1": wb["概览"]["A1"].value, "summary": wb["概览"]["B7"].value,
       "headers": [c.value for c in wb["逐笔对应"][1]],
       "rows": [[c.value for c in row] for row in wb["逐笔对应"].iter_rows(min_row=2, max_row=4)],
       "note": wb["备注_细节"]["A2"].value, "creator": wb.properties.creator}
print(json.dumps(out, ensure_ascii=False))
`, [deliverable1])
  const xlsx = JSON.parse(inspect.stdout.trim())
  check(xlsx.sheets.join('|') === '概览|逐笔对应|备注_细节', `渲染表名不对：${xlsx.sheets}`)
  check(xlsx.a1 === '三笔款核对结论' && String(xlsx.summary).includes('12.50')
    && xlsx.rows[0][2] === 10.25 && xlsx.note.includes('任意脏资料'), `渲染内容不对：${JSON.stringify(xlsx)}`)
  check(xlsx.creator.includes('程序渲染'), '工作簿未由平台程序渲染/标记')

  // ── ④ 改 work 草稿不改冻结脚本；驳回不覆盖已交交付件，重交成功覆盖同一运行交付件 ──
  const bad = goodAnswer()
  bad.tables.matches.rows = [{ source: 'A', counterpart: '甲', amount: 10.25 }, { source: 'A', counterpart: '重复', amount: 2.26 }]
  writeJSON(join(workdir, 'answer.json'), bad)
  const beforeDigest = r1.render.sha256
  const r2 = await lab.submit(null, { lab: a.id, answer_path: 'work/answer.json' })
  check(r2.status === 'rejected' && r2.rendered === false && r2.ok === false, `失败提交状态不对：${r2.status}`)
  const cov = r2.criteria.find((c) => c.id === 'coverage')
  check(cov.outcome === 'fail' && cov.samples.includes('A') && r2.criteria.find((c) => c.id === 'total').outcome === 'fail',
    `失败回执应给定位样本：${JSON.stringify(r2.criteria)}`)
  check(existsSync(deliverable1) && readFileSync(deliverable1).length > 0 && readdirSync(join(jobs, 'deliverables')).length === 1,
    '被驳回的提交不该新增交付件，也不应删除上一次已成功交付件')
  writeJSON(join(workdir, 'answer.json'), goodAnswer())
  const r3 = await lab.submit(null, { lab: a.id, answer_path: 'work/answer.json', note: '改回三笔' })
  check(r3.status === 'accepted_with_warnings' && r3.rendered === true
    && r3.render?.path === deliverable1 && r1.render.sha256 === beforeDigest
    && readFileSync(deliverable1).length === r3.render.bytes,
  `重新提交成功应覆盖同一运行的交付件：${JSON.stringify(r3).slice(0, 500)}`)

  // ── ⑤ 结构错误直接驳回；路径越界拒绝 ──
  const broken = goodAnswer()
  broken.tables.matches.columns.push({ key: 'count', label: '数量', type: 'integer' })
  writeJSON(join(workdir, 'broken.json'), broken)
  const r4 = await lab.submit(null, { lab: a.id, answer_path: 'work/broken.json' })
  check(r4.status === 'rejected' && r4.criteria.length === 0 && r4.structural_errors[0].path.includes('rows[0].count'),
    `结构校验没定位缺失列：${JSON.stringify(r4.structural_errors)}`)
  const outside = writeJSON(join(work, 'outside.json'), goodAnswer())
  await expectThrow(() => lab.submit(null, { lab: a.id, answer_path: outside }), 'work/', '答案不能从工作目录外读')

  // ── ⑥ 只有 review 准则：不假装通过；仍渲染交付件，不建人工审批记录 ──
  const b = await lab.openForSession(null, { sessionId: 'session-test-b', name: '需要判断的运行', goal: '给出结论并保留判断局限。' })
  await lab.addSource(null, { lab: b.id, name: '任意.txt', data: Buffer.from('资料') })
  await lab.registerAcceptance(null, {
    lab: b.id, title: '机器能验一部分、其余记局限',
    criteria: [
      { id: 'review_conclusion', statement: '最终措辞是否适合交给管理层，由人看。', method: 'review' },
    ],
  })
  mkdirSync(join(runtimeRoot, b.id, 'work'), { recursive: true })
  writeJSON(join(runtimeRoot, b.id, 'work', 'a.json'), { title: '待看', summary: '这是候选，不是定论。' })
  const rb = await lab.submit(null, { lab: b.id, answer_path: 'a.json' })
  check(rb.status === 'needs_review' && rb.ok === true && rb.rendered === true
    && rb.criteria[0].outcome === 'review' && rb.pending_review === 1
    && rb.criteria[0].detail.includes('局限记录') && !rb.criteria[0].detail.includes('等待人工复核')
    && existsSync(join(jobs, 'deliverables', `${b.id}.xlsx`)),
  `review 验收状态不对：${JSON.stringify(rb)}`)
  const bView = await lab.view(null, b.id)
  check(bView.last_receipt?.status === 'needs_review' && bView.last_receipt.pending_review === 1
    && bView.last_receipt.warnings === 0, '最近回执摘要不对')
  check(typeof lab.promote === 'undefined' && typeof lab.library === 'undefined',
    '旧经验提升/旧实验库接口应已移除')

  // ── ⑦ 删除运行时只删临时区，不影响其他运行或交付件 ──
  await lab.remove(null, b.id)
  check(!existsSync(join(runtimeRoot, b.id)) && existsSync(deliverable1)
    && existsSync(join(runtimeRoot, a.id, 'lab.json')), '删除临时运行区误伤了其他运行或其交付件')
  check(!existsSync(join(jobs, '.labs')) || readdirSync(join(jobs, '.labs')).length === 0,
    '整个运行流程不应在 .labs 留下任何实验/提交文件')
} catch (error) {
  failures.push(`测试异常：${error?.stack || error}`)
} finally {
  try { rmSync(work, { recursive: true, force: true }) } catch { /* 临时目录留给系统清理 */ }
}

if (failures.length) {
  console.error(`❌ 定制模式运行时 ${failures.length} 项失败：`)
  for (const failure of failures) console.error(`   - ${failure}`)
  process.exit(1)
}
console.log('✅ 定制模式运行时：临时原件副本 / 验收冻结 / 回执定位 / 独立交付目录渲染 / review不冒充通过 / .labs无实验提交残留')
