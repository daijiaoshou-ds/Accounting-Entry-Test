const STATUS_ICON = {
  done: '✓',
  skipped: '↷',
  awaiting: '⏸',
  running: '●',
  failed: '✕',
  pending: '○',
}

/** 工具结果的硬上限：再长就该分批（`limit` / `journal_report`）。 */
export const MAX_OUTPUT = 12_000

export function clamp(text) {
  const value = String(text ?? '')
  if (value.length <= MAX_OUTPUT) return value
  return `${value.slice(0, MAX_OUTPUT)}\n…（结果已截断，还有 ${value.length - MAX_OUTPUT} 字；`
    + '调小 limit 或用 journal_report 看汇总）'
}

const num = (value) => (typeof value === 'number' && Number.isFinite(value)
  ? value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
  : '—')

/**
 * 阶段时间线。
 *
 * 状态来自 `state.json`（`jobflow` 每跑完一个阶段写一次），所以这条线跟
 * python 进程不在一起也能看——这正是"进度不用问 Python"的原因。
 */
export function stageLine(stages) {
  if (!Array.isArray(stages) || !stages.length) return '阶段：（还没开始）'
  const parts = stages.map((stage) => {
    const icon = STATUS_ICON[stage.status] || '○'
    let text = `${stage.title} ${icon}`
    if (typeof stage.elapsed === 'number' && stage.elapsed > 0) text += ` ${stage.elapsed}s`
    if (stage.count) text += `（${stage.count} 条）`
    if (stage.note && stage.status !== 'done') text += `「${stage.note}」`
    return text
  })
  return `阶段：${parts.join(' → ')}`
}

export function formatFeatures(payload) {
  const features = payload?.features || []
  const kinds = payload?.kinds || []
  if (!features.length) return '没有注册任何功能。'
  const labelOf = (id) => (kinds.find((item) => item.id === id) || {}).label || id
  const lines = [`可用功能（${features.length}）`]
  if (kinds.length) {
    lines.push('')
    lines.push('资料类型（每个工作区每类最多一份）：')
    for (const kind of kinds) {
      lines.push(`  ${kind.id} · ${kind.label}${kind.many ? '（可多份文件）' : ''}`
        + `；必须字段：${(kind.required || []).join('、') || '（无）'}`
        + `${(kind.optional || []).length ? `；可选：${(kind.optional || []).join('、')}` : ''}`)
    }
  }
  for (const feature of features) {
    lines.push('')
    lines.push(`${feature.id} · ${feature.name}${feature.description ? ` —— ${feature.description}` : ''}`)
    const needs = (feature.needs || []).map(labelOf)
    if (needs.length) lines.push(`  需要资料：${needs.join(' + ')}`)
    for (const [kind, need] of Object.entries(feature.fields || {})) {
      lines.push(`  必须字段（${labelOf(kind)}）：${(need.required || []).join('、') || '（无）'}`)
      if ((need.optional || []).length) {
        lines.push(`  可选字段（${labelOf(kind)}）：${(need.optional || []).join('、')}`)
      }
    }
    const stages = (feature.stages || []).map((stage) => (
      stage.actor === 'ai' ? `${stage.title}(复核)` : `${stage.title}(程序)`
    ))
    lines.push(`  阶段：${stages.join(' → ')}`)
    if ((feature.upstream_required || []).length) {
      lines.push(`  硬依赖（没跑完不能开始）：${feature.upstream_required.join('、')}`)
    }
    if ((feature.upstream_optional || []).length) {
      lines.push(`  可接上游：${feature.upstream_optional.join('、')}（跑完了自动接）`)
    }
  }
  return lines.join('\n')
}

