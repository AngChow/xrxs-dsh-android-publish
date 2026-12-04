/**
 * Settings page backend: read the effective configuration plus credential
 * state, write non-secret settings back through the Host config editor, and
 * store secrets only in the DSH credential store.
 *
 * Wire shape (all methods POST to {@link SETTINGS_ROUTE}):
 *   `settings.get`      -> { global, profiles, credentials, catalog }
 *   `settings.save`     -> { profiles: { [id]: ProfileConfig }, remove?: [id], global?, confirmProduction? }
 *   `credential.save`   -> { profileId, envKey, value }
 *   `credential.unset`  -> { profileId, envKey }
 *   `doctor`            -> { profileId, networkProbe? }
 *
 * Nothing here ever returns a credential value.
 *
 * @module xrxs-dsh-android-publish/settings
 */

import { existsSync } from 'node:fs'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  CREDENTIAL_REF_PATTERN,
  REQUIRED_CREDENTIALS,
  SECRET_ENV_KEYS,
  PLAIN_ENV_KEYS,
  STORES,
  resolveConfig,
  type AndroidStore,
  type Config as ConfigShape,
  type ProfileConfig,
} from './config.ts'
import { collectDoctorReport, type DoctorReport } from './doctor.ts'
import type { PluginRuntime } from './runtime.ts'

/** HTTP route the Web client half posts RPC calls to. */
export const SETTINGS_ROUTE = '/api/xrxs-android-publish'

/** Credential ref prefix for profiles created from this page. */
const REF_PREFIX = 'ANDROID_PUBLISH'

/** Profile ids become part of credential ref names. */
const PROFILE_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/* ------------------------------------------------------------------ *
 * Catalog: which keys the page offers, and how they are grouped
 * ------------------------------------------------------------------ */

export const STORE_LABELS: Record<string, string> = {
  yyb: '应用宝',
  xiaomi: '小米',
  huawei: '华为',
  oppo: 'OPPO',
  vivo: 'vivo',
}

/** One secret-shaped env key offered on the page. */
export interface SecretKeyMeta {
  envKey: string
  label: string
  hint?: string
  optional?: boolean
}

/** One store / integration group of secret keys. */
export interface SecretGroupMeta {
  id: string
  label: string
  store?: AndroidStore
  note?: string
  keys: SecretKeyMeta[]
}

const SECRET_GROUPS: readonly SecretGroupMeta[] = [
  {
    id: 'yyb',
    label: '应用宝',
    store: 'yyb',
    keys: [
      { envKey: 'YYB_USER_ID', label: '用户 ID', hint: '应用宝开放平台账户页的 user id' },
      { envKey: 'YYB_ACCESS_SECRET', label: '访问密钥', hint: '应用宝后台「API 密钥」' },
      { envKey: 'YYB_APP_ID', label: '应用 ID' },
    ],
  },
  {
    id: 'xiaomi',
    label: '小米',
    store: 'xiaomi',
    keys: [
      { envKey: 'MI_USER_NAME', label: '开发者账号' },
      { envKey: 'MI_PRIVATE_KEY', label: 'API 私钥', hint: '小米开放平台「应用 → 密钥」，通常是长文本' },
    ],
  },
  {
    id: 'huawei',
    label: '华为',
    store: 'huawei',
    keys: [
      { envKey: 'HW_CLIENT_ID', label: 'Client ID' },
      { envKey: 'HW_CLIENT_SECRET', label: 'Client Secret' },
      { envKey: 'HW_APP_ID', label: 'App ID' },
    ],
  },
  {
    id: 'oppo',
    label: 'OPPO',
    store: 'oppo',
    keys: [
      { envKey: 'OPPO_CLIENT_ID', label: 'Client ID' },
      { envKey: 'OPPO_CLIENT_SECRET', label: 'Client Secret' },
    ],
  },
  {
    id: 'vivo',
    label: 'vivo',
    store: 'vivo',
    keys: [
      { envKey: 'VIVO_ACCESS_KEY', label: 'Access Key' },
      { envKey: 'VIVO_ACCESS_SECRET', label: 'Access Secret' },
    ],
  },
  {
    id: 'bugly',
    label: 'Bugly 符号表',
    note: 'requireBugly 打开时必需；否则缺失只跳过符号表上传。',
    keys: [
      { envKey: 'BUGLY_APP_ID', label: 'App ID' },
      { envKey: 'BUGLY_APP_KEY', label: 'App Key' },
    ],
  },
  {
    id: 'jiagu',
    label: '360 加固',
    note: 'hardeningMode 为 disabled 时不使用。',
    keys: [
      { envKey: 'JIAGU_QID', label: 'QID' },
      { envKey: 'JIAGU_API_ID', label: 'API ID' },
      { envKey: 'JIAGU_API_KEY', label: 'API Key' },
      { envKey: 'JIAGU_KEYSTORE_PASS', label: '签名库口令', optional: true },
      { envKey: 'JIAGU_KEY_PASS', label: '签名密钥口令', optional: true },
    ],
  },
]

