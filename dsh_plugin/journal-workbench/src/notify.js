import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { findJobDir, readDecisions, readRequest, readState } from './store.js'
import { loadLayout } from './layout.js'

/**
 * 任务停在复核位，**用户点了「AI 复核这批」**之后，才把任务自己的复核会话叫起来。
 *
 * 为什么不再自动叫：跑一个功能是用户的动作，复核是另一个动作——自动叫等于
 * 跑完就凭空开一个会话替人做判断，用户既没要求也没得选。现在复核位上给两条
 * 出路：让 AI 复核（`force` 走的这条），或者不复核、直接按原判出结果。
 * 配置里 `autoWake: true` 可以回到自动叫的老行为。
 *
 * 为什么不叫发起它的会话：一个会话里干几个任务，上下文会互相污染——
 * 任务 1 判过的口径会被带进任务 2，而两份账的业务未必一样。所以每个任务
 * 绑一个自己的复核会话（`task.json` 的 `session`），第一次复核时建，
 * 之后一直用它；绑的会话被归档或删了就换一个新会话并改绑。
 *
 * 但**经验是共享的**：复核会话开工前读 `_storage_jobs/.lessons/<功能>.md`
 * （没有就建一个），判完把新踩的坑追加回去。数据（哪个任务、哪张凭证判成什么）
 * 留在任务目录里，经验（怎么判）进这份 md，跨任务复用。
 *
 * 三条纪律没变：
 *  1. **只叫自己人**：优先任务会话；任务会话建不出来/叫不醒，才退回发起它的会话。
 *     没有归属的任务（命令行起的）不猜——多会话时叫错人比不叫更糟。
 *  2. **同一处（且同一个绑定会话）只叫一次**：键含已答条数与接收会话 id；
 *     旧会话归档后换绑，新会话仍会收到它接手后的第一次提醒。
 *  3. **agent 正在驱动这个任务时不叫**：提交/轮询之后 90 秒内它本来就会接着看。
 */
