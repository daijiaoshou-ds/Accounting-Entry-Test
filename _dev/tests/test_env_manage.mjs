/**
 * 环境管理：盘点已安装组件与占用、按依赖删除、卸载后状态与阻断都能跟上。
 *
 * 在临时 LOCALAPPDATA 里造一套"已装好"的 npm 形态环境：
 *   engine（项目根）+ python（托管解释器）+ venv（含依赖）+ 模型文件
 * 用注入的 probe / layout / commandRunner 代替真 Python、真 pip（不碰本机环境），
 * 真删临时目录里的文件。钉住：
 *   ① 清单：五项组件状态、真实占用（不重复计）、可删除/被依赖阻断；
 *   ② 只删插件托管位置：开发版项目 .venv、外部模型目录只展示不能删；
 *   ③ 依赖顺序：venv 在不能删 Python；模型依赖在不能删基础依赖；
 *   ④ 删除执行：模型目录清空并保留空目录；nn/base 真正走 pip uninstall 且状态刷新；
 *      venv / Python 目录被移除；其他内容不受影响；
 *   ⑤ 同一时间只允许一个安装/清理任务，运行中再次删除会被拒；
 *   ⑥ 删除完成后可按新状态重新安装（status 变缺、latest/target 正确）；
 *   ⑦ 旧版 npm 留下的 BGE 基座缓存：非必装第六步、不影响 ready；作为可选「旧版缓存」
 *      出现在托管清单里可清理；开发版仓库缓存同样只读不可删。
 *
 *     node _dev/tests/test_env_manage.mjs
 */
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'jw-env-manage-'))
process.env.LOCALAPPDATA = scratch

const {
  makeSettings, engineHome, managedPythonRoot, venvHome, managedPython,
} = await import('../../dsh_plugin/journal-workbench/src/settings.js')
const { createEnv } = await import('../../dsh_plugin/journal-workbench/src/env.js')

const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }
const near = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()
const BASE = ['pandas', 'numpy', 'pyarrow', 'python-calamine', 'openpyxl']
const NN = ['torch', 'transformers', 'safetensors', 'modelscope']

function put(file, bytes) {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, Buffer.alloc(bytes, 1))
}

function dirBytes(root) {
  let total = 0
  for (const name of readdirSync(root)) {
    const full = join(root, name)
    const st = statSync(full)
    total += st.isDirectory() ? dirBytes(full) : st.size
  }
  return total
}

async function waitTask(env, id, tries = 300) {
  for (let i = 0; i < tries; i += 1) {
    const task = env.task(id)
    if (!task || task.status !== 'running') return task
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10))
  }
  throw new Error(`任务 ${id} 超时未结束`)
}

async function rejectOf(fn, part) {
  try {
    await fn()
    return ''
  } catch (error) {
    return String(error?.message || error)
  }
}

