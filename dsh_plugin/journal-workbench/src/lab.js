import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  activeAssetsForBrief,
  archiveAsset as archiveAssetRecord,
  assetFilePath,
  deleteAsset as deleteAssetRecord,
  listAssets as listAssetRecords,
  listFunctions as listFunctionRecords,
  renderSkillCatalog,
  restoreVersion,
  saveAsset as saveAssetRecord,
  viewAsset as viewAssetRecord,
} from './assets.js'
import { killTree, runPython, stderrTail } from './cli.js'

/**
 * 实验区：AI 决定怎么做、交什么答案；平台负责原件、留痕、验收和 Excel 渲染。
 *
 * 这里刻意不 import features/*，也不读写 task.json。普通工作区的字段契约、映射和
 * 固定管线保持原样；实验区只有四类持久事实：
 *   sources/     原件副本（只增不减，验收前锁定）
 *   work/        AI 的自由工作目录（草稿、脚本）
 *   acceptance/  冻结的验收定义与执行脚本快照
 *   submissions/ 每次答案、检查回执；通过／待复核的由程序渲染到 renders/
 *
 * AI 交的是 JSON“答案对象”，不是 xlsx。程序用 lab_render.py 生成工作簿，工作簿
 * 永远可丢弃、可重建，不是验收的事实源。
 */

const ID_RE = /^lab_[a-z0-9]{8,24}$/
const SUB_RE = /^s\d{4,}$/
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
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, path)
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

function receiptSummary(receipt) {
  if (!receipt || typeof receipt !== 'object') return null
  return {
    status: receipt.status || '',
    pending_review: Number(receipt.pending_review || 0),
    warnings: Number(receipt.warnings || 0),
  }
}

function summaryOf(lab, lastReceipt = null) {
  const last = lab.last_submission || ''
  return {
    id: lab.id, name: lab.name, goal: lab.goal, status: lab.status || 'draft',
    created_at: lab.created_at, updated_at: lab.updated_at,
    origin: lab.origin || 'workbench', session_id: lab.session_id || '',
    asset_id: lab.asset_id || '',
    source_version: lab.source_version || 0,
    source_count: (lab.sources || []).length,
    acceptance_version: lab.acceptance_version || 0,
    submission_count: (lab.submissions || []).length,
    last_submission: last,
    // 列表卡也据此显示“实际有几条待复核/提示”，不要拿 1 条兜底去猜多准则回执。
    last_receipt: receiptSummary(lastReceipt),
  }
}

