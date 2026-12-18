import { createHash } from 'node:crypto'
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { JournalError, runJournal } from './cli.js'
import {
  findJobDir, listFiles, readDecisions, readRequest, readState, scanJobs, stageRows,
} from './store.js'
import {
  clamp,
  formatFeatures,
  formatInbox,
  formatInspect,
  formatNext,
  formatReport,
  formatStart,
  formatSubmit,
  formatTodos,
} from './format.js'
import { dataHome } from './settings.js'

/**
 * 功能清单的缓存指纹：清单里的名称 / 说明 / 阶段 / 导出都可能在构建功能对象时
 * 从源码或分类资产里算出来（例如清洗的说明带可指派桶数）。
 *
 * 所以不靠一个定时器到期去重跑 Python（那会在工作中间突然拉起 torch），
 * 而是按**会决定清单内容的源码与资产**做指纹：没改就一直有效，改了才重算。
 * 清单在仓库代码不变时是静态的，算出来的值可以跨页面、跨插件重启复用。
 */
const MANIFEST_ROOTS = ['features', 'jobflow', 'journal_io', 'core', 'accounting_domain']

function collectManifestFiles(dir, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const entry of entries) {
    if (entry.name === '__pycache__' || entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectManifestFiles(full, out)
    } else if (entry.isFile() && (
      entry.name.endsWith('.py')
      || (entry.name.endsWith('.json') && /[\\/]assets[\\/]/i.test(full))
    )) {
      out.push(full)
    }
  }
}

function manifestStamp(repo) {
  const files = []
  for (const name of MANIFEST_ROOTS) collectManifestFiles(join(repo, name), files)
  const hash = createHash('sha1')
  for (const file of files) {
    const rel = relative(repo, file).replace(/\\/g, '/')
    try {
      const info = statSync(file)
      hash.update(`${rel}\0${info.size}:${info.mtimeMs}\n`)
    } catch {
      hash.update(`${rel}\0missing\n`)
    }
  }
  return hash.digest('hex')
}

function validManifest(value) {
  return Boolean(
    value && value.ok !== false
    && Array.isArray(value.features) && Array.isArray(value.kinds),
  )
}

function manifestCacheFile(repo) {
  const same = process.platform === 'win32' ? String(repo).toLowerCase() : String(repo)
  const key = createHash('sha1').update(same).digest('hex')
  return join(dataHome(), 'cache', 'features', `${key}.json`)
}

function readManifestCache(repo, stamp) {
  try {
    const doc = JSON.parse(readFileSync(manifestCacheFile(repo), 'utf8'))
    if (doc?.v === 1 && doc.stamp === stamp && validManifest(doc.value)) return doc.value
  } catch {
    // 没有缓存 / 文件写坏了：退回现算，写成功时会覆盖
  }
  return null
}

function writeManifestCache(repo, stamp, value) {
  if (!validManifest(value)) return
  const file = manifestCacheFile(repo)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, JSON.stringify({ v: 1, stamp, value }), 'utf8')
    renameSync(tmp, file)
  } catch {
    try { rmSync(tmp, { force: true }) } catch { /* 尽力而为 */ }
  }
}

/** `journal_next` 在任务跑着时最多等多久：够一次读表+一段分类推进。 */
const WAIT_MS = 40_000

/** 轮询 state.json 的间隔。文件很小，1.5s 一次对磁盘没压力。 */
const POLL_MS = 1_500

/** 这几个状态都算"还没跑完"：不该在这份账上再起第二个同样的功能。 */
const BUSY_STATUS = new Set(['created', 'running', 'awaiting_review'])

const STATUS_WORD = { created: '刚建', running: '正在跑', awaiting_review: '等复核' }

/**
 * 操作层：工具只做"参数校验 + 排版"，真正的事都在这里。
 *
 * 放在一处的理由是 `references/user-actions.md` 那条规矩：**一个操作只实现一次**，
 * UI 按钮和 agent 工具都调同一个方法。M1 只有工具这一侧，M2 加页面时
 * `/plugin/journal/*` 路由直接复用这些函数，不另写一套。
 */
