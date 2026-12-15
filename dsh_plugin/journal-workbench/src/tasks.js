import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, renameSync, writeFileSync, copyFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { basename, join, sep } from 'node:path'

import { runJournal } from './cli.js'
import { findJobDir, scanJobs } from './store.js'

/**
 * 工作区（workspace）= 一次分析的全部资料 + 在它上面跑过的所有功能。
 *
 * 资料接入 v8 的存储形状是 **File → Sheet → Group**：
 *
 *     files[]   物理文件，一个文件只存一份（`<ws>/files/<filename>`）
 *     sheets[]  file × sheet：表头行 / 列名 / 是否参与 / 隐藏
 *     groups[]  字段组：完整列名 + 类型 + 映射 + 属于它的 sheet
 *
 * 为什么不再按 kind 存 `datasets[]`：一份文件里可能同时有序时账、流水、说明页，
 * 类型要贴在**字段组**上，不是整份文件；12 个月流水是同一种表头，映射只配一次。
 * `datasets` 现在是 `summary()` 里的派生视图（按 kind 把组摊开），不落盘。
 *
 * 老工作区（`datasets[].files[].options`）由 `fromLegacy()` 读时适配，不迁磁盘；
 * 下次保存 / 重算时写新形状。
 *
 * 工作区目录在 `_storage_jobs/.tasks/<id>/`：`files/` 放原件（复制进来的，
 * 原文件被挪走、改名都不影响），`ledger/prepared/` 放已解析的账，
 * `ledger/prepare.json` 是配账确认过的读法（多张同表头的表怎么拼）。
 *
 * 运行记录的归属是**显式**的：起跑时 `--option task=<id>` 记进 state.json
 * （这个选项不进阶段哈希，见 jobflow/job.py 的 `_HASH_IGNORED_OPTIONS`）。
 * 老任务没有这个字段，才退回按 sha256 认——同一批资料被建成两个工作区时，
 * 靠 sha 认会算到两个工作区头上，所以只当兼容留一条路。
 */

const TASKS_DIR = '.tasks'
const TRASH_DIR = '.trash'

/**
 * 配账阶段落盘的「已解析账」：`raw.parquet` + `schema.json`（+ 科目组合）。
 *
 * 读表 + 认列只做这一次。之后四个功能都从这里载入——不再各自解析 xlsx，
 * 也就不会各认各的列。格式选 parquet 不选 csv：列有类型（日期是日期、
 * 金额是数字）、凭证号的前导零不会丢、没有 GBK/UTF-8 的编码歧义，
 * 同一张表反复读只要几毫秒（csv 每次都要重新推断类型）。
 */
const PREPARED_DIR = 'prepared'
const FILES_DIR = 'files'


// ============================================================================
// 资料形状：新形状 + 老形状适配
// ============================================================================

function shortId(prefix, text) {
  return prefix + createHash('sha1').update(String(text)).digest('hex').slice(0, 8)
}

/** 列名签名：与 Python `intake` 的 NFKC + trim 对齐（顺序无关）。 */
function signatureOf(columns) {
  const norm = (value) => String(value == null ? '' : value).normalize('NFKC').trim()
  return JSON.stringify([...new Set((columns || []).map(norm))].sort())
}

function isCanonical(doc) {
  return Array.isArray(doc && doc.groups)
}

/**
 * 老形状 → 新形状（只读适配，不迁磁盘）。
 *
 * 老任务把类型贴在「一份资料」上，文件里的 sheet 读法塞在 `options.sheets`。
 * 这里把它们摊成 File / Sheet / Group：不知道列名的（老 options 没存 columns）
 * 就留空，分组退化成「这一类一份」；下次保存 / 重算时再按新形状写回去。
 */
function fromLegacy(doc) {
  if (!doc || isCanonical(doc)) return doc
  const out = {
    id: doc.id,
    name: doc.name || '',
    created_at: doc.created_at || '',
    session: doc.session || '',
    session_preset: doc.session_preset || '',
    sha256: doc.sha256 || '',
    files: [],
    sheets: [],
    groups: [],
    prepared: {},
  }
  for (const dataset of Array.isArray(doc.datasets) ? doc.datasets : []) {
    const kind = String(dataset.kind || '').trim()
    if (!kind) continue
    const group = {
      id: shortId('g_', `legacy:${kind}:${out.groups.length}`),
      kind,
      signature: `legacy:${kind}`,
      columns: [],
      mapping: dataset.mapping || {},
      legacy: true,
      sheets: [],
    }
    for (const file of Array.isArray(dataset.files) ? dataset.files : []) {
      if (!file || !file.file) continue
      const filename = file.filename || basename(file.file)
      const sha = String(file.sha256 || '')
      const fid = shortId('f_', `${filename}\u0000${sha || file.file}`)
      if (!out.files.some((item) => item.id === fid)) {
        out.files.push({
          id: fid, filename, path: file.file,
          bytes: file.bytes || 0, sha256: sha,
        })
      }
      const options = (file.options && typeof file.options === 'object') ? file.options : {}
      const entries = (options.sheets && typeof options.sheets === 'object'
        && !Array.isArray(options.sheets) && Object.keys(options.sheets).length)
        ? Object.entries(options.sheets).map(([name, cfg]) => [name, cfg || {}])
        : [[String(options.sheet || ''), options]]

      for (const [name, cfg] of entries) {
        const sid = shortId('s_', `${fid}\u0000${kind}\u0000${name}`)
        if (!out.sheets.some((item) => item.id === sid)) {
          const entry = {
            id: sid,
            file: fid,
            name: String(name || ''),
            header_row: (cfg.header_row === undefined || cfg.header_row === null
              || cfg.header_row === '') ? null : Number(cfg.header_row),
            header_rows: Math.max(1, Number(cfg.header_rows || 1) || 1),
            include: cfg.include !== false,
            hidden: false,
            columns: [],
          }
          if (cfg.mapping && Object.keys(cfg.mapping).length) {
            entry.legacy_mapping = cfg.mapping
          }
          out.sheets.push(entry)
        }
        if (!group.sheets.includes(sid)) group.sheets.push(sid)
      }
    }
    if (!group.sheets.length) continue
    out.groups.push(group)
    out.prepared[kind] = {
      prepared: dataset.prepared || null,
      combo: dataset.combo || null,
      unknown: dataset.unknown || [],
      standard: dataset.standard || [],
    }
  }
  return out
}

/**
 * 派生资料视图：按 kind 把所有组摊成「一份资料」。
 *
 * 这是页面、起跑、配账共用的唯一一份；`datasets` 不再单独存。一份 Dataset
 * 可以由多个组、多个文件组成（12 个月流水 / 招行 + 工行）。
 */
