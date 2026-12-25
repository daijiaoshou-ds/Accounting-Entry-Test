import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  activeAssetsForBrief,
  archiveAsset as archiveFeature,
  assetFilePath,
  collectScripts,
  deleteAsset as deleteFeature,
  listAssets as listFeatureRecords,
  listPendingRuns,
  renderSkillCatalog,
  PENDING_RUNS_DIR,
  RUNS_DIR,
  saveAsset as saveFeatureRecord,
  viewAsset as viewFeatureRecord,
} from './assets.js'
import { killTree, runPython, stderrTail } from './cli.js'

/**
 * 定制模式的运行时与平台验收。
 *
 * 长期只保留 `.labs/` 下的实验区文件：一个功能一个目录；一次会话的运行文件
 * （原件副本、work/、冻结验收、当前答案与最近回执）在保存功能前暂存于
 * `.labs/_runs/<run_id>/`，保存功能时自动移入 `.labs/<功能 slug>/runs/<run_id>/`。
 * 提交成功后程序渲染的交付工作簿写到 `_storage_jobs/deliverables/<run_id>.xlsx`。
 *
 * 一次运行以 lab_xxxxxxxx 标识，用于会话绑定、检查脚本环境变量、运行目录
 * `runs/<run_id>/` 与脚本归集目录 `scripts/<run_id>/`。运行文件可在实验区界面查看、
 * 删除；删除运行不会连带删除已收集到 scripts/ 的脚本。
 */

const ID_RE = /^lab_[a-z0-9]{8,24}$/
const CRIT_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/
const MAX_ANSWER_BYTES = 24 * 1024 * 1024
const DEFAULT_CHECK_TIMEOUT_MS = 180_000
const RENDERER = join(dirname(fileURLToPath(import.meta.url)), 'lab_render.py')
const COLUMN_TYPES = new Set(['text', 'number', 'integer', 'amount', 'boolean', 'date', 'datetime'])

function now() {
  return new Date().toISOString()
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
}

function clip(value, max = 2000) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function inside(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep)
}

function safeOriginalName(rawName) {
  const original = basename(String(rawName || '').replace(/\\/g, '/'))
  const safe = original.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').trim().replace(/[. ]+$/g, '')
  if (!safe || safe === '.' || safe === '..') throw new Error('文件名不合法')
  if (safe.length > 180) {
    const ext = extname(safe).slice(0, 20)
    return `${safe.slice(0, 180 - ext.length)}${ext}`
  }
  return safe
}

function summaryOf(lab) {
  return {
    id: lab.id, name: lab.name, goal: lab.goal, status: lab.status || 'in_progress',
    created_at: lab.created_at, updated_at: lab.updated_at,
    origin: 'custom', session_id: lab.session_id || '',
    source_version: lab.source_version || 0,
    source_count: (lab.sources || []).length,
    acceptance_frozen: !!lab.acceptance_frozen,
    feature_slug: lab.feature_slug || '',
    input_errors: (lab.input_errors || []).length,
    last_receipt_status: lab.last_receipt?.status || '',
  }
}