/** One non-secret env key offered on the page. */
export interface PlainKeyMeta {
  envKey: string
  label: string
  hint?: string
}

/** One group of non-secret env keys. */
export interface PlainGroupMeta {
  id: string
  label: string
  keys: PlainKeyMeta[]
}

const PLAIN_GROUPS: readonly PlainGroupMeta[] = [
  {
    id: 'paths',
    label: '构建路径',
    keys: [
      { envKey: 'ANDROID_HOME', label: 'Android SDK 目录', hint: '如 ~/Library/Android/sdk' },
      { envKey: 'ANDROID_BUILD_TOOLS', label: 'Build Tools 目录', hint: '需含 aapt / zipalign / apksigner' },
      { envKey: 'JAVA_HOME', label: 'JAVA_HOME' },
      { envKey: 'JIAGU_HOME', label: '360 加固客户端目录' },
    ],
  },
  {
    id: 'channel',
    label: '渠道元信息',
    keys: [
      { envKey: 'YYB_PKG_NAME', label: '应用宝包名覆盖' },
      { envKey: 'MI_PKG_NAME', label: '小米包名覆盖' },
      { envKey: 'MI_APP_NAME', label: '小米应用名称' },
      { envKey: 'MI_PRIVACY_URL', label: '小米隐私政策链接' },
      { envKey: 'MI_ICON_PATH', label: '小米图标路径' },
      { envKey: 'OPPO_PKG_NAME', label: 'OPPO 包名覆盖' },
      { envKey: 'VIVO_PKG_NAME', label: 'vivo 包名覆盖' },
      { envKey: 'BUGLY_BUNDLE_ID', label: 'Bugly Bundle ID' },
    ],
  },
  {
    id: 'jiagu',
    label: '加固参数',
    keys: [
      { envKey: 'JIAGU_FEATURES', label: '加固选项' },
      { envKey: 'JIAGU_CONFIG_NAME', label: '加固配置名' },
      { envKey: 'JIAGU_KEYSTORE_PATH', label: '签名库路径' },
      { envKey: 'JIAGU_KEY_ALIAS', label: '签名别名' },
    ],
  },
]

/** Keys allowed in `plainEnv`: plain-only keys (secret-shaped ones are rejected by config). */
export function plainOnlyKeys(): string[] {
  return [...PLAIN_ENV_KEYS].filter(key => !SECRET_ENV_KEYS.has(key)).sort()
}

/** The page's catalog, filtered against the plugin's own allowlists. */
export function buildCatalog() {
  const plainKeys = new Set(plainOnlyKeys())
  return {
    stores: STORES.map(id => ({ id, label: STORE_LABELS[id] ?? id })),
    secretGroups: SECRET_GROUPS.map(group => ({
      ...group,
      keys: group.keys.filter(key => SECRET_ENV_KEYS.has(key.envKey)),
    })),
    plainGroups: PLAIN_GROUPS.map(group => ({
      ...group,
      keys: group.keys.filter(key => plainKeys.has(key.envKey)),
    })),
    hardeningModes: [
      { value: 'required', label: '强制加固（缺少凭据即失败）' },
      { value: 'optional', label: '有凭据才加固' },
      { value: 'disabled', label: '不加固' },
    ],
  }
}

/* ------------------------------------------------------------------ *
 * Credential refs
 * ------------------------------------------------------------------ */

/** Deterministic ref name for a profile / env key pair. */
export function derivedCredentialRef(profileId: string, envKey: string): string {
  const id = profileId.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return `${REF_PREFIX}_${id}_${envKey}`
}

