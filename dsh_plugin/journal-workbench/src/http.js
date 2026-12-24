import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** 页面用的一条 JSON 路由。前缀取长一点的固定串，撞不上 SPA 的 fallback。 */
const ROUTE = '/plugin/journal'

/** 上传上限：一份全年序时账也就 50~80MB，128MB 够用。 */
const MAX_UPLOAD = 128 * 1024 * 1024

/**
 * 上传批次的保质期。
 *
 * 正常路径是「传完 → 保存工作区」，`/tasks` 保存成功后按路径把批次删掉（见
 * `cleanupUpload`）；删工作区也会连 `<ws>/uploads/` 一起删。剩下一类没人负责：
 * 传了文件却没保存就关页面 / 换工作区 / 点「清空」——同一个工作区反复试几轮
 * 就会攒下几十份原件的副本（2026-12-14 实测：一个工作区 4 轮 × 21 份）。
 * 所以上传、清空、删除三处都主动收一遍，另外给个 24 小时的兜底。
 */
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000

const MIME = {
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.pdf': 'application/pdf',
  '.parquet': 'application/octet-stream',
}

/**
 * 工作台页面的数据接口。
 *
 * 为什么走 HTTP 而不是 Remote 服务：页面在浏览器里、Host 在 Node 里，两边同源，
 * 一个 `fetch('/plugin/journal/...')` 比引入一套 typert 远程调用简单得多，
 * 而且这些数据本来就是"随便刷都行"的只读视图。
 *
 * 为什么用 `handler` 而不是 `resource`：resource 路由只接 GET/HEAD（其它方法在
 * 匹配之前就被 405 挡掉），而这里有上传和提交两个 POST。所以自己接
 * `IncomingMessage`，再包成 Fetch 的 `Request` 交给同一套 `handle()`——
 * 中间那一层逻辑不用写两遍。
 *
 * 安全边界只有一条：**不信任浏览器传来的路径**。下载只认 `state.json` 里登记过的
 * 产物（`resolveDownload`），上传只写进当前工作区的 `<ws>/uploads/`。
 */
export function registerRoutes(ctx, { ops, settings, env, tasks, preview, intake, lab }) {
  const server = ctx.get('webServer')
  if (!server || typeof server.register !== 'function') return () => {}
  const deps = { ops, settings, env, tasks, preview, intake, lab }
  return server.register({
    kind: 'prefix',
    path: ROUTE,
    handler: async (req, res) => {
      const response = await fromNode(ctx, deps, req)
      await toNode(res, response)
    },
  })
}

/** Node 的 http 对象 → Fetch 的 Request（body 一次性读成 Buffer，上传最大 128MB）。 */
async function fromNode(ctx, deps, req) {
  try {
    const method = (req.method || 'GET').toUpperCase()
    const url = `http://${req.headers.host || '127.0.0.1'}${req.url}`
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readAll(req)
    const request = new Request(url, {
      method,
      headers: req.headers,
      body: body && body.length ? body : undefined,
    })
    return await handle(ctx, deps, request)
  } catch (error) {
    return json({ ok: false, error: error?.message || String(error) }, 400)
  }
}

