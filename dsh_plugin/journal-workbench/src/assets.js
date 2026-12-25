import { randomBytes } from 'node:crypto'
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'

/**
 * 可复用功能资产库：从一次定制交付里提炼出来的“下一次还能用”的方法。
 *
 * 资产只固化目标/所需资料、流程、判断经验、呈现规格和可机械验证的约束；
 * 当次业务脚本、行号、笔数、金额和命中结果属于实验底稿，不写进资产。
 * 不再设人工审批/采用闸门：AI 在真实交付后写出的方法自动归入实验区的一个功能
 * 框，成为当前生效版本；人工修订或用旧版另存也直接生效。版本只增不减，旧快照
 * 永远保留，未停用的当前版本进入后续定制会话的 brief。功能框由资产上的
 * function_id / function_title 派生，一串资产属于同一功能，删除最后一个资产时
 * 框自然消失，不另养一套可能与资产失联的目录。
 */

export const ASSET_ID_RE = /^ast_[a-z0-9]{8}$/
export const FUNCTION_ID_RE = /^(?:fn|ast)_[a-z0-9]{8}$/
export const ASSET_VERSION_DIR_RE = /^v\d{4}$/
const CHECK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/
const COLUMN_TYPES = new Set(['text', 'number', 'integer', 'amount', 'boolean', 'date', 'datetime'])
const MAX_CONTENT_BYTES = 256 * 1024
/** SKILL.md 元数据层只带一句短描述，不把整段目标或流程塞进定制模式上下文。 */
export const SKILL_DESCRIPTION_MAX = 200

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
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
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

function versionName(version) {
  return `v${String(version).padStart(4, '0')}`
}

function assetDir(root, id) {
  const value = String(id || '').trim()
  if (!ASSET_ID_RE.test(value)) throw new Error('功能资产 id 不合法')
  const dir = join(root, 'assets', value)
  if (!existsSync(join(dir, 'asset.json'))) throw new Error(`功能资产 ${value} 不存在`)
  return dir
}

function versionDir(dir, version) {
  return join(dir, 'versions', versionName(version))
}

function versionNumbers(dir) {
  const versions = join(dir, 'versions')
  if (!existsSync(versions)) return []
  return readdirSync(versions)
    .filter((name) => ASSET_VERSION_DIR_RE.test(name))
    .map((name) => Number(name.slice(1)))
    .filter((value) => Number.isInteger(value) && value > 0)
    .sort((a, b) => a - b)
}

function readMeta(dir) {
  const meta = readJson(join(dir, 'asset.json'), null)
  if (!meta || !ASSET_ID_RE.test(String(meta.id || ''))) throw new Error('功能资产元数据损坏')
  return meta
}

function readManifest(dir, version) {
  const value = Number(version)
  if (!Number.isInteger(value) || value < 1) throw new Error('资产版本号不合法')
  const file = join(versionDir(dir, value), 'manifest.json')
  const manifest = readJson(file, null)
  if (!manifest || manifest.version !== value || !isObject(manifest.content)) {
    throw new Error(`功能资产版本 v${value} 不存在`)
  }
  return manifest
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

/** 校验并规范化一份资产内容；一次报完主要结构错误，不悄悄吞掉。 */
export function normalizeAssetContent(input) {
  if (!isObject(input)) throw new Error('功能资产内容必须是对象')
  const errors = []
  const allowed = new Set(['purpose', 'applicability', 'materials', 'workflow', 'lessons', 'presentation', 'checks'])
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) errors.push(`不支持存放字段 ${key}；功能资产只沉淀流程、经验、呈现与机械校验，不固化业务脚本`)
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
  if (Buffer.byteLength(JSON.stringify(content), 'utf8') > MAX_CONTENT_BYTES) errors.push('功能资产内容过大（最多 256KB）')
  if (errors.length) throw new Error(errors.join('；'))
  return content
}

/**
 * 每个资产版本对应一份可复用方法 SKILL.md。元数据层只放短信息：
 * name＝方法名，version＝该快照版本号，description＝功能目标的单行短摘要。
 * 运行时注入也只读取这三项；完整正文留在 SKILL.md 与 manifest 中按需读取。
 */
export function skillMetadata(manifest) {
  const version = Number(manifest?.version)
  if (!Number.isInteger(version) || version < 1) throw new Error('功能资产版本号不合法')
  return {
    name: oneLine(manifest.title, 120),
    version,
    description: oneLine(manifest.content?.purpose, SKILL_DESCRIPTION_MAX),
  }
}

