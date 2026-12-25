/**
 * 正式线索 11 个 journal_* 工具 + 实验区 3 个 journal_lab_* 工具 + 按需加载器。
 *
 * 工具不直接全量注册到 DSH 根作用域：插件常驻的只有 journal_load，它只把指定
 * 分组的工具注册进**调用者自己的 agent scope**。否则任何会话（包括根本不碰
 * 审计的）每轮都背着 10 个完整 schema；同 Excel Use 的 xl_load，只是这里按
 * intake / review / workflow 分组，复核和 AI 上传还会再省掉用不到的工具。
 *
 * 每个工具只做两件事：校验参数、调 `ops` 排版。真正的动作在 `lib/ops.js`，
 * M2 的页面路由会复用同一批函数（一个操作只实现一次）。
 *
 * 失败一律**当成文本返回**（"失败：…"）而不是抛异常：抛出去的消息在界面里
 * 只剩一行通用错误，而模型需要看到"表里没有这一列""取值不在 value_enum 里"
 * 这种能直接改的具体原因。
 */
export function createTools(ops, intake, lab) {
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
        + '依据见该 suggestion 的 synthetic 与 sources。拿到后可自由核实批次目录原始文件：'
        + '表格探查首选当前会话可用的 xl_* 工具（dsh-excel-use 是可选插件；工具表只有 xl_load '
        + '时先用它加载 xl 系列；xl_load 只是加载入口，不等于用过 xl，加载后按需实际调用 '
        + 'xl_*；没装或不可用就跳过，不影响流程）。xl 工具 + 自由发挥：批量盘点文件/工作簿/'
        + 'Sheet、看结构/表头/样例、读值、查找/汇总等都可以按需要使用，不要限定它只做某类'
        + '检查；也可把 xl 与 Python/openpyxl/pandas、journal_inspect 等自由搭配，不规定分工，'
        + 'Python 不是必需。以可靠、高效核实原表为准；大面积空表、只读到极少行、列明显缺失等'
        + '可疑结果先换读取方式或工具交叉核实（openpyxl read_only 可能受缓存 dimension 截断），'
        + '建议映射/历史命中也要核对实际非空与分布，可选字段或合成列不合适时按原表改映射或说明。'
        + '遇到 confident=false、只有一列、缺建议、警告/解析失败等可疑组先核实原表；'
        + '若只是表头行/层数识别不对，用 journal_intake_rescan 修正重扫，不要直接 ignore。'
        + '判断每组 kind 并配 mapping 后用 journal_intake_submit 提交。只读，不改工作区。',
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
      name: 'journal_intake_rescan',
      description: '核实原表后修正本批 AI 上传的表头识别：按 overrides 重扫本批上传副本，'
        + '不改原始文件/不写工作区/不改任务。只接受本批扫描到的表；overrides 形状：'
        + '{"文件名!sheet名":{"header_row":0基整数,"header_rows":表头占几行}}，'
        + 'CSV 等无 sheet 名时键只用文件名；header_row 是 0 基的起始行，'
        + 'header_rows 缺省 1（父列下再分借贷子列的双层表头给 2）。传 {} 清空修正、恢复自动识别。'
        + '只在 xl/openpyxl/journal 等核实发现自动表头行或层数不对时调用，不要凭猜测试探；'
        + '成功返回 rescanned=true、scan_overrides 和重扫后的完整 brief（新 group_id/columns/'
        + 'suggestions），之后必须按新的 group_id 和列名重新配 mapping 再 journal_intake_submit。'
        + '已提交待确认（proposed）的批次不能再重扫。',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: '工作区 id（task_…）' },
          batch: { type: 'string', description: 'AI 上传批次号（b_…）' },
          overrides: {
            type: 'object',
            description: '按「文件名!sheet名」给表头修正；只用本批扫描到的表作键，{} 恢复自动识别',
            additionalProperties: {
              type: 'object',
              properties: {
                header_row: { type: 'integer', minimum: 0, description: '表头起始行（0 基；Excel 第 1 行传 0）' },
                header_rows: { type: 'integer', minimum: 1, maximum: 10, description: '表头占几行，默认 1；双层表头给 2' },
              },
              required: ['header_row'],
              additionalProperties: false,
            },
          },
        },
        required: ['task', 'batch', 'overrides'],
        additionalProperties: false,
      },
    }, async (args, agent) => {
      if (!intake) throw new Error('AI 上传模块未加载')
      const value = await intake.rescan(agent, args)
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
        + '若 rejected 的 columns 明显小于原表真实列、或报金额解析失败源于表头层数不对，'
        + '先用 journal_intake_rescan 修正并拿新 brief，不要将可修复的结构问题直接 ignore 或硬配。'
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

    textTool({
      name: 'journal_lab_brief',
      description: '实验区入口（只读）：返回实验目标、原始文件清单与绝对路径、可写工作目录、'
        + '机器答案 JSON 的格式、已冻结的验收定义、最近回执、验收经验，以及当前生效的功能框和完整可复用方法资产。'
        + '原件只读；分析、写脚本、清洗口径都由你决定，不需要字段映射或固定流程。'
        + '正式交付不是 Excel：把机器答案写到 work/ 下，再由平台验收和渲染。',
      parameters: {
        type: 'object',
        properties: { lab: { type: 'string', description: '实验 id（lab_…）' } },
        required: ['lab'], additionalProperties: false,
      },
    }, async (args, agent) => {
      if (!lab) throw new Error('实验区模块未加载')
      return JSON.stringify(await lab.brief(agent, args))
    }),

    textTool({
      name: 'journal_lab_acceptance',
      description: '由你定义这次“什么叫合格”，平台冻结后执行：提交验收标题、范围、若干准则。'
        + 'method=check 的自动检查必须有 checker_path 指向 work/ 下的 Python 脚本；'
        + 'method=review 的是不能自动验证、只如实记为局限或待观察的准则；平台不会把它冒充为通过，也不把它当人工审批闸门挡住交付。'
        + 'severity=error 未通过则阻断；warning 未通过只形成提示。验收定义一旦登记不可改写，'
        + '后续提交都按它判；不要在验收脚本里硬编码答案，也不要既当考生又放宽考卷。'
        + '检查脚本环境变量：LAB_ANSWER_PATH 指向本次答案快照；LAB_LAB_DIR、LAB_WORK_DIR、'
        + 'LAB_ACCEPTANCE_DIR、LAB_SOURCE_DIR 给实验路径；LAB_CHECK_RESULT 指定必须写出的结果 JSON。'
        + '结果格式 {"results":{"准则id":{"ok":true,"detail":"说明","samples":["定位到行的证据"]}}}。'
        + '脚本只读原件与答案，向 LAB_CHECK_RESULT 写结果，不要改答案或原件。',
      parameters: {
        type: 'object',
        properties: {
          lab: { type: 'string' },
          title: { type: 'string', description: '这次验收定义的标题' },
          scope: { type: 'string', description: '验收覆盖的对象、期间或口径' },
          notes: { type: 'string', description: '标准来源、取舍与说明' },
          checker_path: { type: 'string', description: 'work/ 下的自动检查脚本相对路径，如 work/check.py' },
          criteria: {
            type: 'array', description: '至少一条；由 AI 根据本实验目标制定',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: '本验收定义内唯一的稳定 id' },
                statement: { type: 'string', description: '可阅读、可判断的验收要求' },
                method: { type: 'string', enum: ['check', 'review'] },
                severity: { type: 'string', enum: ['error', 'warning'] },
              },
              required: ['id', 'statement', 'method'], additionalProperties: false,
            },
          },
        },
        required: ['lab', 'title', 'criteria'], additionalProperties: false,
      },
    }, async (args, agent) => {
      if (!lab) throw new Error('实验区模块未加载')
      return JSON.stringify(await lab.registerAcceptance(agent, args))
    }),

    textTool({
      name: 'journal_lab_submit',
      description: '交机器答案并触发平台验收、程序渲染。answer_path 是 work/ 下的 JSON，'
        + '不是 Excel。答案包含 title、summary、可选 findings/assumptions/limitations 和 tables '
        + '（每表有 columns:[{key,label,type}] 与 rows:[对象]，每行显式含所有列 key）。'
        + '平台先快照答案、校验结构、对原件算哈希，再运行冻结的验收脚本；'
        + '返回 receipt：status=accepted / accepted_with_warnings / needs_review / rejected / render_failed，'
        + '逐条 outcome、detail、samples 定位问题。被驳回可修正答案再交，形成新版本；'
        + '验收定义和原件快照不能被答案改写。accepted、accepted_with_warnings、needs_review 由平台自动渲染落盘 xlsx；'
        + 'render_failed 是平台渲染器自身失败，不是让你改用自制或回读 Excel。重点放在把答案做对。',
      parameters: {
        type: 'object',
        properties: {
          lab: { type: 'string' },
          answer_path: { type: 'string', description: 'work/ 下的答案 JSON 相对路径，如 work/answer.json' },
          note: { type: 'string', description: '本次提交改了什么或为什么，可选' },
        },
        required: ['lab', 'answer_path'], additionalProperties: false,
      },
    }, async (args, agent) => {
      if (!lab) throw new Error('实验区模块未加载')
      return JSON.stringify(await lab.submit(agent, args))
    }),
  ]
}

