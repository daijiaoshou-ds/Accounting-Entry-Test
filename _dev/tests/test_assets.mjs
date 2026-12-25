/**
 * 实验区方法资产：不需要审批，AI/人保存即生效；按功能框归组；版本只增；停用/删除与接口。
 *
 * 断言的是“可复用方法”的沉淀边界：资产生成带元数据层的 SKILL.md、lessons.md、
 * presentation.json、contracts.json；当次业务脚本不写进资产。未停用资产的当前版本
 * 自动进入后续 brief，其 SKILL.md 元数据（name/version/description）按功能框进入
 * 定制上下文目录；功能框内可以有多份相关资产；旧资产无需迁移文件即可派生元数据。
 *
 * node _dev/tests/test_assets.mjs
 */
import {
  existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import {
  SKILL_DESCRIPTION_MAX, activeSkillGroups, normalizeAssetContent, renderSkillCatalog,
  saveAsset as saveAssetRecord, skillMetadata,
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

function readFrontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!match) return null
  const data = { keys: [] }
  for (const line of match[1].split('\n')) {
    const hit = /^([a-z_]+): (.+)$/.exec(line)
    if (!hit) return null
    data.keys.push(hit[1])
    data[hit[1]] = hit[1] === 'version' ? Number(hit[2]) : JSON.parse(hit[2])
  }
  return data
}