function renderSkillMetadata(metadata) {
  return [
    '---',
    `name: ${JSON.stringify(metadata.name)}`,
    `version: ${metadata.version}`,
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
    '本资产沉淀流程、判断经验、呈现规格与可机械验证的约束。具体业务实现脚本由 AI 针对当次资料现场编写，不固化在本资产中。',
    '',
  ].join('\n')
}

function writeVersion(dir, manifest) {
  const vdir = versionDir(dir, manifest.version)
  mkdirSync(join(vdir, 'references'), { recursive: true })
  mkdirSync(join(vdir, 'assets'), { recursive: true })
  mkdirSync(join(vdir, 'checks'), { recursive: true })
  writeJson(join(vdir, 'manifest.json'), manifest)
  writeFileSync(join(vdir, 'SKILL.md'), renderSkill(manifest), 'utf8')
  writeFileSync(join(vdir, 'references', 'lessons.md'),
    `# 判断经验\n\n${manifest.content.lessons || '（这一版尚未沉淀判断经验；由后续实测补充。）'}\n`, 'utf8')
  writeJson(join(vdir, 'assets', 'presentation.json'), manifest.content.presentation)
  writeJson(join(vdir, 'checks', 'contracts.json'), { checks: manifest.content.checks })
  return vdir
}

export function assetStatus(meta) {
  return meta.archived ? 'archived' : 'active'
}

function functionIdentity(meta, currentTitle) {
  const stableId = FUNCTION_ID_RE.test(String(meta.function_id || '')) ? meta.function_id : meta.id
  const stored = typeof meta.function_title === 'string' ? meta.function_title.trim() : ''
  return { id: stableId, title: stored || currentTitle }
}

export function assetSummary(meta, dir = null) {
  const actualDir = dir || null
  const current = actualDir ? readManifest(actualDir, meta.current_version) : null
  const status = assetStatus(meta)
  const versions = actualDir ? versionNumbers(actualDir).length : meta.current_version
  const c = current?.content
  const title = current?.title || meta.title || ''
  const fn = functionIdentity(meta, title)
  return {
    id: meta.id, title,
    purpose: clip(c?.purpose || '', 360),
    status,
    current_version: meta.current_version,
    version_count: versions,
    workflow_chars: (c?.workflow || '').length,
    lesson_chars: (c?.lessons || '').length,
    table_count: c?.presentation?.tables?.length || 0,
    column_count: (c?.presentation?.tables || []).reduce((sum, table) => sum + (table.columns?.length || 0), 0),
    check_count: c?.checks?.length || 0,
    created_at: meta.created_at, updated_at: meta.updated_at,
    created_by: meta.created_by || 'ai', origin: meta.origin || null,
    archived: !!meta.archived,
    function_id: fn.id, function_title: fn.title,
  }
}

export function listAssets(root) {
  const base = join(root, 'assets')
  if (!existsSync(base)) return []
  const assets = []
  for (const name of readdirSync(base)) {
    if (!ASSET_ID_RE.test(name)) continue
    const dir = join(base, name)
    try {
      if (!statSync(dir).isDirectory()) continue
      const meta = readMeta(dir)
      assets.push(assetSummary(meta, dir))
    } catch {
      // 一个损坏目录不拖垮整个列表；保留给磁盘排查，不在页面伪造正常资产。
    }
  }
  assets.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
  return assets
}

/** 实验区的功能框：按资产携带的功能身份归组，不单独维护容易失联的目录。 */
export function listFunctions(root) {
  const boxes = new Map()
  for (const asset of listAssets(root)) {
    let box = boxes.get(asset.function_id)
    if (!box) {
      box = {
        id: asset.function_id, title: asset.function_title,
        purpose: asset.status === 'active' ? asset.purpose : '',
        asset_count: 0, active_count: 0, archived_count: 0,
        created_at: asset.created_at, updated_at: asset.updated_at,
      }
      boxes.set(asset.function_id, box)
    }
    box.asset_count += 1
    if (asset.status === 'active') {
      box.active_count += 1
      if (!box.purpose && asset.purpose) box.purpose = asset.purpose
    } else box.archived_count += 1
    if (asset.created_at && asset.created_at < box.created_at) box.created_at = asset.created_at
    if (asset.updated_at && asset.updated_at > box.updated_at) {
      box.updated_at = asset.updated_at
      if (asset.status === 'active' && asset.purpose) box.purpose = asset.purpose
    }
    if (!box.purpose && asset.purpose) box.purpose = asset.purpose
  }
  return [...boxes.values()].sort((a, b) =>
    String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)))
}

