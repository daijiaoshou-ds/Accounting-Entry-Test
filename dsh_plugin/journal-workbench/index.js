import { registerRoutes } from './src/http.js'
import { createEnv } from './src/env.js'
import { createIntake } from './src/intake.js'
import { createLab } from './src/lab.js'
import { createCustomMode } from './src/custom_mode.js'
import { createNotifier } from './src/notify.js'
import { createOps } from './src/ops.js'
import { createPreview } from './src/preview.js'
import { createRunner } from './src/runner.js'
import { makeSettings } from './src/settings.js'
import { createTasks } from './src/tasks.js'
import { createToolLoader } from './src/tools.js'

/**
 * 会计分录工作台（Host 半）。
 *
 * 只做一件事：把仓库里已有的 `journal` 命令行接到 DSH 的工具表与页面上。
 *
 * 不在这里实现的东西，都不是省略：
 *   - 状态机、幂等、重跑范围       → `jobflow`（`_storage_jobs/<id>/state.json`）
 *   - 判桶/编表/写盘               → `features/*` 的阶段实现
 *   - AI 怎么想                    → 当前会话的 agent（插件不接模型 API）
 *
 * 插件只补四样：**后台跑**（工具不能卡几分钟）、**给人看的排版**、**页面**、
 * 以及**跑到复核位时叫醒发起它的那个 agent**。
 */
export const name = 'dsh-journal-workbench'

export const inject = ['tools']

export function apply(ctx, config) {
  const settings = makeSettings(ctx, config)
  const tasks = createTasks({ settings })
  const notifier = createNotifier(ctx, settings, tasks)

  // 后台任务跑完 → 看一眼是不是停在复核位/失败了 → 叫醒任务自己的复核会话
  const runner = createRunner(settings, {
    onFinish: ({ jobId, repo, aborted }) => {
      // 被人中止的不叫：它本来就不该继续往下走
      if (aborted) return
      // 叫醒会顺手建会话（异步）：失败了也不该把跑完的任务带崩
      notifier.notify({ jobId, repo }).catch(() => {})
    },
  })
  const ops = createOps(settings, runner, notifier, tasks)
  // AI 上传：批次/草稿状态机 + 工具后端（只写 uploads/<batch>/.intake.json）
  const intake = createIntake({ settings, notify: notifier, tasks })
  const env = createEnv({ settings })
  const lab = createLab({ settings })
  // 第六个模式「定制模式」：会话进入首步前自动建账并挂上专属工具。
  const customMode = createCustomMode({ ctx, lab })
  // 结果页的表格预览：产物 → 文字矩阵，按文件缓存；跑完不用下载也能看内容
  const preview = createPreview({ ops, settings })

  // 根上只常驻 journal_load 一个加载器：它按调用者把所需分组的 journal_* 工具
  // 注册进那个 agent 自己的 scope（别的会话看不见），避免全量 schema 每轮注入。
  const toolset = createToolLoader(ops, intake, lab)
  ctx.on('agent/disposed', ({ agent }) => toolset.forget(agent))
  ctx.effect(() => {
    const disposeLoader = ctx.tools.register(toolset.loader)
    return () => {
      disposeLoader()
      toolset.disposeAll()
    }
  }, 'journal-workbench: tools')

  installRoutes(ctx, { ops, settings, env, tasks, preview, intake, lab })

  ctx.effect(() => () => runner.dispose(), 'journal-workbench: runner')
  ctx.effect(() => () => customMode.dispose(), 'journal-workbench: 定制模式')
}

/**
 * 把页面要的数据接口挂到 webServer 上。
 *
 * **不能直接 `ctx.get('webServer')` 拿一次就完事**：应用刚启动时 webServer 可能
 * 还排在后面没起来，拿一次是 undefined，`registerRoutes` 就静悄悄地什么都不做，
 * 页面整片 404（"服务返回的不是 JSON（HTTP 404）"）。工具还照常能用，所以只在
 * 页面上炸——排查时容易以为是前端的问题。
 *
 * 所以：拿得到就当场挂；拿不到就每 200ms 看一眼，最多等 60 秒。插件卸载时把
 * 定时器和已挂上的路由一起收掉。
 */
function installRoutes(ctx, deps) {
  ctx.effect(() => {
    let dispose = null
    let timer = null
    let left = 300
    const tryAttach = () => {
      if (!ctx.get('webServer')) return false
      dispose = registerRoutes(ctx, deps)
      return true
    }

    if (!tryAttach()) {
      timer = setInterval(() => {
        left -= 1
        if (tryAttach() || left <= 0) {
          clearInterval(timer)
          timer = null
        }
      }, 200)
    }

    return () => {
      if (timer) clearInterval(timer)
      if (typeof dispose === 'function') dispose()
    }
  }, 'journal-workbench: routes (等 webServer)')
}