/** 运行目录里的全部文件（相对路径 + 字节数），供界面运行详情展示；只读，不跟随符号链接。 */
function listRunFiles(dir) {
  const files = []
  const walk = (from, relPath = '', depth = 0) => {
    if (depth > 16 || files.length >= 4000) return
    let entries = []
    try { entries = readdirSync(from, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (files.length >= 4000 || entry.isSymbolicLink()) continue
      const sub = relPath ? `${relPath}/${entry.name}` : entry.name
      const full = join(from, entry.name)
      if (entry.isDirectory()) { walk(full, sub, depth + 1); continue }
      if (!entry.isFile()) continue
      try { files.push({ path: sub, bytes: statSync(full).size }) } catch { /* 并发删除的文件跳过 */ }
    }
  }
  walk(dir)
  files.sort((a, b) => a.path.localeCompare(b.path))
  return files
}

export function createLab({ settings }) {
  async function ctxFor(agent) {
    const repo = await settings.repoFor(agent)
    const jobs = settings.jobsFor(repo)
    const deliverables = typeof settings.labDeliverablesFor === 'function'
      ? settings.labDeliverablesFor(repo, jobs)
      : join(jobs, 'deliverables')
    const root = join(jobs, '.labs')
    return {
      repo, jobs, root, pendingRoot: join(root, PENDING_RUNS_DIR), deliverables,
      python: settings.pythonFor(repo),
    }
  }

  const FEATURE_DIR_RE = /^[a-z][a-z0-9_]{0,47}$/

  function runDirs(ctx) {
    const found = []
    const addBase = (base, scope, slug) => {
      if (!existsSync(base)) return
      let entries
      try { entries = readdirSync(base, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (!entry.isDirectory() || !ID_RE.test(entry.name)) continue
        const dir = join(base, entry.name)
        if (existsSync(join(dir, 'lab.json'))) found.push({ dir, scope, slug, id: entry.name })
      }
    }
    addBase(ctx.pendingRoot, 'pending', '')
    if (existsSync(ctx.root)) {
      let entries = []
      try { entries = readdirSync(ctx.root, { withFileTypes: true }) } catch { /* 实验区根不可读时只找暂存区 */ }
      for (const entry of entries) {
        if (!entry.isDirectory() || !FEATURE_DIR_RE.test(entry.name)) continue
        addBase(join(ctx.root, entry.name, RUNS_DIR), 'feature', entry.name)
      }
    }
    return found
  }

  function locateRun(ctx, id) {
    const value = String(id || '').trim()
    if (!ID_RE.test(value)) throw new Error('运行 id 不合法')
    const pending = join(ctx.pendingRoot, value)
    if (existsSync(join(pending, 'lab.json'))) return { dir: pending, scope: 'pending', slug: '', id: value }
    if (existsSync(ctx.root)) {
      let entries = []
      try { entries = readdirSync(ctx.root, { withFileTypes: true }) } catch { /* 下面统一报找不到 */ }
      for (const entry of entries) {
        if (!entry.isDirectory() || !FEATURE_DIR_RE.test(entry.name)) continue
        const dir = join(ctx.root, entry.name, RUNS_DIR, value)
        if (existsSync(join(dir, 'lab.json'))) return { dir, scope: 'feature', slug: entry.name, id: value }
      }
    }
    throw new Error(`运行 ${value} 不存在或已删除`)
  }

  function prunePendingRoot(ctx) {
    try {
      if (existsSync(ctx.pendingRoot) && readdirSync(ctx.pendingRoot).length === 0) {
        rmSync(ctx.pendingRoot, { recursive: true, force: true })
      }
    } catch { /* 暂存区被并发写入或删除时，下次再清空目录 */ }
  }

  function runtimeDir(ctx, id) {
    return locateRun(ctx, id).dir
  }

  function readLab(dir) {
    return readJson(join(dir, 'lab.json'), null)
  }

  function saveLab(dir, lab) {
    lab.updated_at = now()
    writeJson(join(dir, 'lab.json'), lab)
  }

  function contractOf(dir, lab) {
    if (!lab.acceptance_frozen) return null
    return readJson(join(dir, 'acceptance', 'contract.json'), null)
  }

  function sourceManifest(dir, lab, version = lab.source_version || 0) {
    return (lab.sources || []).filter((item) => Number(item.version) <= Number(version)).map((item) => ({
      id: item.id, name: item.name, version: item.version,
      bytes: item.bytes, sha256: item.sha256, uploaded_at: item.uploaded_at,
      ...(item.origin ? { origin: item.origin } : {}),
      path: join(dir, 'sources', 'files', item.stored_name),
    }))
  }

  function findBound(ctx, sessionId) {
    if (!sessionId) return null
    let best = null
    for (const item of runDirs(ctx)) {
      const lab = readLab(item.dir)
      if (!lab || lab.session_id !== sessionId) continue
      if (!best || String(lab.updated_at || '').localeCompare(String(best.lab.updated_at || '')) > 0) {
        best = { ...item, lab }
      }
    }
    return best
  }

  async function findBySession(agent, sessionId = String(agent?.id || '')) {
    if (!sessionId) return null
    const ctx = await ctxFor(agent)
    const hit = findBound(ctx, String(sessionId))
    return hit ? summaryOf(hit.lab) : null
  }

  /**
   * 一次定制会话首次进入模型步前在 `.labs/_runs/` 建立运行目录并绑定；
   * 保存功能时整体移入 `<功能>/runs/`。会话后续消息沿用同一运行目录，重复调用幂等。
   */
  async function openForSession(agent, { sessionId, preset = 'custom', goal, name } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) throw new Error('定制模式会话缺少 session id，无法建立运行目录')
    const ctx = await ctxFor(agent)
    const old = findBound(ctx, sid)
    if (old) return { ...summaryOf(old.lab), existing: true }
    mkdirSync(ctx.pendingRoot, { recursive: true })
    let id = ''
    for (let i = 0; i < 32; i += 1) {
      const candidate = `lab_${randomBytes(4).toString('hex')}`
      if (!existsSync(join(ctx.pendingRoot, candidate))
        && !runDirs(ctx).some((item) => item.id === candidate)) { id = candidate; break }
    }
    if (!id) throw new Error('生成运行 id 失败')
    const dir = join(ctx.pendingRoot, id)
    for (const sub of ['sources/files', 'work', 'acceptance']) mkdirSync(join(dir, sub), { recursive: true })
    const stamp = now()
    const lab = {
      version: 2, id, name: String(name || '').trim().slice(0, 100) || '定制实验',
      goal: String(goal || '').trim().slice(0, 12000) || '（用户未写出文字目标）',
      status: 'in_progress', created_at: stamp, updated_at: stamp, origin: 'custom',
      session_id: sid, session_preset: String(preset || 'custom'),
      sources: [], source_version: 0, input_errors: [],
      acceptance_frozen: false, feature_slug: '', last_receipt: null,
    }
    writeJson(join(dir, 'lab.json'), lab)
    return { ...summaryOf(lab), existing: false }
  }

  async function recordInputIssue(agent, sessionId, message) {
    const sid = String(sessionId || '').trim()
    if (!sid) return false
    const ctx = await ctxFor(agent)
    const hit = findBound(ctx, sid)
    if (!hit) return false
    hit.lab.input_errors = [...(hit.lab.input_errors || []), {
      at: now(), message: clip(message || '附件留存失败', 1200),
    }].slice(-20)
    saveLab(hit.dir, hit.lab)
    return true
  }

  async function addSource(agent, { lab: id, name, data, origin, uniqueName = false } = {}) {
    const ctx = await ctxFor(agent)
    const dir = runtimeDir(ctx, id)
    const lab = readLab(dir)
    if (lab.acceptance_frozen) throw new Error('验收定义已冻结，本次运行的原件不能再改；请新建会话')
    const originInfo = isObject(origin) ? origin : null
    if (originInfo?.attachment_id) {
      const old = (lab.sources || []).find((item) => item.origin?.session_id === originInfo.session_id
        && item.origin?.attachment_id === originInfo.attachment_id)
      if (old) {
        return {
          ok: true, existing: true,
          source: {
            id: old.id, name: old.name, bytes: old.bytes, sha256: old.sha256,
            version: old.version, path: join(dir, 'sources', 'files', old.stored_name),
            ...(old.origin ? { origin: old.origin } : {}),
          },
        }
      }
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || '')
    if (!buf.length) throw new Error('文件是空的（0 字节），没有可留存的原始内容')
    if (buf.length > 128 * 1024 * 1024) throw new Error('单个文件最多 128MB')
    let safe = safeOriginalName(name)
    if (uniqueName && (lab.sources || []).some((item) => item.name === safe)) {
      const ext = extname(safe)
      const stem = safe.slice(0, safe.length - ext.length)
      let n = 2
      while ((lab.sources || []).some((item) => item.name === `${stem} (${n})${ext}`)) n += 1
      safe = `${stem} (${n})${ext}`
    }
    if ((lab.sources || []).some((item) => item.name === safe)) {
      throw new Error(`已有同名原件「${safe}」：本次运行的原件副本不覆盖，改名后再传`)
    }
    const version = (lab.source_version || 0) + 1
    const sid = `src_${String(version).padStart(4, '0')}`
    const stored = `${sid}__${safe}`
    const target = join(dir, 'sources', 'files', stored)
    writeFileSync(target, buf)
    try { chmodSync(target, 0o444) } catch { /* Windows 下只读位可能不生效，验收前还会复核哈希 */ }
    const source = {
      id: sid, name: safe, stored_name: stored, bytes: buf.length,
      sha256: sha256(buf), version, uploaded_at: now(),
      ...(originInfo ? { origin: originInfo } : {}),
    }
    lab.sources = [...(lab.sources || []), source]
    lab.source_version = version
    saveLab(dir, lab)
    return {
      ok: true, source: {
        id: sid, name: safe, bytes: source.bytes, sha256: source.sha256,
        version, path: target, ...(originInfo ? { origin: originInfo } : {}),
      },
    }
  }

  async function includePaths(agent, { lab: id, paths, note } = {}) {
    const ctx = await ctxFor(agent)
    const dir = runtimeDir(ctx, id)
    if (!Array.isArray(paths) || !paths.length) throw new Error('paths 至少要有一条本机文件路径')
    if (paths.length > 60) throw new Error('一次最多登记 60 条本机文件路径')
    const results = []
    for (const raw of paths) {
      const input = String(raw || '').trim()
      try {
        if (!input || input.includes('\u0000')) throw new Error('路径不合法')
        const full = isAbsolute(input) ? resolve(input) : resolve(ctx.repo, input)
        if (!existsSync(full)) throw new Error('文件不存在')
        if (!statSync(full).isFile()) throw new Error('不是普通文件（目录请指明其中具体文件）')
        const current = readLab(dir)
        if (current.acceptance_frozen) throw new Error('验收定义已冻结，本次运行的原件不能再改；请新建会话')
        const data = readFileSync(full)
        const normalName = basename(full)
        const digest = sha256(data)
        const old = (current.sources || []).find((item) => item.origin?.local_path === full && item.sha256 === digest)
        if (old) {
          results.push({ ok: true, existing: true, path: full, name: old.name, source_id: old.id, sha256: old.sha256 })
          continue
        }
        const added = await addSource(agent, {
          lab: id, name: normalName, data, uniqueName: true,
          origin: {
            kind: 'local_path', local_path: full, provided_as: input,
            session_id: String(agent?.id || ''), ...(note ? { note: clip(note, 500) } : {}),
          },
        })
        results.push({
          ok: true, existing: false, path: full, name: added.source.name,
          source_id: added.source.id, version: added.source.version, sha256: added.source.sha256,
        })
      } catch (error) {
        results.push({ ok: false, path: input, error: error?.message || String(error) })
      }
    }
    return {
      ok: results.some((item) => item.ok),
      included: results.filter((item) => item.ok && !item.existing).length,
      existing: results.filter((item) => item.ok && item.existing).length,
      failed: results.filter((item) => !item.ok).length,
      results,
    }
  }

  function validateCriteriaInput({ criteria, checker_path: checkerPath } = {}) {
    if (!Array.isArray(criteria) || !criteria.length) return ['criteria 至少要有一条验收项']
    if (criteria.length > 80) return ['criteria 最多 80 条，请合并过细的条目']
    const errors = []
    const ids = new Set()
    let needChecker = false
    for (const [index, item] of criteria.entries()) {
      const at = `criteria[${index}]`
      if (!isObject(item)) { errors.push(`${at} 应为对象`); continue }
      const id = String(item.id || '')
      if (!CRIT_RE.test(id)) errors.push(`${at}.id 只允许字母数字、点、下划线、连字符，最长 64`)
      else if (ids.has(id)) errors.push(`${at}.id 重复：${id}`)
      ids.add(id)
      if (!String(item.statement || '').trim()) errors.push(`${at}.statement 必须写清验收要求`)
      else if (String(item.statement).length > 4000) errors.push(`${at}.statement 最长 4000 字`)
      if (!['check', 'review'].includes(item.method)) errors.push(`${at}.method 只能是 check（自动检查）或 review（人工/验收员判断）`)
      if (item.method === 'check') needChecker = true
      if (item.severity !== undefined && !['error', 'warning'].includes(item.severity)) {
        errors.push(`${at}.severity 只能是 error（阻断）或 warning（提示）`)
      }
    }
    if (needChecker && !String(checkerPath || '').trim()) {
      errors.push('有 method=check 的验收项，必须同时给 checker_path（work/ 下的 Python 检查脚本）')
    }
    return errors
  }

  async function registerAcceptance(agent, args = {}) {
    const ctx = await ctxFor(agent)
    const dir = runtimeDir(ctx, args.lab)
    const lab = readLab(dir)
    if (lab.acceptance_frozen) {
      throw new Error('验收定义已冻结，不能直接改写；如需另一种口径请新建会话')
    }
    if (!(lab.sources || []).length) throw new Error('还没有原始文件：先上传资料，再制定验收')
    const errors = validateCriteriaInput(args)
    if (errors.length) throw new Error(errors.join('；'))
    const criteria = args.criteria.map((item) => ({
      id: String(item.id), statement: String(item.statement).trim(),
      method: item.method, severity: item.severity || (item.method === 'review' ? 'warning' : 'error'),
    }))
    const adir = join(dir, 'acceptance')
    mkdirSync(adir, { recursive: true })
    let checker = null
    if (args.checker_path) {
      const work = resolve(dir, 'work')
      const raw = String(args.checker_path).trim()
      if (raw.includes('\u0000')) throw new Error('checker_path 不合法')
      let candidate
      if (raw === 'work' || raw.startsWith('work/') || raw.startsWith('work\\')) candidate = resolve(dir, raw)
      else candidate = resolve(work, raw)
      if (!inside(work, candidate) || extname(candidate).toLowerCase() !== '.py') {
        throw new Error('checker_path 必须是本次运行 work/ 目录内的 .py 文件（例如 work/check.py）')
      }
      if (!existsSync(candidate) || !statSync(candidate).isFile()) {
        throw new Error(`找不到检查脚本：${args.checker_path}`)
      }
      const source = readFileSync(candidate)
      if (!source.length) throw new Error('检查脚本是空文件')
      if (source.length > 2 * 1024 * 1024) throw new Error('检查脚本最多 2MB')
      const frozen = join(adir, 'checker.py')
      writeFileSync(frozen, source)
      checker = { file: 'checker.py', sha256: sha256(source), bytes: source.length }
    }
    const stamp = now()
    const contract = {
      lab_id: lab.id, title: String(args.title || lab.name).trim().slice(0, 200),
      scope: String(args.scope || lab.goal).trim().slice(0, 8000),
      notes: String(args.notes || '').trim().slice(0, 8000),
      criteria, checker, source_version: lab.source_version,
      source_manifest_sha256: sha256(JSON.stringify(sourceManifest(dir, lab))),
      authored_by: 'ai', status: 'self_authored', frozen_at: stamp,
    }
    writeJson(join(dir, 'acceptance', 'contract.json'), contract)
    lab.acceptance_frozen = true
    lab.status = 'acceptance_set'
    saveLab(dir, lab)
    return contract
  }

  function validateAnswer(answer) {
    const errors = []
    const add = (path, message) => { if (errors.length < 40) errors.push({ path, message }) }
    if (!isObject(answer)) return [{ path: '$', message: '答案必须是 JSON 对象' }]
    if (typeof answer.title !== 'string' || !answer.title.trim()) add('title', '必须是标题字符串')
    if (typeof answer.summary !== 'string' || !answer.summary.trim()) add('summary', '必须写结论摘要')
    else if (answer.summary.length > 30000) add('summary', '最长 30000 字')
    for (const key of ['findings', 'limitations', 'assumptions']) {
      if (answer[key] === undefined) continue
      if (!Array.isArray(answer[key]) || answer[key].some((item) => typeof item !== 'string')) {
        add(key, '必须是字符串数组')
      }
    }
    if (answer.tables !== undefined && !isObject(answer.tables)) add('tables', '必须是「表名 → 表」对象')
    const tables = isObject(answer.tables) ? answer.tables : {}
    const tableNames = Object.keys(tables)
    if (tableNames.length > 40) add('tables', '最多 40 张表')
    for (const [name, table] of Object.entries(tables)) {
      const at = `tables.${name}`
      if (!isObject(table)) { add(at, '必须是对象'); continue }
      if (!Array.isArray(table.columns) || !table.columns.length) { add(`${at}.columns`, '必须是非空列定义数组'); continue }
      if (!Array.isArray(table.rows)) { add(`${at}.rows`, '必须是行数组'); continue }
      if (table.rows.length > 200000) add(`${at}.rows`, '最多 200000 行')
      const keys = new Set()
      const cols = []
      for (const [ci, col] of table.columns.entries()) {
        const cat = `${at}.columns[${ci}]`
        if (!isObject(col)) { add(cat, '必须是对象'); continue }
        if (typeof col.key !== 'string' || !col.key) add(`${cat}.key`, '必须是非空字段 key')
        else if (keys.has(col.key)) add(`${cat}.key`, `列 key 重复：${col.key}`)
        else keys.add(col.key)
        if (typeof col.label !== 'string' || !col.label.trim()) add(`${cat}.label`, '必须给人类可读列名')
        if (col.type !== undefined && !COLUMN_TYPES.has(col.type)) add(`${cat}.type`, `不支持的类型 ${JSON.stringify(col.type)}`)
        cols.push(col)
      }
      for (const [ri, row] of table.rows.entries()) {
        const rat = `${at}.rows[${ri}]`
        if (!isObject(row)) { add(rat, '每行必须是对象'); continue }
        for (const key of keys) {
          if (!Object.prototype.hasOwnProperty.call(row, key)) add(`${rat}.${key}`, '缺少该列（空值请显式写 null）')
        }
        for (const [key, value] of Object.entries(row)) {
          if (!keys.has(key)) add(`${rat}.${key}`, '未在 columns 中声明的列')
          else if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
            add(`${rat}.${key}`, '单元格只能是字符串、数字、布尔或 null；嵌套结构请拆表或转成文本')
          } else if (typeof value === 'number' && !Number.isFinite(value)) add(`${rat}.${key}`, '数字必须有限')
        }
      }
    }
    return errors
  }

  function runChecker({ python, cwd, checker, env, timeoutMs }) {
    return new Promise((resolvePromise) => {
      let child
      try {
        child = spawn(python, [checker], {
          cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...env },
        })
      } catch (error) {
        resolvePromise({ ok: false, error: `启动验收脚本失败：${error.message}` })
        return
      }
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise(value)
      }
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => { if (stdout.length < 200000) stdout += chunk })
      child.stderr.on('data', (chunk) => { if (stderr.length < 200000) stderr += chunk })
      child.on('error', (error) => finish({ ok: false, error: `启动验收脚本失败：${error.message}` }))
      child.on('close', (code) => finish({ ok: code === 0, code, stdout, stderr }))
      const timer = setTimeout(() => {
        killTree(child)
        finish({ ok: false, timeout: true, stdout, stderr, error: `验收脚本超时（${Math.round(timeoutMs / 1000)}s）` })
      }, timeoutMs)
      timer.unref?.()
    })
  }

  function readableCheckResults(raw, criteria) {
    let values = raw
    if (isObject(raw) && isObject(raw.results)) values = raw.results
    if (isObject(raw) && Array.isArray(raw.criteria)) values = raw.criteria
    if (Array.isArray(values)) {
      const mapped = {}
      for (const item of values) if (isObject(item) && typeof item.id === 'string') mapped[item.id] = item
      values = mapped
    }
    if (!isObject(values)) return null
    const out = {}
    for (const criterion of criteria) {
      if (criterion.method !== 'check') continue
      const rawItem = Object.prototype.hasOwnProperty.call(values, criterion.id) ? values[criterion.id] : undefined
      if (rawItem === undefined) continue
      let ok = null
      let detail = ''
      let samples = []
      if (typeof rawItem === 'boolean') ok = rawItem
      else if (isObject(rawItem)) {
        if (typeof rawItem.ok === 'boolean') ok = rawItem.ok
        else if (typeof rawItem.pass === 'boolean') ok = rawItem.pass
        detail = clip(rawItem.detail || rawItem.message || '', 6000)
        if (Array.isArray(rawItem.samples)) samples = rawItem.samples.slice(0, 20).map((item) => {
          if (typeof item === 'string') return clip(item, 1000)
          try { return clip(JSON.stringify(item), 1500) } catch { return '' }
        })
      }
      if (typeof ok !== 'boolean') continue
      out[criterion.id] = { ok, detail, samples }
    }
    return out
  }

  function failedReceipt({ lab, contract, answer, status, errors, criteria = [], rendererError = '' }) {
    return {
      ok: false, lab_id: lab.id, status,
      self_authored: true, created_at: now(), structural_errors: errors, criteria,
      passed: criteria.filter((item) => item.outcome === 'pass').length,
      blocking: criteria.filter((item) => ['fail', 'error', 'missing'].includes(item.outcome)).length,
      rendered: false, renderer_error: rendererError,
      answer_title: answer?.title || '', summary: answer?.summary || '',
      contract_title: contract?.title || '',
    }
  }

  async function submit(agent, { lab: id, answer_path: answerPath, note } = {}) {
    const ctx = await ctxFor(agent)
    const dir = runtimeDir(ctx, id)
    const lab = readLab(dir)
    if (!lab.acceptance_frozen) throw new Error('还没有冻结验收定义：先登记这次什么算合格，再提交答案')
    const contract = contractOf(dir, lab)
    if (!contract) throw new Error('验收定义文件不见了，不能提交')
    const work = resolve(dir, 'work')
    const rawPath = String(answerPath || '').trim()
    if (!rawPath) throw new Error('必须给 answer_path（work/ 下的 JSON 答案文件）')
    const candidate = resolve(work, rawPath.replace(/^work[\\/]/, ''))
    if (!inside(work, candidate)) throw new Error('answer_path 必须是本次运行 work/ 目录内的 JSON 文件')
    if (!existsSync(candidate) || !statSync(candidate).isFile()) throw new Error(`找不到答案文件：${answerPath}`)
    if (statSync(candidate).size > MAX_ANSWER_BYTES) throw new Error('答案 JSON 最多 24MB')
    let answer
    try {
      answer = JSON.parse(readFileSync(candidate, 'utf8'))
    } catch (error) {
      throw new Error(`答案不是合法 JSON：${error.message}`)
    }
    const manifest = sourceManifest(dir, lab)
    for (const source of manifest) {
      if (!existsSync(source.path) || sha256(readFileSync(source.path)) !== source.sha256) {
        throw new Error(`原始输入「${source.name}」已被改动或缺失，拒绝验收；每次验收必须对应未变的原件副本`)
      }
    }
    const structural = validateAnswer(answer)
    // 当前提交的答案副本：随本次运行存放，覆盖上一次副本，不建 submissions 历史。
    const answerCopy = join(dir, 'current-answer.json')
    writeJson(answerCopy, answer)
    if (structural.length) {
      const receipt = failedReceipt({ lab, contract, answer, status: 'rejected', errors: structural })
      receipt.note = String(note || '').slice(0, 4000)
      lab.last_receipt = receipt
      lab.status = receipt.status
      saveLab(dir, lab)
      return receipt
    }
    const results = {}
    let checkerError = ''
    const checkExists = contract.criteria.some((item) => item.method === 'check')
    if (checkExists) {
      const checker = join(dir, 'acceptance', contract.checker?.file || 'checker.py')
      if (!existsSync(checker)) checkerError = '冻结的验收脚本缺失'
      else if (sha256(readFileSync(checker)) !== contract.checker.sha256) checkerError = '冻结的验收脚本哈希不符'
      else {
        const resultPath = join(dir, 'check-output.json')
        rmSync(resultPath, { force: true })
        const env = {
          LAB_LAB_ID: lab.id, LAB_LAB_NAME: lab.name, LAB_LAB_DIR: dir,
          LAB_WORK_DIR: work, LAB_ACCEPTANCE_DIR: join(dir, 'acceptance'),
          LAB_SOURCE_DIR: join(dir, 'sources', 'files'),
          LAB_ANSWER_PATH: answerCopy, LAB_SNAPSHOT_DIR: dir, LAB_CHECK_RESULT: resultPath,
        }
        const timeoutMs = Number(settings.labCheckTimeoutMs) > 0 ? Number(settings.labCheckTimeoutMs) : DEFAULT_CHECK_TIMEOUT_MS
        const run = await runChecker({ python: ctx.python, cwd: join(dir, 'acceptance'), checker, env, timeoutMs })
        if (!run.ok) {
          checkerError = run.error || `验收脚本退出码 ${run.code}：${stderrTail(run.stderr || run.stdout)}`
        } else if (!existsSync(resultPath)) {
          checkerError = '验收脚本正常退出，但没有写 LAB_CHECK_RESULT 指定的结果 JSON'
        } else {
          let parsed = null
          try { parsed = JSON.parse(readFileSync(resultPath, 'utf8')) } catch (error) {
            checkerError = `验收脚本写出的结果不是合法 JSON：${error.message}`
          }
          if (parsed && !checkerError) {
            const readable = readableCheckResults(parsed, contract.criteria)
            if (readable) Object.assign(results, readable)
          }
        }
      }
    }
    for (const source of manifest) {
      if (!existsSync(source.path) || sha256(readFileSync(source.path)) !== source.sha256) {
        checkerError = `${checkerError ? `${checkerError}；` : ''}验收期间原始输入「${source.name}」被改动`
      }
    }
    const criteria = contract.criteria.map((criterion) => {
      if (criterion.method === 'review') {
        return { ...criterion, outcome: 'review', detail: '局限记录：这条是 AI 定义的判断项，无法由检查脚本机械验证，也没有冒充自动通过。', samples: [] }
      }
      if (checkerError) return { ...criterion, outcome: 'error', detail: checkerError, samples: [] }
      const hit = results[criterion.id]
      if (!hit) return { ...criterion, outcome: 'missing', detail: '验收脚本没有返回这条 criterion id 的布尔结果 ok。', samples: [] }
      return {
        ...criterion, outcome: hit.ok ? 'pass' : (criterion.severity === 'warning' ? 'warning' : 'fail'),
        detail: hit.detail || (hit.ok ? '通过' : '未通过'), samples: hit.samples || [],
      }
    })
    const rejected = criteria.some((item) => ['fail', 'error', 'missing'].includes(item.outcome))
    const pending = criteria.some((item) => item.outcome === 'review')
    const warned = criteria.some((item) => item.outcome === 'warning')
    const status = rejected ? 'rejected' : pending ? 'needs_review' : warned ? 'accepted_with_warnings' : 'accepted'
    const receipt = {
      ok: !rejected, lab_id: lab.id, status,
      self_authored: true, created_at: now(),
      structural_errors: [], criteria,
      passed: criteria.filter((item) => item.outcome === 'pass').length,
      pending_review: criteria.filter((item) => item.outcome === 'review').length,
      warnings: criteria.filter((item) => item.outcome === 'warning').length,
      blocking: criteria.filter((item) => ['fail', 'error', 'missing'].includes(item.outcome)).length,
      rendered: false, checker_note: checkerError || '',
      answer_title: answer.title, summary: answer.summary,
      contract_title: contract.title,
      ...(note ? { note: String(note).slice(0, 4000) } : {}),
    }
    if (!rejected) {
      const metaPath = join(dir, 'render-meta.json')
      writeJson(metaPath, {
        lab_id: lab.id, lab_name: lab.name, goal: lab.goal,
        created_at: receipt.created_at, contract_title: contract.title, criteria,
      })
      mkdirSync(ctx.deliverables, { recursive: true })
      const renderPath = join(ctx.deliverables, `${lab.id}.xlsx`)
      const tmpPath = join(ctx.deliverables, `.${lab.id}.${process.pid}.${Date.now()}.tmp.xlsx`)
      const render = await runPython({
        python: ctx.python, cwd: ctx.repo, script: RENDERER,
        args: ['--answer', answerCopy, '--meta', metaPath, '--out', tmpPath], timeoutMs: 180_000,
      })
      if (!render.ok || render.value?.ok === false) {
        rmSync(tmpPath, { force: true })
        receipt.status = 'render_failed'
        receipt.ok = false
        receipt.renderer_error = clip(render.error || render.value?.error || '程序渲染工作簿失败', 4000)
      } else {
        rmSync(renderPath, { force: true })
        renameSync(tmpPath, renderPath)
        receipt.rendered = true
        receipt.render = {
          file: `${lab.id}.xlsx`, path: renderPath, bytes: statSync(renderPath).size,
          sheets: render.value?.sheets || [], sha256: sha256(readFileSync(renderPath)),
        }
      }
    }
    receipt.review_required = ['needs_review', 'render_failed'].includes(receipt.status)
    lab.last_receipt = receipt
    lab.status = receipt.status
    saveLab(dir, lab)
    // 已把功能落盘的会话再次提交时，顺手把最新脚本覆盖进该功能的 scripts/<run_id>/。
    if (receipt.ok && lab.feature_slug) {
      try {
        receipt.scripts = collectScripts(ctx.root, lab.feature_slug, lab.id, work)
      } catch { /* 脚本收集失败不影响本次交付；保存功能时还会再收一次 */ }
    }
    return receipt
  }

  async function view(agent, id) {
    const ctx = await ctxFor(agent)
    const located = locateRun(ctx, id)
    const dir = located.dir
    const lab = readLab(dir)
    const contract = contractOf(dir, lab)
    return {
      ...summaryOf(lab),
      scope: located.scope,
      feature_slug: located.scope === 'feature' ? located.slug : '',
      storage: relative(ctx.root, dir).replace(/\\/g, '/'),
      run_dir: dir,
      files: listRunFiles(dir),
      work_dir: join(dir, 'work'),
      sources: sourceManifest(dir, lab),
      input_errors: lab.input_errors || [],
      acceptance: contract,
      last_receipt: lab.last_receipt || null,
    }
  }

  async function remove(agent, id) {
    const ctx = await ctxFor(agent)
    const located = locateRun(ctx, id)
    rmSync(located.dir, { recursive: true, force: true })
    if (located.scope === 'pending') prunePendingRoot(ctx)
    return {
      ok: true, removed: located.id, scope: located.scope, slug: located.slug,
      storage: relative(ctx.root, located.dir).replace(/\\/g, '/'),
    }
  }

  /**
   * 界面管理：查看一次运行（不区分未归属/功能内）。传 slug 时要求它确实在该功能下，
   * 避免前端拿着旧列表删错别处同 id 的运行（运行 id 全局唯一，这里再收紧一道）。
   */
  async function getRunDetail(agent, { run_id: runId, slug } = {}) {
    const ctx = await ctxFor(agent)
    const located = locateRun(ctx, runId)
    const want = String(slug || '').trim()
    if (want && (located.scope !== 'feature' || located.slug !== want)) {
      throw new Error(`运行 ${located.id} 不在功能 ${want} 下；请刷新实验区列表`)
    }
    return view(agent, located.id)
  }

  /**
   * 界面管理：删除一次运行的整个现场目录（原件副本、work、冻结验收、答案与回执）。
   * 只删 runs/<id>/ 或 _runs/<id>/；已收集到 <功能>/scripts/<id>/ 的脚本保留。
   */
  async function deleteRun(agent, { run_id: runId, slug } = {}) {
    const ctx = await ctxFor(agent)
    const located = locateRun(ctx, runId)
    const want = String(slug || '').trim()
    if (want && (located.scope !== 'feature' || located.slug !== want)) {
      throw new Error(`运行 ${located.id} 不在功能 ${want} 下；请刷新实验区列表`)
    }
    const scriptsKept = located.scope === 'feature'
      && existsSync(join(ctx.root, located.slug, 'scripts', located.id))
    rmSync(located.dir, { recursive: true, force: true })
    if (located.scope === 'pending') prunePendingRoot(ctx)
    return {
      ok: true, removed: located.id, scope: located.scope, slug: located.slug,
      storage: relative(ctx.root, located.dir).replace(/\\/g, '/'), scripts_kept: scriptsKept,
    }
  }

  async function brief(agent, { lab: id } = {}) {
    const ctx = await ctxFor(agent)
    const dir = runtimeDir(ctx, id)
    const lab = readLab(dir)
    const contract = contractOf(dir, lab)
    return {
      ok: true, lab: summaryOf(lab),
      sources: sourceManifest(dir, lab),
      work_dir: join(dir, 'work'),
      answer_format: {
        title: '非空标题字符串', summary: '非空结论摘要字符串',
        findings: ['可选：给决策者看的主要结论'],
        limitations: ['可选：局限、待核实事项'],
        assumptions: ['可选：口径或假设'],
        tables: {
          example_table: {
            label: '给表起的显示名',
            columns: [{ key: 'source_row', label: '原始行号', type: 'integer' }, { key: 'status', label: '结论', type: 'text' }],
            rows: [{ source_row: 2, status: '示例：每行显式列出全部列，空值写 null' }],
          },
        },
      },
      acceptance: contract,
      latest_receipt: lab.last_receipt || null,
      feature_slug: lab.feature_slug || '',
      method_assets: activeAssetsForBrief(ctx.root),
      experiment_functions: listFeatureRecords(ctx.root).map((item) => ({
        slug: item.slug, title: item.title, purpose: item.purpose, status: item.status,
      })),
      asset_draft_format: {
        why: '取得成功回执（accepted / accepted_with_warnings / needs_review）后必须调用 journal_custom_asset，把这次真实做成的方法保存到实验区的一个功能目录 `.labs/<function_slug>/`。只写能迁移的目标、流程、经验、呈现和校验，不把本次行号、笔数、金额或命中结果写成规则，也不把当次业务脚本写进方法。'
          + '同一 function_slug 直接覆盖原有的 SKILL.md、经验、呈现规格和机械校验，不保留旧版；目前不做人工审批。',
        function_slug: '必填：功能目录名，小写英文开头，只能小写字母、数字、下划线，如 bank_match。同类任务沿用已有功能的 slug 覆盖补充；新功能另起简洁英文 slug。',
        title: '功能的中文显示名（最多 120 字）；SKILL.md 的英文规范 name 自动由 function_slug 派生（下划线转连字符，如 bank_match → bank-match），不用另传',
        purpose: '这个功能解决什么问题',
        applicability: '何时适用、哪些情况不适用或不能外推',
        materials: '需要哪些资料，各自承担什么角色',
        workflow: '可迁移的处理流程、每一步拿什么/交什么/何时可继续（Markdown 文本）',
        lessons: '从实测得到的判断经验、适用条件、反例与保留事项（Markdown 文本）',
        presentation: {
          tables: [{
            name: 'detail_table', label: '给用户看的表名', description: '这张表放给用户看的字段',
            columns: [{ key: 'trace_no', label: '流水号', type: 'text', format: '', note: '列含义' }],
          }],
        },
        checks: [{ id: 'coverage_once', statement: '每条原始记录恰好覆盖一次，可复算且不写死本次数量。' }],
        note: '这次覆盖保存的说明（可选）',
      },
      input_errors: lab.input_errors || [],
    }
  }

  /**
   * AI 保存可复用方法：直接覆盖 `.labs/<function_slug>/` 的方法文件，不保留版本，
   * 把本次运行 work/ 下写过的业务脚本收集到 `<slug>/scripts/<run_id>/`，
   * 并把运行现场从 `_runs/<run_id>/` 整体归入 `<slug>/runs/<run_id>/`。
   */
  async function saveAssetDraft(agent, args = {}) {
    const ctx = await ctxFor(agent)
    const dir = runtimeDir(ctx, args.lab)
    const lab = readLab(dir)
    const provided = String(args.function_slug || '').trim()
    let slug = provided
    if (lab.feature_slug) {
      if (provided && provided !== lab.feature_slug) {
        throw new Error(`当前会话已保存到功能目录 ${lab.feature_slug}；再次保存请沿用同一个 function_slug，不要另起目录`)
      }
      slug = lab.feature_slug
    }
    if (!slug) throw new Error('保存新功能必须传 function_slug：小写英文目录名，例如 bank_match')
    const { title, note, lab: _ignore, function_slug: _ignoreSlug, ...content } = args
    const saved = saveFeatureRecord(ctx.root, {
      slug, title, content, author: 'ai', note,
      source: {
        run_id: lab.id, session_id: lab.session_id || '',
        receipt_status: lab.last_receipt?.status || '',
      },
    })
    let scripts
    try {
      scripts = collectScripts(ctx.root, slug, lab.id, join(dir, 'work'))
    } catch (error) {
      scripts = { run_id: lab.id, files: [], count: 0, bytes: 0, error: error?.message || String(error) }
    }
    lab.feature_slug = slug
    // 运行现场归到功能目录下：collectScripts 先读原 work；随后整体 rename 到 runs/<run_id>/，
    // 最后把 lab.json 写到新位置并标记归属。rename 在同一 jobs 卷内是原子操作；若移动失败，
    // 方法文件已保存、运行仍在 _runs/，再次保存会重试移动。
    const located = locateRun(ctx, lab.id)
    let finalDir = located.dir
    if (located.scope === 'feature' && located.slug !== slug) {
      throw new Error(`运行 ${lab.id} 已归在功能 ${located.slug} 下，不能再归到 ${slug}`)
    }
    if (located.scope === 'pending') {
      const targetDir = join(ctx.root, slug, RUNS_DIR, lab.id)
      if (existsSync(targetDir)) throw new Error(`目标运行目录已存在：${slug}/runs/${lab.id}`)
      mkdirSync(dirname(targetDir), { recursive: true })
      renameSync(located.dir, targetDir)
      finalDir = targetDir
      prunePendingRoot(ctx)
    }
    saveLab(finalDir, lab)
    const asset = listFeatureRecords(ctx.root).find((item) => item.slug === slug) || saved.asset
    return { ok: true, asset, replaced: saved.replaced, scripts }
  }

  /** 实验区页面管理面：一份功能目录就是一份方法，不再有资产/功能框两级和版本历史。 */
  async function listAssetLibrary(agent) {
    const ctx = await ctxFor(agent)
    return { assets: listFeatureRecords(ctx.root), pending_runs: listPendingRuns(ctx.root) }
  }

  async function skillCatalog(agent) {
    const ctx = await ctxFor(agent)
    return renderSkillCatalog(ctx.root)
  }

  async function getAsset(agent, slug) {
    const ctx = await ctxFor(agent)
    return viewFeatureRecord(ctx.root, slug)
  }

  async function saveAssetHuman(agent, { slug, title, content, note } = {}) {
    const ctx = await ctxFor(agent)
    const saved = saveFeatureRecord(ctx.root, { slug, title, content, author: 'human', note })
    return { ...saved, asset_view: viewFeatureRecord(ctx.root, saved.asset.slug) }
  }

  async function archiveAsset(agent, { slug, archived = true } = {}) {
    const ctx = await ctxFor(agent)
    return archiveFeature(ctx.root, slug, { archived })
  }

  async function deleteAsset(agent, slug) {
    const ctx = await ctxFor(agent)
    return deleteFeature(ctx.root, slug)
  }

  async function downloadAsset(agent, { slug, file } = {}) {
    const ctx = await ctxFor(agent)
    return assetFilePath(ctx.root, slug, { file })
  }

  return {
    openForSession, findBySession, recordInputIssue, addSource, includePaths,
    registerAcceptance, submit, brief, view, remove, getRunDetail, deleteRun, skillCatalog,
    saveAssetDraft, listAssetLibrary, getAsset, saveAssetHuman,
    archiveAsset, deleteAsset, downloadAsset,
    _validateAnswer: validateAnswer, _readableCheckResults: readableCheckResults,
  }
}