/**
 * 当前可复用的全部方法的元数据层，按功能框分组。只读未停用资产的当前生效版本；
 * 旧资产没有元数据文件或旧 SKILL.md 没有 frontmatter 时，同样从 manifest 派生，
 * 不改写历史快照。磁盘上缺文件与旧资产都不必为这一层做数据迁移。
 */
export function activeSkillGroups(root) {
  const active = new Map()
  for (const summary of listAssets(root)) {
    if (summary.status !== 'active') continue
    try {
      const dir = assetDir(root, summary.id)
      const manifest = readManifest(dir, summary.current_version)
      const entries = active.get(summary.function_id) || []
      entries.push({
        asset_id: summary.id, created_at: summary.created_at || '', metadata: skillMetadata(manifest),
      })
      active.set(summary.function_id, entries)
    } catch {
      // 损坏的版本不进入模型上下文；其余功能照常可读。
    }
  }
  const groups = []
  for (const fn of listFunctions(root)) {
    const entries = active.get(fn.id)
    if (!entries?.length) continue
    entries.sort((a, b) =>
      String(a.created_at).localeCompare(String(b.created_at)) || String(a.asset_id).localeCompare(String(b.asset_id)))
    groups.push({ id: fn.id, title: fn.title, skills: entries.map((entry) => entry.metadata) })
  }
  return groups
}

/** 上下文里的 JSON 文本不让资产标题/描述闭合外层标签；仍是合法 JSON。 */
function promptJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

/**
 * 定制模式运行时上下文的正文。只带生效功能的 SKILL.md 元数据（name/version/description），
 * 不注入正文、经验、呈现规格、校验或业务脚本；完整内容由 journal_custom_brief 按需读取。
 * 没有可复用方法时返回空串，由 DSH 决定不发送空快照。
 */
export function renderSkillCatalog(root) {
  const groups = activeSkillGroups(root)
  if (!groups.length) return ''
  const lines = [
    '<experiment_area_functions>',
    '审计工作台实验区已有功能（按功能框分组）。每项是对应方法 SKILL.md 的元数据层，只含 name、version、description，不含方法正文或业务规则：',
  ]
  for (const group of groups) {
    lines.push(`- 功能 ${promptJson(group.title)}：`)
    for (const skill of group.skills) lines.push(`  - ${promptJson(skill)}`)
  }
  lines.push(
    '这些元数据用于识别已经定制过的功能、避免重复建设；需要完整方法内容或 function_id 时，调用 journal_custom_brief。',
    '</experiment_area_functions>',
  )
  return lines.join('\n')
}

function versionList(dir, meta) {
  return versionNumbers(dir).map((version) => {
    const manifest = readManifest(dir, version)
    return {
      version, created_at: manifest.created_at, author: manifest.author, note: manifest.note || '',
      title: manifest.title, current: version === meta.current_version,
    }
  })
}

export function viewAsset(root, id, { version } = {}) {
  const dir = assetDir(root, id)
  const meta = readMeta(dir)
  const chosen = version === undefined || version === null || version === '' ? meta.current_version : Number(version)
  const manifest = readManifest(dir, chosen)
  return {
    ...assetSummary(meta, dir),
    versions: versionList(dir, meta),
    selected: {
      version: manifest.version, created_at: manifest.created_at, author: manifest.author,
      current: manifest.version === meta.current_version,
      note: manifest.note || '', title: manifest.title, source: manifest.source || null,
      content: manifest.content,
    },
    files: [
      'SKILL.md', 'references/lessons.md', 'assets/presentation.json', 'checks/contracts.json',
    ],
  }
}

function normalizeNote(note) {
  if (note === undefined || note === null) return ''
  if (typeof note !== 'string') throw new Error('修改说明必须是字符串')
  const text = note.trim()
  if (text.length > 1000) throw new Error('修改说明最多 1000 字')
  return text
}

function newAssetId(root) {
  const base = join(root, 'assets')
  mkdirSync(base, { recursive: true })
  for (let i = 0; i < 32; i += 1) {
    const id = `ast_${randomBytes(4).toString('hex')}`
    if (!existsSync(join(base, id))) return id
  }
  throw new Error('生成功能资产 id 失败')
}