export function formatInspect(payload) {
  // 银行流水核对一次看两份表：各自一段，标签带角色名，别让人以为是一份表的字段
  if (Array.isArray(payload?.inputs)) {
    return payload.inputs.map((item) => formatInspect(item)).join('\n\n')
  }
  const fields = payload?.fields || []
  const gate = payload.gate || {}
  const headerRow = Number(payload.header_row || 0)
  const headerRows = Number(payload.header_rows || 1)
  // 表头不在第一行是要说出来的：行号错了列名全错，人得知道该改哪里
  const where = [
    payload.sheet ? `表 ${payload.sheet}` : '',
    (headerRow > 0 || payload.header_confident === false)
      ? `表头第 ${headerRow + 1} 行${headerRows > 1 ? `（占 ${headerRows} 行）` : ''}`
        + `${payload.header_confident === false ? '（没把握）' : ''}`
      : '',
  ].filter(Boolean).join(' · ')
  const lines = [
    `${payload.filename} · ${num(payload.rows)} 行 · ${(payload.columns || []).length} 列 · 引擎 ${payload.engine || '?'}`
      + (where ? ` · ${where}` : ''),
    '',
    `字段映射（${payload.kind_label || payload.kind || '表'}）`
      + `${(gate.required || []).length ? ` · 必须 ${gate.required.length} 个` : ''}`,
  ]
  for (const field of fields) {
    const mark = field.column ? '✓' : (field.required ? '✗' : '·')
    const required = field.required ? '（必需）' : ''
    lines.push(`  ${mark} ${field.label}${required} ← ${field.column || '（未识别）'}`)
  }
  if ((payload.unmapped || []).length) {
    const rest = payload.unmapped.slice(0, 8).join('、')
    const more = payload.unmapped.length > 8 ? ` 等 ${payload.unmapped.length} 列` : ''
    lines.push('', `没被认领的列（不影响，导出时原样保留）：${rest}${more}`)
  }
  lines.push('')
  if (payload.mapping_complete) {
    lines.push('必须字段都认到了：可以建工作区，也可以直接 journal_start。')
  } else {
    lines.push(`缺必须字段：${(payload.missing_labels || payload.missing || []).join('、')}。`
      + '这些是工作区门槛（缺了建不出来），确认过对应列后，在 journal_start 的 mapping 里指定。')
  }
  return lines.join('\n')
}

export function formatStart(payload) {
  const files = Array.isArray(payload?.inputs) && payload.inputs.length
    ? payload.inputs.map((item) => item.filename).filter(Boolean).join(' + ')
    : payload?.input?.filename || ''
  return [
    `运行 ${payload.job_id} 已建：${payload.feature_name || payload.feature} · ${files}`,
    '程序阶段在后台跑，用 journal_next 看进度（1 万行约 4 分钟，6 万行更久）。',
  ].join('\n')
}

export function formatInbox(payload) {
  const jobs = payload?.jobs || []
  if (!jobs.length) return '没有在等复核或失败的任务。'
  const lines = [`在等复核 / 失败的任务（${jobs.length}）`]
  for (const job of jobs) {
    const where = job.awaiting
      ? `停在 ${job.awaiting}${job.awaiting_count ? `（${job.awaiting_count} 条）` : ''}`
      : ''
    lines.push(`- ${job.job_id} · ${job.feature_name || job.feature} · ${job.filename}`
      + ` · ${job.status}${where ? ` · ${where}` : ''} · ${job.created_at || ''}`)
  }
  return lines.join('\n')
}

