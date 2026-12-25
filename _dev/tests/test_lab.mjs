/**
 * 实验区后端：任意原件快照 → AI 自拟验收 → 机器答案提交 → 平台执行/回执/渲染。
 *
 * 这里刻意不用任何正式 feature 的字段或 task.json：实验区只有通用答案对象、
 * AI 写的检查脚本和平台自己渲染的 xlsx。node _dev/tests/test_lab.mjs
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { createLab } from '../../dsh_plugin/journal-workbench/src/lab.js'
import { createTools } from '../../dsh_plugin/journal-workbench/src/tools.js'
import { registerRoutes } from '../../dsh_plugin/journal-workbench/src/http.js'

const REPO = process.cwd()
const PYTHON = join(REPO, '.venv', 'Scripts', 'python.exe')
const work = mkdtempSync(join(tmpdir(), 'lab-'))
const jobs = join(work, 'jobs')
const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }
const settings = {
  repoFor: async () => REPO,
  jobsFor: () => jobs,
  pythonFor: () => PYTHON,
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

const parse = (text) => JSON.parse(text)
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

try {
  // ── ① 任意文件、不改原件、允许多种扩展，验收前可补资料 ──
  const a = await lab.create(null, { name: '脏资料通用实验', goal: '把三条记录对应上并说明合计，不能确定的留给人工。' })
  check(/^lab_[a-f0-9]{8}$/.test(a.id) && a.status === 'draft', `新建实验返回不对：${JSON.stringify(a)}`)
  const up1 = await lab.addSource(null, { lab: a.id, name: '乱码资料.dat', data: Buffer.from([0, 1, 2, 255, 10, 13]) })
  const up2 = await lab.addSource(null, { lab: a.id, name: '说明 (1).pdf', data: Buffer.from('%PDF-1.4\n不是真的PDF也可以作为原件留存\n') })
  const up3 = await lab.addSource(null, { lab: a.id, name: '明细.csv', data: Buffer.from('\ufeffA,10.25\nB,2.00\nC,0.25\n', 'utf8') })
  check(up1.source.id === 'src_0001' && up1.source.version === 1, '第一份原件编号/版本不对')
  check(up3.source.version === 3 && existsSync(up3.source.path), '第三份原件没落盘')
  check(readFileSync(up3.source.path, 'utf8').startsWith('\ufeffA,10.25'), '原件字节/中文名保存不对')
  await expectThrow(() => lab.addSource(null, { lab: a.id, name: '乱码资料.dat', data: Buffer.from('x') }), '同名', '同名原件不覆盖')
  await expectThrow(() => lab.addSource(null, { lab: a.id, name: '空.txt', data: Buffer.alloc(0) }), '0 字节', '拒绝空文件')
  const aView = await lab.view(null, a.id)
  check(aView.source_count === 3 && aView.sources.every((s) => s.sha256.length === 64), '原件清单/哈希不对')
  check(aView.work_dir === join(jobs, '.labs', a.id, 'work'), `工作目录路径不对：${aView.work_dir}`)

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
  check((await lab.view(null, a.id)).acceptance_version === 0, '失败验收登记不该冻结')

  const workdir = join(jobs, '.labs', a.id, 'work')
  writeFileSync(join(workdir, 'check.py'), checkerSource, 'utf8')
  const contract = await lab.registerAcceptance(null, {
    lab: a.id, title: '三笔款验收单', scope: '只验三条源记录与十进制合计',
    notes: '由作答 AI 从目标推导；金额格式差异只提示。', checker_path: 'work/check.py', criteria,
  })
  check(contract.version === 1 && contract.criteria.length === 3 && contract.authored_by === 'ai'
    && contract.status === 'self_authored' && contract.checker.sha256.length === 64,
  `验收契约内容不对：${JSON.stringify(contract)}`)
  check(existsSync(join(jobs, '.labs', a.id, 'acceptance', 'a0001', 'checker.py')), '检查脚本未冻结快照')
  await expectThrow(() => lab.addSource(null, { lab: a.id, name: '后补.txt', data: Buffer.from('x') }), '冻结', '验收后输入快照不能再变')
  await expectThrow(() => lab.registerAcceptance(null, {
    lab: a.id, checker_path: 'work/check.py', criteria: [{ id: 'weaker', statement: '随便', method: 'check' }],
  }), '冻结', '验收定义不能事后放宽')

  // ── ③ 提交机器答案：warning 不阻断，程序渲染 xlsx；AI 的脚本与答案原样留档 ──
  writeJSON(join(workdir, 'answer.json'), goodAnswer())
  const r1 = await lab.submit(null, { lab: a.id, answer_path: 'work/answer.json', note: '首版' })
  check(r1.status === 'accepted_with_warnings' && r1.rendered === true && r1.passed === 2
    && r1.criteria.find((c) => c.id === 'decimal_note').outcome === 'warning',
  `first receipt 不对：${JSON.stringify(r1)}`)
  const s1 = join(jobs, '.labs', a.id)
  check(existsSync(join(s1, 'submissions', 's0001', 'answer.json'))
    && existsSync(join(s1, 'submissions', 's0001', 'receipt.json'))
    && existsSync(join(s1, 'renders', 's0001.xlsx')), '首版答案/回执/程序渲染缺文件')
  check(existsSync(join(s1, 'submissions', 's0001', 'work', 'check.py'))
    && JSON.parse(readFileSync(join(s1, 'submissions', 's0001', 'inputs.json'), 'utf8')).work_files
      .some((item) => item.path === 'check.py' && item.sha256.length === 64),
  '提交时未自动留档当时的脚本快照')
  const inspect = readPython(`
import json, openpyxl, sys
p = sys.argv[1]
wb = openpyxl.load_workbook(p, data_only=True)
out = {"sheets": wb.sheetnames, "a1": wb["概览"]["A1"].value, "summary": wb["概览"]["B7"].value,
       "headers": [c.value for c in wb["逐笔对应"][1]],
       "rows": [[c.value for c in row] for row in wb["逐笔对应"].iter_rows(min_row=2, max_row=4)],
       "note": wb["备注_细节"]["A2"].value, "creator": wb.properties.creator}
print(json.dumps(out, ensure_ascii=False))
`, [join(s1, 'renders', 's0001.xlsx')])
  const xlsx = parse(inspect.stdout.trim())
  check(xlsx.sheets.join('|') === '概览|逐笔对应|备注_细节', `渲染表名不对：${xlsx.sheets}`)
  check(xlsx.a1 === '三笔款核对结论' && String(xlsx.summary).includes('12.50')
    && xlsx.rows[0][2] === 10.25 && xlsx.note.includes('任意脏资料'), `渲染内容不对：${JSON.stringify(xlsx)}`)
  check(xlsx.creator.includes('程序渲染'), '工作簿未由平台程序渲染/标记')
  check(readFileSync(join(s1, 'submissions', 's0001', 'answer.json'), 'utf8') === JSON.stringify(goodAnswer(), null, 2),
    '答案快照不是提交时的原始 JSON')

  // ── ④ 改 work 草稿不改旧快照；再交由冻结脚本判，失败样本定位到回执 ──
  const bad = goodAnswer()
  bad.tables.matches.rows = [{ source: 'A', counterpart: '甲', amount: 10.25 }, { source: 'A', counterpart: '重复', amount: 2.26 }]
  writeJSON(join(workdir, 'answer.json'), bad)
  const r2 = await lab.submit(null, { lab: a.id, answer_path: 'work/answer.json' })
  check(r2.status === 'rejected' && r2.rendered === false && r2.ok === false, `失败提交状态不对：${r2.status}`)
  const cov = r2.criteria.find((c) => c.id === 'coverage')
  check(cov.outcome === 'fail' && cov.samples.includes('A') && r2.criteria.find((c) => c.id === 'total').outcome === 'fail',
    `失败回执应给定位样本：${JSON.stringify(r2.criteria)}`)
  check(!existsSync(join(s1, 'renders', 's0002.xlsx')), '被驳回的答案不该被渲染成底稿')
  check(JSON.parse(readFileSync(join(s1, 'submissions', 's0001', 'answer.json'), 'utf8')).tables.matches.rows.length === 3,
    '修改 work 草稿污染了已提交快照')
  writeJSON(join(workdir, 'answer.json'), goodAnswer())
  const r3 = await lab.submit(null, { lab: a.id, answer_path: 'work/answer.json', note: '改回三笔' })
  check(r3.status === 'accepted_with_warnings' && r3.submission_id === 's0003', `第三版未通过/版本号不对：${JSON.stringify(r3).slice(0, 800)}`)

  // ── ⑤ 结构错误直接驳回，不运行脚本；错误路径可读 ──
  const broken = goodAnswer()
  broken.tables.matches.columns.push({ key: 'count', label: '数量', type: 'integer' })
  writeJSON(join(workdir, 'broken.json'), broken)
  const r4 = await lab.submit(null, { lab: a.id, answer_path: 'work/broken.json' })
  check(r4.status === 'rejected' && r4.criteria.length === 0 && r4.structural_errors[0].path.includes('rows[0].count'),
    `结构校验没定位缺失列：${JSON.stringify(r4.structural_errors)}`)
  const outside = writeJSON(join(work, 'outside.json'), goodAnswer())
  await expectThrow(() => lab.submit(null, { lab: a.id, answer_path: outside }), 'work/', '答案不能从工作目录外读')

  // ── ⑥ 只有 review 准则：不假装通过；仍渲染给人工看；人工沉淀后才进经验库 ──
  const b = await lab.create(null, { name: '需要人工判断的实验', goal: '给出结论并保留人工判断。' })
  await lab.addSource(null, { lab: b.id, name: '任意.txt', data: Buffer.from('资料') })
  await lab.registerAcceptance(null, {
    lab: b.id, title: '机器能验一部分、其余归人',
    criteria: [
      { id: 'review_conclusion', statement: '最终措辞是否适合交给管理层，由人看。', method: 'review' },
    ],
  })
  mkdirSync(join(jobs, '.labs', b.id, 'work'), { recursive: true })
  writeJSON(join(jobs, '.labs', b.id, 'work', 'a.json'), { title: '待看', summary: '这是候选，不是定论。' })
  const rb = await lab.submit(null, { lab: b.id, answer_path: 'a.json' })
  check(rb.status === 'needs_review' && rb.ok === true && rb.rendered === true
    && rb.criteria[0].outcome === 'review' && rb.pending_review === 1
    && rb.criteria[0].detail.includes('局限记录') && !rb.criteria[0].detail.includes('等待人工复核'),
  `review 验收状态不对：${JSON.stringify(rb)}`)
  const listedReview = (await lab.list(null)).labs.find((item) => item.id === b.id)
  check(listedReview?.last_receipt?.status === 'needs_review'
    && listedReview.last_receipt.pending_review === 1 && listedReview.last_receipt.warnings === 0,
  `实验列表未带最近回执的待复核/提示计数，会凭空猜待办条数：${JSON.stringify(listedReview?.last_receipt)}`)
  await expectThrow(() => lab.promote(null, { lab: b.id, criterion_id: 'review_conclusion' }), '通过', '未通过的验收项不能沉淀')

  // ── ⑦ 好经验：人工确认后才跨实验复用；重复确认幂等 ──
  const promoted = await lab.promote(null, { lab: a.id, criterion_id: 'coverage', note: '每个对象恰好处置一次，是可迁移的验收原则。' })
  check(promoted.ok && promoted.existing === false && promoted.lesson.statement.includes('每条恰好'), '验收经验没沉淀')
  check(promoted.lesson.confirmed_by === 'human' && existsSync(join(jobs, '.labs', 'lessons', promoted.lesson.checker.file)),
    '沉淀的经验缺人工标记/检查模板')
  const again = await lab.promote(null, { lab: a.id, criterion_id: 'coverage' })
  check(again.existing === true && again.lesson.id === promoted.lesson.id, `重复沉淀不幂等：${JSON.stringify({ first: promoted, again })}`)
  const briefB = await lab.brief(null, { lab: b.id })
  check(briefB.acceptance_library.some((item) => item.id === promoted.lesson.id && item.statement.includes('每条恰好')),
    '新实验的 brief 没带出已沉淀的验收经验')
  check(briefB.answer_format.tables.example_table.columns.length === 2 && briefB.sources.length === 1, 'brief 格式/原件清单不对')
  const tools = createTools({}, {}, lab)
  check(tools.filter((item) => item.name.startsWith('journal_lab_')).length === 3, '实验区应恰好暴露三个 journal_lab_* 工具')
  const txt = await tools.find((item) => item.name === 'journal_lab_brief').execute({ lab: a.id }, { agent: null })
  check(parse(txt).lab.id === a.id && parse(txt).latest_receipt.submission_id === 's0004',
    'journal_lab_brief 动态结果不对')
  const del = await lab.deleteLesson(null, promoted.lesson.id)
  check(del.removed === promoted.lesson.id && (await lab.library(null)).lessons.length === 0, `删除验收经验失败：${JSON.stringify({ del, lib: await lab.library(null) })}`)

  // ── ⑧ 超时/异常的行为留给真实运行时保护；这里核对原件未被改、删除只删自己的实验 ──
  check((await lab.list(null)).labs.length === 2, '实验列表数量不对')
  await lab.remove(null, b.id)
  check((await lab.list(null)).labs.length === 1 && existsSync(up3.source.path), '删除实验误伤其他实验/原件')

  // ── ⑨ HTTP：页面创建、任意文件字节上传、详情、下载只能认已渲染产物 ──
  let routeConfig = null
  registerRoutes({ get: (name) => name === 'webServer'
    ? { register(config) { routeConfig = config; return () => {} } } : undefined }, {
    ops: {}, settings, env: null, tasks: {}, preview: null, intake: null, lab,
  })
  check(!!routeConfig?.handler, '实验区路由未注册到 webServer')
  const routeCall = async (route, { method = 'POST', body, raw, query = '' } = {}) => {
    const data = raw !== undefined ? Buffer.from(raw) : body !== undefined ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
    const req = Readable.from(data.length && method !== 'GET' && method !== 'HEAD' ? [data] : [])
    req.method = method
    req.url = `/plugin/journal${route}${query}`
    req.headers = { host: '127.0.0.1' }
    let finish
    const done = new Promise((resolveDone) => { finish = resolveDone })
    const res = {
      status: 0, headers: {}, chunks: [],
      writeHead(status, headers) { this.status = status; this.headers = headers || {} },
      end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); finish() },
    }
    await routeConfig.handler(req, res)
    await done
    const buf = Buffer.concat(res.chunks)
    let json = null
    try { json = JSON.parse(buf.toString('utf8')) } catch { /* binary download */ }
    return { status: res.status, data: json, headers: res.headers, buffer: buf }
  }
  const createdRoute = await routeCall('/lab/create', { body: { name: 'HTTP实验', goal: '走一遍页面接口' } })
  check(createdRoute.status === 200 && /^lab_/.test(createdRoute.data?.lab?.id), `POST /lab/create：${createdRoute.status}`)
  const routeId = createdRoute.data.lab.id
  const arbitraryBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 1, 2, 3])
  const uploaded = await routeCall('/lab/upload', {
    query: `?lab=${routeId}&name=${encodeURIComponent('任意二进制.png')}`, raw: arbitraryBytes,
  })
  check(uploaded.status === 200 && uploaded.data.source.sha256.length === 64, 'POST /lab/upload 任意文件失败')
  const listed = await routeCall('/lab/list', { method: 'GET' })
  check(listed.status === 200 && listed.data.labs.some((item) => item.id === routeId), 'GET /lab/list 未列出新实验')
  const viewed = await routeCall('/lab/view', { method: 'GET', query: `?id=${routeId}` })
  check(viewed.status === 200 && viewed.data.lab.sources[0].name === '任意二进制.png', 'GET /lab/view 原件清单不对')
  const badDownload = await routeCall('/lab/download', { method: 'GET', query: `?lab=${routeId}&submission=s0001&kind=render` })
  check(badDownload.status === 400 && badDownload.data?.ok === false, '没有渲染产物时下载应拒绝')
  const answerDownload = await routeCall('/lab/download', {
    method: 'GET', query: `?lab=${a.id}&submission=s0001&kind=answer`,
  })
  check(answerDownload.status === 200 && JSON.parse(answerDownload.buffer.toString('utf8')).title === '三笔款核对结论',
    'GET /lab/download 答案快照不对')
  const renderDownload = await routeCall('/lab/download', {
    method: 'GET', query: `?lab=${a.id}&submission=s0001&kind=render`,
  })
  check(renderDownload.status === 200 && renderDownload.buffer.subarray(0, 2).toString() === 'PK'
    && String(renderDownload.headers['content-disposition']).includes('s0001'),
  'GET /lab/download 程序渲染 xlsx 不对')
} catch (error) {
  failures.push(`测试异常：${error?.stack || error}`)
} finally {
  try { rmSync(work, { recursive: true, force: true }) } catch { /* 临时目录留给系统清理 */ }
}

function writeJSON(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
  return path
}

if (failures.length) {
  console.error(`❌ 实验区后端 ${failures.length} 项失败：`)
  for (const failure of failures) console.error(`   - ${failure}`)
  process.exit(1)
}
console.log('✅ 实验区后端：任意原件快照 / AI验收冻结 / 回执定位 / 平台渲染 / review不冒充通过 / 经验沉淀与复用')
