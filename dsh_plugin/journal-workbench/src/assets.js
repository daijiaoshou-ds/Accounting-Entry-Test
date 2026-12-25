import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'

/**
 * 实验区功能目录：一个功能 = `.labs/<slug>/` 一份目录，保存直接覆盖，不保留版本。
 *
 *   bank_match/
 *     manifest.json              # 唯一结构化事实源（标题、目标、流程、呈现、校验）
 *     SKILL.md                   # 从 manifest 渲染，带 name/description 元数据层
 *     references/lessons.md
 *     assets/presentation.json
 *     checks/contracts.json
 *     scripts/<run_id>/...       # AI 每次运行写的业务脚本，按运行 id 分开放
 *     runs/<run_id>/...          # 每次运行的现场：原件副本、work、冻结验收、答案与回执
 *
 * 尚未绑定功能的进行中运行先放在 `.labs/_runs/<run_id>/`，保存功能时自动移入
 * `<slug>/runs/<run_id>/`。不同会话做同一个功能时都读同一份功能目录；不再有资产 id、
 * 版本号、人工审批状态。停用只标记 archived，不删除目录、脚本或运行记录。
 */

export const FEATURE_SLUG_RE = /^[a-z][a-z0-9_]{0,47}$/
export const FEATURE_FILE_WHITELIST = [
  'SKILL.md', 'references/lessons.md', 'assets/presentation.json', 'checks/contracts.json',
]
export const SKILL_DESCRIPTION_MAX = 200
export const RUNS_DIR = 'runs'
export const PENDING_RUNS_DIR = '_runs'
const RUN_ID_RE = /^lab_[a-z0-9]{8,24}$/
const CHECK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/
const COLUMN_TYPES = new Set(['text', 'number', 'integer', 'amount', 'boolean', 'date', 'datetime'])
const MAX_CONTENT_BYTES = 256 * 1024
const SCRIPT_EXTENSIONS = new Set(['.py', '.sql', '.js', '.mjs', '.sh', '.ps1'])
const SCRIPT_SKIP_DIRS = new Set(['__pycache__', '.git', 'node_modules', '.venv', 'renders', '.pytest_cache', '.mypy_cache'])
const SCRIPT_MAX_FILES = 100
const SCRIPT_MAX_FILE_BYTES = 2 * 1024 * 1024
const SCRIPT_MAX_TOTAL_BYTES = 8 * 1024 * 1024
const RESERVED_SLUGS = new Set(['assets', 'lessons', 'scripts', 'runs', 'sources', 'work', 'submissions', 'acceptance', 'renders'])
const FORMAT = 2

function now() {
  return new Date().toISOString()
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
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, path)
}

function clip(value, max) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function oneLine(value, max) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  const chars = [...text]
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text
}

/** 功能目录名：小写英文字母、数字、下划线；例如 bank_match。 */
export function checkFeatureSlug(value) {
  const slug = String(value ?? '').trim()
  if (!FEATURE_SLUG_RE.test(slug) || RESERVED_SLUGS.has(slug) || slug.startsWith('lab_')) {
    throw new Error('功能目录名 slug 只能是小写英文字母开头、由小写字母/数字/下划线组成的 1–48 位英文名（例如 bank_match）')
  }
  return slug
}

function featureDir(root, slug) {
  const clean = checkFeatureSlug(slug)
  const dir = join(root, clean)
  const rel = relative(resolve(root), resolve(dir))
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.includes(sep)) throw new Error('功能目录路径不合法')
  return dir
}

function existingFeatureDir(root, slug) {
  const dir = featureDir(root, slug)
  if (!existsSync(join(dir, 'manifest.json'))) throw new Error(`功能 ${slug} 不存在`)
  return dir
}