export function formatNext({ next, state, stages, request, requestPath, running }) {
  const lines = []
  const name = state?.feature_name || state?.feature || ''
  lines.push(`任务 ${next.job_id}${name ? ` · ${name}` : ''} · ${next.status}`)
  lines.push(stageLine(stages))

  if (running) {
    lines.push('', `程序正在跑：${running.label}（已 ${running.seconds}s）`)
    if (running.log?.length) {
      lines.push('进度（stderr 末尾）：')
      for (const line of running.log) lines.push(`  ${line}`)
    }
    lines.push('', '还在跑，等一会儿再 journal_next。')
    return lines.join('\n')
  }

  if (next.status === 'failed') {
    lines.push('', `失败了：${next.error || '（没有 error 字段）'}`)
    lines.push('修好后用 journal_start 重新建任务，或让用户跑 journal resume。')
    return lines.join('\n')
  }

  const action = next.next || {}

  if (action.running) {
    lines.push('', '状态是 running，但不是本插件在跑（可能是命令行或网页起的，也可能是进程已经没了）。')
    lines.push('等它跑完再 journal_next；确认进程已经不在了，就让用户 `journal resume`。')
    return lines.join('\n')
  }

  if (action.actor === 'ai') {
    lines.push('', `下一步：AI · ${action.title || action.stage}（${action.stage}）`
      + ` · ${action.count} 条待办${action.truncated ? '（已截断）' : ''}`)
    if (action.help) lines.push(`判据：${action.help}`)
    const values = request?.value_enum || []
    if (values.length) {
      lines.push(`合法取值（value_enum，共 ${values.length}）：${values.join('、')}`)
    }
    lines.push('交结论用 journal_submit；一条都不改就用 waive。')
    const shown = action.items || []
    const full = Array.isArray(request?.items) ? request.items : shown
    const offset = Number(action.item_offset) || 0
    const total = Number.isFinite(Number(action.count)) ? Number(action.count) : full.length

    // 全貌：先让调用方一眼看到"这批到底是什么形状"。以前这里写死只展开 10 条，
    // 传 limit=60 也只给 10 条——参数是撒谎的。
    if (full.length > 0) {
      const vouchers = full.reduce((sum, item) => sum + (Number(item['张数']) || 1), 0)
      // 清洗/现金流/分录测试的待办是"凭证"，银行流水核对的待办是"笔流水"
      const unit = full.some((item) => Array.isArray(item['分录']) || item['张数'])
        ? '张凭证' : '条'
      const window = shown.length && total > shown.length
        ? `（本次第 ${offset + 1}–${offset + shown.length} 组，共 ${total} 组）`
        : ''
      lines.push('', `待办全貌：${full.length} 组 / ${vouchers} ${unit}${window}`)
      const byBucket = topCounts(full, (item) => item['模型桶'] || item['业务分类'])
      if (byBucket) lines.push(`  按模型桶：${byBucket}`)
      const byConf = topCounts(full, (item) => item['置信度'])
      if (byConf) lines.push(`  按置信度：${byConf}`)
      if (requestPath) lines.push(`  全量原文（只读）：${requestPath}`)
    }

    if (shown.length) lines.push('')
    shown.forEach((item, index) => {
      lines.push(...itemBlock(item, offset + index + 1))
    })
    const rest = total - offset - shown.length
    if (rest > 0) {
      lines.push('', `还有 ${rest} 组没展开。**读不用先判**：`
        + `journal_todos(job_id, stage, offset=${offset + shown.length}, limit=20) `
        + '分页只读、不改变任务状态；要改的才交 journal_submit。')
    }
    return lines.join('\n')
  }

  if (action.actor === 'none' || next.status === 'done') {
    lines.push('', '已完成。用 journal_report 拿结果摘要与产物路径。')
    return lines.join('\n')
  }

  lines.push('', `下一步：${action.action || '继续跑'}（程序）`)
  lines.push('后台跑完会自动停；再调一次 journal_next 看结果。')
  return lines.join('\n')
}

/**
 * 一条待办。
 *
 * 顺序即有意的：**分录（对方科目）> 摘要 > 模型 Top3**。只给"一个科目 + 一个
 * 金额"时，两条「银行存款 / 32,000」在纸上完全一样，是对方科目让它们不同。
 *
 * 没在这里列名字的字段一律按「字段名：值」原样输出（数组逐行）。新功能往待办里
 * 加字段不用改插件——`对方科目分析` 的「候选方案」、`会计分录测试` 的「风险等级」
 * 都是这么出来的。
 */
const KNOWN_FIELDS = new Set([
  'key', '凭证号', '为什么要看', '原因', 'help', '模式',
  '模型桶', '业务分类', '置信度', '校准概率', '模型Top3',
  '科目', '金额', '摘要', '组内张数', '张数', '样张', '分录',
])