/**
 * 定制模式的五个会话绑定工具：brief、验收、提交复用实验账本；include 补收本机路径资料；
 * asset 在回执后把可迁移方法保存为实验区功能资产。
 *
 * 和 journal_load 那 14 个分开：定制模式由 Host 按会话预设直接挂进当前
 * agent 的 scope（包括空白会话创建后再切模式的情况），首次模型请求就可见。模型不传 lab id——Host 根据当前
 * 会话找到平台替它建的实验，避免同一会话指到别的实验。底层仍复用同一套
 * 验收、提交与渲染实现，不另造一套规则。
 */
export function createCustomModeTools(lab) {
  if (!lab) return []
  const names = ['journal_lab_brief', 'journal_lab_acceptance', 'journal_lab_submit']
  const boundTool = async (agent) => {
    try {
      const bound = await lab.findBySession(agent)
      return bound?.id ? { id: bound.id } : null
    } catch (error) {
      return { error: `失败：${error?.message || String(error)}` }
    }
  }
  const tools = createTools(null, null, lab).filter((tool) => names.includes(tool.name)).map((tool) => {
    const properties = { ...tool.parameters.properties }
    delete properties.lab
    const required = (tool.parameters.required || []).filter((name) => name !== 'lab')
    return {
      ...tool,
      name: tool.name.replace('journal_lab_', 'journal_custom_'),
      description: tool.description.replace(/journal_lab_/g, 'journal_custom_')
        + ' 这是定制模式会话的自动绑定工具：不要传 lab id，平台按当前会话确定实验。',
      parameters: {
        type: 'object',
        properties,
        ...(required.length ? { required } : {}),
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const bound = await boundTool(exec?.agent)
        if (bound?.error) return bound.error
        if (!bound) {
          return '失败：当前会话未绑定定制实验。请如实告诉用户这次会话没有被审计工作台接住，不要向用户索要实验 id 或要求手工复制协议。'
        }
        return tool.execute({ ...(args || {}), lab: bound.id }, exec)
      },
    }
  })
  tools.push({
    name: 'journal_custom_include',
    description: '把用户在本次定制模式会话里明确提供的本机文件路径收进本次实验的原件区：'
      + '按原始字节复制、记 SHA-256 与只增的版本号。原生附件已由平台自动留存，不用再调此工具；'
      + '只有资料只在用户给出的本机路径上时才用。可一次给多个文件，path 应是文件不是目录；'
      + '相对路径按项目根解析。不要用它擅自收集用户没提到的文件。原件只读，返回每个文件是否入档、'
      + '文件名/版本/哈希或失败原因；入档后 AI 可在 brief 里看到绝对路径。',
    parameters: {
      type: 'object',
      properties: {
        paths: {
          type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 60,
          description: '用户明确提供、要作为证据留档的本机文件路径列表',
        },
        note: { type: 'string', description: '这些文件是什么、与本次目标的关系，可选' },
      },
      required: ['paths'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    execute: async (args, exec) => {
      const bound = await boundTool(exec?.agent)
      if (bound?.error) return bound.error
      if (!bound) {
        return '失败：当前会话未绑定定制实验。请如实告诉用户这次会话没有被审计工作台接住，不要向用户索要实验 id 或要求手工复制协议。'
      }
      try {
        return JSON.stringify(await lab.includePaths(exec.agent, {
          lab: bound.id, paths: args?.paths, note: args?.note,
        }))
      } catch (error) {
        return `失败：${error?.message || String(error)}`
      }
    },
  })
  tools.push({
    name: 'journal_custom_asset',
    description: '把这次真实做成的方法提炼成可复用的「功能资产」，保存后自动生效并归入审计工作台实验区的一个功能框。'
      + '交付并取得成功回执（accepted / accepted_with_warnings / needs_review）后，必须调用它提交：功能目标、所需资料、适用边界、'
      + '执行流程与继续门槛、判断经验及条件/反例、面向用户的表与字段呈现规格、可机械验证的约束。'
      + '只写可迁移的方法：不要把本次行号、笔数、金额、命中结果或本次答案写死成规则，不要把当次业务实现'
      + '脚本当资产；具体脚本由后续执行针对当次资料现场编写。先看上下文自动注入的实验区功能元数据（name/version/description）'
      + '和 brief.experiment_functions：本次任务与已有功能框同类时传它的 function_id，与已有资产放在一起、不要重复建框；'
      + '要走新框时传简洁的 function_name，不传则用 title 作框名，同名会自动归并。'
      + '平台保存即生效，当前不做人工审批，不要让用户再去确认或采用；同一实验再次提交只增版本，旧版保留，人工修订后也直接生效。',
    parameters: {
      type: 'object',
      properties: {
        function_id: { type: 'string', description: '可选：已有功能框 id（先用注入的功能元数据判断同类，再从 journal_custom_brief 的 experiment_functions 取 id）。同一实验已绑定资产时沿用原功能，不要再换。' },
        function_name: { type: 'string', description: '可选：新建功能框时显示给用户的简洁功能名，如“银行流水匹配”；不传则使用 title，已有同名功能会自动归入' },
        title: { type: 'string', description: '可复用功能的名称，最多 120 字' },
        purpose: { type: 'string', description: '功能目标：它替用户解决什么、交付什么' },
        applicability: { type: 'string', description: '适用条件、不适用情形和不能外推的边界，可选' },
        materials: { type: 'string', description: '需要哪些资料及各自用途、口径或质量前提' },
        workflow: { type: 'string', description: '可迁移的执行流程：各阶段输入/输出、判断与继续/停止门槛（Markdown 文本）' },
        lessons: { type: 'string', description: '从实测得到的判断经验：适用条件、反例、歧义/例外处理；不要只抄本次业务结论', },
        presentation: {
          type: 'object',
          description: '交付给用户看的呈现规格：只列选定工作表、字段、顺序、类型与格式，不把中间候选全铺出去',
          properties: {
            tables: {
              type: 'array', minItems: 1, maxItems: 20,
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: '稳定表名（字母数字下划线）' },
                  label: { type: 'string', description: '给用户看的表名' },
                  description: { type: 'string', description: '这张表回答什么问题、给谁看，可选' },
                  columns: {
                    type: 'array', minItems: 1, maxItems: 80,
                    items: {
                      type: 'object',
                      properties: {
                        key: { type: 'string', description: '稳定字段 key' },
                        label: { type: 'string', description: '显示列名' },
                        type: { type: 'string', enum: ['text', 'number', 'integer', 'amount', 'boolean', 'date', 'datetime'] },
                        format: { type: 'string', description: '可选显示格式，如 0.00、yyyy-mm-dd' },
                        note: { type: 'string', description: '字段口径或限制，可选' },
                      },
                      required: ['key', 'label', 'type'], additionalProperties: false,
                    },
                  },
                },
                required: ['name', 'label', 'columns'], additionalProperties: false,
              },
            },
          },
          required: ['tables'], additionalProperties: false,
        },
        checks: {
          type: 'array', maxItems: 40,
          description: '可机械验证、能跨批次复算的约束；不要写死本次数量/结果金额',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '稳定准则 id' },
              statement: { type: 'string', description: '可迁移、可判断的检查要求' },
            },
            required: ['id', 'statement'], additionalProperties: false,
          },
        },
        note: { type: 'string', description: '这次保存版本的来源/改动说明，可选' },
      },
      required: ['title', 'purpose', 'materials', 'workflow', 'presentation'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
    },
    execute: async (args, exec) => {
      const bound = await boundTool(exec?.agent)
      if (bound?.error) return bound.error
      if (!bound) {
        return '失败：当前会话未绑定定制实验。请如实告诉用户这次会话没有被审计工作台接住，不要向用户索要实验 id 或要求手工复制协议。'
      }
      try {
        const saved = await lab.saveAssetDraft(exec.agent, { ...(args || {}), lab: bound.id })
        return JSON.stringify({
          ok: true, asset: {
            id: saved.asset.id, title: saved.asset.title, status: saved.asset.status,
            function_id: saved.asset.function_id, function_title: saved.asset.function_title,
            current_version: saved.asset.current_version,
          },
          version: saved.version.version,
          note: `已保存并立即生效，自动归入审计工作台实验区的「${saved.asset.function_title}」功能框；不需要人工审批。`,
        })
      } catch (error) {
        return `失败：${error?.message || String(error)}`
      }
    },
  })
  return tools
}

