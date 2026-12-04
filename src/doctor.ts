/**
 * Environment and credential diagnosis shared by the `android_publish_doctor`
 * tool and the settings page (`POST /api/xrxs-android-publish` method `doctor`).
 *
 * The report never carries a credential value: only `configured` / `source` /
 * `writable` from `ctx.credentials.describe()`.
 *
 * @module xrxs-dsh-android-publish/doctor
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { storeName, type CardState, type CardStepState, type CardStore } from './card.ts'
import { getProfile, PATH_LIKE_ENV_KEYS, type AndroidStore } from './config.ts'
import { profileCredentialKeys } from './env.ts'
import { runQuick, scriptsDir } from './runner.ts'
import { canonicalize } from './paths.ts'
import { toolError, type PluginRuntime } from './runtime.ts'

const STORE_REQUIRED: Record<string, string[]> = {
  yyb: ['YYB_USER_ID', 'YYB_ACCESS_SECRET', 'YYB_APP_ID'],
  xiaomi: ['MI_USER_NAME', 'MI_PRIVATE_KEY'],
  huawei: ['HW_CLIENT_ID', 'HW_CLIENT_SECRET', 'HW_APP_ID'],
  oppo: ['OPPO_CLIENT_ID', 'OPPO_CLIENT_SECRET'],
  vivo: ['VIVO_ACCESS_KEY', 'VIVO_ACCESS_SECRET'],
}

/** One credential's configured state (no value). A type alias, not an
 * interface, so it stays assignable to the tool output's `JsonValue` index
 * signature. */
export type DoctorCredential = {
  envKey: string
  credentialRef: string
  configured: boolean
  source: string | null
  writable?: boolean
  requiredForSelection: boolean
}

/** Full doctor report; the tool wraps it in a card, the settings page shows it raw. */
export interface DoctorReport {
  ok: boolean
  profileId: string
  platform: string
  projectRoot: string
  python: { ok: boolean; version: string; dependencies: boolean }
  java: { ok: boolean }
  gradle: { ok: boolean }
  androidBuildTools: { ok: boolean }
  credentials: DoctorCredential[]
  steps: { label: string; state: CardStepState }[]
  stores: CardStore[]
  preflight: Record<string, string | number | boolean | null> | null
  issues: string[]
  warnings: string[]
}

export interface DoctorOptions {
  profileId: string
  stores?: readonly AndroidStore[] | undefined
  networkProbe?: boolean | undefined
  signal?: AbortSignal | undefined
}

function check(ok: boolean): CardStepState {
  return ok ? 'done' : 'failed'
}

