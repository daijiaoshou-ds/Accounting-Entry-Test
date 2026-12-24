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

// ── 实验区：功能框 → 资产 → 版本。这是现在唯一真实的实验区入口 ──
// （LabSpace 那套任务账本已不在界面里，别再拍它：拍出来的是进不去的页面。）
const expApi = {
  get: async () => ({ assets: [], functions: [] }),
  post: async () => ({}),
  assetDownloadUrl: (id, version, file) => `#${id}-v${version}-${file}`,
}
// 实验区自带整页外壳（jw-root + 顶栏），不套工作台那套左右分栏
const expShell = (main) => `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<style>
${TOKENS}
body{margin:0;font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:${BODY_BG}}
*,*::before,*::after{box-sizing:border-box}
${css}
.jw-root{height:100vh}
.jw-root *,.jw-root *::before,.jw-root *::after{animation:none!important}
</style></head><body>${main}</body></html>`
const EXP_STATE_LINES = [
  "      const [assets, setAssets] = useState([])",
  "      const [functions, setFunctions] = useState([])",
  "      const [loading, setLoading] = useState(true)",
  "      const [functionId, setFunctionId] = useState('')",
  "      const [assetId, setAssetId] = useState('')",
  "      const [viewVersion, setViewVersion] = useState('')",
  "      const [detail, setDetail] = useState(null)",
  "      const [editing, setEditing] = useState(null)",
  "      const [busy, setBusy] = useState('')",
  "      const [error, setError] = useState('')",
  "      const [notice, setNotice] = useState('')",
  "      const [removeConfirm, setRemoveConfirm] = useState(false)",
  "      const [opening, setOpening] = useState(false)",
].join('\n')
const seedExp = async (name, state = {}) => {
  const seeded = [
    `      const [assets, setAssets] = useState(${JSON.stringify(state.assets || [])})`,
    `      const [functions, setFunctions] = useState(${JSON.stringify(state.functions || [])})`,
    `      const [loading, setLoading] = useState(${JSON.stringify(state.loading ?? false)})`,
    `      const [functionId, setFunctionId] = useState(${JSON.stringify(state.functionId || '')})`,
    `      const [assetId, setAssetId] = useState(${JSON.stringify(state.assetId || '')})`,
    `      const [viewVersion, setViewVersion] = useState(${JSON.stringify(state.viewVersion || '')})`,
    `      const [detail, setDetail] = useState(${JSON.stringify(state.detail || null)})`,
    `      const [editing, setEditing] = useState(${JSON.stringify(state.editing || null)})`,
    "      const [busy, setBusy] = useState('')",
    "      const [error, setError] = useState('')",
    "      const [notice, setNotice] = useState('')",
    `      const [removeConfirm, setRemoveConfirm] = useState(${JSON.stringify(!!state.removeConfirm)})`,
    '      const [opening, setOpening] = useState(false)',
  ].join('\n')
  const patches = [[EXP_STATE_LINES, seeded]]
  // 正文页签是 AssetContentView 自己的状态：想拍别的页签就单独打一颗种子
  if (state.tab) {
    patches.push(["      const [tab, setTab] = useState('goal')",
      `      const [tab, setTab] = useState(${JSON.stringify(state.tab)})`])
  }
  const mod = await seedClient(name, patches)
  return mod.__internals
}
const expPage = (mod) => renderToStaticMarkup(React.createElement(mod.ExperimentSpace, {
  api: expApi, onJournal() {}, onStartCustom() {},
}))