function datasetsOf(doc) {
  const files = new Map((doc.files || []).map((item) => [item.id, item]))
  const sheets = new Map((doc.sheets || []).map((item) => [item.id, item]))
  const byKind = new Map()

  for (const group of doc.groups || []) {
    const kind = String(group.kind || '').trim()
    if (!kind) continue
    let entry = byKind.get(kind)
    if (!entry) {
      entry = { kind, groups: [], mapping: {}, fileSheets: new Map() }
      byKind.set(kind, entry)
    }
    entry.groups.push(group)
    if (!Object.keys(entry.mapping).length
        && group.mapping && Object.keys(group.mapping).length) {
      entry.mapping = { ...group.mapping }
    }
    for (const sid of group.sheets || []) {
      const sheet = sheets.get(sid)
      if (!sheet) continue
      const file = files.get(sheet.file)
      if (!file) continue
      if (!entry.fileSheets.has(file.id)) {
        entry.fileSheets.set(file.id, { file, pairs: [] })
      }
      entry.fileSheets.get(file.id).pairs.push({ sheet, group })
    }
  }

  return [...byKind.values()].map((entry) => {
    const fileList = []
    for (const { file, pairs } of entry.fileSheets.values()) {
      const included = pairs.filter(({ sheet }) => sheet.include !== false)
      if (!included.length) continue
      // 逐张表的读法（含勾掉不参与的）：起跑时摊成 `文件!sheet`，Python 不用再探。
      // 勾掉的也带上 include=false——告诉后端"这张确实不看"，而不是让它去猜。
      const options = { sheets: {} }
      for (const { sheet, group } of pairs) {
        const cfg = {}
        if (sheet.include === false) cfg.include = false
        if (sheet.header_row !== undefined && sheet.header_row !== null
            && sheet.header_row !== '') {
          cfg.header_row = Number(sheet.header_row)
        }
        if (Number(sheet.header_rows) > 1) cfg.header_rows = Number(sheet.header_rows)
        const mapping = (group.mapping && Object.keys(group.mapping).length)
          ? group.mapping : (sheet.legacy_mapping || {})
        if (mapping && Object.keys(mapping).length) cfg.mapping = mapping
        options.sheets[String(sheet.name || '')] = cfg
      }
      const item = {
        filename: file.filename,
        file: file.path,
        bytes: file.bytes || 0,
      }
      if (Object.keys(options.sheets).length) item.options = options
      fileList.push(item)
    }
    const saved = (doc.prepared || {})[entry.kind] || {}
    // 起跑要的组级读法：组映射 + 每张表（文件用显示名，Python 按 basename 对 job 输入）
    const groupDetails = entry.groups.map((group) => ({
      id: group.id,
      kind: group.kind,
      signature: group.signature || '',
      columns: group.columns || [],
      mapping: { ...(group.mapping || {}) },
      sheets: (group.sheets || []).map((sid) => {
        const sheet = sheets.get(sid)
        const file = sheet && files.get(sheet.file)
        if (!sheet || !file) return null
        return {
          file: file.filename,
          sheet: sheet.name || '',
          header_row: sheet.header_row,
          header_rows: Math.max(1, Number(sheet.header_rows || 1) || 1),
          include: sheet.include !== false,
        }
      }).filter(Boolean),
    })).filter((group) => group.sheets.length)
    return {
      kind: entry.kind,
      files: fileList,
      mapping: entry.mapping || {},
      prepared: saved.prepared || null,
      unknown: saved.unknown || [],
      combo: saved.combo || null,
      standard: saved.standard || [],
      groups: groupDetails,
      group_count: groupDetails.length,
    }
  })
}

/** 工作区摘要：资料清单（派生）+ 它名下的运行记录。 */
function summary(doc, runs) {
  const target = fromLegacy(doc)
  const datasets = datasetsOf(target)
  // 配账（科目组合 / 未知科目）只属于序时账：它是账的属性，不是工作区的属性
  const ledger = datasets.find((item) => item.kind === 'ledger') || null
  const first = ledger || datasets[0] || null
  const head = (first && first.files[0]) || {}
  return {
    id: target.id,
    name: target.name,
    created_at: target.created_at || '',
    session: target.session || '',
    datasets,
    kinds: datasets.map((item) => item.kind),
    // 右栏与资料卡用的两个数：多少文件、多少行（有账看账，没账看第一份资料）
    filename: head.filename || '',
    bytes: head.bytes || 0,
    sha256: target.sha256 || '',
    config_rev: Number(target.config_rev) || 0,
    modified_at: target.modified_at || '',
    prepared: ledger ? ledger.prepared : null,
    unknown: ledger ? ledger.unknown : [],
    combo: ledger ? ledger.combo : null,
    standard: ledger ? ledger.standard : [],
    runs,
  }
}

/** 配置版本 +1 并追加审计（只留最近 20 条；不参与任何逻辑）。 */
function bumpConfig(doc, { action, by = 'manual', changed = [] } = {}) {
  const rev = (Number(doc.config_rev) || 0) + 1
  doc.config_rev = rev
  const history = Array.isArray(doc.config_history) ? doc.config_history.slice() : []
  history.push({
    at: new Date().toISOString(),
    action: String(action || 'add'),
    rev,
    by: by === 'ai-confirmed' ? 'ai-confirmed' : 'manual',
    changed: Array.isArray(changed) ? changed : [],
  })
  doc.config_history = history.slice(-20)
  return rev
}

const BUSY_STATUS = new Set(['created', 'running', 'awaiting_review'])

/** 当前工作区有没有未结束的运行（created / running / awaiting_review）。 */
function activeJobOf(jobsDir, taskId) {
  if (!taskId) return null
  return scanJobs(jobsDir).find((job) => {
    if (job.task !== taskId) return false
    if (BUSY_STATUS.has(String(job.status || ''))) return true
    return (Array.isArray(job.features) ? job.features : [])
      .some((item) => BUSY_STATUS.has(String(item?.status || '')))
  }) || null
}


// ============================================================================
// 收上来的资料：新形状 / 老 agent 的 {datasets}
// ============================================================================

function normalizeNewGroups(raw) {
  const groups = []
  for (const item of Array.isArray(raw) ? raw : []) {
    const kind = String((item && item.kind) || '').trim()
    if (!kind) continue
    const sheets = []
    for (const sheet of Array.isArray(item.sheets) ? item.sheets : []) {
      const file = String((sheet && sheet.file) || '').trim()
      if (!file) throw new Error('有一张表没给文件路径')
      sheets.push({
        file,
        name: String(sheet.name || ''),
        header_row: (sheet.header_row === undefined || sheet.header_row === null
          || sheet.header_row === '') ? null : Number(sheet.header_row),
        header_rows: Math.max(1, Number(sheet.header_rows || 1) || 1),
        include: sheet.include !== false,
        hidden: !!sheet.hidden,
        columns: Array.isArray(sheet.columns) ? sheet.columns.map(String) : [],
      })
    }
    if (!sheets.length) continue
    const columns = Array.isArray(item.columns)
      ? item.columns.map(String) : (sheets[0].columns || [])
    const signature = String(item.signature || '').trim() || signatureOf(columns)
    groups.push({
      kind,
      signature,
      columns,
      mapping: (item.mapping && typeof item.mapping === 'object') ? item.mapping : {},
      sheets,
    })
  }
  return groups
}

/** 老 agent / 老页面：`{datasets:[{kind, files, mapping}]}`，走读时适配。 */
function normalizeLegacyDatasets(raw) {
  const groups = []
  for (const dataset of Array.isArray(raw) ? raw : []) {
    const kind = String((dataset && dataset.kind) || '').trim()
    if (!kind) continue
    const sheets = []
    for (const file of Array.isArray(dataset.files) ? dataset.files : []) {
      if (!file || !file.file) continue
      const options = (file.options && typeof file.options === 'object') ? file.options : {}
      const entries = (options.sheets && typeof options.sheets === 'object'
        && !Array.isArray(options.sheets) && Object.keys(options.sheets).length)
        ? Object.entries(options.sheets).map(([name, cfg]) => [name, cfg || {}])
        : [[String(options.sheet || ''), options]]
      for (const [name, cfg] of entries) {
        sheets.push({
          file: String(file.file),
          name: String(name || ''),
          header_row: (cfg.header_row === undefined || cfg.header_row === null
            || cfg.header_row === '') ? null : Number(cfg.header_row),
          header_rows: Math.max(1, Number(cfg.header_rows || 1) || 1),
          include: cfg.include !== false,
          hidden: false,
          columns: [],
          legacy_mapping: (cfg.mapping && Object.keys(cfg.mapping).length)
            ? cfg.mapping : null,
        })
      }
    }
    if (!sheets.length) continue
    groups.push({
      kind,
      signature: `legacy:${kind}`,
      columns: [],
      mapping: (dataset.mapping && typeof dataset.mapping === 'object')
        ? dataset.mapping : {},
      sheets,
      legacy: true,
    })
  }
  return groups
}