/** Run every cheap environment check plus a credential-state scan. */
export async function collectDoctorReport(
  runtime: PluginRuntime,
  options: DoctorOptions,
): Promise<DoctorReport> {
  const profile = getProfile(runtime.config, options.profileId)
  if (!existsSync(profile.projectRoot)) {
    toolError(`projectRoot "${profile.projectRoot}" does not exist`)
  }
  const projectRoot = await canonicalize(profile.projectRoot)
  const issues: string[] = []
  const warnings: string[] = []
  const { ctx } = runtime
  const spawnOpts = { timeoutMs: 30_000, env: {} as Record<string, string> }

  // Gradle wrapper.
  const gradleOk = existsSync(path.join(projectRoot, 'gradlew'))
  if (!gradleOk) issues.push(`未在 ${projectRoot} 下找到 gradlew`)

  // Python.
  const py = await runQuick(ctx, [runtime.config.pythonExecutable, '--version'], spawnOpts)
  const pythonVersion = py.stdout.trim() || py.stderr.trim()
  const deps = await runQuick(ctx, [runtime.config.pythonExecutable, '-c',
    'import requests, Crypto, cryptography; print("python-deps-ok")'], spawnOpts)
  const depsOk = deps.exitCode === 0 && deps.stdout.includes('python-deps-ok')
  if (py.exitCode !== 0) issues.push(`python3 无法运行：${pythonVersion}`)
  if (!depsOk) issues.push('缺少 Python 依赖：requests / pycryptodome / cryptography（见 resources/requirements.txt）')

  // Java.
  const java = await runQuick(ctx, ['java', '-version'], spawnOpts)
  const javaOk = java.exitCode === 0
  if (!javaOk) warnings.push('PATH 中找不到 java；除非配置 JAVA_HOME，否则 Gradle 构建会失败')

  // Android build tools.
  let buildToolsOk = false
  const btDir = profile.plainEnv.ANDROID_BUILD_TOOLS
  if (btDir) {
    buildToolsOk = ['aapt', 'zipalign', 'apksigner'].every(bin =>
      existsSync(path.join(btDir, bin)) || existsSync(path.join(btDir, `${bin}.exe`)))
    if (!buildToolsOk) warnings.push(`ANDROID_BUILD_TOOLS（${btDir}）缺少 aapt/zipalign/apksigner`)
  } else {
    warnings.push('plainEnv 中未配置 ANDROID_BUILD_TOOLS；zipalign/apksigner 步骤可能失败')
  }

  // Credential state (describe only; never resolve for doctor).
  const stores = options.stores?.length
    ? options.stores.filter(s => profile.allowedStores.includes(s))
    : [...profile.allowedStores]
  const requiredKeys = new Set<string>()
  for (const store of stores) {
    for (const key of STORE_REQUIRED[store] ?? []) requiredKeys.add(key)
  }
  const credentials: DoctorCredential[] = []
  const configuredByKey = new Map<string, boolean>()
  for (const envKey of profileCredentialKeys(profile)) {
    const refName = profile.credentialRefs[envKey] ?? ''
    const info = await ctx.credentials.describe(credentialRef(refName))
    credentials.push({
      envKey,
      credentialRef: refName,
      configured: info.configured,
      source: info.source ?? null,
      writable: info.writable,
      requiredForSelection: requiredKeys.has(envKey),
    })
    configuredByKey.set(envKey, info.configured)
    if (requiredKeys.has(envKey) && !info.configured) {
      issues.push(`必需凭据 ${envKey}（ref ${refName || '?'}）未配置`)
    }
  }
  // A required key that is not mapped at all would otherwise pass unnoticed.
  for (const envKey of requiredKeys) {
    if (!profile.credentialRefs[envKey]) {
      issues.push(`必需凭据 ${envKey} 未映射到任何凭据库 ref（在设置页保存一次配置会自动补齐）`)
    }
  }

  // Per-store credential readiness, so the card can show five chips.
  const storeChecks: CardStore[] = stores.map(store => {
    const keys = STORE_REQUIRED[store] ?? []
    const ready = keys.filter(key => configuredByKey.get(key) === true).length
    return {
      id: store,
      name: storeName(store),
      state: ready === keys.length ? 'success' : 'failed',
      detail: `${String(ready)}/${String(keys.length)} 凭据`,
    }
  })

  // Path checks for path-like plainEnv values.
  for (const [key, value] of Object.entries(profile.plainEnv)) {
    if (!PATH_LIKE_ENV_KEYS.has(key)) continue
    if (!existsSync(value)) warnings.push(`${key} 路径不存在：${value}`)
  }

  // Optional network probe: real pre_check.py through the runner.
  let preflight: Record<string, string | number | boolean | null> | null = null
  if (options.networkProbe) {
    const { runThroughRunner } = await import('./runner.ts')
    const { resolveEnv, secretEnvKeys } = await import('./env.ts')
    const { createRedactor } = await import('./redact.ts')
    const required = [...requiredKeys]
    const resolution = await resolveEnv(ctx, profile, required, { enforceManagedSource: false })
    issues.push(...resolution.issues)
    warnings.push(...resolution.warnings)
    const redactor = createRedactor(resolution.secretValues)
    const result = await runThroughRunner(runtime.ctx, {
      childArgv: [path.join(scriptsDir, 'pre_check.py'), projectRoot],
      pythonExecutable: runtime.config.pythonExecutable,
      label: 'doctor-precheck',
      logDir: path.join(runtime.defaultRuntimeDir, profile.id, 'logs'),
      cwd: projectRoot,
      env: resolution.env,
      redactKeys: secretEnvKeys(resolution),
      maxBytes: runtime.config.outputMaxBytes,
      timeoutMs: 120_000,
      signal: options.signal,
    }, redactor)
    preflight = { exitCode: result.exitCode, parsed: result.result ? 'yes' : 'no' }
    if (result.exitCode !== 0) warnings.push('network preflight reported problems; see its output')
  }

  return {
    ok: issues.length === 0,
    profileId: profile.id,
    platform: process.platform,
    projectRoot,
    python: { ok: py.exitCode === 0, version: pythonVersion, dependencies: depsOk },
    java: { ok: javaOk },
    gradle: { ok: gradleOk },
    androidBuildTools: { ok: buildToolsOk },
    credentials,
    steps: [
      { label: 'Python 运行时', state: check(py.exitCode === 0) },
      { label: 'Python 依赖', state: check(depsOk) },
      { label: 'Java', state: check(javaOk) },
      { label: 'Gradle wrapper', state: check(gradleOk) },
      { label: '构建工具', state: check(buildToolsOk) },
    ],
    stores: storeChecks,
    preflight,
    issues,
    warnings,
  }
}

/** Overall card tone for a report. */
export function reportState(report: DoctorReport): CardState {
  return report.ok ? 'ok' : 'failed'
}