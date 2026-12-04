/**
 * android_publish_doctor: diagnose runtime and credential configuration.
 *
 * The diagnosis itself lives in `../doctor.ts` so the settings page can run
 * the same checks; this module only wraps it in the release card shape.
 *
 * @module xrxs-dsh-android-publish/tools/doctor
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { renderCardText, type ReleaseCard } from '../card.ts'
import { getProfile } from '../config.ts'
import { collectDoctorReport, reportState, type DoctorReport } from '../doctor.ts'
import type { PluginRuntime } from '../runtime.ts'

const STORES = ['yyb', 'xiaomi', 'huawei', 'oppo', 'vivo'] as const

/** Build the release card the Web client renders for a doctor report. */
export function doctorCard(report: DoctorReport, displayName: string): ReleaseCard {
  return {
    v: 1,
    title: 'Android 发布环境体检',
    subtitle: `${displayName} (${report.profileId})`,
    state: reportState(report),
    badge: report.ok ? '通过' : `${String(report.issues.length)} 项待修复`,
    facts: [
      { label: '平台', value: report.platform },
      { label: 'Python', value: report.python.version || '未知' },
      { label: '项目根目录', value: report.projectRoot },
      ...(report.preflight === null
        ? []
        : [{ label: '网络预检', value: `exit ${String(report.preflight['exitCode'])}` }]),
    ],
    steps: report.steps,
    stores: report.stores,
    warnings: [...report.warnings, ...report.issues],
    ...(report.ok ? {} : { notes: ['修复后重新运行 android_publish_doctor。'] }),
  }
}

export function registerDoctorTool(runtime: PluginRuntime) {
  return defineTool({
    name: 'android_publish_doctor',
    description:
      '检查 Android 发布环境：Python 及依赖、Java、Gradle wrapper、Android 构建工具，以及各商店凭据 ref 的配置状态。只返回配置状态，绝不返回凭据值。',
    parameters: {
      profileId: { type: 'string', required: true, description: '发布 profile id。' },
      stores: {
        type: 'array',
        items: { type: 'string', enum: STORES },
        description: '可选，仅检查这些商店的凭据；默认检查该 profile 配置的全部商店。',
      },
      networkProbe: {
        type: 'boolean',
        description: '是否调用 pre_check.py 请求商店接口。默认 false，会消耗商店 API 配额。',
      },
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
      title: `检查 Android 发布环境 (${String(args.profileId)})`,
      kind: 'read' as const,
    }),
    async execute(args, exec) {
      const profile = getProfile(runtime.config, args.profileId)
      const report = await collectDoctorReport(runtime, {
        profileId: args.profileId,
        stores: args.stores,
        networkProbe: args.networkProbe,
        signal: exec.signal,
      })
      return { ...report, card: doctorCard(report, profile.displayName) }
    },
  })
}