function normalizeIncoming(payload) {
  if (Array.isArray(payload && payload.groups)) {
    return { groups: normalizeNewGroups(payload.groups), legacy: false }
  }
  if (Array.isArray(payload && payload.datasets)) {
    return { groups: normalizeLegacyDatasets(payload.datasets), legacy: true }
  }
  return { groups: [], legacy: false }
}

/**
 * 同一批里的组：同 kind + 同签名的并成一组（12 个月一次传就是一组）；
 * 账只允许同表头 union：完整列名一模一样才拼。列名不同就是不同结构——
 * 不做“看起来意思相同”的语义合并（只差一两个字的列名，语义可能完全不同）。
 */
function mergeGroups(groups, legacy) {
  if (legacy) {
    const seen = new Set()
    for (const group of groups) {
      if (seen.has(group.kind)) {
        throw new Error(`同一批里不能放两份「${group.kind}」资料；`
          + '同类资料在工作区里只能有一份，多张表请放在同一个组里。')
      }
      seen.add(group.kind)
    }
    return groups
  }
  const out = []
  const byKey = new Map()
  for (const group of groups) {
    const key = `${group.kind}\u0000${group.signature}`
    const hit = byKey.get(key)
    if (hit) {
      hit.sheets.push(...group.sheets)
      if (!Object.keys(hit.mapping).length && Object.keys(group.mapping).length) {
        hit.mapping = group.mapping
      }
      continue
    }
    const copy = { ...group, sheets: [...group.sheets] }
    byKey.set(key, copy)
    out.push(copy)
  }
  const ledgers = out.filter((group) => group.kind === 'ledger')
  if (ledgers.length > 1) {
    throw new Error('账只支持同表头（完整列名一模一样）的多张表。'
      + '列名不同就是不同结构，不做语义合并（只差一两个字也可能语义完全不同）。'
      + '请先把账导出成同一套列名，或分开建工作区。')
  }
  return out
}

