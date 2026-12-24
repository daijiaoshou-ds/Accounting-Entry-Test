/**
 * 把工作台渲成一张静态 HTML，给无头浏览器截图看版式。
 * 只在开发时用：产物写到系统临时目录，不进仓库。
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..', '..')
const CLIENT = join(ROOT, 'dsh_plugin', 'journal-workbench', 'client.js')

// react/react-dom 取自旧前端那份；web/ 归档到 _archive/legacy-web/web 也要能找到
const webRoot = ['web', join('_archive', 'legacy-web', 'web')]
  .map((rel) => join(ROOT, rel))
  .find((dir) => existsSync(join(dir, 'package.json')))
if (!webRoot) throw new Error('找不到 react/react-dom（web/ 或 _archive/legacy-web/web/）')
const webRequire = createRequire(join(webRoot, 'package.json'))
const React = webRequire('react')
const { renderToStaticMarkup } = webRequire('react-dom/server')

let captured = null
globalThis.window = { __ModuleLoader__: { load(spec) { captured = spec } } }
await import(pathToFileURL(CLIENT).href)
const mod = captured.factory((name) => React)
const I = mod.__internals
const t = (key) => I.DICT.zh[key] ?? key

// CSS 是 client.js 里的一个模板字符串，这里原样抽出来（预览必须用同一份样式）
const source = readFileSync(CLIENT, 'utf8')
const css = /const CSS = `([\s\S]*?)`\r?\n/.exec(source)?.[1]
if (!css) throw new Error('没从 client.js 里抽到 CSS')

const kinds = [
  {
    id: 'ledger', label: '序时账', reader: 'journal', many: false,
    required: ['voucher_id', 'date', 'subject_l1', 'subject_l2', 'summary', 'debit', 'credit', 'maker'],
    optional: ['period', 'subject_code', 'currency'], features: ['contra', 'cleaning', 'cashflow', 'entry_test', 'bank_match'],
    hint: '凭证号 / 日期 / 一级科目 / 明细科目 / 摘要 / 借方 / 贷方 / 制单人',
  },
  {
    id: 'bank', label: '银行流水', reader: 'bank', many: true,
    required: ['tx_date', 'account', 'counterparty', 'income', 'expense'],
    optional: ['summary', 'serial_no', 'balance'], features: ['bank_merge', 'bank_match'],
    hint: '交易日期 / 银行账号 / 交易方 / 收入 / 支出',
  },
  {
    id: 'purchase', label: '采购明细', reader: 'journal', many: true,
    required: ['item', 'qty', 'price'], optional: [], features: ['cost'], hint: '物料 / 数量 / 单价',
  },
]

const features = [
  { id: 'cleaning', name: '序时账清洗', description: '模型判业务桶（24 类）+ 四类硬约束', needs: ['ledger'], upstream_optional: ['contra'] },
  { id: 'cashflow', name: '现金流量表编写', description: '桶 + 货币资金方向 → 现金流项目', needs: ['ledger'], upstream_optional: ['cleaning'] },
  { id: 'contra', name: '对方科目分析', description: '多借多贷拆成一对一', needs: ['ledger'] },
  { id: 'entry_test', name: '会计分录测试', description: '业务群聚类打异常分', needs: ['ledger'], upstream_optional: ['cleaning'] },
  { id: 'bank_merge', name: '银行流水合并', description: '多份流水合成规范表', needs: ['bank'] },
  { id: 'bank_match', name: '银行流水匹配', description: '账 + 流水按科目配对，剩下的交复核', needs: ['ledger', 'bank'], upstream_required: ['bank_merge'] },
  { id: 'cost', name: '成本计算', description: '采购明细 → 物料成本；尚未接入', needs: ['purchase'], available: false },
]
const taskDatasets = [{
  kind: 'ledger', files: [{ filename: '序时账1.xlsx', file: '/tmp/序时账1.xlsx' }],
  mapping: { voucher_id: '凭证编号', date: '制单日期', summary: '摘要', subject_l1: '一级科目' },
  combo: { ok: true, rows: 11604, l1_patterns: 136, l1l2_patterns: 402 },
}]
const tasks = [
  {
    id: 'task_a', name: '11 月账', kinds: ['ledger'], datasets: taskDatasets,
    combo: { ok: true, rows: 11604, l1_patterns: 136, l1l2_patterns: 402 },
    session: 'session-abc',
    runs: {
      cleaning: { job_id: 'j1', status: 'done' },
      cashflow: { job_id: 'j2', status: 'awaiting_review', awaiting: 'review_bucket' },
      contra: { job_id: 'j3', status: 'failed' },
    },
  },
  {
    id: 'task_b', name: '全年账', kinds: ['ledger'],
    datasets: [{ ...taskDatasets[0], files: [{ filename: '序时账-全年.xlsx', file: '/tmp/序时账-全年.xlsx' }] }],
    combo: { ok: true, rows: 64255, l1_patterns: 214, l1l2_patterns: 880 }, runs: {},
  },
]
const env = {
  ready: { basic: true, model: true }, pythonVersion: '3.13.5',
  venv: { exists: true }, packages: { torch: { version: '2.13.0+cu126' } }, torchCuda: '12.6',
}
const stateOf = (feature, task = tasks[0]) => I.featureState(t, feature, { env, task, features, kinds })
const api = { get: async () => ({}), post: async () => ({}) }

// 资料 / 功能是同一块板上的两行：区块标题 + 4 列格子（和 Workbench 里的组装一致）
const gridOf = (items, task) => renderToStaticMarkup(React.createElement('section', { className: 'jw-board' },
  React.createElement('div', { className: 'jw-board-head' },
    React.createElement('div', { className: 'jw-section' }, '功能')),
  React.createElement('div', { className: 'jw-grid' },
    items.map((feature) => React.createElement(I.FeatureTile, {
      key: feature.id, feature, state: stateOf(feature, task), active: false, onOpen() {},
    })))))

// 功能卡按声明顺序排成一格；缺资料/缺依赖由卡片自己说
const envc = renderToStaticMarkup(React.createElement(I.EnvCard, { t, env, onOpen() {} }))
const side = renderToStaticMarkup(React.createElement(React.Fragment, null,
  React.createElement(I.TaskRail, {
    kinds, api, t, tasks, features, activeId: 'task_a',
    onChanged: async () => {}, onUse() {}, onOpenFeature() {}, onNew() {}, onError() {},
  })))

const icon = (name, size = 15, className) => renderToStaticMarkup(
  React.createElement(I.Icon, { name, size, className }))

const head = `<div class="jw-head">
  <div class="jw-head-brand">
    <span class="jw-mark" aria-hidden="true">${icon('table', 15)}</span>
    <h2 class="jw-title">会计分录工作台</h2>
    <span class="jw-path" title="D:\\桌面\\公众号\\会计分录测试">D:\\桌面\\公众号\\会计分录测试</span>
  </div>
  <span class="jw-spacer"></span>
  <div class="jw-switcher">${icon('file', 14)}
    <select class="jw-select jw-switcher-select"><option>11 月账</option><option>全年账</option></select>
    ${icon('chevron-down', 13, 'jw-switcher-caret')}</div>
  <button class="jw-btn jw-btn-primary">${icon('plus')}新建工作区</button>
  <button class="jw-btn jw-btn-ghost jw-btn-icon" title="刷新" aria-label="刷新">${icon('refresh')}</button>
  <button class="jw-btn jw-btn-ghost jw-side-toggle" aria-expanded="true">${icon('panel-right')}<span>工作区</span><span class="jw-count">2</span></button>
</div>`

// 深色变体：node _dev/tests/preview_client.mjs --dark
// 两套 token 都是照 DSH 的取值模拟的，真机以 DSH 为准；这里只用来在改样式时
// 提前看到"深色下会不会发光、会不会糊成一片"。
const DARK = process.argv.includes('--dark')
const SUFFIX = DARK ? '_dark' : ''
const LIGHT_TOKENS = `:root{
  --dsw-alias-bg-base:#ffffff;--dsw-alias-bg-layer-1:#ffffff;--dsw-alias-bg-layer-2:#f6f7f8;
  --dsw-alias-label-primary:#1a1d21;--dsw-alias-label-secondary:#6b7280;
  --dsw-alias-border-l1:rgba(26,29,33,.03);--dsw-alias-border-l2:rgba(26,29,33,.07);
  --dsw-alias-brand-primary:#23262b;
  --dsw-alias-state-success-primary:#2f9e5e;--dsw-alias-state-warn-primary:#c98a1a;
  --dsw-alias-state-error-primary:#cf4438;
}`
const DARK_TOKENS = `:root{
  --dsw-alias-bg-base:#14161a;--dsw-alias-bg-layer-1:#1b1e24;--dsw-alias-bg-layer-2:#22262d;
  --dsw-alias-label-primary:#e8eaee;--dsw-alias-label-secondary:#9aa1ad;
  --dsw-alias-border-l1:rgba(232,234,238,.04);--dsw-alias-border-l2:rgba(232,234,238,.08);
  --dsw-alias-brand-primary:#e8eaee;
  --dsw-alias-state-success-primary:#4cb782;--dsw-alias-state-warn-primary:#e0a93a;
  --dsw-alias-state-error-primary:#e2635a;
}`
const TOKENS = DARK ? DARK_TOKENS : LIGHT_TOKENS
const BODY_BG = DARK ? '#14161a' : '#fff'

const shell = (main) => `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<style>
/* 照 DSH 真实主题：边框 token 近乎透明（这正是"看不见线"的根因），
   品牌色接近黑，成功/警告是低饱和的绿与琥珀。预览必须用这一套，否则看不出问题。 */