function normalizeFunctionName(value, fallback = '') {
  const raw = value === undefined || value === null || (typeof value === 'string' && !value.trim()) ? fallback : value
  if (typeof raw !== 'string') throw new Error('功能框名称必须是字符串')
  const name = raw.trim().replace(/\s+/g, ' ')
  if (!name) throw new Error('功能框名称不能为空')
  if (name.length > 60) throw new Error('功能框名称最多 60 字')
  return name
}

function functionMatchKey(name) {
  return normalizeFunctionName(name).normalize('NFKC').toLowerCase()
}

function newFunctionId(root) {
  const used = new Set(listAssets(root).map((item) => item.function_id))
  for (let i = 0; i < 32; i += 1) {
    const id = `fn_${randomBytes(4).toString('hex')}`
    if (!used.has(id)) return id
  }
  throw new Error('生成功能框 id 失败')
}

function resolveFunctionForSave(root, { functionId, functionName, title }) {
  const explicit = typeof functionId === 'string' ? functionId.trim() : ''
  if (functionId !== undefined && functionId !== null && typeof functionId !== 'string') {
    throw new Error('功能框 id 必须是字符串')
  }
  if (explicit) {
    if (!FUNCTION_ID_RE.test(explicit)) throw new Error('功能框 id 不合法')
    const hit = listFunctions(root).find((item) => item.id === explicit)
    if (!hit) throw new Error(`找不到功能框 ${explicit}；新建功能请省略 function_id，改用 function_name`)
    return { id: hit.id, title: hit.title, legacy: hit.id.startsWith('ast_') }
  }
  const wanted = normalizeFunctionName(functionName, title)
  const hit = listFunctions(root).find((item) => functionMatchKey(item.title) === functionMatchKey(wanted))
  if (hit) return { id: hit.id, title: hit.title, legacy: hit.id.startsWith('ast_') }
  return { id: newFunctionId(root), title: wanted, legacy: false }
}

/** 旧资产没有功能字段时，用第一次保存/归并时确定的框名补记锚点，之后改名不会把框拆散。 */
function backfillLegacyAnchor(root, functionId, functionTitle) {
  if (!String(functionId).startsWith('ast_')) return
  const base = join(root, 'assets')
  if (!existsSync(base)) return
  for (const name of readdirSync(base)) {
    if (!ASSET_ID_RE.test(name) || name !== functionId) continue
    try {
      const dir = join(base, name)
      const meta = readMeta(dir)
      if (meta.function_id) continue
      meta.function_id = functionId
      meta.function_title = meta.function_title || functionTitle || meta.title
      writeJson(join(dir, 'asset.json'), meta)
    } catch {
      // 个别损坏目录不拖垮正在保存的新资产。
    }
  }
}

/**
 * 保存一个立即生效的新版本。AI 或人每次保存都只增版本，不改旧快照；
 * 新资产归入指定/同名的功能框，否则建一个新框。无需任何审批。
 */
export function saveAsset(root, {
  id, title, content, author = 'human', note, source = null, functionId, functionName,
} = {}) {
  if (!['ai', 'human'].includes(author)) throw new Error('资产版本作者只能是 ai 或 human')
  const cleanTitle = typeof title === 'string' ? title.trim() : ''
  if (!cleanTitle) throw new Error('功能资产名称不能为空')
  if (cleanTitle.length > 120) throw new Error('功能资产名称最多 120 字')
  const normalized = normalizeAssetContent(content)
  const cleanNote = normalizeNote(note)
  const stamp = now()
  let dir
  let meta
  if (id) {
    dir = assetDir(root, id)
    meta = readMeta(dir)
    if (meta.archived) throw new Error('这个功能资产已停用，先重新启用再保存新版本')
    if (author === 'ai' && meta.origin?.lab_id && source?.lab_id && meta.origin.lab_id !== source.lab_id) {
      throw new Error('这个功能资产来自另一个实验，当前会话不能改写它')
    }
    if (!meta.function_id) meta.function_id = meta.id
    if (!meta.function_title) meta.function_title = meta.title || cleanTitle
  } else {
    const fn = resolveFunctionForSave(root, { functionId, functionName, title: cleanTitle })
    if (fn.legacy) backfillLegacyAnchor(root, fn.id, fn.title)
    const newId = newAssetId(root)
    dir = join(root, 'assets', newId)
    mkdirSync(join(dir, 'versions'), { recursive: true })
    meta = {
      format: 1, id: newId, title: cleanTitle, created_at: stamp, updated_at: stamp,
      created_by: author, origin: source?.lab_id ? { lab_id: source.lab_id, lab_name: source.lab_name || '' } : null,
      function_id: fn.id, function_title: fn.title,
      current_version: 0,
      archived: false, archived_at: '', archived_by: '',
    }
  }
  const version = Math.max(meta.current_version || 0, ...versionNumbers(dir), 0) + 1
  const manifest = {
    version, created_at: stamp, author, note: cleanNote, title: cleanTitle,
    ...(source ? { source } : {}), content: normalized,
  }
  writeVersion(dir, manifest)
  meta.title = cleanTitle
  meta.current_version = version
  meta.updated_at = stamp
  writeJson(join(dir, 'asset.json'), meta)
  return { ok: true, asset: assetSummary(meta, dir), version: { ...manifest } }
}