export function createTasks({ settings }) {
  /** `.trash` 摘要的缓存：jobsDir → { sig: mtime, info } */
  const trashCache = new Map()

  async function root(agent) {
    const repo = await settings.repoFor(agent)
    return { repo, jobs: settings.jobsFor(repo) }
  }

  async function list(agent) {
    const { jobs: jobsDir } = await root(agent)
    const dir = join(jobsDir, TASKS_DIR)
    const jobs = scanJobs(jobsDir)

    if (!existsSync(dir)) return { tasks: [], jobs, trash: trashInfo(jobsDir) }
    const tasks = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const meta = join(dir, entry.name, 'task.json')
      if (!existsSync(meta)) continue
      let doc
      try {
        doc = JSON.parse(readFileSync(meta, 'utf8'))
      } catch {
        continue
      }
      // 旧格式（domain + inputs）不再显示：资料模型改了，老任务没有资料清单，
      // 既不能加资料也不能按门槛判卡片，留着只会让人以为它还能跑。
      if (!Array.isArray(doc.groups) && !Array.isArray(doc.datasets)) continue
      const runs = {}
      for (const job of jobs) {
        // 显式归属优先；老任务没记归属，才按哈希认（且不能抢别人已认领的）
        const mine = job.task
          ? job.task === doc.id
          : (!!job.sha256 && job.sha256 === doc.sha256)
        if (!mine) continue
        // 功能线 Run 一行里有多个 feature；每个功能卡片都要能拿到它所属的
        // Run（job_id 是 Run，点进去看到整条线），status 用该功能自己的。
        if (Array.isArray(job.features) && job.features.length) {
          for (const feature of job.features) {
            const row = {
              ...job,
              feature: feature.id,
              feature_name: feature.name,
              status: feature.status,
              run_id: job.job_id,
              run_status: job.status,
              feature_job_id: feature.job_id,
              awaiting: feature.awaiting,
              awaiting_count: feature.awaiting_count,
            }
            const previous = runs[feature.id]
            if (!previous || String(row.updated_at) > String(previous.updated_at)) {
              runs[feature.id] = row
            }
          }
          continue
        }
        const previous = runs[job.feature]
        // 同一个功能跑过几次就取最新的一个
        if (!previous || String(job.created_at) > String(previous.created_at)) {
          runs[job.feature] = job
        }
      }
      tasks.push(summary(doc, runs))
    }
    tasks.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    return { tasks, jobs, trash: trashInfo(jobsDir) }
  }

  /**
   * 存工作区。四种调用：
   *
   *     {name}                新建一个**空工作区**（先建工作区，再往里加资料）
   *     {groups}              新建并放一组/多组资料（新页面 / 新接口）
   *     {id, groups}          给已有工作区加资料（同类型已有 → 整批拒绝）
   *     {id, datasets}        老页面 / 老 agent 的调用，内部转成组
   *
   * **整批校验、原子落盘**：先验类型 / 门槛，再复制文件；配账失败就把这次
   * 复制进来的文件删掉，老工作区的 task.json 不动（不写半批）。
   */
  /**
   * 统一校验入口（保存 / 改配置 / AI 提交共用）。
   *
   * 单组的契约与试读在 Python `journal verify`（同源读表采样）；这里补任务层
   * 约束：已有类型不能重复加入、账最多一组、ignore 的处理、组 id 覆盖等。
   * 返回结构化错误（带 group_id / field / code / message），由调用方组织文案；
   * 任何基础设施错误（Python 起不来、verify 命令异常）直接抛出。
   */
  async function validateIntake(agent, {
    mode = 'save', groups = [], doc = null, legacy = false,
    existingKinds = null, active = false, requireCover = null,
  } = {}) {
    const { repo, jobs: jobsDir } = await root(agent)
    const errors = []
    const warnings = []
    const groupRows = []
    const add = (group, code, message, field = '') => {
      const row = { group_id: group?.group_id || group?.id || '', code, message }
      if (field) row.field = field
      errors.push(row)
    }

    const taken = existingKinds instanceof Set
      ? existingKinds
      : new Set((doc?.groups || []).map((group) => String(group.kind || '').trim()).filter(Boolean))

    const list = Array.isArray(groups) ? groups : []
    // 已存在类型不能重复加入（新页面 / 旧路径都受这一条约束；整批拒绝）
    if (mode === 'save' || mode === 'submit') {
      for (const group of list) {
        const kind = String(group?.kind || '').trim()
        if (kind && taken.has(kind)) {
          add(group, 'kind_exists',
            `这个工作区已经有一份「${kind}」资料了。同一类资料每个工作区只能有一份；要换数据请新建工作区。`)
        }
      }
    }
    if (mode === 'submit') {
      for (const group of list) {
        if (!String(group?.kind || '').trim()) {
          add(group, 'missing_kind', '每组要给 kind（ledger / bank / purchase / ignore）')
        }
      }
    }
    if (mode === 'edit' && active) {
      add(null, 'active_run',
        '这个工作区有运行还没结束（正在跑或等复核），等它跑完再改字段配置。')
    }
    if (mode === 'submit' || mode === 'edit') {
      const ledgerGroups = list.filter((group) => String(group?.kind || '').trim() === 'ledger')
      if (ledgerGroups.length > 1) {
        add(ledgerGroups[1], 'one_ledger',
          '一个工作区只能有一组序时账（账只支持同表头 union；列名不同的账请分开建工作区）。')
      }
    }
    if (mode === 'edit') {
      for (const group of list) {
        if (String(group?.kind || '').trim() === 'ignore') {
          add(group, 'ignore_not_allowed', '已加入的组不能改为「忽略」；要剔除这张表请在原资料里调整或新建工作区。')
        }
      }
    }

    // 批次覆盖 / 至少一个非 ignore：AI submit 用；edit/save 不需要
    if (requireCover) {
      const covered = new Set()
      for (const group of list) {
        const gid = String(group?.group_id || group?.id || '')
        if (!gid) continue
        if (covered.has(gid)) {
          add(group, 'duplicate_group', `组 ${gid} 交了不止一次`)
        }
        covered.add(gid)
      }
      for (const gid of requireCover.ids || []) {
        if (!covered.has(gid)) {
          errors.push({ group_id: gid, code: 'missing_group', message: `没有给组 ${gid} 的决定` })
        }
      }
      for (const gid of covered) {
        if (!(requireCover.ids || []).includes(gid)) {
          errors.push({ group_id: gid, code: 'unknown_group', message: `扫描结果里没有组 ${gid}` })
        }
      }
      if (requireCover.ids?.length && !list.some((group) => String(group?.kind || '').trim() !== 'ignore')) {
        errors.push({ group_id: '', code: 'nothing_selected',
          message: '至少要有一组选择加入的类型（不能全部 ignore）' })
      }
    }

    // 旧 datasets 形状（agent/旧页面）：映射与列名在 options 里，不跑新门槛；
    // 新形状 / 改配置走 Python verify。
    let verifyValue = null
    if (!legacy) {
      const planGroups = list
        .filter((group) => String(group?.kind || '').trim() !== 'ignore'
          && String(group?.kind || '').trim() !== '')
        .map((group, index) => planGroup(group, index, doc))
      if (planGroups.length) {
        verifyValue = await runVerify(repo, jobsDir, planGroups)
        for (const item of verifyValue.groups || []) {
          groupRows.push(item)
        }
        // 把 Python 的扁平错误归到顶层；保留 group_id / field
        for (const item of verifyValue.errors || []) {
          errors.push({
            group_id: String(item.group_id || ''),
            ...(item.field ? { field: item.field } : {}),
            code: String(item.code || 'verify_error'),
            message: String(item.message || '字段配置校验失败'),
          })
        }
        for (const item of verifyValue.warnings || []) {
          warnings.push(item)
        }
      }
    }
    return {
      ok: errors.length === 0,
      errors,
      warnings,
      groups: groupRows,
      verify: verifyValue,
    }
  }

  /** 单个组 → `journal verify` 的计划组（把 sheet 的落地路径还原出来）。 */
  function planGroup(group, index, doc) {
    const gid = String(group?.group_id || group?.id || `g${index}`)
    const sheets = []
    const resolve = sheetResolver(doc)
    for (const sheet of Array.isArray(group?.sheets) ? group.sheets : []) {
      const entry = resolve(sheet)
      if (entry) sheets.push(entry)
    }
    const out = {
      group_id: gid,
      kind: String(group?.kind || '').trim(),
      columns: Array.isArray(group?.columns) ? group.columns.map(String) : [],
      mapping: (group?.mapping && typeof group.mapping === 'object') ? group.mapping : {},
      sheets,
    }
    for (const key of ['account', 'direction', 'party']) {
      if (group?.[key] && typeof group[key] === 'object') out[key] = group[key]
    }
    return out
  }

  function sheetResolver(doc) {
    const sheetsById = new Map(((doc && doc.sheets) || []).map((sheet) => [sheet.id, sheet]))
    const filesById = new Map(((doc && doc.files) || []).map((file) => [file.id, file]))
    return (sheet) => {
      if (!sheet) return null
      if (typeof sheet === 'string') {
        const item = sheetsById.get(sheet)
        const file = item && filesById.get(item.file)
        if (!item || !file) return null
        return {
          path: file.path,
          file: file.filename || basename(file.path || ''),
          sheet: item.name || '',
          header_row: item.header_row,
          header_rows: item.header_rows || 1,
          include: item.include !== false,
        }
      }
      if (typeof sheet !== 'object') return null
      // 工作区里的 sheet 引用（只给了 id）
      if (sheet.id && !sheet.path && !sheet.file && sheetsById.has(sheet.id)) {
        return sheetResolver(doc)(sheet.id)
      }
      const path = sheet.path || (sheet.file && !doc ? sheet.file : sheet.file)
      if (!path) return null
      return {
        path: String(path),
        file: basename(String(path)),
        sheet: String(sheet.name || sheet.sheet || ''),
        header_row: sheet.header_row,
        header_rows: sheet.header_rows || 1,
        include: sheet.include !== false,
      }
    }
  }

  /** 调 CLI `journal verify`；`ok:false` 是正常校验结果，不抛出。 */
  async function runVerify(repo, jobsDir, planGroups) {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-journal-verify-'))
    const file = join(dir, 'plan.json')
    try {
      writeFileSync(file, JSON.stringify({ groups: planGroups }), 'utf8')
      const result = await runJournal({
        python: settings.pythonFor(repo),
        repo,
        args: ['verify', file],
        timeoutMs: 300_000,
        env: { JOURNAL_JOBS_DIR: jobsDir },
      })
      if (!result.ok) throw new Error(result.error || '字段配置校验失败')
      const value = result.value || {}
      if (typeof value.ok !== 'boolean'
          || !Array.isArray(value.errors) || !Array.isArray(value.groups)) {
        throw new Error(value.error || '校验命令没有返回结果')
      }
      return value
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录 */ }
    }
  }

  async function save(agent, payload) {
    const incoming = normalizeIncoming(payload)
    const existingId = String(payload?.id || '').trim()
    if (!incoming.groups.length && existingId) throw new Error('没有要保存的资料')
    const { repo, jobs: jobsDir } = await root(agent)

    let doc
    let folder
    let fresh = false
    if (existingId) {
      if (!/^task_[a-z0-9_]+$/.test(existingId)) throw new Error('工作区 id 不合法')
      folder = join(jobsDir, TASKS_DIR, existingId)
      const meta = join(folder, 'task.json')
      if (!existsSync(meta)) throw new Error('工作区不存在')
      doc = fromLegacy(JSON.parse(readFileSync(meta, 'utf8')))
      if (!Array.isArray(doc.groups)) throw new Error('这是旧格式的工作区，已作废，请新建一个')
    } else {
      const id = `task_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
      folder = join(jobsDir, TASKS_DIR, id)
      mkdirSync(folder, { recursive: true })
      fresh = true
      doc = {
        id,
        name: '',
        created_at: new Date().toISOString(),
        files: [],
        sheets: [],
        groups: [],
        prepared: {},
      }
    }

    // ① 整批校验（还没复制任何文件）：已有类型不能再加；新页面还要过字段门槛。
    // 整段放在 try 里：新工作区任何一步失败都要把刚建的目录删掉，不留空壳。
    doc.files = Array.isArray(doc.files) ? doc.files : []
    doc.sheets = Array.isArray(doc.sheets) ? doc.sheets : []
    doc.groups = Array.isArray(doc.groups) ? doc.groups : []
    if (existingId) {
      const busy = activeJobOf(jobsDir, existingId)
      if (busy) {
        throw new Error('这个工作区有运行还没结束（正在跑或等复核），等它跑完再加资料。')
      }
    }
    let copied = []
    const changed = []
    try {
      const groups = mergeGroups(incoming.groups, incoming.legacy)
      const verdict = await validateIntake(agent, {
        mode: 'save', groups, doc, legacy: incoming.legacy,
      })
      if (!verdict.ok) {
        throw new Error(summarizeErrors(verdict.errors))
      }

      // ② 复制文件：一个物理文件只存一份，组之间共用
      const fileCache = new Map()
      for (const group of groups) {
        const ids = []
        for (const sheet of group.sheets) {
          if (!fileCache.has(sheet.file)) {
            fileCache.set(sheet.file, storeFile(folder, doc, sheet.file, (path) => copied.push(path)))
          }
          const file = fileCache.get(sheet.file)
          const sid = shortId('s_', `${file.id}\u0000${sheet.name}`)
          let entry = (doc.sheets || []).find((item) => item.id === sid)
          if (!entry) {
            entry = { id: sid, file: file.id, name: sheet.name }
            doc.sheets.push(entry)
          }
          entry.header_row = sheet.header_row
          entry.header_rows = sheet.header_rows
          entry.include = sheet.include !== false
          entry.hidden = !!sheet.hidden
          entry.columns = sheet.columns || []
          if (sheet.legacy_mapping) entry.legacy_mapping = sheet.legacy_mapping
          ids.push(sid)
        }
        group._sheetIds = ids
      }

      // ③ 落组：同 kind + 同签名在同一个工作区里并成一组
      for (const group of groups) {
        const gid = incoming.legacy
          ? shortId('g_', `legacy:${group.kind}:${doc.groups.length}`)
          : shortId('g_', `${group.kind}\u0000${group.signature}`)
        let target = (doc.groups || []).find((item) => item.id === gid)
        if (!target) {
          target = {
            id: gid,
            kind: group.kind,
            signature: group.signature,
            columns: group.columns || [],
            mapping: group.mapping || {},
            sheets: [],
          }
          if (group.legacy) target.legacy = true
          doc.groups.push(target)
        }
        if (!changed.some((item) => item.group === target.id)) {
          changed.push({
            group: target.id,
            kind: target.kind,
            fields: Object.keys(group.mapping || target.mapping || {}),
          })
        }
        for (const sid of group._sheetIds || []) {
          if (!target.sheets.includes(sid)) target.sheets.push(sid)
        }
        if (Object.keys(group.mapping || {}).length) target.mapping = group.mapping
      }

      if (fresh) {
        const first = (doc.files || [])[0]
        doc.sha256 = first ? first.sha256 : ''
        doc.name = String(payload?.name || '').trim()
          || (first ? first.filename.replace(/\.[^.]+$/, '') : '')
          || `工作区 ${new Date().toISOString().slice(5, 16).replace('T', ' ')}`
      }

      // ④ 配账（解析 + 科目组合）只属于序时账：加了账就（重）算一次。
      // 账达不到门槛就别把工作区落下来：它建出来也跑不动。
      await refreshLedger(agent, doc)
      const saved = (doc.prepared || {}).ledger
      if (saved && saved.combo && saved.combo.ok === false) {
        throw new Error(`这份账还不能用：${saved.combo.error}`)
      }
      // 配置版本 +1、写审计；智能上传由页面在「未改动 AI 方案」时带 ai-confirmed
      const source = payload?.source === 'ai-confirmed' ? 'ai-confirmed' : 'manual'
      bumpConfig(doc, { action: 'add', by: source, changed })
      doc.modified_at = new Date().toISOString()
      writeFileSync(join(folder, 'task.json'), JSON.stringify(doc, null, 2), 'utf8')
      // 成功加入之后才学：只学人确认后的最终配置；库写失败不挡保存
      const warnings = []
      if (!incoming.legacy) {
        const learnedGroups = changed
          .map((item) => (doc.groups || []).find((group) => group.id === item.group))
          .filter(Boolean)
        try {
          await learnIntake(agent, learnedGroups, source)
        } catch (error) {
          warnings.push(`映射沉淀未写入：${error?.message || error}`)
        }
      }
      return {
        ...summary(doc, {}), standard: ledgerStandard(doc),
        ...(warnings.length ? { warnings } : {}),
      }
    } catch (error) {
      // 失败不留半批：这次复制进来的文件删掉；新工作区连目录一起删。
      for (const path of copied) rmSync(path, { force: true })
      if (fresh) rmSync(folder, { recursive: true, force: true })
      throw error
    }
  }

  /**
   * 改已加入工作区的字段配置（v1 只改已有组的 kind + mapping）。
   *
   * 不能增删组/sheet/文件，不能把组改成 ignore；数据本身不可变。成功则
   * `config_rev + 1`、追加 config_history、重算序时账 prepared，并写沉淀库
   *（库写失败不影响配置保存，只在返回里带 warnings）。任何一步失败都还原
   * `task.json` 字节与 `ledger/`，不留半改。
   */
  async function configure(agent, payload) {
    const id = String(payload?.id || '').trim()
    if (!/^task_[a-z0-9_]+$/.test(id)) throw new Error('工作区 id 不合法')
    const patch = Array.isArray(payload?.groups) ? payload.groups : null
    if (!patch) throw new Error('要给 groups：[{id, kind, mapping}]')
    const { repo, jobs: jobsDir } = await root(agent)
    const folder = join(jobsDir, TASKS_DIR, id)
    const meta = join(folder, 'task.json')
    if (!existsSync(meta)) throw new Error('工作区不存在')

    const oldText = readFileSync(meta, 'utf8')
    let rawDoc
    try {
      rawDoc = JSON.parse(oldText)
    } catch {
      throw new Error('task.json 不是合法 JSON')
    }
    const doc = fromLegacy(rawDoc)
    const groups = Array.isArray(doc.groups) ? doc.groups : []
    if (!groups.length) throw new Error('这个工作区还没有资料，没有字段配置可改')

    const busy = activeJobOf(jobsDir, id)
    if (busy) {
      throw new Error('这个工作区有运行还没结束（正在跑或等复核），等它跑完再改字段配置。')
    }
    if (!patch.length) throw new Error('没有要修改的组')

    const byId = new Map(groups.map((group) => [group.id, group]))
    const seen = new Set()
    const patches = new Map()
    for (const item of patch) {
      const gid = String(item?.id ?? item?.group_id ?? '').trim()
      if (!gid) throw new Error('每组要给 id')
      if (!byId.has(gid)) throw new Error(`组 ${gid} 不存在：只能改已有组的类型与映射`)
      if (seen.has(gid)) throw new Error(`组 ${gid} 重复提交`)
      seen.add(gid)
      const kind = String(item?.kind || '').trim()
      if (!kind) throw new Error(`组 ${gid} 没给 kind`)
      if (kind === 'ignore') throw new Error('不能把已加入的组改为「忽略」')
      const mapping = (item?.mapping && typeof item.mapping === 'object' && !Array.isArray(item.mapping))
        ? { ...item.mapping } : {}
      patches.set(gid, { kind, mapping })
    }
    for (const group of groups) {
      if (!seen.has(group.id)) {
        throw new Error(`缺少组 ${group.id} 的配置（要一次提交全部组的 kind/mapping）`)
      }
    }

    const changed = []
    const nextGroups = groups.map((group) => {
      const next = patches.get(group.id)
      const oldKind = String(group.kind || '').trim()
      const oldMapping = group.mapping || {}
      const kindChanged = oldKind !== String(next.kind || '').trim()
      const fields = []
      const keys = new Set([...Object.keys(oldMapping), ...Object.keys(next.mapping)])
      for (const key of keys) {
        if (oldMapping[key] !== next.mapping[key]) fields.push(key)
      }
      if (kindChanged || fields.length) {
        changed.push({
          group: group.id,
          kind: next.kind,
          ...(kindChanged ? { previous_kind: oldKind } : {}),
          fields,
        })
      }
      return { ...group, kind: next.kind, mapping: next.mapping }
    })

    const verdict = await validateIntake(agent, {
      mode: 'edit', groups: nextGroups, doc, legacy: false,
    })
    if (!verdict.ok) throw new Error(summarizeErrors(verdict.errors))

    // 备份派生目录（账解析结果 / prepare.json）；task.json 原文已在内存
    const ledgerDir = join(folder, 'ledger')
    const backupDir = join(folder, `.ledger-backup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    let backedUp = false
    if (existsSync(ledgerDir)) {
      renameSync(ledgerDir, backupDir)
      backedUp = true
    }
    const writeMeta = () => writeFileSync(meta, JSON.stringify(doc, null, 2), 'utf8')
    try {
      doc.groups = nextGroups
      bumpConfig(doc, { action: 'edit', by: 'manual', changed })
      doc.modified_at = new Date().toISOString()
      // 先落新 task.json，再重算派生；提前写是为了中途失败也能由备份还原
      writeMeta()
      const hasLedger = nextGroups.some((group) => group.kind === 'ledger')
      if (hasLedger) {
        await refreshLedger(agent, doc)
        const saved = (doc.prepared || {}).ledger
        if (saved && saved.combo && saved.combo.ok === false) {
          throw new Error(`这份账还不能用：${saved.combo.error || '配账失败'}`)
        }
      } else {
        // 没有账了：清掉账的派生缓存，别让页面还显示旧组合
        if (doc.prepared) delete doc.prepared.ledger
      }
      writeMeta()
      if (backedUp) rmSync(backupDir, { recursive: true, force: true })
    } catch (error) {
      // 还原 task.json 与账派生目录
      try { writeFileSync(meta, oldText, 'utf8') } catch { /* 尽力还原 */ }
      try { rmSync(ledgerDir, { recursive: true, force: true }) } catch { /* 新目录可能没建 */ }
      if (backedUp && existsSync(backupDir)) {
        try { renameSync(backupDir, ledgerDir) } catch { /* 保留备份比丢了好 */ }
      }
      throw error
    }

    const warnings = []
    try {
      await learnIntake(agent, nextGroups, 'manual')
    } catch (error) {
      warnings.push(`映射沉淀未写入：${error?.message || error}`)
    }
    return { ...summary(doc, {}), standard: ledgerStandard(doc), warnings }
  }

  /** 把已确认的最终配置写进沉淀库（只对非 ignore、有列名和映射的组）。 */
  async function learnIntake(agent, groups, source) {
    const entries = (Array.isArray(groups) ? groups : [])
      .filter((group) => group && group.kind && group.kind !== 'ignore'
        && Array.isArray(group.columns) && group.columns.length
        && group.mapping && Object.keys(group.mapping).length)
      .map((group) => ({
        kind: String(group.kind),
        columns: group.columns.map(String),
        mapping: { ...group.mapping },
      }))
    if (!entries.length) return { learned: { signatures: 0, words: 0 } }
    const { repo, jobs: jobsDir } = await root(agent)
    const dir = mkdtempSync(join(tmpdir(), 'dsh-journal-learn-'))
    const file = join(dir, 'plan.json')
    try {
      writeFileSync(file, JSON.stringify({
        source: source === 'ai-confirmed' ? 'ai-confirmed' : 'manual',
        groups: entries,
      }), 'utf8')
      const result = await runJournal({
        python: settings.pythonFor(repo),
        repo,
        args: ['intake-learn', file],
        timeoutMs: 60_000,
        env: { JOURNAL_JOBS_DIR: jobsDir },
      })
      if (!result.ok) throw new Error(result.error || '写沉淀库失败')
      const value = result.value || {}
      if (value.ok === false) throw new Error(value.error || '写沉淀库失败')
      return value
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录 */ }
    }
  }

  /** 工作区当前的配置版本（起跑时带进 `--option config_rev=`）。 */
  function configRevOf(repo, id) {
    try {
      const doc = JSON.parse(readFileSync(metaPath(repo, id), 'utf8'))
      return Number(doc.config_rev) || 0
    } catch {
      return 0
    }
  }

  /** 组级门槛检查（保留给内部/旧调用）：返回缺哪些必须字段，不抛错。 */
  async function checkGroup(agent, repo, group) {
    const verdict = await validateIntake(agent, {
      mode: 'save', groups: [group], doc: null,
    })
    const missing = verdict.errors
      .filter((item) => item.code === 'missing_required')
      .map((item) => item.field)
    const missingLabels = verdict.errors
      .filter((item) => item.code === 'missing_required')
      .map((item) => String(item.message || '').replace(/^缺必须字段：/, '') || item.field)
    return {
      mapping: group.mapping || {},
      missing,
      missing_labels: missingLabels,
      errors: verdict.errors,
      warnings: verdict.warnings,
      ok: verdict.ok,
    }
  }

  /** 重算某个工作区的资料（页面上的"重算"按钮）：只对账有意义。 */
  async function prepare(agent, id) {
    const { jobs: jobsDir } = await root(agent)
    const folder = join(jobsDir, TASKS_DIR, String(id || ''))
    const meta = join(folder, 'task.json')
    if (!existsSync(meta)) throw new Error('工作区不存在')
    const doc = fromLegacy(JSON.parse(readFileSync(meta, 'utf8')))
    await refreshLedger(agent, doc)
    writeFileSync(meta, JSON.stringify(doc, null, 2), 'utf8')
    return { ...summary(doc, {}), standard: ledgerStandard(doc) }
  }

  /**
   * 把「账上写法 → 标准一级科目」写进别名表，然后重新解析这份账。
   *
   * 别名表是**全局**的（所有账共用），所以这一步只在配账时由人确认：写进去
   * 之后，别的账里同样的写法也会按新映射归一。写表由 Python 那边做（校验目标
   * 科目合法、原子写盘、清缓存），这里只负责把它接回这份账的 prepared。
   */
  async function mapSubjects(agent, id, pairs) {
    const { repo, jobs: jobsDir } = await root(agent)
    const folder = join(jobsDir, TASKS_DIR, String(id || ''))
    const meta = join(folder, 'task.json')
    if (!existsSync(meta)) throw new Error('工作区不存在')

    const entries = Object.entries(pairs || {})
      .map(([raw, target]) => [String(raw || '').trim(), String(target || '').trim()])
      .filter(([raw, target]) => raw && target)
    if (!entries.length) throw new Error('没有要写入的对应关系')

    const python = settings.pythonFor(repo)
    // 一条对应一个 `--set`：页面一次提交的是一整批科目，别把多个值塞给同一个开关
    // —— argparse 那边虽然也认 `--set a=b c=d`，但拼成重复开关最不容易再踩回来。
    const args = ['alias']
    for (const [raw, target] of entries) args.push('--set', `${raw}=${target}`)
    const result = await runJournal({ python, repo, args, timeoutMs: 60_000 })
    if (!result.ok) throw new Error(result.error || '写别名表失败')
    const value = result.value || {}
    if (value.ok === false) throw new Error(value.error || '写别名表失败')

    // 别名表变了：重新解析这份账（归一化 + 未知清单都重算），页面据此刷新
    const doc = fromLegacy(JSON.parse(readFileSync(meta, 'utf8')))
    await refreshLedger(agent, doc)
    writeFileSync(meta, JSON.stringify(doc, null, 2), 'utf8')
    return { ...summary(doc, {}), standard: ledgerStandard(doc), alias: value }
  }

  /**
   * 已解析账的目录；账还没解析过就先补一次（0.6 秒），再返回。
   *
   * 没账的工作区（只跑银行流水合并）返回空串：那种工作区不需要 prepared。
   */
  async function ensure(agent, id) {
    const { jobs: jobsDir } = await root(agent)
    const folder = join(jobsDir, TASKS_DIR, String(id || ''))
    if (!existsSync(join(folder, 'task.json'))) throw new Error('工作区不存在')
    const doc = fromLegacy(JSON.parse(readFileSync(join(folder, 'task.json'), 'utf8')))
    const hasLedger = (doc.groups || []).some((group) => group.kind === 'ledger')
    if (!hasLedger) return ''
    const dir = join(folder, 'ledger', PREPARED_DIR)
    if (existsSync(join(dir, 'raw.parquet')) && existsSync(join(dir, 'schema.json'))) {
      return dir
    }
    await refreshLedger(agent, doc)
    writeFileSync(join(folder, 'task.json'), JSON.stringify(doc, null, 2), 'utf8')
    return dir
  }

  /**
   * 删任务 = **真删**（任务目录 + 它名下的运行记录）。
   *
   * 以前是挪进 `_storage_jobs/.trash/`，理由是"点错一下找不回来"。但那条路只有
   * 半个：页面没有回收站、命令行也没有恢复入口，删掉的东西只是换个地方继续占着
   * 几十兆，谁都不会再去打开它。放弃一半的保护，比没有保护更糟——它给人"还能找回来"
   * 的错觉，同时把目录越堆越大。
   *
   * 所以这里只留一条路：删就删干净，误删靠页面上的两步确认挡住（先点「删除」，
   * 顶上的红条写清要删什么，再点「删除 ✓」）。旧版本已经压进 `.trash` 的东西
   * 不动——那是别人的数据，只报大小，清不清由人点 `purgeTrash()`。
   */
  async function remove(agent, id) {
    const taskId = String(id || '')
    if (!/^task_[a-z0-9_]+$/.test(taskId)) throw new Error('任务 id 不合法')
    const { jobs: jobsDir } = await root(agent)
    const folder = join(jobsDir, TASKS_DIR, taskId)
    if (!existsSync(folder)) throw new Error('任务不存在')

    let bytes = dirSize(folder)
    // 先删运行记录，再删任务自己：中途出错时任务还在，页面不会显示"没了但产物还在"
    let dropped = 0
    for (const job of scanJobs(jobsDir)) {
      if (job.task !== taskId) continue
      if (!/^[A-Za-z0-9_-]+$/.test(job.job_id)) continue
      // 新布局下 job 就在 <ws>/jobs 里，会随工作区一起删；这里只补删
      // 旧布局/没有归到工作区目录里的运行。
      const target = job.dir || findJobDir(jobsDir, job.job_id)
      if (!target || target === folder || target.startsWith(folder + sep)) {
        // 新布局的 job 就在 folder 里，随工作区一起删；只计数，不重复删
        dropped += target ? 1 : 0
        continue
      }
      bytes += dirSize(target)
      rmSync(target, { recursive: true, force: true })
      dropped += 1
    }
    rmSync(folder, { recursive: true, force: true })
    return { ok: true, jobs: dropped, bytes }
  }

  /**
   * 旧版本留下的 `.trash` 还有多少：只统计，不碰。
   *
   * 列任务时顺手带上，页面在右栏底下显示一行"回收站残留 N 项 · 32MB"。
   * 留着不删是因为"删掉它们"这个决定应该由人点，不该由升级悄悄做掉。
   *
   * 结果按 `.trash` 的 mtime 缓存：页面每 5 秒列一次任务，而量一遍 32MB 目录
   * 要爬几万个 stat——不缓存的话这一行提示会变成一个常驻的磁盘扫描。
   * （现在没有任何代码往 `.trash` 里写，mtime 变了只可能是人删了或清了。）
   */
  function trashInfo(jobsDir) {
    const bin = join(jobsDir, TRASH_DIR)
    if (!existsSync(bin)) {
      trashCache.delete(jobsDir)
      return { count: 0, bytes: 0 }
    }
    let sig = ''
    try {
      sig = String(statSync(bin).mtimeMs)
    } catch {
      sig = ''
    }
    const hit = sig ? trashCache.get(jobsDir) : null
    if (hit && hit.sig === sig) return hit.info

    let count = 0
    let bytes = 0
    try {
      for (const entry of readdirSync(bin, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        count += 1
        bytes += dirSize(join(bin, entry.name))
      }
    } catch {
      return { count: 0, bytes: 0 }
    }
    const info = { count, bytes }
    if (sig) trashCache.set(jobsDir, { sig, info })
    return info
  }

  /** 清空 `.trash`（页面上的显式动作，不是删除任务的副产品）。 */
  async function purgeTrash(agent) {
    const { jobs: jobsDir } = await root(agent)
    const info = trashInfo(jobsDir)
    if (!info.count) return { ok: true, ...info }
    rmSync(join(jobsDir, TRASH_DIR), { recursive: true, force: true })
    return { ok: true, ...info }
  }

  /**
   * 跑 `journal prepare`：解析账（raw.parquet + schema.json）+ 原生账上的科目组合。
   *
   * 不做 SS 归一化——归一化后的"模式"是对方科目分析自己的逻辑，不是账的属性。
   *
   * 走 `runJournal` 而不是自己 spawn 一份：管道里的中文默认按 cp936 编码，
   * 那边固定了 `PYTHONIOENCODING=utf-8`/`PYTHONUTF8=1`，自己抄一个精简版就会
   * 把 RESULT 里带中文的字段解成乱码（写进 task.json 之后还看不出来）。
   */
  async function prepareTask(agent, folder, doc) {
    const { repo } = await root(agent)
    const python = settings.pythonFor(repo)
    const out = join(folder, 'ledger', PREPARED_DIR)
    const plan = ledgerPlan(doc)

    let args
    if (plan) {
      const planPath = join(folder, 'ledger', 'prepare.json')
      mkdirSync(join(folder, 'ledger'), { recursive: true })
      writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8')
      args = ['prepare', '--plan', planPath, '--out', out, '--gate']
    } else {
      const fallback = ledgerFallback(doc)
      if (!fallback) throw new Error('这份账没有可读的 sheet')
      args = ['prepare', fallback.file, '--out', out, '--gate']
      if (fallback.sheet) args.push('--sheet', fallback.sheet)
      if (fallback.header_row !== null && fallback.header_row !== undefined
          && fallback.header_row !== '') {
        args.push('--header-row', String(Number(fallback.header_row)))
      }
      if (Number(fallback.header_rows) > 1) {
        args.push('--header-rows', String(Number(fallback.header_rows)))
      }
      if (fallback.mapping && Object.keys(fallback.mapping).length) {
        args.push('--mapping', JSON.stringify(fallback.mapping))
      }
    }

    const result = await runJournal({ python, repo, args, timeoutMs: 300_000 })
    if (!result.ok) throw new Error(result.error || 'prepare 失败')
    const value = result.value || {}
    if (value.ok === false) throw new Error(value.error || 'prepare 失败')
    return { ...value, at: new Date().toISOString() }
  }

  /**
   * 重算工作区里的账：解析 + 科目组合 + 未知科目清单。
   *
   * 失败不抛：一份账配不上（列名改了、文件坏了）是整个工作区的状态，页面上
   * 要看得见「组合没算出来」，而不是连工作区都存不进去。错误留在账的 combo 里。
   */
  async function refreshLedger(agent, doc) {
    const { jobs: jobsDir } = await root(agent)
    const folder = join(jobsDir, TASKS_DIR, doc.id)
    const hasLedger = (doc.groups || []).some((group) => group.kind === 'ledger')
    if (!hasLedger) return
    let combo
    try {
      combo = await prepareTask(agent, folder, doc)
    } catch (error) {
      combo = { ok: false, error: error.message }
    }
    if (!doc.prepared) doc.prepared = {}
    doc.prepared.ledger = {
      prepared: combo.ok === false ? null : { at: combo.at, rows: combo.rows },
      combo,
      unknown: combo.unknown || [],
      standard: combo.standard || [],
    }
  }

  function ledgerStandard(doc) {
    return (doc.prepared && doc.prepared.ledger && doc.prepared.ledger.standard) || []
  }

  function metaPath(repo, id) {
    return join(settings.jobsFor(repo), TASKS_DIR, String(id || ''), 'task.json')
  }

  /** 这个任务绑的复核会话 id（还没停过复核位就是空串）。 */
  function sessionOf(repo, id) {
    try {
      const doc = JSON.parse(readFileSync(metaPath(repo, id), 'utf8'))
      return String(doc.session || '')
    } catch {
      return ''
    }
  }

  /** 记下这个任务的复核会话（连带建它时用的 preset）；任务不在了返回 false。 */
  function setSession(repo, id, sessionId, preset) {
    const file = metaPath(repo, id)
    try {
      const doc = JSON.parse(readFileSync(file, 'utf8'))
      doc.session = String(sessionId || '')
      doc.session_preset = String(preset || '')
      writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8')
      return true
    } catch {
      return false
    }
  }

  /**
   * 这个任务的复核会话是用哪个 preset 建的；老任务没有这个字段 → 空串。
   *
   * 用途是"会话能力不够就换一个"：preset 决定会话有没有读文件、跑脚本的工具，
   * 换了配置（或老会话压根没带 preset）就得重建，不能接着用一个没有工具的会话。
   */
  function presetOf(repo, id) {
    try {
      const doc = JSON.parse(readFileSync(metaPath(repo, id), 'utf8'))
      return String(doc.session_preset || '')
    } catch {
      return ''
    }
  }

  return { list, save, configure, prepare, mapSubjects, ensure, remove, purgeTrash,
           sessionOf, presetOf, setSession, validateIntake, configRevOf }
}


