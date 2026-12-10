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
const stateOf = (feature) => I.featureState(t, feature, { env, task: tasks[0], features, kinds })
const api = { get: async () => ({}), post: async () => ({}) }

const gridOf = (items) => renderToStaticMarkup(React.createElement('div', { className: 'jw-grid' },
  items.map((feature) => React.createElement(I.FeatureTile, {
    key: feature.id, feature, state: stateOf(feature), active: false, onOpen() {},
  }))))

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
  <button class="jw-btn jw-btn-primary">${icon('plus')}新建任务</button>
  <button class="jw-btn jw-btn-ghost jw-btn-icon" title="刷新" aria-label="刷新">${icon('refresh')}</button>
  <button class="jw-btn jw-btn-ghost jw-side-toggle" aria-expanded="true">${icon('panel-right')}<span>任务</span><span class="jw-count">2</span></button>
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
.jw-root{height:100vh}
${css}
</style></head><body>
<div class="jw-root">${head}
  <div class="jw-split">
    <main class="jw-main">${main}</main>
    <div class="jw-gutter"></div>
    <aside class="jw-side" style="width:288px">${side}</aside>
  </div>
</div></body></html>`

const home = shell(`${envc}${gridOf(features)}`)
const out = join(process.env.TEMP || '/tmp', `jw_preview${SUFFIX}.html`)
writeFileSync(out, home, 'utf8')
console.log(out)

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

// ── 第三张：新建工作区（真实组件，不是手搭的静态 HTML）──
// 第一屏是"这批是什么"：三类资料各一张卡，门槛字段数直接标在卡上。
const create = renderToStaticMarkup(React.createElement(I.TaskCreate, {
  api, t, kinds, features, initialKind: '',
  onCreated: async () => {}, onCancel() {}, onError() {}, setBusy() {}, busy: false,
}))
const addForm = renderToStaticMarkup(React.createElement(I.TaskCreate, {
  api, t, kinds, features, task: tasks[0],
  onCreated: async () => {}, onCancel() {}, onError() {}, setBusy() {}, busy: false,
}))
const page = `<div class="jw-stack">${create}${addForm}</div>`
const out3 = join(process.env.TEMP || '/tmp', `jw_preview_create${SUFFIX}.html`)
writeFileSync(out3, shell(page), 'utf8')
console.log(out3)
