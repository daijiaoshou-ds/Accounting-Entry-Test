/**
 * 定制模式：第六个预设的 Host 接线。
 *
 * 用真实运行目录和模拟的 DSH Agent/附件事件钉住：
 *   ① 非 custom 的会话不被接管、不挂工具；
 *   ② custom 会话首条用户消息进来即在 .labs/_runs/ 建运行并绑定，正文原样作目标，自动取短名；
 *   ③ 原生文件、图片附件按原始字节留存，重复事件幂等，同名附件不覆盖，补充资料归同一实验；
 *   ④ 坏附件不吞掉运行，也不让 AI 误以为资料齐全；
 *   ⑤ 五个专属工具零参数绑定；验收冻结、提交、回执、程序渲染、保存覆盖功能目录与收集脚本全通；
 *   ⑥ 冻结后追加附件只留问题记录，不改原件；会话/工具按 agent 隔离，销毁可回收；
 *   ⑦ 已有功能的 SKILL.md 元数据自动注入定制模式上下文，仅 custom 注册且随切换/销毁回收；
 *   ⑧ preset 用完整人设只保留中文定制提示，原生注册表 allow 精确限定为本模式自带工具与五个专属工具。
 *   ⑨ 创建时是 custom、首轮前切回其他预设：按实时组合卸下全部注册且不建运行（会话头保持初始值）。
 *
 *     node _dev/tests/test_custom_mode.mjs
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLab } from '../../dsh_plugin/journal-workbench/src/lab.js'
import {
  CUSTOM_PRESET_ID, CUSTOM_PRESET_NAME, SKILL_CATALOG_CONTEXT, SKILL_CATALOG_ORDER,
  createCustomMode, customTitleFromGoal, readUserInputs,
} from '../../dsh_plugin/journal-workbench/src/custom_mode.js'

const REPO = process.cwd()
const PYTHON = join(REPO, '.venv', 'Scripts', 'python.exe')
const work = mkdtempSync(join(tmpdir(), 'custom-mode-'))
const jobs = join(work, 'jobs')
const labsRoot = join(jobs, '.labs')
const pendingDirOf = (id) => join(labsRoot, '_runs', id)
const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }
const sha = (data) => createHash('sha256').update(data).digest('hex')
const settings = {
  repoFor: async () => REPO,
  jobsFor: () => jobs,
  pythonFor: () => PYTHON,
  labCheckTimeoutMs: 30_000,
}
const lab = createLab({ settings })

const fileBytes = Buffer.from('PK\u0003\u0004 任意二进制账表，不是程序生成的假 CSV', 'utf8')
const flowBytes = Buffer.from('\ufeff交易日期,支出,收入\n2025-01-02,100.00,\n', 'utf8')
const receiptBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 10, 13, 42])
const attachments = new Map([
  ['att_ledger', { kind: 'file', bytes: fileBytes }],
  ['att_flow', { kind: 'file', bytes: flowBytes }],
  ['att_receipt', { kind: 'image', bytes: receiptBytes }],
  ['att_late', { kind: 'file', bytes: Buffer.from('验收冻结后才传到的补充资料') }],
  ['att_broken', { kind: 'file', bytes: Buffer.from('读不出来') }],
])
const attachmentService = {
  readFileStream(ref) {
    if (ref.attachmentId === 'att_broken') {
      return (async function* () { throw new Error('模拟磁盘读取失败') })()
    }
    const data = attachments.get(ref.attachmentId)?.bytes || Buffer.alloc(0)
    return (async function* () {
      yield data.subarray(0, Math.floor(data.length / 2))
      yield data.subarray(Math.floor(data.length / 2))
    })()
  },
  async readImage(ref) {
    return { data: attachments.get(ref.attachmentId)?.bytes || Buffer.alloc(0) }
  },
}

const handlers = new Map()
function on(event, fn) {
  if (!handlers.has(event)) handlers.set(event, new Set())
  handlers.get(event).add(fn)
  return () => handlers.get(event)?.delete(fn)
}
const services = {
  agentPresets: {
    composedPreset: (ctx) => ctx?._preset || null,
    presetForSession: (session) => session?._recordedPreset ?? null,
  },
  agents: { list: () => liveAgents },
  attachments: attachmentService,
}
const liveAgents = []
const rootCtx = { on, get: (name) => services[name] }
const custom = createCustomMode({ ctx: rootCtx, lab })

function emitToolsChange() {
  for (const fn of [...(handlers.get('tools/change') || [])]) fn()
}

function makeAgent(id, preset) {
  const tools = new Map()
  const listeners = new Map()
  const restrictions = []
  const promptContexts = new Map()
  const ctx = {
    _preset: preset,
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`重复工具 ${definition.name}`)
        tools.set(definition.name, definition)
        emitToolsChange()
        return () => { tools.delete(definition.name); emitToolsChange() }
      },
      restrict(filter) {
        restrictions.push(filter)
        emitToolsChange()
        return () => { restrictions.splice(restrictions.indexOf(filter), 1); emitToolsChange() }
      },
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
    systemPrompt: {
      context(definition) {
        if (promptContexts.has(definition.name)) throw new Error(`重复上下文 ${definition.name}`)
        promptContexts.set(definition.name, definition)
        return () => { if (promptContexts.get(definition.name) === definition) promptContexts.delete(definition.name) }
      },
    },
  }
  return {
    id, ctx, tools, listeners, restrictions, promptContexts,
    session: { _recordedPreset: null, header: { id, agentPreset: preset } },
  }
}

async function fire(event, ...args) {
  for (const fn of [...(handlers.get(event) || [])]) await fn(...args)
}

/** 按真实 DSH 的顺序模拟预设切换：先重挂组合并触发 tools/change，再记录偏好并广播选择事件。 */
async function switchPreset(agent, preset) {
  agent.ctx._preset = preset
  emitToolsChange()
  agent.session._recordedPreset = preset
  await fire('agent-preset/selected', agent.id, preset)
}