/** Env keys the selected stores / integrations require. */
export function requiredCredentialKeys(profile: Partial<ProfileConfig>): string[] {
  const keys = new Set<string>()
  for (const store of profile.allowedStores ?? []) {
    for (const key of REQUIRED_CREDENTIALS[store] ?? []) keys.add(key)
  }
  if (profile.requireBugly) for (const key of REQUIRED_CREDENTIALS.bugly ?? []) keys.add(key)
  if ((profile.hardeningMode ?? 'required') !== 'disabled') {
    for (const key of REQUIRED_CREDENTIALS.jiagu ?? []) keys.add(key)
  }
  return [...keys]
}

/**
 * Add a ref for every secret key of the groups this profile actually uses.
 * Existing refs are never renamed, so a profile configured by hand keeps its
 * own naming.
 */
export function ensureCredentialRefs(
  profileId: string,
  profile: ProfileConfig,
): Record<string, string> {
  const refs: Record<string, string> = { ...(profile.credentialRefs ?? {}) }
  const stores = new Set(profile.allowedStores ?? [])
  for (const group of SECRET_GROUPS) {
    const active = group.store !== undefined
      ? stores.has(group.store)
      : group.id === 'bugly'
        ? profile.requireBugly === true
        : group.id === 'jiagu'
          ? (profile.hardeningMode ?? 'required') !== 'disabled'
          : false
    if (!active) continue
    for (const key of group.keys) {
      if (!refs[key.envKey]) refs[key.envKey] = derivedCredentialRef(profileId, key.envKey)
    }
  }
  return refs
}

/* ------------------------------------------------------------------ *
 * Payload validation and merging (pure; unit-tested)
 * ------------------------------------------------------------------ */

export interface GlobalSettingsPayload {
  pythonExecutable?: string
  runtimeDir?: string
  outputMaxBytes?: number
  processTimeoutMs?: number
  auditEnabled?: boolean
}

export interface SettingsSavePayload {
  global?: GlobalSettingsPayload
  profiles?: Record<string, Partial<ProfileConfig>>
  remove?: string[]
  /** Explicit confirmation that a profile may submit to production. */
  confirmProduction?: boolean
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`)
  return value
}

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} 必须是数字`)
  return value
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${label} 必须是布尔值`)
  return value
}

function stringDict(value: unknown, label: string): Record<string, string> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} 必须是键值对象`)
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (raw === undefined || raw === null) continue
    if (typeof raw !== 'string') throw new Error(`${label}.${key} 必须是字符串`)
    out[key] = raw.trim()
  }
  return out
}

