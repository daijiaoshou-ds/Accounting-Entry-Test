/**
 * 功能资产库：AI 起草、人工修订/确认、版本只增、确认版不被草稿覆盖、停用/恢复/删除与接口。
 *
 * 断言的是“可复用方法”的沉淀边界：资产生成 SKILL.md、lessons.md、presentation.json、
 * contracts.json；当次业务脚本、答案行号和命中结果不写进资产。只有人工确认版进入 brief。
 *
 * node _dev/tests/test_assets.mjs
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import {
  normalizeAssetContent, saveAsset as saveAssetRecord,
} from '../../dsh_plugin/journal-workbench/src/assets.js'
import { createLab } from '../../dsh_plugin/journal-workbench/src/lab.js'
import { registerRoutes } from '../../dsh_plugin/journal-workbench/src/http.js'

const REPO = process.cwd()
const PYTHON = join(REPO, '.venv', 'Scripts', 'python.exe')
const work = mkdtempSync(join(tmpdir(), 'assets-'))
const jobs = join(work, 'jobs')
const root = join(jobs, '.labs')
const failures = []
const check = (ok, message) => { if (!ok) failures.push(message) }
const expectThrow = async (fn, phrase, label) => {
  let message = ''
  try { await fn() } catch (error) { message = error.message }
  check(message.includes(phrase), `${label}：应报含「${phrase}」的错，实际 ${message || '没报错'}`)
}
const settings = {
  repoFor: async () => REPO,
  jobsFor: () => jobs,
  pythonFor: () => PYTHON,
  labCheckTimeoutMs: 30_000,
}
const lab = createLab({ settings })
const parse = (text) => JSON.parse(text)

const baseContent = () => ({
  purpose: '把两批逐笔记录按业务证据对应，确认覆盖并披露不能确认的差异。',
  applicability: '同方向、同金额候选可做起点，但对手/日期/用途冲突只能保留候选；不外推到未提供的期间。',
  materials: '原始银行流水、对应序时账；两者都需要可复算金额、日期、对手及业务标识。',
  workflow: '一、确认两批资料范围、方向和金额口径。\n二、生成候选。\n三、按对手、日期、退款链或批次证据消歧。\n四、输出覆盖、分组证据和待核实事项。',
  lessons: '- 贷方红字可能是实质流入，按业务含义判断。\n- 同额同向但对手不同不能硬认匹配，保留为待核实。\n- 同客同日同额只能确认到组时，结论必须止于组。',
  presentation: {
    tables: [
      {
        name: 'reconciliation_detail', label: '核对明细',
        description: '给业务看的结果表，只列选定字段，不摊开中间候选。',
        columns: [
          { key: 'source_serial', label: '流水号', type: 'text', note: '来自原流水' },
          { key: 'trade_date', label: '交易日', type: 'date', format: 'yyyy-mm-dd' },
          { key: 'amount', label: '金额', type: 'amount', format: '#,##0.00' },
          { key: 'voucher_no', label: '凭证号/匹配组', type: 'text' },
          { key: 'conclusion', label: '核对结论', type: 'text' },
          { key: 'difference_note', label: '差异说明', type: 'text' },
        ],
      },
      {
        name: 'exceptions', label: '待核实事项',
        columns: [{ key: 'issue', label: '事项', type: 'text' }, { key: 'evidence', label: '依据', type: 'text' }],
      },
    ],
  },
  checks: [
    { id: 'coverage_once', statement: '每条原始记录恰好被覆盖一次，或有明确未确认登记。' },
    { id: 'amount_conservation', statement: '按方向和分单位重算，已确认与未确认金额之和等于原件合计。' },
    { id: 'no_duplicate_use', statement: '同一序时账行不能同时支持两条互相冲突的确认结论。' },
  ],
})

const draft = (overrides = {}) => ({
  title: '流水逐笔入账核对',
  ...baseContent(),
  note: '从真实定制任务提炼的可迁移方法草稿。',
  ...overrides,
})

try {
  // ── 规格校验：只接方法资产字段，拒绝把当次业务脚本塞进资产 ──
  const normalized = normalizeAssetContent(baseContent())
  check(normalized.presentation.tables[1].name === 'exceptions'
    && normalized.presentation.tables[0].columns[2].type === 'amount'
    && normalized.checks.length === 3, '资产内容规范化结果不对')
  await expectThrow(() => normalizeAssetContent({ ...baseContent(), purpose: ' ' }), '功能目标', '空功能目标')
  await expectThrow(() => normalizeAssetContent({ ...baseContent(), presentation: { tables: [] } }), '至少定义一张', '空呈现表')
  await expectThrow(() => normalizeAssetContent({
    ...baseContent(),
    presentation: { tables: [{ name: 't', label: '表', columns: [{ key: 'x', label: 'X', type: 'html' }] }] },
  }), 'type 只能是', '非法列类型')
  await expectThrow(() => normalizeAssetContent({
    ...baseContent(), checks: [{ id: 'same', statement: 'a' }, { id: 'same', statement: 'b' }],
  }), '重复', '重复机械校验 id')
  await expectThrow(() => normalizeAssetContent({
    ...baseContent(), scripts: [{ name: 'reconcile.py', source: 'print(1)' }],
  }), '不固化业务脚本', '资产拒收业务脚本')

  // ── AI 草稿：创建资产版本；派生四类文件；实验只留资产链接 ──
  const labA = await lab.create(null, { name: '资产来源实验', goal: '验证从单次定制沉淀可复用方法。' })
  const first = await lab.saveAssetDraft(null, { ...draft(), lab: labA.id })
  const id = first.asset.id
  check(/^ast_[a-f0-9]{8}$/.test(id) && first.version.version === 1 && first.version.author === 'ai'
    && first.asset.status === 'draft' && first.asset.confirmed_version === null
    && first.asset.origin.lab_id === labA.id, `首次 AI 草稿返回值不对：${JSON.stringify(first.asset)}`)
  const dir = join(root, 'assets', id)
  const v1dir = join(dir, 'versions', 'v0001')
  for (const rel of ['manifest.json', 'SKILL.md', 'references/lessons.md', 'assets/presentation.json', 'checks/contracts.json']) {
    check(existsSync(join(v1dir, rel)), `v1 缺少派生文件 ${rel}`)
  }
  const skill1 = readFileSync(join(v1dir, 'SKILL.md'), 'utf8')
  check(skill1.includes('流水逐笔入账核对') && skill1.includes('确认两批资料范围')
    && skill1.includes('不固化在本资产中'), 'SKILL.md 未包含目标/流程/不固化脚本边界')
  check(readFileSync(join(v1dir, 'references/lessons.md'), 'utf8').includes('贷方红字可能是实质流入'), 'lessons.md 不对')
  const presentation1 = JSON.parse(readFileSync(join(v1dir, 'assets/presentation.json'), 'utf8'))
  check(presentation1.tables[0].columns[1].format === 'yyyy-mm-dd', 'presentation.json 呈现字段/格式不对')
  const contracts1 = JSON.parse(readFileSync(join(v1dir, 'checks/contracts.json'), 'utf8'))
  check(contracts1.checks.length === 3 && contracts1.checks[1].id === 'amount_conservation', 'contracts.json 机械校验不对')
  const v1Raw = readFileSync(join(v1dir, 'manifest.json'), 'utf8')
  const labView = await lab.view(null, labA.id)
  check(labView.asset_id === id && labView.asset?.id === id && labView.asset?.status === 'draft', '实验详情未关联功能资产草稿')
  const brief0 = await lab.brief(null, { lab: labA.id })
  check(brief0.asset_draft_format?.purpose && brief0.asset_draft_format.presentation.tables
    && brief0.method_assets.length === 0, 'brief 缺资产起草格式或把未确认草稿喂给模型')

  // ── AI 再次保存只增版本；旧快照字节不动；人工确认 v2 后才进入 brief ──
  const second = await lab.saveAssetDraft(null, {
    lab: labA.id, ...draft({ lessons: '- 同额不等于同一业务，冲突时保留候选。\n- 只在证据链闭环时逐笔确认。', note: '根据回执补充经验。' }),
  })
  check(second.asset.id === id && second.version.version === 2
    && readFileSync(join(v1dir, 'manifest.json'), 'utf8') === v1Raw, 'AI 再保存覆盖了旧版本或另起了资产')
  await lab.confirmAsset(null, { id, version: 2, note: '人工确认第二版。' })
  let view = await lab.getAsset(null, id)
  check(view.status === 'confirmed' && view.confirmed_version === 2 && view.confirmed_by === 'human'
    && view.selected.author === 'ai' && view.selected.content.lessons.includes('证据链闭环')
    && view.selected.current === true && view.selected.confirmed === true,
  `人工确认后资产状态不对，或选中版本漏标 current/confirmed：${JSON.stringify({
    status: view.status, confirmed: view.confirmed_version, selected: { current: view.selected.current, confirmed: view.selected.confirmed },
  })}`)
  const brief1 = await lab.brief(null, { lab: labA.id })
  check(brief1.method_assets.length === 1 && brief1.method_assets[0].id === id
    && brief1.method_assets[0].version === 2 && brief1.method_assets[0].presentation.tables[0].name === 'reconciliation_detail',
  '人工确认版本未进入后续 brief')

  // ── 已确认后再有 AI 新草稿：确认指针不动，brief 仍只拿确认旧版 ──
  const third = await lab.saveAssetDraft(null, { lab: labA.id, ...draft({ workflow: '新流程草稿：尚未人工确认。' }) })
  view = await lab.getAsset(null, id)
  check(third.version.version === 3 && view.status === 'reconfirm' && view.confirmed_version === 2
    && view.current_version === 3 && view.selected.content.workflow.includes('尚未人工确认')
    && view.selected.current === true && view.selected.confirmed === false,
  'AI 新草稿改动了人工已确认版本')
  const brief2 = await lab.brief(null, { lab: labA.id })
  check(brief2.method_assets[0].version === 2 && !brief2.method_assets[0].workflow.includes('尚未人工确认'),
    '未确认的新草稿进入了 brief')

  // ── 人工编辑形成 v4 草稿；确认 v4 后才切正式；旧版可读可恢复为新的草稿版本 ──
  const fourth = await lab.saveAssetHuman(null, {
    id, title: '流水与序时账逐笔核对', note: '人工修订呈现与经验。',
    content: {
      ...baseContent(),
      purpose: '人工修订后的功能目标：确认每笔流水是否被序时账记录并定位差异。',
      lessons: '- 人工确认的通用判断：方向先于金额，证据不足不硬配。',
    },
  })
  check(fourth.version.version === 4 && fourth.version.author === 'human'
    && fourth.asset.status === 'reconfirm' && fourth.asset.confirmed_version === 2,
  '人工修订应新增草稿版本而不是覆盖确认版')
  const brief3 = await lab.brief(null, { lab: labA.id })
  check(brief3.method_assets[0].version === 2 && brief3.method_assets[0].title === '流水逐笔入账核对', '确认新草稿前 brief 被替换')
  await lab.confirmAsset(null, { id, version: 4 })
  view = await lab.getAsset(null, id)
  check(view.status === 'confirmed' && view.confirmed_version === 4 && view.versions.length === 4
    && view.selected.version === 4 && view.selected.current === true && view.selected.confirmed === true,
  '确认 v4 后版本/状态不对，或最新确认版未标 confirmed')
  const brief4 = await lab.brief(null, { lab: labA.id })
  check(brief4.method_assets[0].version === 4 && brief4.method_assets[0].title === '流水与序时账逐笔核对', '确认 v4 后 brief 没切到新版本')
  const historical = await lab.getAsset(null, id, { version: 1 })
  check(historical.selected.version === 1 && historical.selected.content.purpose.includes('把两批逐笔记录')
    && historical.selected.current === false && historical.selected.confirmed === false
    && historical.versions.length === 4, '历史版本查看不对，或把未确认的旧版误标成当前/已确认')
  const restored = await lab.restoreAssetVersion(null, { id, version: 1, note: '人工回到 v1 的方法继续改。' })
  view = await lab.getAsset(null, id)
  check(restored.version.version === 5 && restored.version.author === 'human'
    && restored.version.content.purpose === baseContent().purpose
    && view.confirmed_version === 4 && view.current_version === 5 && view.status === 'reconfirm'
    && existsSync(join(dir, 'versions', 'v0004', 'manifest.json')),
  '恢复旧版应生成新草稿，不能改 confirmed_version 或抹掉旧版')
  await lab.confirmAsset(null, { id, version: 5 })
  check((await lab.getAsset(null, id)).status === 'confirmed', '确认恢复后的版本失败')

  // ── 停用：不进 brief、拒绝继续保存；恢复后确认状态保留 ──
  await lab.archiveAsset(null, { id, archived: true })
  view = await lab.getAsset(null, id)
  check(view.status === 'archived' && view.archived === true && (await lab.listAssetLibrary(null)).assets.length === 1,
  '停用后列表/状态不对')
  check((await lab.brief(null, { lab: labA.id })).method_assets.length === 0, '已停用资产仍进入 brief')
  await expectThrow(() => lab.saveAssetDraft(null, { lab: labA.id, ...draft() }), '停用', '已停用资产拒绝 AI 写入')
  await lab.archiveAsset(null, { id, archived: false })
  check((await lab.getAsset(null, id)).status === 'confirmed', '重新启用应保留人工确认状态')

  // ── 校验失败不增版本；其它实验不能借资产 id 改写；下载白名单 ──
  const beforeBad = (await lab.getAsset(null, id)).versions.length
  await expectThrow(() => lab.saveAssetHuman(null, { id, title: '', content: baseContent() }), '名称', '空资产名称')
  await expectThrow(() => lab.saveAssetHuman(null, { id, title: 'x', content: { ...baseContent(), presentation: { tables: [] } } }), '呈现规格', '非法呈现')
  check((await lab.getAsset(null, id)).versions.length === beforeBad, '校验失败仍新增了版本')
  const labB = await lab.create(null, { name: '另一实验', goal: '验证不能借写别的实验资产。' })
  await expectThrow(() => saveAssetRecord(root, {
    id, title: '越权覆盖', content: baseContent(), author: 'ai',
    source: { lab_id: labB.id, lab_name: labB.name },
  }), '另一个实验', '另一实验不能改写已有资产')
  const dl = await lab.downloadAsset(null, { id, version: 4, file: 'references/lessons.md' })
  check(readFileSync(dl.path, 'utf8').includes('人工确认的通用判断') && dl.filename.endsWith('-lessons.md'), '资产经验文件下载不对')
  await expectThrow(() => lab.downloadAsset(null, { id, version: 4, file: '../asset.json' }), '只能下载', '资产下载白名单')

  // ── HTTP：编辑端使用的列表/详情/新建/确认/停用/恢复/下载/删除接口 ──
  let routeConfig = null
  registerRoutes({ get: (name) => name === 'webServer'
    ? { register(config) { routeConfig = config; return () => {} } } : undefined }, {
    ops: {}, settings, env: null, tasks: {}, preview: null, intake: null, lab,
  })
  check(!!routeConfig?.handler, '功能资产路由未注册')
  const routeCall = async (route, { method = 'POST', body, query = '' } = {}) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0)
    const req = Readable.from(data.length && method !== 'GET' && method !== 'HEAD' ? [data] : [])
    req.method = method
    req.url = `/plugin/journal${route}${query}`
    req.headers = { host: '127.0.0.1' }
    let finish
    const done = new Promise((resolveDone) => { finish = resolveDone })
    const res = {
      status: 0, headers: {}, chunks: [],
      writeHead(status, headers) { this.status = status; this.headers = headers || {} },
      end(chunk) { if (chunk) this.chunks.push(Buffer.from(chunk)); finish() },
    }
    await routeConfig.handler(req, res)
    await done
    const buffer = Buffer.concat(res.chunks)
    let json = null
    try { json = JSON.parse(buffer.toString('utf8')) } catch { /* binary */ }
    return { status: res.status, data: json, headers: res.headers, buffer }
  }
  const created = await routeCall('/assets/save', {
    body: { title: '人工新建的可复用核对', note: 'HTTP新建', content: { ...baseContent(), purpose: '通过编辑端新建的功能资产。' } },
  })
  check(created.status === 200 && created.data.ok && created.data.asset.status === 'draft'
    && created.data.asset_view.selected.content.purpose.includes('通过编辑端新建'), 'POST /assets/save 新建失败')
  const newId = created.data.asset.id
  const listed = await routeCall('/assets/list', { method: 'GET' })
  check(listed.status === 200 && listed.data.assets.some((item) => item.id === newId), 'GET /assets/list 没列出资产')
  const got = await routeCall('/assets/view', { method: 'GET', query: `?id=${newId}&version=1` })
  check(got.status === 200 && got.data.asset.selected.version === 1 && got.data.asset.versions.length === 1, 'GET /assets/view 详情不对')
  const down = await routeCall('/assets/download', { method: 'GET', query: `?id=${newId}&version=1&file=SKILL.md` })
  check(down.status === 200 && down.buffer.toString('utf8').includes('通过编辑端新建的功能资产')
    && String(down.headers['content-type']).includes('text/markdown'), 'GET /assets/download 不对')
  const badDown = await routeCall('/assets/download', { method: 'GET', query: `?id=${newId}&file=../asset.json` })
  check(badDown.status === 400 && badDown.data.ok === false, '资产下载路径白名单未挡住 HTTP 越权')
  const confirmed = await routeCall('/assets/confirm', { body: { id: newId, version: 1, note: 'HTTP人工确认' } })
  check(confirmed.status === 200 && confirmed.data.asset.status === 'confirmed'
    && confirmed.data.asset_view.confirmed_version === 1, 'POST /assets/confirm 不对')
  const archived = await routeCall('/assets/archive', { body: { id: newId, archived: true } })
  check(archived.data.asset.status === 'archived', 'POST /assets/archive 停用不对')
  const reenabled = await routeCall('/assets/archive', { body: { id: newId, archived: false } })
  check(reenabled.data.asset.status === 'confirmed', 'POST /assets/archive 恢复不对')
  const restoredRoute = await routeCall('/assets/restore', { body: { id: newId, version: 1, note: 'HTTP恢复' } })
  check(restoredRoute.status === 200 && restoredRoute.data.version.version === 2
    && restoredRoute.data.asset.status === 'reconfirm', 'POST /assets/restore 不对')

  // ── 删除资产保留实验；源实验可继续存在，资产链接回到空 ──
  const removed = await routeCall('/assets/delete', { body: { id: newId } })
  check(removed.status === 200 && removed.data.removed === newId && !existsSync(join(root, 'assets', newId)), '删除功能资产失败')
  await lab.deleteAsset(null, id)
  check(!existsSync(dir) && (await lab.listAssetLibrary(null)).assets.length === 0
    && (await lab.view(null, labA.id)).id === labA.id && (await lab.view(null, labA.id)).asset === null,
  '删除资产误伤实验或列表残留')
} catch (error) {
  failures.push(`测试异常：${error?.stack || error}`)
} finally {
  try { rmSync(work, { recursive: true, force: true }) } catch { /* 临时目录留给系统清理 */ }
}

if (failures.length) {
  console.error(`❌ 功能资产库 ${failures.length} 项失败：`)
  for (const failure of failures) console.error(`   - ${failure}`)
  process.exit(1)
}
console.log('✅ 功能资产库：AI草稿/版本只增/人工确认/修订与恢复/停用删除、四类文件派生、仅确认版入 brief 与 HTTP 接口全通')
