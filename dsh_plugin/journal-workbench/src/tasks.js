import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, copyFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, join } from 'node:path'

import { runJournal } from './cli.js'
import { scanJobs } from './store.js'

/**
 * 工作区（workspace）= 一次分析的全部资料 + 在它上面跑过的所有功能。
 *
 * 为什么要它：几个功能对**同一批资料**干活，而且互相有依赖（现金流要等清洗，
 * 核对要等合并）。每个功能各自上传一次，就会出现"这份账配的是这张表、那份账
 * 配的是另一张表"的混乱。
 *
 * 资料按**类型**存（`journal_io/kinds.py`：序时账 / 银行流水 / 采购明细）：
 * 每种类型最多一份，一份可以由多个文件组成（12 个月的流水）。同类型再传一份
 * 直接拒绝——不做替换 / 追加两套分支，要换数据就新建工作区。
 *
 * 工作区目录在 `_storage_jobs/.tasks/<id>/`：`<kind>/` 下放原件（复制进来的，
 * 原文件被挪走、改名都不影响），`ledger/prepared/` 放已解析的账。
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

/** 一份资料的摘要（别把整个 mapping 和几十个 sheet 配置塞给前端）。 */
function summariseDataset(dataset) {
  return {
    kind: String(dataset.kind || ''),
    files: (dataset.files || []).map((item) => {
      const out = { filename: item.filename, file: item.file, bytes: item.bytes || 0 }
      // 逐张确认过的读法（银行流水：哪些 sheet 参加、表头行、映射）要能回到
      // 页面，起跑时也要能摊成 --bank-options
      if (item.options && typeof item.options === 'object') out.options = item.options
      return out
    }),
    mapping: dataset.mapping || {},
    prepared: dataset.prepared || null,
    unknown: dataset.unknown || [],
    combo: dataset.combo || null,
  }
}

/**
 * 工作区摘要：资料清单 + 它名下的运行记录。
 *
 * 页面上「一行摘要」（文件名、多少行、字段配了几个）是**派生的视图**，
 * 真相在 `datasets` 里：账、流水各是一份资料，谁也不再冒充"主文件"。
 */
function summary(doc, runs) {
  const datasets = (doc.datasets || []).map(summariseDataset)
  // 配账（科目组合 / 未知科目）只属于序时账：它是账的属性，不是工作区的属性
  const ledger = datasets.find((item) => item.kind === 'ledger') || null
  const first = ledger || datasets[0] || null
  const head = (first && first.files[0]) || {}
  return {
    id: doc.id,
    name: doc.name,
    created_at: doc.created_at || '',
    session: doc.session || '',
    datasets,
    kinds: datasets.map((item) => item.kind),
    // 右栏与资料卡用的两个数：多少文件、多少行（有账看账，没账看第一份资料）
    filename: head.filename || '',
    bytes: head.bytes || 0,
    sha256: doc.sha256 || '',
    prepared: ledger ? ledger.prepared : null,
    unknown: ledger ? ledger.unknown : [],
    combo: ledger ? ledger.combo : null,
    runs,
  }
}

/** 收上来的资料：只留后端认识的形状，别把页面的临时字段写进 task.json。 */
function cleanDatasets(raw) {
  const out = []
  for (const item of Array.isArray(raw) ? raw : []) {
    if (!item || !item.kind) continue
    const files = []
    for (const file of Array.isArray(item.files) ? item.files : []) {
      if (!file || !file.file) continue
      const entry = { path: String(file.file) }
      if (file.options && typeof file.options === 'object') entry.options = file.options
      files.push(entry)
    }
    if (!files.length) continue
    out.push({
      kind: String(item.kind || '').trim(),
      files,
      mapping: (item.mapping && typeof item.mapping === 'object') ? item.mapping : {},
    })
  }
  return out
}