/** Coerce one profile's submitted values onto the previous row. */
function sanitizeProfile(id: string, values: Partial<ProfileConfig>, prev: ProfileConfig): ProfileConfig {
  const next: ProfileConfig = { ...prev }
  if (values.displayName !== undefined) next.displayName = requireString(values.displayName, 'displayName').trim()
  if (values.projectRoot !== undefined) {
    const value = requireString(values.projectRoot, 'projectRoot').trim().replace(/\/+$/, '')
    next.projectRoot = value === '' ? '' : value
  }
  if (values.packageName !== undefined) next.packageName = requireString(values.packageName, 'packageName').trim()
  if (values.allowedStores !== undefined) {
    if (!Array.isArray(values.allowedStores)) throw new Error('allowedStores 必须是数组')
    const seen = new Set<AndroidStore>()
    for (const raw of values.allowedStores) {
      const store = String(raw)
      if (!(STORES as readonly string[]).includes(store)) throw new Error(`未知商店 "${store}"`)
      seen.add(store as AndroidStore)
    }
    next.allowedStores = [...seen]
  }
  if (values.storePackageNames !== undefined) {
    const dict = stringDict(values.storePackageNames, 'storePackageNames')
    const kept: Partial<Record<AndroidStore, string>> = {}
    for (const [store, pkg] of Object.entries(dict)) {
      if (pkg === '') continue
      if (!(STORES as readonly string[]).includes(store)) throw new Error(`storePackageNames.${store}：未知商店`)
      kept[store as AndroidStore] = pkg
    }
    next.storePackageNames = kept
  }
  if (values.allowProductionSubmit !== undefined) {
    next.allowProductionSubmit = requireBoolean(values.allowProductionSubmit, 'allowProductionSubmit')
  }
  if (values.allowGitTag !== undefined) next.allowGitTag = requireBoolean(values.allowGitTag, 'allowGitTag')
  if (values.allowUnhardenedSubmit !== undefined) {
    next.allowUnhardenedSubmit = requireBoolean(values.allowUnhardenedSubmit, 'allowUnhardenedSubmit')
  }
  if (values.requireBugly !== undefined) next.requireBugly = requireBoolean(values.requireBugly, 'requireBugly')
  if (values.requireManagedCredentialSource !== undefined) {
    next.requireManagedCredentialSource = requireBoolean(
      values.requireManagedCredentialSource,
      'requireManagedCredentialSource',
    )
  }
  if (values.hardeningMode !== undefined) {
    const mode = requireString(values.hardeningMode, 'hardeningMode')
    if (!['required', 'optional', 'disabled'].includes(mode)) {
      throw new Error(`hardeningMode "${mode}" 必须是 required / optional / disabled`)
    }
    next.hardeningMode = mode as ProfileConfig['hardeningMode']
  }
  if (values.credentialRefs !== undefined) {
    const dict = stringDict(values.credentialRefs, 'credentialRefs')
    for (const [envKey, refName] of Object.entries(dict)) {
      if (!SECRET_ENV_KEYS.has(envKey) && !PLAIN_ENV_KEYS.has(envKey)) {
        throw new Error(`credentialRefs.${envKey}：不在环境键白名单内`)
      }
      if (!CREDENTIAL_REF_PATTERN.test(refName)) {
        throw new Error(`credentialRefs.${envKey}：ref "${refName}" 不是合法的凭据引用名`)
      }
    }
    next.credentialRefs = dict
  }
  if (values.plainEnv !== undefined) {
    const dict = stringDict(values.plainEnv, 'plainEnv')
    const kept: Record<string, string> = {}
    for (const [envKey, value] of Object.entries(dict)) {
      if (value === '') continue
      if (SECRET_ENV_KEYS.has(envKey)) throw new Error(`plainEnv.${envKey}：密钥类环境键必须走凭据库`)
      if (!PLAIN_ENV_KEYS.has(envKey)) throw new Error(`plainEnv.${envKey}：不在明文环境键白名单内`)
      kept[envKey] = value
    }
    next.plainEnv = kept
  }
  if (!next.displayName) next.displayName = id
  return next
}

/**
 * Merge a page payload into the row's configuration and validate the result.
 * Throws with a user-facing message; never writes anything.
 */
export function applySettingsPatch(cur: ConfigShape, payload: SettingsSavePayload): ConfigShape {
  const next: ConfigShape = { ...cur }

  const global = payload.global
  if (global !== undefined) {
    if (global.pythonExecutable !== undefined) {
      const value = requireString(global.pythonExecutable, 'pythonExecutable').trim()
      if (value === '') throw new Error('pythonExecutable 不能为空')
      next.pythonExecutable = value
    }
    if (global.runtimeDir !== undefined) {
      const value = requireString(global.runtimeDir, 'runtimeDir').trim()
      if (value === '') delete next.runtimeDir
      else next.runtimeDir = value
    }
    if (global.outputMaxBytes !== undefined) next.outputMaxBytes = requireNumber(global.outputMaxBytes, 'outputMaxBytes')
    if (global.processTimeoutMs !== undefined) {
      next.processTimeoutMs = requireNumber(global.processTimeoutMs, 'processTimeoutMs')
    }
    if (global.auditEnabled !== undefined) next.auditEnabled = requireBoolean(global.auditEnabled, 'auditEnabled')
  }

  const profiles: Record<string, ProfileConfig> = { ...(cur.profiles ?? {}) }
  for (const [id, values] of Object.entries(payload.profiles ?? {})) {
    if (!PROFILE_ID_PATTERN.test(id)) {
      throw new Error(`profile id "${id}" 只能用小写字母、数字和短横线，且以字母开头`)
    }
    const prev: ProfileConfig = profiles[id] ?? {
      displayName: id,
      projectRoot: '',
      allowedStores: [],
      packageName: '',
    }
    const beforeSubmit = prev.allowProductionSubmit === true
    const profile = sanitizeProfile(id, values ?? {}, prev)
    if (profile.allowProductionSubmit && !beforeSubmit && payload.confirmProduction !== true) {
      throw new Error(`打开 profile "${id}" 的生产提审开关需要页面上的明确确认`)
    }
    profile.credentialRefs = ensureCredentialRefs(id, profile)
    profiles[id] = profile
  }

  for (const id of payload.remove ?? []) delete profiles[id]
  if (Object.keys(profiles).length === 0) throw new Error('至少要保留一个 profile')

  next.profiles = profiles
  // Semantic validation (absolute projectRoot, applicationId shape, allowlists).
  resolveConfig(next)
  return next
}

