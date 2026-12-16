/**
 * 预览闸门：结果表几千行时，页面只给前 300 行。
 *
 * 闸门在 Host 的 `view()`（`src/preview.js`）里，所有功能共用——页面按 total
 * 铺滚动条，total 等于全表就等于"整表都能滚"，等于把一张五千行的表铺给用户。
 *
 * 用法：node _dev/tests/test_preview_cap.mjs
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createPreview } from '../../dsh_plugin/journal-workbench/src/preview.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')

const fails = []
const check = (ok, message) => { if (!ok) fails.push(message) }

const dir = mkdtempSync(join(tmpdir(), 'preview_cap_'))
const settings = {
  repoFor: async () => ROOT,
  pythonFor: () => join(ROOT, '.venv', 'Scripts', 'python.exe'),
}
const previewOf = (path, name) => createPreview({
  ops: { resolveDownload: async () => ({ path, filename: name }) },
  settings,
})

// 1,000 行的表
const big = join(dir, 'big.csv')
const lines = ['凭证号,摘要,金额']
for (let index = 1; index <= 1000; index += 1) {
  lines.push(`记-${index},第 ${index} 笔,${index}`)
}
writeFileSync(big, lines.join('\n'), 'utf8')

const bigView = previewOf(big, 'big.csv')
const first = await bigView.sheetView(
  { job_id: 'demo', key: 'result', offset: 0, limit: 500 }, undefined)
check(first.total === 300, `预览 total 该是 300，实际 ${first.total}`)
check(first.rows.length === 300, `一页最多 300 行，实际 ${first.rows.length}`)
check(first.truncated === true, '截断了却没标 truncated（页脚就不会说"只预览前 300 行"）')

const beyond = await bigView.sheetView(
  { job_id: 'demo', key: 'result', offset: 900, limit: 500 }, undefined)
check(beyond.rows.length === 0, `第 900 行往后不该还有行，实际 ${beyond.rows.length}`)

const hits = await bigView.sheetView(
  { job_id: 'demo', key: 'result', q: '记-', offset: 0, limit: 500 }, undefined)
check(hits.total === 300, `命中多时也只给 300 行，实际 ${hits.total}`)
check(hits.hits === 1000, `命中数要按整表报（1,000），实际 ${hits.hits}`)
check(hits.rows.length === 300, `命中页也不该超过 300 行，实际 ${hits.rows.length}`)

// 小表不截断，页脚也不该出现"只含前 N 行"
const small = join(dir, 'small.csv')
writeFileSync(small, '凭证号,摘要\n记-1,甲\n记-2,乙\n', 'utf8')
const smallView = await previewOf(small, 'small.csv').sheetView(
  { job_id: 'demo2', key: 'result', offset: 0, limit: 500 }, undefined)
check(smallView.total === 2, `小表 total 该是 2，实际 ${smallView.total}`)
check(smallView.truncated === false, '小表被标成了截断')

rmSync(dir, { recursive: true, force: true })

console.log(fails.length
  ? `\n${fails.map((item) => `FAIL ${item}`).join('\n')}`
  : '✅ 预览闸门：只给前 300 行，命中数单独报')
process.exit(fails.length ? 1 : 0)