// ============================================================================
// 文件 / 账计划
// ============================================================================

/**
 * 把一份原件复制进 `<ws>/files/`；同名但内容不同就加 `_2` 后缀。
 * 同一个文件在多个组里出现时由调用方按源路径缓存，这里不重复复制。
 */
function storeFile(folder, doc, source, onCopy) {
  if (!existsSync(source)) throw new Error(`文件不存在：${source}`)
  if (!Array.isArray(doc.files)) doc.files = []
  const original = basename(source)
  const sha = sha256Of(source)
  const known = (doc.files || []).find((item) => item.filename === original
    && item.sha256 === sha)
  if (known) return known

  const dir = join(folder, FILES_DIR)
  mkdirSync(dir, { recursive: true })
  let filename = original
  let target = join(dir, filename)
  let bump = 1
  while (existsSync(target)) {
    bump += 1
    const stem = original.replace(/\.[^.]+$/, '')
    const ext = (original.match(/\.[^.]+$/) || [''])[0]
    filename = `${stem}_${bump}${ext}`
    target = join(dir, filename)
  }
  copyFileSync(source, target)
  if (typeof onCopy === 'function') onCopy(target)
  const entry = {
    id: shortId('f_', `${filename}\u0000${sha}`),
    filename,
    path: target,
    bytes: statSize(target),
    sha256: sha,
  }
  doc.files.push(entry)
  return entry
}