try {
  // ── 环境布置 ───────────────────────────────────────────────────────────
  const repo = engineHome()
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(repo, 'journal.py'), '# fake engine\n', 'utf8')

  const pyRoot = managedPythonRoot()
  put(join(pyRoot, 'python.exe'), 2048)
  put(join(pyRoot, 'python313.dll'), 1024)

  const venv = venvHome()
  put(join(venv, 'Scripts', 'python.exe'), 128)
  writeFileSync(join(venv, 'pyvenv.cfg'), 'home = x\nversion = 3.13.5\n', 'utf8')
  put(join(venv, 'Lib', 'site-packages', 'torch', 'big.bin'), 4096)
  put(join(venv, 'Lib', 'site-packages', 'pandas', 'small.bin'), 512)

  const modelDir = join(repo, 'core', 'nn', '_storage')
  put(join(modelDir, 'fine_tuned', 'model.safetensors'), 8192)
  put(join(modelDir, 'finance_classifier.pt'), 2048)
  put(join(modelDir, 'subject_to_index.json'), 100)
  put(join(modelDir, 'index_to_bucket.json'), 100)

  const state = {
    packages: Object.fromEntries([...BASE, ...NN].map((name) => [name, '1.0'])),
    hold: null,
  }
  const commands = []
  const commandRunner = async (task, python, args) => {
    commands.push({ python, args: [...args] })
    if (state.hold) {
      const gate = state.hold
      state.hold = null
      await gate
    }
    const names = args.slice(4)
    for (const name of names) {
      if (name in state.packages) state.packages[name] = null
    }
    task.log.push(`$ fake pip ${names.join(' ')}`)
  }
  const probeImpl = async () => {
    if (!existsSync(join(pyRoot, 'python.exe')) && !existsSync(join(venv, 'Scripts', 'python.exe'))) {
      return { ok: false, missing: true, error: '找不到可用的测试解释器' }
    }
    return {
      ok: true, python: '3.13.5', torch_cuda: '',
      packages: { ...state.packages },
    }
  }
  const layoutImpl = async () => ({ modelDir })
  const settings = makeSettings({ get: () => undefined }, { repoRoot: repo })
  const env = createEnv({ settings, probeImpl, layoutImpl, commandRunner })

  // ① 清单与占用 ────────────────────────────────────────────────────────
  const inv = await env.inventory(null, { fresh: true })
  const byId = Object.fromEntries(inv.components.map((item) => [item.id, item]))
  check(inv.components.length === 5 && inv.components.every((item, i) =>
    item.id === ['python', 'venv', 'base', 'nn', 'model'][i]),
  `组件顺序/数量不对：${inv.components.map((item) => item.id)}`)
  check(!('_current' in inv) && inv.components.every((item) => !('installedNames' in item)),
    'inventory 暴露了内部字段')
  check(byId.python.installed && byId.python.ready && byId.python.managed && !byId.python.deletable
    && byId.python.blockedReason.includes('先删除虚拟环境'),
  `Python 应已装、托管，但被 venv 挡住删除：${JSON.stringify(byId.python)}`)
  check(byId.venv.installed && byId.venv.ready && byId.venv.managed && byId.venv.deletable,
    `venv 应可删除：${JSON.stringify(byId.venv)}`)
  check(byId.base.installed && byId.base.ready && byId.base.managed && !byId.base.deletable
    && byId.base.blockedReason.includes('先删除模型依赖'),
  `基础依赖应被模型依赖挡住删除：${JSON.stringify(byId.base)}`)
  check(byId.nn.installed && byId.nn.ready && byId.nn.managed && byId.nn.deletable,
    `模型依赖应可删除：${JSON.stringify(byId.nn)}`)
  check(byId.model.installed && byId.model.ready && byId.model.managed && byId.model.deletable,
    `模型文件应可删除：${JSON.stringify(byId.model)}`)
  const expectPythonBytes = dirBytes(pyRoot)
  const expectVenvBytes = dirBytes(venv)
  const expectModelBytes = dirBytes(modelDir)
  check(byId.python.bytes === expectPythonBytes && byId.venv.bytes === expectVenvBytes
    && byId.model.bytes === expectModelBytes && byId.base.bytes === null && byId.nn.bytes === null,
  `组件占用不对：${JSON.stringify({ p: byId.python.bytes, v: byId.venv.bytes, m: byId.model.bytes })}`)
  check(inv.totalBytes === expectPythonBytes + expectVenvBytes + expectModelBytes,
    `总占用应只算真实目录、不能把依赖包重复计入：${inv.totalBytes} vs ${expectPythonBytes + expectVenvBytes + expectModelBytes}`)
  check(near(byId.venv.path, venv) && near(byId.model.path, modelDir),
    '清单里的安装位置不对')

  // ② 只删托管位置 / 阻断项 ─────────────────────────────────────────────
  const badTarget = await rejectOf(() => env.remove(null, { target: 'bogus' }), '')
  check(badTarget.includes('不认识的环境组件'), `未知组件没明确拒绝：${badTarget}`)
  const blockedPython = await rejectOf(() => env.remove(null, { target: 'python' }), '')
  check(blockedPython.includes('先删除虚拟环境'), `venv 在时删 Python 没被拒：${blockedPython}`)
  const blockedBase = await rejectOf(() => env.remove(null, { target: 'base' }), '')
  check(blockedBase.includes('先删除模型依赖'), `nn 在时删基础依赖没被拒：${blockedBase}`)
  check(existsSync(pyRoot) && existsSync(venv) && existsSync(modelDir), '被拒的删除不该动任何文件')

  // ③/④ 删除模型依赖：同一个时刻只准一个任务 ──────────────────────────
  let release
  state.hold = new Promise((resolvePromise) => { release = resolvePromise })
  const removingNn = await env.remove(null, { target: 'nn' })
  check(removingNn.action === 'remove:nn' && removingNn.target === 'nn' && removingNn.status === 'running',
    `remove 应立刻返回运行中的任务：${JSON.stringify(removingNn)}`)
  check(removingNn.label.includes('模型依赖') && removingNn.label.includes('MB') === false,
    `任务标题不对：${removingNn.label}`)
  const busyError = await rejectOf(() => env.remove(null, { target: 'model' }), '')
  check(busyError.includes('已有安装或清理任务'), `运行中并发删除没被拒：${busyError}`)
  check(env.cancel(removingNn.id) === false && env.task(removingNn.id).status === 'running'
    && removingNn.cancellable === false,
  '没有子进程可终止的删除任务不应假装可中止/已中止')
  check(env.latest()?.id === removingNn.id, 'latest() 没接到正在清理的任务')
  release()
  const nnDone = await waitTask(env, removingNn.id)
  check(nnDone?.status === 'done' && nnDone.target === 'nn'
    && nnDone.log.some((line) => line.includes('已卸载模型依赖'))
    && nnDone.log.some((line) => line.includes('已清理')),
  `nn 删除任务没成功收尾：${JSON.stringify(nnDone)}`)
  check(commands.length === 1 && commands[0].args.join(' ') === '-m pip uninstall -y torch transformers safetensors modelscope',
    `nn 卸载命令不对：${JSON.stringify(commands[0])}`)
  check(near(commands[0].python, join(venv, 'Scripts', 'python.exe')),
    `卸载应跑在 venv 自己的解释器上：${commands[0].python}`)
  check(existsSync(join(venv, 'Scripts', 'python.exe')) && existsSync(modelDir), '删 nn 不该顺手删 venv 或模型文件')

  const afterNn = await env.inventory(null)
  const nnRow = afterNn.components.find((item) => item.id === 'nn')
  const baseRow = afterNn.components.find((item) => item.id === 'base')
  check(!nnRow.installed && !nnRow.ready && nnRow.managed && !nnRow.deletable,
    `卸载后 nn 应未装且不可删：${JSON.stringify(nnRow)}`)
  check(baseRow.deletable && !baseRow.blockedReason, `nn 清掉后基础依赖应可删除：${JSON.stringify(baseRow)}`)

  // ④ 再删基础依赖：pip 只卸这五个分发名 ────────────────────────────────
  const removingBase = await env.remove(null, { target: 'base' })
  const baseDone = await waitTask(env, removingBase.id)
  check(baseDone.status === 'done' && commands.length === 2
    && commands[1].args.join(' ') === '-m pip uninstall -y pandas numpy pyarrow python-calamine openpyxl',
  `基础依赖卸载命令不对：${JSON.stringify(commands[1])}`)
  const afterBase = await env.inventory(null)
  check(!afterBase.components.find((item) => item.id === 'base').installed,
    '基础依赖卸载后清单仍显示已安装')

  // ④ 删模型：清空并重建空目录，不能把 engine 别的文件/依赖碰掉 ─────────
  const removingModel = await env.remove(null, { target: 'model' })
  const modelDone = await waitTask(env, removingModel.id)
  check(modelDone.status === 'done' && existsSync(modelDir) && readdirSync(modelDir).length === 0,
    `模型目录应清空且保留空目录：${JSON.stringify({ status: modelDone.status, exists: existsSync(modelDir) })}`)
  check(existsSync(join(repo, 'journal.py')) && existsSync(join(venv, 'Scripts', 'python.exe'))
    && existsSync(join(pyRoot, 'python.exe')), '删模型不该动引擎、venv 或 Python')
  const afterModel = await env.inventory(null)
  const modelRow = afterModel.components.find((item) => item.id === 'model')
  check(!modelRow.installed && !modelRow.ready && modelRow.managed && !modelRow.deletable
    && modelRow.bytes === 0 && modelRow.ready === false,
  `删完模型应未安装、可重新下载：${JSON.stringify(modelRow)}`)
  check(afterModel.totalBytes === expectPythonBytes + expectVenvBytes,
    `删模型后总占用没减掉：${afterModel.totalBytes}`)
  check(modelRow.installBlockedReason.includes('模型依赖')
    && afterModel.components.find((item) => item.id === 'nn').installBlockedReason.includes('基础依赖'),
  `nn/base 被删后装模型应提示先装模型依赖，nn 应先要求基础依赖：${JSON.stringify(modelRow)}`)
  const noNnForModel = await rejectOf(() => env.start(null, { action: 'model', mode: 'cpu', mirror: 'aliyun' }), '')
  check(noNnForModel.includes('先安装模型依赖'), `缺 nn 时单独装模型没被拒：${noNnForModel}`)

  // ④ 删 venv：会连同包目录一起移走；Python 的阻断解除 ──────────────────
  const beforeVenv = await env.inventory(null)
  check(beforeVenv.components.find((item) => item.id === 'python').blockedReason.includes('先删除虚拟环境'),
    'venv 还没删时 Python 应继续被阻断')
  const removingVenv = await env.remove(null, { target: 'venv' })
  const venvDone = await waitTask(env, removingVenv.id)
  check(venvDone.status === 'done' && !existsSync(venv), 'venv 目录应被彻底删除')
  const afterVenv = await env.inventory(null, { fresh: true })
  const pyAfterVenv = afterVenv.components.find((item) => item.id === 'python')
  check(pyAfterVenv.installed && pyAfterVenv.deletable && !pyAfterVenv.blockedReason,
    `删 venv 后托管 Python 应可删除：${JSON.stringify(pyAfterVenv)}`)
  check(afterVenv.totalBytes === expectPythonBytes, `删 venv 后占用只剩 Python：${afterVenv.totalBytes}`)
  for (const id of ['base', 'nn']) {
    const row = afterVenv.components.find((item) => item.id === id)
    check(!row.ready && row.installBlockedReason.includes('虚拟环境'),
      `删 venv 后 ${id} 的安装应先要求虚拟环境：${JSON.stringify(row)}`)
  }
  check(afterVenv.components.find((item) => item.id === 'model').installBlockedReason.includes('模型依赖'),
    '删 venv 后模型文件的安装应先要求模型依赖')
  const noVenvForBase = await rejectOf(() => env.start(null, { action: 'base', mode: 'cpu', mirror: 'aliyun' }), '')
  check(noVenvForBase.includes('先创建或修复虚拟环境'), `没有 venv 时单独装基础依赖没被拒：${noVenvForBase}`)

  // ④ 最后删插件下载的 Python ────────────────────────────────────────────
  const removingPython = await env.remove(null, { target: 'python' })
  const pythonDone = await waitTask(env, removingPython.id)
  check(pythonDone.status === 'done' && !existsSync(pyRoot) && !managedPython(),
    `Python 目录应被删除：${JSON.stringify(pythonDone)}`)
  const afterPython = await env.inventory(null, { fresh: true })
  const pyGone = afterPython.components.find((item) => item.id === 'python')
  check(!pyGone.installed && !pyGone.ready && !pyGone.managed && !pyGone.deletable,
    `删完 Python 应显示未安装：${JSON.stringify(pyGone)}`)
  check(afterPython.totalBytes === 0, `都删完后占用应为 0：${afterPython.totalBytes}`)
  const again = await rejectOf(() => env.remove(null, { target: 'python' }), '')
  check(again.includes('没有已安装的'), `已经删掉的组件再次删除应被拒：${again}`)
  const noPythonForVenv = await rejectOf(() => env.start(null, { action: 'venv', mode: 'cpu', mirror: 'aliyun' }), '')
  check(noPythonForVenv.includes('先安装或修复 Python'), `没有 Python 时创建 venv 没被拒：${noPythonForVenv}`)
  check(existsSync(join(repo, 'journal.py')), '环境清理永远不能删 engine/journal.py')

  // ② 非插件托管环境：只展示，不能删 ────────────────────────────────────
  const project = join(scratch, 'project')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'journal.py'), '# dev repo\n', 'utf8')
  const devVenv = join(project, '.venv')
  put(join(devVenv, 'Scripts', 'python.exe'), 64)
  writeFileSync(join(devVenv, 'pyvenv.cfg'), 'home = y\n', 'utf8')
  const devModel = join(project, 'core', 'nn', '_storage')
  put(join(devModel, 'finance_classifier.pt'), 64)
  put(join(devModel, 'fine_tuned', 'model.safetensors'), 64)
  put(join(devModel, 'subject_to_index.json'), 8)
  put(join(devModel, 'index_to_bucket.json'), 8)
  const devCache = join(project, 'core', 'nn', 'models')
  put(join(devCache, 'models', 'BAAI--bge-large-zh-v1.5', 'snapshots', 'master', 'config.json'), 32)
  put(join(devCache, 'models', 'BAAI--bge-large-zh-v1.5', 'snapshots', 'master', 'model.safetensors'), 2048)
  const devSettings = makeSettings({ get: () => undefined }, { repoRoot: project })
  const devEnv = createEnv({
    settings: devSettings,
    probeImpl: async () => ({
      ok: true, python: '3.13.5', torch_cuda: '',
      packages: Object.fromEntries([...BASE, ...NN].map((name) => [name, '1.0'])),
    }),
    layoutImpl: async () => ({ modelDir: devModel, modelCache: devCache }),
    commandRunner: async () => { throw new Error('非托管环境不该执行 pip uninstall') },
  })
  const devInv = await devEnv.inventory(null, { fresh: true })
  const devById = Object.fromEntries(devInv.components.map((item) => [item.id, item]))
  check(devById.venv.installed && devById.venv.managed === false && devById.venv.deletable === false
    && devById.venv.bytes === null,
  `开发版项目 .venv 不该被标成可删：${JSON.stringify(devById.venv)}`)
  check(devById.base.managed === false && devById.nn.managed === false
    && devById.model.managed === false && devById.model.deletable === false
    && devById.python.managed === false && devById.python.ready && !devById.python.installed,
  `外部解释器/依赖/模型不该可删：${JSON.stringify({ p: devById.python, b: devById.base, m: devById.model })}`)
  check(devInv.totalBytes === 0, `外部环境不该计入插件托管占用：${devInv.totalBytes}`)
  check(devById.bge?.legacy === true && devById.bge.installed && !devById.bge.ready
    && devById.bge.managed === false && devById.bge.deletable === false
    && devById.bge.bytes === dirBytes(devCache) && near(devById.bge.path, devCache)
    && devById.bge.detail.includes('BGE'),
  `开发版旧版 BGE 缓存应只展示、不计入托管：${JSON.stringify(devById.bge)}`)
  for (const target of ['venv', 'base', 'nn', 'model', 'bge']) {
    const denied = await rejectOf(() => devEnv.remove(null, { target }), '')
    check(denied.includes('不是插件托管'), `外部组件 ${target} 删除没被拒：${denied}`)
  }
  check(existsSync(devVenv) && existsSync(devModel) && existsSync(devCache),
    '被拒后项目 .venv / 模型文件 / BGE 缓存都不该动')

  // ⑦ 旧版 npm 用户：plugin 托管的 BGE 基座缓存应作为可选「旧版缓存」出现，
  //    不算第六步门槛，不阻挡 ready，可清理且释放占用，current model/others保留。
  const legacyHome = join(scratch, 'legacy-home')
  mkdirSync(legacyHome, { recursive: true })
  process.env.LOCALAPPDATA = legacyHome
  const legacyRepo = engineHome()
  mkdirSync(legacyRepo, { recursive: true })
  writeFileSync(join(legacyRepo, 'journal.py'), '# old npm engine\n', 'utf8')
  const legacyVenv = venvHome()
  put(join(legacyVenv, 'Scripts', 'python.exe'), 96)
  writeFileSync(join(legacyVenv, 'pyvenv.cfg'), 'home = old\n', 'utf8')
  const legacyModel = join(legacyRepo, 'core', 'nn', '_storage')
  put(join(legacyModel, 'fine_tuned', 'model.safetensors'), 4096)
  put(join(legacyModel, 'finance_classifier.pt'), 1024)
  put(join(legacyModel, 'subject_to_index.json'), 64)
  put(join(legacyModel, 'index_to_bucket.json'), 64)
  const legacyCache = join(legacyRepo, 'core', 'nn', 'models')
  put(join(legacyCache, 'models', 'BAAI--bge-large-zh-v1.5', 'snapshots', 'master', 'config.json'), 128)
  put(join(legacyCache, 'models', 'BAAI--bge-large-zh-v1.5', 'snapshots', 'master', 'model.safetensors'), 8192)
  put(join(legacyCache, '.lock', 'owner.pid'), 8)
  const legacySettings = makeSettings({ get: () => undefined }, { repoRoot: legacyRepo })
  const legacyEnv = createEnv({
    settings: legacySettings,
    probeImpl: async () => ({
      ok: true, python: '3.13.5', torch_cuda: '',
      packages: Object.fromEntries([...BASE, ...NN].map((name) => [name, '1.0'])),
    }),
    layoutImpl: async () => ({ modelDir: legacyModel, modelCache: legacyCache }),
    commandRunner: async () => { throw new Error('删除旧版 BGE 缓存不该执行 pip') },
  })
  const legacyStatus = await legacyEnv.status(null, { fresh: true })
  check(legacyStatus.ready.model === true && legacyStatus.steps.length === 5
    && !legacyStatus.steps.some((step) => step.id === 'bge') && legacyStatus.blockers.length === 0,
  `旧版 BGE 残留不该变成第六步门槛或让环境报错：${JSON.stringify({ ready: legacyStatus.ready, steps: legacyStatus.steps.map((s) => s.id), blockers: legacyStatus.blockers })}`)
  const legacyInv = await legacyEnv.inventory(null, { fresh: true })
  const legacyIds = legacyInv.components.map((item) => item.id)
  const legacyBge = legacyInv.components.find((item) => item.id === 'bge')
  const legacyCacheBytes = dirBytes(legacyCache)
  check(legacyIds.join(',') === 'python,venv,base,nn,model,bge',
    `旧用户的第六项应排在五步之后：${legacyIds.join(',')}`)
  check(legacyBge?.legacy === true && legacyBge.installed === true && legacyBge.ready === false
    && legacyBge.managed === true && legacyBge.deletable === true
    && legacyBge.bytes === legacyCacheBytes && near(legacyBge.path, legacyCache)
    && legacyBge.blockedReason === '' && legacyBge.installBlockedReason === '',
  `旧版 BGE 行字段不对：${JSON.stringify(legacyBge)}`)
  const legacyVenvBytes = dirBytes(legacyVenv)
  const legacyModelBytes = dirBytes(legacyModel)
  check(legacyInv.totalBytes === legacyVenvBytes + legacyModelBytes + legacyCacheBytes,
    `旧版 BGE 应计入托管占用（不和 model 重复）：${legacyInv.totalBytes}`)

  const removingBge = await legacyEnv.remove(null, { target: 'bge' })
  check(removingBge.action === 'remove:bge' && removingBge.target === 'bge'
    && removingBge.label.includes('旧版基座模型') && removingBge.label.includes('MB'),
  `remove bge 任务不对：${JSON.stringify(removingBge)}`)
  const bgeDone = await waitTask(legacyEnv, removingBge.id)
  check(bgeDone.status === 'done' && bgeDone.log.some((line) => line.includes('旧版基座模型（BGE）已清理')),
    `清理旧版 BGE 失败：${JSON.stringify(bgeDone)}`)
  check(!existsSync(legacyCache), '旧版 BGE 缓存目录应被删除')
  check(existsSync(legacyVenv) && existsSync(legacyModel)
    && existsSync(join(legacyModel, 'fine_tuned', 'model.safetensors')),
  '删旧版 BGE 缓存不该动 venv 或当前模型交付物')
  const afterBge = await legacyEnv.inventory(null, { fresh: true })
  check(!afterBge.components.some((item) => item.id === 'bge')
    && afterBge.components.length === 5
    && afterBge.totalBytes === legacyVenvBytes + legacyModelBytes,
  `删完旧版 BGE 后行应消失、占用只减它自己：${JSON.stringify({ ids: afterBge.components.map((item) => item.id), total: afterBge.totalBytes })}`)
  const bgeAgain = await rejectOf(() => legacyEnv.remove(null, { target: 'bge' }), '')
  check(bgeAgain.includes('没有已安装的'), `没有旧版缓存时再次删应被拒：${bgeAgain}`)
} finally {
  try { rmSync(scratch, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响断言 */ }
}

if (failures.length) {
  console.error(`✗ 环境管理 ${failures.length} 项不对：`)
  for (const item of failures) console.error(`  - ${item}`)
  process.exit(1)
}
console.log('✅ 环境管理：五项清单/旧版 BGE 缓存兼容/真实占用/托管边界/依赖阻断/单任务锁/pip 卸载与目录清理 全通过')