/**
 * 工具的按用途分组（组间可以有交集：journal_features、复核工具在 review 与
 * workflow 都会出现；同一 agent 重复加载只登记一次）。
 *
 * intake 是 AI 上传专用的三个工具；review 是叫醒后的复核会话真正要用的那一组；
 * workflow 是从读表/起功能一路干到复核、汇报的完整操作（不含 intake）。
 */
const TOOL_GROUPS = {
  intake: ['journal_intake_brief', 'journal_intake_rescan', 'journal_intake_submit'],
  lab: ['journal_lab_brief', 'journal_lab_acceptance', 'journal_lab_submit'],
  review: [
    'journal_next', 'journal_todos', 'journal_submit', 'journal_report',
    'journal_lessons', 'journal_features',
  ],
  workflow: [
    'journal_features', 'journal_inspect', 'journal_start', 'journal_next',
    'journal_todos', 'journal_submit', 'journal_report', 'journal_lessons',
  ],
}

/**
 * 按需加载器。模仿 dsh-excel-use 的 xl_load / DSH MCP 的 on-demand：
 *
 * - 根上只注册 journal_load；
 * - 调用后把该分组的工具注册到 exec.agent.ctx.tools（agent-local scope），
 *   别的会话看不见；返回实际加载了哪些名字，不重复输出工具说明；
 * - 同一 agent 重复调用/交叉加载不同分组都不会重复注册；
 * - agent 销毁时 forget 清掉记录；插件卸载时 disposeAll 主动回收注册。
 *
 * 加载结果文本可能丢掉（模型没照做/会话重建），所以返回里明确提醒：工具仅在
 * 当前会话有效，之后调用若报未知工具，再调 journal_load 即可。
 */
