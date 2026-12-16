/**
 * 打开工作台不等功能清单的测试：`/features` 的内存缓存 + 本地缓存 + 指纹失效。
 *
 * 用假仓库 / 假 `journal.py` 数真正启动了几次 Python，钉四件事：
 *   ① 同一进程里并发要两次清单，只拉一次 Python；
 *   ② 第二次直接命中内存，不再启动 Python；
 *   ③ 新建 ops（相当于 DSH 重启，内存清空）能命中本地缓存，仍不启动 Python；
 *   ④ 改功能源码或分类资产（清单可能跟着变）→ 指纹失效，重新生成并更新缓存。
 *
 *     node _dev/tests/test_open_fast.mjs
 */
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = process.cwd()
const PY = join(ROOT, '.venv', 'Scripts', 'python.exe')
if (!existsSync(PY)) {
  console.error(`找不到 ${PY}：请在项目根用项目 .venv 跑这个测试`)
  process.exit(1)
}

const scratch = mkdtempSync(join(tmpdir(), 'jw-open-fast-'))
// dataHome() 每次调用时读 LOCALAPPDATA：把清单缓存关进临时目录，不碰本机真实缓存
process.env.LOCALAPPDATA = scratch
const { makeSettings } = await import('../../dsh_plugin/journal-workbench/src/settings.js')
const { createOps } = await import('../../dsh_plugin/journal-workbench/src/ops.js')

const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }
const callsOf = (repo) => {
  const file = join(repo, 'calls.log')
  if (!existsSync(file)) return 0
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length
}

function makeRepo(name) {
  const repo = join(scratch, 'repos', name)
  mkdirSync(join(repo, 'features'), { recursive: true })
  mkdirSync(join(repo, 'core', 'classify', 'assets'), { recursive: true })
  writeFileSync(join(repo, 'features', 'declarations.py'), 'DEMO = True\n', 'utf8')
  writeFileSync(join(repo, 'core', 'classify', 'assets', 'tax.json'), '{"buckets": []}\n', 'utf8')
  writeFileSync(join(repo, 'journal.py'), [
    'import json, pathlib, sys, time',
    'root = pathlib.Path(__file__).resolve().parent',
    "with (root / 'calls.log').open('a', encoding='utf-8') as f:",
    "    f.write('x\\n')",
    'time.sleep(0.12)',
    "payload = {'ok': True, 'features': [{'id': 'demo', 'name': '演示功能', 'stages': []}],",
    "           'kinds': [{'id': 'ledger', 'label': '序时账'}]}",
    "print('RESULT ' + json.dumps(payload, ensure_ascii=False))",
    '',
  ].join('\n'), 'utf8')
  return repo
}

function makeOps(repo) {
  const settings = makeSettings(
    { get: () => undefined, effect: () => {} },
    { repoRoot: repo, python: PY },
  )
  return createOps(settings, { isRunning: () => false }, null, {})
}

// ── ① 并发合并 + ② 内存命中 ─────────────────────────────────────────────
const repo = makeRepo('demo')
const ops1 = makeOps(repo)
const [first, second] = await Promise.all([ops1.featuresRaw(), ops1.featuresRaw()])
check(callsOf(repo) === 1, `并发两次 featuresRaw 应只启动一次 Python，实际 ${callsOf(repo)} 次`)
check(first?.features?.[0]?.name === '演示功能' && Array.isArray(first?.kinds),
  'featuresRaw 返回的功能清单形状不对')
check(second?.features?.length === 1, '并发的第二个调用没拿到同一份清单')
await ops1.featuresRaw()
check(callsOf(repo) === 1, '同进程第二次取清单不该再启动 Python')

// ── ③ 新实例（模拟 DSH 重启）命中本地缓存 ──────────────────────────────
const cacheDir = join(scratch, 'dsh-auditor', 'cache', 'features')
check(existsSync(cacheDir) && readdirSync(cacheDir).length === 1,
  `首次成功后应落一份本地缓存（${cacheDir}）`)
const ops2 = makeOps(repo)
const afterRestart = await ops2.featuresRaw()
check(callsOf(repo) === 1, '新实例应命中本地缓存，不该再启动 Python')
check(afterRestart?.features?.[0]?.id === 'demo', '本地缓存读回来的清单不对')

// ── ④ 源码 / 资产变了指纹失效 ───────────────────────────────────────────
writeFileSync(join(repo, 'features', 'declarations.py'), 'DEMO = True\n# changed\n', 'utf8')
await ops2.featuresRaw()
check(callsOf(repo) === 2, '改了 features 源码后应重新生成清单')
await makeOps(repo).featuresRaw()
check(callsOf(repo) === 2, '重新生成后本地缓存应已更新，新实例不该重跑')

writeFileSync(join(repo, 'core', 'classify', 'assets', 'tax.json'),
  '{"buckets": ["changed"]}\n', 'utf8')
await ops2.featuresRaw()
check(callsOf(repo) === 3, '改了分类资产后应重新生成清单')

// ── 缓存文件坏了自动退回现算 ───────────────────────────────────────────
const cacheFile = join(cacheDir, readdirSync(cacheDir)[0])
writeFileSync(cacheFile, '{broken', 'utf8')
const recovered = await makeOps(repo).featuresRaw()
check(callsOf(repo) === 4, '缓存文件坏了应退回启动 Python 现算')
check(recovered?.features?.[0]?.id === 'demo', '坏缓存恢复后应拿到正确清单')
check(existsSync(cacheFile) && JSON.parse(readFileSync(cacheFile, 'utf8')).v === 1,
  '恢复后应重写好本地缓存')

// ── 失败不落缓存：下一次还能重试 ────────────────────────────────────────
const badRepo = join(scratch, 'repos', 'bad')
mkdirSync(join(badRepo, 'features'), { recursive: true })
writeFileSync(join(badRepo, 'journal.py'), 'print("boom", file=__import__("sys").stderr)\n', 'utf8')
const badOps = makeOps(badRepo)
let failed = false
try { await badOps.featuresRaw() } catch { failed = true }
check(failed, '假 journal.py 失败时应把错误抛出来')
let retried = false
try { await badOps.featuresRaw() } catch { retried = true }
check(retried, '失败不该被缓存成空清单，下一次仍应真正重试')

try { rmSync(scratch, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结果 */ }

if (failures.length) {
  console.error(`✗ 功能清单缓存 ${failures.length} 项不对：`)
  for (const item of failures) console.error(`  - ${item}`)
  process.exit(1)
}
console.log('✅ 功能清单缓存：并发合并 / 内存命中 / 重启命中 / 源码与资产失效 / 坏缓存恢复 / 失败可重试')