function itemBlock(item, index) {
  const lines = [`[${index}] ${item.key}`]
  const why = item['为什么要看'] || item['原因'] || item.help
  if (why) lines.push(`  为什么要看：${why}`)
  const bucket = item['模型桶'] || item['业务分类']
  const conf = item['置信度']
  const prob = item['校准概率']
  if (bucket) {
    const tail = [conf, prob].filter((v) => v !== undefined && v !== null && v !== '').join(' ')
    lines.push(`  模型桶：${bucket}${tail ? `（${tail}）` : ''}`)
  }
  if (item['模型Top3']) lines.push(`  备选：${item['模型Top3']}`)
  const subject = item['科目']
  const amount = item['金额']
  if (subject) lines.push(`  科目：${subject}${amount !== undefined ? ` · 金额 ${num(amount)}` : ''}`)
  if (item['摘要']) lines.push(`  摘要：${String(item['摘要']).slice(0, 120)}`)
  if (item['张数'] && Number(item['张数']) > 1) {
    const samples = Array.isArray(item['样张']) ? item['样张'].slice(0, 3).join('、') : ''
    lines.push(`  张数：${item['张数']} 张同判（同科目组合、摘要去数字后相同）`
      + `${samples ? `，如 ${samples}` : ''}`)
  } else if (item['组内张数'] && Number(item['组内张数']) > 1) {
    lines.push(`  组内张数：${item['组内张数']}（同模板，判一条即可）`)
  }
  const entries = item['分录']
  if (Array.isArray(entries) && entries.length) {
    lines.push('  分录：')
    for (const line of entries) lines.push(`    ${line}`)
  } else if (entries === undefined && item['模型桶']) {
    // 只对"按凭证判桶"的待办提示旧格式：现金流待复核是按行给的（本来就没有
    // 分录），也提示这句的话，AI 会以为 resume 一次就能拿到分录，白跑一趟。
    lines.push('  分录：（这批待办是旧格式，没有分录；让用户 journal resume 一次会重新生成）')
  }
  for (const [name, value] of Object.entries(item || {})) {
    if (KNOWN_FIELDS.has(name) || value === null || value === undefined || value === '') continue
    if (Array.isArray(value)) {
      lines.push(`  ${name}：`)
      for (const row of value) lines.push(`    ${row}`)
    } else if (typeof value === 'object') {
      // 「对方科目笔数」是 {科目: 次数}：原样拼上去就是一行 [object Object]
      const text = Object.entries(value).map(([k, n]) => `${k} ${n}`).join(' · ')
      lines.push(`  ${name}：${text}`)
    } else {
      lines.push(`  ${name}：${typeof value === 'number' ? num(value) : value}`)
    }
  }
  return lines
}

/** 某个字段的取值分布（前 6 个，按张数累加）：`研发 120 · 采购 90`。 */
function topCounts(items, pick, top = 6) {
  const counts = new Map()
  for (const item of items) {
    const key = String(pick(item) || '').trim()
    if (!key) continue
    const size = Number(item['张数']) || 1
    counts.set(key, (counts.get(key) || 0) + size)
  }
  if (!counts.size) return ''
  const entries = [...counts.entries()].sort((a, b) => b[1] - a[1])
  const head = entries.slice(0, top).map(([key, n]) => `${key} ${n}`)
  // 只列前 6 个时补一句「其他 N」：否则"合计 242 ≠ 总数 263"，读的人会以为算错
  const rest = entries.slice(top).reduce((sum, [, n]) => sum + n, 0)
  if (rest > 0) head.push(`其他 ${rest}`)
  return head.join(' · ')
}

export function formatSubmit(payload, { resumed, jobId, state }) {  const lines = []
  if (payload.waived) {
    lines.push('这批按"不改"提交：剩下的保持原判。')
  } else {
    // 分开报：等于原判的提交只是"确认"，不必交——以前它和改判混在一个数里
    const split = Number.isFinite(Number(payload.changed))
      ? `（改判 ${payload.changed} / 确认 ${payload.confirmed ?? 0}；`
        + '确认本来不用交，看到下一批也不该靠它）'
      : ''
    lines.push(`已交 ${payload.accepted ?? 0} 条${split}`
      + (payload.rejected?.length ? `，驳回 ${payload.rejected.length} 条` : '，没有驳回'))
  }
  if (payload.rejected?.length) {
    for (const item of payload.rejected.slice(0, 20)) {
      lines.push(`  ✗ ${item.key}：${item.reason}`)
    }
    if (payload.rejected.length > 20) lines.push(`  …另有 ${payload.rejected.length - 20} 条`)
  }
  lines.push(resumed
    ? `任务 ${jobId} 在后台继续跑。`
    : `任务 ${jobId} 已收下结论（没有继续跑）。`)
  if (state) {
    const stages = state.stages || {}
    const next = Object.keys(stages).find((id) => stages[id]?.status === 'awaiting')
    if (state.status === 'done') {
      lines.push('任务已完成。用 journal_report 拿结果摘要与产物路径。')
    } else if (next) {
      lines.push(`已停到「${stages[next]?.title || next}」：${stages[next]?.facts?.count ?? '?'} 条待办。`
        + '直接 journal_next 看条目（或 journal_todos 翻页只读）。')
    } else if (state.status === 'running') {
      lines.push('下一步是程序阶段，还在跑；再调一次 journal_next 看进度。')
    } else if (state.status === 'failed') {
      lines.push(`失败了：${state.error || ''}`)
    }
  }
  return lines.join('\n')
}

/**
 * 只读的分页待办视图（`journal_todos`）。
 *
 * 为什么单独一个工具：`journal_next` 兼着"推进任务"，而**读**不该以**判**为代价。
 * 待办 120 条时，AI 原来只能看到前 10 条，想看第 11 条就必须先提交前 10 条。
 */