/**
 * 账的读法计划：同表头的多张 sheet 一起读。
 *
 * 只有所有参与的表都确认过表头行，才出计划；缺一行就返回 null，让调用方
 * 退回老的单文件读法（老工作区没存 header_row 的情况）。老工作区真有多张表
 * 又没确认表头行，`ledgerFallback()` 会拒绝——不拿第一张硬读。
 */
function ledgerPlan(doc) {
  const groups = (doc.groups || []).filter((group) => group.kind === 'ledger')
  if (!groups.length) return null
  const files = new Map((doc.files || []).map((item) => [item.id, item]))
  const sheets = new Map((doc.sheets || []).map((item) => [item.id, item]))
  const rows = []
  for (const group of groups) {
    for (const sid of group.sheets || []) {
      const sheet = sheets.get(sid)
      if (!sheet || sheet.include === false) continue
      const file = files.get(sheet.file)
      if (!file) continue
      if (sheet.header_row === undefined || sheet.header_row === null
          || sheet.header_row === '') {
        return null
      }
      rows.push({
        file: file.path,
        sheet: String(sheet.name || ''),
        header_row: Number(sheet.header_row),
        header_rows: Math.max(1, Number(sheet.header_rows || 1) || 1),
      })
    }
  }
  if (!rows.length) return null

  const mapping = groups[0].mapping || {}
  for (const group of groups.slice(1)) {
    if (JSON.stringify(group.mapping || {}) !== JSON.stringify(mapping)) {
      throw new Error('账的多个组映射不一致：不同表头的账不能拼成一份（不做语义合并）')
    }
  }
  return { kind: 'ledger', sheets: rows, mapping }
}