export function createNotifier(ctx, settings, tasks) {
  const owners = new Map()
  const notified = new Map()
  const lastTouch = new Map()

  /**
   * 布局从哪来：生产是问引擎（`journal env`，见 layout.js）。
   * 测试里可以给 `settings.layoutFor` 塞一份假的，免得为了路径去起一个 Python。
   */
  const layoutFor = typeof settings.layoutFor === 'function'
    ? (repo) => settings.layoutFor({ repo, python: settings.pythonFor?.(repo) || '' })
    : (repo) => loadLayout({ repo, python: settings.pythonFor?.(repo) || '' })

  /** agent 自己碰过这个任务（提交/轮询/续跑），说明它正在开车。 */
  function touch(jobId, kind) {
    if (jobId) lastTouch.set(String(jobId), { at: Date.now(), kind })
  }

  function remember(jobId, agent) {
    const id = agent?.id
    if (jobId && id) owners.set(String(jobId), String(id))
  }

  function agentFor(jobId) {
    const id = owners.get(String(jobId))
    if (!id) return null
    try {
      return ctx.get('agents')?.get?.(id) || null
    } catch {
      return null
    }
  }

  function driving(jobId) {
    const hit = lastTouch.get(String(jobId))
    if (!hit || hit.kind === 'start') return false
    return Date.now() - hit.at < DRIVE_WINDOW_MS
  }

  /** 新会话用什么模型：跟这个 Harness 的默认选择走，拿不到就不传（走默认）。 */
  function agentOptions() {
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
      if (selection?.provider && selection?.model) {
        return { provider: selection.provider, model: selection.model }
      }
    } catch {
      // 拿不到就用 Harness 的默认，不影响复核
    }
    return {}
  }

  /**
   * 这个会话是不是已在 DSH 里归档。归档不是删除：旧会话可能还活着
   * （`agents.get` 仍拿得到），但 DSH 的归档门会拦住它后续的每一步。
   */
  function isArchived(sessionId) {
    if (!sessionId) return false
    try {
      const ids = ctx.get('workspaceRegistry')?.archivedSessionIds
      return Array.isArray(ids) && ids.includes(sessionId)
    } catch {
      return false
    }
  }

  /**
   * 任务的复核会话：没归档且活着就用、没归档且能 resume 就 resume；
   * 被归档、被删除/持久化没了，或 preset 不够用，就新建一个并改绑。
   *
   * 会话必须带 `agentPreset`。不带它建出来的会话只挂得住插件自己注册的工具
   * （journal_*），读不了文件、跑不了脚本——15 万字的一本账，AI 只能一条条
   * 用眼睛看，这就是"工具不趁手"的根源。老会话（没记 preset）不能接着用，
   * 换一个带工具的（旧会话还在侧栏，只是不再往里投活）。
   *
   * 任何一步失败都返回 null，让调用方退回"叫发起它的会话"——复核不能因为
   * 会话建不出来就没人管。
   */
  /**
   * 复核会话用哪个 preset。
   *
   * 配的 preset 不在这个 profile 里时（换过机器、改过预设），`create` 会退回
   * "没有 preset"的会话——那种会话只挂得住插件自己的工具，读不了文件、跑不了
   * 脚本。所以先问注册表：配的不存在就用这个 profile 的默认 preset。
   */
  async function reviewPresetId() {
    const wanted = settings.reviewPreset
    const registry = ctx.get('agentPresets')
    if (registry && typeof registry.resolve === 'function') {
      try {
        if (await registry.resolve(wanted)) return wanted
      } catch {
        // 配置的 preset 不存在：往下退到默认
      }
      try {
        const fallback = await registry.resolve()
        if (fallback?.id) return fallback.id
      } catch {
        // 连默认都取不到：按配置值试，建不出来再退回发起会话
      }
    }
    return wanted
  }

  async function reviewSession(taskId, repo) {
    if (!taskId) return null
    const service = ctx.get('agents')
    if (!service || typeof service.create !== 'function') return null

    const preset = await reviewPresetId()
    const saved = tasks?.sessionOf?.(repo, taskId) || ''
    const savedPreset = tasks?.presetOf?.(repo, taskId) || ''
    // 归档过的旧会话即便还活着也不能接手：只换绑，不替人取消归档。
    if (saved && savedPreset && savedPreset === preset && !isArchived(saved)) {
      const live = service.get?.(saved)
      if (live) return live
      try {
        const handle = await service.resume({ resumeSessionId: saved, agentOptions: agentOptions() })
        if (handle?.agent) return handle.agent
      } catch {
        // 会话被删除/持久化没了：往下建一个新的并改绑，别把复核卡死
      }
    }

    try {
      const sessionId = `session-${randomUUID()}`
      const handle = await service.create({
        sessionId,
        meta: { cwd: repo, agentPreset: preset },
        agentOptions: agentOptions(),
      })
      tasks?.setSession?.(repo, taskId, sessionId, preset)
      return handle?.agent || null
    } catch {
      return null
    }
  }

  /**
   * 看一眼这个任务，该叫就叫。
   *
   * @returns 发出去的消息键，或 null（不该叫/叫不动）
   */
  async function notify({ jobId, repo }, { force = false } = {}) {
    if (!force && !settings.autoWake) return null
    if (!jobId) return null
    if (!force && driving(jobId)) return null

    const jobsDir = settings.jobsFor(repo)
    const state = readState(jobsDir, jobId)
    if (!state) return null

    const stages = state.stages || {}
    const awaiting = Object.keys(stages).find((id) => stages[id]?.status === 'awaiting')
    const failed = state.status === 'failed'
    if (!awaiting && !failed) return null

    const taskId = state?.options?.task || ''
    let agent = null
    try {
      agent = await reviewSession(taskId, repo)
    } catch {
      agent = null
    }
    // 任务会话建不出来/叫不醒：退回发起它的那个会话，总比没人管强
    if (!agent) agent = agentFor(jobId)
    if (!agent) return null

    const count = awaiting ? Number(stages[awaiting]?.facts?.count) || 0 : 0
    // 键里带上"已经答了几条"：待办是分批交的，只答一半就走，阶段还停在复核位，
    // 条数却没变——不带上答过的数，第二次就不会再叫，剩下的永远没人管。
    // 再带上接收会话 id：旧会话归档换绑后是新会话接手，不能拿旧会话叫过压掉它。
    const answered = awaiting ? Object.keys(readDecisions(jobsDir, jobId, awaiting) || {}).length : 0
    const bound = String(agent.id || tasks?.sessionOf?.(repo, taskId) || '')
    const key = `${jobId}:${awaiting || 'failed'}:${count}:${answered}:${bound}`
    if (notified.has(key)) return null

    const lessons = lessonsFor(jobsDir, state.feature)
    const request = awaiting ? readRequest(jobsDir, jobId, awaiting) : null
    // 桶定义、复核指导的路径来自引擎（`journal env`）：插件不拼目录
    const layout = await layoutFor(repo)
    const text = awaiting
      ? reviewText(state, awaiting, count, { jobsDir, lessons, request, layout })
      : failedText(state)

    try {
      agent.followup(message(text))
      notified.set(key, true)
      return key
    } catch {
      // 叫醒失败不该影响任务本身：页面还在，用户还能自己接手
      return null
    }
  }

  /**
   * 资料接入：叫醒这个工作区绑定的会话（复用复核会话的获取/恢复/新建）。
   *
   * 取不到/发不出去都返回 false，由页面给可复制的指令兜底；不写 job 状态。
   */
  async function wakeTask(taskId, repo, text) {
    if (!taskId || !text) return false
    let agent = null
    try {
      agent = await reviewSession(taskId, repo)
    } catch {
      agent = null
    }
    if (!agent) return false
    try {
      agent.followup(message(text))
      return true
    } catch {
      return false
    }
  }

  return { remember, notify, touch, wakeTask }
}

