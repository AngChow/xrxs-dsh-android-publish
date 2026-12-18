/**
 * android_publish_start: approval-gated background release execution.
 *
 * @module xrxs-dsh-android-publish/tools/start
 */

import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import '@deepseek-ai/dsh-user-questions'
import { appendAudit } from '../audit.ts'
import {
  modeLabel,
  planSteps,
  renderCardText,
  storeNames,
  type ReleaseCard,
} from '../card.ts'
import { resolveEnv, secretEnvKeys } from '../env.ts'
import { createRedactor } from '../redact.ts'
import { runThroughRunner, scriptsDir, startRunnerJob } from '../runner.ts'
import {
  buildChildArgv,
  normalizeRequest,
  optionalEnvKeys,
  renderMarkdownPlan,
  requiredEnvKeys,
  newPlanId,
} from '../request.ts'
import { runtimeDirFor, toolError, type PluginRuntime } from '../runtime.ts'

const STORES = ['yyb', 'xiaomi', 'huawei', 'oppo', 'vivo'] as const
const APPROVE_LABEL = '确认提交生产'
const PROCEED_LABEL = '确认执行'
const REJECT_LABEL = '取消'

/** Question rejections that mean the human declined, not a broken tool. */
const DECLINED_CODES = new Set(['ASK_CANCELLED', 'ASK_ABORTED', 'ASK_TIMED_OUT'])

