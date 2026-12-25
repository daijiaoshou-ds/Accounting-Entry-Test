/**
 * 实验区功能目录：一个功能一份文件夹（slug），保存直接覆盖、不留版本；
 * 功能文件夹含方法文件（SKILL.md / references / assets / checks）+ scripts/<运行id>/ +
 * runs/<运行id>/；未保存功能的运行暂存 .labs/_runs/<runid>。SKILL.md 的 name 为英文规范名。
 *
 * node _dev/tests/test_assets.mjs
 */
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import {
  SKILL_DESCRIPTION_MAX, activeSkillGroups, normalizeAssetContent, renderSkillCatalog,
  saveAsset as saveAssetRecord, skillMetadata, skillName,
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
    data[hit[1]] = JSON.parse(hit[2])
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

try {
  // ── ① 只收可迁移方法字段，仍拒绝业务脚本 ──
  const normalized = normalizeAssetContent(baseContent())
  check(normalized.presentation.tables[1].name === 'exceptions'
    && normalized.presentation.tables[0].columns[2].type === 'amount'
    && normalized.checks.length === 2, '功能内容规范化结果不对')
  await expectThrow(() => normalizeAssetContent({ ...baseContent(), purpose: ' ' }), '功能目标', '空功能目标')
  await expectThrow(() => normalizeAssetContent({ ...baseContent(), presentation: { tables: [] } }), '至少定义一张', '空呈现表')
  await expectThrow(() => normalizeAssetContent({ ...baseContent(), scripts: [{ name: 'reconcile.py' }] }),
    '不固化业务脚本', '方法内容拒收业务脚本')
  const longMeta = skillMetadata({
    slug: 'long_feature_name',
    content: { purpose: `目标带"引号"和换行\n${'长'.repeat(SKILL_DESCRIPTION_MAX + 20)}` },
  })
  check(Object.keys(longMeta).join(',') === 'name,description'
    && longMeta.name === 'long-feature-name' && longMeta.description.startsWith('目标带"引号"和换行 长')
    && longMeta.description.endsWith('…') && [...longMeta.description].length === SKILL_DESCRIPTION_MAX
    && !('version' in longMeta),
  'SKILL.md 元数据层只应含英文规范 name 与压缩单行 description，且无 version')
  check(skillName('bank_match') === 'bank-match' && skillName('a__b_') === 'a-b'
    && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(skillName('fixed_asset_depreciation')),
  '英文 skill name 应只含小写字母、数字、单连字符并由 slug 派生')

  // ── ② 第一次保存：一个 slug 一份目录，直接生成扁平结构 + scripts/<运行id>/ ──
  const runA = await lab.openForSession(null, { sessionId: 'session-a', name: '银行核对 A', goal: '验证按功能目录覆盖保存。' })
  check(runA.existing === false && existsSync(join(root, '_runs', runA.id, 'lab.json')),
    '新运行应先落在 .labs/_runs/<run_id>/，可见可管理')
  const workA = join(root, '_runs', runA.id, 'work')
  mkdirSync(join(workA, 'nested'), { recursive: true })
  mkdirSync(join(workA, '__pycache__'), { recursive: true })
  writeFileSync(join(workA, 'build_answer.py'), 'print("v1")\n', 'utf8')
  writeFileSync(join(workA, 'check.py'), 'print("check")\n', 'utf8')
  writeFileSync(join(workA, 'nested', 'helper.sql'), 'select 1;\n', 'utf8')
  writeFileSync(join(workA, 'answer.json'), '{"title":"答案不收集"}\n', 'utf8')
  writeFileSync(join(workA, 'pairs_review.txt'), '临时数据不收集\n', 'utf8')
  writeFileSync(join(workA, '__pycache__', 'build_answer.pyc'), '缓存不收集', 'utf8')

  const first = await lab.saveAssetDraft(null, {
    lab: runA.id, function_slug: 'bank_match', ...baseContent(),
    title: '银行流水匹配', note: '从真实核对提炼。',
  })
  check(first.ok && first.asset.slug === 'bank_match' && first.asset.status === 'active'
    && first.asset.title === '银行流水匹配' && first.replaced === false
    && first.asset.origin?.run_id === runA.id && first.scripts.count === 3
    && first.asset.script_run_count === 1,
  `首次保存返回不对：${JSON.stringify(first)}`)
  const dir = join(root, 'bank_match')
  check(readdirSync(root).join(',') === 'bank_match', `.labs 顶层应只有功能目录 bank_match，实际 ${readdirSync(root)}`)
  check(!existsSync(join(root, 'assets')) && !existsSync(join(root, 'lessons'))
    && !existsSync(join(root, 'library.json')) && !readdirSync(root).some((name) => name.startsWith('lab_')),
  '.labs 不应再有 assets/lessons/实验目录等旧存储')
  for (const rel of ['manifest.json', 'SKILL.md', 'references/lessons.md', 'assets/presentation.json', 'checks/contracts.json']) {
    check(existsSync(join(dir, rel)), `功能目录缺少 ${rel}`)
  }
  check(!existsSync(join(dir, 'asset.json')) && !existsSync(join(dir, 'versions'))
    && readdirSync(dir).sort((a, b) => a.localeCompare(b)).join(',') === 'assets,checks,manifest.json,references,runs,scripts,SKILL.md'
    && !existsSync(join(root, '_runs')),
  `功能目录应是扁平结构（无 asset.json/versions），实际 ${readdirSync(dir)}`)
  const manifestA = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'))
  check(manifestA.slug === 'bank_match' && manifestA.title === '银行流水匹配'
    && manifestA.format === 2 && !('version' in manifestA) && manifestA.author === 'ai'
    && manifestA.content.purpose === baseContent().purpose,
  'manifest.json 不是无版本的功能事实源')
  const skillV1 = readFileSync(join(dir, 'SKILL.md'), 'utf8')
  const metaV1 = readFrontmatter(skillV1)
  check(metaV1 && metaV1.keys.join(',') === 'name,description'
    && metaV1.name === 'bank-match' && metaV1.description === baseContent().purpose
    && !('version' in metaV1) && skillV1.includes('scripts/<运行id>/')
    && skillV1.includes('runs/<运行id>/') && skillV1.includes('# 银行流水匹配'),
  `SKILL.md 缺仅含 name/description 的元数据层：${skillV1.slice(0, 240)}`)
  check(existsSync(join(dir, 'runs', runA.id, 'lab.json'))
    && existsSync(join(dir, 'runs', runA.id, 'work', 'build_answer.py'))
    && JSON.parse(readFileSync(join(dir, 'runs', runA.id, 'lab.json'), 'utf8')).feature_slug === 'bank_match'
    && !existsSync(join(root, '_runs')),
  '保存功能后本次运行现场应整体归入 <功能>/runs/<run_id>/，不能留在暂存区')
  check(readFileSync(join(dir, 'references', 'lessons.md'), 'utf8').includes('贷方红字可能是实质流入')
    && JSON.parse(readFileSync(join(dir, 'assets', 'presentation.json'), 'utf8')).tables.length === 2
    && JSON.parse(readFileSync(join(dir, 'checks', 'contracts.json'), 'utf8')).checks.length === 2,
  'references/assets/checks 派生文件未随功能保存更新')
  const scriptDirA = join(dir, 'scripts', runA.id)
  check(existsSync(join(scriptDirA, 'build_answer.py')) && existsSync(join(scriptDirA, 'check.py'))
    && existsSync(join(scriptDirA, 'nested', 'helper.sql'))
    && !existsSync(join(scriptDirA, 'answer.json')) && !existsSync(join(scriptDirA, 'pairs_review.txt'))
    && !existsSync(join(scriptDirA, '__pycache__')),
  `脚本收集范围不对：${existsSync(scriptDirA) ? readdirSync(scriptDirA) : '目录不存在'}`)

  let groups = activeSkillGroups(root)
  check(groups.length === 1 && groups[0].slug === 'bank_match' && groups[0].title === '银行流水匹配'
    && groups[0].skills.length === 1 && Object.keys(groups[0].skills[0]).join(',') === 'name,description'
    && groups[0].skills[0].name === 'bank-match' && groups[0].skills[0].description === baseContent().purpose,
  `生效功能元数据目录不对：${JSON.stringify(groups)}`)
  let catalog = renderSkillCatalog(root)
  check(catalog.includes('<experiment_area_functions>') && catalog.includes('"slug":"bank_match"')
    && catalog.includes('"name":"bank-match"') && catalog.includes('"title":"银行流水匹配"')
    && !catalog.includes('"name":"银行流水匹配"')
    && !catalog.includes('"version"') && !catalog.includes('"workflow"') && !catalog.includes('"checks"')
    && !catalog.includes('不写进 SKILL.md') && !catalog.includes('贷方红字') && !catalog.includes('每条原始记录'),
  `注入上下文只应带 slug/英文 name/中文 title/description，实际：${catalog}`)
  let listed = await lab.listAssetLibrary(null)
  check(listed.assets.length === 1 && listed.assets[0].slug === 'bank_match'
    && listed.assets[0].script_run_count === 1 && listed.assets[0].run_count === 1
    && listed.pending_runs.length === 0,
  `功能列表不对：${JSON.stringify(listed.assets)}`)
  let detail = await lab.getAsset(null, 'bank_match')
  check(detail.slug === 'bank_match' && detail.content.purpose === baseContent().purpose
    && !('versions' in detail) && !('selected' in detail) && !('current_version' in detail)
    && detail.scripts.length === 1 && detail.scripts[0].run_id === runA.id && detail.scripts[0].count === 3
    && detail.runs.length === 1 && detail.runs[0].id === runA.id && detail.runs[0].status === 'in_progress'
    && detail.runs[0].feature_slug === 'bank_match' && detail.runs[0].file_count > 0 && detail.runs[0].bytes > 0,
  `功能详情应是当前一份内容 + scripts 清单，无版本：${JSON.stringify(detail).slice(0, 400)}`)
  let brief = await lab.brief(null, { lab: runA.id })
  check(brief.method_assets.length === 1 && brief.method_assets[0].slug === 'bank_match'
    && !('version' in brief.method_assets[0]) && brief.method_assets[0].workflow.includes('生成候选')
    && brief.experiment_functions.length === 1 && brief.experiment_functions[0].slug === 'bank_match'
    && brief.experiment_functions[0].title === '银行流水匹配'
    && brief.asset_draft_format.function_slug && !brief.asset_draft_format.function_id
    && !JSON.stringify(brief).includes('旧版保留'),
  'brief 未自动带出生效功能的完整方法、slug 或仍残留旧版本/审批字段')

  // ── ③ 同一 slug 再保存：直接覆盖方法文件，不留版本；同运行脚本覆盖、旧脚本消失 ──
  const movedWorkA = join(dir, 'runs', runA.id, 'work')
  writeFileSync(join(movedWorkA, 'run_v2.py'), 'print("v2")\n', 'utf8')
  rmSync(join(movedWorkA, 'build_answer.py'), { force: true })
  rmSync(join(movedWorkA, 'nested'), { recursive: true, force: true })
  writeFileSync(join(movedWorkA, 'check.py'), 'print("check v2")\n', 'utf8')
  const second = await lab.saveAssetDraft(null, {
    lab: runA.id, function_slug: 'bank_match',
    ...baseContent(), title: '银行流水匹配（覆盖）',
    purpose: '覆盖后的新目标：只保留最新方法。', note: '覆盖更新经验与流程。',
  })
  check(second.ok && second.asset.slug === 'bank_match' && second.replaced === true
    && second.assets === undefined && second.version === undefined,
  `同 slug 保存应直接覆盖并标 replaced，实际 ${JSON.stringify(second)}`)
  check(!existsSync(join(dir, 'versions')) && JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')).content.purpose === '覆盖后的新目标：只保留最新方法。'
    && !readFileSync(join(dir, 'SKILL.md'), 'utf8').includes('把两批逐笔记录'),
  '同一 slug 再保存没有覆盖原 method/SKILL，或产生了版本目录')
  check(readFrontmatter(readFileSync(join(dir, 'SKILL.md'), 'utf8'))?.description === '覆盖后的新目标：只保留最新方法。',
  '覆盖后 SKILL.md 元数据没有跟到最新目标')
  check(existsSync(join(scriptDirA, 'run_v2.py')) && existsSync(join(scriptDirA, 'check.py'))
    && !existsSync(join(scriptDirA, 'build_answer.py'))
    && !existsSync(join(scriptDirA, 'nested', 'helper.sql')),
  '同一运行再次保存脚本没有覆盖该运行目录，旧脚本仍残留')
  groups = activeSkillGroups(root)
  check(groups[0].skills[0].name === 'bank-match' && groups[0].title === '银行流水匹配（覆盖）'
    && groups[0].skills[0].description === '覆盖后的新目标：只保留最新方法。',
  '覆盖后上下文目录没切到最新元数据')

  // ── ④ 不同会话做同一功能：覆盖同一份方法，但脚本按运行 id 各自保留 ──
  const runB = await lab.openForSession(null, { sessionId: 'session-b', name: '另一条会话', goal: '另一个实验也做同一功能。' })
  const workB = join(root, '_runs', runB.id, 'work')
  mkdirSync(workB, { recursive: true })
  writeFileSync(join(workB, 'other_build.py'), 'print("from B")\n', 'utf8')
  const fromB = await lab.saveAssetDraft(null, {
    lab: runB.id, function_slug: 'bank_match', ...baseContent(),
    title: '银行流水入账核对', purpose: '来自另一会话的覆盖：核对流水是否入账。',
  })
  check(fromB.ok && fromB.replaced === true && readdirSync(root).join(',') === 'bank_match'
    && readdirSync(join(root, 'bank_match')).filter((name) => name === 'scripts').length === 1
    && existsSync(join(dir, 'runs', runA.id, 'lab.json'))
    && existsSync(join(dir, 'runs', runB.id, 'lab.json')) && !existsSync(join(root, '_runs')),
  '另一次运行保存同一 slug 不应新建第二个功能目录/资产')
  check(existsSync(join(dir, 'scripts', runA.id, 'run_v2.py'))
    && existsSync(join(dir, 'scripts', runB.id, 'other_build.py'))
    && !existsSync(join(dir, 'scripts', runB.id, 'check.py')),
  `同一功能下不同运行的脚本应各自保留在 scripts/<run_id>/：${JSON.stringify(readdirSync(join(dir, 'scripts')))}`)
  check(readFrontmatter(readFileSync(join(dir, 'SKILL.md'), 'utf8'))?.description === '来自另一会话的覆盖：核对流水是否入账。',
  '第二个会话的覆盖没有生效为同一功能的最新方法')

  // ── ⑤ 新功能另起目录；slug 必须合法且不可变 ──
  const runC = await lab.openForSession(null, { sessionId: 'session-c', name: '折旧任务', goal: '不同功能另起目录。' })
  const other = await lab.saveAssetDraft(null, {
    lab: runC.id, function_slug: 'fixed_asset_depreciation', ...baseContent(),
    title: '固定资产折旧重算', purpose: '按卡片和残值率重算折旧。',
  })
  check(other.ok && other.asset.slug === 'fixed_asset_depreciation'
    && existsSync(join(root, 'fixed_asset_depreciation', 'SKILL.md'))
    && readdirSync(root).sort().join(',') === 'bank_match,fixed_asset_depreciation',
  '不同功能没有各自独立目录')
  listed = await lab.listAssetLibrary(null)
  check(listed.assets.length === 2, '功能列表应列出两份目录')
  catalog = renderSkillCatalog(root)
  check(catalog.includes('"slug":"bank_match"') && catalog.includes('"slug":"fixed_asset_depreciation"')
    && catalog.indexOf('"slug":"bank_match"') < catalog.indexOf('"slug":"fixed_asset_depreciation"'),
  '功能目录顺序或元数据目录不完整')
  for (const bad of ['BankMatch', 'bank-match', '../outside', 'lab_12345678', 'assets', '']) {
    await expectThrow(() => saveAssetRecord(root, {
      slug: bad, title: '坏目录名', content: baseContent(), author: 'human',
    }), 'slug', `非法 slug ${JSON.stringify(bad)}`)
  }
  const runD = await lab.openForSession(null, { sessionId: 'session-d', name: '新功能未给 slug', goal: '验证首次保存必须给 slug。' })
  await expectThrow(() => lab.saveAssetDraft(null, { lab: runD.id, ...baseContent(), title: '不传 slug' }),
    'function_slug', '新功能保存必须给 function_slug')
  check(existsSync(join(root, '_runs', runD.id, 'lab.json'))
    && existsSync(join(root, 'bank_match', 'runs', runA.id, 'lab.json')),
  '未保存功能的运行应留在 .labs/_runs/，不得误归入别的功能')
  let pending = await lab.listAssetLibrary(null)
  check(pending.pending_runs.length === 1 && pending.pending_runs[0].id === runD.id
    && pending.pending_runs[0].feature_slug === '' && pending.pending_runs[0].name === '新功能未给 slug'
    && pending.assets.every((item) => item.slug !== '_runs'),
  `功能列表应单独给出 pending_runs，不能把 _runs 当功能：${JSON.stringify(pending.pending_runs)}`)
  await expectThrow(() => lab.saveAssetDraft(null, {
    lab: runC.id, function_slug: 'bank_match', ...baseContent(), title: '换目录',
  }), '沿用同一个 function_slug', '同一会话不能把脚本/方法分别写进另一个功能目录')

  // ── ⑥ 人工修订直接覆盖同一目录；脚本不动；停用/启用 ──
  const humanDirEntries = readdirSync(dir).sort()
  const edited = await lab.saveAssetHuman(null, {
    slug: 'bank_match', title: '银行流水入账核对（人工）', note: '人工修订目标与经验。',
    content: { ...baseContent(), purpose: '人工修订后的目标：确认每笔流水并披露差异。', lessons: '人工补充经验。' },
  })
  check(edited.ok && edited.asset.slug === 'bank_match' && edited.asset.title === '银行流水入账核对（人工）'
    && edited.asset.status === 'active' && edited.asset_view.content.purpose === '人工修订后的目标：确认每笔流水并披露差异。'
    && readdirSync(dir).sort().join(',') === humanDirEntries.join(','),
  '人工修订应直接覆盖同一功能目录，不增版本/不移动脚本')
  check(readFileSync(join(dir, 'references', 'lessons.md'), 'utf8').includes('人工补充经验')
    && existsSync(join(dir, 'scripts', runA.id, 'run_v2.py'))
    && existsSync(join(dir, 'scripts', runB.id, 'other_build.py'))
    && existsSync(join(dir, 'runs', runA.id, 'lab.json')) && existsSync(join(dir, 'runs', runB.id, 'lab.json')),
  '人工覆盖没有更新判断经验文件，或误删/改动了 scripts/ 与 runs/')
  const humanSkill = readFileSync(join(dir, 'SKILL.md'), 'utf8')
  check(readFrontmatter(humanSkill)?.description === '人工修订后的目标：确认每笔流水并披露差异。'
    && readFrontmatter(humanSkill)?.name === 'bank-match' && humanSkill.includes('# 银行流水入账核对（人工）'),
  '人工覆盖后 SKILL.md 的 description/英文 name/中文正文标题不对')

  await lab.archiveAsset(null, { slug: 'bank_match', archived: true })
  detail = await lab.getAsset(null, 'bank_match')
  check(detail.status === 'archived' && detail.archived === true
    && existsSync(join(dir, 'SKILL.md')) && existsSync(join(dir, 'scripts', runA.id, 'run_v2.py'))
    && existsSync(join(dir, 'runs', runA.id, 'lab.json')),
  '停用不应删除功能目录/方法/脚本/运行记录')
  brief = await lab.brief(null, { lab: runA.id })
  check(!brief.method_assets.some((item) => item.slug === 'bank_match')
    && brief.method_assets.some((item) => item.slug === 'fixed_asset_depreciation')
    && !renderSkillCatalog(root).includes('"slug":"bank_match"')
    && renderSkillCatalog(root).includes('"slug":"fixed_asset_depreciation"'),
  '停用功能不应进入 brief/上下文目录，也不该误伤其他功能')
  await expectThrow(() => lab.saveAssetDraft(null, {
    lab: runB.id, function_slug: 'bank_match', ...baseContent(), title: '停用后写',
  }), '停用', '停用后拒绝 AI 覆盖')
  await expectThrow(() => lab.saveAssetHuman(null, {
    slug: 'bank_match', title: '停用后写', content: baseContent(),
  }), '停用', '停用后拒绝人工覆盖')
  await expectThrow(() => saveAssetRecord(root, {
    slug: 'fixed_asset_depreciation', title: '坏呈现', content: { ...baseContent(), presentation: { tables: [] } }, author: 'human',
  }), '呈现规格', '校验失败不覆盖')
  check(JSON.parse(readFileSync(join(root, 'fixed_asset_depreciation', 'manifest.json'), 'utf8')).title === '固定资产折旧重算',
    '校验失败仍改写了功能文件')
  await lab.archiveAsset(null, { slug: 'bank_match', archived: false })
  check((await lab.getAsset(null, 'bank_match')).status === 'active'
    && renderSkillCatalog(root).includes('"slug":"bank_match"'),
  '重新启用后功能没有恢复生效')

  // ── ⑦ 下载白名单、HTTP 路由 ──
  const dl = await lab.downloadAsset(null, { slug: 'bank_match', file: 'references/lessons.md' })
  check(dl.filename === 'bank_match-lessons.md' && existsSync(dl.path), '功能文件下载结果不对')
  await expectThrow(() => lab.downloadAsset(null, { slug: 'bank_match', file: '../manifest.json' }), '只能下载', '下载白名单挡住越权')
  await expectThrow(() => lab.downloadAsset(null, { slug: 'bank_match', file: 'manifest.json' }), '只能下载', '下载只允许派生文件')

  let routeConfig = null
  registerRoutes({ get: (name) => name === 'webServer'
    ? { register(config) { routeConfig = config; return () => {} } } : undefined }, {
    ops: {}, settings, env: null, tasks: {}, preview: null, intake: null, lab,
  })
  check(!!routeConfig?.handler, '实验区路由未注册')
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
  check(gotList.status === 200 && gotList.data.assets.length === 2
    && gotList.data.assets.every((item) => item.slug && !('function_id' in item) && !('current_version' in item))
    && gotList.data.pending_runs?.length === 1 && gotList.data.pending_runs[0].id === runD.id,
  `GET /assets/list 返回不对：${JSON.stringify(gotList.data).slice(0, 300)}`)
  const created = await routeCall('/assets/save', {
    body: {
      slug: 'expense_check', title: '费用核对', note: 'HTTP 人工新建',
      content: { ...baseContent(), purpose: '通过人工编辑新建的方法。' },
    },
  })
  check(created.status === 200 && created.data.asset.slug === 'expense_check'
    && created.data.asset_view.content.purpose === '通过人工编辑新建的方法。'
    && existsSync(join(root, 'expense_check', 'SKILL.md')),
  'POST /assets/save 人工新建没有直接生成功能目录')
  const got = await routeCall('/assets/view', { method: 'GET', query: '?slug=expense_check' })
  check(got.status === 200 && got.data.asset.slug === 'expense_check' && !('versions' in got.data.asset)
    && !('selected' in got.data.asset),
  'GET /assets/view 应返回当前一份内容')
  const down = await routeCall('/assets/download', { method: 'GET', query: '?slug=expense_check&file=SKILL.md' })
  check(down.status === 200 && down.buffer.toString('utf8').includes('通过人工编辑新建的方法'), 'GET /assets/download 不对')
  const badDown = await routeCall('/assets/download', { method: 'GET', query: '?slug=expense_check&file=../manifest.json' })
  check(badDown.status === 400 && badDown.data?.ok === false, '资产下载白名单未挡住 HTTP 越权')
  const humanUpdate = await routeCall('/assets/save', {
    body: { slug: 'expense_check', title: '费用核对（覆盖）', content: { ...baseContent(), purpose: 'HTTP 覆盖后的目标。' } },
  })
  check(humanUpdate.status === 200 && humanUpdate.data.replaced === true
    && humanUpdate.data.asset_view.content.purpose === 'HTTP 覆盖后的目标。'
    && !existsSync(join(root, 'expense_check', 'versions')),
  'POST /assets/save 覆盖修订不应产生版本')
  const archived = await routeCall('/assets/archive', { body: { slug: 'expense_check', archived: true } })
  check(archived.data.asset.status === 'archived', 'POST /assets/archive 停用不对')
  const reenabled = await routeCall('/assets/archive', { body: { slug: 'expense_check', archived: false } })
  check(reenabled.data.asset.status === 'active', 'POST /assets/archive 重新启用不对')
  // ── ⑧ 运行管理接口：列表带 pending_runs；详情可看原件/验收/回执/文件树；删除只删运行现场 ──
  const bankView = await routeCall('/assets/view', { method: 'GET', query: '?slug=bank_match' })
  check(bankView.status === 200 && bankView.data.asset.runs.length === 2
    && bankView.data.asset.runs.every((item) => item.id && item.file_count > 0 && item.bytes > 0),
  `GET /assets/view 应返回该功能的 runs 摘要：${JSON.stringify(bankView.data).slice(0, 300)}`)
  const pendingDetail = await routeCall('/assets/run', { method: 'GET', query: `?run_id=${runD.id}` })
  check(pendingDetail.status === 200 && pendingDetail.data.run.scope === 'pending'
    && pendingDetail.data.run.storage === `_runs/${runD.id}` && pendingDetail.data.run.feature_slug === ''
    && pendingDetail.data.run.files.some((file) => file.path === 'lab.json')
    && Array.isArray(pendingDetail.data.run.sources),
  `GET /assets/run 未归属运行详情不对：${JSON.stringify(pendingDetail.data).slice(0, 400)}`)
  const mismatchedRun = await routeCall('/assets/run', { method: 'GET', query: `?run_id=${runB.id}&slug=fixed_asset_depreciation` })
  check(mismatchedRun.status === 400 && mismatchedRun.data?.ok === false && existsSync(join(dir, 'runs', runB.id, 'lab.json')),
    '查看运行详情时 slug 与归属不符应被拒绝')
  const deleteWrongSlug = await routeCall('/assets/run/delete', { body: { slug: 'fixed_asset_depreciation', run_id: runB.id } })
  check(deleteWrongSlug.status === 400 && deleteWrongSlug.data?.ok === false
    && existsSync(join(dir, 'runs', runB.id, 'lab.json')), '删除运行必须校验归属，不能误删别的功能下的运行')
  const deletedPending = await routeCall('/assets/run/delete', { body: { run_id: runD.id } })
  check(deletedPending.status === 200 && deletedPending.data.removed === runD.id
    && deletedPending.data.scope === 'pending' && deletedPending.data.scripts_kept === false
    && !existsSync(join(root, '_runs')),
  `删除未归属运行失败：${JSON.stringify(deletedPending.data)}`)
  const deletedRun = await routeCall('/assets/run/delete', { body: { slug: 'bank_match', run_id: runA.id } })
  check(deletedRun.status === 200 && deletedRun.data.removed === runA.id
    && deletedRun.data.scope === 'feature' && deletedRun.data.storage === `bank_match/runs/${runA.id}`
    && deletedRun.data.scripts_kept === true
    && !existsSync(join(dir, 'runs', runA.id))
    && existsSync(join(dir, 'runs', runB.id, 'lab.json'))
    && existsSync(join(dir, 'scripts', runA.id, 'run_v2.py'))
    && existsSync(join(dir, 'scripts', runB.id, 'other_build.py')),
  `删除单次运行应只删 runs/<id>/，保留其他运行与 scripts/：${JSON.stringify(deletedRun.data)}`)
  const goneRun = await routeCall('/assets/run', { method: 'GET', query: `?run_id=${runA.id}` })
  check(goneRun.status === 400 && goneRun.data?.error.includes('不存在或已删除'), '已删除的运行不应还能读取详情')
  for (const removedRoute of ['/assets/confirm', '/assets/restore', '/lab/create', '/lab/list', '/lab/view', '/lab/download']) {
    const hit = await routeCall(removedRoute, { method: removedRoute.includes('list') || removedRoute.includes('view') || removedRoute.includes('download') ? 'GET' : 'POST', body: {} })
    check(hit.status === 404, `旧接口 ${removedRoute} 应已移除，实际 ${hit.status}`)
  }
  const removed = await routeCall('/assets/delete', { body: { slug: 'expense_check' } })
  check(removed.status === 200 && removed.data.removed === 'expense_check'
    && !existsSync(join(root, 'expense_check')), '删除功能目录失败')
  await lab.deleteAsset(null, 'bank_match')
  await lab.deleteAsset(null, 'fixed_asset_depreciation')
  listed = await lab.listAssetLibrary(null)
  check(listed.assets.length === 0 && listed.pending_runs.length === 0
    && activeSkillGroups(root).length === 0 && renderSkillCatalog(root) === ''
    && readdirSync(root).length === 0,
  `删除功能后 .labs 应干净，实际 ${readdirSync(root)}`)
} catch (error) {
  failures.push(`测试异常：${error?.stack || error}`)
} finally {
  try { rmSync(work, { recursive: true, force: true }) } catch { /* 临时目录留给系统清理 */ }
}

if (failures.length) {
  console.error(`❌ 实验区功能目录 ${failures.length} 项失败：`)
  for (const failure of failures) console.error(`   - ${failure}`)
  process.exit(1)
}
console.log('✅ 实验区功能目录：一功能一目录 / 英文规范 skill name / 同 slug 覆盖 / 脚本按运行归集 / 运行现场归功能 runs/ 并可查看删除 / HTTP 全通')