export function createOps(settings, runner, notifier, tasks) {
  const featureCache = new Map()
  const featurePending = new Map()

  async function ctxFor(agent) {
    const repo = await settings.repoFor(agent)
    return { repo, python: settings.pythonFor(repo), jobs: settings.jobsFor(repo) }
  }

  /**
   * 功能清单：内存 → 本地缓存 → `journal features`（真正会 import 各功能，2~3 秒）。
   *
   * 同一进程里并发要清单（页面 /features 与 agent 的 journal_features）共用一次
   * 调用；成功后按指纹落本地缓存，下次重新打开页面或者 DSH 重启都直接命中。
   */
  async function featureManifest(ctx) {
    const stamp = manifestStamp(ctx.repo)
    const hit = featureCache.get(ctx.repo)
    if (hit && hit.stamp === stamp) return hit.value
    const disk = readManifestCache(ctx.repo, stamp)
    if (disk) {
      featureCache.set(ctx.repo, { stamp, value: disk })
      return disk
    }
    const pending = featurePending.get(ctx.repo)
    if (pending && pending.stamp === stamp) return pending.promise
    const promise = (async () => {
      const value = await call(ctx, ['features'])
      if (validManifest(value)) {
        featureCache.set(ctx.repo, { stamp, value })
        writeManifestCache(ctx.repo, stamp, value)
      }
      return value
    })()
    featurePending.set(ctx.repo, { stamp, promise })
    try {
      return await promise
    } finally {
      if (featurePending.get(ctx.repo)?.promise === promise) featurePending.delete(ctx.repo)
    }
  }

  async function call(ctx, args, timeoutMs = 180_000) {
    const result = await runJournal({
      python: ctx.python,
      repo: ctx.repo,
      args,
      timeoutMs,
      // 任务目录以插件配置为准（引擎读 JOURNAL_JOBS_DIR），避免两边各用默认值
      env: { JOURNAL_JOBS_DIR: ctx.jobs },
    })
    if (!result.ok) throw new JournalError(result.error)
    const value = result.value || {}
    if (value.ok === false) throw new JournalError(value.error || '命令失败')
    return value
  }

  function startBackground(ctx, jobId, label) {
    runner.start({
      jobId,
      label,
      repo: ctx.repo,
      python: ctx.python,
      args: ['resume', jobId],
      timeoutMs: settings.timeoutMs,
    })
  }

  /**
   * "还在算吗"。
   *
   * 光看 `runner.isRunning` 不够：python 写完 `state.json`（已经停在复核位）到进程
   * 真正退出之间还有几十毫秒，这时候状态说"该你判了"、runner 却说"在跑"。
   * 所以**状态是权威**：已经停下（复核/完成/失败）就不算忙，哪怕进程还没退干净。
   */
  function isBusy(jobId, state) {
    if (!runner.isRunning(jobId)) return false
    const status = state?.status
    return status !== 'awaiting_review' && status !== 'done' && status !== 'failed'
  }

  /** 这份账上这个功能有没有一个没跑完的运行（防止连点两下建出两个一样的任务）。 */
  function activeRun(ctx, taskId, featureId) {
    if (!taskId) return null
    return scanJobs(ctx.jobs).find((job) => {
      if (job.task !== taskId) return false
      if (Array.isArray(job.features) && job.features.length) {
        const feature = job.features.find((item) => item.id === featureId)
        if (!feature) return false
        // Run 刚建、计划里有这个功能但还没轮到它（created）不算忙；
        // 真正在算或停在复核位才算。
        return feature.status === 'running' || feature.status === 'awaiting_review'
      }
      return job.feature === featureId && BUSY_STATUS.has(job.status)
    }) || null
  }

  // ── 发现 ────────────────────────────────────────────────────────────────

  async function features(agent) {
    const ctx = await ctxFor(agent)
    return clamp(formatFeatures(await featureManifest(ctx)))
  }

  async function inspect({ file, feature, kind, role, bank, sheet, header_row,
                           header_rows }, agent) {
    // 银行流水核对要两份表：给 `bank` 就一次看两份，各自用自己那份字段空间
    // （账看借方/贷方，流水看收入/支出），不混在同一张映射表里。
    if (bank) {
      const base = { feature, kind }
      const parts = []
      parts.push(await inspectRaw({ ...base, file, kind: kind || 'ledger' }, agent))
      parts.push(await inspectRaw({ ...base, file: bank, kind: 'bank' }, agent))
      return clamp(formatInspect({ inputs: parts }))
    }
    return clamp(formatInspect(await inspectRaw(
      { file, feature, kind, role, sheet, header_row, header_rows }, agent)))
  }

  /** 和 `inspect` 同一个动作，只是把原始 JSON 交出去（页面要用它画映射表）。 */
  async function inspectRaw({ file, feature, kind, role, sheet, header_row,
                              header_rows }, agent) {
    const ctx = await ctxFor(agent)
    const target = resolveInput(file, ctx.repo)
    // 按**资料类型**看表：字段空间是一类资料的（5–8 个），不是所有功能并集的几百个。
    // `role` 是 `kind` 的老名字（同一个东西），只给 feature 时用它的主资料类型。
    const args = ['inspect', target]
    const kindId = String(kind || role || '').trim()
    if (kindId) args.push('--kind', kindId)
    else args.push('--feature', String(feature || 'cleaning').trim())
    // 多 sheet 工作簿：页面改过表头行之后要回读这一张（列名和映射跟着换）
    const sheetId = String(sheet || '').trim()
    if (sheetId) args.push('--sheet', sheetId)
    if (header_row !== undefined && header_row !== null && header_row !== '') {
      args.push('--header-row', String(Number(header_row)))
    }
    if (header_rows && Number(header_rows) > 1) {
      args.push('--header-rows', String(Number(header_rows)))
    }
    return call(ctx, args, 300_000)
  }

  // ── 建任务 ──────────────────────────────────────────────────────────────

  /**
   * 每份流水的读法：`{文件名: {sheet, header_row, mapping}}`。
   *
   * 任务里存的每份输入带 sheet / 表头行 / 映射（页面逐份确认过），这里按文件名
   * 摊成一份 JSON 传给 python——多份流水表头不一样，一份映射套不了所有文件。
   */
  function bankOptionsFrom(inputs, explicit) {
    if (explicit && typeof explicit === 'object' && Object.keys(explicit).length) {
      return explicit
    }
    const out = {}
    for (const item of Array.isArray(inputs) ? inputs : []) {
      if (!item || item.role !== 'bank' || !item.file) continue
      const name = String(item.file).split(/[\\/]/).pop()
      // 页面逐张确认过的 sheet：键写成 `文件!sheet`，和后端 plan 的写法一致；
      // 一个文件里哪几张参与、表头在第几行，各是各的
      const sheets = item.options && item.options.sheets
      if (sheets && typeof sheets === 'object' && !Array.isArray(sheets)
          && Object.keys(sheets).length) {
        for (const [sheet, cfg] of Object.entries(sheets)) {
          if (!cfg || typeof cfg !== 'object') continue
          const entry = {}
          if (cfg.include === false) entry.include = false
          if (cfg.header_row !== undefined && cfg.header_row !== null
              && cfg.header_row !== '') {
            entry.header_row = Number(cfg.header_row)
          }
          if (cfg.header_rows && Number(cfg.header_rows) > 1) {
            entry.header_rows = Number(cfg.header_rows)
          }
          if (cfg.mapping && typeof cfg.mapping === 'object'
              && Object.keys(cfg.mapping).length) {
            entry.mapping = cfg.mapping
          }
          if (Object.keys(entry).length) out[`${name}!${sheet}`] = entry
        }
        continue
      }
      const entry = {}
      if (item.sheet) entry.sheet = String(item.sheet)
      if (item.header_row !== undefined && item.header_row !== null
          && item.header_row !== '') {
        entry.header_row = Number(item.header_row)
      }
      if (item.mapping && typeof item.mapping === 'object'
          && Object.keys(item.mapping).length) {
        entry.mapping = item.mapping
      }
      if (Object.keys(entry).length) out[name] = entry
    }
    return Object.keys(out).length ? out : null
  }

  async function start({ feature, file, bank, inputs, upstream, mapping,
                          bank_mapping, bank_options, bank_groups, pairing,
                          max_review, task }, agent) {
    return clamp(formatStart(await startRaw({
      feature, file, bank, inputs, upstream, mapping,
      bank_mapping, bank_options, bank_groups, pairing, max_review, task,
    }, agent)))
  }

  /** 建任务并在后台起跑，返回 `journal create` 的原始 payload（页面要 job_id）。 */
  async function startRaw({ feature, file, bank, inputs, upstream, mapping,
                            bank_mapping, bank_options, bank_groups, pairing,
                            max_review, task }, agent) {
    const featureId = String(feature || '').trim()
    if (!featureId) throw new JournalError('要给 feature；先用 journal_features 看有哪些功能。')

    const ctx = await ctxFor(agent)
    const taskId = String(task || '').trim()

    // 同一份账、同一个功能只允许一个没跑完的运行。
    // 连点两下「开始处理」会建出两个一模一样的任务：两个进程抢显存，页面上两个
    // 都显示"正在跑"，用户看到的就是"点了两次之后变卡了"。
    const busy = taskId ? activeRun(ctx, taskId, featureId) : null
    if (busy) {
      throw new JournalError(
        `这个功能已经有一个没跑完的运行（${busy.job_id}，${STATUS_WORD[busy.status] || busy.status}）。`
        + '等它跑完，或者先按「■ 中止」再重新开始。',
      )
    }

    // 角色化输入：页面从任务里带 `inputs`（按 role 的绝对路径），agent 侧给 `bank`。
    // 主文件仍走位置参数，其余角色走 `--input 角色=文件`——两种调用方一个入口。
    const given = Array.isArray(inputs)
      ? inputs.filter((item) => item && item.file).map((item) => ({
        role: String(item.role || '').trim(),
        file: String(item.file),
      }))
      : []
    if (!given.length && bank) {
      for (const item of (Array.isArray(bank) ? bank : [bank])) {
        if (item) given.push({ role: 'bank', file: String(item) })
      }
    }
    // 位置参数只留给"老调用方只给了一个文件"：给了角色清单就整份走 --input，
    // 否则那个位置参数会被塞进**功能的主资料**槽——合并的主资料是流水，塞一份
    // 账进去会让上游比对以为"合并的不是这批流水"。
    const givenLedger = given.find((item) => item.role === 'ledger')
    const ledgerFile = file || (givenLedger || {}).file
    const positional = !givenLedger && ledgerFile ? resolveInput(ledgerFile, ctx.repo) : ''

    const args = ['create']
    if (positional) args.push(positional)
    args.push('--feature', featureId)
    for (const item of given) {
      if (!item.role) continue
      if (item.role === 'ledger' && positional) continue
      args.push('--input', `${item.role}=${resolveInput(item.file, ctx.repo)}`)
    }

    // 上游不再由插件挑：功能线 Run 会按 `upstream_required` 自动补前置。
    // 这里保留显式 `upstream` 只给老调用方/手工接旧 job 用。
    const up = String(upstream || '').trim()
    if (up) args.push('--option', `upstream=${up}`)
    // 归属哪个任务：只用来把运行记录归到任务的账下面，不影响阶段哈希
    if (taskId) args.push('--option', `task=${taskId}`)
    // 配置版本：改过字段配置（config_rev 变了）之后不能并入旧 Run，
    // 旧 rev 的完成结果按过期处理（见 jobflow/run.py 的 _options_compatible）。
    if (taskId) {
      const rev = tasks?.configRevOf?.(ctx.repo, taskId) ?? 0
      args.push('--option', `config_rev=${rev}`)
    }
    // 已解析的账：配账阶段解析过一次，这里直接载入，不再各自读 xlsx。
    // 没有账的工作区（只跑银行流水合并）没有 prepared，别传一个空路径。
    if (taskId && tasks?.ensure) {
      const prepared = await tasks.ensure(agent, taskId)
      if (prepared) args.push('--option', `prepared=${prepared}`)
    }
    if (max_review) args.push('--max-review', String(Math.max(1, Math.floor(Number(max_review)))))
    const map = normalizeMapping(mapping)
    if (map) args.push('--mapping', JSON.stringify(map))
    // 流水那份表的映射单独传：两份表字段空间不同，混进 --mapping 会被账那边误用
    const flowMap = normalizeMapping(bank_mapping)
    if (flowMap) args.push('--bank-mapping', JSON.stringify(flowMap))
    // 新路径：工作区的字段组（组映射 + 每张表的读法）。bank_merge 直接按它读，
    // 不再从 bank_options 反推「文件!sheet」。
    const groupPlan = Array.isArray(bank_groups)
      ? bank_groups.filter((item) => item && Array.isArray(item.sheets) && item.sheets.length)
      : []
    if (groupPlan.length) {
      args.push('--option', `bank_groups=${JSON.stringify(groupPlan)}`)
    } else {
      // 老调用方 / 老工作区：`文件!sheet` 的逐张读法；P2 之后只作兼容
      const perFile = bankOptionsFrom(given.length ? inputs : null, bank_options)
      if (perFile) args.push('--bank-options', JSON.stringify(perFile))
    }
    // 账号 → 明细科目：账号是配对的键，文件名不再是
    const pairingMap = normalizeMapping(pairing)
    if (pairingMap) args.push('--pairing', JSON.stringify(pairingMap))

    // `create` 只建不跑：先拿到 job_id，才能在它跑的同时查状态（`run` 会阻塞到复核位）
    const value = await call(ctx, args, 300_000)
    // 记下"谁发起的"：跑完停在复核位时，只叫这个会话的 agent（M3）
    notifier?.remember(value.job_id, agent)
    // start 不算"正在驱动"：建完任务 agent 就该走了，之后正需要有人叫它回来
    notifier?.touch(value.job_id, 'start')
    startBackground(ctx, value.job_id, '开始跑')
    return value
  }

  // ── 进度与待办 ──────────────────────────────────────────────────────────

  async function next({ job_id, limit, offset }, agent) {
    const ctx = await ctxFor(agent)
    const jobId = resolveJobId(ctx, job_id)
    if (job_id && !readState(ctx.jobs, jobId)) {
      throw new JournalError(String(job_id).startsWith('task_')
        ? `${job_id} 是页面上的任务号，不是 job_id。journal_next 不带参数会列出在等复核的任务，`
          + '用其中的 job_id。'
        : `找不到任务 ${job_id}（目录 ${ctx.jobs}）`)
    }

    if (!jobId) {
      const value = await call(ctx, ['inbox'], 60_000)
      return clamp(formatInbox(value))
    }

    // agent 正在盯着这个任务：停位提醒就不必再发了
    notifier?.touch(jobId, 'drive')

    // 后台在跑：等它**落定**（停到复核位/跑完/失败），不是"随便变一下"就返回。
    // 以前看的是"状态签名变了"，可状态从 awaiting 变 running 也算变——于是刚提交就
    // 拿到一句"还在跑"，白多一轮。
    if (runner.isRunning(jobId)) {
      await waitForProgress(ctx.jobs, jobId, runner, WAIT_MS)
    }

    const state = readState(ctx.jobs, jobId)

    if (isBusy(jobId, state)) {
      // 真在算：不调 CLI（省 2~3 秒，也不跟正在写 state 的进程抢），
      // 直接读 state.json + runner 攒的 stderr 尾巴。
      return clamp(formatNext({
        next: { job_id: jobId, status: state?.status || 'running' },
        state,
        stages: stageRows(state),
        running: runner.snapshot(jobId),
      }))
    }

    const rows = Math.min(60, Math.max(1, Math.floor(Number(limit) || settings.reviewLimit)))
    const from = Math.max(0, Math.floor(Number(offset) || 0))
    const args = ['next', jobId, '--limit', String(rows)]
    if (from) args.push('--offset', String(from))
    let value
    try {
      value = await call(ctx, args)
    } catch (error) {
      // 失败的任务里 `journal next` 返回 ok:false（只有 error 没有时间线）。
      // 这时从 state.json 补一条阶段链出来——"哪一步炸的"比一句异常有用。
      if (state?.status === 'failed') {
        return clamp(formatNext({
          next: { job_id: jobId, status: 'failed', error: state.error },
          state,
          stages: stageRows(state),
        }))
      }
      throw error
    }
    const stage = value?.next?.stage
    return clamp(formatNext({
      next: value,
      state,
      stages: stageRows(state),
      running: null,
      request: readRequest(ctx.jobs, jobId, stage),
      // 待办原文的绝对路径：整批都在这一份里，AI 想按模板分组时直接读它
      requestPath: stage
        ? join(state?.feature_dir || findJobDir(ctx.jobs, jobId) || join(ctx.jobs, jobId),
               'reviews', `${stage}.request.json`)
        : '',
    }))
  }

  // ── 交结论 ──────────────────────────────────────────────────────────────

  async function submit({ job_id, stage, decisions, waive }, agent) {
    const { value, jobId } = await submitRaw({ job_id, stage, decisions, waive }, agent)
    // 交完立刻把"现在停在哪"一并说清：以前回一句"在后台继续跑"，agent 还得再调一次
    // journal_next，而那时往往刚进 running，于是又白多一轮。
    const ctx = await ctxFor(agent)
    await waitForProgress(ctx.jobs, jobId, runner, WAIT_MS)
    return clamp(formatSubmit(value, {
      resumed: true, jobId, state: readState(ctx.jobs, jobId),
    }))
  }

  /** 和 `submit` 同一个动作，返回回执原文（页面要显示采纳/驳回明细）。 */
  async function submitRaw({ job_id, stage, decisions, waive }, agent) {
    const ctx = await ctxFor(agent)
    const jobId = resolveJobId(ctx, job_id)
    if (!jobId) throw new JournalError('要给 job_id。')
    if (!readState(ctx.jobs, jobId)) {
      throw new JournalError(`找不到任务 ${jobId}（目录 ${ctx.jobs}）`)
    }
    const state = readState(ctx.jobs, jobId)
    if (isBusy(jobId, state)) {
      throw new JournalError('任务正在算，等它停到复核位再交结论（用 journal_next 看进度）。')
    }
    // `stage` 可以省：停着没交的那一段就是它（工具描述里这么承诺的）。不在这里
    // 解析的话，写出去的 decision 文件缺 stage 字段，引擎直接拒——AI 得回头看
    // journal_next 抄一遍阶段 id，白多一次往返。
    const stages = state?.stages || {}
    const sid = String(stage || '').trim()
      || Object.keys(stages).find((id) => stages[id]?.status === 'awaiting')
      || ''
    if (!sid) throw new JournalError('现在没有在等复核的阶段（用 journal_next 看当前状态）。')
    let cleanup = () => {}

    try {
      let value
      if (waive) {
        value = await call(ctx, ['submit', jobId, '--empty', '--stage', sid,
          '--by', 'ai', '--no-advance'])
      } else {
        const list = Array.isArray(decisions) ? decisions : []
        if (!list.length) {
          throw new JournalError('decisions 是空的；一条都不改就用 waive（要和 stage 一起给）。')
        }
        const { file, dir } = writeDecisionFile({ stage: sid, decisions: list })
        cleanup = () => rmSync(dir, { recursive: true, force: true })
        const args = ['submit', jobId, '--file', file, '--by', 'ai', '--no-advance']
        value = await call(ctx, args)
      }
      // 只落盘不往下跑（`--no-advance`）：下游可能是几分钟的分类，得丢后台。
      notifier?.remember(jobId, agent)
      // 它刚交完、马上就轮到它接着看：这时候别再往它 inbox 里塞一条（会过时）
      notifier?.touch(jobId, 'drive')
      startBackground(ctx, jobId, '继续跑')
      return { value, jobId }
    } finally {
      cleanup()
    }
  }

  /**
   * 只读的待办分页（`journal_todos`）。
   *
   * **读不该以判为代价**：待办 120 条时，`journal_next` 只内联 limit 条，
   * 剩下的必须能单独看，而不是靠"先把前一批交掉"把它们挤出来。
   */
  async function todos({ job_id, stage, offset = 0, limit = 20, q = '' }, agent) {
    const ctx = await ctxFor(agent)
    const jobId = resolveJobId(ctx, job_id)
    if (!jobId) throw new JournalError('要给 job_id（journal_next 不带参数可以列出在等复核的任务）。')
    const view = await reviewView({ job_id: jobId, stage, offset, limit, q }, agent)
    if (!view.stage) {
      throw new JournalError('这个任务现在没有待办阶段（可能已经跑完）。')
    }
    return clamp(formatTodos(view))
  }

  /**
   * 复核经验：一个功能一份，跨任务共享（`<jobs>/.lessons/<feature>.md`）。
   *
   * 为什么要工具代劳：复核会话不一定带文件读写工具；没有这个工具，指导书里
   * "收工前把坑记下来"就是一句死文本。
   */
  async function lessons({ job_id, feature, text }, agent) {
    const body = String(text || '').trim()
    if (!body) throw new JournalError('要写点东西：一句"怎么判"的经验。')
    const ctx = await ctxFor(agent)
    const jobId = job_id ? resolveJobId(ctx, job_id) : ''
    let fid = String(feature || '').trim()
    if (!fid && jobId) fid = String(readState(ctx.jobs, jobId)?.feature || '')
    if (!fid) throw new JournalError('要给 job_id 或 feature，才知道写进哪份经验。')
    const dir = join(ctx.jobs, '.lessons')
    const file = join(dir, `${fid}.md`)
    try {
      mkdirSync(dir, { recursive: true })
      if (!existsSync(file)) {
        writeFileSync(file, `# 复核经验（${fid}）\n\n`
          + '> 只写"怎么判"，不写"这张凭证判成什么"——后者是任务数据，换个任务就不适用。\n\n', 'utf8')
      }
      const today = new Date().toISOString().slice(0, 10)
      appendFileSync(file, `\n- ${body.replace(/\r?\n/g, ' ')}（${today}）\n`, 'utf8')
    } catch (error) {
      throw new JournalError(`写不进经验文件：${error?.message || error}`)
    }
    return { ok: true, file, feature: fid }
  }

  // ── 页面用的只读视图 ────────────────────────────────────────────────────

  /** 任务清单 + 目录（页面顶部的下拉、时间线都从这里来）。 */
  async function overview(agent) {
    const ctx = await ctxFor(agent)
    return {
      repo: ctx.repo,
      jobs: ctx.repo === null ? [] : scanJobs(ctx.jobs),
    }
  }

  /** 一个任务的完整视图：状态、阶段链、下一步、在跑进度、产物。 */
  async function jobView({ job_id, feature }, agent) {
    const jobId = String(job_id || '').trim()
    const ctx = await ctxFor(agent)
    const state = readState(ctx.jobs, jobId, feature)
    if (!state) throw new JournalError(`找不到任务 ${jobId}（目录 ${ctx.jobs}）`)
    const status = state.status || 'created'
    const dir = findJobDir(ctx.jobs, jobId) || join(ctx.jobs, jobId)
    // 功能线多功能的 Run 里，指定了看哪个功能就只给这个功能的产物
    // （上游的合并结果不属于「银行流水匹配」页；下载接口仍能按完整 key 取）
    const plan = Array.isArray(state.plan) ? state.plan : []
    const wanted = String(feature || '').trim()
    let files = listFiles(state, dir)
    if (wanted && plan.length > 1 && plan.includes(wanted)) {
      files = files.filter((item) => String(item.key || '').startsWith(`${wanted}:`))
    }
    return {
      job_id: jobId,
      run_id: state.run_id || '',
      pipeline: state.pipeline || '',
      pipeline_name: state.pipeline_name || '',
      feature: state.feature,
      feature_name: state.feature_name || state.feature,
      feature_dir: state.feature_dir || '',
      features: Array.isArray(state.features) ? state.features : [],
      plan,
      status,
      error: state.error || '',
      created_at: state.created_at || '',
      updated_at: state.updated_at || '',
      input: state.input || {},
      options: state.options || {},
      config_rev: Number(state.options?.config_rev ?? 0) || 0,
      stages: stageRows(state),
      running: runner.snapshot(jobId),
      // 状态说还在跑、后台却没有这个进程：进程被杀了，或者插件重启过。
      // 不说清楚的话页面会一直转"正在跑"，中止按钮也没地方按。
      stalled: status === 'running' && !runner.isRunning(jobId),
      files,
    }
  }

  /** 某个 AI 阶段的待办面（分页 + 已交结论 + 列定义所需的一切）。 */
  async function reviewView({ job_id, stage, offset = 0, limit = 200, q = '' }, agent) {
    const jobId = String(job_id || '').trim()
    const ctx = await ctxFor(agent)
    const state = readState(ctx.jobs, jobId)
    const sid = String(stage || '').trim() || awaitingStage(state)
    if (!sid) return { job_id: jobId, stage: null, total: 0, items: [], value_enum: [], submitted: {} }

    const doc = readRequest(ctx.jobs, jobId, sid)
    if (!doc) throw new JournalError(`阶段 ${sid} 还没有待办（没跑到，或已提交完）`)

    const submitted = readDecisions(ctx.jobs, jobId, sid)
    let items = Array.isArray(doc.items) ? doc.items : []
    const needle = String(q || '').trim().toLowerCase()
    if (needle) {
      items = items.filter((item) => Object.values(item || {})
        .some((value) => String(value ?? '').toLowerCase().includes(needle)))
    }
    const total = items.length
    const from = Math.max(0, Math.floor(Number(offset) || 0))
    const size = Math.min(500, Math.max(1, Math.floor(Number(limit) || 200)))
    return {
      job_id: jobId,
      stage: sid,
      title: state?.stages?.[sid]?.title || sid,
      help: doc.help || '',
      key_name: doc.key_name || 'key',
      value_enum: Array.isArray(doc.value_enum) ? doc.value_enum : [],
      truncated: Boolean(doc.truncated),
      total,
      offset: from,
      limit: size,
      items: items.slice(from, from + size),
      submitted,
    }
  }

  /** 恢复/续跑（页面上的"重试"按钮）。 */
  async function resume({ job_id }, agent) {
    const jobId = String(job_id || '').trim()
    const ctx = await ctxFor(agent)
    if (isBusy(jobId, readState(ctx.jobs, jobId))) {
      throw new JournalError('任务已经在跑了。')
    }
    notifier?.remember(jobId, agent)
    notifier?.touch(jobId, 'drive')
    startBackground(ctx, jobId, '续跑')
    return { ok: true, job_id: jobId }
  }

  /**
   * 中止（页面上的「■ 中止」）。
   *
   * 顺序不能反：**先杀进程，再写状态**。先写状态的话，还在跑的 python 会把
   * state.json 又盖回 running——页面上就是"点了中止没反应"。
   *
   * 状态是 `aborted` 而不是 `failed`：这是人按的停止，不是算错了。重试走 resume，
   * 已完成的阶段按哈希跳过，不会从头再来。
   */
  async function stop({ job_id }, agent) {
    const jobId = String(job_id || '').trim()
    if (!jobId) throw new JournalError('要给 job_id。')
    const ctx = await ctxFor(agent)
    const killed = runner.stop(jobId)
    if (killed) await runner.settled(jobId, 10_000)
    const value = await call(ctx, ['abort', jobId])
    notifier?.touch(jobId, 'stop')
    return value
  }

  /**
   * 现在就叫醒 agent（页面上的「叫 AI 复核」）。
   *
   * 自动唤醒是"跑完才叫"，这里允许人在任务停着的时候手动叫一次——比如你刚关掉
   * 自动唤醒，或者上一个会话的 agent 已经被别的事占住。
   */
  async function wake({ job_id }, agent) {
    const jobId = String(job_id || '').trim()
    if (!jobId) throw new JournalError('要给 job_id。')
    const ctx = await ctxFor(agent)
    notifier?.remember(jobId, agent)
    const key = await notifier?.notify({ jobId, repo: ctx.repo }, { force: true })
    return key
      ? { ok: true, woken: true, job_id: jobId }
      : { ok: true, woken: false, job_id: jobId }
  }

  // ── 结果 ────────────────────────────────────────────────────────────────

  async function report({ job_id }, agent) {
    const jobId = String(job_id || '').trim()
    if (!jobId) throw new JournalError('要给 job_id。')
    const ctx = await ctxFor(agent)
    const value = await call(ctx, ['report', jobId])
    return clamp(formatReport(value))
  }

  /** 功能清单原文（页面用它画功能卡与阶段链）。 */
  async function featuresRaw(agent) {
    const ctx = await ctxFor(agent)
    return featureManifest(ctx)
  }

  /** 下载白名单：只有 state 里登记过的产物才给。（页面用） */
  async function resolveDownload({ job_id, key }, agent) {
    const jobId = String(job_id || '').trim()
    const ctx = await ctxFor(agent)
    const state = readState(ctx.jobs, jobId)
    if (!state) throw new JournalError(`找不到任务 ${jobId}`)
    const dir = findJobDir(ctx.jobs, jobId) || join(ctx.jobs, jobId)
    const files = listFiles(state, dir)
    const hit = files.find((item) => item.key === key)
    if (!hit) throw new JournalError(`没有产物 ${key}（任务状态 ${state.status}）`)
    return { path: hit.path, filename: hit.filename }
  }

  /** 加资料第一步：扫全部 Sheet（表头行 / 列名 / 按完整列名分组），不选类型。 */
  async function scanRaw({ files, overrides }, agent) {
    const ctx = await ctxFor(agent)
    const list = (Array.isArray(files) ? files : []).map((item) => {
      if (item && typeof item === 'object') {
        return { path: resolveInput(item.path || item.file, ctx.repo), name: item.name || '' }
      }
      return { path: resolveInput(item, ctx.repo), name: '' }
    })
    if (!list.length) throw new JournalError('没有要扫描的文件。')
    const args = ['scan']
    for (const item of list) args.push(item.path)
    if (overrides && Object.keys(overrides).length) {
      args.push('--override', JSON.stringify(overrides))
    }
    return call(ctx, args, 300_000)
  }

  /** 加资料第二步：列名 + 类型 → 映射（纯函数，不读文件）。
   *
   * `account` 是扫描在表头区找到的账号（`{value, label}`）：列里没有账号时，
   * 后端把映射落到保留列名 `账号(标题区)`，读表时兑现——否则门槛先把这组拒掉。
   */
  async function mapRaw({ kind, columns, required, account, direction, party, column_stats }, agent) {
    const ctx = await ctxFor(agent)
    const args = ['map', '--kind', String(kind || ''),
                  '--columns', JSON.stringify(Array.isArray(columns) ? columns : [])]
    if (required) args.push('--required', JSON.stringify(required))
    if (account && typeof account === 'object' && account.value) {
      args.push('--account', JSON.stringify(account))
    } else if (typeof account === 'string' && account.trim()) {
      args.push('--account', account.trim())
    }
    // 按值认出的收支方向列 / 按方向取交易方的两列（页面从扫描结果里带过来）
    if (direction && typeof direction === 'object' && direction.column) {
      args.push('--direction', JSON.stringify(direction))
    }
    if (party && typeof party === 'object' && party.income && party.expense) {
      args.push('--party', JSON.stringify(party))
    }
    // 扫描窗口里的逐列非空计数：只让摘要/流水号等可选列的建议更贴近原表；
    // 校验与读表仍只认最终提交的 kind + mapping，不依赖这份提示。
    if (column_stats && typeof column_stats === 'object'
        && column_stats.nonblank && typeof column_stats.nonblank === 'object') {
      args.push('--column-stats', JSON.stringify(column_stats))
    }
    return call(ctx, args, 60_000)
  }

  return {
    features, featuresRaw, inspect, inspectRaw, scanRaw, mapRaw, start, startRaw,
    next, todos, submit, submitRaw, report, lessons,
    overview, jobView, reviewView, resume, stop, wake, resolveDownload,
  }
}

