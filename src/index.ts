/**
 * xrxs-android-publish: safe Android packaging and store submission for DSH.
 *
 * Besides the five model-facing tools this package serves one Web route,
 * `POST /api/xrxs-android-publish`, which backs the settings page (项目路径、
 * 渠道开关、凭据录入). Secrets go to the DSH credential store through that route
 * and never into configuration or tool output.
 *
 * @module xrxs-dsh-android-publish
 */

import type { Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-subprocess'
import '@deepseek-ai/dsh-system-prompt'
import { Config, resolveConfig, type Config as ConfigShape } from './config.ts'
import { createRuntime } from './runtime.ts'
import { createRpcHandler, SETTINGS_ROUTE } from './settings.ts'
import { registerDoctorTool } from './tools/doctor.ts'
import { registerPlanTool } from './tools/plan.ts'
import { registerPreflightTool } from './tools/preflight.ts'
import { registerStartTool } from './tools/start.ts'
import { registerStatusTool } from './tools/status.ts'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'xrxs-android-publish'

/** Capability services required by this plugin. */
export const inject = [
  'credentials',
  'jobs',
  'subprocess',
  'systemPrompt',
  'tools',
  'userQuestions',
] as const

/** Schemastery config for Loader defaults and generated configuration docs. */
export { Config }

/** Minimal shape of the `connection` service used for the settings route. */
type ConnectionLike = {
  connection: {
    fetch: {
      register(spec: {
        path: string
        methods: string[]
        requestBody: string
        fetch: (request: Request) => Promise<Response>
      }): Promise<() => void>
    }
  }
  effect(setup: () => () => void, label?: string): void
}

/** Register tools, prompt guidance, the job controller, and the settings route. */
export function apply(ctx: Context, rawConfig: ConfigShape): void {
  const config = resolveConfig(rawConfig)
  const runtime = createRuntime(ctx, config, rawConfig)

  ctx.jobs.attachController(name)

  ctx.systemPrompt.section({
    name: 'tool:xrxs-android-publish',
    order: 130,
    text: [
      'Android 打包或商店提审请使用 xrxs Android publish 工具。',
      '绝不要让用户在对话中粘贴商店密钥或签名密码。',
      '提审前先执行 android_publish_doctor 或 android_publish_preflight。',
      '生产提审必须展示完整计划，并通过插件弹出的审批卡片获得用户明确同意。',
      '用户未明确给出更新文案时，不要自行撰写、总结或改写，调用工具时省略 updateDesc；插件固定使用默认文案「修复已知问题，优化用户体验。」。只有用户明确指定更新文案时才原样传入。',
      '项目路径、渠道开关与商店凭据可以在左侧栏「Android 发布」设置页录入；凭据值只进 DSH 凭据库。',
    ].join(' '),
  })

  ctx.tools.register(registerDoctorTool(runtime))
  ctx.tools.register(registerPlanTool(runtime))
  ctx.tools.register(registerPreflightTool(runtime))
  ctx.tools.register(registerStartTool(runtime))
  ctx.tools.register(registerStatusTool(runtime))

  registerSettingsRoute(ctx, runtime)
}

/**
 * Serve the settings page's RPC methods. `connection` is optional: a profile
 * without a Web connection keeps the tools and simply has no settings route.
 */
function registerSettingsRoute(ctx: Context, runtime: ReturnType<typeof createRuntime>): void {
  const handler = createRpcHandler(runtime)
  const injectConnection = (ctx as unknown as {
    inject?: (names: string[], callback: (c: ConnectionLike) => void) => unknown
  }).inject
  if (typeof injectConnection !== 'function') return

  try {
    injectConnection.call(ctx, ['connection'], cctx => {
      cctx.effect(() => {
        let dispose: (() => void) | null = null
        void cctx.connection.fetch
          .register({
            path: SETTINGS_ROUTE,
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: handler,
          })
          .then(disposed => {
            dispose = disposed
          })
          .catch((error: unknown) => {
            console.log('[xrxs-android-publish] settings route register failed:', (error as Error)?.message ?? error)
          })
        return () => {
          if (dispose) void Promise.resolve(dispose()).catch(() => undefined)
        }
      }, 'xrxs-android-publish: settings route')
    })
  } catch (error) {
    console.log('[xrxs-android-publish] settings route unavailable:', (error as Error)?.message ?? error)
  }
}
