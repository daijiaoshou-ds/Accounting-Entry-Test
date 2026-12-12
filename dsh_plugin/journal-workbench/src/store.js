import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const JOB_ID_RE = /^[0-9A-Za-z_-]{4,64}$/
const TASKS_DIR = '.tasks'
const STANDALONE_DIR = '.standalone'
const JOBS_SUBDIR = 'jobs'

/**
 * job 现在可能在三个位置：
 *   <jobs>/<旧 id>/                旧布局（兼容读取）
 *   <jobs>/.tasks/<task>/jobs/<id>/ 工作区里的运行
 *   <jobs>/.standalone/<id>/        没有工作区的命令行/agent 运行
 *
 * 页面只拿 job_id，所以每次按 id 找目录；目录很小，找到就返回。
 */
export function findJobDir(jobsDir, jobId) {
  if (!jobId || !JOB_ID_RE.test(String(jobId))) return ''
  const direct = join(jobsDir, String(jobId))
  if (existsSync(join(direct, 'state.json'))) return direct
  const standalone = join(jobsDir, STANDALONE_DIR, String(jobId))
  if (existsSync(join(standalone, 'state.json'))) return standalone
  let tasks = []
  try {
    tasks = readdirSync(join(jobsDir, TASKS_DIR), { withFileTypes: true })
  } catch {
    return ''
  }
  for (const entry of tasks) {
    if (!entry.isDirectory()) continue
    const candidate = join(jobsDir, TASKS_DIR, entry.name, JOBS_SUBDIR, String(jobId))
    if (existsSync(join(candidate, 'state.json'))) return candidate
  }
  return ''
}

/**
 * 读 `state.json`（只读）。
 *
 * 任务状态本来就是磁盘上的共享状态：`jobflow` 每跑完一个阶段都原子写一次，
 * 所以"进度"不需要问 Python——直接读文件就是最新的，而且不用为一次轮询
 * 付 2~5 秒的 import torch。
 *
 * 读失败一律返回 null 交给调用方：任务可能刚建、可能被删、可能正在被替换。
 */
