/**
 * journal 工具按需加载的测试（对应 Excel Use 的 xl_load 模式）。
 *
 * 钉住的事：
 *   ① 只有 journal_load 常驻根工具表，14 个 journal_*（含实验区 3 个）不默认全量注册；
 *   ② 加载只注册进调用者自己的 agent scope，别的 agent 看不到、拿不到；
 *   ③ 分组正确：intake 三个上传工具、review 六个、workflow 八个、lab 三个实验工具；
 *   ④ 同 agent 重复调用/交叉分组不重复注册，缺的只补一次；all 最终十四个齐全；
 *   ⑤ agent 销毁可 forget、插件卸载可 disposeAll，之后还能重新加载；
 *   ⑥ 某个工具注册失败不拖垮其余，也不把它记成已加载（可重试）；
 *   ⑦ 非法分组/没有 agent 工具注册能力返回明确的失败文本；
 *   ⑧ 加载器自身的 schema 很小，真正的大头只在用到时才进上下文。
 *
 *     node _dev/tests/test_tool_loading.mjs
 */
import { createToolLoader, createTools } from '../../dsh_plugin/journal-workbench/src/tools.js'

const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }

const ALL_NAMES = [
  'journal_features', 'journal_inspect', 'journal_intake_brief', 'journal_intake_rescan',
  'journal_intake_submit', 'journal_start', 'journal_next', 'journal_todos',
  'journal_lessons', 'journal_submit', 'journal_report',
  'journal_lab_brief', 'journal_lab_acceptance', 'journal_lab_submit',
]
const INTAKE = ['journal_intake_brief', 'journal_intake_rescan', 'journal_intake_submit']
const LAB = ['journal_lab_brief', 'journal_lab_acceptance', 'journal_lab_submit']
const REVIEW = [
  'journal_next', 'journal_todos', 'journal_submit', 'journal_report',
  'journal_lessons', 'journal_features',
]
const WORKFLOW = [
  'journal_features', 'journal_inspect', 'journal_start', 'journal_next',
  'journal_todos', 'journal_submit', 'journal_report', 'journal_lessons',
]

// 任何工具执行都只回显自己调了 ops 的哪个方法，测试关注的是注册与路由，不是业务。
const ops = new Proxy({}, {
  get: (_target, key) => (..._args) => `${String(key)}:ok`,
})
const intake = {
  brief: async () => ({ ok: true, from: 'fake-intake' }),
  rescan: async (agent, args) => ({ ok: true, rescanned: true, overrides: args.overrides }),
  submit: async () => ({ ok: true }),
}

function makeAgent(label, { reject = new Set(), rejectMessage = 'boom' } = {}) {
  const registry = new Map()
  let registrations = 0
  const agent = {
    id: label,
    ctx: {
      tools: {
        register(def) {
          if (!def || typeof def.name !== 'string') throw new Error('register: 不是工具定义')
          if (reject.has(def.name)) throw new Error(rejectMessage)
          registrations += 1
          registry.set(def.name, def)
          return () => { registry.delete(def.name) }
        },
      },
    },
  }
  return {
    agent,
    registry,
    registrations: () => registrations,
  }
}

const wire = (tool) => JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters })

// ── ① / ⑧ 工具目录与大小 ──────────────────────────────────────────────────
const allTools = createTools(ops, intake)
check(allTools.length === 14 && ALL_NAMES.every((name) => allTools.some((t) => t.name === name)),
  `createTools 应产出全部 14 个实现，实际 ${allTools.map((t) => t.name)}`)
const allWireChars = allTools.reduce((sum, tool) => sum + wire(tool).length, 0)

const toolset = createToolLoader(ops, intake)
const { loader } = toolset
check(loader.name === 'journal_load', `常驻加载器应叫 journal_load，实际 ${loader.name}`)
const loaderSchema = loader.parameters
check(loaderSchema?.properties?.group?.enum?.join(',') === 'all,intake,review,workflow,lab',
  `group 枚举不对：${JSON.stringify(loaderSchema)}`)
check(!loaderSchema?.required?.includes('group'), 'group 应可省略（默认 all）')
const loaderWireChars = wire(loader).length
check(loaderWireChars < 950, `加载器自身 schema 应保持很小（现 ${loaderWireChars} 字）`)
check(allWireChars > loaderWireChars * 5,
  `全量工具 ${allWireChars} 字应远大于加载器 ${loaderWireChars} 字`)