/** agent 正在开车的窗口：一次提交 → 后台重跑 → 重新停位，通常几秒内完成。 */
const DRIVE_WINDOW_MS = 90_000

/**
 * 提醒末尾那句"先核对"不是客套。
 *
 * `followup` 是排队投递：消息进的是 inbox 的下一轮。排进去的时候任务确实停在复核位，
 * 但等 agent 真读到它，人（或 agent 自己）可能已经把这个任务跑完了——那它就是一条
 * 过时的指令。让它先 `journal_next` 看当前状态，再决定做不做。
 */
const STALE_HINT = '（这是排队投递的提醒，可能已经过时——先 journal_next 看当前状态；'
  + '任务已经跑完就忽略本条。）'

/**
 * 复核工具现在是按需加载的：普通会话的工具列表里只有加载器 journal_load。
 * 新叫醒的复核会话或重建的会话里还没有 journal_next 等工具，所以提醒里必须先说
 * 怎么加载；同一会话已经加载过时工具就在列表里，条件句让它跳过这一步。
 */
const REVIEW_TOOL_HINT = '若工具列表里还没有 journal_next / journal_todos / journal_submit 等复核工具，'
  + '先调用 journal_load(group="review") 加载（只加载到当前会话；已加载过会直接返回）。'

/** 复核经验：一个功能一份，跨任务共享。看的是"怎么判"，不是"这张凭证判成什么"。 */
const LESSON_TEMPLATE = `# 复核经验（%s）

> 每个任务的复核会话开工前先读这一份；判完把新踩的坑追加到文末。
> **这里只写"怎么判"**——判据顺序、容易想错的地方、口径。某张凭证判成什么不要写进来，
> 那是任务自己的数据。

## 判据顺序

1. 先看对方科目（借贷另一侧），再看摘要；摘要里的"报销/付/收"只提示方向，不定业务。
2. 金额与科目冲突时以科目为准；只有一行且金额为 0 的凭证先放"待确认"。

## 踩过的坑

- （追加在这里）
`

function lessonsFor(jobsDir, feature) {
  const dir = join(jobsDir, '.lessons')
  const file = join(dir, `${feature || 'unknown'}.md`)
  try {
    if (!existsSync(file)) {
      mkdirSync(dir, { recursive: true })
      writeFileSync(file, LESSON_TEMPLATE.replace('%s', feature || ''), 'utf8')
    }
  } catch {
    // 写不了经验文件不该挡住复核
  }
  return file
}

