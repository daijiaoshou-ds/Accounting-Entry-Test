import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const JOB_ID_RE = /^[0-9A-Za-z_-]{4,64}$/
const TASKS_DIR = '.tasks'
const STANDALONE_DIR = '.standalone'
const JOBS_SUBDIR = 'jobs'

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function childDirs(featuresDir) {
  if (!existsSync(featuresDir)) return []
  try {
    return readdirSync(featuresDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(featuresDir, entry.name))
  } catch {
    return []
  }
}

function childState(runDir, featureId) {
  return readJson(join(runDir, 'features', String(featureId || ''), 'state.json')) || {}
}

function runFeatureRows(run, runDir) {
  const plan = Array.isArray(run?.plan) ? run.plan : []
  return plan.map((fid) => {
    const state = childState(runDir, fid)
    const stages = state.stages || {}
    const awaiting = Object.keys(stages).find((id) => stages[id]?.status === 'awaiting') || null
    const feature = (run.features || {})[fid] || {}
    return {
      id: fid,
      name: feature.name || fid,
      job_id: feature.job_id || state.job_id || '',
      status: state.status || feature.status || 'pending',
      awaiting,
      awaiting_count: awaiting ? Number(stages[awaiting]?.facts?.count) || 0 : null,
    }
  })
}

/**
 * job 现在可能在四个位置：
 *   <jobs>/<旧 id>/                      旧布局（兼容读取）
 *   <jobs>/.tasks/<task>/jobs/<id>/       工作区里的一次运行（Run 或旧单功能 job）
 *   <jobs>/.standalone/<id>/              没有工作区的运行
 *   <run>/features/<feature>/             功能线里的一个功能运行
 *
 * 页面只拿 job_id，所以每次按 id 找目录；目录很小，找到就返回。
 */