/* ------------------------------------------------------------------ *
 * Read side and RPC surface
 * ------------------------------------------------------------------ */

export interface CredentialView {
  ref: string
  configured: boolean
  source: string | null
  writable?: boolean
}

export interface ProfileView extends ProfileConfig {
  projectRootExists: boolean
}

export interface SettingsSnapshot {
  global: {
    pythonExecutable: string
    runtimeDir: string | null
    outputMaxBytes: number
    processTimeoutMs: number
    auditEnabled: boolean
  }
  profiles: Record<string, ProfileView>
  credentials: Record<string, Record<string, CredentialView>>
  catalog: ReturnType<typeof buildCatalog>
}

export interface SettingsApi {
  read(): Promise<SettingsSnapshot>
  save(payload: SettingsSavePayload): Promise<{ saved: string[] }>
  saveCredential(payload: { profileId?: string; envKey?: string; value?: string }): Promise<CredentialView & { envKey: string }>
  unsetCredential(payload: { profileId?: string; envKey?: string }): Promise<CredentialView & { envKey: string }>
  doctor(payload: { profileId?: string; networkProbe?: boolean }): Promise<DoctorReport & { displayName: string }>
}

/** Build the settings-page operations on top of the live plugin runtime. */
export function createSettingsApi(runtime: PluginRuntime): SettingsApi {
  const { ctx, config } = runtime
  const entry = (ctx.fiber as unknown as { entry?: unknown } | undefined)?.entry

  async function read(): Promise<SettingsSnapshot> {
    const profiles: Record<string, ProfileView> = {}
    const credentials: Record<string, Record<string, CredentialView>> = {}
    for (const [id, profile] of Object.entries(config.profiles)) {
      profiles[id] = {
        displayName: profile.displayName,
        projectRoot: profile.projectRoot,
        allowedStores: [...profile.allowedStores],
        packageName: profile.packageName,
        storePackageNames: { ...profile.storePackageNames },
        allowProductionSubmit: profile.allowProductionSubmit,
        allowGitTag: profile.allowGitTag,
        allowUnhardenedSubmit: profile.allowUnhardenedSubmit,
        hardeningMode: profile.hardeningMode,
        requireBugly: profile.requireBugly,
        requireManagedCredentialSource: profile.requireManagedCredentialSource,
        credentialRefs: { ...profile.credentialRefs },
        plainEnv: { ...profile.plainEnv },
        projectRootExists: existsSync(profile.projectRoot),
      }
      const statuses: Record<string, CredentialView> = {}
      for (const [envKey, refName] of Object.entries(profile.credentialRefs)) {
        const info = await ctx.credentials.describe(credentialRef(refName))
        const view: CredentialView = {
          ref: refName,
          configured: info.configured,
          source: info.source ?? null,
        }
        if (info.writable !== undefined) view.writable = info.writable
        statuses[envKey] = view
      }
      credentials[id] = statuses
    }
    return {
      global: {
        pythonExecutable: config.pythonExecutable,
        runtimeDir: config.runtimeDir ?? null,
        outputMaxBytes: config.outputMaxBytes,
        processTimeoutMs: config.processTimeoutMs,
        auditEnabled: config.auditEnabled,
      },
      profiles,
      credentials,
      catalog: buildCatalog(),
    }
  }

  async function save(payload: SettingsSavePayload): Promise<{ saved: string[] }> {
    if (entry === undefined) throw new Error('当前 profile 没有可写回的配置入口（configEditor entry 缺失）')
    const editor = ctx.get('configEditor') as
      | { edit(entry: unknown, change: (cur: ConfigShape | undefined) => ConfigShape): Promise<unknown> }
      | undefined
    if (!editor) throw new Error('配置编辑器不可用：无法保存设置')
    await editor.edit(entry, cur => applySettingsPatch(cur ?? {}, payload))
    return { saved: Object.keys(payload.profiles ?? {}) }
  }

  function credentialTarget(payload: { profileId?: string; envKey?: string }): {
    refName: string
    envKey: string
  } {
    const profileId = requireString(payload.profileId, 'profileId')
    const envKey = requireString(payload.envKey, 'envKey')
    const profile = config.profiles[profileId]
    if (!profile) throw new Error(`未知 profileId "${profileId}"`)
    const refName = profile.credentialRefs[envKey]
    if (!refName) {
      throw new Error(`环境键 ${envKey} 还没有映射到凭据库 ref：先「保存配置」再录入凭据`)
    }
    return { refName, envKey }
  }

  async function saveCredential(
    payload: { profileId?: string; envKey?: string; value?: string },
  ): Promise<CredentialView & { envKey: string }> {
    const { refName, envKey } = credentialTarget(payload)
    const value = requireString(payload.value, 'value').trim()
    if (value === '') throw new Error('凭据值不能为空')
    if (value.length > 8192) throw new Error('凭据值过长（超过 8192 字符）')
    await ctx.credentials.set(credentialRef(refName), value)
    const info = await ctx.credentials.describe(credentialRef(refName))
    const view: CredentialView & { envKey: string } = {
      envKey,
      ref: refName,
      configured: info.configured,
      source: info.source ?? null,
    }
    if (info.writable !== undefined) view.writable = info.writable
    return view
  }

  async function unsetCredential(
    payload: { profileId?: string; envKey?: string },
  ): Promise<CredentialView & { envKey: string }> {
    const { refName, envKey } = credentialTarget(payload)
    await ctx.credentials.unset(credentialRef(refName))
    const info = await ctx.credentials.describe(credentialRef(refName))
    const view: CredentialView & { envKey: string } = {
      envKey,
      ref: refName,
      configured: info.configured,
      source: info.source ?? null,
    }
    if (info.writable !== undefined) view.writable = info.writable
    return view
  }

  async function doctor(
    payload: { profileId?: string; networkProbe?: boolean },
  ): Promise<DoctorReport & { displayName: string }> {
    const profileId = requireString(payload.profileId, 'profileId')
    const profile = config.profiles[profileId]
    if (!profile) throw new Error(`未知 profileId "${profileId}"`)
    const report = await collectDoctorReport(runtime, {
      profileId,
      networkProbe: payload.networkProbe === true,
    })
    return { ...report, displayName: profile.displayName }
  }

  return { read, save, saveCredential, unsetCredential, doctor }
}