async function step(agent, messages) {
  const listeners = [...(agent.listeners.get('agent/pre-step') || [])]
  let value = { kind: 'enter', messages }
  for (const fn of listeners.reverse()) {
    let called = false
    value = await fn({ messages, turn: 1, step: 1 }, async () => {
      if (called) throw new Error('next 被调了两次')
      called = true
      return { kind: 'enter', messages }
    })
    if (!called) throw new Error('pre-step 监听器未调用 next()')
  }
  return value
}

const textBlock = (text) => ({ type: 'text', text })
const fileBlock = (id, name, bytes) => ({
  type: 'file', attachment: { attachmentId: id, name, bytes },
})

try {
  // ── 纯函数：短名不改目标，输入只取真实用户；两类附件都能识别 ──
  check(CUSTOM_PRESET_ID === 'custom' && CUSTOM_PRESET_NAME === '定制模式', '定制模式身份常量不对')
  const bundlePatch = readFileSync(join(REPO, 'dsh_plugin', 'journal-workbench', 'cordis.patch.yml'), 'utf8')
  check(bundlePatch.includes('- id: preset-custom') && bundlePatch.includes("name: '@deepseek-ai/dsh-agent-preset'")
    && bundlePatch.includes('id: custom') && bundlePatch.includes('name: 定制模式') && bundlePatch.includes('order: 6')
    && !/^\s*- id: preset-(standard|chat|ptc|minimal|cordis)\b/m.test(bundlePatch),
  'bundle patch 没有独立声明第六个 preset，或误覆盖内置模式')
  for (const plugin of ['@deepseek-ai/dsh-persona', '@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-time-context',
    '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search',
    '@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-command-compact', '@deepseek-ai/dsh-compaction-tool-result-pruner']) {
    check(bundlePatch.includes(`name: '${plugin}'`), `定制模式 preset 缺常规能力 ${plugin}`)
  }
  // 完整人设让 DSH 只保留我们的中文提示；原生注册表 allow 同时隐藏并拒绝未列出的工具。
  const customPreset = bundlePatch.slice(bundlePatch.indexOf('- id: preset-custom'))
  const personaBlock = customPreset.slice(customPreset.indexOf('- id: persona'), customPreset.indexOf('- id: tool-registry-native'))
  check(/^\s+complete: true$/m.test(personaBlock), '定制模式没启用完整人设，DSH 固定提示或全局插件提示段会继续混入')
  const registryBlock = customPreset.slice(customPreset.indexOf('- id: tool-registry-native'), customPreset.indexOf('- id: time-context'))
  const allowedTools = [...registryBlock.matchAll(/^\s+- ([a-z][a-z0-9_]*)$/gm)].map((match) => match[1]).sort()
  const expectedAllowedTools = [
    'apply_patch', 'ask_user_question', 'bash', 'edit', 'glob', 'grep',
    'journal_custom_acceptance', 'journal_custom_asset', 'journal_custom_brief',
    'journal_custom_include', 'journal_custom_submit', 'pwsh', 'read', 'read_image', 'todo_write', 'write',
  ].sort()
  check(JSON.stringify(allowedTools) === JSON.stringify(expectedAllowedTools),
    `定制模式原生 allow 白名单不是预设自带工具+五个专属工具：${JSON.stringify(allowedTools)}`)
  for (const tool of ['cua_run_code', 'xl_load', 'xl_query', 'remote_list_hosts', 'load_workspace_dependencies',
    'present', 'journal_load', 'run_code', 'web_search']) {
    check(!allowedTools.includes(tool), `定制模式 allow 不应放入宿主全局或可选插件工具 ${tool}`)
  }
  for (const plugin of ['@deepseek-ai/dsh-progress-updates', '@deepseek-ai/dsh-agent-instructions',
    '@deepseek-ai/dsh-tool-jobs', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-skill-filesystem',
    '@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-command-goal', '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-tool-subagent',
    '@deepseek-ai/dsh-tool-web', '@deepseek-ai/dsh-tool-cordis', '@deepseek-ai/dsh-tool-present',
    '@deepseek-ai/dsh-tool-document', '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools']) {
    check(!bundlePatch.includes(`name: '${plugin}'`), `定制模式白名单不应带入标准模式的 ${plugin}`)
  }
  const personaText = bundlePatch.slice(bundlePatch.indexOf('prefix: |-'), bundlePatch.indexOf('- id: time-context'))
  check(personaText.includes('定制模式') && personaText.includes('journal_custom_brief')
    && personaText.includes('journal_custom_acceptance') && personaText.includes('journal_custom_submit')
    && personaText.includes('journal_custom_include') && personaText.includes('不能事后放宽标准')
    && personaText.includes('不要自制最终 Excel') && personaText.includes('function_slug')
    && personaText.includes('.labs/<function_slug>/') && personaText.includes('scripts/<run_id>/')
    && personaText.includes('runs/<run_id>/') && personaText.includes('不保留旧版本')
    && personaText.includes('英文规范 name') && personaText.includes('bank_match → bank-match')
    && !personaText.includes('系统临时区') && !personaText.includes('临时运行区'),
  'preset 系统提示词没写清自动绑定、自定验收、英文 name、功能目录覆盖、runs/ 与 scripts/ 归集边界')
  check(personaText.includes('工作原则：') && personaText.includes('资料与验收：')
    && personaText.includes('回执之后：') && personaText.includes('收尾：')
    && /^\s+1\. /m.test(personaText) && /^\s+9\. /m.test(personaText)
    && personaText.includes('始终使用用户使用的语言沟通；工具名、字段名和状态码保持英文原样')
    && personaText.includes('accepted、accepted_with_warnings 或 needs_review')
    && personaText.includes('render_failed 表示平台渲染器自身失败')
    && personaText.includes('不做人工审批') && !/xl_(?:load|query|[a-z])/.test(personaText),
  '定制模式完整中文系统提示词未按编号短句组织，或缺输出语言、回执状态一致性约束')
  check(!/(用 Python|先清洗|先按金额|左右连接|固定映射|bucket_)/.test(personaText), 'preset 系统提示词偷偷规定了固定方法')
  check(customTitleFromGoal('  帮我\n匹配   银行流水  ') === '帮我 匹配 银行流水', '自动短名没有收敛空白')
  check([...customTitleFromGoal('一'.repeat(50))].length === 37 && customTitleFromGoal('') === '定制实验', '自动短名截断/空目标兜底不对')
  const parsed = readUserInputs([
    { role: 'assistant', content: [textBlock('不是用户')] },
    { role: 'user', source: { kind: 'goal' }, content: [textBlock('自动续跑')] },
    { role: 'user', id: 'm1', source: { kind: 'user' }, content: [
      textBlock('帮我核对'), fileBlock('att_ledger', '账.xlsx', 10),
      { type: 'image', attachment: { attachmentId: 'att_receipt', name: '回单.png', mediaType: 'image/png' } },
    ] },
  ])
  check(parsed.text === '帮我核对' && parsed.files.length === 2 && parsed.files[1].kind === 'image', '用户输入提取不对')

  // ── ① 模式隔离：标准模式不进定制接线 ──
  const standard = makeAgent('session-standard', 'standard')
  liveAgents.push(standard)
  await fire('agent/created', { agent: standard })
  check(standard.tools.size === 0 && !(standard.listeners.get('agent/pre-step')?.size), '标准模式被误挂了定制工具或监听')
  const otherModes = ['chat', 'ptc', 'minimal', 'cordis'].map((preset) => makeAgent(`session-${preset}`, preset))
  for (const agent of otherModes) {
    liveAgents.push(agent)
    await fire('agent/created', { agent })
  }
  check([standard, ...otherModes].every((agent) => agent.tools.size === 0
    && !agent.listeners.get('agent/pre-step')?.size && agent.promptContexts.size === 0),
  '非定制模式被注入了实验区功能元数据上下文或定制工具')
  check(!existsSync(labsRoot), '非定制模式不该建立运行目录')

  // ── 真实故障回归：会话创建时记的是 custom，用户在第一轮前改选 standard ──
  // DSH 的 session.header.agentPreset 是创建时的快照，切换预设只改 Agent 的实时组合并追加选择事件。
  const switchedAway = makeAgent('session-39f42c0d-repro', 'custom')
  liveAgents.push(switchedAway)
  await fire('agent/created', { agent: switchedAway })
  check(switchedAway.tools.size === 5 && switchedAway.restrictions.length === 1
    && switchedAway.listeners.get('agent/pre-step')?.size === 1 && switchedAway.promptContexts.has(SKILL_CATALOG_CONTEXT),
  '创建时标为 custom 的空白会话未按预期挂载，无法验证切走场景')
  await switchPreset(switchedAway, 'standard')
  check(switchedAway.session.header.agentPreset === 'custom', '回归替身应保留创建时的 header，不能被回写')
  check(custom.isCustomAgent(switchedAway) === false, '切到 standard 后仍被会话头初始值误判为 custom')
  check(switchedAway.tools.size === 0 && switchedAway.restrictions.length === 0
    && !(switchedAway.listeners.get('agent/pre-step')?.size) && switchedAway.promptContexts.size === 0,
  '从创建时的 custom 切回 standard 后仍残留专属工具、限制、监听或功能目录上下文')
  await step(switchedAway, [{ role: 'user', id: 'msg-standard-after-custom', source: { kind: 'user' }, content: [textBlock('这是一个标准模式发布任务')] }])
  check(!existsSync(labsRoot), '切回 standard 后的首条消息被残留 pre-step 误建为定制运行')
  await fire('agent/disposed', { agent: switchedAway })
  liveAgents.splice(liveAgents.indexOf(switchedAway), 1)

  // 切换事件万一丢失，进入模型步前仍须按实时组合拦住建运行。
  const missedEvent = makeAgent('session-missed-preset-event', 'custom')
  liveAgents.push(missedEvent)
  await fire('agent/created', { agent: missedEvent })
  missedEvent.ctx._preset = 'standard'
  missedEvent.session._recordedPreset = 'standard'
  await step(missedEvent, [{ role: 'user', id: 'msg-missed-event', source: { kind: 'user' }, content: [textBlock('也不应建运行')] }])
  check(!existsSync(labsRoot) && missedEvent.tools.size === 0 && missedEvent.restrictions.length === 0
    && missedEvent.promptContexts.size === 0 && !(missedEvent.listeners.get('agent/pre-step')?.size),
  '漏收预设切换事件时，pre-step 仍替标准会话建运行或残留定制注册')
  await fire('agent/disposed', { agent: missedEvent })
  liveAgents.splice(liveAgents.indexOf(missedEvent), 1)

  // ── 真实 DSH 的新会话流程：空白 Agent 先按默认标准模式创建，用户在输入框选「定制模式」后 recompose ──
  // DSH 不会为此再发 agent/created；只监听 created 会导致工具全缺、实验不建账。
  const recomposed = makeAgent('session-recomposed', 'standard')
  liveAgents.push(recomposed)
  await fire('agent/created', { agent: recomposed })
  check(recomposed.tools.size === 0, '默认标准模式的空白 Agent 创建时被误挂工具')
  await switchPreset(recomposed, 'custom')
  check([...recomposed.tools.keys()].sort().join(',') === 'journal_custom_acceptance,journal_custom_asset,journal_custom_brief,journal_custom_include,journal_custom_submit'
    && recomposed.restrictions.length === 1 && recomposed.listeners.get('agent/pre-step')?.size === 1,
  '空白会话切到定制模式后没有补挂专属工具、限制或 pre-step')
  const recomposedCatalog = recomposed.promptContexts.get(SKILL_CATALOG_CONTEXT)
  check(recomposedCatalog && recomposedCatalog.order === SKILL_CATALOG_ORDER
    && recomposedCatalog.required === true && recomposedCatalog.interpolate === false
    && recomposedCatalog.text() === '',
  '切到定制模式后没有注册必需、字面量的 SKILL 元数据上下文 provider')
  // 未发首条消息前用户改回标准模式：这些注册必须卸下，不能污染标准会话；再选定制能恢复。
  await switchPreset(recomposed, 'standard')
  check(recomposed.tools.size === 0 && recomposed.restrictions.length === 0 && !(recomposed.listeners.get('agent/pre-step')?.size),
    '从定制模式切回标准模式后仍残留定制工具/限制/监听')
  check(recomposed.promptContexts.size === 0, '从定制模式切回标准模式后仍残留已注入的功能元数据上下文')
  await switchPreset(recomposed, 'custom')
  check(recomposed.tools.size === 5 && recomposed.restrictions.length === 1, '再次切到定制模式后没有重新挂载')
  check(recomposed.promptContexts.has(SKILL_CATALOG_CONTEXT), '再次切到定制模式后没有恢复功能元数据上下文')
  await fire('agent/disposed', { agent: recomposed })
  liveAgents.splice(liveAgents.indexOf(recomposed), 1)
  check(recomposed.tools.size === 0 && recomposed.restrictions.length === 0 && recomposed.promptContexts.size === 0,
    '重挂后的回收不正确')

  // ── ② ③ 首条用户消息自动建账；文件/图片原字节留存；重复步幂等 ──
  const a = makeAgent('session-custom-a', 'custom')
  liveAgents.push(a)
  await fire('agent/created', { agent: a })
  check([...a.tools.keys()].sort().join(',') === 'journal_custom_acceptance,journal_custom_asset,journal_custom_brief,journal_custom_include,journal_custom_submit',
    `custom 会话工具不对：${[...a.tools.keys()]}`)
  check(!a.tools.has('journal_lab_brief') && !a.tools.get('journal_custom_submit').parameters.properties.lab,
    '专属工具不应暴露 lab 参数或沿用旧名字')
  check(a.restrictions.length === 1 && a.restrictions[0].deny?.join(',') === 'journal_load',
    '定制模式没有在自身作用域遮掉旧的 journal_load')
  const acceptanceDesc = a.tools.get('journal_custom_acceptance').description
  const submitDesc = a.tools.get('journal_custom_submit').description
  const assetDesc = a.tools.get('journal_custom_asset').description
  check(acceptanceDesc.includes('不会把它冒充为通过') && acceptanceDesc.includes('不把它当人工审批闸门挡住交付')
    && ['accepted', 'accepted_with_warnings', 'needs_review', 'rejected', 'render_failed'].every((status) => submitDesc.includes(status))
    && submitDesc.includes('平台渲染器自身失败') && submitDesc.includes('render.path')
    && assetDesc.includes('同一 function_slug 直接覆盖') && assetDesc.includes('不保留旧版本')
    && assetDesc.includes('scripts/<run_id>/') && assetDesc.includes('runs/<run_id>/')
    && assetDesc.includes('英文规范名') && assetDesc.includes('bank-match')
    && assetDesc.includes('不做人工审批') && !assetDesc.includes('草稿'),
  '定制模式五个工具的验收、渲染失败、英文 name 和覆盖保存/脚本/runs 归集口径不一致')
  check(a.promptContexts.has(SKILL_CATALOG_CONTEXT) && a.promptContexts.get(SKILL_CATALOG_CONTEXT).text() === '',
    '初始没有方法资产时定制模式上下文不该有伪造目录')
  check([...a.tools.values()].every((tool) => !/xl_(?:load|[a-z])/.test(`${tool.description}\n${JSON.stringify(tool.parameters)}`)),
    '定制模式专属工具说明混入了可选插件的 xl_*，未安装 Excel Use 的用户会被误导')
  const firstMessage = {
    role: 'user', id: 'msg-a-1', source: { kind: 'user' },
    content: [
      textBlock('帮我匹配银行流水，确认每笔付款对应哪一笔业务。'),
      fileBlock('att_ledger', '乱码资料.dat', fileBytes.length),
      fileBlock('att_flow', '银行流水.csv', flowBytes.length),
      { type: 'image', attachment: { attachmentId: 'att_receipt', name: '回单.png', mediaType: 'image/png', bytes: receiptBytes.length } },
    ],
  }
  const decision = await step(a, [firstMessage])
  check(decision.kind === 'enter' && decision.messages[0] === firstMessage, 'pre-step 不该改写用户消息')
  const labA = await lab.findBySession(null, 'session-custom-a')
  check(labA && labA.origin === 'custom' && labA.session_id === 'session-custom-a'
    && labA.status === 'in_progress' && existsSync(join(pendingDirOf(labA.id), 'lab.json')),
  `首条用户消息后未在 .labs/_runs/ 建立运行目录：${JSON.stringify(labA)}`)
  check(readdirSync(labsRoot).join(',') === '_runs' && readdirSync(join(labsRoot, '_runs')).join(',') === labA.id,
    '仅接收消息/附件时运行只能放在 .labs/_runs/，不能提前生成功能目录')
  check(labA.name === customTitleFromGoal(firstMessage.content[0].text)
    && labA.goal === firstMessage.content[0].text, '自动实验名称/原始目标不对')
  let viewA = await lab.view(null, labA.id)
  check(viewA.source_count === 3 && viewA.sources.every((s) => s.origin?.session_id === 'session-custom-a'),
    `自动附件数量/来源不对：${JSON.stringify(viewA.sources)}`)
  check(viewA.sources[0].sha256 === sha(fileBytes) && readFileSync(viewA.sources[0].path).equals(fileBytes)
    && viewA.sources[1].sha256 === sha(flowBytes) && viewA.sources[2].sha256 === sha(receiptBytes),
  '自动留存改写了原文件/图片字节或哈希')
  check(viewA.sources[0].bytes === fileBytes.length && viewA.input_errors.length === 0, '附件大小/输入问题记录不对')

  await step(a, [firstMessage])
  viewA = await lab.view(null, labA.id)
  check(viewA.source_count === 3
    && (await lab.findBySession(null, 'session-custom-a')).id === labA.id,
  '重复收到同一消息/附件时没有幂等')

  // 后续补充资料仍归同一实验；同名不同附件不覆盖。
  const followup = {
    role: 'user', id: 'msg-a-2', source: { kind: 'user' },
    content: [
      textBlock('再补一份同名流水。'),
      fileBlock('att_late', '银行流水.csv', attachments.get('att_late').bytes.length),
    ],
  }
  await step(a, [followup])
  viewA = await lab.view(null, labA.id)
  check(viewA.source_count === 4 && viewA.sources[3].name === '银行流水 (2).csv'
    && readFileSync(viewA.sources[3].path).equals(attachments.get('att_late').bytes),
  `补充的同名附件覆盖了旧件或没归同一运行：${JSON.stringify(viewA.sources.map((x) => x.name))}`)

  // ── ④ 损坏附件：实验仍在，问题可见，不阻止其余工作 ──
  await step(a, [{ role: 'user', id: 'msg-a-bad', content: [fileBlock('att_broken', '坏附件.xlsx', 4)] }])
  viewA = await lab.view(null, labA.id)
  check(viewA.source_count === 4 && viewA.input_errors.length === 1
    && viewA.input_errors[0].message.includes('坏附件.xlsx') && viewA.input_errors[0].message.includes('模拟磁盘读取失败'),
  `坏附件未记明原因或污染了原件：${JSON.stringify(viewA.input_errors)}`)

  // ── ⑤ 零参数运行绑定：brief → 冻结验收 → 提交 → 回执 → 程序渲染 → 功能目录/脚本 ──
  const briefText = await a.tools.get('journal_custom_brief').execute({}, { agent: a })
  const brief = JSON.parse(briefText)
  check(brief.ok && brief.lab.id === labA.id && brief.sources.length === 4 && brief.input_errors.length === 1,
    `journal_custom_brief 没拿到平台替它建的运行目录：${briefText.slice(0, 300)}`)
  const workdir = join(pendingDirOf(labA.id), 'work')
  check(brief.work_dir === workdir, 'brief 返回的工作目录不是本次运行的 work/')
  // 只在用户给出的本机路径上：工具复制原始字节，逐条报告；不能因为一个坏路径把别的好文件忘了。
  const localFile = join(work, '本机路径资料.xlsx')
  const localBytes = Buffer.from('从本机路径读到的原始字节——不是会话附件')
  writeFileSync(localFile, localBytes)
  const includedText = await a.tools.get('journal_custom_include').execute({
    paths: [localFile, join(work, '不存在的文件.xlsx')], note: '用户消息里点名的两份资料',
  }, { agent: a })
  const included = JSON.parse(includedText)
  check(included.ok && included.included === 1 && included.failed === 1
    && included.results[0].ok && included.results[0].sha256 === sha(localBytes)
    && included.results[1].ok === false && included.results[1].error.includes('不存在'),
  `本机路径入档结果不对：${includedText}`)
  const afterInclude = await lab.view(null, labA.id)
  const pathSource = afterInclude.sources.find((x) => x.origin?.kind === 'local_path')
  check(afterInclude.source_count === 5 && pathSource?.origin.local_path === localFile
    && readFileSync(pathSource.path).equals(localBytes)
    && pathSource.path.startsWith(pendingDirOf(labA.id)), '本机路径资料没有按原始字节留档到本次运行目录或没写来源')
  const againIncluded = JSON.parse(await a.tools.get('journal_custom_include').execute({ paths: [localFile] }, { agent: a }))
  check(againIncluded.existing === 1 && againIncluded.included === 0
    && (await lab.view(null, labA.id)).source_count === 5, '同一路径同字节重复登记不幂等')
  writeFileSync(join(workdir, 'check.py'), [
    'import json, os',
    'with open(os.environ["LAB_ANSWER_PATH"], encoding="utf-8") as fh:',
    '    answer = json.load(fh)',
    'rows = answer["tables"]["matches"]["rows"]',
    'assert len(rows) == 1',
    'with open(os.environ["LAB_CHECK_RESULT"], "w", encoding="utf-8") as fh:',
    '    json.dump({"results": {"matched": {"ok": rows[0]["source"] == "A", "detail": "核对匹配依据", "samples": []}}}, fh)',
  ].join('\n'), 'utf8')
  const contractText = await a.tools.get('journal_custom_acceptance').execute({
    title: '这一次的银行流水匹配验收',
    criteria: [{ id: 'matched', statement: '匹配依据正确，样本可追溯。', method: 'check', severity: 'error' }],
    checker_path: 'work/check.py',
  }, { agent: a })
  const contract = JSON.parse(contractText)
  check(contract.lab_id === labA.id && contract.criteria.length === 1 && !('version' in contract)
    && existsSync(join(pendingDirOf(labA.id), 'acceptance', 'checker.py')),
  `journal_custom_acceptance 没冻结到绑定运行：${contractText.slice(0, 300)}`)
  writeFileSync(join(workdir, 'answer.json'), JSON.stringify({
    title: '银行流水匹配结果', summary: '一笔付款已匹配到业务 A。',
    tables: { matches: {
      label: '匹配明细', columns: [{ key: 'source', label: '业务', type: 'text' }], rows: [{ source: 'A' }],
    } },
  }), 'utf8')
  const receiptText = await a.tools.get('journal_custom_submit').execute({ answer_path: 'work/answer.json', note: '首版' }, { agent: a })
  const receipt = JSON.parse(receiptText)
  const deliverable = join(jobs, 'deliverables', `${labA.id}.xlsx`)
  check(receipt.status === 'accepted' && receipt.rendered && receipt.render?.path === deliverable
    && existsSync(deliverable) && readdirSync(labsRoot).join(',') === '_runs'
    && existsSync(join(pendingDirOf(labA.id), 'check-output.json'))
    && existsSync(join(pendingDirOf(labA.id), 'render-meta.json')),
    `journal_custom_submit 没完成平台验收/渲染：${receiptText.slice(0, 500)}`)
  // 再写一份业务脚本，验证保存功能时把本次 work/ 下的脚本一起收进功能目录。
  writeFileSync(join(workdir, 'build_answer.py'), 'print("build")\n', 'utf8')
  const assetReply = JSON.parse(await a.tools.get('journal_custom_asset').execute({
    function_slug: 'bank_match',
    title: '任意资料逐笔核对',
    purpose: '把任意来源记录与对应依据逐笔核对，并给出可定位的结论。',
    applicability: '仅覆盖给定快照；没有原始单据时，语义冲突只能保留候选。',
    materials: '原始对象清单、对照资料；两者都要有稳定身份或可复算金额。',
    workflow: '1. 读取并核对两批原始记录，确认口径与方向。\n2. 建立候选；只在证据充分时认定对应。\n3. 输出覆盖缺口并区分已确认/待核实。',
    lessons: '- 同额不等于同一业务；对手或用途冲突时保留候选。\n- 汇总差异必须能定位到原始行。',
    presentation: {
      tables: [{
        name: 'detail_table', label: '逐笔核对明细',
        columns: [{ key: 'source_id', label: '源编号', type: 'text' }, { key: 'amount', label: '金额', type: 'amount' }],
      }],
    },
    checks: [{ id: 'coverage_once', statement: '每条原始记录恰好被分配或明确标为未确认一次。' }],
    note: '从通用三笔样例运行提炼的测试方法。',
  }, { agent: a }))
  check(assetReply.ok && assetReply.asset.slug === 'bank_match' && assetReply.asset.status === 'active'
    && assetReply.asset.title === '任意资料逐笔核对' && assetReply.replaced === false
    && assetReply.scripts.run_id === labA.id && assetReply.scripts.count === 2
    && assetReply.note.includes('.labs/bank_match/') && assetReply.note.includes('不保留旧版本')
    && assetReply.note.includes('scripts/') && assetReply.note.includes('runs/') && assetReply.note.includes('不需要人工审批')
    && !assetReply.note.includes('等待'),
  `journal_custom_asset 未自动保存生效功能目录/脚本：${JSON.stringify(assetReply)}`)
  const featureDir = join(labsRoot, 'bank_match')
  check(existsSync(join(featureDir, 'SKILL.md')) && existsSync(join(featureDir, 'references', 'lessons.md'))
    && existsSync(join(featureDir, 'assets', 'presentation.json'))
    && existsSync(join(featureDir, 'checks', 'contracts.json'))
    && existsSync(join(featureDir, 'scripts', labA.id, 'check.py'))
    && existsSync(join(featureDir, 'scripts', labA.id, 'build_answer.py'))
    && !existsSync(join(featureDir, 'scripts', labA.id, 'answer.json'))
    && existsSync(join(featureDir, 'runs', labA.id, 'lab.json'))
    && existsSync(join(featureDir, 'runs', labA.id, 'work', 'build_answer.py'))
    && existsSync(join(featureDir, 'runs', labA.id, 'sources', 'files'))
    && existsSync(join(featureDir, 'runs', labA.id, 'acceptance', 'checker.py'))
    && !existsSync(join(featureDir, 'runs', labA.id, 'submissions'))
    && !existsSync(join(pendingDirOf(labA.id))) && !existsSync(join(labsRoot, '_runs'))
    && readFileSync(join(featureDir, 'SKILL.md'), 'utf8').includes('name: "bank-match"')
    && readFileSync(join(featureDir, 'SKILL.md'), 'utf8').includes('# 任意资料逐笔核对\n')
    && !existsSync(join(featureDir, 'versions')) && !existsSync(join(featureDir, 'asset.json'))
    && readdirSync(labsRoot).join(',') === 'bank_match',
  `功能目录不是预期扁平结构，或脚本/runs 未归集、英文 name 不对：${readdirSync(labsRoot)}`)
  viewA = await lab.view(null, labA.id)
  check(viewA.status === 'accepted' && viewA.feature_slug === 'bank_match'
    && viewA.scope === 'feature' && viewA.storage === `bank_match/runs/${labA.id}`
    && existsSync(join(featureDir, 'runs', labA.id, 'current-answer.json'))
    && existsSync(join(featureDir, 'runs', labA.id, 'check-output.json'))
    && existsSync(join(featureDir, 'runs', labA.id, 'work', 'check.py'))
    && existsSync(join(jobs, 'deliverables', `${labA.id}.xlsx`))
    && (await lab.getAsset(null, 'bank_match')).status === 'active'
    && (await lab.getAsset(null, 'bank_match')).runs.some((item) => item.id === labA.id && item.status === 'accepted'),
  '定制运行保存功能目录后没同步到功能视图')
  const briefAfterSave = JSON.parse(await a.tools.get('journal_custom_brief').execute({}, { agent: a }))
  check(briefAfterSave.asset_draft_format?.function_slug && briefAfterSave.experiment_functions.some((item) =>
    item.slug === 'bank_match' && item.title === '任意资料逐笔核对' && item.status === 'active')
    && briefAfterSave.asset_draft_format.why.includes('accepted / accepted_with_warnings / needs_review')
    && briefAfterSave.method_assets.some((item) => item.slug === 'bank_match'
      && !('version' in item)
      && item.presentation.tables[0].name === 'detail_table'),
  'AI 保存后应立即覆盖生效并进入后续 brief，不等待人工审批')
  const againReply = JSON.parse(await a.tools.get('journal_custom_asset').execute({
    function_slug: 'bank_match',
    title: '任意资料逐笔核对（覆盖）',
    purpose: '同一实验再写时只补充原有方法。',
    applicability: '仅覆盖给定快照。',
    materials: '原始对象清单、对照资料。',
    workflow: '1. 读取原始记录。\n2. 生成对应并披露未确认。',
    lessons: '- 语义冲突时保留候选。',
    presentation: { tables: [{ name: 'detail_table', label: '逐笔核对明细', columns: [{ key: 'source_id', label: '源编号', type: 'text' }] }] },
    note: '补充教训。',
  }, { agent: a }))
  check(againReply.ok && againReply.asset.slug === 'bank_match' && againReply.replaced === true
    && againReply.scripts.count === 2 && !('version' in againReply)
    && readdirSync(join(jobs, '.labs')).join(',') === 'bank_match'
    && readFileSync(join(featureDir, 'SKILL.md'), 'utf8').includes('任意资料逐笔核对（覆盖）'),
  '同一功能再次保存应直接覆盖同一目录、不留版本')
  // 每次进入模型步前刷新；模拟一次普通 pre-step，检查注入目录已跟到最新内容且只有元数据。
  await step(a, [])
  const catalogA = a.promptContexts.get(SKILL_CATALOG_CONTEXT)?.text() || ''
  check(catalogA.includes('<experiment_area_functions>')
    && catalogA.includes('"slug":"bank_match"') && catalogA.includes('"name":"bank-match"')
    && catalogA.includes('"title":"任意资料逐笔核对（覆盖）"')
    && catalogA.includes('"description":"同一实验再写时只补充原有方法。"')
    && !catalogA.includes('"version"') && !catalogA.includes('"workflow"')
    && !catalogA.includes('"checks"') && !catalogA.includes('coverage_once')
    && !catalogA.includes('建立候选；只在证据充分时认定对应')
    && !catalogA.includes('"function_id"') && !catalogA.includes('"asset_id"'),
  `定制模式上下文未自动注入最新 SKILL.md 元数据，或混入正文/额外字段：${catalogA}`)

  // 验收冻结后用户再补附件：原件仍冻结，问题写入账本，AI 的 brief 看得到。
  await step(a, [{ role: 'user', id: 'msg-a-after', content: [fileBlock('att_late', '更晚的资料.csv', 12)] }])
  const lockedView = await lab.view(null, labA.id)
  const lockedBrief = JSON.parse(await a.tools.get('journal_custom_brief').execute({}, { agent: a }))
  check(lockedView.source_count === 5 && lockedView.acceptance_frozen === true
    && lockedView.input_errors.some((x) => x.message.includes('更晚的资料.csv') && x.message.includes('冻结'))
    && lockedBrief.input_errors.length === lockedView.input_errors.length,
  '冻结后追加附件没有留下可见的拒收原因，或篡改了原件')

  // ── ⑥ 会话隔离：另一条定制会话有自己的运行目录，一个运行的工具不能替另一会话作答 ──
  const b = makeAgent('session-custom-b', 'custom')
  liveAgents.push(b)
  await fire('agent/created', { agent: b })
  const noBind = await a.tools.get('journal_custom_brief').execute({}, { agent: b })
  check(noBind.startsWith('失败：') && noBind.includes('未绑定'), '没有绑定的会话不该借用别的运行')
  await step(b, [{ role: 'user', id: 'msg-b-1', content: [textBlock('另一个独立任务'), fileBlock('att_ledger', '另一份.xlsx', fileBytes.length)] }])
  const labB = await lab.findBySession(null, 'session-custom-b')
  check(labB && labB.id !== labA.id && labB.goal === '另一个独立任务'
    && readdirSync(join(labsRoot, '_runs')).join(',') === labB.id
    && readdirSync(labsRoot).sort().join(',') === '_runs,bank_match',
  '第二会话没建独立运行目录，或误把已归属的运行放进 _runs')
  const briefB = JSON.parse(await b.tools.get('journal_custom_brief').execute({}, { agent: b }))
  check(briefB.lab.id === labB.id && briefB.lab.goal === '另一个独立任务' && briefB.sources.length === 1,
    '第二会话读到了别的运行或自己的原件不完整')
  const catalogB = b.promptContexts.get(SKILL_CATALOG_CONTEXT)?.text() || ''
  check(catalogB.includes('"slug":"bank_match"') && catalogB.includes('"name":"bank-match"')
    && catalogB.includes('"title":"任意资料逐笔核对（覆盖）"')
    && catalogB === catalogA,
  '另一条定制模式会话没拿到同一份实验区已有功能元数据')
  check([standard, ...otherModes].every((agent) => agent.promptContexts.size === 0
    && !agent.listeners.get('agent/pre-step')?.size),
  '已有功能元数据或定制模式监听泄漏到了其他模式')
  const noTools = await a.tools.get('journal_custom_brief').execute({}, { agent: standard })
  check(noTools.startsWith('失败：') && noTools.includes('未绑定'), '标准模式误用绑定工具时没被拒绝')

  await fire('agent/disposed', { agent: a })
  check(a.tools.size === 0 && a.restrictions.length === 0 && !(a.listeners.get('agent/pre-step')?.size)
    && a.promptContexts.size === 0,
  'agent 销毁后定制工具/限制/监听或功能元数据上下文未回收')
  check(b.tools.size === 5, '销毁 A 误伤了 B')
  custom.dispose()
  check(b.tools.size === 0 && b.promptContexts.size === 0
    && !(handlers.get('agent/created')?.size) && !(handlers.get('agent/disposed')?.size || new Set()).size
    && !(handlers.get('tools/change')?.size) && !(handlers.get('agent-preset/selected')?.size),
    'dispose 未回收所有定制注册')
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (failures.length) {
  console.error(`❌ 定制模式接线 ${failures.length} 项失败：`)
  failures.forEach((item) => console.error(`   - ${item}`))
  process.exit(1)
}
console.log('✅ 定制模式接线：运行落 .labs/_runs/ 并在保存功能后归入 <功能>/runs/、原生文件/图片原字节副本、坏附件可见、零参数绑定验收/提交/渲染到独立交付目录、同 slug 覆盖功能目录并收集脚本、英文规范 name、会话隔离与回收；已有功能元数据仅自动注入 custom 上下文并逐次刷新')