function readAll(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function toNode(res, response) {
  const headers = {}
  response.headers.forEach((value, key) => {
    headers[key] = value
  })
  const body = Buffer.from(await response.arrayBuffer())
  headers['content-length'] = String(body.length)
  res.writeHead(response.status, headers)
  res.end(body)
}

async function handle(ctx, { ops, settings, env, tasks, preview, intake, lab }, request) {
  const url = new URL(request.url, 'http://dsh.local')
  const route = url.pathname.slice(ROUTE.length).replace(/\/+$/, '') || '/'
  const method = (request.method || 'GET').toUpperCase()

  try {
    const sid = url.searchParams.get('sid') || ''
    const agent = resolveAgent(ctx, sid)

    if (method === 'GET' && route === '/jobs') {
      const info = await ops.overview(agent)
      return json({ ok: true, repo: info.repo, jobs: info.jobs })
    }

    if (method === 'GET' && route === '/job') {
      return json({
        ok: true,
        job: await ops.jobView({
          job_id: param(url, 'id'), feature: param(url, 'feature'),
        }, agent),
      })
    }

    if (method === 'GET' && route === '/review') {
      const review = await ops.reviewView({
        job_id: param(url, 'id'),
        stage: url.searchParams.get('stage') || '',
        offset: url.searchParams.get('offset') || 0,
        limit: url.searchParams.get('limit') || 200,
        q: url.searchParams.get('q') || '',
      }, agent)
      return json({ ok: true, review })
    }

    if (method === 'GET' && route === '/features') {
      // kinds 是纯数据（不拉 torch）：页面靠它建"这批是什么"的选择器、
      // 配置页的必须/可选字段（字段门槛 = 所有功能声明的并集）
      const manifest = await ops.featuresRaw(agent)
      return json({ ok: true, features: manifest.features || [], kinds: manifest.kinds || [] })
    }

    // ── 任务（账 + 它名下的运行记录）──
    if (method === 'GET' && route === '/tasks') {
      return json({ ok: true, ...(await tasks.list(agent)) })
    }

    // ── 环境配置 ──
    if (method === 'GET' && route === '/env') {
      const fresh = url.searchParams.get('fresh') === '1'
      return json({ ok: true, env: await env.status(agent, { fresh }) })
    }

    if (method === 'GET' && route === '/env/inventory') {
      const fresh = url.searchParams.get('fresh') === '1'
      return json({ ok: true, inventory: await env.inventory(agent, { fresh }) })
    }

    if (method === 'GET' && route === '/env/task') {
      const id = param(url, 'id')
      // 不带 id＝问"现在有什么任务"：页面重新打开时用它接上还在装的那件
      const task = id ? env.task(id) : env.latest()
      if (id && !task) return json({ ok: false, error: '找不到这个安装任务' }, 404)
      return json({ ok: true, task })
    }

    // ── AI 上传批次（草稿只写 uploads/<batch>/.intake.json）──
    if (method === 'GET' && route === '/intake/state') {
      const state = await intake.state(agent, {
        task: param(url, 'task'), batch: param(url, 'batch'),
      })
      return json({ ok: true, state })
    }
    if (method === 'GET' && route === '/intake/pending') {
      const list = await intake.pending(agent, { task: param(url, 'task') })
      return json({ ok: true, pending: list })
    }

    // ── 实验区：独立于 task.json / 正式复核的通用 AI 任务 ──
    if (method === 'GET' && route === '/lab/list') {
      return json({ ok: true, ...(await lab.list(agent)) })
    }
    if (method === 'GET' && route === '/lab/view') {
      return json({ ok: true, lab: await lab.view(agent, param(url, 'id')) })
    }
    if (method === 'GET' && route === '/lab/library') {
      return json({ ok: true, ...(await lab.library(agent)) })
    }
    // ── 功能资产库：单次实验提炼出的可复用方法；AI 只写草稿，人编辑/确认/停用/删除 ──
    if (method === 'GET' && route === '/assets/list') {
      return json({ ok: true, ...(await lab.listAssetLibrary(agent)) })
    }
    if (method === 'GET' && route === '/assets/view') {
      return json({
        ok: true,
        asset: await lab.getAsset(agent, param(url, 'id'), { version: url.searchParams.get('version') || '' }),
      })
    }
    if (method === 'GET' && route === '/assets/download') {
      const hit = await lab.downloadAsset(agent, {
        id: param(url, 'id'), version: url.searchParams.get('version') || '',
        file: url.searchParams.get('file') || 'SKILL.md',
      })
      const data = readFileSync(hit.path)
      return new Response(data, {
        headers: {
          'content-type': hit.type || 'application/octet-stream',
          'content-length': String(data.length),
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(hit.filename)}`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      })
    }
    if (method === 'GET' && route === '/lab/download') {
      const kind = url.searchParams.get('kind') || 'render'
      const id = param(url, 'lab')
      const hit = kind === 'lesson-checker'
        ? await lab.fileRaw(agent, id, 'lesson-checker', { file: url.searchParams.get('file') || '' })
        : await lab.download(agent, { lab: id, submission: param(url, 'submission'), kind })
      const data = readFileSync(hit.path)
      return new Response(data, {
        headers: {
          'content-type': hit.type || 'application/octet-stream',
          'content-length': String(data.length),
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(hit.filename)}`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      })
    }

    if (method === 'GET' && route === '/download') {
      const hit = await ops.resolveDownload(
        { job_id: param(url, 'id'), key: param(url, 'key') },
        agent,
      )
      const data = readFileSync(hit.path)
      const headers = {
        'content-type': MIME[extname(hit.filename)] || 'application/octet-stream',
        'content-length': String(data.length),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      }
      // `inline=1`：给页面里的 iframe 用（HTML 报告要在页面里直接读）。
      // 其余情况一律 attachment——点下载就该落到磁盘，不是把浏览器变成预览器。
      if (url.searchParams.get('inline') !== '1') {
        headers['content-disposition'] =
          `attachment; filename*=UTF-8''${encodeURIComponent(hit.filename)}`
      }
      return new Response(data, { headers })
    }

    // ── 产物预览（只认 state 里登记过的产物，和下载同一条白名单）──
    if (method === 'GET' && route === '/preview') {
      const view = await preview.sheetView({
        job_id: param(url, 'id'),
        key: param(url, 'key'),
        sheet: url.searchParams.get('sheet') || '',
        offset: url.searchParams.get('offset') || 0,
        limit: url.searchParams.get('limit') || 300,
        q: url.searchParams.get('q') || '',
      }, agent)
      return json({ ok: true, preview: view })
    }

    // 上传的 body 是文件字节，不能当 JSON 解析：先分流再读体
    if (method === 'POST' && route === '/upload') {
      return json(await upload(request, settings, url, agent, intake))
    }
    if (method === 'POST' && route === '/lab/upload') {
      const raw = Buffer.from(await request.arrayBuffer())
      return json(await lab.addSource(agent, {
        lab: url.searchParams.get('lab'), name: url.searchParams.get('name'), data: raw,
      }))
    }

    if (method === 'POST') {
      const payload = await body(request)
      const who = resolveAgent(ctx, payload.sid || sid)

      if (route === '/inspect') {
        return json({ ok: true, inspect: await ops.inspectRaw(payload, who) })
      }
      // 加资料：先扫全部 Sheet / 按完整列名分组，再按组选类型、出映射。
      // 都不读整张表：scan 只看表头区，map 是列名的纯函数。
      if (route === '/scan') {
        return json({ ok: true, scan: await ops.scanRaw(payload, who) })
      }
      if (route === '/map') {
        return json({ ok: true, map: await ops.mapRaw(payload, who) })
      }
      if (route === '/rescan') {
        const file = payload.file || (Array.isArray(payload.files) ? payload.files[0] : '')
        const name = payload.name || String(file || '').split(/[\\/]/).pop()
        const overrides = (payload.overrides && typeof payload.overrides === 'object')
          ? { ...payload.overrides } : {}
        if (file && payload.sheet !== undefined && payload.header_row !== undefined) {
          const entry = { header_row: Number(payload.header_row) }
          if (payload.header_rows && Number(payload.header_rows) > 1) {
            entry.header_rows = Number(payload.header_rows)
          }
          overrides[`${name}!${payload.sheet}`] = entry
        }
        return json({ ok: true, scan: await ops.scanRaw({
          files: file ? [{ path: file, name }] : payload.files,
          overrides,
        }, who) })
      }
      if (route === '/start') {
        const value = await ops.startRaw(payload, who)
        // 从工作区起跑时 inputPaths 是工作区 files/，不是 uploads/；
        // 这里调一次只是兼容老请求里带的临时路径。
        for (const path of inputPaths(payload)) {
          await cleanupUpload(path, settings, who)
        }
        return json({ ok: true, job_id: value.job_id, input: value.input })
      }
      if (route === '/decide') {
        const { value, jobId } = await ops.submitRaw(payload, who)
        return json({ ok: true, receipt: value, job_id: jobId })
      }
      if (route === '/resume') {
        return json({ ok: true, ...(await ops.resume(payload, who)) })
      }
      if (route === '/stop') {
        return json({ ok: true, aborted: await ops.stop(payload, who) })
      }
      if (route === '/wake') {
        return json(await ops.wake(payload, who))
      }
      if (route === '/env/start') {
        return json({ ok: true, task: await env.start(who, payload) })
      }
      if (route === '/env/remove') {
        return json({ ok: true, task: await env.remove(who, payload) })
      }
      if (route === '/env/cancel') {
        return json({ ok: true, cancelled: env.cancel(payload.id) })
      }
      if (route === '/tasks') {
        // save 已经把原件复制进工作区 files/ 了，uploads/ 下的临时文件
        // 从这里起就没用了。清理失败不影响保存结果。
        const task = await tasks.save(who, payload)
        for (const path of inputPaths(payload)) {
          await cleanupUpload(path, settings, who)
        }
        return json({ ok: true, task })
      }
      if (route === '/tasks/config') {
        // 改已加入资料的字段配置（只改已有的 kind/mapping；失败回滚，不写半改）
        return json({ ok: true, task: await tasks.configure(who, payload) })
      }
      if (route === '/intake/open') {
        return json({ ok: true, ...(await intake.open(who, payload)) })
      }
      if (route === '/intake/scan') {
        return json({ ok: true, state: await intake.scan(who, payload) })
      }
      if (route === '/intake/ask') {
        return json({ ok: true, ...(await intake.ask(who, payload)) })
      }
      if (route === '/intake/cancel') {
        return json({ ok: true, ...(await intake.cancel(who, payload)) })
      }
      if (route === '/lab/create') return json({ ok: true, lab: await lab.create(who, payload) })
      if (route === '/lab/delete') return json(await lab.remove(who, payload.lab || payload.id))
      if (route === '/lab/promote') return json(await lab.promote(who, payload))
      if (route === '/lab/lesson-delete') return json(await lab.deleteLesson(who, payload.lesson || payload.id))
      if (route === '/assets/save') {
        const saved = await lab.saveAssetHuman(who, payload)
        return json({ ok: true, ...saved, asset_view: await lab.getAsset(who, saved.asset.id) })
      }
      if (route === '/assets/confirm') {
        const saved = await lab.confirmAsset(who, payload)
        return json({ ok: true, ...saved, asset_view: await lab.getAsset(who, saved.asset.id) })
      }
      if (route === '/assets/archive') return json(await lab.archiveAsset(who, payload))
      if (route === '/assets/restore') {
        const saved = await lab.restoreAssetVersion(who, payload)
        return json({ ok: true, ...saved, asset_view: await lab.getAsset(who, saved.asset.id) })
      }
      if (route === '/assets/delete') return json(await lab.deleteAsset(who, payload.id))
      if (route === '/tasks/delete') {
        return json({ ok: true, removed: await tasks.remove(who, payload.id) })
      }
      if (route === '/uploads/clear') {
        return json({ ok: true, removed: await clearUploads(settings, who, payload.id) })
      }
      if (route === '/tasks/trash/purge') {
        return json({ ok: true, purged: await tasks.purgeTrash(who) })
      }
      if (route === '/tasks/prepare') {
        return json({ ok: true, task: await tasks.prepare(who, payload.id) })
      }
      if (route === '/tasks/subjects') {
        return json({ ok: true,
          task: await tasks.mapSubjects(who, payload.id, payload.pairs) })
      }
    }

    return json({ ok: false, error: `未知接口 ${method} ${route}` }, 404)
  } catch (error) {
    return json({ ok: false, error: error?.message || String(error) }, 400)
  }
}

async function upload(request, settings, url, agent, intake) {
  const raw = basename(param(url, 'name') || 'upload.xlsx')
  const taskId = String(param(url, 'task') || '').trim()
  if (!/^task_[a-z0-9_]+$/.test(taskId)) {
    throw new Error('上传前先建工作区：缺少 task=task_…')
  }
  const data = Buffer.from(await request.arrayBuffer())
  if (!data.length) throw new Error('文件是空的')
  if (data.length > MAX_UPLOAD) throw new Error('文件超过 128MB，改用"本机路径"建任务')

  const repo = await settings.repoFor(agent)
  const workspace = join(settings.jobsFor(repo), '.tasks', taskId)
  if (!existsSync(join(workspace, 'task.json'))) {
    throw new Error(`工作区 ${taskId} 不存在`)
  }
  // 这一步之前试过又放弃的批次，先扫掉再落新文件
  sweepUploads(workspace)

  // AI 上传批次：写进 `<ws>/uploads/<batch>/`（带草稿的目录），不走时间戳目录
  const batch = String(url.searchParams.get('batch') || '').trim()
  if (batch) {
    return intake.saveUpload(workspace, batch, raw, data)
  }

  // 每份上传一个子目录，**文件名保持原样**：保存工作区时按原名复制进 files/，
  // 导出产物也叫 `<原名>_业务分类.xlsx`。这里不能加时间戳前缀，否则下载到的
  // 会是 `1794478443002_序时账1_业务分类.xlsx`。
  const dir = join(workspace, 'uploads', String(Date.now()))
  mkdirSync(dir, { recursive: true })
  const name = raw.replace(/[\\/:*?"<>|]/g, '_')
  const target = join(dir, name)
  writeFileSync(target, data)
  return { ok: true, path: target, name, bytes: data.length }
}

/**
 * 清掉 `<ws>/uploads/` 下过期的批次（超时没人保存的）。
 *
 * 只按 mtime 判断，不读内容：目录名是上传时刻的 `Date.now()`，mtime 就是最后
 * 一次写它的时间。整批删，不删到单个文件——一个批次目录就是一次上传动作。
 */
export function sweepUploads(workspace, ttl = UPLOAD_TTL_MS) {
  const root = join(String(workspace || ''), 'uploads')
  if (!workspace || !existsSync(root)) return 0
  let removed = 0
  const now = Date.now()
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = join(root, entry.name)
      try {
        if (now - statSync(dir).mtimeMs < ttl) continue
        rmSync(dir, { recursive: true, force: true })
        removed += 1
      } catch {
        // 正在写 / 刚被删：下一轮再说
      }
    }
    if (readdirSync(root).length === 0) rmSync(root, { recursive: true, force: true })
  } catch {
    // uploads/ 不存在或不给读，没什么可扫的
  }
  return removed
}

/**
 * 清掉某个工作区**手动上传**留下的临时目录（页面点「清空」/ 放弃这次加资料）。
 *
 * 不能整目录删：`b_*` 是 AI 上传批次（带 `.intake.json`），另一个入口可能正在
 * 等 AI 配置；清空手动上传不该把那些批次一起抹掉。
 */
export async function clearUploads(settings, agent, taskId) {
  const id = String(taskId || '').trim()
  if (!/^task_[a-z0-9_]+$/.test(id)) throw new Error('工作区 id 不合法')
  const repo = await settings.repoFor(agent)
  const dir = join(settings.jobsFor(repo), '.tasks', id, 'uploads')
  if (!existsSync(dir)) return 0
  let count = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory() && /^b_/.test(entry.name)) continue
    rmSync(join(dir, entry.name), { recursive: true, force: true })
    count += 1
  }
  try {
    if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true })
  } catch { /* 已删 */ }
  return count
}