const bankContent = {
  purpose: '把银行流水和序时账逐笔对上，剩下对不上的列成差额清单，并说明每一笔差在哪。',
  applicability: '只适用于同一家银行、同一个账户、同一个期间的流水与序时账。跨期、跨账户、含外币的不要外推；流水缺流水号时只能按金额+日期+对方户名匹配，命中率会掉。',
  materials: '① 银行流水：交易日期、账号、对方户名、收入、支出、余额、流水号\n② 序时账：凭证号、日期、科目、摘要、借方、贷方\n③ 银行回单照片（可选）：用来解释口径不明的差额',
  workflow: '1. 先定范围：只取同一账户、同一期间的流水和序时账，期初余额以流水为准。\n2. 口径对齐：流水按收入/支出定方向，序时账按银行存款科目的借/贷定方向；两边都先归到「日期 + 金额 + 对方户名」。\n3. 逐笔匹配：先按流水号精确匹配，再按「同日同额同对方」匹配；一笔流水对应多张凭证、或一张凭证对应多笔流水的，合并成一条并在明细里保留各自的原始行号。\n4. 剩下对不上的进差额清单：每条必须写清是流水有账没有、账有流水没有，还是金额差；差额原因说不清的标成「口径待确认」，不要替用户编原因。\n5. 自检：覆盖恰好一次、方向金额守恒、未分配行必须披露；三条都过了再交付。\n6. 交付：核对明细表 + 差额汇总表；不要把中间候选表给用户。',
  lessons: '同额不等于同一业务：同一天同一金额的收支可能是两笔不同的事，必须结合对方户名和摘要判断。\n\n手续费常在月末集中出现，金额小、笔数多；把它们归到「费用类差额」而不是逐笔让用户确认。\n\n遇到「账有流水没有」且日期在期末的，多半是未达账项，不要直接判成错误；标成未达并说明可能原因。\n\n口径不明的差额不要猜。写清「看不出原因」比编一个像样的解释有用。',
  presentation: {
    tables: [
      { name: 'detail', label: '核对明细', description: '每一笔流水的匹配结果，用户只看这一张',
        columns: [
          { key: 'serial_no', label: '流水号', type: 'text', format: '', note: '' },
          { key: 'tx_date', label: '交易日期', type: 'date', format: 'YYYY-MM-DD', note: '' },
          { key: 'counterparty', label: '对方户名', type: 'text', format: '', note: '' },
          { key: 'amount', label: '金额', type: 'money', format: '0.00', note: '收入为正、支出为负' },
          { key: 'voucher_id', label: '凭证号', type: 'text', format: '', note: '对不上留空' },
          { key: 'result', label: '匹配结果', type: 'text', format: '', note: '已匹配 / 差额 / 未达' },
          { key: 'reason', label: '说明', type: 'text', format: '', note: '差额原因；说不清写口径待确认' },
        ] },
      { name: 'summary', label: '差额汇总', description: '按差额类型汇总，给用户一个总数',
        columns: [
          { key: 'kind', label: '差额类型', type: 'text', format: '', note: '' },
          { key: 'count', label: '笔数', type: 'integer', format: '0', note: '' },
          { key: 'amount', label: '合计金额', type: 'money', format: '0.00', note: '' },
        ] },
    ],
  },
  checks: [
    { id: 'coverage_once', statement: '每条流水恰好出现在核对明细里一次，不重复也不遗漏。' },
    { id: 'amount_balance', statement: '已匹配行的金额合计 = 序时账银行存款借贷净额（容差 0.01）。' },
    { id: 'unassigned_disclosed', statement: '所有未匹配行都出现在差额汇总里，且合计笔数与明细一致。' },
  ],
}
const fnBank = {
  id: 'fn_1234abcd', title: '银行流水匹配', purpose: '把银行流水与账载逐笔对应。',
  asset_count: 2, active_count: 2, archived_count: 0,
  created_at: '2026-12-20T08:00:00.000Z', updated_at: '2026-12-24T09:00:00.000Z',
}
const fnDep = {
  id: 'fn_8765dcba', title: '固定资产折旧重算', purpose: '按卡片重算折旧并与账载比较。',
  asset_count: 1, active_count: 0, archived_count: 1,
  created_at: '2026-12-18T07:00:00.000Z', updated_at: '2026-12-23T08:00:00.000Z',
}
const fnLedger = {
  id: 'fn_55aa77cc', title: '序时账业务归并', purpose: '按业务类型归并序时账并出异常清单。',
  asset_count: 1, active_count: 1, archived_count: 0,
  created_at: '2026-12-22T09:00:00.000Z', updated_at: '2026-12-22T10:12:00.000Z',
}
const assetSummary = (o) => ({
  status: 'active', archived: false, version_count: 1, workflow_chars: 420, lesson_chars: 260,
  table_count: 2, column_count: 10, check_count: 3, created_by: 'ai',
  origin: { lab_id: 'lab_3858ba18', lab_name: '银行流水与账载核对' },
  ...o,
})
const bankAssets = [
  assetSummary({ id: 'ast_aaaa1111', title: '流水逐笔入账核对', function_id: fnBank.id,
    function_title: fnBank.title, current_version: 2, version_count: 2,
    purpose: bankContent.purpose, updated_at: '2026-12-24T09:00:00.000Z' }),
  assetSummary({ id: 'ast_bbbb2222', title: '同客同额分组核对', function_id: fnBank.id,
    function_title: fnBank.title, current_version: 1, table_count: 1, column_count: 3, check_count: 1,
    purpose: '同一天同一金额的收支按对方户名分组，避免两笔不同的事被当成一笔。',
    updated_at: '2026-12-24T08:30:00.000Z' }),
  assetSummary({ id: 'ast_cccc3333', title: '折旧重算方法', function_id: fnDep.id,
    function_title: fnDep.title, status: 'archived', archived: true, current_version: 1,
    purpose: '按卡片上的购置日期和残值率重算今年折旧，与账载已提折旧对比。',
    updated_at: '2026-12-23T08:00:00.000Z' }),
  assetSummary({ id: 'ast_dddd4444', title: '业务类型归并', function_id: fnLedger.id,
    function_title: fnLedger.title, current_version: 1, table_count: 2, column_count: 6, check_count: 2,
    purpose: '按业务类型归并序时账，输出一张汇总表和异常凭证清单。',
    updated_at: '2026-12-22T10:12:00.000Z' }),
]
const bankDetail = (version = 2, archived = false) => ({
  ...bankAssets[0],
  status: archived ? 'archived' : 'active', archived,
  versions: [
    { version: 1, author: 'ai', current: version === 1, created_at: '2026-12-24T08:10:00.000Z',
      note: 'AI 起草：按流水号精确匹配，再按同日同额同对方匹配。', title: '流水逐笔入账核对' },
    { version: 2, author: 'human', current: version === 2, created_at: '2026-12-24T08:50:00.000Z',
      note: '补了「未达账项不要直接判成错误」这条经验。', title: '流水逐笔入账核对' },
  ],
  files: ['SKILL.md', 'references/lessons.md', 'assets/presentation.json', 'checks/contracts.json'],
  selected: {
    version, author: version === 2 ? 'human' : 'ai', current: version === 2,
    created_at: version === 2 ? '2026-12-24T08:50:00.000Z' : '2026-12-24T08:10:00.000Z',
    title: '流水逐笔入账核对', source: { lab_id: 'lab_3858ba18', lab_name: '银行流水与账载核对' },
    content: bankContent,
    note: version === 2 ? '补了「未达账项不要直接判成错误」这条经验。' : 'AI 起草。',
  },
})

