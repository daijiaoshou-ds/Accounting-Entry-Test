// -*- coding: utf-8 -*-
/**
 * 临时上传的生命周期：传进来的原件副本不能一直躺在 `<ws>/uploads/` 下。
 *
 * 钉四件事：
 *   1. 删工作区 = 连 `uploads/` 一起删（它是工作区目录的一部分，不是别处的缓存）；
 *   2. 保存工作区时，`groups[].sheets[].file` 里的上传路径要能被认出来并清掉
 *      —— v8 的保存只传 groups，漏读这一段就是 2026-12-14 那个「4 轮 × 21 份」的漏；
 *   3. 清空 / 放弃向导 → `clearUploads` 整目录删；
 *   4. 关页面这种没人通知的，`sweepUploads` 按 24 小时兜底，别删掉刚传上来的。
 *
 *     node _dev/tests/test_upload_cleanup.mjs
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createTasks } from '../../dsh_plugin/journal-workbench/src/tasks.js'
import {
  cleanupUpload, clearUploads, inputPaths, sweepUploads,
} from '../../dsh_plugin/journal-workbench/src/http.js'

const work = mkdtempSync(join(tmpdir(), 'upload-cleanup-'))
const jobs = join(work, 'jobs')
const settings = {
  repoFor: async () => work,
  pythonFor: () => 'python',
  jobsFor: () => jobs,
  timeoutMs: 30_000,
  reviewLimit: 20,
}
const tasks = createTasks({ settings })
const agent = { sid: 'test' }

const failures = []
let passed = 0
const check = (ok, message) => {
  if (ok) passed += 1
  else failures.push(message)
}

const HOUR = 60 * 60 * 1000
let seq = 0

/** 造一个工作区目录（等价于页面先建空工作区）。 */
function makeWorkspace() {
  seq += 1
  const id = `task_test_${seq}`
  const dir = join(jobs, '.tasks', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'task.json'), JSON.stringify({
    id, name: `测试 ${seq}`, created_at: new Date().toISOString(),
    files: [], sheets: [], groups: [], prepared: {},
  }, null, 2), 'utf8')
  return { id, dir }
}

/** 造一个上传批次（等价于 http 的 upload：`<ws>/uploads/<Date.now()>/<原名>`）。 */
function makeUpload(dir, name, ageMs = 0) {
  const batch = join(dir, 'uploads', String(Date.now() + seq++))
  mkdirSync(batch, { recursive: true })
  const file = join(batch, name)
  writeFileSync(file, 'fake-xlsx', 'utf8')
  if (ageMs) {
    const t = new Date(Date.now() - ageMs)
    utimesSync(batch, t, t)
  }
  return { batch, file }
}

// ---- 1. 删工作区：uploads 跟着走 -----------------------------------------
{
  const { id, dir } = makeWorkspace()
  const a = makeUpload(dir, '序时账12月.xlsx')
  const b = makeUpload(dir, '流水12月.xlsx')
  check(existsSync(a.file) && existsSync(b.file), '前置：两批上传已落盘')

  const result = await tasks.remove(agent, id)
  check(result.ok === true, '删工作区返回 ok')
  check(!existsSync(dir), '删工作区后工作区目录不存在')
  check(!existsSync(join(jobs, '.tasks', id, 'uploads')), '删工作区后 uploads 目录不存在')
}

// ---- 2. 保存工作区：groups 里的上传路径要能认出来并清掉 -------------------
{
  const { dir } = makeWorkspace()
  const a = makeUpload(dir, '序时账12月.xlsx')
  const b = makeUpload(dir, '流水12月.xlsx')

  const paths = inputPaths({
    groups: [{ kind: 'ledger', sheets: [{ file: a.file, name: 'Sheet1' }] }],
  })
  check(paths.includes(a.file), 'inputPaths 认出了 groups[].sheets[].file')

  await cleanupUpload(a.file, settings, agent)
  check(!existsSync(a.batch), '保存后：被保存的那一批删掉了')
  check(existsSync(b.file), '保存后：这次没保存的那一批还在（下一轮再说）')

  // 安全边界：不在 uploads/ 下的路径不碰
  const inside = join(dir, 'files', '序时账12月.xlsx')
  mkdirSync(join(dir, 'files'), { recursive: true })
  writeFileSync(inside, 'kept', 'utf8')
  await cleanupUpload(inside, settings, agent)
  check(existsSync(inside), 'cleanupUpload 不碰 files/ 下的正式副本')

  // 非上传路径（比如本机路径）也不碰
  const outside = join(work, 'somewhere.xlsx')
  writeFileSync(outside, 'x', 'utf8')
  await cleanupUpload(outside, settings, agent)
  check(existsSync(outside), 'cleanupUpload 不碰工作区外的路径')
}

// ---- 3. 清空 / 放弃向导：整目录删 ----------------------------------------
{
  const { id, dir } = makeWorkspace()
  makeUpload(dir, 'a.xlsx')
  makeUpload(dir, 'b.xlsx')
  const removed = await clearUploads(settings, agent, id)
  check(removed === 2, `clearUploads 报出被清掉的批次数（实际 ${removed}）`)
  check(!existsSync(join(dir, 'uploads')), '清空后 uploads 目录不存在')
  check(existsSync(join(dir, 'task.json')), '清空上传不动工作区本体')

  let threw = ''
  try { await clearUploads(settings, agent, '../etc') } catch (error) { threw = error.message }
  check(!!threw, 'clearUploads 拒绝非法 id')
}

// ---- 4. 超时兜底：过期的扫掉，刚传的留下 ---------------------------------
{
  const { dir } = makeWorkspace()
  const old = makeUpload(dir, 'old.xlsx', 25 * HOUR)
  const fresh = makeUpload(dir, 'fresh.xlsx', HOUR)

  const removed = sweepUploads(dir)
  check(removed === 1, `sweepUploads 只扫掉过期批次（实际 ${removed}）`)
  check(!existsSync(old.batch), '24 小时前的批次被扫掉')
  check(existsSync(fresh.file), '1 小时前的批次留着（用户可能正在选字段）')

  // 全部清掉后，空的 uploads/ 也要收走，别留空壳
  utimesSync(fresh.batch, new Date(Date.now() - 25 * HOUR), new Date(Date.now() - 25 * HOUR))
  sweepUploads(dir)
  check(!existsSync(join(dir, 'uploads')), '空 uploads 目录被收走')
  check(readdirSync(dir).includes('task.json'), '扫上传不动工作区本体')
}

// ---- 5. 空工作区不报错 ---------------------------------------------------
{
  const { dir } = makeWorkspace()
  check(sweepUploads(dir) === 0, '没有 uploads/ 时 sweepUploads 返回 0')
  check(sweepUploads(join(dir, 'not-exist')) === 0, '路径不存在时 sweepUploads 返回 0')
}

try { rmSync(work, { recursive: true, force: true }) } catch { /* Windows 偶发占用 */ }

if (failures.length) {
  console.error(`\n❌ 失败 ${failures.length} 项（通过 ${passed} 项）`)
  for (const message of failures) console.error(`   - ${message}`)
  process.exit(1)
}
console.log(`✅ 上传清理：${passed} 项全过（删工作区 / 保存 / 清空 / 超时兜底）`)