function normalizePresentation(raw, errors) {
  if (!isObject(raw)) {
    errors.push('呈现规格 presentation 必须是对象，含 tables 数组')
    return { tables: [] }
  }
  if (!Array.isArray(raw.tables) || !raw.tables.length) {
    errors.push('呈现规格至少定义一张输出表 tables[0]')
    return { tables: [] }
  }
  if (raw.tables.length > 20) errors.push('呈现规格最多 20 张输出表')
  const tableNames = new Set()
  const tables = []
  for (const [index, item] of raw.tables.entries()) {
    const at = `presentation.tables[${index}]`
    if (!isObject(item)) { errors.push(`${at} 必须是对象`); continue }
    const name = String(item.name || '').trim()
    if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,39}$/.test(name)) errors.push(`${at}.name 只能用字母/数字/下划线（最多 40 位）`)
    else if (tableNames.has(name)) errors.push(`${at}.name 重复：${name}`)
    else tableNames.add(name)
    const label = textField(item, 'label', `${at}.label`, 100, errors, { required: true })
    const description = textField(item, 'description', `${at}.description`, 1000, errors)
    if (!Array.isArray(item.columns) || !item.columns.length) {
      errors.push(`${at}.columns 至少定义一列`)
      tables.push({ name, label, ...(description ? { description } : {}), columns: [] })
      continue
    }
    if (item.columns.length > 80) errors.push(`${at}.columns 最多 80 列`)
    const columnKeys = new Set()
    const columns = []
    for (const [ci, col] of item.columns.entries()) {
      const cat = `${at}.columns[${ci}]`
      if (!isObject(col)) { errors.push(`${cat} 必须是对象`); continue }
      const key = String(col.key || '').trim()
      if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(key)) errors.push(`${cat}.key 只能由字母、数字、下划线组成，且不以数字开头`)
      else if (columnKeys.has(key)) errors.push(`${cat}.key 重复：${key}`)
      else columnKeys.add(key)
      const columnLabel = textField(col, 'label', `${cat}.label`, 100, errors, { required: true })
      const type = col.type === undefined ? 'text' : String(col.type)
      if (!COLUMN_TYPES.has(type)) errors.push(`${cat}.type 只能是 ${[...COLUMN_TYPES].join('/')}`)
      const format = textField(col, 'format', `${cat}.format`, 80, errors)
      const note = textField(col, 'note', `${cat}.note`, 500, errors)
      columns.push({ key, label: columnLabel, type, ...(format ? { format } : {}), ...(note ? { note } : {}) })
    }
    tables.push({ name, label, ...(description ? { description } : {}), columns })
  }
  return { tables }
}

function textField(input, key, label, max, errors, { required = false } = {}) {
  const value = input?.[key]
  if (value === undefined || value === null) {
    if (required) errors.push(`${label}不能为空`)
    return ''
  }
  if (typeof value !== 'string') {
    errors.push(`${label}必须是字符串`)
    return ''
  }
  const text = value.trim()
  if (required && !text) errors.push(`${label}不能为空`)
  if (text.length > max) errors.push(`${label}最多 ${max} 字`)
  return text
}

/** 校验并规范化一份功能内容；只收可迁移方法，拒绝业务脚本。 */
export function normalizeAssetContent(input) {
  if (!isObject(input)) throw new Error('功能内容必须是对象')
  const errors = []
  const allowed = new Set(['purpose', 'applicability', 'materials', 'workflow', 'lessons', 'presentation', 'checks'])
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) errors.push(`不支持存放字段 ${key}；功能目录只沉淀流程、经验、呈现与机械校验，不固化业务脚本`)
  }
  const purpose = textField(input, 'purpose', '功能目标', 4000, errors, { required: true })
  const applicability = textField(input, 'applicability', '适用条件与边界', 4000, errors)
  const materials = textField(input, 'materials', '所需资料', 4000, errors, { required: true })
  const workflow = textField(input, 'workflow', '执行流程', 12000, errors, { required: true })
  const lessons = textField(input, 'lessons', '判断经验', 20000, errors)
  const presentation = normalizePresentation(input.presentation, errors)
  let checks = []
  if (input.checks !== undefined) {
    if (!Array.isArray(input.checks)) errors.push('机械校验 checks 必须是数组')
    else if (input.checks.length > 40) errors.push('机械校验最多 40 条')
    else {
      const ids = new Set()
      for (const [index, item] of input.checks.entries()) {
        const at = `checks[${index}]`
        if (!isObject(item)) { errors.push(`${at} 必须是对象`); continue }
        const id = String(item.id || '').trim()
        if (!CHECK_ID_RE.test(id)) errors.push(`${at}.id 只允许字母数字、点、下划线、连字符，最长 64`)
        else if (ids.has(id)) errors.push(`${at}.id 重复：${id}`)
        else ids.add(id)
        const statement = textField(item, 'statement', `${at}.statement`, 1000, errors, { required: true })
        checks.push({ id, statement })
      }
    }
  }
  const content = { purpose, applicability, materials, workflow, lessons, presentation, checks }
  if (Buffer.byteLength(JSON.stringify(content), 'utf8') > MAX_CONTENT_BYTES) errors.push('功能内容过大（最多 256KB）')
  if (errors.length) throw new Error(errors.join('；'))
  return content
}