const rpcFail = (message: string, code = 'error', status = 400): Response =>
  Response.json({ ok: false, error: { code, message } }, { status })

/** `POST /api/xrxs-android-publish` handler used by the Web client half. */
export function createRpcHandler(runtime: PluginRuntime): (request: Request) => Promise<Response> {
  const api = createSettingsApi(runtime)
  return async function handleRpc(request: Request): Promise<Response> {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return rpcFail('body is not JSON', 'bad-request')
    }
    const record = (body ?? {}) as { method?: unknown; payload?: unknown }
    const method = typeof record.method === 'string' ? record.method : ''
    const payload = (record.payload ?? {}) as Record<string, unknown>
    try {
      switch (method) {
        case 'settings.get':
          return Response.json({ ok: true, value: await api.read() })
        case 'settings.save':
          return Response.json({
            ok: true,
            value: await api.save(payload as unknown as SettingsSavePayload),
          })
        case 'credential.save':
          return Response.json({
            ok: true,
            value: await api.saveCredential(payload as { profileId?: string; envKey?: string; value?: string }),
          })
        case 'credential.unset':
          return Response.json({
            ok: true,
            value: await api.unsetCredential(payload as { profileId?: string; envKey?: string }),
          })
        case 'doctor':
          return Response.json({
            ok: true,
            value: await api.doctor(payload as { profileId?: string; networkProbe?: boolean }),
          })
        default:
          return rpcFail(`未知方法 ${method || '(empty)'}`, 'method-not-found', 404)
      }
    } catch (error) {
      return rpcFail(String((error as Error | undefined)?.message ?? error), 'handler-failed', 500)
    }
  }
}

/** Type-only re-export so callers can describe the payload shape. */
export type { ConfigShape }