export function registerStartTool(runtime: PluginRuntime) {
  return defineTool({
    name: 'android_publish_start',
    description:
      '以后台任务方式启动两段式发布：mode=packageOnly 只跑 ./gradlew assembleRelease 并返回 APK 路径（交给人工在 360 加固保网页端加固）；mode=submit 用人工加固后的 APK 校验、重签名分渠道、上传 Bugly、提审并在成功后合并/打 tag。生产提审要求预检通过并获得人工明确批准。'
      + '用户未明确给出更新文案时不要自行撰写，省略 updateDesc，插件会固定使用「修复已知问题，优化用户体验。」。',
    parameters: {
      profileId: { type: 'string', required: true, description: '发布 profile id。' },
      stores: {
        type: 'array',
        required: true,
        items: { type: 'string', enum: STORES },
        description: '显式指定目标商店；不允许使用 "all"。',
      },
      updateDesc: {
        type: 'string',
        description: '可选。仅当用户明确指定了更新文案时才原样填写；用户未说明时必须省略，禁止自行撰写、总结或改写。省略或留空时固定使用默认文案「修复已知问题，优化用户体验。」（1-300 字）。',
      },
      onlineTime: { type: 'string', description: '可选，定时上架时间，格式 YYYY-MM-DD HH:MM:SS，时区 Asia/Shanghai。' },
      hardenedApkPath: { type: 'string', description: 'mode=submit 必填：人工在 360 加固保网页端加固后下载的 APK 绝对路径，必须位于 projectRoot 之下。' },
      mode: { type: 'string', required: true, enum: ['packageOnly', 'submit'], description: 'packageOnly = 仅打包（./gradlew assembleRelease，产出人工加固用的 APK）；submit = 用人工加固后的 APK 分发提审。' },
      acknowledgeSlowOperation: { type: 'boolean', description: '对耗时操作的确认项；不会绕过审批。' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{
        type: 'text',
        text: renderCardText((value as unknown as { card: ReleaseCard }).card),
      }],
      presentationMeta: (_args, value) => (value as unknown as { card: ReleaseCard }).card,
    },
    presentCall: args => ({
      card: 'generic' as const,
      title: `启动发布任务 (${String(args.profileId)}, ${String(args.mode)})`,
      kind: 'execute' as const,
    }),
    async execute(args, exec) {
      const { ctx, config } = runtime
      const request = await normalizeRequest(runtime, {
        profileId: args.profileId,
        stores: args.stores as never,
        updateDesc: args.updateDesc,
        onlineTime: args.onlineTime,
        hardenedApkPath: args.hardenedApkPath,
        mode: args.mode as never,
      })
      const profile = request.profile
      const auditDir = runtimeDirFor(runtime, profile)
      const planId = newPlanId()
      const channels = storeNames(request.stores)

      // Active-run lock keyed by canonical projectRoot.
      if (runtime.activeRuns.has(request.projectRoot)) {
        toolError(`a release run is already active for ${request.projectRoot} (job ${runtime.activeRuns.get(request.projectRoot)})`)
      }

      // Resolve credentials fresh for this operation.
      const required = requiredEnvKeys(request)
      const optional = optionalEnvKeys(request)
      const resolution = await resolveEnv(ctx, profile, [...required, ...optional], {
        enforceManagedSource: request.mode === 'submit' && profile.requireManagedCredentialSource,
      })
      const blocking = resolution.issues.filter(issue => {
        return !optional.some(key => issue.startsWith(key)) && !/optional credential/.test(issue)
      })
      if (blocking.length) {
        toolError(`cannot start: ${blocking.join('; ')}`)
      }
      const redactor = createRedactor(resolution.secretValues)
      const warnings = [...resolution.warnings]

      // Preflight always runs before approval.
      const preflight = await runThroughRunner(ctx, {
        childArgv: [path.join(scriptsDir, 'pre_check.py'), request.projectRoot],
        pythonExecutable: config.pythonExecutable,
        label: `preflight-${planId}`,
        logDir: path.join(auditDir, 'logs'),
        cwd: request.projectRoot,
        env: resolution.env,
        redactKeys: secretEnvKeys(resolution),
        maxBytes: config.outputMaxBytes,
        timeoutMs: config.processTimeoutMs,
        signal: exec.signal,
      }, redactor)
      if (runtime.config.auditEnabled) {
        void appendAudit(auditDir, {
          event: 'preflight',
          sessionId: exec.agent?.id,
          callId: exec.callId,
          profileId: profile.id,
          projectRoot: request.projectRoot,
          mode: request.mode,
          stores: [...request.stores],
          exitCode: preflight.exitCode,
        })
      }
      if (preflight.exitCode !== 0) {
        toolError(`preflight failed (exit ${preflight.exitCode}); no approval will be requested`)
      }

      // Human approval.
      const isSubmit = request.mode === 'submit'
      const approveLabel = isSubmit ? APPROVE_LABEL : PROCEED_LABEL
      if (!exec.agent) toolError('no agent context available to ask the user for approval')

      let declinedReason: string | null = null
      try {
        const answer = await ctx.userQuestions.ask({
          agent: exec.agent,
          signal: exec.signal,
          questions: [{
            id: 'production-submit',
            header: isSubmit ? '生产发布确认' : '打包任务确认',
            question: isSubmit
              ? '确认用这个加固包提交到生产应用市场吗？'
              : '确认开始打包任务吗？（只产出 APK，不上传任何渠道）',
            detail: renderMarkdownPlan(request, warnings, planId),
            options: [{ label: approveLabel }, { label: REJECT_LABEL }],
            // `plan-review` is the only intent kind understood by both 0.2.1-rc.5 and
            // 0.2.2-alpha.2 (`approval` was introduced in 0.2.2). The verdict stays
            // fail-closed either way: only the approve label grants, everything else
            // (including no selection) is treated as a refusal. Omit the optional
            // intent entirely for packageOnly; an explicit `undefined` property is
            // rejected by hosts that validate JSON-lossless remote events.
            ...(isSubmit
              ? { intent: { kind: 'plan-review' as const, approve: approveLabel } }
              : {}),
          }],
        })
        const approved = answer.answers[0]?.selected.includes(approveLabel) === true
        if (!approved) declinedReason = 'user_rejected'
      } catch (error) {
        const code = (error as { code?: unknown }).code
        if (typeof code !== 'string' || !DECLINED_CODES.has(code)) throw error
        declinedReason = 'user_cancelled'
      }

      if (declinedReason !== null) {
        if (config.auditEnabled) {
          void appendAudit(auditDir, {
            event: 'approval_denied',
            sessionId: exec.agent?.id,
            callId: exec.callId,
            profileId: profile.id,
            projectRoot: request.projectRoot,
            mode: request.mode,
            stores: [...request.stores],
            approval: 'denied',
            detail: declinedReason,
          })
        }
        const card: ReleaseCard = {
          v: 1,
          title: declinedReason === 'user_cancelled' ? '发布已取消' : '发布未执行',
          subtitle: `${profile.displayName} · ${modeLabel(request.mode)} · ${channels}`,
          state: 'warn',
          badge: declinedReason === 'user_cancelled' ? '已取消' : '被拒绝',
          facts: [
            { label: 'Profile', value: profile.displayName },
            { label: '模式', value: modeLabel(request.mode) },
            { label: '目标渠道', value: channels },
            { label: '方案 ID', value: planId },
            { label: '原因', value: declinedReason === 'user_cancelled' ? '审批卡片被关闭或取消' : '用户选择了取消' },
          ],
          notes: ['没有启动任何打包或提审动作。'],
        }
        return {
          ok: true,
          approved: false,
          jobId: null,
          planId,
          profileId: profile.id,
          mode: request.mode,
          stores: [...request.stores],
          status: null,
          reason: declinedReason,
          willGitTag: request.willGitTag,
          warnings,
          card,
        }
      }

      // Build job spawn options; policy flags are derived, never model-supplied.
      const childArgv = buildChildArgv(request)
      const jobId = startRunnerJob({
        ctx,
        owner: exec.agent?.id,
        label: `Android ${modeLabel(request.mode)} · ${profile.displayName} → ${channels}`,
        redactor,
        spawn: {
          childArgv,
          pythonExecutable: config.pythonExecutable,
          label: planId,
          logDir: path.join(auditDir, 'logs'),
          cwd: request.projectRoot,
          env: resolution.env,
          redactKeys: secretEnvKeys(resolution),
          maxBytes: config.outputMaxBytes,
          timeoutMs: config.processTimeoutMs,
          signal: exec.signal,
        },
        onSettled: outcome => {
          runtime.activeRuns.delete(request.projectRoot)
          if (config.auditEnabled) {
            void appendAudit(auditDir, {
              event: outcome.status === 'completed' ? 'complete' : outcome.status === 'killed' ? 'cancelled' : 'failed',
              sessionId: exec.agent?.id,
              callId: exec.callId,
              profileId: profile.id,
              projectRoot: request.projectRoot,
              mode: request.mode,
              stores: [...request.stores],
              approval: 'granted',
              jobId,
              detail: outcome.detail,
            })
          }
        },
      })
      runtime.activeRuns.set(request.projectRoot, jobId)

      if (config.auditEnabled) {
        void appendAudit(auditDir, {
          event: 'start',
          sessionId: exec.agent?.id,
          callId: exec.callId,
          profileId: profile.id,
          projectRoot: request.projectRoot,
          mode: request.mode,
          stores: [...request.stores],
          approval: 'granted',
          jobId,
        })
      }

      const card: ReleaseCard = {
        v: 1,
        title: isSubmit ? 'Android 生产提审' : 'Android 打包',
        subtitle: `${profile.displayName} · ${channels}`,
        state: 'running',
        badge: '已启动',
        facts: [
          { label: 'Profile', value: `${profile.displayName} (${profile.id})` },
          { label: '模式', value: modeLabel(request.mode) },
          { label: '目标渠道', value: channels },
          { label: '方案 ID', value: planId },
          { label: '任务 ID', value: jobId },
          ...(isSubmit ? [{ label: '更新文案', value: request.updateDesc }] : []),
          ...(request.onlineTime ? [{ label: '定时上架', value: request.onlineTime }] : []),
          ...(request.hardenedApkPath ? [{ label: '外部加固包', value: request.hardenedApkPath }] : []),
          ...(isSubmit ? [{ label: '构建记录', value: request.manifestPath }] : []),
        ],
        steps: planSteps(request),
        warnings,
        notes: ['实时日志在会话头部的「后台任务」面板；结果用 android_publish_status 读取。'],
      }

      return {
        ok: true,
        approved: true,
        jobId,
        planId,
        profileId: profile.id,
        mode: request.mode,
        stores: [...request.stores],
        status: 'running',
        reason: null,
        willGitTag: request.willGitTag,
        warnings,
        card,
      }
    },
  })
}