/**
 * SKILL.md 的英文规范 name：由目录 slug 派生，下划线转连字符（bank_match → bank-match），
 * 只含小写字母、数字、连字符；中文显示名保留在 manifest.title 与 SKILL.md 正文标题。
 */
export function skillName(slug) {
  const name = String(slug ?? '').trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) {
    throw new Error('功能 slug 无法生成英文规范的 SKILL name（只能小写字母、数字、连字符）')
  }
  return name
}

/**
 * SKILL.md 元数据层只带两项：name＝英文规范名（取 slug 派生），description＝目标短摘要。
 * 不再有 version；正文标题与界面使用 manifest.title 的中文显示名。
 */
export function skillMetadata(manifest) {
  return {
    name: skillName(manifest?.slug),
    description: oneLine(manifest?.content?.purpose, SKILL_DESCRIPTION_MAX),
  }
}

function renderSkillMetadata(metadata) {
  return [
    '---',
    `name: ${JSON.stringify(metadata.name)}`,
    `description: ${JSON.stringify(metadata.description)}`,
    '---',
  ].join('\n')
}

function renderSkill(manifest) {
  const c = manifest.content
  return [
    renderSkillMetadata(skillMetadata(manifest)),
    '',
    `# ${manifest.title}`,
    '',
    '## 功能目标',
    '',
    c.purpose,
    '',
    '## 适用条件与边界',
    '',
    c.applicability || '未限定；按当次资料与目标判断是否适用。',
    '',
    '## 所需资料',
    '',
    c.materials,
    '',
    '## 执行流程',
    '',
    c.workflow,
    '',
    '---',
    '',
    '本功能目录沉淀流程、判断经验、呈现规格与可机械验证的约束。具体业务脚本由 AI 针对当次资料现场编写，'
      + '收集在本目录的 scripts/<运行id>/ 下；每次运行的现场文件（原件副本、work、冻结验收、答案与回执）'
      + '归集在 runs/<运行id>/ 下，都不写进 SKILL.md。',
    '',
  ].join('\n')
}

function writeFeatureFiles(dir, manifest) {
  mkdirSync(join(dir, 'references'), { recursive: true })
  mkdirSync(join(dir, 'assets'), { recursive: true })
  mkdirSync(join(dir, 'checks'), { recursive: true })
  writeJson(join(dir, 'manifest.json'), manifest)
  writeFileSync(join(dir, 'SKILL.md'), renderSkill(manifest), 'utf8')
  writeFileSync(join(dir, 'references', 'lessons.md'),
    `# 判断经验\n\n${manifest.content.lessons || '（尚未沉淀判断经验；由后续实测和人工补充。）'}\n`, 'utf8')
  writeJson(join(dir, 'assets', 'presentation.json'), manifest.content.presentation)
  writeJson(join(dir, 'checks', 'contracts.json'), { checks: manifest.content.checks })
}

function readManifest(dir) {
  const manifest = readJson(join(dir, 'manifest.json'), null)
  if (!manifest || !isObject(manifest) || !isObject(manifest.content)) throw new Error('功能元数据损坏')
  return manifest
}

export function assetStatus(meta) {
  return meta.archived ? 'archived' : 'active'
}

