import { randomBytes } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

import { runJournal } from './cli.js'

/**
 * AI 资料接入：上传批次 + 草稿（`.intake.json`）的状态机与工具后端。
 *
 * 红线（见 docs/design/AI资料接入与可改配置.md）：
 *   - AI 永远不写 task.json / 不复制文件 / 不提交；这里只写上传目录里的草稿；
 *   - 草稿停在 `proposed` 等页面人确认；确认走 `tasks.save`；取消删批次目录；
 *   - 校验走统一 `validateIntake`（Python verify + 任务层约束），库只给建议；
 *   - 批次只认服务端生成的 `b_` + 8 位 hex，路径不信任外部拼的。
 */
export function createIntake({ settings, notify, tasks }) {
  const ACCEPT = new Set(['.xlsx', '.xls', '.xlsm', '.csv'])
  const TASK_RE = /^task_[a-z0-9_]+$/
  const BATCH_RE = /^b_[a-z0-9_]{1,40}$/
  const DRAFT_FILE = '.intake.json'

  function now() {
    return new Date().toISOString()
  }

  async function ctxFor(agent) {
    const repo = await settings.repoFor(agent)
    return {
      repo,
      jobs: settings.jobsFor(repo),
      python: settings.pythonFor(repo),
    }
  }

  function workspaceOf(jobsDir, taskId) {
    const id = String(taskId || '').trim()
    if (!TASK_RE.test(id)) throw new Error('工作区 id 不合法')
    const folder = join(jobsDir, '.tasks', id)
    if (!existsSync(join(folder, 'task.json'))) {
      throw new Error(`工作区 ${id} 不存在`)
    }
    return folder
  }

  function readTaskDoc(folder) {
    try {
      return JSON.parse(readFileSync(join(folder, 'task.json'), 'utf8'))
    } catch {
      return {}
    }
  }

  function taskKinds(doc) {
    if (Array.isArray(doc?.groups)) {
      return [...new Set(doc.groups.map((group) => String(group.kind || '').trim())
        .filter(Boolean))]
    }
    if (Array.isArray(doc?.datasets)) {
      return [...new Set(doc.datasets.map((item) => String(item?.kind || '').trim())
        .filter(Boolean))]
    }
    return []
  }

  function readDraft(dir) {
    const path = join(dir, DRAFT_FILE)
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      throw new Error('上传批次不存在或已结束')
    }
  }

  function writeDraft(dir, draft) {
    draft.updated_at = now()
    writeFileSync(join(dir, DRAFT_FILE), JSON.stringify(draft, null, 2), 'utf8')
  }

  function loadBatch(jobsDir, taskId, batchId) {
    const task = String(taskId || '').trim()
    const batch = String(batchId || '').trim()
    if (!TASK_RE.test(task)) throw new Error('工作区 id 不合法')
    if (!BATCH_RE.test(batch)) throw new Error('批次 id 不合法')
    const folder = workspaceOf(jobsDir, task)
    const dir = join(folder, 'uploads', batch)
    const draft = readDraft(dir)
    if (draft.task && String(draft.task) !== task) {
      throw new Error('批次不属于这个工作区')
    }
    return { folder, dir, draft }
  }

  // ── 批次生命周期 ─────────────────────────────────────────────────────────

  async function open(agent, { task } = {}) {
    const ctx = await ctxFor(agent)
    const folder = workspaceOf(ctx.jobs, task)
    let batch = ''
    for (let i = 0; i < 32; i += 1) {
      const candidate = `b_${randomBytes(4).toString('hex')}`
      if (!existsSync(join(folder, 'uploads', candidate))) {
        batch = candidate
        break
      }
    }
    if (!batch) throw new Error('生不出新的批次号')
    const dir = join(folder, 'uploads', batch)
    mkdirSync(dir, { recursive: true })
    const draft = {
      version: 1,
      batch,
      task: String(task),
      created_at: now(),
      updated_at: now(),
      status: 'uploaded',
      files: [],
      scan: null,
      // AI 通过 journal_intake_rescan 确认过的结构修正（header_row/header_rows）。
      // 只作用于这次上传副本的重扫；不写原始文件，也不改任务配置之外的东西。
      scan_overrides: {},
      asked_at: '',
      proposal: null,
      validation: null,
      last_errors: [],
      error: '',
    }
    writeDraft(dir, draft)
    return { batch, dir }
  }

  /**
   * 批次里落一份上传文件（供 http 的 /upload?batch= 调用）。
   * 只认 ACCEPT 后缀；点开头 / ~$ 临时文件忽略；同名二次上传直接拒绝。
   */
  function saveUpload(workspace, batchId, rawName, data) {
    const batch = String(batchId || '').trim()
    if (!BATCH_RE.test(batch)) throw new Error('批次 id 不合法')
    const dir = join(workspace, 'uploads', batch)
    if (!existsSync(join(dir, DRAFT_FILE))) {
      throw new Error('上传批次不存在或已结束（可能已保存/取消）')
    }
    const draft = readDraft(dir)
    const original = basename(String(rawName || 'upload.xlsx'))
    const safe = original.replace(/[\\/:*?"<>|]/g, '_')
    const lower = safe.toLowerCase()
    const ext = (/\.[^.]+$/.exec(lower) || [''])[0]
    if (!safe || safe.startsWith('.') || safe.startsWith('~$') || !ACCEPT.has(ext)) {
      return { ok: true, ignored: true, name: safe, bytes: 0 }
    }
    if ((draft.files || []).some((item) => item.name === safe)) {
      throw new Error(`这批里已经有同名文件「${safe}」：不会覆盖，请改名或分两批上传`)
    }
    const target = join(dir, safe)
    if (existsSync(target)) {
      throw new Error(`这批里已经有同名文件「${safe}」：不会覆盖，请改名或分两批上传`)
    }
    writeFileSync(target, data)
    draft.files = Array.isArray(draft.files) ? draft.files : []
    draft.files.push({ name: safe, path: target, bytes: data.length })
    // 文件集合变了：之前的扫描/方案作废，状态回到 uploaded
    if (draft.scan || draft.proposal || Object.keys(draft.scan_overrides || {}).length) {
      draft.scan = null
      draft.scan_overrides = {}
      draft.proposal = null
      draft.validation = null
      draft.last_errors = []
      draft.status = 'uploaded'
    }
    draft.error = ''
    writeDraft(dir, draft)
    return { ok: true, path: target, name: safe, bytes: data.length }
  }

  async function runScan(ctx, draft, overrides = {}) {
    const files = Array.isArray(draft.files) ? draft.files : []
    if (!files.length) throw new Error('这批还没有上传文件')
    const args = ['scan', ...files.map((item) => item.path)]
    if (overrides && Object.keys(overrides).length) {
      args.push('--override', JSON.stringify(overrides))
    }
    const result = await runJournal({
      python: ctx.python, repo: ctx.repo, args, timeoutMs: 300_000,
      env: { JOURNAL_JOBS_DIR: ctx.jobs },
    })
    if (!result.ok) throw new Error(result.error || '扫描失败')
    const value = result.value || {}
    if (value.ok === false) throw new Error(value.error || '扫描失败')
    if (!Array.isArray(value.groups) || !Array.isArray(value.sheets)) {
      throw new Error(value.error || '扫描结果格式不对')
    }
    return {
      files: value.files || [],
      sheets: value.sheets || [],
      groups: value.groups || [],
    }
  }

  async function scan(agent, { task, batch } = {}) {
    const ctx = await ctxFor(agent)
    const { dir, draft } = loadBatch(ctx.jobs, task, batch)
    const value = await runScan(ctx, draft)
    draft.scan = value
    draft.scan_overrides = {}
    draft.status = 'scanned'
    draft.proposal = null
    draft.validation = null
    draft.last_errors = []
    draft.error = ''
    writeDraft(dir, draft)
    return draft
  }

  function promptFor({ taskName, taskId, batch, dir }) {
    return [
      `工作区「${taskName}」（${taskId}）新上传了一批资料（批次 ${batch}，目录 ${dir}）。`,
      '若工具列表里还没有 journal_intake_brief / journal_intake_rescan / journal_intake_submit，先调用 '
        + 'journal_load(group="intake") 加载 AI 上传所需工具（只影响当前会话）。',
      '先用 journal_intake_brief 拿字段组、字段契约和建议映射，判断每组的 kind'
        + '（ledger/bank/purchase/ignore）并配好 mapping，再用 journal_intake_submit 提交。',
      '探查原始表格：首选当前会话可用的 xl_* 工具（dsh-excel-use 是可选的第三方插件；'
        + '工具表里只有 xl_load 时先用它加载 xl 系列——xl_load 只是加载入口，不等于已经'
        + '用过 xl，加载后按实际需要真正调用 xl_*；没装、没挂或调用不了就跳过，'
        + '不影响流程，直接用其它可用方式即可）。',
      'xl 工具 + 自由发挥：xl 本身就可以批量盘点文件/工作簿/Sheet、看结构/表头/样例、'
        + '读值、查找/汇总等，能做什么、怎么组合都按实际需要来，不要人为限定它只做某类检查。'
        + '探查方式不设限、不规定分工：可以只用 xl，也可以把 xl 与 Python/openpyxl/pandas、'
        + 'journal_inspect 或其它当前可用工具自由搭配；Python 不是必需，也不规定它专门负责'
        + '盘点文件或 Sheet。以可靠、高效地核实原表为准。'
        + '某种读取方式给出可疑结果（大面积空表、只读到极少行、列明显缺失）时，先换读取'
        + '方式或用另一工具交叉核实，例如 openpyxl read_only 可能受缓存 dimension 截断，'
        + '可 reset_dimensions() 或换普通模式/其它工具，不要直接据第一次盘点判空或下结论。'
        + '建议映射和历史命中也要核对原表实际值；可选字段、合成列在样本里为空或分布异常时，'
        + '按实际数据选更合适的真实列或说明风险。'
        + '读取批次目录里的原件自由，但不要直接改原件或绕过插件校验改草稿。',
      '如果 brief 的表头/列不可信（如 confident=false、只有一列、缺建议、warning 或解析失败），'
        + '先核实原始文件；若只是表头行或表头层数识别不对，用 journal_intake_rescan 提交'
        + '该表的 header_row / header_rows 修正，再用它返回的新 brief 配映射和提交，'
        + '不要为可修正的结构问题直接 ignore。',
      '只提交草稿，不要改工作区/不要调用保存；提交成功后提醒用户：回到审计工作台该工作区的'
        + '「AI 上传」页确认方案并点「加入工作区」，资料才会进入工作区。'
        + '确认契约确实表达不了、源数据缺失，或修正结构后仍不自洽的，再标为 ignore 并在 note '
        + '里写清核实的依据；能确定的映射不要硬配错列。',
    ].join('\n')
  }

  async function ask(agent, { task, batch } = {}) {
    const ctx = await ctxFor(agent)
    const { folder, dir, draft } = loadBatch(ctx.jobs, task, batch)
    if (!Array.isArray(draft.files) || !draft.files.length) {
      throw new Error('这批还没有上传文件')
    }
    draft.status = 'analyzing'
    draft.asked_at = now()
    draft.proposal = null
    draft.validation = null
    draft.last_errors = []
    draft.error = ''
    writeDraft(dir, draft)

    const doc = readTaskDoc(folder)
    const prompt = promptFor({
      taskName: String(doc.name || task),
      taskId: String(task),
      batch: String(batch),
      dir,
    })
    let woke = false
    if (notify && typeof notify.wakeTask === 'function') {
      try {
        woke = await notify.wakeTask(String(task), ctx.repo, prompt)
      } catch {
        woke = false
      }
    }
    return woke ? { woke: true } : { woke: false, prompt }
  }

  async function state(agent, { task, batch } = {}) {
    const ctx = await ctxFor(agent)
    const { dir, draft } = loadBatch(ctx.jobs, task, batch)
    return { ...draft, dir }
  }

  async function pending(agent, { task } = {}) {
    const ctx = await ctxFor(agent)
    const folder = workspaceOf(ctx.jobs, task)
    const root = join(folder, 'uploads')
    if (!existsSync(root)) return []
    const out = []
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !BATCH_RE.test(entry.name)) continue
      const dir = join(root, entry.name)
      try {
        if (!existsSync(join(dir, DRAFT_FILE))) continue
        const draft = readDraft(dir)
        out.push({
          batch: entry.name,
          status: String(draft.status || 'uploaded'),
          files: (draft.files || []).map((item) => item.name),
          created_at: String(draft.created_at || ''),
          updated_at: String(draft.updated_at || ''),
          dir,
        })
      } catch {
        // 半截/损坏的草稿不挡列表
      }
    }
    out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    return out
  }

  async function cancel(agent, { task, batch } = {}) {
    const ctx = await ctxFor(agent)
    const taskId = String(task || '').trim()
    const batchId = String(batch || '').trim()
    if (!TASK_RE.test(taskId)) throw new Error('工作区 id 不合法')
    if (!BATCH_RE.test(batchId)) throw new Error('批次 id 不合法')
    const folder = workspaceOf(ctx.jobs, taskId)
    const dir = join(folder, 'uploads', batchId)
    const existed = existsSync(dir)
    if (existed) rmSync(dir, { recursive: true, force: true })
    return { cancelled: existed }
  }

  // ── 工具后端：brief / submit ─────────────────────────────────────────────

  async function runPlanCommand(ctx, command, plan) {
    const dir = mkdtempSync(join(tmpdir(), `dsh-journal-${command}-`))
    const file = join(dir, 'plan.json')
    try {
      writeFileSync(file, JSON.stringify(plan), 'utf8')
      const result = await runJournal({
        python: ctx.python, repo: ctx.repo, args: [command, file],
        timeoutMs: 300_000, env: { JOURNAL_JOBS_DIR: ctx.jobs },
      })
      if (!result.ok) throw new Error(result.error || `${command} 失败`)
      const value = result.value || {}
      if (value.ok === false) throw new Error(value.error || `${command} 失败`)
      return value
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录 */ }
    }
  }

  async function brief(agent, { task, batch } = {}) {
    const ctx = await ctxFor(agent)
    const { folder, dir, draft } = loadBatch(ctx.jobs, task, batch)
    if (!draft.scan) {
      if (!Array.isArray(draft.files) || !draft.files.length) {
        throw new Error('这批还没有上传文件')
      }
      draft.scan = await runScan(ctx, draft, draft.scan_overrides || {})
      draft.status = 'scanned'
      writeDraft(dir, draft)
    }
    const doc = readTaskDoc(folder)
    const plan = {
      scan: draft.scan,
      files: (draft.files || []).map((item) => ({
        name: item.name, path: item.path, bytes: Number(item.bytes) || 0,
      })),
      workspace: { kinds: taskKinds(doc) },
      task: String(task),
      task_name: String(doc.name || ''),
      batch: String(batch),
      dir,
    }
    return runPlanCommand(ctx, 'intake-brief', plan)
  }

  function cleanMapping(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out = {}
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined || value === null) continue
      const column = String(value).trim()
      if (column) out[String(key).trim()] = column
    }
    return out
  }

  /**
   * AI 提交的结构修正：只接受本批次已扫描到的「文件名!sheet名」，
   * 只覆盖表头起始行（0 基）与表头占几行，不信任任意路径或任意字段。
   */
  function cleanScanOverrides(raw, scan) {
    if (raw === undefined || raw === null) return {}
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('overrides 必须是对象：{"文件名!sheet名": {"header_row": 0基行号, "header_rows": 1或2}}')
    }
    const labels = new Set((Array.isArray(scan?.sheets) ? scan.sheets : [])
      .filter((item) => item && item.file)
      .map((item) => (item.sheet ? `${item.file}!${item.sheet}` : String(item.file))))
    const integerOf = (value) => {
      if (typeof value === 'number') return Number.isInteger(value) ? value : Number.NaN
      if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value)
        return Number.isInteger(parsed) ? parsed : Number.NaN
      }
      return Number.NaN
    }
    const out = {}
    for (const [rawKey, rawValue] of Object.entries(raw)) {
      const key = String(rawKey).trim()
      if (!labels.has(key)) {
        const sample = [...labels].slice(0, 6).join('；')
        throw new Error(`overrides 的键「${key}」不是这批扫描到的表；请用「文件名!sheet名」`
          + `（CSV 等无 sheet 名时只用文件名）。可用示例：${sample || '（先让页面扫描）'}`)
      }
      if (!rawValue || typeof rawValue !== 'object' || Array.isArray(rawValue)) {
        throw new Error(`overrides「${key}」必须是 {"header_row": 0基行号, "header_rows": 1或2}`)
      }
      for (const field of Object.keys(rawValue)) {
        if (!['header_row', 'header_rows'].includes(field)) {
          throw new Error(`overrides「${key}」不支持字段 ${field}；只接受 header_row（0 基）和 header_rows`)
        }
      }
      if (!Object.prototype.hasOwnProperty.call(rawValue, 'header_row')) {
        throw new Error(`overrides「${key}」必须给 header_row（0 基）；只改层数不行`)
      }
      const headerRow = integerOf(rawValue.header_row)
      if (!Number.isInteger(headerRow) || headerRow < 0) {
        throw new Error(`overrides「${key}」的 header_row 必须是 ≥0 的整数（0 基，Excel 第 1 行传 0）`)
      }
      let headerRows = 1
      if (Object.prototype.hasOwnProperty.call(rawValue, 'header_rows')) {
        headerRows = integerOf(rawValue.header_rows)
        if (!Number.isInteger(headerRows) || headerRows < 1 || headerRows > 10) {
          throw new Error(`overrides「${key}」的 header_rows 必须是 1~10 的整数`)
        }
      }
      out[key] = { header_row: headerRow, header_rows: headerRows }
    }
    return out
  }

  function sheetsOfScanGroup(scan, groupId) {
    const groups = Array.isArray(scan?.groups) ? scan.groups : []
    const group = groups.find((item) => String(item.id || '') === groupId)
    if (!group) return []
    const idx = group.group
    return (Array.isArray(scan?.sheets) ? scan.sheets : [])
      .filter((item) => String(item.group_id || '') === groupId
        || (idx !== undefined && item.group === idx))
      .filter((item) => Array.isArray(item.columns) && item.columns.length
        && !item.error)
      .map((item) => ({
        path: String(item.path || ''),
        file: String(item.file || ''),
        sheet: String(item.sheet || ''),
        header_row: Number(item.header_row) || 0,
        header_rows: Math.max(1, Number(item.header_rows) || 1),
        include: true,
      }))
  }

  /**
   * AI 发现表头/层数识别不对时的正规纠错入口：只在本批上传副本上按
   * overrides 重扫，不改原件、不改工作区；新 scan 成为后续 brief / submit
   * 的唯一依据（返回新 brief，group_id 与列都可能变化，必须按新的配）。
   */
  async function rescan(agent, { task, batch, overrides } = {}) {
    const ctx = await ctxFor(agent)
    const { dir, draft } = loadBatch(ctx.jobs, task, batch)
    if (draft.status === 'proposed') {
      throw new Error('这一批已经提交过方案（等待用户确认），不能再重扫；要重配请在页面重新发起或换一批')
    }
    if (!Array.isArray(draft.files) || !draft.files.length) {
      throw new Error('这批还没有上传文件')
    }
    let known = draft.scan
    if (!known) known = await runScan(ctx, draft, draft.scan_overrides || {})
    const clean = cleanScanOverrides(overrides, known)
    const value = await runScan(ctx, draft, clean)
    draft.scan = value
    draft.scan_overrides = clean
    // ask 后 AI 还在同一轮里工作时保持 analyzing，页面轮询才不会把它当成
    // 已经交完；直接调用工具的其它场景按已扫描保存。
    draft.status = draft.status === 'analyzing' ? 'analyzing' : 'scanned'
    draft.proposal = null
    draft.validation = null
    draft.last_errors = []
    draft.error = ''
    writeDraft(dir, draft)
    const result = await brief(agent, { task, batch })
    return { ...result, rescanned: true, scan_overrides: clean }
  }

  async function submit(agent, payload = {}) {
    const task = String(payload?.task || '').trim()
    const batch = String(payload?.batch || '').trim()
    const ctx = await ctxFor(agent)
    const { folder, dir, draft } = loadBatch(ctx.jobs, task, batch)
    if (!Array.isArray(payload?.groups)) {
      throw new Error('要给 groups 数组：[{group_id, kind, mapping, note?}]')
    }
    if (draft.status === 'proposed') {
      throw new Error('这一批已经提交过方案（等待用户确认）；要重配请让用户在页面点「重新让 AI 配置」')
    }
    if (!draft.scan) {
      if (!Array.isArray(draft.files) || !draft.files.length) {
        throw new Error('这批还没有上传文件')
      }
      draft.scan = await runScan(ctx, draft, draft.scan_overrides || {})
      draft.status = 'scanned'
      writeDraft(dir, draft)
    }
    const scan = draft.scan || {}
    const scanGroups = Array.isArray(scan.groups) ? scan.groups : []
    if (!scanGroups.length) {
      throw new Error('扫描没有识别出任何字段组，没法配置；请用户在页面取消或换一批文件')
    }
    const byScan = new Map(scanGroups.map((group) => [String(group.id || ''), group]))
    const ids = scanGroups.map((group) => String(group.id || ''))

    const norm = []
    for (const raw of payload.groups) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        norm.push({ group_id: '', kind: '', mapping: {}, note: '' })
        continue
      }
      const gid = String(raw.group_id ?? raw.groupId ?? '').trim()
      const kind = String(raw.kind ?? '').trim()
      const mapping = cleanMapping(raw.mapping)
      const note = raw.note === undefined || raw.note === null
        ? '' : String(raw.note).trim()
      norm.push({ group_id: gid, kind, mapping, note })
    }

    const planGroups = norm.map((item) => {
      const sg = byScan.get(item.group_id)
      const accounts = Array.isArray(sg?.accounts) ? sg.accounts : []
      let account = null
      if (accounts.length === 1 && !sg?.account_conflict) {
        account = { value: String(accounts[0]?.value || ''), label: String(accounts[0]?.label || '') }
      } else if (sg?.account_by_sheet && accounts.length > 0) {
        // 同一模板对应多个账户：每张表自带标题区账号，读表时逐表取值
        account = {
          value: String(accounts[0]?.value || ''),
          label: String(accounts[0]?.label || ''),
          by_sheet: true,
          values: accounts.map((entry) => String(entry?.value || '')),
        }
      }
      return {
        group_id: item.group_id,
        kind: item.kind,
        mapping: item.mapping,
        columns: Array.isArray(sg?.columns) ? sg.columns.map(String) : [],
        sheets: sg ? sheetsOfScanGroup(scan, item.group_id) : [],
        ...(account ? { account } : {}),
        ...(sg?.direction && !sg?.direction_conflict ? { direction: sg.direction } : {}),
        ...(sg?.party && !sg?.party_conflict ? { party: sg.party } : {}),
      }
    })
    const doc = readTaskDoc(folder)
    const verdict = await tasks.validateIntake(agent, {
      mode: 'submit',
      groups: planGroups,
      legacy: false,
      existingKinds: new Set(taskKinds(doc)),
      requireCover: { ids },
    })
    if (!verdict.ok) {
      const allowedKinds = ['ledger', 'bank', 'purchase', 'ignore']
      const rejected = (verdict.errors || []).map((item) => {
        const gid = String(item.group_id || '')
        const sg = byScan.get(gid)
        const row = { group_id: gid }
        if (item.field) row.field = item.field
        row.code = item.code
        row.message = item.message
        if (sg && ['missing_required', 'unknown_column', 'unknown_field',
          'column_missing', 'mapping_failed', 'date_parse_fail', 'date_parse_low',
          'money_parse_fail', 'money_parse_low', 'required_empty',
          'duplicate_column'].includes(item.code)) {
          row.columns = (sg.columns || []).map(String)
        }
        if (item.code === 'unknown_kind') row.allowed_kinds = allowedKinds
        return row
      })
      draft.last_errors = rejected
      writeDraft(dir, draft)
      return { ok: false, rejected }
    }

    const decided = new Map(norm.map((item) => [item.group_id, item]))
    const proposalGroups = scanGroups.map((sg) => {
      const gid = String(sg.id || '')
      const item = decided.get(gid) || { kind: '', mapping: {}, note: '' }
      const kind = String(item.kind || '').trim()
      return {
        group_id: gid,
        kind,
        mapping: kind === 'ignore' ? {} : cleanMapping(item.mapping),
        note: item.note || '',
      }
    })
    const warnings = verdict.warnings || []
    const perGroup = new Map((verdict.groups || []).map((group) => [
      String(group.group_id || ''), Array.isArray(group.warnings) ? group.warnings : [],
    ]))
    const appliedOverrides = draft.scan_overrides && Object.keys(draft.scan_overrides).length
      ? { ...draft.scan_overrides } : null
    draft.proposal = {
      at: now(), by: 'ai', groups: proposalGroups,
      ...(appliedOverrides ? { scan_overrides: appliedOverrides } : {}),
    }
    draft.validation = { ok: true, errors: [], warnings }
    draft.status = 'proposed'
    draft.last_errors = []
    draft.error = ''
    writeDraft(dir, draft)
    return {
      ok: true,
      accepted: true,
      pending_confirmation: true,
      next: '方案已写入草稿，尚未加入工作区；请回到审计工作台该工作区的「AI 上传」页确认方案并点「加入工作区」。',
      groups: proposalGroups.map((group) => ({
        group_id: group.group_id,
        kind: group.kind,
        mapping: group.mapping,
        warnings: perGroup.get(group.group_id) || [],
      })),
      warnings,
      ...(appliedOverrides ? { scan_overrides: appliedOverrides } : {}),
    }
  }

  return {
    open, saveUpload, scan, ask, state, pending, cancel, brief, rescan, submit,
    // 测试用
    _draftFile: DRAFT_FILE,
    _cleanScanOverrides: cleanScanOverrides,
  }
}