export function findJobDir(jobsDir, jobId) {
  if (!jobId || !JOB_ID_RE.test(String(jobId))) return ''
  const id = String(jobId)
  const direct = join(jobsDir, id)
  if (existsSync(join(direct, 'state.json')) || existsSync(join(direct, 'run.json'))) {
    return direct
  }
  const standalone = join(jobsDir, STANDALONE_DIR, id)
  if (existsSync(join(standalone, 'state.json')) || existsSync(join(standalone, 'run.json'))) {
    return standalone
  }

  let workspaces = []
  try {
    workspaces = readdirSync(join(jobsDir, TASKS_DIR), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
  } catch {
    workspaces = []
  }
  const runDirs = []
  for (const workspace of workspaces) {
    const run = join(jobsDir, TASKS_DIR, workspace.name, JOBS_SUBDIR, id)
    if (existsSync(join(run, 'state.json')) || existsSync(join(run, 'run.json'))) return run
    runDirs.push(join(jobsDir, TASKS_DIR, workspace.name, JOBS_SUBDIR))
  }
  runDirs.push(join(jobsDir, STANDALONE_DIR))

  // 功能线里的 child：目录名是 feature id，job_id 在 state.json 里
  for (const root of runDirs) {
    let runs = []
    try {
      runs = readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
    } catch {
      continue
    }
    for (const run of runs) {
      for (const featureDir of childDirs(join(root, run.name, 'features'))) {
        const state = readJson(join(featureDir, 'state.json'))
        if (state?.job_id === id) return featureDir
      }
    }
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
 * 对功能线 Run，返回一份合成状态：顶层还是当前功能的阶段，额外带
 * `run_id` / `plan` / `feature_dir` / `features`。调用方不用为两种目录写两套。
 */
export function readState(jobsDir, jobId, featureId) {
  const dir = findJobDir(jobsDir, jobId)
  if (!dir) return null
  const run = existsSync(join(dir, 'run.json')) ? readJson(join(dir, 'run.json')) : null
  if (run) {
    const plan = Array.isArray(run.plan) ? run.plan : []
    // 页面在看功能线上的哪个功能就返回哪个功能的状态/产物：一个 Run 里
    // bank_merge → bank_match 都跑完后，点回「银行流水合并」不该看到匹配的
    // 阶段和结果（也不该在两个功能页都摆两份下载按钮）。不给 feature 时
    // 仍按 Run 的当前功能（老调用方行为不变）。
    const want = String(featureId || '')
    const current = plan.includes(want) ? want : (run.current || plan[plan.length - 1] || '')
    const state = childState(dir, current)
    const feature = (run.features || {})[current] || {}
    return {
      ...run,
      job_id: run.run_id || jobId,
      run_id: run.run_id || jobId,
      feature: current,
      feature_name: state.feature_name || feature.name || run.pipeline_name,
      status: (want && state.status) || run.status || 'created',
      stages: state.stages || {},
      input: run.input || {},
      options: run.options || {},
      plan,
      feature_map: run.features || {},
      feature_dir: join(dir, 'features', current),
      feature_state: state,
      features: runFeatureRows(run, dir),
    }
  }
  return readJson(join(dir, 'state.json'))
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

/** 阶段属于哪个功能目录：旧 job 就是自己；Run 里按 stage id 找 child。 */
function stageDir(dir, stageId) {
  if (!existsSync(join(dir, 'run.json'))) return dir
  const run = readJson(join(dir, 'run.json')) || {}
  const plan = Array.isArray(run.plan) ? run.plan : []
  for (const fid of plan) {
    const featureDir = join(dir, 'features', fid)
    const state = readJson(join(featureDir, 'state.json')) || {}
    if (state?.stages?.[stageId]) return featureDir
    if (existsSync(join(featureDir, 'reviews', `${stageId}.request.json`))) return featureDir
  }
  const current = run.current || plan[plan.length - 1]
  return current ? join(dir, 'features', current) : dir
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
  return readJson(join(stageDir(dir, stageId), 'reviews', `${stageId}.request.json`))
}

/** 某个 AI 阶段已经交过的结论：`{key: value}`（和 `Job.decisions()` 同语义）。 */
export function readDecisions(jobsDir, jobId, stageId) {
  if (!jobId || !stageId) return {}
  const dir = findJobDir(jobsDir, jobId)
  if (!dir) return {}
  const doc = readJson(join(stageDir(dir, stageId), 'decisions', `${stageId}.json`))
  const out = {}
  for (const [key, item] of Object.entries(doc?.items || {})) {
    if (item && typeof item === 'object' && 'value' in item) out[key] = item.value
  }
  return out
}

/** 某个阶段的产物原文（`out/<stage>/<name>` 的表/JSON）。页面不需要，留给以后。 */
export function readArtifactText(jobsDir, jobId, relative) {
  if (!jobId || !relative) return null
  if (relative.includes('..')) return null
  const dir = findJobDir(jobsDir, jobId)
  if (!dir) return null
  const candidates = [join(dir, relative)]
  if (existsSync(join(dir, 'run.json'))) {
    const run = readJson(join(dir, 'run.json')) || {}
    for (const fid of run.plan || []) {
      candidates.push(join(dir, 'features', fid, relative))
    }
  }
  for (const path of candidates) {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      // 试下一个
    }
  }
  return null
}

function collectFiles(state, dir, prefix, byKey) {
  const stages = state?.stages || {}
  for (const raw of Object.values(stages)) {
    const artifacts = raw?.artifacts || {}
    for (const [key, path] of Object.entries(artifacts)) {
      if (typeof path !== 'string') continue
      if (path.toLowerCase().endsWith('.parquet')) continue
      byKey.set(prefix + key, { key: prefix + key, path })
    }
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
 * 功能线 Run 有多个功能时，key 前缀 `feature:`，避免两个功能的 `result`
 * 互相覆盖。
 */
export function listFiles(state, jobDir) {
  const byKey = new Map()
  if (state?.run_id && existsSync(join(jobDir, 'run.json'))) {
    const run = readJson(join(jobDir, 'run.json')) || {}
    const plan = Array.isArray(run.plan) ? run.plan : []
    for (const fid of plan) {
      const child = readJson(join(jobDir, 'features', fid, 'state.json')) || {}
      collectFiles(child, jobDir, plan.length > 1 ? `${fid}:` : '', byKey)
    }
  } else {
    collectFiles(state, jobDir, '', byKey)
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
      const label = item.key.includes(':') ? item.key : item.key
      files.push({
        key: item.key,
        label: label.startsWith('sheet:') ? label.slice(6) : label,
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

function runRow(runDir, run) {
  const plan = Array.isArray(run.plan) ? run.plan : []
  const rows = runFeatureRows(run, runDir)
  let current = run.current || plan[plan.length - 1] || null
  let awaiting = null
  let awaitingCount = null
  let doneStages = 0
  let totalStages = 0
  let cleanStatus = ''
  let vouchers = null
  for (const row of rows) {
    const state = childState(runDir, row.id)
    const stages = state.stages || {}
    doneStages += Object.values(stages).filter(
      (item) => item?.status === 'done' || item?.status === 'skipped',
    ).length
    totalStages += Object.keys(stages).length
    if (row.id === 'cleaning') {
      cleanStatus = stages.clean?.status || ''
      vouchers = stages.clean?.facts?.vouchers ?? null
    }
    if (row.awaiting) {
      current = row.id
      awaiting = row.awaiting
      awaitingCount = row.awaiting_count
    }
  }
  const primary = run?.input?.files?.[0] || run?.input || {}
  return {
    job_id: run.run_id || runDir.split(/[\\/]/).pop(),
    run_id: run.run_id || runDir.split(/[\\/]/).pop(),
    kind: 'run',
    dir: runDir,
    pipeline: run.pipeline,
    pipeline_name: run.pipeline_name || run.pipeline,
    feature: current,
    feature_name: run.pipeline_name || run.pipeline,
    filename: primary?.filename || '',
    sha256: primary?.sha256 || '',
    task: run.task || '',
    config_rev: Number(run?.options?.config_rev ?? 0) || 0,
    status: run.status || 'created',
    created_at: run.created_at || '',
    updated_at: run.updated_at || '',
    done_stages: doneStages,
    total_stages: totalStages,
    clean_status: cleanStatus,
    vouchers,
    awaiting,
    awaiting_actor: awaiting ? 'ai' : null,
    awaiting_count: awaitingCount,
    features: rows,
  }
}

/**
 * 扫任务目录（等价于 `jobflow.scan`，但只读 state.json、不 import 任何功能）。
 *
 * 一条功能线（Run）返回一行；它的 feature run 在 `features` 里，不单独占一行。
 * 旧单功能 job 也返回一行（`kind="job"`），保持读兼容。
 */
export function scanJobs(jobsDir) {
  const dirs = []
  const seen = new Set()
  const add = (dir) => {
    if (seen.has(dir)) return
    if (!existsSync(join(dir, 'state.json')) && !existsSync(join(dir, 'run.json'))) return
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
    const run = existsSync(join(dir, 'run.json')) ? readJson(join(dir, 'run.json')) : null
    if (run) {
      items.push(runRow(dir, run))
      continue
    }
    const state = readJson(join(dir, 'state.json'))
    if (!state) continue
    const stages = state.stages || {}
    const awaiting = Object.keys(stages).find((id) => stages[id]?.status === 'awaiting') || null
    const feature = state.feature
    items.push({
      job_id: state.job_id || dir.split(/[\\/]/).pop(),
      kind: 'job',
      dir,
      feature,
      feature_name: state.feature_name || feature,
      filename: state?.input?.filename || '',
      sha256: state?.input?.sha256 || '',
      // 归属哪个任务（账套）。老任务没有这个字段，靠 sha256 兜（见 tasks.js）
      task: state?.options?.task || '',
      config_rev: Number(state?.options?.config_rev ?? 0) || 0,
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
      features: [{
        id: feature,
        name: state.feature_name || feature,
        job_id: state.job_id || dir.split(/[\\/]/).pop(),
        status: state.status || 'created',
        awaiting,
        awaiting_count: awaiting ? Number(stages[awaiting]?.facts?.count) || 0 : null,
      }],
    })
  }
  items.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  return items
}