/** 任务号（task_…）解析成它最近一次运行的 job_id；认不出就原样返回。 */
function resolveJobId(ctx, raw) {
  const id = String(raw || '').trim()
  if (!id) return ''
  if (readState(ctx.jobs, id)) return id
  const hit = scanJobs(ctx.jobs).find((job) => job.task === id)
  return hit ? hit.job_id : id
}

function awaitingStage(state) {
  const stages = state?.stages || {}
  return Object.keys(stages).find((id) => stages[id]?.status === 'awaiting') || ''
}

function resolveInput(file, repo) {
  const raw = String(file || '').trim()
  if (!raw) throw new JournalError('没给文件路径。')
  return isAbsolute(raw) ? raw : resolve(repo, raw)
}

const sleep = (ms) => new Promise((done) => {
  const timer = setTimeout(done, ms)
  timer.unref?.()
})

/**
 * 等任务推进一格。
 *
 * 进度的最小单位是**阶段**：`jobflow` 每跑完一个阶段才写一次 state.json，
 * 所以"阶段的条数或总状态变了"就等于"真的往前走了"。不满足就一直等到预算用完，
 * 调用方再拿 stderr 尾巴告诉人跑到了哪。
 */
const SETTLED = new Set(['awaiting_review', 'done', 'failed', 'aborted'])