export function createToolLoader(ops, intake, lab) {
  const allTools = createTools(ops, intake, lab)
  const byName = new Map(allTools.map((tool) => [tool.name, tool]))
  const groups = { ...TOOL_GROUPS, all: allTools.map((tool) => tool.name) }
  const loaded = new Map()

  function forget(agent) {
    const state = loaded.get(agent)
    if (!state) return
    loaded.delete(agent)
    for (const dispose of state.disposers) {
      try { dispose() } catch { /* agent scope 可能已先回收 */ }
    }
  }

  function disposeAll() {
    for (const agent of [...loaded.keys()]) forget(agent)
  }

  const loader = textTool({
    name: 'journal_load',
    description: '会计分录工作台加载器：要把资料交给审计工作台配置（AI 上传）、读表起功能、'
      + '看进度/待办、复核或汇报，或在实验区交答案时，先调用本工具加载对应的 journal_* 工具。'
      + '加载前其他 journal_* 工具不在工具列表里；工具只加载到当前会话。',
    parameters: {
      type: 'object',
      properties: {
        group: {
          type: 'string',
          enum: ['all', 'intake', 'review', 'workflow', 'lab'],
          description: '要加载哪一组，默认 all。'
            + 'intake＝AI 上传字段方案（journal_intake_brief、journal_intake_rescan、journal_intake_submit）；'
            + 'review＝复核会话（journal_next、journal_todos、journal_submit、journal_report、journal_lessons、journal_features）；'
            + 'workflow＝从读表、起功能到复核汇报的完整操作（除 intake 外的 8 个）；'
            + 'lab＝通用实验区（journal_lab_brief、journal_lab_acceptance、journal_lab_submit）；'
            + 'all＝全部 14 个。',
        },
      },
      additionalProperties: false,
    },
  }, (args, agent) => {
    const group = String(args.group || 'all')
    if (!Object.prototype.hasOwnProperty.call(groups, group)) {
      throw new Error(`未知分组 ${JSON.stringify(group)}；可选 all / intake / review / workflow。`)
    }
    if (!agent?.ctx?.tools || typeof agent.ctx.tools.register !== 'function') {
      throw new Error('journal_load 需要在可注册工具的 DSH Agent 会话里调用')
    }

    let state = loaded.get(agent)
    if (!state) {
      state = { names: new Set(), disposers: [] }
      loaded.set(agent, state)
    }
    const added = []
    const present = []
    const failed = []
    for (const name of groups[group]) {
      if (state.names.has(name)) {
        present.push(name)
        continue
      }
      try {
        const dispose = agent.ctx.tools.register(byName.get(name))
        if (typeof dispose === 'function') state.disposers.push(dispose)
        state.names.add(name)
        added.push(name)
      } catch (error) {
        failed.push(`${name}: ${String(error?.message || error)}`)
      }
    }
    if (!added.length && !present.length) {
      throw new Error(`未能加载任何工具：${failed.join('；')}`)
    }

    const lines = []
    if (added.length) {
      lines.push(`已加载到当前会话：${added.join(', ')}。下一步可直接调用这些工具。`)
    }
    if (present.length) {
      lines.push(added.length
        ? `此前已加载，可直接调用：${present.join(', ')}。`
        : `这些工具此前已加载，可直接调用：${present.join(', ')}。`)
    }
    if (failed.length) lines.push(`以下工具未能加载：${failed.join('；')}`)
    lines.push('工具只在当前会话有效；若后续调用报未知工具，再调用 journal_load 重新加载即可。')
    return lines.join('\n')
  })

  return { loader, forget, disposeAll }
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