/** 老的单文件读法：只有一张参与的表时才允许退回。 */
function ledgerFallback(doc) {
  const groups = (doc.groups || []).filter((group) => group.kind === 'ledger')
  const files = new Map((doc.files || []).map((item) => [item.id, item]))
  const sheets = new Map((doc.sheets || []).map((item) => [item.id, item]))
  const included = []
  for (const group of groups) {
    for (const sid of group.sheets || []) {
      const sheet = sheets.get(sid)
      if (!sheet || sheet.include === false) continue
      const file = files.get(sheet.file)
      if (file) included.push({ sheet, file, mapping: group.mapping || {} })
    }
  }
  if (!included.length) return null
  if (included.length > 1) {
    throw new Error('这份账有多张表，但还没逐张确认表头行。'
      + '先在「加资料」里重新读一次表头，再重算。')
  }
  const first = included[0]
  return {
    file: first.file.path,
    sheet: first.sheet.name || '',
    header_row: first.sheet.header_row,
    header_rows: first.sheet.header_rows,
    mapping: first.mapping,
  }
}

/** 纯函数：列名 + 类型 → 映射 + 缺哪些必须字段（走 `journal map`，不读文件）。 */
async function mapColumns(python, repo, kind, columns) {
  const args = ['map', '--kind', String(kind), '--columns', JSON.stringify(columns || [])]
  const result = await runJournal({ python, repo, args, timeoutMs: 60_000 })
  if (!result.ok) throw new Error(result.error || '字段映射校验失败')
  const value = result.value || {}
  if (value.ok === false) throw new Error(value.error || '字段映射校验失败')
  return value
}