export function readState(jobsDir, jobId) {
  const dir = findJobDir(jobsDir, jobId)
  if (!dir) return null
  try {
    const text = readFileSync(join(dir, 'state.json'), 'utf8')
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** 阶段链 → `[读表 ✓ 3.2s, 分类 ✓ 62.1s, 复核 ⏸, 写回 ○]` 的中间数据。 */
export function stageRows(state) {
  const stages = state?.stages || {}
  return Object.entries(stages).map(([id, raw]) => {
    const value = raw && typeof raw === 'object' ? raw : {}
    return {
      id,
      title: String(value.title || id),
      status: String(value.status || 'pending'),
      elapsed: typeof value.elapsed === 'number' ? value.elapsed : null,
      note: String(value.note || value.error || ''),
      count: Number(value?.facts?.count) || 0,
      facts: value.facts && typeof value.facts === 'object' ? value.facts : {},
    }
  })
}

/**
 * 某个 AI 阶段落盘的待办原文（`reviews/<stage>.request.json`）。
 *
 * `journal next` 不返回 `value_enum`（那是 `journal request` 才有），但 agent
 * 交结论时必须知道合法取值——所以从这里补一份。读不到就返回 null，不编。
 */
export function readRequest(jobsDir, jobId, stageId) {
  if (!jobId || !stageId) return null
  const dir = findJobDir(jobsDir, jobId)
  if (!dir) return null
  try {
    const text = readFileSync(
      join(dir, 'reviews', `${stageId}.request.json`),
      'utf8',
    )
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** 某个 AI 阶段已经交过的结论：`{key: value}`（和 `Job.decisions()` 同语义）。 */
export function readDecisions(jobsDir, jobId, stageId) {
  if (!jobId || !stageId) return {}
  const dir = findJobDir(jobsDir, jobId)
  if (!dir) return {}
  try {
    const text = readFileSync(
      join(dir, 'decisions', `${stageId}.json`),
      'utf8',
    )
    const doc = JSON.parse(text)
    const out = {}
    for (const [key, item] of Object.entries(doc.items || {})) {
      if (item && typeof item === 'object' && 'value' in item) out[key] = item.value
    }
    return out
  } catch {
    return {}
  }
}

/** 某个阶段的产物原文（`out/<stage>/<name>` 的表/JSON）。页面不需要，留给以后。 */
export function readArtifactText(jobsDir, jobId, relative) {
  if (!jobId || !relative) return null
  if (relative.includes('..')) return null
  const dir = findJobDir(jobsDir, jobId)
  if (!dir) return null
  try {
    return readFileSync(join(dir, relative), 'utf8')
  } catch {
    return null
  }
}

/**
 * 可下载的产物。
 *
 * 来源是各阶段 state 里的 `artifacts`（`run_export` 写进去的路径）。
 * 两条过滤规则都是从真数据里踩出来的：
 *
 *   - **跳过 `.parquet`**：那是 `target="archive"` 的内部落盘（clean 阶段的
 *     `result.parquet`），不是给人下载的东西，而且它和导出文件撞同一个 key；
 *   - **同一路径只留一个 key**，优先 `result`：一份 Excel 会被登记成
 *     `result` + `sheet:业务分类结果` + …，全都指向同一个文件。
 *
 * 下载接口据此做白名单，不信任前端传来的任意路径。
 */
export function listFiles(state, jobDir) {
  const stages = state?.stages || {}
  const byKey = new Map()
  for (const raw of Object.values(stages)) {
    const artifacts = raw?.artifacts || {}
    for (const [key, path] of Object.entries(artifacts)) {
      if (typeof path !== 'string') continue
      if (path.toLowerCase().endsWith('.parquet')) continue
      byKey.set(key, { key, path }) // 后面的阶段覆盖前面的（export 在 clean 之后）
    }
  }

  const byPath = new Map()
  for (const item of byKey.values()) {
    const previous = byPath.get(item.path)
    if (!previous || (item.key === 'result' && previous.key !== 'result')) {
      byPath.set(item.path, item)
    }
  }

  const files = []
  for (const item of byPath.values()) {
    try {
      const info = statSync(item.path)
      if (!info.isFile()) continue
      files.push({
        key: item.key,
        label: item.key.startsWith('sheet:') ? item.key.slice(6) : item.key,
        filename: item.path.split(/[\\/]/).pop(),
        bytes: info.size,
        path: item.path,
      })
    } catch {
      // 文件没了（被清理/任务被删）——不列出来
    }
  }
  files.sort((a, b) => (a.key === 'result' ? -1 : b.key === 'result' ? 1 : 0))
  return files
}

/**
 * 扫任务目录（等价于 `jobflow.scan`，但只读 state.json、不 import 任何功能）。
 *
 * 字段和 `journal inbox` 保持一致，页面与 agent 看到的是同一份清单。
 */
export function scanJobs(jobsDir) {
  const dirs = []
  const seen = new Set()
  const add = (dir) => {
    if (seen.has(dir) || !existsSync(join(dir, 'state.json'))) return
    seen.add(dir)
    dirs.push(dir)
  }

  // 旧布局：jobs 根下直接是 <job_id>/
  try {
    for (const entry of readdirSync(jobsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && JOB_ID_RE.test(entry.name)) {
        add(join(jobsDir, entry.name))
      }
    }
  } catch {
    return []
  }

  // 没有工作区的运行
  try {
    for (const entry of readdirSync(join(jobsDir, STANDALONE_DIR), { withFileTypes: true })) {
      if (entry.isDirectory() && JOB_ID_RE.test(entry.name)) {
        add(join(jobsDir, STANDALONE_DIR, entry.name))
      }
    }
  } catch { /* 还没有 standalone 目录 */ }

  // 工作区里的运行
  let tasks = []
  try {
    tasks = readdirSync(join(jobsDir, TASKS_DIR), { withFileTypes: true })
  } catch {
    tasks = []
  }
  for (const task of tasks) {
    if (!task.isDirectory()) continue
    const jobs = join(jobsDir, TASKS_DIR, task.name, JOBS_SUBDIR)
    let runs = []
    try {
      runs = readdirSync(jobs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const run of runs) {
      if (run.isDirectory() && JOB_ID_RE.test(run.name)) add(join(jobs, run.name))
    }
  }

  const items = []
  for (const dir of dirs) {
    let state
    try {
      state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
    } catch {
      continue
    }
    const stages = state.stages || {}
    const awaiting = Object.keys(stages).find((id) => stages[id]?.status === 'awaiting') || null
    items.push({
      job_id: state.job_id || dir.split(/[\\/]/).pop(),
      dir,
      feature: state.feature,
      feature_name: state.feature_name || state.feature,
      filename: state?.input?.filename || '',
      sha256: state?.input?.sha256 || '',
      // 归属哪个任务（账套）。老任务没有这个字段，靠 sha256 兜（见 tasks.js）
      task: state?.options?.task || '',
      status: state.status || 'created',
      created_at: state.created_at || '',
      updated_at: state.updated_at || '',
      awaiting,
      awaiting_count: awaiting ? Number(stages[awaiting]?.facts?.count) || 0 : null,
      clean_status: stages.clean?.status || '',
      done_stages: Object.values(stages).filter(
        (s) => s?.status === 'done' || s?.status === 'skipped',
      ).length,
      total_stages: Object.keys(stages).length,
    })
  }
  items.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  return items
}