/** 上传落在 `<ws>/uploads/`；保存成功或起跑后把整个上传批次删掉。 */
export async function cleanupUpload(file, settings, agent) {
  const path = String(file || '')
  if (!path) return
  try {
    const repo = await settings.repoFor(agent)
    const root = join(settings.jobsFor(repo), '.tasks')
    const norm = path.replace(/\\/g, '/')
    if (!norm.startsWith(root.replace(/\\/g, '/') + '/')) return
    if (!/\/uploads\/[^/]+\/[^/]+$/.test(norm)) return
    const batch = dirname(path)
    rmSync(batch, { recursive: true, force: true })
    const parent = dirname(batch)
    try {
      if (readdirSync(parent).length === 0) rmSync(parent, { recursive: true, force: true })
    } catch { /* 目录已经不在 */ }
  } catch {
    // 已经被删/没用过，忽略
  }
}

/** 一个请求里出现的全部上传路径（老形态 file + files[] + v8 的 groups[].sheets[].file）。 */
export function inputPaths(payload) {
  const paths = []
  if (payload?.file) paths.push(payload.file)
  for (const item of Array.isArray(payload?.files) ? payload.files : []) {
    if (item?.file) paths.push(item.file)
  }
  // v8 保存/起跑：只有 groups，文件的落地路径在 group.sheets[].file 里。
  // 少了这一段，保存成功后临时上传就永远留在 <ws>/uploads/ 下（2026-12-14 的漏）。
  for (const group of Array.isArray(payload?.groups) ? payload.groups : []) {
    for (const sheet of Array.isArray(group?.sheets) ? group.sheets : []) {
      if (sheet?.file) paths.push(sheet.file)
    }
  }
  // 新模型：资料清单，一份资料可以有多个文件
  for (const dataset of Array.isArray(payload?.datasets) ? payload.datasets : []) {
    for (const item of Array.isArray(dataset?.files) ? dataset.files : []) {
      if (item?.file) paths.push(item.file)
    }
  }
  // 资料接入 v8：组里的每一张表都指向一个上传原件
  for (const group of Array.isArray(payload?.groups) ? payload.groups : []) {
    for (const sheet of Array.isArray(group?.sheets) ? group.sheets : []) {
      if (sheet?.file) paths.push(sheet.file)
    }
  }
  // 起跑时页面把资料摊成 inputs（kind 就是角色）
  for (const item of Array.isArray(payload?.inputs) ? payload.inputs : []) {
    if (item?.file) paths.push(item.file)
  }
  return paths
}

function resolveAgent(ctx, sessionId) {
  if (!sessionId) return undefined
  try {
    return ctx.get('agents')?.get?.(sessionId)
  } catch {
    return undefined
  }
}

async function body(request) {
  const text = await request.text()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('请求体不是合法 JSON')
  }
}

function param(url, key) {
  return url.searchParams.get(key) || ''
}

function extname(file) {
  const hit = /\.[A-Za-z0-9]+$/.exec(String(file || ''))
  return hit ? hit[0].toLowerCase() : ''
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}
