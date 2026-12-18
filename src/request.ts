/**
 * Shared request normalization and validation for plan / start.
 *
 * The release flow is split in two phases because 360 加固 must be done by hand
 * on the web console:
 *
 *   1. `packageOnly` — build with `./gradlew assembleRelease`, record the
 *      artifact paths / hashes / mapping, and hand the APK path to the user.
 *   2. `submit` — the user returns a hardened APK path; verify it against the
 *      recorded build, upload the Bugly mapping, re-sign + Walle channel split,
 *      then submit to the stores and finally merge/tag.
 *
 * @module xrxs-dsh-android-publish/request
 */

import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  getProfile,
  storePackageName,
  type AndroidStore,
  type ResolvedProfile,
} from './config.ts'
import { canonicalize, isInside, requireAbsolute } from './paths.ts'
import { requiredKeysFor } from './env.ts'
import { storeName } from './card.ts'
import { scriptsDir } from './runner.ts'
import { toolError, type PluginRuntime } from './runtime.ts'

export type PublishMode = 'packageOnly' | 'submit'

/** Relative to projectRoot: build record shared by both phases. */
export const BUILD_MANIFEST_REL_PATH = 'build/xrxs-publish/manifest.json'

/** Fixed store update copy when the user did not explicitly provide one. */
export const DEFAULT_UPDATE_DESC = '修复已知问题，优化用户体验。'

export interface PublishRequest {
  readonly profile: ResolvedProfile
  readonly projectRoot: string
  readonly mode: PublishMode
  readonly stores: readonly AndroidStore[]
  readonly updateDesc: string
  readonly onlineTime: string | null
  readonly hardenedApkPath: string | null
  readonly manifestPath: string
  readonly willBuild: boolean
  readonly willVerifyHardened: boolean
  readonly willUploadBugly: boolean
  readonly willSignAndChannel: boolean
  readonly willGitTag: boolean
  readonly willMergeMain: boolean
  readonly needBuglyCredentials: boolean
}

export interface PublishRequestInput {
  profileId: string
  stores: AndroidStore[]
  updateDesc?: string
  onlineTime?: string
  hardenedApkPath?: string
  mode: PublishMode
  acknowledgeSlowOperation?: boolean
}

const ONLINE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/

