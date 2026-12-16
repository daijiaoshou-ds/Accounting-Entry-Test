/**
 * 8 个工具 —— agent 侧的 `journal` 命令（功能/建任务/看进度/翻待办/交结论/看结果/记经验）。
 *
 * 每个工具只做两件事：校验参数、调 `ops` 排版。真正的动作在 `lib/ops.js`，
 * M2 的页面路由会复用同一批函数（一个操作只实现一次）。
 *
 * 失败一律**当成文本返回**（"失败：…"）而不是抛异常：抛出去的消息在界面里
 * 只剩一行通用错误，而模型需要看到"表里没有这一列""取值不在 value_enum 里"
 * 这种能直接改的具体原因。
 */
export function createTools(ops, intake) {
  return [
    textTool({
      name: 'journal_features',
      description: '列出可用的账务功能（序时账清洗、现金流量表编写…）、每类资料的必须字段，'
        + '以及每个功能的阶段链与依赖（硬依赖没跑完不能开始）。'
        + '阶段里标「复核」的那一步会停下来等结论。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    }, (args, agent) => ops.features(agent)),

    textTool({
      name: 'journal_inspect',
      description: '读一份表，报列名、建议的字段映射、必须字段缺哪些。建工作区前先看这个，'
        + '确认后用 journal_start 的 mapping 传回。不加载模型。'
        + '必须字段是所有相关功能声明的并集（工作区门槛）：缺了建不出工作区。'
        + '银行流水核对要两份表：把流水路径放在 bank 里，一次看两份，各自一套字段空间。',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: '序时账文件路径（绝对路径，或相对项目根）' },
          bank: {
            type: 'string',
            description: '银行流水文件路径；给了就同时看两份（流水用交易日期/交易方/收支两列那套字段）',
          },
          kind: {
            type: 'string',
            enum: ['ledger', 'bank', 'purchase'],
            description: '资料类型：ledger 序时账 / bank 银行流水 / purchase 采购明细；'
              + '它决定按哪套字段认列、必须字段是哪几个',
          },
          feature: {
            type: 'string',
            description: '功能 id：只给 feature 时，按它的主资料类型看表（省得自己记 kind）',
          },
          role: { type: 'string', description: 'kind 的老名字（同一个东西），留作兼容' },
          sheet: {
            type: 'string',
            description: '读哪张表（多 sheet 工作簿）；不给自己找表头、读第一张',
          },
          header_row: {
            type: 'integer',
            description: '表头在第几行（0 基）；不给自己探。改完再读一遍就把这里的值传回来',
          },
          header_rows: {
            type: 'integer',
            description: '表头占几行（双层表头给 2，默认 1）',
          },
        },
        required: ['file'],
        additionalProperties: false,
      },
    }, (args, agent) => ops.inspect(args, agent)),

    textTool({
      name: 'journal_intake_brief',
      description: 'AI 上传批次的第一步：拿字段组、资料类型契约、字段目录、建议映射与历史沉淀。'
        + '返回 JSON：kinds（每类资料要哪些必须/可选字段）、field_catalog、groups（每组的列、'
        + '来源表、样例、warnings/notes、suggestions、历史命中）。sheets 里 header_row 是 0 基，'
        + 'header_row_1based 是 Excel 行号（1 基），warnings 里的「第 N 行」也是 1 基。'
        + 'suggestions 只给必须字段基本对得上的 kind（含 confidence / missing），其余在 '
        + 'suggestions_omitted；mapping 可以指向保留合成列（不在 columns 里），'
        + '依据见该 suggestion 的 synthetic 与 sources。拿到后可自由读批次目录里的原始文件'
        + '（用任何工具），判断每组 kind 并配 mapping，然后用 journal_intake_submit 提交。'
        + '只读，不改工作区。',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: '工作区 id（task_…）' },
          batch: { type: 'string', description: 'AI 上传批次号（b_…）' },
        },
        required: ['task', 'batch'],
        additionalProperties: false,
      },
    }, async (args, agent) => {
      if (!intake) throw new Error('AI 上传模块未加载')
      const value = await intake.brief(agent, args)
      return JSON.stringify(value)
    }),

    textTool({
      name: 'journal_intake_submit',
      description: '提交 AI 上传批次的字段配置草稿（不是 journal_submit：不碰复核待办、'
        + '不推进任何运行、不保存工作区）。groups 必须覆盖扫描出的全部 group_id，每组一条：'
        + 'kind = ledger / bank / purchase / ignore，非 ignore 必须给 mapping（canonical 字段 → '
        + '该组真实列名，或 brief suggestions 里的 synthetic 保留合成列，如 收入金额(折算)、'
        + '账号(标题区)、对方名称(按方向)，来源见 suggestions[kind].sources；'
        + '必须字段来自 brief 的 kinds[].fields.required）；ignore 不需要 mapping。'
        + '校验通过只写草稿（status=proposed），等用户在页面点「加入工作区」；'
        + '校验不过返回 {"ok":false,"rejected":[{group_id,field?,code,message,columns?,allowed_kinds?}]}，'
        + '按错误改完再交。不改工作区、不写文件副本。',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: '工作区 id（task_…）' },
          batch: { type: 'string', description: 'AI 上传批次号（b_…）' },
          groups: {
            type: 'array',
            description: '每组的决定：必须覆盖扫描出的全部 group_id',
            items: {
              type: 'object',
              properties: {
                group_id: { type: 'string', description: 'brief 里的 group_id' },
                kind: { type: 'string', description: 'ledger / bank / purchase / ignore' },
                mapping: {
                  type: 'object',
                  description: 'canonical 字段 key → 该组真实列名，或 brief suggestions 列出的 synthetic 保留合成列（依据见 sources；ignore 可省）',
                },
                note: { type: 'string', description: '给用户看的一句说明，可选' },
              },
              required: ['group_id', 'kind'],
              additionalProperties: false,
            },
          },
        },
        required: ['task', 'batch', 'groups'],
        additionalProperties: false,
      },
    }, async (args, agent) => {
      if (!intake) throw new Error('AI 上传模块未加载')
      const value = await intake.submit(agent, args)
      return JSON.stringify(value)
    }),

    textTool({
      name: 'journal_start',
      description: '建任务并开始跑，立刻返回 job_id。程序阶段在后台跑（1 万行约 4 分钟），'
        + '跑到第一个复核位停下；进度用 journal_next 看。',
      parameters: {
        type: 'object',
        properties: {
          feature: { type: 'string', description: '功能 id（journal_features 列出的）' },
          file: { type: 'string', description: '序时账文件路径；给了 upstream 时可以不给' },
          bank: {
            type: ['string', 'array'],
            items: { type: 'string' },
            description: '银行流水文件路径，可传多份（多银行 / 同一银行多月）。银行流水这一层先跑 '
              + 'bank_merge 合并成规范表，再跑 bank_match；核对没合并会直接报错',
          },
          upstream: {
            type: 'string',
            description: '接着哪个已完成任务的 job_id 跑（同任务的清洗/合并会自动接上，一般不用给）',
          },
          mapping: {
            type: 'object',
            description: '序时账字段映射，canonical 名 → 列名，例如 {"voucher_id":"凭证字号"}；来自 journal_inspect',
          },
          bank_mapping: {
            type: 'object',
            description: '银行流水字段映射，例如 {"income":"收入金额"}；来自 journal_inspect 的流水那一段',
          },
          pairing: {
            type: 'object',
            description: '账号 → 明细科目，例如 {"755918593110503":"银行存款-招行755918593110503"}；'
              + '只给自动配不上的账号，配上一次就进全局台账，下个月不用再给',
          },
          max_review: { type: 'integer', description: '每个复核阶段最多给多少条待办，默认 100' },
          task: {
            type: 'string',
            description: '归属哪个工作区（页面上的 task_…）。页面起跑时会给；'
              + '不给自己单独跑，运行记录就不进任何工作区',
          },
        },
        required: ['feature'],
        additionalProperties: false,
      },
    }, (args, agent) => ops.start(args, agent)),

    textTool({
      name: 'journal_next',
      description: '任务现在该谁做什么：给 job_id 时返回阶段链、下一步与待办条目'
        + '（每条带整张凭证的分录）；不给时列出在等复核或失败的任务。'
        + '任务在跑着的时候，这一次调用会等最多 40 秒，等它落到下一个复核位。',
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'job_id（页面上的 task_… 也能用，会自动找它最近一次运行）' },
          limit: { type: 'integer', description: '这次内联多少条待办，默认 20，最多 60' },
          offset: { type: 'integer', description: '从第几条开始内联（翻页看后面的待办，只读）' },
        },
        additionalProperties: false,
      },
    }, (args, agent) => ops.next(args, agent)),

    textTool({
      name: 'journal_todos',
      description: '只读的待办分页：offset/limit 翻页看完全部待办，不改变任务状态，'
        + '也不需要先提交前一批。等复核的任务用它把 100 多条一次看完再决定交哪些。',
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string', description: 'job_id（task_… 也行）' },
          stage: { type: 'string', description: '阶段 id；省略＝当前在等复核的那一段' },
          offset: { type: 'integer', description: '从第几条开始，默认 0' },
          limit: { type: 'integer', description: '这次给多少条，默认 20，最多 200' },
          q: { type: 'string', description: '关键词过滤（摘要在内），可选' },
        },
        required: ['job_id'],
        additionalProperties: false,
      },
    }, (args, agent) => ops.todos(args, agent)),

    textTool({
      name: 'journal_lessons',
      description: '把这次复核学到的"怎么判"追加进经验文件（每个功能一份，跨任务共享）。'
        + '复核会话没有文件工具时，用它代替手写。只写判据，不要写某张凭证判成了什么。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '一条经验，一句话说清判据或容易踩的坑' },
          job_id: { type: 'string', description: '从哪个任务推功能（与 feature 二选一）' },
          feature: { type: 'string', description: '功能 id，如 cleaning' },
        },
        required: ['text'],
        additionalProperties: false,
      },
    }, async (args, agent) => {
      const result = await ops.lessons(args, agent)
      return `已记进 ${result.file}\n（经验跨任务共享；下次复核会先读它。）`
    }),

    textTool({
      name: 'journal_submit',
      description: '交一批复核结论，然后让任务在后台继续。返回采纳与驳回明细；'
        + '被驳回的条目不会自动重试，按 reason 改后重交。',
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string' },
          stage: { type: 'string', description: '阶段 id；省略＝当前等待复核的阶段' },
          decisions: {
            type: 'array',
            description: '只写要改的条目；不写的条目保持模型原判',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string', description: '待办里的 key（凭证号）' },
                value: { type: 'string', description: 'journal_next 报出的合法取值之一' },
                note: { type: 'string', description: '判断依据，可选' },
              },
              required: ['key', 'value'],
              additionalProperties: false,
            },
          },
          waive: { type: 'boolean', description: 'true＝这批不改，剩下的保持原判' },
        },
        required: ['job_id'],
        additionalProperties: false,
      },
    }, (args, agent) => ops.submit(args, agent)),

    textTool({
      name: 'journal_report',
      description: '任务结果摘要：规模、业务桶分布、置信度、复核改判数、产物路径。任务跑完后用它汇报。',
      parameters: {
        type: 'object',
        properties: { job_id: { type: 'string' } },
        required: ['job_id'],
        additionalProperties: false,
      },
    }, (args, agent) => ops.report(args, agent)),
  ]
}

function textTool(definition, run) {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    execute: async (args, exec) => {
      try {
        return await run(args || {}, exec?.agent)
      } catch (error) {
        return `失败：${error?.message || String(error)}`
      }
    },
  }
}