// ============================================================================
// 杂项
// ============================================================================

/**
 * 目录占多少字节（递归）。
 *
 * 只为了两件事：删任务时告诉人"释放了多少"，以及旧 `.trash` 的残留有多大。
 * 读不到的文件直接跳过——统计数字比"因为一个坏链接报错"重要。
 */
function dirSize(path) {
  let total = 0
  let entries
  try {
    entries = readdirSync(path, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const child = join(path, entry.name)
    try {
      if (entry.isDirectory()) total += dirSize(child)
      else total += statSync(child).size
    } catch {
      // 删了一半/没权限：算不进去就行
    }
  }
  return total
}

function sha256Of(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function statSize(path) {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** 校验错误 → 一句人话（缺必须字段合并成一条，保留原有可读文案）。 */
function summarizeErrors(errors) {
  const missing = (errors || []).filter((item) => item.code === 'missing_required')
  const others = (errors || []).filter((item) => item.code !== 'missing_required')
  const parts = []
  if (missing.length) {
    const labels = [...new Set(missing
      .map((item) => String(item.message || '').replace(/^缺必须字段：/, '') || item.field)
      .filter(Boolean))]
    if (labels.length) parts.push(`缺必须字段：${labels.join('、')}`)
  }
  for (const item of others) {
    const message = String(item.message || item.code || '字段配置校验失败')
    if (message && !parts.includes(message)) parts.push(message)
  }
  return parts.join('；') || '字段配置校验失败'
}