function treeStats(dir) {
  let bytes = 0
  let files = 0
  const walk = (from, depth) => {
    if (depth > 16) return
    let entries
    try { entries = readdirSync(from, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(from, entry.name)
      if (entry.isDirectory()) { walk(full, depth + 1); continue }
      if (!entry.isFile()) continue
      try { bytes += statSync(full).size; files += 1 } catch { /* 并发删除或不可读的文件不计入 */ }
    }
  }
  walk(dir, 0)
  return { bytes, files }
}

/**
 * 一次运行目录（runs/<run_id>/ 或 _runs/<run_id>/）的只读摘要，供 UI 运行管理。
 * 只读 lab.json 与磁盘文件树，不执行、不改写任何运行文件。
 */
export function listRunSummaries(baseDir) {
  if (!baseDir || !existsSync(baseDir)) return []
  let entries = []
  try { entries = readdirSync(baseDir, { withFileTypes: true }) } catch { return [] }
  const runs = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_ID_RE.test(entry.name)) continue
    const dir = join(baseDir, entry.name)
    const lab = readJson(join(dir, 'lab.json'), null)
    if (!isObject(lab)) continue
    const stats = treeStats(dir)
    runs.push({
      id: lab.id || entry.name,
      name: lab.name || '未命名运行',
      goal: clip(lab.goal || '', 800),
      status: lab.status || 'in_progress',
      created_at: lab.created_at || '',
      updated_at: lab.updated_at || lab.created_at || '',
      source_count: Array.isArray(lab.sources) ? lab.sources.length : 0,
      acceptance_frozen: !!lab.acceptance_frozen,
      input_errors: Array.isArray(lab.input_errors) ? lab.input_errors.length : 0,
      last_receipt_status: lab.last_receipt?.status || '',
      rendered: !!lab.last_receipt?.rendered,
      feature_slug: lab.feature_slug || '',
      file_count: stats.files,
      bytes: stats.bytes,
    })
  }
  runs.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || a.id.localeCompare(b.id))
  return runs
}

export function listPendingRuns(root) {
  return listRunSummaries(join(root, PENDING_RUNS_DIR))
}

function scriptRuns(dir) {
  const base = join(dir, 'scripts')
  if (!existsSync(base)) return []
  const runs = []
  for (const name of readdirSync(base).sort()) {
    if (!RUN_ID_RE.test(name)) continue
    const runDir = join(base, name)
    if (!statSync(runDir).isDirectory()) continue
    const files = []
    let bytes = 0
    const walk = (from, relPath = '', depth = 0) => {
      if (depth > 5) return
      for (const entry of readdirSync(from, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue
        const sub = relPath ? join(relPath, entry.name) : entry.name
        if (entry.isDirectory()) { walk(join(from, entry.name), sub, depth + 1); continue }
        if (!entry.isFile()) continue
        const size = statSync(join(from, entry.name)).size
        files.push({ path: sub.replace(/\\/g, '/'), bytes: size })
        bytes += size
      }
    }
    try { walk(runDir) } catch { /* 损坏的脚本子目录不拖垮功能详情 */ }
    runs.push({ run_id: name, count: files.length, bytes, files: files.sort((a, b) => a.path.localeCompare(b.path)) })
  }
  return runs
}

function summaryOf(manifest, manifestDir) {
  const c = manifest.content || {}
  return {
    slug: manifest.slug,
    title: manifest.title,
    purpose: clip(c.purpose || '', 360),
    status: assetStatus(manifest),
    archived: !!manifest.archived,
    author: manifest.author || 'human',
    note: manifest.note || '',
    workflow_chars: (c.workflow || '').length,
    lesson_chars: (c.lessons || '').length,
    table_count: c.presentation?.tables?.length || 0,
    column_count: (c.presentation?.tables || []).reduce((sum, table) => sum + (table.columns?.length || 0), 0),
    check_count: c.checks?.length || 0,
    created_at: manifest.created_at || '',
    updated_at: manifest.updated_at || '',
    origin: manifest.source || null,
    ...(manifestDir ? {
      script_run_count: scriptRuns(manifestDir).length,
      run_count: listRunSummaries(join(manifestDir, RUNS_DIR)).length,
    } : {}),
  }
}

/** 列出全部功能目录（按更新时间倒序）。损坏目录跳过，不拖垮整个列表。 */
export function listAssets(root) {
  if (!existsSync(root)) return []
  const features = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (!FEATURE_SLUG_RE.test(entry.name) || entry.name.startsWith('lab_') || RESERVED_SLUGS.has(entry.name)) continue
    const dir = join(root, entry.name)
    try {
      if (!existsSync(join(dir, 'manifest.json'))) continue
      const manifest = readManifest(dir)
      if (manifest.format !== FORMAT || manifest.slug !== entry.name) continue
      features.push(summaryOf(manifest, dir))
    } catch {
      // 损坏的功能目录留待磁盘排查，不伪造正常条目。
    }
  }
  features.sort((a, b) =>
    String(b.updated_at).localeCompare(String(a.updated_at)) || String(a.slug).localeCompare(String(b.slug)))
  return features
}
export const listFeatures = listAssets