const baseContent = () => ({
  purpose: '把两批逐笔记录按业务证据对应，确认覆盖并披露不能确认的差异。',
  applicability: '同方向、同金额候选可做起点，但对手/日期/用途冲突只能保留候选；不外推到未提供的期间。',
  materials: '原始银行流水、对应序时账；两者都需要可复算金额、日期、对手及业务标识。',
  workflow: '一、确认两批资料范围、方向和金额口径。\n二、生成候选。\n三、按对手、日期、退款链或批次证据消歧。\n四、输出覆盖、分组证据和待核实事项。',
  lessons: '- 贷方红字可能是实质流入，按业务含义判断。\n- 同额同向但对手不同不能硬认匹配，保留为待核实。',
  presentation: {
    tables: [
      {
        name: 'reconciliation_detail', label: '核对明细',
        description: '给业务看的结果表，只列选定字段，不摊开中间候选。',
        columns: [
          { key: 'source_serial', label: '流水号', type: 'text', note: '来自原流水' },
          { key: 'trade_date', label: '交易日', type: 'date', format: 'yyyy-mm-dd' },
          { key: 'amount', label: '金额', type: 'amount', format: '#,##0.00' },
          { key: 'conclusion', label: '核对结论', type: 'text' },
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
  ],
})
const method = (overrides = {}) => ({ title: '流水逐笔入账核对', ...baseContent(), ...overrides })

try {
  // ── ① 只收可迁移方法字段，仍拒绝业务脚本 ──
  const normalized = normalizeAssetContent(baseContent())
  check(normalized.presentation.tables[1].name === 'exceptions'
    && normalized.presentation.tables[0].columns[2].type === 'amount'
    && normalized.checks.length === 2, '资产内容规范化结果不对')
  await expectThrow(() => normalizeAssetContent({ ...baseContent(), purpose: ' ' }), '功能目标', '空功能目标')
  await expectThrow(() => normalizeAssetContent({ ...baseContent(), presentation: { tables: [] } }), '至少定义一张', '空呈现表')
  await expectThrow(() => normalizeAssetContent({ ...baseContent(), scripts: [{ name: 'reconcile.py' }] }),
    '不固化业务脚本', '资产拒收业务脚本')

  // ── ② AI 保存自动生效；无需任何人工确认就进入 brief；新功能框立即出现 ──
  const labA = await lab.create(null, { name: '银行核对 A', goal: '验证自动生效和功能归类。' })
  const first = await lab.saveAssetDraft(null, { ...method({ function_name: '银行流水匹配', note: '从真实核对提炼。' }), lab: labA.id })
  const id = first.asset.id
  const fnId = first.asset.function_id
  check(/^ast_[a-f0-9]{8}$/.test(id) && /^fn_[a-f0-9]{8}$/.test(fnId) && fnId !== id
    && first.asset.status === 'active' && first.asset.function_title === '银行流水匹配'
    && first.version.version === 1 && first.version.author === 'ai' && first.asset.origin.lab_id === labA.id,
  `首次保存未自动生效或功能框不对：${JSON.stringify(first.asset)}`)
  const dir = join(root, 'assets', id)
  const v1dir = join(dir, 'versions', 'v0001')
  for (const rel of ['manifest.json', 'SKILL.md', 'references/lessons.md', 'assets/presentation.json', 'checks/contracts.json']) {
    check(existsSync(join(v1dir, rel)), `v1 缺少派生文件 ${rel}`)
  }
  const skillV1 = readFileSync(join(v1dir, 'SKILL.md'), 'utf8')
  const metaV1 = readFrontmatter(skillV1)
  check(skillV1.includes('不固化在本资产中'), 'SKILL.md 缺不固化脚本边界')
  check(metaV1 && metaV1.keys.join(',') === 'name,version,description'
    && metaV1.name === '流水逐笔入账核对' && metaV1.version === 1
    && metaV1.description === baseContent().purpose
    && skillV1.includes('---\n\n# 流水逐笔入账核对\n'),
  `SKILL.md 缺仅含 name/version/description 的元数据层：${skillV1.slice(0, 240)}`)
  const longMeta = skillMetadata({
    title: '  多  空格\n标题  ', version: 2,
    content: { purpose: `目标带"引号"和换行\n${'长'.repeat(SKILL_DESCRIPTION_MAX + 20)}` },
  })
  check(longMeta.name === '多 空格 标题' && longMeta.version === 2
    && longMeta.description.startsWith('目标带"引号"和换行 长') && longMeta.description.endsWith('…')
    && [...longMeta.description].length === SKILL_DESCRIPTION_MAX,
  'SKILL.md 元数据层没有压成单行或没有限制短描述长度')
  let groups = activeSkillGroups(root)
  check(groups.length === 1 && groups[0].id === fnId && groups[0].title === '银行流水匹配'
    && groups[0].skills.length === 1 && groups[0].skills[0].name === '流水逐笔入账核对'
    && groups[0].skills[0].version === 1 && groups[0].skills[0].description === baseContent().purpose
    && Object.keys(groups[0].skills[0]).join(',') === 'name,version,description',
  `生效功能元数据目录不对：${JSON.stringify(groups)}`)
  const v1Raw = readFileSync(join(v1dir, 'manifest.json'), 'utf8')
  let listed = await lab.listAssetLibrary(null)
  check(listed.assets.length === 1 && listed.functions.length === 1
    && listed.functions[0].id === fnId && listed.functions[0].title === '银行流水匹配'
    && listed.functions[0].active_count === 1 && listed.functions[0].archived_count === 0,
  `新功能框/资产列表不对：${JSON.stringify(listed.functions)}`)
  let labView = await lab.view(null, labA.id)
  check(labView.asset_id === id && labView.asset?.status === 'active', '实验详情未关联自动生效的资产')
  let brief = await lab.brief(null, { lab: labA.id })
  check(brief.method_assets.length === 1 && brief.method_assets[0].id === id
    && brief.method_assets[0].version === 1 && brief.method_assets[0].function_title === '银行流水匹配'
    && brief.experiment_functions[0].id === fnId && brief.asset_draft_format.function_name
    && !JSON.stringify(brief).includes('由人确认'), 'brief 未自动携带首次保存的方法，或仍要求人工确认')

  // ── ③ 同实验再写只增版本；相关资产可在同一功能框下并列；新功能另起框 ──
  const second = await lab.saveAssetDraft(null, {
    lab: labA.id, ...method({ lessons: '- 同额不等于同一业务，冲突时保留候选。\n- 只在证据链闭环时逐笔确认。', note: '根据回执补充。' }),
  })
  check(second.asset.id === id && second.asset.function_id === fnId && second.version.version === 2
    && readFileSync(join(v1dir, 'manifest.json'), 'utf8') === v1Raw, 'AI 再保存覆盖了旧版或另起了资产/功能框')
  const metaV2 = readFrontmatter(readFileSync(join(dir, 'versions', 'v0002', 'SKILL.md'), 'utf8'))
  check(metaV2?.version === 2 && metaV2.name === '流水逐笔入账核对'
    && readFrontmatter(skillV1)?.version === 1, '新版本 SKILL.md 元数据版本号不对，或改写了旧版')
  groups = activeSkillGroups(root)
  check(groups[0].skills[0].version === 2, '上下文元数据目录没切到新生效版本')
  let view = await lab.getAsset(null, id)
  check(view.status === 'active' && view.current_version === 2 && view.selected.current === true
    && view.selected.content.lessons.includes('证据链闭环'), 'AI 新版本未直接成为当前生效版本')
  brief = await lab.brief(null, { lab: labA.id })
  check(brief.method_assets.length === 1 && brief.method_assets[0].version === 2, 'brief 未自动切到新生效版本')

  const labB = await lab.create(null, { name: '银行核对 B', goal: '同一功能的另一份相关资产。' })
  const related = await lab.saveAssetDraft(null, {
    lab: labB.id, ...method({
      title: '同客同额分组核对',
      purpose: '对同客同额多笔流水只确认到分组，并披露组内未逐笔对应的关系。',
      function_name: '银行流水匹配',
    }),
  })
  check(related.asset.id !== id && related.asset.function_id === fnId
    && related.asset.function_title === '银行流水匹配' && related.version.version === 1,
  '同名功能的新相关资产未归入原功能框，或错误改写了别的实验资产')
  groups = activeSkillGroups(root)
  check(groups.length === 1 && groups[0].skills.length === 2
    && groups[0].skills.map((item) => item.name).join(',') === '流水逐笔入账核对,同客同额分组核对',
  `同一功能框下的多份 SKILL.md 元数据没有归在一起：${JSON.stringify(groups)}`)
  const catalog = renderSkillCatalog(root)
  check(catalog.includes('<experiment_area_functions>') && catalog.includes('功能 "银行流水匹配"')
    && catalog.includes('"name":"同客同额分组核对","version":1')
    && !catalog.includes('"workflow"') && !catalog.includes('"checks"')
    && !catalog.includes('不固化在本资产中') && !catalog.includes('同额不等于同一业务'),
  '注入上下文目录混进了方法正文、业务规则或没列相关方法的元数据')
  listed = await lab.listAssetLibrary(null)
  check(listed.assets.length === 2 && listed.functions.length === 1
    && listed.functions[0].asset_count === 2 && listed.functions[0].active_count === 2,
  `同一功能框应有 2 份相关资产：${JSON.stringify(listed.functions)}`)
  brief = await lab.brief(null, { lab: labA.id })
  check(brief.method_assets.length === 2 && brief.method_assets.some((item) => item.title === '同客同额分组核对'),
  '相关资产或正在使用的其他方法没有进入后续 brief')

  const labC = await lab.create(null, { name: '折旧任务', goal: '验证不同功能另起框。' })
  const otherFn = await lab.saveAssetDraft(null, {
    lab: labC.id, ...method({ title: '固定资产折旧重算', function_name: '固定 资产折旧重算' }),
  })
  check(otherFn.asset.function_id !== fnId && otherFn.asset.function_title === '固定 资产折旧重算',
  '不同目标没有创建独立功能框，或功能名空白未规范化')
  listed = await lab.listAssetLibrary(null)
  check(listed.functions.length === 2 && listed.functions[0].id === fnId && listed.functions[1].id === otherFn.asset.function_id,
  `功能框应按创建顺序并列：${JSON.stringify(listed.functions.map((item) => item.title))}`)
  await expectThrow(() => lab.saveAssetDraft(null, {
    lab: labA.id, ...method({ function_id: otherFn.asset.function_id }),
  }), '另一个功能框', '同一实验已有资产不能再挂到别的功能框')
  check((await lab.getAsset(null, id)).current_version === 2, '失败的归组尝试仍改动了原资产')

  // ── ④ 人工修订直接生效；历史可回看、旧版可另存为新生效版本；全程无确认闸门 ──
  const edited = await lab.saveAssetHuman(null, {
    id, title: '流水与序时账逐笔核对', note: '人工修订呈现与经验。',
    content: { ...baseContent(), purpose: '人工修订后的功能目标：确认每笔流水并定位差异。' },
  })
  check(edited.version.version === 3 && edited.version.author === 'human'
    && edited.asset.status === 'active' && edited.asset.function_id === fnId
    && edited.asset.title === '流水与序时账逐笔核对', '人工修订应直接成为新生效版本并保留功能框')
  const metaV3 = readFrontmatter(readFileSync(join(dir, 'versions', 'v0003', 'SKILL.md'), 'utf8'))
  check(metaV3?.name === '流水与序时账逐笔核对' && metaV3.version === 3
    && metaV3.description === '人工修订后的功能目标：确认每笔流水并定位差异。',
  '人工修订后的 SKILL.md 元数据没有随新生效版本更新')
  groups = activeSkillGroups(root)
  const editedGroup = groups.find((item) => item.id === fnId)
  check(editedGroup?.title === '银行流水匹配' && editedGroup.skills[0].name === '流水与序时账逐笔核对'
    && editedGroup.skills[0].version === 3 && editedGroup.skills[0].description.startsWith('人工修订后的功能目标'),
  '修订后上下文目录没保留原功能框归属或没切到新元数据')
  view = await lab.getAsset(null, id)
  check(view.selected.version === 3 && view.selected.current === true && view.current_version === 3, '人工修订后的选中版本不对')
  brief = await lab.brief(null, { lab: labA.id })
  const myBrief = brief.method_assets.find((item) => item.id === id)
  check(myBrief.version === 3 && myBrief.title === '流水与序时账逐笔核对', '人工修订未自动成为后续任务参考版本')
  const historical = await lab.getAsset(null, id, { version: 1 })
  check(historical.selected.version === 1 && historical.selected.current === false
    && historical.selected.content.purpose.startsWith('把两批逐笔记录') && historical.versions.length === 3,
  '历史版本查看不对或被重新标注')
  const restored = await lab.restoreAssetVersion(null, { id, version: 1, note: '人工以旧版为底另存。' })
  view = await lab.getAsset(null, id)
  check(restored.version.version === 4 && restored.version.author === 'human'
    && restored.version.content.purpose === baseContent().purpose
    && view.status === 'active' && view.current_version === 4
    && existsSync(join(dir, 'versions', 'v0003', 'manifest.json')), '旧版另存未生成新的生效版本或丢了历史')
  brief = await lab.brief(null, { lab: labA.id })
  check(brief.method_assets.find((item) => item.id === id).version === 4, '旧版另存未自动进入后续 brief')

  // ── ⑤ 停用不删除，不进 brief，拒绝继续写；重新启用恢复生效 ──
  await lab.archiveAsset(null, { id, archived: true })
  view = await lab.getAsset(null, id)
  check(view.status === 'archived' && view.archived === true, '停用状态不对')
  brief = await lab.brief(null, { lab: labA.id })
  check(!brief.method_assets.some((item) => item.id === id)
    && brief.method_assets.some((item) => item.id === related.asset.id), '停用一份资产误伤了同功能的其他资产')
  groups = activeSkillGroups(root)
  check(groups.find((item) => item.id === fnId)?.skills.length === 1
    && groups.find((item) => item.id === fnId)?.skills[0].name === '同客同额分组核对'
    && !renderSkillCatalog(root).includes('"name":"流水与序时账逐笔核对"'),
  '停用资产的元数据仍注入上下文，或误删了同功能的其他方法元数据')
  listed = await lab.listAssetLibrary(null)
  check(listed.functions.length === 2 && listed.functions[0].asset_count === 2
    && listed.functions[0].active_count === 1 && listed.functions[0].archived_count === 1,
  '停用后功能框计数不对')
  await expectThrow(() => lab.saveAssetDraft(null, { lab: labA.id, ...method() }), '停用', '停用后拒绝 AI 写入')
  await expectThrow(() => lab.saveAssetHuman(null, { id, title: 'x', content: baseContent() }), '停用', '停用后拒绝人工写入')
  await expectThrow(() => lab.restoreAssetVersion(null, { id, version: 1 }), '停用', '停用后拒绝另存历史版本')
  await lab.archiveAsset(null, { id, archived: false })
  check((await lab.getAsset(null, id)).status === 'active', '重新启用应自动恢复生效')
  check(activeSkillGroups(root).find((item) => item.id === fnId)?.skills.length === 2,
    '重新启用后元数据目录没有恢复该资产')
  brief = await lab.brief(null, { lab: labA.id })
  check(brief.method_assets.find((item) => item.id === id).version === 4, '重新启用后旧资产没有恢复参考')

  // ── ⑥ 校验失败不增版本；写权限、下载白名单；旧资产无功能字段也能归组 ──
  const beforeBad = (await lab.getAsset(null, id)).versions.length
  await expectThrow(() => lab.saveAssetHuman(null, { id, title: '', content: baseContent() }), '名称', '空资产名称')
  await expectThrow(() => lab.saveAssetHuman(null, { id, title: 'x', content: { ...baseContent(), presentation: { tables: [] } } }),
    '呈现规格', '非法呈现')
  check((await lab.getAsset(null, id)).versions.length === beforeBad, '校验失败仍新增版本')
  await expectThrow(() => saveAssetRecord(root, {
    id, title: '越权覆盖', content: baseContent(), author: 'ai',
    source: { lab_id: labC.id, lab_name: labC.name },
  }), '另一个实验', '另一实验不能改写已有资产')
  const dl = await lab.downloadAsset(null, { id, version: 3, file: 'references/lessons.md' })
  check(dl.filename.endsWith('-lessons.md') && existsSync(dl.path), '资产经验文件下载不对')
  await expectThrow(() => lab.downloadAsset(null, { id, version: 3, file: '../asset.json' }), '只能下载', '资产下载白名单')

  // 模拟升级前的真实资产：asset.json 没有 function_id/title（真实库的 v1 即这种形状）。
  const legacyPath = join(root, 'assets', related.asset.id, 'asset.json')
  const legacyMeta = JSON.parse(readFileSync(legacyPath, 'utf8'))
  delete legacyMeta.function_id
  delete legacyMeta.function_title
  writeFileSync(legacyPath, JSON.stringify(legacyMeta, null, 2), 'utf8')
  const legacySkillPath = join(root, 'assets', related.asset.id, 'versions', 'v0001', 'SKILL.md')
  writeFileSync(legacySkillPath, '# 旧版渲染，没有元数据头\n', 'utf8')
  listed = await lab.listAssetLibrary(null)
  const legacyBox = listed.functions.find((item) => item.id === related.asset.id)
  check(legacyBox && legacyBox.title === '同客同额分组核对' && legacyBox.active_count === 1
    && listed.assets.find((item) => item.id === related.asset.id).status === 'active',
  '升级前的无功能字段资产没有自动形成一个功能框')
  groups = activeSkillGroups(root)
  const legacyGroup = groups.find((item) => item.id === related.asset.id)
  check(legacyGroup?.title === '同客同额分组核对' && legacyGroup.skills.length === 1
    && legacyGroup.skills[0].name === '同客同额分组核对' && legacyGroup.skills[0].version === 1
    && renderSkillCatalog(root).includes('功能 "同客同额分组核对"')
    && readFileSync(legacySkillPath, 'utf8') === '# 旧版渲染，没有元数据头\n',
  '升级前的旧资产无法从 manifest 派生元数据，或只读目录时私自改写了旧 SKILL.md')
  const labD = await lab.create(null, { name: '旧功能续写', goal: '验证旧框可继续收相关资产。' })
  await expectThrow(() => lab.saveAssetDraft(null, {
    lab: labD.id, ...method({ function_id: 'fn_00000000' }),
  }), '找不到功能框', '显式指定不存在功能框应失败')
  const legacyChild = await lab.saveAssetDraft(null, {
    lab: labD.id, ...method({ title: '同客同额组内勾稽补充', function_name: '同客同额分组核对' }),
  })
  check(legacyChild.asset.function_id === related.asset.id, '同名新资产未归入旧版资产派生出的功能框')
  listed = await lab.listAssetLibrary(null)
  const mergedLegacy = listed.functions.find((item) => item.id === related.asset.id)
  check(listed.functions.length === 3 && mergedLegacy.asset_count === 2 && mergedLegacy.active_count === 2
    && listed.assets.find((item) => item.id === related.asset.id).function_id === related.asset.id,
  '旧资产续写后没有与原锚点合并为同一功能框')
  groups = activeSkillGroups(root)
  check(groups.find((item) => item.id === related.asset.id)?.skills.length === 2,
    '旧功能框续写后上下文元数据目录没有同时列出两份方法')

  // ── ⑦ HTTP：列表含功能框；保存/查看/下载/停用/启用/旧版另存/删除；审批接口已移除 ──
  let routeConfig = null
  registerRoutes({ get: (name) => name === 'webServer'
    ? { register(config) { routeConfig = config; return () => {} } } : undefined }, {
    ops: {}, settings, env: null, tasks: {}, preview: null, intake: null, lab,
  })
  check(!!routeConfig?.handler, '实验区资产路由未注册')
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
  const gotList = await routeCall('/assets/list', { method: 'GET' })
  check(gotList.status === 200 && gotList.data.assets.length === 4 && gotList.data.functions.length === 3,
  'GET /assets/list 没同时返回资产和功能框')
  const created = await routeCall('/assets/save', {
    body: { title: '手工整理的费用核对', note: 'HTTP 新建', function_name: '费用核对', content: { ...baseContent(), purpose: '通过人工编辑新建的方法。' } },
  })
  check(created.status === 200 && created.data.asset.status === 'active' && /^fn_/.test(created.data.asset.function_id)
    && created.data.asset_view.selected.current === true, 'POST /assets/save 新建未自动生效归框')
  const newId = created.data.asset.id
  check((await routeCall('/assets/list', { method: 'GET' })).data.functions.length === 4, '新建资产未出现新功能框')
  const got = await routeCall('/assets/view', { method: 'GET', query: `?id=${newId}&version=1` })
  check(got.status === 200 && got.data.asset.selected.version === 1 && got.data.asset.versions.length === 1, 'GET /assets/view 详情不对')
  const down = await routeCall('/assets/download', { method: 'GET', query: `?id=${newId}&version=1&file=SKILL.md` })
  check(down.status === 200 && down.buffer.toString('utf8').includes('通过人工编辑新建的方法'), 'GET /assets/download 不对')
  const badDown = await routeCall('/assets/download', { method: 'GET', query: `?id=${newId}&file=../asset.json` })
  check(badDown.status === 400 && badDown.data.ok === false, '资产下载路径白名单未挡住 HTTP 越权')
  const oldApprove = await routeCall('/assets/confirm', { body: { id: newId, version: 1 } })
  check(oldApprove.status === 404, '人工确认接口应已移除')
  const humanUpdate = await routeCall('/assets/save', {
    body: { id: newId, title: '手工整理的费用核对（修订）', note: '直接修订', content: { ...baseContent(), purpose: '人工直接修订的方法。' } },
  })
  check(humanUpdate.status === 200 && humanUpdate.data.version.version === 2
    && humanUpdate.data.asset.status === 'active' && humanUpdate.data.asset.function_title === '费用核对'
    && humanUpdate.data.asset_view.selected.content.purpose === '人工直接修订的方法。', '人工修订没有直接生效或误改了功能框名')
  const archived = await routeCall('/assets/archive', { body: { id: newId, archived: true } })
  check(archived.data.asset.status === 'archived', 'POST /assets/archive 停用不对')
  const reenabled = await routeCall('/assets/archive', { body: { id: newId, archived: false } })
  check(reenabled.data.asset.status === 'active', 'POST /assets/archive 重新启用不对')
  const restoredRoute = await routeCall('/assets/restore', { body: { id: newId, version: 1, note: '回到人工初稿' } })
  check(restoredRoute.status === 200 && restoredRoute.data.version.version === 3
    && restoredRoute.data.asset.status === 'active'
    && restoredRoute.data.asset_view.selected.version === 3, 'POST /assets/restore 应直接生成新的生效版本')
  const removed = await routeCall('/assets/delete', { body: { id: newId } })
  check(removed.status === 200 && removed.data.removed === newId && !existsSync(join(root, 'assets', newId)), '删除资产失败')
  check((await lab.listAssetLibrary(null)).functions.length === 3, '删除某功能框最后一个资产后功能框仍残留')
  await lab.deleteAsset(null, id)
  await lab.deleteAsset(null, related.asset.id)
  await lab.deleteAsset(null, legacyChild.asset.id)
  await lab.deleteAsset(null, otherFn.asset.id)
  listed = await lab.listAssetLibrary(null)
  check(listed.assets.length === 0 && listed.functions.length === 0
    && (await lab.view(null, labA.id)).asset === null, '删除资产误伤实验或列表/功能框残留')
  check(activeSkillGroups(root).length === 0 && renderSkillCatalog(root) === '',
    '所有功能资产删除后上下文元数据目录仍非空')
} catch (error) {
  failures.push(`测试异常：${error?.stack || error}`)
} finally {
  try { rmSync(work, { recursive: true, force: true }) } catch { /* 临时目录留给系统清理 */ }
}

if (failures.length) {
  console.error(`❌ 实验区方法资产 ${failures.length} 项失败：`)
  for (const failure of failures) console.error(`   - ${failure}`)
  process.exit(1)
}
console.log('✅ 实验区方法资产：SKILL.md 元数据层 / 生效功能目录只含短元数据 / 无需审批即生效 / 功能框归类与相关资产 / 版本只增 / 修订与旧版另存 / 停用删除 / 旧数据兼容 / HTTP 全通')