${TOKENS}
body{margin:0;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:${BODY_BG}}
/* 宿主（DSH）全局是 border-box；预览不带 reset 就会把 max-width/min-height 算错 */
*,*::before,*::after{box-sizing:border-box}
${css}
/* 放在上面那坨页面样式之后：client.js 的 .jw-root 是 height:100%（宿主撑高），这里替它撑 */
.jw-root{height:100vh}
/* 截图要稳定：入场动画从 opacity:0 起步，无头浏览器抢在动画前拍就一片空白 */
.jw-root *,.jw-root *::before,.jw-root *::after{animation:none!important}
</style></head><body>
<div class="jw-root">${head}
  <div class="jw-split">
    <main class="jw-main">${main}</main>
    <div class="jw-gutter"></div>
    <aside class="jw-side" style="width:288px">${side}</aside>
  </div>
</div></body></html>`

// 首页 = 环境 + 资料 + 功能（真实组件，顺序和 Workbench 里 push 的一致）
const panel = renderToStaticMarkup(React.createElement(I.DatasetPanel, {
  t, task: tasks[0], kinds, busy: false, onAdd() {}, onRecalc() {},
}))
const home = shell(`${envc}${panel}${gridOf(features)}`)
const out = join(process.env.TEMP || '/tmp', `jw_preview${SUFFIX}.html`)
writeFileSync(out, home, 'utf8')
console.log(out)

// ── 空工作区的首页：新建完就落在这里，资料卡必须给一个明确的下一步 ──
const emptyTask = { id: 'task_new', name: '12 月账', datasets: [], kinds: [], runs: {} }
const panelEmpty = renderToStaticMarkup(React.createElement(I.DatasetPanel, {
  t, task: emptyTask, kinds, busy: false, onAdd() {}, onRecalc() {},
}))
const outEmpty = join(process.env.TEMP || '/tmp', `jw_preview_empty${SUFFIX}.html`)
writeFileSync(outEmpty, shell(`${envc}${panelEmpty}${gridOf(features, emptyTask)}`), 'utf8')
console.log(outEmpty)

// ── 资料卡：三种资料并排（真实情况也就这几种），多出来的一格是「加资料」──
const richTask = {
  id: 'task_rich', name: '11', kinds: ['ledger', 'bank', 'purchase'],
  datasets: [
    {
      kind: 'ledger', files: [{ filename: '0.序时账.xlsx', file: '/tmp/a.xlsx' }],
      mapping: { voucher_id: '凭证号', date: '日期', subject_l1: '一级科目', subject_l2: '明细科目',
        summary: '摘要', debit: '借方', credit: '贷方', maker: '制单人' },
      combo: { ok: true, rows: 64255, l1_patterns: 214, l1l2_patterns: 880 },
    },
    {
      kind: 'bank',
      files: Array.from({ length: 12 }, (_, i) => ({
        filename: `${i + 1}月流水.xlsx`, file: `/tmp/b${i}.xlsx`,
      })),
      mapping: { tx_date: '交易日期', account: '账号', counterparty: '交易方',
        income: '收入', expense: '支出' },
    },
    {
      kind: 'purchase', files: [{ filename: '采购明细.xlsx', file: '/tmp/c.xlsx' }],
      mapping: { item: '物料', qty: '数量', price: '单价' },
    },
  ],
  runs: {},
}
const panelRich = renderToStaticMarkup(React.createElement(I.DatasetPanel, {
  t, task: richTask, kinds, busy: false, onAdd() {},
}))
const out6 = join(process.env.TEMP || '/tmp', `jw_preview_data${SUFFIX}.html`)
writeFileSync(out6, shell(`${envc}${panelRich}${gridOf(features, richTask)}`), 'utf8')
console.log(out6)

const STAGES = [
  { id: 'read', title: '读表与字段识别', status: 'done', elapsed: 0.7 },
  { id: 'clean', title: '业务分类', status: 'done', elapsed: 9.74 },
  { id: 'review_bucket', title: '复核业务分类（中/低置信）', status: 'awaiting', count: 29 },
  { id: 'export', title: '写回并导出', status: 'pending' },
]

// ── 第二张：点进某个功能之后（阶段链 + 复核表），宽度最吃紧的那一屏 ──
const detail = renderToStaticMarkup(React.createElement(React.Fragment, null,
  React.createElement(I.Detail, {
    title: '序时账清洗', hint: '模型判业务桶（24 类）+ 四类硬约束', t, onBack() {},
  }),
  React.createElement(I.JobView, {
    api, t, busy: false, chain: STAGES, onDecide() {}, onWaive() {}, onWake() {}, onResume() {},
    job: {
      job_id: '20261113_021117_9b1529', feature: 'cleaning', feature_name: '序时账清洗',
      status: 'awaiting_review', input: { filename: '序时账1.xlsx' },
      created_at: '2026-11-13 02:11',
      stages: [
        { id: 'read', title: '读表与字段识别', status: 'done', elapsed: 0.7 },
        { id: 'clean', title: '业务分类', status: 'done', elapsed: 9.74 },
        { id: 'review_bucket', title: '复核业务分类（中/低置信）', status: 'awaiting', count: 29 },
        { id: 'export', title: '写回并导出', status: 'pending' },
      ],
    },
    review: {
      stage: 'review_bucket', key_name: '凭证号', total: 29, help: '',
      value_enum: ['销售', '采购', '费用', '单位往来', '员工借支'],
      items: [
        {
          key: '2025年1月-记-0025号', 为什么要看: '置信度中（0.5198）',
          模型桶: '员工借支', 置信度: '中', 校准概率: 0.5198,
          科目: '销售费用、其他应收款', 金额: 44.77,
          摘要: '01/08邓梦霞报销胡春霞招待费，冲备用金',
          分录: ['销售费用 借 44.77', '其他应收款 贷 44.77'],
        },
        {
          key: '2025年1月-记-0037号', 为什么要看: '方向冲突：费用桶却收到钱',
          模型桶: '费用', 置信度: '高', 校准概率: 0.9123,
          科目: '管理费用、银行存款', 金额: 273.1,
          摘要: '01/17 退回多付的办公费',
          分录: ['管理费用 借 273.10（3 笔）', '银行存款 贷 273.10'],
        },
      ],
      submitted: {},
    },
  })))

const out2 = join(process.env.TEMP || '/tmp', `jw_preview_detail${SUFFIX}.html`)
writeFileSync(out2, shell(detail), 'utf8')
console.log(out2)

// ── 第三张：新建工作区（空）+ 加资料（真实组件，不是手搭的静态 HTML）──
const create = renderToStaticMarkup(React.createElement(I.WorkspaceCreate, {
  api, t, onCreated: async () => {}, onCancel() {}, onError() {}, setBusy() {}, busy: false,
}))
const addForm = renderToStaticMarkup(React.createElement(I.DatasetAdd, {
  api, t, kinds, features, task: richTask, initialKind: '',
  onCreated: async () => {}, onCancel() {}, onError() {}, setBusy() {}, busy: false,
}))
const page = `<div class="jw-stack">${create}${panel}${addForm}</div>`
const out3 = join(process.env.TEMP || '/tmp', `jw_preview_create${SUFFIX}.html`)
writeFileSync(out3, shell(page), 'utf8')
console.log(out3)
// 单看"加资料"页：工作区里已经有三份资料（流水 12 个文件），行内统计不能被挤扁
const outAdd = join(process.env.TEMP || '/tmp', `jw_preview_add${SUFFIX}.html`)
writeFileSync(outAdd, shell(addForm), 'utf8')
console.log(outAdd)

// ── 第四张：扫完之后配字段。preset.groups 是 v8 的预览入口：把扫出来的组直接摆出来，
// 真实流程不传。流水那组故意给 12 张表、其中一张待确认——这正是会把页面拉长的场景。 ──
const LEDGER_COLS = ['凭证号', '制单日期', '一级科目', '明细科目', '摘要',
  '借方金额', '贷方金额', '制单人']
const BANK_COLS = ['交易日', '账号', '交易方', '收入金额', '支出金额', '余额', '摘要']
const LEDGER_SAMPLES = [
  ['2025年1月-记-0001', '2025-01-03', '银行存款', '银行存款-基本户', '收货款', '12000.00', '', '张三'],
  ['2025年1月-记-0002', '2025-01-04', '应收账款', '应收账款-客户A', '销售商品', '', '12000.00', '张三'],
]
const BANK_SAMPLES = [
  ['2025-01-03', '755918593110000', '某某科技有限公司', '12000.00', '', '35210.55', '货款'],
  ['2025-01-04', '755918593110000', '某某物流有限公司', '', '800.00', '34410.55', '运费'],
]
const sheetOf = (file, name, columns, samples, extra = {}) => ({
  file, path: `/tmp/${file}`, name, header_row: 3, header_rows: 1,
  include: true, hidden: false, columns, samples, confident: true,
  reason: '', read_row: 3, ...extra,
})
const groupOf = (o) => ({
  id: o.id, group: 0, signature: `sig-${o.id}`, columns: o.columns, sheets: o.sheets,
  kind: o.kind || '', mapping: o.mapping || {}, sources: o.sources || {},
  accounts: o.accounts || [], account_conflict: false,
  direction: o.direction || null, direction_conflict: false,
  party: o.party || null, party_conflict: false,
  required: o.required || [], required_labels: o.requiredLabels || [],
  optional: o.optional || [], optional_labels: o.optionalLabels || [],
  expanded: true, sheetsOpen: false, optionalOpen: false, error: '',
})

const ledgerGroup = groupOf({
  id: 'g-ledger', kind: 'ledger', columns: LEDGER_COLS,
  sheets: [sheetOf('0.序时账.xlsx', '1月', LEDGER_COLS, LEDGER_SAMPLES)],
  mapping: {
    voucher_id: '凭证号', date: '制单日期', subject_l1: '一级科目', subject_l2: '明细科目',
    summary: '摘要', debit: '借方金额', credit: '贷方金额', maker: '制单人',
  },
  required: ['voucher_id', 'date', 'subject_l1', 'subject_l2', 'summary', 'debit', 'credit', 'maker'],
  requiredLabels: ['凭证号', '日期', '一级科目', '明细科目', '摘要', '借方', '贷方', '制单人'],
  optional: ['period', 'subject_code', 'currency'],
  optionalLabels: ['会计期间', '科目编码', '币别'],
})
const bankGroup = groupOf({
  id: 'g-bank', kind: 'bank', columns: BANK_COLS,
  sheets: Array.from({ length: 12 }, (_, i) => sheetOf(
    '0.招行流水.xlsx', `${i + 1}月`, BANK_COLS, BANK_SAMPLES,
    i === 1 ? { confident: false, header_row: 4, read_row: 3 } : {})),
  mapping: {
    tx_date: '交易日', account: '账号', counterparty: '交易方',
    income: '收入金额', expense: '支出金额',
  },
  accounts: [{ value: '755918593110000', label: '银行账号' }],
  direction: { column: '交易类型', income: ['来账'], expense: ['往账'] },
  party: { by: '交易类型', income: '付款人名称', expense: '收款人名称' },
  required: ['tx_date', 'account', 'counterparty', 'income', 'expense'],
  requiredLabels: ['交易日期', '银行账号', '交易方', '收入', '支出'],
  optional: ['summary', 'serial_no', 'balance'],
  optionalLabels: ['摘要', '流水号', '余额'],
})
const stagedMany = {
  files: [
    { name: '0.序时账.xlsx', path: '/tmp/0.序时账.xlsx' },
    { name: '0.招行流水.xlsx', path: '/tmp/0.招行流水.xlsx' },
  ],
}

const setupView = renderToStaticMarkup(React.createElement(I.DatasetAdd, {
  api, t, kinds, features, task: emptyTask,
  preset: { staged: stagedMany, groups: [ledgerGroup, bankGroup] },
  onCreated: async () => {}, onCancel() {}, onError() {}, setBusy() {}, busy: false,
}))
const out4 = join(process.env.TEMP || '/tmp', `jw_preview_setup${SUFFIX}.html`)
writeFileSync(out4, shell(setupView), 'utf8')
console.log(out4)

// ── 第五张：科目对不上，先对一遍 ──
const standard = ['银行存款', '其他应收款', '管理费用', '销售费用', '应付账款']
const alignView = renderToStaticMarkup(React.createElement(I.DatasetAdd, {
  api, t, kinds, features, task: tasks[1], initialKind: '',
  preset: {
    align: {
      task: {
        id: 'task_new', name: '11 月账',
        unknown: [
          { name: '中国工商银行基本户', raw_names: ['工行基本户', '工商银行基本户'], vouchers: 12 },
          { name: '邓梦霞', raw_names: ['邓梦霞'], vouchers: 3 },
          { name: '临时科目', raw_names: ['临时科目'], vouchers: 1 },
        ],
        standard,
      },
      standard,
      picks: {},
    },
  },
  onCreated: async () => {}, onCancel() {}, onError() {}, setBusy() {}, busy: false,
}))
const out5 = join(process.env.TEMP || '/tmp', `jw_preview_align${SUFFIX}.html`)
writeFileSync(out5, shell(alignView), 'utf8')
console.log(out5)

// ── 第六张：AI 上传（扫描完 / analyzing / proposed）+ 改字段配置 ──
const aiScan = {
  groups: [
    { id: 'g-ledger', group: 0, signature: 'sig-ledger', columns: LEDGER_COLS, count: 1 },
    { id: 'g-bank', group: 1, signature: 'sig-bank', columns: BANK_COLS, count: 12 },
    { id: 'g-note', group: 2, signature: 'sig-note', columns: ['本文件说明'], count: 1 },
  ],
  sheets: [
    { file: '0.序时账.xlsx', sheet: '1月', header_row: 3, header_rows: 1, hidden: false,
      confident: true, columns: LEDGER_COLS, rows_head: 2, samples: LEDGER_SAMPLES,
      reason: '', error: '', group: 0, group_id: 'g-ledger' },
    ...Array.from({ length: 12 }, (_, i) => ({
      file: '0.招行流水.xlsx', sheet: `${i + 1}月`, header_row: 3, header_rows: 1,
      hidden: false, confident: i !== 1, columns: BANK_COLS, rows_head: 2,
      samples: BANK_SAMPLES, reason: '', error: '', group: 1, group_id: 'g-bank',
    })),
    { file: '0.序时账.xlsx', sheet: '说明', header_row: 0, header_rows: 1, hidden: false,
      confident: false, columns: ['本文件说明'], rows_head: 2, samples: [],
      reason: '', error: '', group: 2, group_id: 'g-note' },
  ],
}
const aiProps = (preset) => ({
  ai: true, api, t, kinds, features, task: emptyTask, preset,
  onCreated: async () => {}, onCancel() {}, onError() {}, setBusy() {}, busy: false,
})
const aiScannedView = renderToStaticMarkup(React.createElement(I.DatasetAdd, aiProps({
  aiBatch: 'b_1234abcd', aiDir: '/tmp/uploads/b_1234abcd', aiStatus: 'scanned',
  staged: stagedMany, scan: aiScan, groups: [],
})))
const aiAnalyzingView = renderToStaticMarkup(React.createElement(I.DatasetAdd, aiProps({
  aiBatch: 'b_1234abcd', aiDir: '/tmp/uploads/b_1234abcd', aiStatus: 'analyzing',
  staged: stagedMany, scan: aiScan, aiPrompt: '工作区「11 月账」…（复制给 AI 的指令）',
})))
const aiLedger = {
  ...ledgerGroup, aiNote: '表头第 4 行；建议作为序时账', aiBase: { kind: 'ledger', mapping: ledgerGroup.mapping },
  history: [{ kind: 'ledger', mapping: ledgerGroup.mapping, source: 'ai-confirmed', hits: 2 }],
  synthetic: [],
}
const aiNote = groupOf({
  id: 'g-note', kind: '', columns: ['本文件说明'],
  sheets: [sheetOf('0.序时账.xlsx', '说明', ['本文件说明'], [])],
})
const aiProposedView = renderToStaticMarkup(React.createElement(I.DatasetAdd, aiProps({
  aiBatch: 'b_1234abcd', aiDir: '/tmp/uploads/b_1234abcd', aiStatus: 'proposed',
  staged: stagedMany, scan: aiScan,
  groups: [
    aiLedger,
    { ...bankGroup, aiNote: '12 个月流水同一组', history: [] },
    { ...aiNote, aiIgnored: true, aiNote: '说明页，忽略' },
  ],
  aiState: {
    proposal: { groups: [] },
    validation: { ok: true, warnings: [{ message: '1 张表头置信度低，请核对' }] },
  },
})))
const configView = renderToStaticMarkup(React.createElement(I.ConfigEdit, {
  api, t, kinds, task: { ...richTask, config_rev: 2 }, busy: false, setBusy() {},
  onSaved: async () => {}, onCancel() {}, onError() {},
  preset: {
    rows: [{
      key: 'g-ledger', id: 'g-ledger', kind: 'ledger', columns: LEDGER_COLS,
      mapping: { ...ledgerGroup.mapping },
      required: ledgerGroup.required, requiredLabels: ledgerGroup.requiredLabels,
      optional: ledgerGroup.optional || [], optionalLabels: ledgerGroup.optionalLabels || [],
      autoMapping: { maker: '制单', summary: '摘要' },
      history: [{ kind: 'ledger', mapping: { maker: '制单' }, source: 'ai-confirmed', hits: 2 }],
      sources: {}, synthetic: [], loading: false, error: '',
    }],
  },
}))
const outAi = join(process.env.TEMP || '/tmp', `jw_preview_ai${SUFFIX}.html`)
writeFileSync(outAi, shell(`<div class="jw-stack">${aiScannedView}${aiAnalyzingView}${aiProposedView}${configView}</div>`), 'utf8')
console.log(outAi)

// ── 环境配置页：五步状态 + 已安装内容管理 + 日志，是全站最长的一页 ──
// 交互态（删除确认、正在清理）靠把 useState 的初值换掉来拍：真组件、真样式，
// 只改初值，不往 client.js 里加预览专用的 props。
const TMP = process.env.TEMP || '/tmp'
const MB = 1024 * 1024
const seedClient = async (name, patches) => {
  let src = readFileSync(CLIENT, 'utf8')
  for (const [from, to] of patches) {
    const hits = src.split(from).length - 1
    if (hits !== 1) throw new Error(`预览种子应只出现一次，实际 ${hits} 次：${from}`)
    src = src.replace(from, to)
  }
  const file = join(TMP, `jw_client_${name}.js`)
  writeFileSync(file, src, 'utf8')
  let cap = null
  globalThis.window = { __ModuleLoader__: { load(spec) { cap = spec } } }
  await import(pathToFileURL(file).href)
  if (!cap) throw new Error('种子版 client.js 没有调用 __ModuleLoader__.load')
  return cap.factory((n) => React)
}
const envFull = {
  ...env,
  repo: 'D:\\桌面\\公众号\\会计分录测试',
  blockers: [],
  checkedAt: '2026-12-17T13:00:00.000Z',
  steps: [
    { id: 'python', label: 'Python 解释器', ok: true, detail: 'v3.13.5 · C:\\Python313\\python.exe', hint: '' },
    { id: 'venv', label: '虚拟环境（venv）', ok: true,
      detail: 'C:\\Users\\11033\\AppData\\Roaming\\dsh-auditor\\venv', hint: '' },
    { id: 'base', label: '基础依赖', ok: true, detail: '5 个包齐', hint: '' },
    { id: 'nn', label: '模型依赖', ok: true, detail: 'torch 2.16.0+cpu · CPU 版', hint: '' },
    { id: 'model', label: '模型文件', ok: true, detail: 'daijiaoshou/hajishou-V2.0', hint: '' },
  ],
  modes: {
    cpu: { ready: true, detail: 'torch CPU 版（约 122MB，装完 540MB）' },
    gpu: { ready: false, detail: 'torch CUDA 版（约 2.4GB；当前是 CPU 版，装 CUDA 版才能用显卡）' },
  },
  mirrors: [
    { id: 'aliyun', name: '阿里云镜像' },
    { id: 'tsinghua', name: '清华镜像' },
    { id: 'pypi', name: 'PyPI 官方' },
  ],
}
const inventoryFull = {
  checkedAt: '2026-12-17T13:00:00.000Z',
  totalBytes: 1730 * MB,
  components: [
    { id: 'python', label: 'Python 解释器', installed: false, ready: true, managed: false,
      deletable: false, detail: 'Python 3.13.5', path: 'C:\\Python313\\python.exe', bytes: null,
      blockedReason: '' },
    { id: 'venv', label: '虚拟环境', installed: true, ready: true, managed: true,
      deletable: true, detail: 'C:\\Users\\11033\\AppData\\Roaming\\dsh-auditor\\venv',
      path: 'C:\\Users\\11033\\AppData\\Roaming\\dsh-auditor\\venv',
      bytes: 1108 * MB, blockedReason: '' },
    { id: 'base', label: '基础依赖', installed: true, ready: true, managed: true,
      deletable: false, detail: '5 个包齐', path: '', bytes: null,
      blockedReason: '模型依赖已经安装并依赖这些基础包：请先删除模型依赖（或整个虚拟环境），再删除基础依赖。' },
    { id: 'nn', label: '模型依赖', installed: true, ready: true, managed: true,
      deletable: true, detail: 'torch 2.16.0+cpu · CPU 版', path: '', bytes: null, blockedReason: '' },
    { id: 'model', label: '模型文件', installed: true, ready: true, managed: true,
      deletable: true, detail: 'daijiaoshou/hajishou-V2.0',
      path: 'C:\\Users\\11033\\AppData\\Roaming\\dsh-auditor\\engine\\core\\nn\\_storage',
      bytes: 622 * MB, blockedReason: '' },
  ],
}
const envPartial = {
  ...envFull,
  ready: { basic: false, model: false },
  steps: [
    { id: 'python', label: 'Python 解释器', ok: true,
      detail: 'v3.13.5 · C:\\Users\\11033\\AppData\\Roaming\\dsh-auditor\\python\\python.exe', hint: '' },
    { id: 'venv', label: '虚拟环境（venv）', ok: false, detail: '还没有 venv', hint: '' },
    { id: 'base', label: '基础依赖', ok: false, detail: '缺 pyarrow、openpyxl', hint: '' },
    { id: 'nn', label: '模型依赖', ok: false, detail: '缺 torch', hint: '' },
    { id: 'model', label: '模型文件', ok: false, detail: '缺 finance_classifier.pt', hint: '' },
  ],
  modes: {
    cpu: { ready: false, detail: 'torch CPU 版（约 122MB，装完 540MB）' },
    gpu: { ready: false, detail: 'torch CUDA 版（约 2.4GB；当前是 CPU 版，装 CUDA 版才能用显卡）' },
  },
}
const inventoryPartial = {
  totalBytes: 64 * MB,
  components: [
    { id: 'python', installed: true, ready: true, managed: true, deletable: true,
      detail: 'Python 3.13.5', path: 'C:\\Users\\11033\\AppData\\Roaming\\dsh-auditor\\python',
      bytes: 64 * MB, blockedReason: '' },
    { id: 'venv', installed: false, ready: false, managed: false, deletable: false,
      detail: '还没有 venv', path: 'C:\\Users\\11033\\AppData\\Roaming\\dsh-auditor\\venv',
      bytes: null, blockedReason: '' },
    { id: 'base', installed: false, ready: false, managed: false, deletable: false,
      detail: '缺 pyarrow、openpyxl', path: '', bytes: null, blockedReason: '',
      installBlockedReason: '还没有可用的虚拟环境：先创建或修复虚拟环境，再装基础依赖。' },
    { id: 'nn', installed: false, ready: false, managed: false, deletable: false,
      detail: '缺 torch', path: '', bytes: null, blockedReason: '',
      installBlockedReason: '还没有可用的虚拟环境：先创建或修复虚拟环境，再装模型依赖。' },
    { id: 'model', installed: true, ready: false, managed: true, deletable: true,
      detail: '缺 finance_classifier.pt',
      path: 'C:\\Users\\11033\\AppData\\Roaming\\dsh-auditor\\engine\\core\\nn\\_storage',
      bytes: 512 * MB, blockedReason: '',
      installBlockedReason: '模型依赖还没装齐：先装模型依赖（含 modelscope），再下载模型。' },
  ],
}
// 真页面上环境页外面套着 Detail（返回 + 标题），预览照着套，别只拍里层
const envPage = (mod, props) => renderToStaticMarkup(React.createElement(I.Detail, {
  title: t('envTab'), t, onBack() {},
}, React.createElement(mod.EnvPanel, { api, t, onReload() {}, onError() {}, ...props })))
const outEnv = join(TMP, `jw_preview_env${SUFFIX}.html`)
writeFileSync(outEnv, shell(envPage(I, { env: envFull, initialInventory: inventoryFull })), 'utf8')
console.log(outEnv)
const outEnvPartial = join(TMP, `jw_preview_env_partial${SUFFIX}.html`)
writeFileSync(outEnvPartial, shell(envPage(I, { env: envPartial, initialInventory: inventoryPartial })), 'utf8')
console.log(outEnvPartial)

// 删除确认展开：点「删除」之后的那一屏
const seededDelete = await seedClient('delete', [
  ["const [manageConfirm, setManageConfirm] = useState('')",
    "const [manageConfirm, setManageConfirm] = useState('delete:model')"],
])
const outEnvDelete = join(TMP, `jw_preview_env_delete${SUFFIX}.html`)
writeFileSync(outEnvDelete, shell(envPage(seededDelete.__internals, {
  env: envFull, initialInventory: inventoryFull,
})), 'utf8')
console.log(outEnvDelete)

// 正在清理：任务条 + 日志
const runningTask = {
  id: 't1', action: 'remove:model', target: 'model',
  label: '删除模型文件（约 622.0 MB）', status: 'running', cancellable: false,
  log: [
    '删除 C:\\Users\\11033\\AppData\\Roaming\\dsh-auditor\\engine\\core\\nn\\_storage（约 622.0 MB）…',
  ],
}
const seededRunning = await seedClient('running', [
  ['const [task, setTask] = useState(null)',
    `const [task, setTask] = useState(${JSON.stringify(runningTask)})`],
])
const outEnvRunning = join(TMP, `jw_preview_env_running${SUFFIX}.html`)
writeFileSync(outEnvRunning, shell(envPage(seededRunning.__internals, {
  env: envFull, initialInventory: inventoryFull,
})), 'utf8')
console.log(outEnvRunning)

// ── 定制实验：会话自动落盘，页面只是账本 / 人工复核台 / 交付页 ──
// 列表态、详情态都要拍：状态种子直接换 LabSpace 的 useState 初值，真组件真样式。
const labApi = { get: async () => ({}), post: async () => ({}), labDownloadUrl: () => '#' }
const labShell = (main) => `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<style>
${TOKENS}
body{margin:0;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:${BODY_BG}}
*,*::before,*::after{box-sizing:border-box}
${css}
.jw-root{height:100vh}
.jw-root *,.jw-root *::before,.jw-root *::after{animation:none!important}
</style></head><body>${main}</body></html>`
const labPage = (mod) => renderToStaticMarkup(React.createElement(mod.LabSpace, {
  api: labApi, onJournal() {},
}))
const LAB_STATE_LINES = [
  "      const [labs, setLabs] = useState([])",
  "      const [lessons, setLessons] = useState([])",
  "      const [selectedId, setSelectedId] = useState('')",
  "      const [detail, setDetail] = useState(null)",
  "      const [loading, setLoading] = useState(true)",
].join('\n')
// 清单以外的开关（筛选、翻版、展开目标、技术细节、删除确认）按需单独打种子
const LAB_EXTRA_DEFAULT = {
  filter: "'all'", subId: "''", goalOpen: 'false', showTech: 'false',
  confirmDelete: 'false', confirmLesson: "''",
}
const seedLab = async (name, { labs = [], lessons = [], id = '', detail = null, ...extra }) => {
  const seeded = [
    `      const [labs, setLabs] = useState(${JSON.stringify(labs)})`,
    `      const [lessons, setLessons] = useState(${JSON.stringify(lessons)})`,
    `      const [selectedId, setSelectedId] = useState(${JSON.stringify(id)})`,
    `      const [detail, setDetail] = useState(${JSON.stringify(detail)})`,
    '      const [loading, setLoading] = useState(false)',
  ].join('\n')
  const patches = [[LAB_STATE_LINES, seeded]]
  for (const [key, value] of Object.entries(extra)) {
    const fallback = LAB_EXTRA_DEFAULT[key]
    if (fallback === undefined) throw new Error(`未知的实验状态种子：${key}`)
    const setter = `set${key[0].toUpperCase()}${key.slice(1)}`
    patches.push([
      `      const [${key}, ${setter}] = useState(${fallback})`,
      `      const [${key}, ${setter}] = useState(${JSON.stringify(value)})`,
    ])
  }
  const mod = await seedClient(name, patches)
  return mod.__internals
}

const LAB_ROOT = 'D:\\桌面\\公众号\\会计分录测试\\_storage_jobs\\.labs'
const labSummary = (o) => ({
  origin: 'custom', session_id: 'sess_9f2a41c7', acceptance_version: 1, ...o,
})
const labsFixture = [
  labSummary({
    id: 'lab_3f2a9c1d', name: '11 月序时账按业务类型归并并出异常清单',
    goal: '把 11 月序时账按业务类型归并，输出一张「业务类型 × 金额」汇总表；同一笔业务被拆成多行的异常凭证单独列出来，附凭证号和金额。',
    status: 'accepted', source_count: 2, submission_count: 2,
    created_at: '2026-12-22T09:30:15Z', updated_at: '2026-12-22T10:12:44Z',
  }),
  labSummary({
    id: 'lab_7b41e0aa', name: '核对招行流水与序时账的差额',
    goal: '招行 11 月流水和序时账对不上，帮我把差额一笔笔找出来，说明每笔差在哪。',
    status: 'needs_review', source_count: 3, submission_count: 1,
    created_at: '2026-12-23T14:22:33Z', updated_at: '2026-12-23T15:02:10Z',
  }),
  labSummary({
    id: 'lab_c90d5e77', name: '从采购明细算物料成本',
    goal: '按采购明细里的物料、数量、单价算出每个物料的加权平均成本，出一张成本表。',
    status: 'in_progress', source_count: 1, submission_count: 0, acceptance_version: 0,
    created_at: '2026-12-24T10:15:00Z', updated_at: '2026-12-24T10:15:00Z',
  }),
  labSummary({
    id: 'lab_51aa8f30', name: '固定资产折旧重算',
    goal: '按卡片上的购置日期和残值率重算今年折旧，和账上已提的折旧对比。',
    status: 'rejected', source_count: 1, submission_count: 2,
    created_at: '2026-12-20T16:40:00Z', updated_at: '2026-12-21T09:05:12Z',
  }),
]
const lessonsFixture = [
  {
    id: 'lesson_01', statement: '汇总表金额合计必须等于序时账借方合计（容差 0.01）',
    applies_to: '金额汇总类交付', title: '11 月业务类型归并', method: 'check',
    source: { lab_id: 'lab_3f2a9c1d', lab_name: '11 月序时账按业务类型归并并出异常清单' },
  },
  {
    id: 'lesson_02', statement: '差额必须能定位到具体凭证或流水行，不能只给总数',
    applies_to: '核对类交付', title: '招行流水与序时账差额', method: 'review',
    source: { lab_id: 'lab_7b41e0aa', lab_name: '核对招行流水与序时账的差额' },
  },
]

// 详情一：两版提交，第一版被驳回、第二版通过——回执、样本、下载件、沉淀入口都在这
const detailAccepted = {
  ...labsFixture[0],
  work_dir: `${LAB_ROOT}\\lab_3f2a9c1d\\work`,
  sources: [
    { id: 'src_1', name: '0.序时账11月.xlsx', version: 1, bytes: 1843200,
      sha256: '3f2a9c1d7b41e0aac90d5e7751aa8f30',
      path: `${LAB_ROOT}\\lab_3f2a9c1d\\sources\\0.序时账11月.xlsx`,
      origin: { kind: 'file', session_id: 'sess_9f2a41c7', message_id: 'm_01',
        attachment_id: 'att_88f1', original_name: '0.序时账11月.xlsx' } },
    { id: 'src_2', name: '业务类型对照表.xlsx', version: 2, bytes: 24576,
      sha256: '9c1d7b41e0aac90d5e7751aa8f31',
      path: `${LAB_ROOT}\\lab_3f2a9c1d\\sources\\业务类型对照表.xlsx`,
      origin: { kind: 'local_path', local_path: 'D:\\资料\\业务类型对照表.xlsx' } },
  ],
  input_errors: [],
  acceptance: {
    title: '11 月业务类型归并', version: 1, status: 'self_authored',
    scope: '只覆盖 11 月序时账里损益类科目的凭证；金额按借方合计口径。',
    notes: '异常凭证只列出来，不替用户解释原因。',
    criteria: [
      { id: 'C1', method: 'check', severity: 'blocking',
        statement: '汇总表金额合计等于序时账借方合计（容差 0.01）' },
      { id: 'C2', method: 'check', severity: 'blocking',
        statement: '每一行都能在业务类型对照表里找到对应类型' },
      { id: 'C3', method: 'check', severity: 'warning',
        statement: '异常凭证条数不超过 200 条' },
    ],
    checker: { file: 'work/check_acceptance.py', sha256: 'e0aac90d5e7751aa8f30c1d7b41' },
  },
  submissions: [
    { id: 's0001', created_at: '2026-12-22T09:58:10Z', status: 'rejected',
      render_exists: false, answer_exists: true,
      receipt: {
        status: 'rejected', created_at: '2026-12-22T09:58:10Z', acceptance_version: 1,
        answer_title: '11 月业务类型汇总（第一版）',
        summary: '按一级科目归并出 14 类，合计 1,284,300.00 元；其中 3 行在对照表里找不到类型。',
        structural_errors: [], passed: 1, blocking: 1, warnings: 1, pending_review: 0,
        criteria: [
          { id: 'C1', method: 'check', severity: 'blocking',
            statement: '汇总表金额合计等于序时账借方合计（容差 0.01）',
            outcome: 'pass', detail: '合计 1,284,300.00 = 序时账借方 1,284,300.00', samples: [] },
          { id: 'C2', method: 'check', severity: 'blocking',
            statement: '每一行都能在业务类型对照表里找到对应类型',
            outcome: 'fail', detail: '有 3 行在对照表里找不到业务类型',
            samples: ['2025年11月-记-0128号 · 其他业务 · 1,200.00',
              '2025年11月-记-0131号 · 其他业务 · 860.00',
              '2025年11月-记-0142号 · 其他业务 · 3,400.00'] },
          { id: 'C3', method: 'check', severity: 'warning',
            statement: '异常凭证条数不超过 200 条',
            outcome: 'warning', detail: '异常凭证 212 条，超过 200 条', samples: [] },
        ],
      } },
    { id: 's0002', created_at: '2026-12-22T10:12:44Z', status: 'accepted',
      render_exists: true, answer_exists: true,
      receipt: {
        status: 'accepted', created_at: '2026-12-22T10:12:44Z', acceptance_version: 1,
        answer_title: '11 月业务类型汇总（第二版）',
        summary: '把 3 行无法归类的凭证并入「待确认」类型，合计仍为 1,284,300.00 元；异常凭证 212 条，已按金额降序排列。',
        structural_errors: [], passed: 2, blocking: 0, warnings: 1, pending_review: 0,
        criteria: [
          { id: 'C1', method: 'check', severity: 'blocking',
            statement: '汇总表金额合计等于序时账借方合计（容差 0.01）',
            outcome: 'pass', detail: '合计 1,284,300.00 = 序时账借方 1,284,300.00', samples: [] },
          { id: 'C2', method: 'check', severity: 'blocking',
            statement: '每一行都能在业务类型对照表里找到对应类型',
            outcome: 'pass', detail: '214 行全部命中（3 行归入「待确认」）', samples: [] },
          { id: 'C3', method: 'check', severity: 'warning',
            statement: '异常凭证条数不超过 200 条',
            outcome: 'warning', detail: '异常凭证 212 条，超过 200 条', samples: [] },
        ],
      } },
  ],
  promoted: [{ criterion_id: 'C1' }],
  library_count: 2,
}

// 详情二：待人工复核——有 review 准则，平台不替人判断
const detailReview = {
  ...labsFixture[1],
  work_dir: `${LAB_ROOT}\\lab_7b41e0aa\\work`,
  sources: [
    { id: 'src_1', name: '招行11月流水.xlsx', version: 1, bytes: 962048,
      sha256: '7b41e0aac90d5e7751aa8f30c1d7b',
      path: `${LAB_ROOT}\\lab_7b41e0aa\\sources\\招行11月流水.xlsx`,
      origin: { kind: 'file', session_id: 'sess_9f2a41c7', message_id: 'm_04',
        attachment_id: 'att_31c2', original_name: '招行11月流水.xlsx' } },
    { id: 'src_2', name: '0.序时账11月.xlsx', version: 1, bytes: 1843200,
      sha256: 'c90d5e7751aa8f30c1d7b41e0aa',
      path: `${LAB_ROOT}\\lab_7b41e0aa\\sources\\0.序时账11月.xlsx`,
      origin: { kind: 'file', session_id: 'sess_9f2a41c7', message_id: 'm_05',
        attachment_id: 'att_31c3', original_name: '0.序时账11月.xlsx' } },
    { id: 'src_3', name: '银行回单照片.png', version: 1, bytes: 412876,
      sha256: '51aa8f30c1d7b41e0aac90d5e77',
      path: `${LAB_ROOT}\\lab_7b41e0aa\\sources\\银行回单照片.png`,
      origin: { kind: 'image', session_id: 'sess_9f2a41c7', message_id: 'm_06',
        attachment_id: 'att_31c4', original_name: '银行回单照片.png' } },
  ],
  input_errors: [],
  acceptance: {
    title: '招行流水与序时账差额核对', version: 1, status: 'self_authored',
    scope: '11 月招行基本户流水 vs 序时账银行存款科目。',
    notes: '差额要能定位到具体一笔；口径不明的留给人工判断。',
    criteria: [
      { id: 'C1', method: 'check', severity: 'blocking',
        statement: '核对覆盖流水全部 318 笔，无遗漏' },
      { id: 'C2', method: 'check', severity: 'blocking',
        statement: '每一笔差额都给出流水行号或凭证号' },
      { id: 'C3', method: 'review', severity: 'blocking',
        statement: '差额原因的说法是否站得住（人工判断）' },
    ],
    checker: { file: 'work/check_diff.py', sha256: 'aac90d5e7751aa8f30c1d7b41e0' },
  },
  submissions: [
    { id: 's0001', created_at: '2026-12-23T15:02:10Z', status: 'needs_review',
      render_exists: true, answer_exists: true,
      receipt: {
        status: 'needs_review', created_at: '2026-12-23T15:02:10Z', acceptance_version: 1,
        answer_title: '11 月招行差额核对结果',
        summary: '318 笔流水里 305 笔能对上，13 笔有差额，合计差额 46,320.00 元；其中 9 笔是手续费，4 笔口径不明。',
        structural_errors: [], passed: 2, blocking: 0, warnings: 0, pending_review: 1,
        criteria: [
          { id: 'C1', method: 'check', severity: 'blocking',
            statement: '核对覆盖流水全部 318 笔，无遗漏',
            outcome: 'pass', detail: '318 / 318 笔已核对', samples: [] },
          { id: 'C2', method: 'check', severity: 'blocking',
            statement: '每一笔差额都给出流水行号或凭证号',
            outcome: 'pass', detail: '13 笔差额都带定位', samples: [] },
          { id: 'C3', method: 'review', severity: 'blocking',
            statement: '差额原因的说法是否站得住（人工判断）',
            outcome: 'review', detail: '等待人工复核：这条是 AI 定义的判断项，未伪装成自动检查。',
            samples: [] },
        ],
      } },
  ],
  promoted: [],
  library_count: 2,
}

// 详情三：刚接单——没有验收、没有提交，还有一个附件没入档
const detailProgress = {
  ...labsFixture[2],
  work_dir: `${LAB_ROOT}\\lab_c90d5e77\\work`,
  sources: [
    { id: 'src_1', name: '采购明细11月.xlsx', version: 1, bytes: 734208,
      sha256: 'c90d5e7751aa8f30c1d7b41e0aac',
      path: `${LAB_ROOT}\\lab_c90d5e77\\sources\\采购明细11月.xlsx`,
      origin: { kind: 'file', session_id: 'sess_9f2a41c7', message_id: 'm_09',
        attachment_id: 'att_77a1', original_name: '采购明细11月.xlsx' } },
  ],
  input_errors: [
    { at: '2026-12-24T10:15:02Z', message: '附件「供应商报价.pdf」未写入原件快照：单个附件超过 128MB' },
  ],
  acceptance: null,
  submissions: [],
  promoted: [],
  library_count: 2,
}

const outLab = join(TMP, `jw_preview_lab${SUFFIX}.html`)
writeFileSync(outLab, labShell(labPage(await seedLab('lab_list', {
  labs: labsFixture, lessons: lessonsFixture,
}))), 'utf8')
console.log(outLab)
const outLabEmpty = join(TMP, `jw_preview_lab_empty${SUFFIX}.html`)
writeFileSync(outLabEmpty, labShell(labPage(await seedLab('lab_empty', {}))), 'utf8')
console.log(outLabEmpty)
const outLabAccepted = join(TMP, `jw_preview_lab_accepted${SUFFIX}.html`)
writeFileSync(outLabAccepted, labShell(labPage(await seedLab('lab_accepted', {
  labs: labsFixture, lessons: lessonsFixture, id: detailAccepted.id, detail: detailAccepted,
}))), 'utf8')
console.log(outLabAccepted)
const outLabReview = join(TMP, `jw_preview_lab_review${SUFFIX}.html`)
writeFileSync(outLabReview, labShell(labPage(await seedLab('lab_review', {
  labs: labsFixture, lessons: lessonsFixture, id: detailReview.id, detail: detailReview,
}))), 'utf8')
console.log(outLabReview)
// 翻到旧版：第一版被驳回，阻断项和样本都在，这一版没有交付件
const outLabOld = join(TMP, `jw_preview_lab_old${SUFFIX}.html`)
writeFileSync(outLabOld, labShell(labPage(await seedLab('lab_old', {
  labs: labsFixture, lessons: lessonsFixture, id: detailAccepted.id, detail: detailAccepted,
  subId: 's0001',
}))), 'utf8')
console.log(outLabOld)

// 长目标默认只给三行；技术细节和删除确认都展开着
const longGoal = `${detailAccepted.goal}\n` + Array.from({ length: 6 }, (_, index) =>
  `补充要求 ${index + 1}：异常凭证按金额降序排列，保留原始凭证号和摘要；同一张凭证拆成多行的合并成一条。`).join('\n')
const outLabTech = join(TMP, `jw_preview_lab_tech${SUFFIX}.html`)
writeFileSync(outLabTech, labShell(labPage(await seedLab('lab_tech', {
  labs: labsFixture, lessons: lessonsFixture, id: detailAccepted.id,
  detail: { ...detailAccepted, goal: longGoal },
  showTech: true, confirmDelete: true,
}))), 'utf8')
console.log(outLabTech)

// 只看「待我判断」
const outLabMine = join(TMP, `jw_preview_lab_mine${SUFFIX}.html`)
writeFileSync(outLabMine, labShell(labPage(await seedLab('lab_mine', {
  labs: labsFixture, lessons: lessonsFixture, filter: 'mine',
}))), 'utf8')
console.log(outLabMine)

const outLabProgress = join(TMP, `jw_preview_lab_progress${SUFFIX}.html`)
writeFileSync(outLabProgress, labShell(labPage(await seedLab('lab_progress', {
  labs: labsFixture, lessons: lessonsFixture, id: detailProgress.id, detail: detailProgress,
}))), 'utf8')
console.log(outLabProgress)