export function createLab({ settings }) {
  async function ctxFor(agent) {
    const repo = await settings.repoFor(agent)
    const jobs = settings.jobsFor(repo)
    return {
      repo, jobs, root: join(jobs, '.labs'), python: settings.pythonFor(repo),
    }
  }

  function labDir(root, id) {
    const value = String(id || '').trim()
    if (!ID_RE.test(value)) throw new Error('实验 id 不合法')
    const dir = join(root, value)
    if (!existsSync(join(dir, 'lab.json'))) throw new Error(`实验 ${value} 不存在`)
    return dir
  }

  function readLab(dir) {
    return readJson(join(dir, 'lab.json'), null)
  }

  function saveLab(dir, lab) {
    lab.updated_at = now()
    writeJson(join(dir, 'lab.json'), lab)
  }

  function contractOf(dir, lab) {
    if (!lab.acceptance_version) return null
    return readJson(join(dir, 'acceptance', `a${String(lab.acceptance_version).padStart(4, '0')}`, 'contract.json'), null)
  }

  function libraryOf(root) {
    return readJson(join(root, 'library.json'), { version: 1, lessons: [] })
  }

  function sourceManifest(dir, lab, version = lab.source_version || 0) {
    return (lab.sources || []).filter((item) => Number(item.version) <= Number(version)).map((item) => ({
      id: item.id, name: item.name, version: item.version,
      bytes: item.bytes, sha256: item.sha256, uploaded_at: item.uploaded_at,
      ...(item.origin ? { origin: item.origin } : {}),
      path: join(dir, 'sources', 'files', item.stored_name),
    }))
  }

  async function list(agent) {
    const ctx = await ctxFor(agent)
    if (!existsSync(ctx.root)) return { labs: [] }
    const labs = []
    for (const name of readdirSync(ctx.root)) {
      if (!ID_RE.test(name)) continue
      const lab = readLab(join(ctx.root, name))
      if (!lab) continue
      const receipt = lab.last_submission
        ? readJson(join(ctx.root, name, 'submissions', lab.last_submission, 'receipt.json'), null) : null
      labs.push(summaryOf(lab, receipt))
    }
    labs.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
    return { labs }
  }

  async function createRecord(agent, { name, goal, origin, status, sessionId, preset } = {}) {
    const cleanName = String(name || '').trim()
    const cleanGoal = String(goal || '').trim()
    if (!cleanName) throw new Error('请给实验起个名字')
    if (cleanName.length > 100) throw new Error('实验名称最多 100 字')
    if (!cleanGoal) throw new Error('请写清这次要达到什么目标')
    if (cleanGoal.length > 12000) throw new Error('目标最多 12000 字')
    const ctx = await ctxFor(agent)
    mkdirSync(ctx.root, { recursive: true })
    mkdirSync(join(ctx.root, 'lessons'), { recursive: true })
    let id = ''
    for (let i = 0; i < 32; i += 1) {
      const candidate = `lab_${randomBytes(4).toString('hex')}`
      if (!existsSync(join(ctx.root, candidate))) { id = candidate; break }
    }
    if (!id) throw new Error('生成实验 id 失败')
    const dir = join(ctx.root, id)
    for (const sub of ['sources/files', 'work', 'acceptance', 'submissions', 'renders']) {
      mkdirSync(join(dir, sub), { recursive: true })
    }
    const stamp = now()
    const lab = {
      version: 1, id, name: cleanName, goal: cleanGoal, status: status || 'draft',
      created_at: stamp, updated_at: stamp, source_version: 0, sources: [],
      acceptance_version: 0, submissions: [], last_submission: '', promoted: [],
      origin: origin || 'workbench',
      ...(sessionId ? { session_id: String(sessionId), session_preset: String(preset || 'custom') } : {}),
    }
    writeJson(join(dir, 'lab.json'), lab)
    return summaryOf(lab)
  }

  async function create(agent, { name, goal } = {}) {
    return createRecord(agent, { name, goal })
  }

  function findBound(root, sessionId) {
    if (!sessionId || !existsSync(root)) return null
    for (const name of readdirSync(root)) {
      if (!ID_RE.test(name)) continue
      const dir = join(root, name)
      const lab = readLab(dir)
      if (lab?.session_id === sessionId) return { dir, lab }
    }
    return null
  }

  async function findBySession(agent, sessionId = String(agent?.id || '')) {
    if (!sessionId) return null
    const ctx = await ctxFor(agent)
    const hit = findBound(ctx.root, String(sessionId))
    return hit ? summaryOf(hit.lab) : null
  }

  /**
   * 定制模式会话第一次真正开始干活时由平台建账。一个会话只有一份实验；
   * 恢复同一会话仍拿回原来的实验，不因多次 pre-step 重复建账。
   */
  async function openForSession(agent, { sessionId, preset = 'custom', goal, name } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid) throw new Error('定制模式会话缺少 session id，无法落盘实验')
    const ctx = await ctxFor(agent)
    const old = findBound(ctx.root, sid)
    if (old) return { ...summaryOf(old.lab), existing: true }
    const cleanGoal = String(goal || '').trim().slice(0, 12000) || '（用户未写出文字目标）'
    const cleanName = String(name || '').trim().slice(0, 100) || '定制实验'
    const created = await createRecord(agent, {
      name: cleanName, goal: cleanGoal, origin: 'custom', status: 'in_progress',
      sessionId: sid, preset,
    })
    return { ...created, existing: false }
  }

  async function recordInputIssue(agent, sessionId, message) {
    const sid = String(sessionId || '').trim()
    if (!sid) return false
    const ctx = await ctxFor(agent)
    const hit = findBound(ctx.root, sid)
    if (!hit) return false
    hit.lab.input_errors = [...(hit.lab.input_errors || []), {
      at: now(), message: clip(message || '附件留存失败', 1200),
    }].slice(-20)
    saveLab(hit.dir, hit.lab)
    return true
  }

  async function addSource(agent, { lab: id, name, data, origin, uniqueName = false } = {}) {
    const ctx = await ctxFor(agent)
    const dir = labDir(ctx.root, id)
    const lab = readLab(dir)
    if (lab.acceptance_version) throw new Error('验收定义已冻结，输入快照不能再改；请新建实验')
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
      throw new Error(`已有同名原件「${safe}」：原件快照不覆盖，改名后再传`)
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

  /**
   * 把用户在会话里点名的本机文件收进同一份不可变原件区。原生附件由定制模式
   * 接线直接读附件服务；这里是“资料在工作目录/磁盘上”的入口，仍以字节副本留档，
   * 不把外部路径当成永久证据。逐个文件报结果：一个路径坏了不掩盖其余已留存项。
   */
  async function includePaths(agent, { lab: id, paths, note } = {}) {
    const ctx = await ctxFor(agent)
    const dir = labDir(ctx.root, id)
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
        if (current.acceptance_version) throw new Error('验收定义已冻结，输入快照不能再改；请新建实验')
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
    const dir = labDir(ctx.root, args.lab)
    const lab = readLab(dir)
    if (lab.acceptance_version) {
      throw new Error('验收定义已冻结，不能直接改写；如需另一种口径请新建实验')
    }
    if (!(lab.sources || []).length) throw new Error('还没有原始文件：先上传资料，再制定验收')
    const errors = validateCriteriaInput(args)
    if (errors.length) throw new Error(errors.join('；'))
    const criteria = args.criteria.map((item) => ({
      id: String(item.id), statement: String(item.statement).trim(),
      method: item.method, severity: item.severity || (item.method === 'review' ? 'warning' : 'error'),
    }))
    const version = 1
    const adir = join(dir, 'acceptance', 'a0001')
    mkdirSync(adir, { recursive: true })
    let checker = null
    if (args.checker_path) {
      const work = resolve(dir, 'work')
      const raw = String(args.checker_path).trim()
      if (raw.includes('\u0000')) throw new Error('checker_path 不合法')
      let candidate
      if (raw === 'work' || raw.startsWith('work/') || raw.startsWith('work\\')) candidate = resolve(dir, raw)
      else if (raw === 'checker.py') candidate = resolve(work, raw)
      else candidate = resolve(work, raw)
      if (!inside(work, candidate) || extname(candidate).toLowerCase() !== '.py') {
        throw new Error('checker_path 必须是实验 work/ 目录内的 .py 文件（例如 work/check.py）')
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
      version, lab_id: lab.id, title: String(args.title || lab.name).trim().slice(0, 200),
      scope: String(args.scope || lab.goal).trim().slice(0, 8000),
      notes: String(args.notes || '').trim().slice(0, 8000),
      criteria, checker, source_version: lab.source_version, source_manifest_sha256: sha256(JSON.stringify(sourceManifest(dir, lab))),
      authored_by: 'ai', status: 'self_authored', frozen_at: stamp,
    }
    writeJson(join(adir, 'contract.json'), contract)
    lab.acceptance_version = version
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

  /**
   * 每次提交自动留一份当时 work/ 里的小脚本/说明快照。AI 可以继续改草稿、
   * 清理临时目录，但已经交过的版本总带着当时的过程代码；大数据和临时 xlsx 不进档。
   */
  function snapshotWork(dir, sdir) {
    const src = join(dir, 'work')
    const dst = join(sdir, 'work')
    const keep = new Set(['.py', '.sql', '.js', '.mjs', '.sh', '.ps1', '.md', '.txt'])
    const skipDirs = new Set(['__pycache__', '.git', 'node_modules', '.venv', 'renders'])
    const files = []
    let total = 0
    const walk = (from, rel = '', depth = 0) => {
      if (depth > 4 || !existsSync(from)) return
      for (const entry of readdirSync(from, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue
        const sub = rel ? join(rel, entry.name) : entry.name
        const full = join(from, entry.name)
        if (entry.isDirectory()) {
          if (!skipDirs.has(entry.name)) walk(full, sub, depth + 1)
          continue
        }
        if (!entry.isFile() || !keep.has(extname(entry.name).toLowerCase())) continue
        if (files.length >= 80 || total >= 8 * 1024 * 1024) continue
        const size = statSync(full).size
        if (size > 2 * 1024 * 1024 || total + size > 8 * 1024 * 1024) continue
        const out = join(dst, sub)
        mkdirSync(dirname(out), { recursive: true })
        copyFileSync(full, out)
        files.push({ path: sub.replace(/\\/g, '/'), bytes: size, sha256: sha256(readFileSync(full)) })
        total += size
      }
    }
    walk(src)
    if (files.length) mkdirSync(dst, { recursive: true })
    return { captured_at: now(), files: files.sort((a, b) => a.path.localeCompare(b.path)), bytes: total }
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

  function failedReceipt({ lab, sid, contract, answer, status, errors, criteria = [], rendererError = '' }) {
    return {
      ok: false, lab_id: lab.id, submission_id: sid, status,
      acceptance_version: contract?.version || 0, self_authored: true,
      created_at: now(), structural_errors: errors, criteria,
      passed: criteria.filter((item) => item.outcome === 'pass').length,
      blocking: criteria.filter((item) => item.outcome === 'fail' || item.outcome === 'error' || item.outcome === 'missing').length,
      rendered: false, renderer_error: rendererError,
      answer_title: answer?.title || '', summary: answer?.summary || '',
    }
  }

  async function submit(agent, { lab: id, answer_path: answerPath, note } = {}) {
    const ctx = await ctxFor(agent)
    const dir = labDir(ctx.root, id)
    const lab = readLab(dir)
    if (!lab.acceptance_version) throw new Error('还没有冻结验收定义：先登记这次什么算合格，再提交答案')
    const contract = contractOf(dir, lab)
    if (!contract) throw new Error('验收定义文件不见了，不能提交')
    const work = resolve(dir, 'work')
    const rawPath = String(answerPath || '').trim()
    if (!rawPath) throw new Error('必须给 answer_path（work/ 下的 JSON 答案文件）')
    const candidate = resolve(work, rawPath.replace(/^work[\\/]/, ''))
    if (!inside(work, candidate)) throw new Error('answer_path 必须是实验 work/ 目录内的 JSON 文件')
    if (!existsSync(candidate) || !statSync(candidate).isFile()) throw new Error(`找不到答案文件：${answerPath}`)
    if (statSync(candidate).size > MAX_ANSWER_BYTES) throw new Error('答案 JSON 最多 24MB')
    let answer
    try {
      answer = JSON.parse(readFileSync(candidate, 'utf8'))
    } catch (error) {
      throw new Error(`答案不是合法 JSON：${error.message}`)
    }
    const seq = (lab.submissions || []).length + 1
    const sid = `s${String(seq).padStart(4, '0')}`
    const sdir = join(dir, 'submissions', sid)
    mkdirSync(sdir, { recursive: true })
    const workFiles = snapshotWork(dir, sdir)
    const a1 = join(dir, 'acceptance', `a${String(contract.version).padStart(4, '0')}`)
    const manifest = sourceManifest(dir, lab)
    for (const source of manifest) {
      if (!existsSync(source.path) || sha256(readFileSync(source.path)) !== source.sha256) {
        throw new Error(`原始输入「${source.name}」已被改动或缺失，拒绝验收；每次验收必须对应未变的原件快照`)
      }
    }
    const structural = validateAnswer(answer)
    const answerCopy = join(sdir, 'answer.json')
    writeJson(answerCopy, answer)
    writeJson(join(sdir, 'inputs.json'), {
      lab_id: lab.id, source_version: lab.source_version, source_manifest_sha256: sha256(JSON.stringify(manifest)),
      answer_sha256: sha256(readFileSync(answerCopy)), acceptance_version: contract.version, note: String(note || '').slice(0, 4000),
      work_files: workFiles.files,
    })
    if (structural.length) {
      const receipt = failedReceipt({ lab, sid, contract, answer, status: 'rejected', errors: structural })
      writeJson(join(sdir, 'receipt.json'), receipt)
      lab.submissions.push({ id: sid, created_at: receipt.created_at, status: receipt.status, answer_sha256: sha256(readFileSync(answerCopy)) })
      lab.last_submission = sid
      lab.status = receipt.status
      saveLab(dir, lab)
      return receipt
    }
    const results = {}
    let checkerError = ''
    const checkExists = contract.criteria.some((item) => item.method === 'check')
    if (checkExists) {
      const checker = join(a1, contract.checker?.file || 'checker.py')
      if (!existsSync(checker)) checkerError = '冻结的验收脚本缺失'
      else if (sha256(readFileSync(checker)) !== contract.checker.sha256) checkerError = '冻结的验收脚本哈希不符'
      else {
        const resultPath = join(sdir, 'check-output.json')
        const env = {
          LAB_LAB_ID: lab.id, LAB_LAB_NAME: lab.name, LAB_LAB_DIR: dir,
          LAB_WORK_DIR: work, LAB_ACCEPTANCE_DIR: a1, LAB_SOURCE_DIR: join(dir, 'sources', 'files'),
          LAB_ANSWER_PATH: answerCopy, LAB_SNAPSHOT_DIR: sdir, LAB_CHECK_RESULT: resultPath,
        }
        const timeoutMs = Number(settings.labCheckTimeoutMs) > 0 ? Number(settings.labCheckTimeoutMs) : DEFAULT_CHECK_TIMEOUT_MS
        const run = await runChecker({ python: ctx.python, cwd: a1, checker, env, timeoutMs })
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
    let receipt = {
      ok: !rejected, lab_id: lab.id, submission_id: sid, status,
      acceptance_version: contract.version, self_authored: true, created_at: now(),
      structural_errors: [], criteria,
      passed: criteria.filter((item) => item.outcome === 'pass').length,
      pending_review: criteria.filter((item) => item.outcome === 'review').length,
      warnings: criteria.filter((item) => item.outcome === 'warning').length,
      blocking: criteria.filter((item) => ['fail', 'error', 'missing'].includes(item.outcome)).length,
      rendered: false, checker_note: checkerError || '',
      answer_title: answer.title, summary: answer.summary,
    }
    if (!rejected) {
      const renderPath = join(dir, 'renders', `${sid}.xlsx`)
      const metaPath = join(sdir, 'render-meta.json')
      writeJson(metaPath, {
        lab_id: lab.id, lab_name: lab.name, goal: lab.goal, submission_id: sid,
        status, created_at: receipt.created_at, contract_title: contract.title, criteria,
      })
      const render = await runPython({
        python: ctx.python, cwd: ctx.repo, script: RENDERER,
        args: ['--answer', answerCopy, '--meta', metaPath, '--out', renderPath], timeoutMs: 180_000,
      })
      if (!render.ok || render.value?.ok === false) {
        receipt.status = 'render_failed'
        receipt.ok = false
        receipt.renderer_error = clip(render.error || render.value?.error || '程序渲染工作簿失败', 4000)
        rmSync(renderPath, { force: true })
      } else {
        receipt.rendered = true
        receipt.render = { file: `${sid}.xlsx`, bytes: statSync(renderPath).size, sheets: render.value?.sheets || [], sha256: sha256(readFileSync(renderPath)) }
      }
    }
    receipt.review_required = ['needs_review', 'render_failed'].includes(receipt.status)
    writeJson(join(sdir, 'receipt.json'), receipt)
    lab.submissions.push({ id: sid, created_at: receipt.created_at, status: receipt.status, answer_sha256: sha256(readFileSync(answerCopy)), rendered: receipt.rendered })
    lab.last_submission = sid
    lab.status = receipt.status
    saveLab(dir, lab)
    return receipt
  }

  async function view(agent, id) {
    const ctx = await ctxFor(agent)
    const dir = labDir(ctx.root, id)
    const lab = readLab(dir)
    const contract = contractOf(dir, lab)
    const submissions = (lab.submissions || []).map((item) => {
      const sdir = join(dir, 'submissions', item.id)
      const receipt = readJson(join(sdir, 'receipt.json'), null)
      const render = join(dir, 'renders', `${item.id}.xlsx`)
      return {
        ...item, receipt,
        render_exists: existsSync(render),
        answer_exists: existsSync(join(sdir, 'answer.json')),
        has_checker: existsSync(join(sdir, 'check-output.json')),
      }
    })
    return {
      ...summaryOf(lab),
      work_dir: join(dir, 'work'),
      sources: sourceManifest(dir, lab),
      input_errors: lab.input_errors || [],
      acceptance: contract,
      submissions,
      asset: lab.asset_id ? (listAssetRecords(ctx.root).find((item) => item.id === lab.asset_id) || null) : null,
      promoted: lab.promoted || [],
      library_count: (libraryOf(ctx.root).lessons || []).length,
    }
  }

  async function remove(agent, id) {
    const ctx = await ctxFor(agent)
    const dir = labDir(ctx.root, id)
    rmSync(dir, { recursive: true, force: true })
    return { ok: true, removed: id }
  }

  async function library(agent) {
    const ctx = await ctxFor(agent)
    return libraryOf(ctx.root)
  }

  async function promote(agent, { lab: id, criterion_id: criterionId, note } = {}) {
    const ctx = await ctxFor(agent)
    const dir = labDir(ctx.root, id)
    const lab = readLab(dir)
    const contract = contractOf(dir, lab)
    if (!contract) throw new Error('还没有验收定义可沉淀')
    const criterion = contract.criteria.find((item) => item.id === criterionId)
    if (!criterion) throw new Error(`找不到验收项 ${criterionId}`)
    const lib = libraryOf(ctx.root)
    const old = (lib.lessons || []).find((item) => item.source?.lab_id === lab.id && item.criterion_id === criterion.id)
    if (old) return { ok: true, lesson: old, existing: true }
    // 看重这个实验的全部提交，而不是只看最后一版：某条准则曾在真实回执中通过，
    // 就足以把“它值得沉淀”的候选交给人；后续版本失败不抹掉这条证据。
    let receipt = null
    for (const submission of [...(lab.submissions || [])].reverse()) {
      const candidate = readJson(join(dir, 'submissions', submission.id, 'receipt.json'), null)
      if (candidate?.criteria?.some((item) => item.id === criterion.id && item.outcome === 'pass')) {
        receipt = candidate
        break
      }
    }
    if (!receipt) throw new Error('这条验收项还没有一次通过的验收回执，不能作为好经验沉淀')
    mkdirSync(ctx.root, { recursive: true })
    const lessonId = `les_${randomBytes(4).toString('hex')}`
    let checkerFile = ''
    if (contract.checker) {
      mkdirSync(join(ctx.root, 'lessons'), { recursive: true })
      const src = join(dir, 'acceptance', 'a0001', 'checker.py')
      if (existsSync(src)) {
        checkerFile = `${lessonId}.py`
        writeFileSync(join(ctx.root, 'lessons', checkerFile), readFileSync(src))
      }
    }
    const lesson = {
      id: lessonId, criterion_id: criterion.id, title: contract.title, statement: criterion.statement,
      applies_to: contract.scope || contract.title, notes: String(note || contract.notes || '').slice(0, 8000),
      method: criterion.method, severity: criterion.severity,
      source: { lab_id: lab.id, lab_name: lab.name, answer_title: receipt.answer_title || '' },
      checker: checkerFile ? { file: checkerFile, sha256: contract.checker.sha256 } : null,
      confirmed_by: 'human', confirmed_at: now(),
    }
    lib.version = 1
    lib.lessons = [...(lib.lessons || []), lesson]
    writeJson(join(ctx.root, 'library.json'), lib)
    lab.promoted = [...(lab.promoted || []).filter((item) => item.criterion_id !== criterion.id), {
      criterion_id: criterion.id, lesson_id: lessonId, at: lesson.confirmed_at,
    }]
    saveLab(dir, lab)
    return { ok: true, lesson, existing: false }
  }

  async function deleteLesson(agent, lessonId) {
    const ctx = await ctxFor(agent)
    if (!/^les_[a-z0-9]{8}$/.test(String(lessonId || ''))) throw new Error('经验 id 不合法')
    const lib = libraryOf(ctx.root)
    const hit = (lib.lessons || []).find((item) => item.id === lessonId)
    if (!hit) throw new Error('找不到这条验收经验')
    lib.lessons = lib.lessons.filter((item) => item.id !== lessonId)
    writeJson(join(ctx.root, 'library.json'), lib)
    if (hit.checker?.file) rmSync(join(ctx.root, 'lessons', hit.checker.file), { force: true })
    return { ok: true, removed: lessonId }
  }

  async function brief(agent, { lab: id } = {}) {
    const ctx = await ctxFor(agent)
    const dir = labDir(ctx.root, id)
    const lab = readLab(dir)
    const contract = contractOf(dir, lab)
    const latest = lab.last_submission
      ? readJson(join(dir, 'submissions', lab.last_submission, 'receipt.json'), null) : null
    const lessons = (libraryOf(ctx.root).lessons || []).slice(-30).reverse().map((item) => ({
      id: item.id, title: item.title, statement: item.statement, applies_to: item.applies_to,
      notes: item.notes, method: item.method,
      checker_file: item.checker?.file ? join(ctx.root, 'lessons', item.checker.file) : '',
    }))
    return {
      ok: true, lab: summaryOf(lab),
      sources: sourceManifest(dir, lab).map(({ path, ...rest }) => ({ ...rest, path })),
      work_dir: dir && join(dir, 'work'),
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
      latest_receipt: latest,
      acceptance_library: lessons,
      method_assets: activeAssetsForBrief(ctx.root),
      experiment_functions: listFunctionRecords(ctx.root).map((item) => ({
        id: item.id, title: item.title, purpose: item.purpose, asset_count: item.asset_count,
      })),
      asset_draft_format: {
        why: '取得成功回执（accepted / accepted_with_warnings / needs_review）后必须把这次真实做成的方法提交为可复用资产。只写能迁移的目标、流程、经验、呈现和校验，'
          + '不把本次行号、笔数、金额或命中结果写成规则，不固化当次业务脚本。平台保存后立即生效，'
          + '自动归入实验区的对应功能框，不需要人工审批。',
        function_id: '可选：若实验区已有同一类功能框，优先从 experiment_functions 选它的 id，和它已有的相关资产放在一起。',
        function_name: '可选：要新建功能框时给用户看的简洁功能名，例如 银行流水匹配；未给时使用 title。已有同名功能会自动归入。',
        title: '给这个可复用功能起名（最多 120 字）',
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
        note: '给这个保存版本留一句说明（可选）',
      },
      input_errors: lab.input_errors || [],
    }
  }

  /**
   * AI 通过会话绑定工具提交可复用方法：一实验至多一份资产，每次保存只增版本。
   * 首次保存决定归入哪个功能框；同实验后续保存沿用原功能。保存即生效，无审批。
   */
  async function saveAssetDraft(agent, args = {}) {
    const ctx = await ctxFor(agent)
    const dir = labDir(ctx.root, args.lab)
    const lab = readLab(dir)
    let linked = ''
    if (lab.asset_id) {
      try {
        viewAssetRecord(ctx.root, lab.asset_id)
        linked = lab.asset_id
      } catch {
        linked = ''
      }
    }
    const receipt = lab.last_submission
      ? readJson(join(dir, 'submissions', lab.last_submission, 'receipt.json'), null) : null
    let existingFunction = ''
    if (linked) {
      existingFunction = viewAssetRecord(ctx.root, linked).function_id
      if (args.function_id && String(args.function_id).trim() !== existingFunction) {
        throw new Error('当前会话已有资产归在另一个功能框下；要继续写它请不要再传其它 function_id')
      }
    }
    const { title, note, lab: _ignore, function_id: functionId, function_name: functionName, ...content } = args
    const saved = saveAssetRecord(ctx.root, {
      id: linked || undefined, title, content, author: 'ai', note,
      ...(linked ? {} : { functionId, functionName }),
      source: {
        lab_id: lab.id, lab_name: lab.name, session_id: lab.session_id || '',
        submission_id: lab.last_submission || '', receipt_status: receipt?.status || '',
      },
    })
    if (lab.asset_id !== saved.asset.id) {
      lab.asset_id = saved.asset.id
      saveLab(dir, lab)
    }
    return saved
  }

  /** 实验区人工管理面：功能框 + 其中资产；查看、编辑即生效、停用、旧版另存、删除。 */
  async function listAssetLibrary(agent) {
    const ctx = await ctxFor(agent)
    return { assets: listAssetRecords(ctx.root), functions: listFunctionRecords(ctx.root) }
  }

  /** 定制模式运行时上下文：当前生效功能的 SKILL.md 元数据目录，只有短元数据，不含正文。 */
  async function skillCatalog(agent) {
    const ctx = await ctxFor(agent)
    return renderSkillCatalog(ctx.root)
  }

  async function getAsset(agent, id, { version } = {}) {
    const ctx = await ctxFor(agent)
    return viewAssetRecord(ctx.root, id, { version })
  }

  async function saveAssetHuman(agent, { id, title, content, note, function_id: functionId, function_name: functionName } = {}) {
    const ctx = await ctxFor(agent)
    return saveAssetRecord(ctx.root, {
      id: id || undefined, title, content, author: 'human', note,
      ...(id ? {} : { functionId, functionName }),
    })
  }

  async function archiveAsset(agent, { id, archived = true } = {}) {
    const ctx = await ctxFor(agent)
    return archiveAssetRecord(ctx.root, id, { archived })
  }

  async function deleteAsset(agent, id) {
    const ctx = await ctxFor(agent)
    return deleteAssetRecord(ctx.root, id)
  }

  async function restoreAssetVersion(agent, { id, version, note } = {}) {
    const ctx = await ctxFor(agent)
    return restoreVersion(ctx.root, id, { fromVersion: version, note })
  }

  async function downloadAsset(agent, { id, version, file } = {}) {
    const ctx = await ctxFor(agent)
    return assetFilePath(ctx.root, id, { version, file })
  }

  function fileForDownload(dir, sid, kind) {
    if (!SUB_RE.test(String(sid || ''))) throw new Error('提交版本号不合法')
    const sdir = join(dir, 'submissions', sid)
    if (!existsSync(sdir)) throw new Error('提交版本不存在')
    if (kind === 'render') {
      const file = join(dir, 'renders', `${sid}.xlsx`)
      if (!existsSync(file)) throw new Error('这个版本还没有由程序渲染的工作簿（可能被驳回、待补正或渲染失败）')
      return { path: file, filename: `${sid}-程序渲染.xlsx`, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
    }
    if (kind === 'answer') {
      const file = join(sdir, 'answer.json')
      if (!existsSync(file)) throw new Error('找不到答案快照')
      return { path: file, filename: `${sid}-答案.json`, type: 'application/json; charset=utf-8' }
    }
    if (kind === 'receipt') {
      const file = join(sdir, 'receipt.json')
      if (!existsSync(file)) throw new Error('找不到回执')
      return { path: file, filename: `${sid}-验收回执.json`, type: 'application/json; charset=utf-8' }
    }
    throw new Error('未知下载类型')
  }

  async function download(agent, { lab: id, submission: sid, kind } = {}) {
    const ctx = await ctxFor(agent)
    const dir = labDir(ctx.root, id)
    return fileForDownload(dir, sid, kind || 'render')
  }

  async function fileRaw(agent, id, kind, extra = {}) {
    const ctx = await ctxFor(agent)
    const dir = labDir(ctx.root, id)
    if (kind === 'library-checker') {
      const file = safeOriginalName(extra.file || '')
      if (!/^les_[a-z0-9]{8}\.py$/.test(file)) throw new Error('经验检查脚本名不合法')
      const full = join(ctx.root, 'lessons', file)
      if (!existsSync(full)) throw new Error('找不到经验检查脚本')
      return { path: full, filename: file, type: 'text/plain; charset=utf-8' }
    }
    if (kind === 'source') {
      const src = (libraryOf(ctx.root).lessons || []).find((item) => item.checker?.file === extra.file)
      if (!src) throw new Error('找不到经验检查脚本')
      return { path: join(ctx.root, 'lessons', src.checker.file), filename: src.checker.file, type: 'text/plain; charset=utf-8' }
    }
    return fileForDownload(dir, extra.submission, kind)
  }

  return {
    list, create, addSource, registerAcceptance, submit, view, remove, library,
    promote, deleteLesson, brief, download, fileRaw,
    findBySession, openForSession, recordInputIssue, includePaths,
    saveAssetDraft, listAssetLibrary, skillCatalog, getAsset, saveAssetHuman,
    archiveAsset, deleteAsset, restoreAssetVersion, downloadAsset,
    _validateAnswer: validateAnswer, _readableCheckResults: readableCheckResults,
  }
}