// ── ② / ③ review 只进自己的 scope，B 看不见 ──────────────────────────────
const a = makeAgent('agent-a')
const b = makeAgent('agent-b')
let out = await loader.execute({ group: 'review' }, { agent: a.agent })
check(a.registry.size === REVIEW.length && REVIEW.every((name) => a.registry.has(name)),
  `review 应恰好加载六个复核工具，实际 ${[...a.registry.keys()]}`)
check(b.registry.size === 0, 'A 加载 review 后 B 的 scope 不该出现任何工具')
check(out.includes('已加载到当前会话') && out.includes('journal_submit')
  && !out.includes('journal_intake_brief') && !out.includes('journal_start'),
  `review 加载回执不对：${out}`)
check(out.length < 500, `加载回执应简短，不该重复工具说明（现 ${out.length} 字）`)
check(!a.registry.has('journal_load'), '加载器自身是根工具，不该重复注册进动态 scope')
const loadedFeatures = await a.registry.get('journal_features').execute({}, { agent: a.agent })
check(loadedFeatures === 'features:ok', `动态注册的工具应真的可执行，实际返回 ${loadedFeatures}`)

// ── ④ 同 agent 重复调用不重复注册 ───────────────────────────────────────
const callsAfterFirst = a.registrations()
out = await loader.execute({ group: 'review' }, { agent: a.agent })
check(a.registrations() === callsAfterFirst && a.registry.size === REVIEW.length,
  '同一 agent 重复加载 review 不该重复 register')
check(out.includes('此前已加载') && out.includes('journal_submit'),
  `重复加载回执没说已经加载过：${out}`)

// ── ② 另一个 agent 独立加载 intake，只拿上传三件套 ──────────────────────
out = await loader.execute({ group: 'intake' }, { agent: b.agent })
check(b.registry.size === 3 && INTAKE.every((name) => b.registry.has(name)),
  `B 加载 intake 应只有三个工具，实际 ${[...b.registry.keys()]}`)
check(a.registry.size === REVIEW.length && !a.registry.has('journal_intake_brief'),
  'B 加载 intake 不该把工具漏进 A 的 scope')
const briefText = await b.registry.get('journal_intake_brief').execute(
  { task: 't', batch: 'b' }, { agent: b.agent })
check(briefText === JSON.stringify({ ok: true, from: 'fake-intake' }),
  `journal_intake_brief 动态加载后执行结果不对：${briefText}`)
const rescanText = await b.registry.get('journal_intake_rescan').execute(
  { task: 't', batch: 'b', overrides: { 'x.xlsx!Sheet1': { header_row: 2 } } }, { agent: b.agent })
check(JSON.parse(rescanText).rescanned === true
  && JSON.parse(rescanText).overrides?.['x.xlsx!Sheet1']?.header_row === 2,
`journal_intake_rescan 动态加载后执行结果不对：${rescanText}`)

// ── ④ A 再加载 workflow：只补 inspect/start 两个缺的 ─────────────────────
const beforeWorkflow = a.registrations()
out = await loader.execute({ group: 'workflow' }, { agent: a.agent })
check(a.registrations() === beforeWorkflow + 2 && a.registry.size === WORKFLOW.length
  && WORKFLOW.every((name) => a.registry.has(name)),
  `A 从 review 扩到 workflow 应只补两个，实际注册数 ${a.registrations() - beforeWorkflow} / 总数 ${a.registry.size}`)
check(out.includes('已加载到当前会话：journal_inspect, journal_start')
  && out.includes('此前已加载'), `workflow 的补加载回执不对：${out}`)
check(a.registry.has('journal_intake_brief') === false, 'workflow 不该顺带加载上传工具')

// ── ④ all 补齐全部，之后幂等 ─────────────────────────────────────────────
out = await loader.execute({}, { agent: a.agent })
check(a.registry.size === ALL_NAMES.length && ALL_NAMES.every((name) => a.registry.has(name)),
  `A 加载 all 后应十四个齐全，实际 ${[...a.registry.keys()]}`)
check(a.registrations() === beforeWorkflow + 8,
  `A 加载 all 应只再补 intake 三个 + lab 三个，实际累计 ${a.registrations()}`)