export function restoreVersion(root, id, { fromVersion, note, source = null } = {}) {
  const dir = assetDir(root, id)
  const meta = readMeta(dir)
  if (meta.archived) throw new Error('这个功能资产已停用，先重新启用再另存旧版本')
  const previous = readManifest(dir, fromVersion)
  const stamp = now()
  const version = Math.max(meta.current_version || 0, ...versionNumbers(dir), 0) + 1
  const manifest = {
    version, created_at: stamp, author: 'human',
    note: normalizeNote(note) || `恢复自 v${previous.version}`,
    title: previous.title, ...(source ? { source } : {}), content: previous.content,
  }
  writeVersion(dir, manifest)
  if (!meta.function_id) meta.function_id = meta.id
  if (!meta.function_title) meta.function_title = meta.title || previous.title
  meta.title = previous.title
  meta.current_version = version
  meta.updated_at = stamp
  writeJson(join(dir, 'asset.json'), meta)
  return { ok: true, asset: assetSummary(meta, dir), version: { ...manifest } }
}

export function archiveAsset(root, id, { archived = true } = {}) {
  const dir = assetDir(root, id)
  const meta = readMeta(dir)
  meta.archived = !!archived
  meta.updated_at = now()
  meta.archived_at = meta.archived ? meta.updated_at : ''
  meta.archived_by = meta.archived ? 'human' : ''
  writeJson(join(dir, 'asset.json'), meta)
  return { ok: true, asset: assetSummary(meta, dir) }
}

export function deleteAsset(root, id) {
  const dir = assetDir(root, id)
  rmSync(dir, { recursive: true, force: true })
  return { ok: true, removed: id }
}

/**
 * 后续定制会话的 brief 携带所有未停用资产的当前生效版本。
 * 没有审批指针：AI 写成保存即生效；人再编辑也只是让新版本成为当前版本。
 */
export function activeAssetsForBrief(root, limit = 20) {
  const assets = []
  for (const summary of listAssets(root)) {
    if (summary.status !== 'active') continue
    try {
      const dir = assetDir(root, summary.id)
      const manifest = readManifest(dir, summary.current_version)
      assets.push({
        id: summary.id, title: manifest.title, version: manifest.version,
        function_id: summary.function_id, function_title: summary.function_title,
        updated_at: summary.updated_at,
        purpose: manifest.content.purpose, applicability: manifest.content.applicability,
        materials: manifest.content.materials, workflow: manifest.content.workflow,
        lessons: manifest.content.lessons, presentation: manifest.content.presentation,
        checks: manifest.content.checks,
      })
    } catch {
      // 损坏的当前版本不喂给模型。
    }
    if (assets.length >= limit) break
  }
  return assets
}

export function assetFilePath(root, id, { version, file } = {}) {
  const dir = assetDir(root, id)
  const meta = readMeta(dir)
  const desired = String(file || 'SKILL.md').replace(/\\/g, '/')
  if (!['SKILL.md', 'references/lessons.md', 'assets/presentation.json', 'checks/contracts.json'].includes(desired)) {
    throw new Error('只能下载功能资产规定的文件')
  }
  const chosen = version === undefined || version === null || version === '' ? meta.current_version : Number(version)
  readManifest(dir, chosen)
  const path = join(versionDir(dir, chosen), desired)
  if (!existsSync(path)) throw new Error('找不到这个资产文件')
  return {
    path, filename: `${meta.title.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')}-v${chosen}-${desired.split('/').pop()}`,
    type: desired.endsWith('.json') ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
    relative: relative(root, path).replace(/\\/g, '/'),
  }
}

export const _assetInternals = { renderSkill, normalizePresentation }