export function formatTodos({ job, stage, title, help, items, total, offset, limit, value_enum, submitted }) {
  const lines = [`待办：共 ${total} 组 · ${title || stage}（${stage}）`
    + (items.length ? ` · 本次第 ${offset + 1}–${offset + items.length} 组` : '')]
  if (help) lines.push(`判据：${help}`)
  const values = value_enum || []
  if (values.length) {
    lines.push(`合法取值（value_enum，共 ${values.length}）：${values.join('、')}`)
  }
  const decided = Object.keys(submitted || {}).length
  if (decided) lines.push(`已交 ${decided} 条（交过的不再出现在待办里）`)
  if (items.length) lines.push('')
  items.forEach((item, index) => {
    lines.push(...itemBlock(item, offset + index + 1))
  })
  const rest = total - offset - items.length
  if (rest > 0) {
    lines.push('', `还有 ${rest} 组：`
      + `journal_todos(job_id, stage, offset=${offset + items.length}, limit=${limit})`)
  }
  lines.push('', '这是只读视图，不改变任务状态；要改结论用 journal_submit。')
  return lines.join('\n')
}

export function formatReport(payload) {
  const stages = payload?.stages || []
  const result = payload?.result || {}
  const lines = [
    `任务 ${payload.job_id} · ${payload.pipeline_name || payload.feature_name || payload.feature} · ${payload.status}`,
    `输入：${payload?.input?.filename || '?'}${payload?.input?.rows ? ` · ${num(payload.input.rows)} 行` : ''}`,
    stageLine(stages),
  ]
  const results = Array.isArray(payload?.results) ? payload.results : []
  if (results.length > 1) {
    lines.push('', '功能线结果：')
    for (const item of results) {
      const summary = Array.isArray(item?.result?.summary) ? item.result.summary : []
      lines.push(`· ${item.feature_name || item.feature}（${item.status}）`
        + (summary.length ? `：${summary.slice(0, 2).join('；')}` : ''))
    }
  }
  const bucket = result.bucket_counts || {}
  const conf = result.confidence_dist || {}
  if (Object.keys(bucket).length) {
    const top = Object.entries(bucket).sort((a, b) => b[1] - a[1]).slice(0, 12)
    lines.push('', `业务桶分布（按凭证）：${top.map(([k, v]) => `${k} ${num(v)}`).join(' · ')}`)
  }
  if (Object.keys(conf).length) {
    lines.push(`置信度：${Object.entries(conf).map(([k, v]) => `${k} ${num(v)}`).join(' · ')}`)
  }
  // 复核分账：改判（真的改了桶）/ 确认（提交了但等于原判）/ 弃权 / 未复核。
  // 老任务没有这几个字段，退回按 bucket_overrides 报一个数。
  const pick = (name) => (Number.isFinite(Number(result[name])) ? Number(result[name]) : null)
  const changed = pick('review_changed') ?? pick('bucket_overrides')
  const confirmed = pick('review_confirmed')
  if (changed !== null || confirmed !== null) {
    const parts = []
    if (changed) parts.push(`改判 ${num(changed)} 张`)
    if (confirmed !== null) parts.push(`确认 ${num(confirmed)} 张`)
    const waived = pick('review_waived')
    if (waived) parts.push(`弃权 ${num(waived)} 张`)
    const unseen = pick('review_unreviewed')
    if (unseen) parts.push(`未复核 ${num(unseen)} 张`)
    if (parts.length) lines.push(`复核：${parts.join(' · ')}`)
  }
  // 功能自己写的结果摘要（各功能的事实字段差得远，插件不认字段名）
  if (Array.isArray(result.summary) && result.summary.length) {
    lines.push('')
    for (const line of result.summary) lines.push(`· ${line}`)
  }
  const outputs = payload?.outputs || {}
  const files = Object.values(outputs).filter(Boolean)
  if (files.length) {
    lines.push('', '产物：')
    for (const file of files) lines.push(`  ${file}`)
  } else {
    lines.push('', '产物：还没有（任务没跑到导出阶段）。')
  }
  const next = payload?.next || {}
  if (next.actor && next.actor !== 'none') {
    lines.push('', `下一步：${next.actor} · ${next.stage || ''} ${next.action || ''}`.trim())
  }
  return lines.join('\n')
}