const outExp = join(TMP, `jw_preview_exp${SUFFIX}.html`)
writeFileSync(outExp, expShell(expPage(await seedExp('exp_home', {
  functions: [fnBank, fnDep, fnLedger], assets: bankAssets,
}))), 'utf8')
console.log(outExp)
const outExpEmpty = join(TMP, `jw_preview_exp_empty${SUFFIX}.html`)
writeFileSync(outExpEmpty, expShell(expPage(await seedExp('exp_empty', {}))), 'utf8')
console.log(outExpEmpty)
const outExpFn = join(TMP, `jw_preview_exp_fn${SUFFIX}.html`)
writeFileSync(outExpFn, expShell(expPage(await seedExp('exp_fn', {
  functions: [fnBank, fnDep, fnLedger], assets: bankAssets,
  functionId: fnBank.id, assetId: 'ast_aaaa1111', detail: bankDetail(2),
}))), 'utf8')
console.log(outExpFn)
const outExpHistory = join(TMP, `jw_preview_exp_history${SUFFIX}.html`)
writeFileSync(outExpHistory, expShell(expPage(await seedExp('exp_history', {
  functions: [fnBank, fnDep, fnLedger], assets: bankAssets,
  functionId: fnBank.id, assetId: 'ast_aaaa1111', viewVersion: '1', detail: bankDetail(1),
}))), 'utf8')
console.log(outExpHistory)
// 正文页签：交付表这一页最容易臃肿，单独拍一张
const outExpTables = join(TMP, `jw_preview_exp_tables${SUFFIX}.html`)
writeFileSync(outExpTables, expShell(expPage(await seedExp('exp_tables', {
  functions: [fnBank, fnDep, fnLedger], assets: bankAssets,
  functionId: fnBank.id, assetId: 'ast_aaaa1111', detail: bankDetail(2), tab: 'tables',
}))), 'utf8')
console.log(outExpTables)

const outExpArchived = join(TMP, `jw_preview_exp_archived${SUFFIX}.html`)
writeFileSync(outExpArchived, expShell(expPage(await seedExp('exp_archived', {
  functions: [fnBank, fnDep, fnLedger], assets: bankAssets,
  functionId: fnDep.id, assetId: 'ast_cccc3333',
  detail: { ...bankDetail(1, true), id: 'ast_cccc3333', title: '折旧重算方法',
    function_id: fnDep.id, function_title: fnDep.title },
}))), 'utf8')
console.log(outExpArchived)