async function waitForProgress(jobsDir, jobId, runner, budgetMs) {
  const deadline = Date.now() + budgetMs
  let sawRunning = false
  while (Date.now() < deadline) {
    const state = readState(jobsDir, jobId)
    const status = String(state?.status || '')
    if (status === 'running' || status === 'created') sawRunning = true
    // 只看"落定"：状态从 awaiting 变 running 也是变化，但那不是该 AI 动手的时候
    if (sawRunning && SETTLED.has(status)) return
    if (!runner.isRunning(jobId)) return
    await sleep(POLL_MS)
  }
}

/** 只保留"有值"的映射：空串等于没指定，传给阶段反而会报"表里没有这一列"。 */
function normalizeMapping(mapping) {
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return null
  const out = {}
  for (const [key, value] of Object.entries(mapping)) {
    const column = typeof value === 'string' ? value.trim() : ''
    if (column) out[String(key)] = column
  }
  return Object.keys(out).length ? out : null
}

function writeDecisionFile({ stage, decisions }) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-journal-'))
  const file = join(dir, 'decisions.json')
  const doc = {
    schema_version: 1,
    stage: stage || '',
    decisions: decisions.map((item) => ({
      key: String(item?.key ?? ''),
      value: String(item?.value ?? ''),
      note: String(item?.note ?? ''),
    })),
    by: 'ai',
  }
  writeFileSync(file, JSON.stringify(doc, null, 2), 'utf8')
  return { file, dir }
}
