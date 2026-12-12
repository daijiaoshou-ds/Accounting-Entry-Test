import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** 页面用的一条 JSON 路由。前缀取长一点的固定串，撞不上 SPA 的 fallback。 */
const ROUTE = '/plugin/journal'

/** 上传上限：一份全年序时账也就 50~80MB，128MB 够用。 */
const MAX_UPLOAD = 128 * 1024 * 1024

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
export function registerRoutes(ctx, { ops, settings, env, tasks, preview }) {
  const server = ctx.get('webServer')
  if (!server || typeof server.register !== 'function') return () => {}
  const deps = { ops, settings, env, tasks, preview }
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

async function handle(ctx, { ops, settings, env, tasks, preview }, request) {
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
      return json({ ok: true, job: await ops.jobView({ job_id: param(url, 'id') }, agent) })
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

    if (method === 'GET' && route === '/env/task') {
      const id = param(url, 'id')
      // 不带 id＝问"现在有什么任务"：页面重新打开时用它接上还在装的那件
      const task = id ? env.task(id) : env.latest()
      if (id && !task) return json({ ok: false, error: '找不到这个安装任务' }, 404)
      return json({ ok: true, task })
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
      return json(await upload(request, settings, url, agent))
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
      if (route === '/tasks/delete') {
        return json({ ok: true, removed: await tasks.remove(who, payload.id) })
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

async function upload(request, settings, url, agent) {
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

/** 上传落在 `<ws>/uploads/`；保存成功或起跑后把整个上传批次删掉。 */
async function cleanupUpload(file, settings, agent) {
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

/** 一个请求里出现的全部上传路径（老形态 file + 新形态 files[]）。 */
function inputPaths(payload) {
  const paths = []
  if (payload?.file) paths.push(payload.file)
  for (const item of Array.isArray(payload?.files) ? payload.files : []) {
    if (item?.file) paths.push(item.file)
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