const afterAll = a.registrations()
out = await loader.execute({ group: 'all' }, { agent: a.agent })
check(a.registrations() === afterAll && out.includes('此前已加载'),
  '全部加载后再调 all 应直接返回，不该重复注册')

// B 从 intake 扩到 all：补另外十一个（workflow 八个 + lab 三个）
const beforeBAll = b.registrations()
await loader.execute({ group: 'all' }, { agent: b.agent })
check(b.registrations() === beforeBAll + 11 && b.registry.size === ALL_NAMES.length,
  `B 从 intake 扩到 all 应补十一个，实际新增 ${b.registrations() - beforeBAll}`)

// ── ⑦ 非法分组 / 没有可注册工具的 agent ─────────────────────────────────
const badGroup = await loader.execute({ group: '__proto__' }, { agent: a.agent })
check(badGroup.startsWith('失败：') && badGroup.includes('未知分组'),
  `非法分组成员应明确失败，实际 ${badGroup}`)
const noAgent = await loader.execute({}, { agent: null })
check(noAgent.startsWith('失败：') && noAgent.includes('journal_load'), `没有 agent 时失败文本不对：${noAgent}`)
const noTools = await loader.execute({}, { agent: { id: 'no-tools', ctx: {} } })
check(noTools.startsWith('失败：') && noTools.includes('journal_load'), `没有工具服务时失败文本不对：${noTools}`)
check(a.registry.size === ALL_NAMES.length, '失败的加载调用不该改动已加载的工具')

// ── ⑤ forget / disposeAll / 重新加载 ─────────────────────────────────────
toolset.forget(a.agent)
check(a.registry.size === 0, 'forget(A) 应回收 A 的工具，不影响别人')
check(b.registry.size === ALL_NAMES.length, 'forget(A) 不该动 B 的工具')
out = await loader.execute({ group: 'review' }, { agent: a.agent })
check(a.registry.size === REVIEW.length && out.includes('已加载到当前会话'),
  `forget 后重新加载 review 应成功，实际 ${[...a.registry.keys()]} / ${out}`)
toolset.disposeAll()
check(a.registry.size === 0 && b.registry.size === 0, 'disposeAll 应回收所有 agent 的动态注册')
toolset.disposeAll()
toolset.forget(a.agent)

// ── ⑥ 单个工具注册失败：其余照常，不记成已加载，下次可补 ──────────────────
const flakyOpts = { reject: new Set(['journal_submit']) }
const flaky = makeAgent('flaky', flakyOpts)
const retry = createToolLoader(ops, intake)
out = await retry.loader.execute({ group: 'review' }, { agent: flaky.agent })
check(flaky.registry.size === REVIEW.length - 1 && !flaky.registry.has('journal_submit'),
  `单个工具注册失败时其余五个仍应加载，实际 ${[...flaky.registry.keys()]}`)
check(out.includes('已加载到当前会话') && out.includes('以下工具未能加载：journal_submit: boom'),
  `部分失败的回执应说清哪个没加载/原因，实际 ${out}`)
flakyOpts.reject.clear()
out = await retry.loader.execute({ group: 'review' }, { agent: flaky.agent })
check(flaky.registry.size === REVIEW.length && flaky.registry.has('journal_submit')
  && out.includes('已加载到当前会话：journal_submit') && out.includes('此前已加载'),
  `重试时应只补上次失败的 submit，实际 ${[...flaky.registry.keys()]} / ${out}`)

// 全部失败：明确报错而不是假装加载成功
const doomed = makeAgent('doomed', { reject: new Set(ALL_NAMES), rejectMessage: 'no-register' })
out = await retry.loader.execute({ group: 'intake' }, { agent: doomed.agent })
check(out.startsWith('失败：') && out.includes('未能加载任何工具') && doomed.registry.size === 0,
  `全部注册失败应返回失败文本，实际 ${out}`)
retry.disposeAll()

if (failures.length) {
  console.error(`✗ journal 工具按需加载 ${failures.length} 项不对：`)
  for (const item of failures) console.error(`  - ${item}`)
  process.exit(1)
}
console.log(`✅ journal 工具按需加载：常驻仅 journal_load（${loaderWireChars} 字，全量 ${allWireChars} 字）；`
  + 'intake=3 / review=6 / workflow=8 / lab=3 / all=14；agent 隔离、幂等、遗忘与回收、单点注册失败可重试')