function assertKinds(datasets, existing) {
  const seen = new Set((existing || []).map((item) => item.kind))
  for (const item of datasets) {
    if (!item.kind) throw new Error('有一份资料没说是什么类型')
    if (seen.has(item.kind)) {
      throw new Error(`这个工作区已经有一份「${item.kind}」资料了。`
        + '同一类资料每个工作区只能有一份；要换数据请新建工作区。')
    }
    seen.add(item.kind)
  }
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
      if (!Array.isArray(doc.datasets)) continue
      const runs = {}
      for (const job of jobs) {
        // 显式归属优先；老任务没记归属，才按哈希认（且不能抢别人已认领的）
        const mine = job.task
          ? job.task === doc.id
          : (!!job.sha256 && job.sha256 === doc.sha256)
        if (!mine) continue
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
   * 存工作区。三种调用：
   *
   *     {name}                新建一个**空工作区**（用户拍板：先建工作区，再往里加资料）
   *     {name, datasets}      新建并顺手放资料（命令行 / 老页面）
   *     {id, datasets}        给已有工作区加一份资料
   *
   * 资料是分几次加的（先账、再流水、再采购明细），每次只问这批是什么。同类型
   * 第二份直接拒绝——不做替换 / 追加两套分支，要换数据就新建工作区。
   */
  async function save(agent, payload) {
    const incoming = cleanDatasets(payload?.datasets)
    const existingId = String(payload?.id || '').trim()
    if (!incoming.length && existingId) throw new Error('没有要保存的资料')
    const { jobs: jobsDir } = await root(agent)

    let doc
    let folder
    if (existingId) {
      if (!/^task_[a-z0-9_]+$/.test(existingId)) throw new Error('工作区 id 不合法')
      folder = join(jobsDir, TASKS_DIR, existingId)
      const meta = join(folder, 'task.json')
      if (!existsSync(meta)) throw new Error('工作区不存在')
      doc = JSON.parse(readFileSync(meta, 'utf8'))
      if (!Array.isArray(doc.datasets)) throw new Error('这是旧格式的工作区，已作废，请新建一个')
      assertKinds(incoming, doc.datasets)
      for (const item of incoming) doc.datasets.push(storeDataset(doc, folder, item))
    } else {
      assertKinds(incoming, [])
      const id = `task_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
      folder = join(jobsDir, TASKS_DIR, id)
      mkdirSync(folder, { recursive: true })
      doc = {
        id,
        name: '',
        datasets: [],
        created_at: new Date().toISOString(),
      }
      for (const item of incoming) doc.datasets.push(storeDataset(doc, folder, item))
      const head = doc.datasets.length ? doc.datasets[0].files[0] : null
      doc.name = String(payload?.name || head?.stem || head?.filename || '').trim()
        || `工作区 ${new Date().toISOString().slice(5, 16).replace('T', ' ')}`
      if (head) doc.sha256 = sha256Of(head.file)
    }

    // 配账（解析 + 科目组合）只属于序时账：加了账就（重）算一次，所有功能共用。
    // 账达不到门槛（缺必须字段 / 解析不了）就别把工作区落下来：它建出来也跑不动，
    // 用户还得自己判断该删还是该修。
    await refreshLedger(agent, doc)
    const ledger = (doc.datasets || []).find((item) => item.kind === 'ledger')
    if (ledger && ledger.combo && ledger.combo.ok === false) {
      if (!existingId) rmSync(folder, { recursive: true, force: true })
      throw new Error(`这份账还不能用：${ledger.combo.error}`)
    }
    writeFileSync(join(folder, 'task.json'), JSON.stringify(doc, null, 2), 'utf8')
    return { ...summary(doc, {}), standard: ledgerStandard(doc) }
  }

  /** 把一份资料的原件复制进工作区目录（文件名保持原样：导出产物要认名字）。 */
  function storeDataset(doc, folder, item) {
    const kindDir = join(folder, item.kind)
    mkdirSync(kindDir, { recursive: true })
    const files = []
    for (const file of item.files) {
      if (!existsSync(file.path)) throw new Error(`文件不存在：${file.path}`)
      let filename = basename(file.path)
      let target = join(kindDir, filename)
      let bump = 1
      // 同一类资料里的两份同名文件（不同目录的"1月.xlsx"）：别互相覆盖
      while (existsSync(target)) {
        bump += 1
        const stem = basename(file.path).replace(/\.[^.]+$/, '')
        const ext = (basename(file.path).match(/\.[^.]+$/) || [''])[0]
        filename = `${stem}_${bump}${ext}`
        target = join(kindDir, filename)
      }
      copyFileSync(file.path, target)
      const saved = {
        filename,
        stem: basename(filename).replace(/\.[^.]+$/, ''),
        file: target,
        bytes: statSize(target),
        sha256: sha256Of(target),
      }
      if (file.options && typeof file.options === 'object') saved.options = file.options
      files.push(saved)
    }
    return { kind: item.kind, files, mapping: item.mapping || {} }
  }

  /** 重算某个工作区的资料（页面上的"重算"按钮）：只对账有意义。 */
  async function prepare(agent, id) {
    const { jobs: jobsDir } = await root(agent)
    const folder = join(jobsDir, TASKS_DIR, String(id || ''))
    const meta = join(folder, 'task.json')
    if (!existsSync(meta)) throw new Error('工作区不存在')
    const doc = JSON.parse(readFileSync(meta, 'utf8'))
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
    const doc = JSON.parse(readFileSync(meta, 'utf8'))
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
    const doc = JSON.parse(readFileSync(join(folder, 'task.json'), 'utf8'))
    const ledger = (doc.datasets || []).find((item) => item.kind === 'ledger')
    if (!ledger) return ''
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
      const target = join(jobsDir, job.job_id)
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
  async function prepareTask(agent, folder, dataset) {
    const { repo } = await root(agent)
    const python = settings.pythonFor(repo)
    const file = dataset.files[0].file
    const out = join(folder, dataset.kind, PREPARED_DIR)
    // --gate：按序时账门槛（所有功能的必须字段并集）再校验一遍。页面拦过一次，
    // 这是服务端那一道，免得直连接口建出一份"所有功能都跑不动"的工作区。
    const args = ['prepare', file, '--out', out, '--gate']
    // 加资料时确认过的读法：表头在第几行 / 读哪张表。给了就按那一行读——
    // 让 prepare 再自己找一遍，可能找出另一个表头行，配出来的账和人对过的
    // 不是同一份。
    const options = (dataset.files[0] && dataset.files[0].options) || {}
    if (options.sheet !== undefined && options.sheet !== null && options.sheet !== '') {
      args.push('--sheet', String(options.sheet))
    }
    if (options.header_row !== undefined && options.header_row !== null
        && options.header_row !== '') {
      args.push('--header-row', String(Number(options.header_row)))
    }
    if (options.header_rows && Number(options.header_rows) > 1) {
      args.push('--header-rows', String(Number(options.header_rows)))
    }
    if (dataset.mapping && Object.keys(dataset.mapping).length) {
      const tmp = join(folder, dataset.kind, '.mapping.json')
      writeFileSync(tmp, JSON.stringify(dataset.mapping), 'utf8')
      args.push('--mapping', `@${tmp}`)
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
    for (const dataset of doc.datasets || []) {
      if (dataset.kind !== 'ledger') continue
      let combo
      try {
        combo = await prepareTask(agent, folder, dataset)
      } catch (error) {
        combo = { ok: false, error: error.message }
      }
      dataset.combo = combo
      dataset.prepared = combo.ok === false ? null : { at: combo.at, rows: combo.rows }
      dataset.unknown = combo.unknown || []
      dataset.standard = combo.standard || []
    }
  }

  function ledgerStandard(doc) {
    const ledger = (doc.datasets || []).find((item) => item.kind === 'ledger')
    return (ledger && ledger.standard) || []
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

  return { list, save, prepare, mapSubjects, ensure, remove, purgeTrash,
           sessionOf, presetOf, setSession }
}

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
