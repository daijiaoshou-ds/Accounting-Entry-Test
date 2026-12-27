import { createCustomModeTools } from './tools.js'

/** 第六个 DSH agent preset 的身份。工作台 bundle 声明它，本模块把它接到本次运行目录。 */
export const CUSTOM_PRESET_ID = 'custom'
export const CUSTOM_PRESET_NAME = '定制模式'
/** 只挂在 custom preset 的 Agent 作用域上；其他模式的 Agent 不注册、不接收。 */
export const SKILL_CATALOG_CONTEXT = 'journal:experiment-skill-metadata'
export const SKILL_CATALOG_ORDER = 300

const MAX_SOURCE_BYTES = 128 * 1024 * 1024
const MAX_GOAL_CHARS = 12_000

function clip(value, max = 400) {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 从一段自然语言目标里取一个能放进列表的短标题；完整原话另存 goal，不改写。 */
export function customTitleFromGoal(text) {
  const oneLine = String(text || '').replace(/\s+/g, ' ').trim()
  if (!oneLine) return '定制实验'
  const chars = [...oneLine]
  return chars.length > 36 ? `${chars.slice(0, 36).join('')}…` : oneLine
}

/**
 * 只取用户真正发来的消息。运行上下文注入、目标驱动的续跑消息不是用户资料。
 * 文件块与图片块保留 DSH 给的不可变附件 id；正文只取 text，不把附件元数据当目标。
 */
export function readUserInputs(messages) {
  const texts = []
  const files = []
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.role !== 'user') continue
    if (message.source?.kind && message.source.kind !== 'user') continue
    const content = Array.isArray(message.content) ? message.content : []
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        texts.push(block.text)
      } else if (block.type === 'file' && block.attachment?.attachmentId) {
        files.push({
          kind: 'file', ref: block.attachment, message_id: String(message.id || ''),
          name: block.attachment.name || `附件-${block.attachment.attachmentId}`,
        })
      } else if (block.type === 'image' && block.attachment?.attachmentId) {
        files.push({
          kind: 'image', ref: block.attachment, message_id: String(message.id || ''),
          name: block.attachment.name || '',
        })
      }
    }
  }
  return { text: texts.join('\n').trim(), files }
}

function imageExtension(mediaType) {
  return ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' })[mediaType] || 'img'
}

async function readAttachment(attachments, item) {
  if (!attachments) throw new Error('DSH 附件服务不可用')
  if (item.kind === 'file') {
    if (typeof attachments.readFileStream !== 'function') throw new Error('附件服务不支持读取文件')
    const chunks = []
    let bytes = 0
    for await (const chunk of attachments.readFileStream(item.ref)) {
      const buf = Buffer.from(chunk)
      bytes += buf.length
      if (bytes > MAX_SOURCE_BYTES) throw new Error('单个附件超过 128MB')
      chunks.push(buf)
    }
    return Buffer.concat(chunks)
  }
  if (typeof attachments.readImage !== 'function') throw new Error('附件服务不支持读取图片')
  const stored = await attachments.readImage(item.ref)
  if (!stored?.data) throw new Error('附件服务没有返回图片字节')
  const buf = Buffer.from(stored.data)
  if (buf.length > MAX_SOURCE_BYTES) throw new Error('单个附件超过 128MB')
  return buf
}

/**
 * 定制模式的 Host 侧接线。
 *
 * - preset 本身只负责该模式的提示词与常规文件/命令能力；实验工具在这里按
 *   agent 自动挂载，只在预设为 custom 的会话里出现。
 * - 已有功能的 SKILL.md 元数据目录注册在这个 Agent 的 systemPrompt.context 上，
 *   是必需的动态运行时上下文；只在 custom 作用域生效，切回其他预设即卸下。
 * - 首个用户回合进入模型前，平台先在 `.labs/_runs/` 建本次运行并绑定 session id；原生文件/图片附件
 *   按原始字节收进本次运行的原件副本区。模型忘调工具，工作目录也已经建好。
 * - 后续用户补充资料仍归同一运行；一旦验收定义冻结，本次运行拒绝追加，并把
 *   没留存成功的附件原因显示在 brief/工作台上，不悄悄漏掉。
 */