/**
 * 叫醒复核会话时发的那条消息：**把任务讲清楚，再让它开工**。
 *
 * 为什么要这么长：只丢一句"有 155 条待办"的话，AI 得自己猜这是什么账、这些桶
 * 是什么意思、判完往哪交。把"账多大、停在哪个阶段、这个功能的判定口径、可选值、
 * 分批规则、经验文件在哪"一次给全，它第一轮就能干正事，不用来回问。
 *
 * 口径不手抄：可选桶直接从待办的 `value_enum` 来（就是引擎允许的取值），
 * 定义从 `bucket_taxonomy_v10.json` 来（引擎用的同一份资产）——抄一份，模型改
 * 了这里就悄悄过期。
 */
function reviewText(state, stage, count, { jobsDir, lessons, request, layout } = {}) {
  const name = state.feature_name || state.feature || ''
  const file = state.input?.filename || ''
  const title = state.stages?.[stage]?.title || stage
  const task = state?.options?.task || ''
  const size = ledgerSize(state)
  const dir = state.feature_dir
    || findJobDir(jobsDir, state.job_id || '')
    || join(jobsDir || '', state.job_id || '')
  const requestPath = join(dir, 'reviews', `${stage}.request.json`)
  const buckets = bucketTable(layout, request?.value_enum || [])
  const guide = reviewGuide(layout, state.feature, {
    feature: name,
    ledger: file,
    task,
    job_id: state.job_id || '',
    stage: title,
    stage_id: stage,
    count,
    dir,
    request: requestPath,
    lessons,
  })
  return [
    `【会计分录工作台 · 复核】${name}${file ? `｜${file}` : ''}${size ? `｜${size}` : ''}`
      + `${task ? `｜任务 ${task}` : ''}`,
    `停在「${title}」，${count} 条待确认。`,
    // 页面上给的是 task_…（账套），调工具要的是 job_id。两种都能解析，但先说明白
    `调工具用运行号 job_id=${state?.job_id || ''}`
      + (task ? `；${task} 是页面上的任务号，插件会替你解析。` : '。'),
    REVIEW_TOOL_HINT,
    guide
      ? `\n—— 复核指导（源文件 ${guide.file}）——\n${guide.text}`
      : FALLBACK_STEPS(stage),
    buckets ? `\n—— 这一批的可选取值（引擎的注册表，别自造）——\n${buckets}` : '',
    // 桶以外的复核位（现金流条目）：取值不在桶注册表里，但指导里写着"只能用
    // 消息末尾给的可选值"，这里就得把枚举原样列出，否则 AI 只能去翻 request 文件。
    !buckets && request?.value_enum?.length
      ? `\n—— 这一批的可选取值（${request.value_enum.length} 个，别自造）——\n`
        + request.value_enum.slice(0, 40).join('、')
        + (request.value_enum.length > 40 ? ` 等 ${request.value_enum.length} 个` : '')
      : '',
    request?.help ? `\n—— 这一批要你做什么 ——\n${request.help}` : '',
    `\n—— 路径 ——\n全量待办：${requestPath}\n经验：${lessons}\n任务目录：${dir}`,
    task ? `你是任务 ${task} 的复核会话：同一份账的其它功能也会来找你，别的任务的口径不要带进来。` : '',
    STALE_HINT,
  ].filter(Boolean).join('\n')
}

/**
 * 没有复核指导的功能（对方科目、分录测试还没写）退回这段通用说明。
 *
 * 只讲"怎么走流程"，不讲判定口径——口径得功能自己给，编一份通用的比没有更糟。
 */
function FALLBACK_STEPS(stage) {
  return [
    '—— 怎么干 ——',
    '1. journal_next 拿一批。每条都带整张凭证的分录。',
    '2. 判完 journal_submit 交一批，再 journal_next。它可能给同一阶段的下一批，也可能直接给'
      + '下游另一个复核位——一直到 journal_next 说没有待办、任务跑完为止，最后 journal_report 汇报。',
    `3. 一条都不改：journal_submit waive=true stage=${stage}。`,
    '4. 条目多就写脚本分析，结论仍走 journal_submit；不要手改 state.json。',
  ].join('\n')
}