/**
 * 当前生效功能的 SKILL.md 元数据，按功能目录归属。只读未停用功能；
 * 每项一个功能一份方法，不再有同一功能框下多份资产的分组。
 */
export function activeSkillGroups(root) {
  const groups = []
  for (const summary of listAssets(root)) {
    if (summary.status !== 'active') continue
    try {
      const manifest = readManifest(join(root, summary.slug))
      groups.push({
        slug: summary.slug,
        title: summary.title,
        created_at: summary.created_at,
        skills: [skillMetadata(manifest)],
      })
    } catch {
      // 损坏的功能目录不进入模型上下文。
    }
  }
  groups.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.slug.localeCompare(b.slug))
  return groups
}

function promptJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

/**
 * 定制模式运行时上下文的正文：只带生效功能的 slug、英文规范 name、中文显示 title、description。
 * 不含正文、经验、呈现规格、校验或脚本；完整方法由 journal_custom_brief 按需读取。
 */
export function renderSkillCatalog(root) {
  const groups = activeSkillGroups(root)
  if (!groups.length) return ''
  const lines = [
    '<experiment_area_functions>',
    '审计工作台实验区已有功能（一个功能一个目录，目录名是 slug）。这里只列 slug、SKILL.md 的英文规范 name、中文显示标题 title 与 description，不含方法正文、业务规则或脚本：',
  ]
  for (const group of groups) {
    for (const skill of group.skills) {
      lines.push(`- ${promptJson({ slug: group.slug, name: skill.name, title: group.title, description: skill.description })}`)
    }
  }
  lines.push(
    '这些元数据用于识别已经定制过的功能、避免重复建设；同类任务沿用同一个 function_slug 覆盖补充已有功能，需要完整方法内容时调用 journal_custom_brief。',
    '</experiment_area_functions>',
  )
  return lines.join('\n')
}

export function viewAsset(root, slug) {
  const dir = existingFeatureDir(root, slug)
  const manifest = readManifest(dir)
  return {
    ...summaryOf(manifest, dir),
    content: manifest.content,
    note: manifest.note || '',
    source: manifest.source || null,
    files: [...FEATURE_FILE_WHITELIST],
    scripts: scriptRuns(dir),
    runs: listRunSummaries(join(dir, RUNS_DIR)),
  }
}
export const viewFeature = viewAsset

function normalizeNote(note) {
  if (note === undefined || note === null) return ''
  if (typeof note !== 'string') throw new Error('保存说明必须是字符串')
  const text = note.trim()
  if (text.length > 1000) throw new Error('保存说明最多 1000 字')
  return text
}

/**
 * 保存一个功能目录：同一 slug 直接覆盖方法文件，不保留旧版本；已有 scripts/ 与 runs/ 不受影响。
 * AI 或人工保存都不需要审批，立即成为后续任务可参考的生效版本。
 */
export function saveAsset(root, { slug, title, content, author = 'human', note, source = null } = {}) {
  if (!['ai', 'human'].includes(author)) throw new Error('功能保存者只能是 ai 或 human')
  const cleanSlug = checkFeatureSlug(slug)
  const cleanTitle = typeof title === 'string' ? title.trim() : ''
  if (!cleanTitle) throw new Error('功能名称不能为空')
  if (cleanTitle.length > 120) throw new Error('功能名称最多 120 字')
  const normalized = normalizeAssetContent(content)
  const cleanNote = normalizeNote(note)
  const dir = featureDir(root, cleanSlug)
  const existing = existsSync(join(dir, 'manifest.json')) ? readManifest(dir) : null
  if (existing?.archived) throw new Error('这个功能已停用，先重新启用再保存')
  const stamp = now()
  const manifest = {
    format: FORMAT,
    slug: cleanSlug,
    title: cleanTitle,
    created_at: existing?.created_at || stamp,
    updated_at: stamp,
    author,
    note: cleanNote,
    archived: false,
    ...(source ? { source } : existing?.source ? { source: existing.source } : {}),
    content: normalized,
  }
  mkdirSync(dir, { recursive: true })
  writeFeatureFiles(dir, manifest)
  return { ok: true, asset: summaryOf(manifest, dir), replaced: !!existing }
}
export const saveFeature = saveAsset