export function createCustomMode({ ctx, lab }) {
  if (!lab) throw new Error('createCustomMode 需要实验区运行时')
  const mounted = new Map()
  const attaching = new Set()
  let disposed = false

  function isCustomAgent(agent) {
    if (!agent) return false
    const registry = ctx.get?.('agentPresets')
    // composedPreset 才是 Agent 当前真正挂载的预设。session.header.agentPreset 只是
    // 会话创建时的初始值，空白会话切换到标准模式后不会回写，必须优先相信实时注册表。
    if (typeof registry?.composedPreset === 'function') {
      try { return registry.composedPreset(agent.ctx) === CUSTOM_PRESET_ID } catch { /* 尚未绑定或注册表未就绪时看已记录预设 */ }
    }
    if (typeof registry?.presetForSession === 'function') {
      try {
        const recorded = registry.presetForSession(agent.session)
        if (recorded !== null && recorded !== undefined) return recorded === CUSTOM_PRESET_ID
      } catch { /* 无 session 的测试替身 */ }
    }
    return agent.session?.header?.agentPreset === CUSTOM_PRESET_ID
  }

  function liveAgents() {
    try {
      const list = ctx.get?.('agents')?.list?.()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  async function ingest(agent, messages) {
    const inputs = readUserInputs(messages)
    let bound = await lab.findBySession(agent)
    if (!bound) {
      bound = await lab.openForSession(agent, {
        sessionId: String(agent.id),
        preset: CUSTOM_PRESET_ID,
        goal: inputs.text.slice(0, MAX_GOAL_CHARS),
        name: customTitleFromGoal(inputs.text),
      })
    }
    if (!inputs.files.length) return
    const attachments = ctx.get?.('attachments')
    for (const item of inputs.files) {
      const { ref } = item
      const name = item.name || `图片-${String(ref.attachmentId).slice(-8)}.${imageExtension(ref.mediaType)}`
      const origin = {
        session_id: String(agent.id), message_id: item.message_id,
        attachment_id: String(ref.attachmentId), original_name: String(ref.name || name),
        kind: item.kind,
      }
      try {
        const data = await readAttachment(attachments, item)
        if (!data.length) throw new Error('附件是空的（0 字节）')
        await lab.addSource(agent, {
          lab: bound.id, name, data, origin, uniqueName: true,
        })
      } catch (error) {
        await lab.recordInputIssue(agent, String(agent.id), `附件「${name}」未写入原件快照：${error?.message || String(error)}`)
      }
    }
  }

  async function refreshSkillCatalog(agent, entry) {
    const task = entry.catalogQueue.then(async () => {
      if (disposed || mounted.get(agent) !== entry || !isCustomAgent(agent)) return
      try {
        const text = await lab.skillCatalog(agent)
        if (!disposed && mounted.get(agent) === entry && isCustomAgent(agent)) entry.catalogText = text
      } catch {
        // 元数据目录读取失败不阻断实验或交付；保留上一次成功目录，后续步再试。
      }
    })
    entry.catalogQueue = task.catch(() => {})
    return entry.catalogQueue
  }

  async function preStep(agent, payload, next) {
    // 预设切换事件之外的最后一道闸：即使挂载事件丢失，也绝不替已经切走的会话建运行。
    if (!isCustomAgent(agent)) {
      unmount(agent)
      return next()
    }
    try {
      await ingest(agent, payload?.messages || [])
    } catch (error) {
      // 运行目录建不出来时不要假装工作已经落盘：阻断这一回合并说明原因。
      throw new Error(`定制模式没能建立运行目录：${error?.message || String(error)}`)
    }
    // 每次进入模型步前刷新当前生效的 SKILL.md 元数据；DSH 在 pre-step 后会再次读取
    // 上下文 provider，所以刚保存/修订/停用的功能从下一次模型请求起就是最新目录。
    const entry = mounted.get(agent)
    if (entry) await refreshSkillCatalog(agent, entry)
    return next()
  }

  function attach(agent) {
    if (disposed || attaching.has(agent)) return false
    if (!isCustomAgent(agent) || mounted.has(agent)) return false
    if (!agent?.ctx?.tools || typeof agent.ctx.tools.register !== 'function') {
      throw new Error('定制模式收到的 Agent 没有可注册工具的上下文')
    }
    attaching.add(agent)
    const disposers = []
    const entry = { disposers, catalogText: '', catalogQueue: Promise.resolve() }
    try {
      // preset 的原生注册表 allow 已闭合工具边界；旧实验区 journal_load 不在白名单里，
      // 这里再在当前 agent 层显式遮掉，兼容没有原生白名单过滤的裁剪环境。
      if (typeof agent.ctx.tools.restrict === 'function') {
        try {
          const lift = agent.ctx.tools.restrict({ deny: ['journal_load'] })
          if (typeof lift === 'function') disposers.push(lift)
        } catch {
          // 没有挂旧加载器（例如只装本插件的裁剪环境）就无需遮；不能因此挡住定制模式。
        }
      }
      for (const tool of createCustomModeTools(lab)) {
        const dispose = agent.ctx.tools.register(tool)
        if (typeof dispose === 'function') disposers.push(dispose)
      }
      const offStep = agent.ctx.on?.('agent/pre-step', (payload, next) => preStep(agent, payload, next))
      if (typeof offStep === 'function') disposers.push(offStep)
      if (typeof agent.ctx.systemPrompt?.context !== 'function') {
        throw new Error('这个 Agent 的上下文没有 systemPrompt 服务，无法注入已有功能元数据')
      }
      const offCatalog = agent.ctx.systemPrompt.context({
        name: SKILL_CATALOG_CONTEXT,
        order: SKILL_CATALOG_ORDER,
        required: true,
        interpolate: false,
        text: () => (disposed || mounted.get(agent) !== entry ? '' : entry.catalogText),
      })
      if (typeof offCatalog === 'function') disposers.push(offCatalog)
    } catch (error) {
      for (const dispose of disposers.reverse()) {
        try { dispose() } catch { /* 挂载失败时尽力回滚 */ }
      }
      throw new Error(`定制模式工具挂载失败：${error?.message || String(error)}`)
    } finally {
      attaching.delete(agent)
    }
    mounted.set(agent, entry)
    // 提前预热一次，让首个模型步之前 Provider 通常已有目录；preStep 仍会逐次刷新。
    refreshSkillCatalog(agent, entry)
    return true
  }

  function unmount(agent) {
    const hit = mounted.get(agent)
    if (!hit || attaching.has(agent)) return
    attaching.add(agent)
    try {
      // 先摘牌再释放：Disposer 会触发 tools/change，不能再被当成“仍在定制模式”。
      mounted.delete(agent)
      for (const dispose of hit.disposers.reverse()) {
        try { dispose() } catch { /* agent scope 可能已经先回收 */ }
      }
    } finally {
      attaching.delete(agent)
    }
  }

  /**
   * 新会话先用默认预设创建空白 Agent，用户在输入框切到「定制模式」时 DSH 调
   * `agentPresets.recompose()`，不会再次发出 agent/created。因此除了创建时，
   * 还要在工具表变化、预设选择事件和插件重载时按实时组合对账；从定制切回标准
   * 就卸下，不能把会话创建时的 header.agentPreset 当成当前模式。
   */
  function syncAgent(agent) {
    if (!agent || disposed) return
    if (isCustomAgent(agent)) attach(agent)
    else unmount(agent)
  }

  function syncLiveAgents() {
    for (const agent of liveAgents()) syncAgent(agent)
  }

  const offCreated = ctx.on('agent/created', ({ agent }) => { syncAgent(agent) })
  const offToolsChange = ctx.on('tools/change', () => { syncLiveAgents() })
  const offPresetSelected = ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
    const agent = liveAgents().find((item) => String(item.id) === String(sessionId))
    if (!agent) return
    // DSH 在重挂组合后才追加该事件；显式切到其他预设时直接卸下，不依赖会话头。
    if (agentPreset !== undefined && agentPreset !== CUSTOM_PRESET_ID) unmount(agent)
    else syncAgent(agent)
  })
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => { unmount(agent) })
  syncLiveAgents()

  return {
    attach, unmount, preStep, isCustomAgent, syncAgent, syncLiveAgents,
    toolsFor() { return createCustomModeTools(lab) },
    dispose() {
      disposed = true
      for (const agent of [...mounted.keys()]) unmount(agent)
      if (typeof offCreated === 'function') offCreated()
      if (typeof offToolsChange === 'function') offToolsChange()
      if (typeof offPresetSelected === 'function') offPresetSelected()
      if (typeof offDisposed === 'function') offDisposed()
    },
  }
}