/** 账的规模：read / link / clean 哪个阶段先有就取哪个（接上游时 read 是跳过的）。 */
function ledgerSize(state) {
  for (const id of ['read', 'link', 'clean']) {
    const facts = state.stages?.[id]?.facts || {}
    const rows = Number(facts.rows)
    if (!rows) continue
    const vouchers = Number(facts.vouchers)
    return `${rows.toLocaleString('zh-CN')} 行`
      + (vouchers ? ` / ${vouchers.toLocaleString('zh-CN')} 张凭证` : '')
  }
  return ''
}

/**
 * 功能的复核指导：`features/<id>/review-guide.md`（没有就返回 null，退回通用说明）。
 *
 * 路径不在这里拼：`journal env` 已经给了每个功能的 `review_guides`（见 layout.js）。
 *
 * 为什么是一份 md：复核流程每个功能都不一样，写在代码里改一次要发版，写在文件里
 * 改完下一次叫醒就生效，而且人和 AI 读的是同一份。文件里用 `{{key}}` 占位，
 * 这里是唯一做替换的地方——占位替换掉，AI 拿到的就是一份能直接照做的作业书。
 */
function reviewGuide(layout, feature, vars) {
  if (!feature) return null
  const file = layout?.reviewGuides?.[feature] || ''
  if (!file) return null
  try {
    if (!existsSync(file)) return null
    let text = readFileSync(file, 'utf8').trim()
    if (!text) return null
    for (const [key, value] of Object.entries(vars || {})) {
      text = text.split(`{{${key}}}`).join(String(value ?? ''))
    }
    if (text.length > 12000) text = `${text.slice(0, 12000)}\n…（全文见 ${file}）`
    return { text, file }
  } catch {
    return null
  }
}

/** 可选取值 + 定义：定义从引擎的注册表资产来，查不到就只给名字。
 *
 * 一个都查不到就整段不写：现金流复核位的可选值是"现金流量项目"，桶注册表里没有，
 * 列一串没有解释的名字只是噪声——那边看 `review-guide.md` 和这一批的 help 更清楚。
 */
function bucketTable(layout, names) {
  const list = Array.isArray(names) ? names.filter(Boolean) : []
  if (!list.length) return ''
  const defs = taxonomyDefs(layout)
  const hit = list.filter((name) => defs.get(name))
  if (!hit.length) return ''
  return list
    .map((name) => (defs.get(name) ? `- ${name}：${defs.get(name)}` : `- ${name}`))
    .join('\n')
}

function taxonomyDefs(layout) {
  const out = new Map()
  const file = layout?.taxonomy || ''
  if (!file) return out
  try {
    if (!existsSync(file)) return out
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    for (const group of [doc.buckets || {}, doc.parent_nodes || {}]) {
      for (const [name, item] of Object.entries(group)) {
        if (item && typeof item.definition === 'string' && item.definition.trim()) {
          out.set(name, item.definition.trim())
        }
      }
    }
  } catch {
    // 资产不在/改了格式：退化成只给名字，不影响复核
  }
  return out
}

function failedText(state) {
  const name = state.feature_name || state.feature || ''
  const file = state.input?.filename || ''
  return [
    `【会计分录工作台】任务 ${state.job_id}（${name}${file ? ` · ${file}` : ''}）跑失败了：`,
    String(state.error || '（没有 error 字段）').slice(0, 400),
    REVIEW_TOOL_HINT,
    '用 journal_next 看停在哪一步与阶段时间线；如果只是进程没了，可以 resume 重试。',
    STALE_HINT,
  ].join('\n')
}

/**
 * inbox 里一条用户消息的形状（从 `agent/inbox/spliced` 的日志里抄的）：
 * `{role:'user', id, content:[{type:'text',text}], source:{kind:'user'}}`。
 * `id` 是 MessageId，运行时就是个字符串；`time` 不是必需，但带上便于界面排序。
 */
function message(text) {
  return {
    role: 'user',
    id: `journal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    time: Date.now(),
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}