export function archiveAsset(root, slug, { archived = true } = {}) {
  const dir = existingFeatureDir(root, slug)
  const manifest = readManifest(dir)
  manifest.archived = !!archived
  manifest.updated_at = now()
  writeJson(join(dir, 'manifest.json'), manifest)
  return { ok: true, asset: summaryOf(manifest, dir) }
}
export const archiveFeature = archiveAsset

export function deleteAsset(root, slug) {
  const dir = existingFeatureDir(root, slug)
  rmSync(dir, { recursive: true, force: true })
  return { ok: true, removed: slug }
}
export const deleteFeature = deleteAsset

/** 后续定制会话的 brief 携带全部生效功能的完整方法内容。 */
export function activeAssetsForBrief(root, limit = 20) {
  const assets = []
  for (const summary of listAssets(root)) {
    if (summary.status !== 'active') continue
    try {
      const manifest = readManifest(join(root, summary.slug))
      assets.push({
        slug: summary.slug, title: manifest.title, author: manifest.author || 'human',
        updated_at: summary.updated_at,
        purpose: manifest.content.purpose, applicability: manifest.content.applicability,
        materials: manifest.content.materials, workflow: manifest.content.workflow,
        lessons: manifest.content.lessons, presentation: manifest.content.presentation,
        checks: manifest.content.checks,
      })
    } catch {
      // 损坏的功能不喂给模型。
    }
    if (assets.length >= limit) break
  }
  return assets
}

export function assetFilePath(root, slug, { file } = {}) {
  const dir = existingFeatureDir(root, slug)
  const manifest = readManifest(dir)
  const desired = String(file || 'SKILL.md').replace(/\\/g, '/')
  if (!FEATURE_FILE_WHITELIST.includes(desired)) throw new Error('只能下载功能目录规定的文件')
  const path = join(dir, desired)
  if (!existsSync(path)) throw new Error('找不到这个功能文件')
  return {
    path,
    filename: `${slug}-${basename(desired)}`,
    type: desired.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
    relative: relative(root, path).replace(/\\/g, '/'),
    title: manifest.title,
  }
}
export const featureFilePath = assetFilePath

/**
 * 收集 AI 在本次运行 work/ 里写的小脚本到 `<功能>/scripts/<run_id>/`。
 * 只收脚本文本扩展名，跳过答案、临时数据、缓存；同一运行重复收集会覆盖该运行目录。
 */
export function collectScripts(root, slug, runId, workDir) {
  const dir = existingFeatureDir(root, slug)
  const cleanRun = String(runId || '').trim()
  if (!RUN_ID_RE.test(cleanRun)) throw new Error('运行 id 不合法，无法收集脚本')
  const target = join(dir, 'scripts', cleanRun)
  const base = resolve(dir, 'scripts')
  const resolvedTarget = resolve(target)
  const rel = relative(base, resolvedTarget)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.includes(sep)) throw new Error('脚本目录路径不合法')
  if (existsSync(target)) rmSync(target, { recursive: true, force: true })
  const files = []
  let total = 0
  if (!existsSync(workDir)) return { run_id: cleanRun, files, count: 0, bytes: 0 }
  const walk = (from, relPath = '', depth = 0) => {
    if (depth > 5) return
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue
      const sub = relPath ? join(relPath, entry.name) : entry.name
      const full = join(from, entry.name)
      if (entry.isDirectory()) {
        if (!SCRIPT_SKIP_DIRS.has(entry.name)) walk(full, sub, depth + 1)
        continue
      }
      if (!entry.isFile() || !SCRIPT_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
      if (files.length >= SCRIPT_MAX_FILES || total >= SCRIPT_MAX_TOTAL_BYTES) continue
      const size = statSync(full).size
      if (size > SCRIPT_MAX_FILE_BYTES || total + size > SCRIPT_MAX_TOTAL_BYTES) continue
      const out = join(target, sub)
      mkdirSync(dirname(out), { recursive: true })
      copyFileSync(full, out)
      files.push({ path: sub.replace(/\\/g, '/'), bytes: size })
      total += size
    }
  }
  walk(workDir)
  files.sort((a, b) => a.path.localeCompare(b.path))
  return { run_id: cleanRun, files, count: files.length, bytes: total }
}

export const _assetInternals = { renderSkill, normalizePresentation }