/** Create a readable plan id: ap-YYYYMMDD-HHmm-<6 hex>. */
export function newPlanId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}`
  return `ap-${stamp}-${randomBytes(3).toString('hex')}`
}

/**
 * Validate and normalize a publish request against profile policy.
 * Throws model-facing errors; performs path canonicalization.
 */
export async function normalizeRequest(
  runtime: PluginRuntime,
  input: PublishRequestInput,
): Promise<PublishRequest> {
  const profile = getProfile(runtime.config, input.profileId)

  // Stores: explicit only, never `all`.
  const stores = [...new Set(input.stores ?? [])]
  if (stores.length === 0) toolError('stores must list at least one explicit store; "all" is not allowed')
  for (const store of stores) {
    if (!profile.allowedStores.includes(store)) {
      toolError(`store "${store}" is not in profile "${profile.id}" allowedStores [${profile.allowedStores.join(', ')}]`)
    }
  }

  // Mode policy.
  const mode = input.mode
  if (mode !== 'packageOnly' && mode !== 'submit') {
    toolError(`unknown mode "${String(mode)}"; expected packageOnly|submit`)
  }
  if (mode === 'submit' && !profile.allowProductionSubmit) {
    toolError(`profile "${profile.id}" does not allow production submission (allowProductionSubmit is false)`)
  }
  if (mode === 'submit' && process.platform !== 'darwin') {
    toolError('Production Android submission is currently supported only on macOS')
  }

  // updateDesc: only an explicitly provided value overrides the fixed default.
  // Omitted/blank input must not force callers to invent marketing copy.
  const updateDesc = (input.updateDesc ?? '').trim() || DEFAULT_UPDATE_DESC
  if (updateDesc.length > 300) toolError(`updateDesc must be at most 300 characters; got ${updateDesc.length}`)

  // onlineTime.
  let onlineTime: string | null = null
  if (input.onlineTime !== undefined && input.onlineTime !== null) {
    if (!ONLINE_TIME_PATTERN.test(input.onlineTime)) {
      toolError('onlineTime must match YYYY-MM-DD HH:MM:SS (Asia/Shanghai)')
    }
    onlineTime = input.onlineTime
  }

  // hardenedApkPath: absolute, canonical, under projectRoot; required for submit.
  let hardenedApkPath: string | null = null
  if (input.hardenedApkPath) {
    requireAbsolute(input.hardenedApkPath, 'hardenedApkPath')
    hardenedApkPath = await canonicalize(input.hardenedApkPath)
  }
  if (mode === 'packageOnly' && hardenedApkPath) {
    toolError('mode=packageOnly builds the release APK and must not take hardenedApkPath; harden the printed APK first, then call mode=submit')
  }
  if (mode === 'submit' && !hardenedApkPath) {
    toolError('mode=submit requires hardenedApkPath: harden the APK built by mode=packageOnly on https://jiagu.360.cn and pass the downloaded file path')
  }

  // projectRoot: must exist, be a directory, and match the canonical profile root.
  if (!existsSync(profile.projectRoot) || !statSync(profile.projectRoot).isDirectory()) {
    toolError(`projectRoot "${profile.projectRoot}" does not exist or is not a directory`)
  }
  const projectRoot = await canonicalize(profile.projectRoot)
  if (hardenedApkPath && !isInside(projectRoot, hardenedApkPath)) {
    toolError(`hardenedApkPath must reside under projectRoot (${projectRoot})`)
  }
  if (!existsSync(path.join(projectRoot, 'gradlew'))) {
    toolError(`gradlew not found under ${projectRoot}`)
  }

  const manifestPath = path.join(projectRoot, BUILD_MANIFEST_REL_PATH)
  if (mode === 'submit' && !existsSync(manifestPath)) {
    toolError(
      `no build record at ${manifestPath}; run android_publish_start mode=packageOnly first — `
      + 'the hardened APK must come from that exact build',
    )
  }

  const isSubmit = mode === 'submit'
  const willGitTag = isSubmit && profile.allowGitTag
  const willMergeMain = willGitTag && profile.gitMergeToMain

  return {
    profile,
    projectRoot,
    mode,
    stores,
    updateDesc,
    onlineTime,
    hardenedApkPath,
    manifestPath,
    willBuild: !isSubmit,
    willVerifyHardened: isSubmit,
    willUploadBugly: isSubmit,
    willSignAndChannel: isSubmit,
    willGitTag,
    willMergeMain,
    needBuglyCredentials: isSubmit,
  }
}

/** Required credential env keys for one normalized request. */
export function requiredEnvKeys(request: PublishRequest): string[] {
  if (request.mode === 'packageOnly') return []
  return requiredKeysFor(request.stores, { needBugly: true })
}

/** Optional (warn-only) credential keys for one normalized request. */
export function optionalEnvKeys(request: PublishRequest): string[] {
  if (request.mode === 'packageOnly') {
    return requiredKeysFor(request.stores, { needBugly: true })
  }
  return []
}

/**
 * Build the build_and_submit.py child argv from policy. The model never
 * passes arbitrary skip flags; everything here is policy-derived.
 */
export function buildChildArgv(request: PublishRequest): string[] {
  const argv: string[] = [path.join(scriptsDir, 'build_and_submit.py')]

  if (request.mode === 'packageOnly') {
    // Phase 1: build only. Preflight already ran in the host before approval.
    argv.push('--phase', 'build')
    argv.push('--skip-check')
    argv.push('--skip-git')
    argv.push('--update-desc', request.updateDesc)
    argv.push(request.projectRoot)
    return argv
  }

  // Phase 2: distribute the manually hardened APK.
  for (const store of request.stores) argv.push('--store', store)
  argv.push('--phase', 'distribute')
  argv.push('--manifest', request.manifestPath)
  argv.push('--i-know-this-submits-to-production')
  if (!request.profile.allowGitTag) argv.push('--skip-git')
  else if (!request.profile.gitMergeToMain) argv.push('--no-git-merge')
  argv.push('--update-desc', request.updateDesc)
  if (request.onlineTime) argv.push('--online-time', request.onlineTime)
  if (request.hardenedApkPath) argv.push('--hardened-apk', request.hardenedApkPath)
  argv.push(request.projectRoot)
  return argv
}

/** Markdown rendering for the production approval card. */
export function renderMarkdownPlan(
  request: PublishRequest,
  warnings: readonly string[],
  planId: string,
): string {
  const heading = request.mode === 'submit' ? '分发提审（手动加固包）' : '打包（等待人工加固）'
  const channels = request.stores.map(store => storeName(store)).join(' / ')
  const lines = [
    `# ${heading}：${request.profile.displayName} → ${channels}`,
    '',
    `**方案 ID**: ${planId}`,
    `**Profile**: ${request.profile.displayName} (${request.profile.id})`,
    `**项目根目录**: ${request.projectRoot}`,
    `**模式**: ${request.mode === 'submit' ? '分发提审' : '仅打包'}`,
    `**目标渠道**: ${request.stores.join(', ')}`,
    `**更新文案**: ${request.updateDesc}`,
    `**定时上架**: ${request.onlineTime ?? '无'}`,
    `**外部加固包**: ${request.hardenedApkPath ?? '无（下一步由人工在 360 加固保网页端加固）'}`,
    `**构建记录**: ${request.manifestPath}`,
    '',
    `- 打包 Release APK: ${request.willBuild ? '是（./gradlew assembleRelease）' : '否（使用第一步的产物）'}`,
    `- 加固包一致性校验: ${request.willVerifyHardened ? '是（包名 / 版本号 / mapping 哈希）' : '否'}`,
    `- Bugly 符号表上传: ${request.willUploadBugly ? '是' : '否'}`,
    `- 重签名 + Walle 分渠道: ${request.willSignAndChannel ? '是' : '否'}`,
    `- 应用市场提审: ${request.mode === 'submit' ? '是' : '否'}`,
    `- 合并主分支 + 打 tag: ${request.willGitTag ? (request.willMergeMain ? '**是（快进合并 + 版本 tag）**' : '是（仅打 tag）') : '否'}`,
  ]
  if (request.mode === 'packageOnly') {
    lines.push(
      '',
      '完成后会输出 arm64 / armeabi-v7a 的 APK 绝对路径与 SHA256；',
      '请在 https://jiagu.360.cn 对这些 APK 加固，再把下载好的 APK 路径交给下一步 mode=submit。',
    )
  }
  if (warnings.length) {
    lines.push('', '**警告**:', ...warnings.map(w => `- ${w}`))
  }
  return lines.join('\n')
}

/** Effective package name used per store (exposed for preflight diagnostics). */
export function packageNames(request: PublishRequest): Record<string, string> {
  const out: Record<string, string> = {}
  for (const store of request.stores) out[store] = storePackageName(request.profile, store)
  return out
}
