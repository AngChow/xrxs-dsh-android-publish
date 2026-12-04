import { describe, expect, it } from 'vitest'
import type { Config as ConfigShape } from '../src/config.ts'
import {
  applySettingsPatch,
  buildCatalog,
  derivedCredentialRef,
  ensureCredentialRefs,
  plainOnlyKeys,
} from '../src/settings.ts'

function baseConfig(): ConfigShape {
  return {
    pythonExecutable: 'python3',
    profiles: {
      'xrxs-android': {
        displayName: '薪人薪事 Android',
        projectRoot: '/tmp/mobile-android',
        allowedStores: ['yyb', 'xiaomi'],
        packageName: 'com.client.xrxs.com.xrxsapp',
        hardeningMode: 'disabled',
        allowUnhardenedSubmit: true,
        credentialRefs: {
          YYB_USER_ID: 'ANDROID_PUBLISH_XRXS_YYB_USER_ID',
        },
        plainEnv: { ANDROID_HOME: '/sdk' },
      },
    },
  }
}

describe('derivedCredentialRef', () => {
  it('builds an environment-shaped ref from the profile id', () => {
    expect(derivedCredentialRef('xrxs-android', 'YYB_USER_ID'))
      .toBe('ANDROID_PUBLISH_XRXS_ANDROID_YYB_USER_ID')
    expect(derivedCredentialRef('app_2', 'MI_PRIVATE_KEY'))
      .toBe('ANDROID_PUBLISH_APP_2_MI_PRIVATE_KEY')
  })
})

describe('ensureCredentialRefs', () => {
  it('keeps existing refs and adds one per key of the selected stores', () => {
    const refs = ensureCredentialRefs('xrxs-android', baseConfig().profiles!['xrxs-android']!)
    expect(refs['YYB_USER_ID']).toBe('ANDROID_PUBLISH_XRXS_YYB_USER_ID')
    expect(refs['YYB_ACCESS_SECRET']).toBe('ANDROID_PUBLISH_XRXS_ANDROID_YYB_ACCESS_SECRET')
    expect(refs['MI_PRIVATE_KEY']).toBe('ANDROID_PUBLISH_XRXS_ANDROID_MI_PRIVATE_KEY')
    // huawei is not an allowed store of this profile
    expect(refs['HW_CLIENT_ID']).toBeUndefined()
    // hardeningMode=disabled → no 360 jiagu refs
    expect(refs['JIAGU_QID']).toBeUndefined()
  })

  it('adds jiagu and bugly groups only when the profile enables them', () => {
    const profile = { ...baseConfig().profiles!['xrxs-android']!, hardeningMode: 'required' as const, requireBugly: true }
    const refs = ensureCredentialRefs('app', profile)
    expect(refs['JIAGU_QID']).toBe('ANDROID_PUBLISH_APP_JIAGU_QID')
    expect(refs['JIAGU_KEYSTORE_PASS']).toBe('ANDROID_PUBLISH_APP_JIAGU_KEYSTORE_PASS')
    expect(refs['BUGLY_APP_KEY']).toBe('ANDROID_PUBLISH_APP_BUGLY_APP_KEY')
  })
})

describe('applySettingsPatch', () => {
  it('merges the page values and fills in missing credential refs', () => {
    const next = applySettingsPatch(baseConfig(), {
      profiles: {
        'xrxs-android': {
          displayName: '薪人薪事 Android',
          projectRoot: '/tmp/mobile-android/',
          packageName: 'com.client.xrxs.com.xrxsapp',
          allowedStores: ['yyb', 'xiaomi', 'huawei'],
          hardeningMode: 'disabled',
          plainEnv: { ANDROID_HOME: '/sdk', JAVA_HOME: '/jdk' },
        },
      },
    })
    const profile = next.profiles!['xrxs-android']!
    expect(profile.projectRoot).toBe('/tmp/mobile-android')
    expect(profile.allowedStores).toEqual(['yyb', 'xiaomi', 'huawei'])
    expect(profile.credentialRefs!['HW_APP_ID']).toBe('ANDROID_PUBLISH_XRXS_ANDROID_HW_APP_ID')
    expect(profile.credentialRefs!['YYB_USER_ID']).toBe('ANDROID_PUBLISH_XRXS_YYB_USER_ID')
    expect(profile.plainEnv).toEqual({ ANDROID_HOME: '/sdk', JAVA_HOME: '/jdk' })
  })

  it('rejects a relative projectRoot before anything is written', () => {
    expect(() => applySettingsPatch(baseConfig(), {
      profiles: { 'xrxs-android': { projectRoot: 'mobile-android' } },
    })).toThrow(/absolute path/)
  })

  it('requires explicit confirmation to enable production submit', () => {
    const payload = {
      profiles: { 'xrxs-android': { allowProductionSubmit: true } },
    }
    expect(() => applySettingsPatch(baseConfig(), payload)).toThrow(/明确确认/)
    const next = applySettingsPatch(baseConfig(), { ...payload, confirmProduction: true })
    expect(next.profiles!['xrxs-android']!.allowProductionSubmit).toBe(true)
  })

  it('does not require confirmation again while production submit stays on', () => {
    const once = applySettingsPatch(baseConfig(), {
      profiles: { 'xrxs-android': { allowProductionSubmit: true } },
      confirmProduction: true,
    })
    const twice = applySettingsPatch(once, {
      profiles: { 'xrxs-android': { allowProductionSubmit: true } },
    })
    expect(twice.profiles!['xrxs-android']!.allowProductionSubmit).toBe(true)
  })

  it('rejects plainEnv values for secret-shaped keys', () => {
    expect(() => applySettingsPatch(baseConfig(), {
      profiles: { 'xrxs-android': { plainEnv: { YYB_ACCESS_SECRET: 'oops' } } },
    })).toThrow(/密钥类环境键/)
  })

  it('adds and removes profiles, and refuses to delete the last one', () => {
    const added = applySettingsPatch(baseConfig(), {
      profiles: {
        'app-two': {
          displayName: '第二个应用',
          projectRoot: '/tmp/two',
          packageName: 'com.example.two',
          allowedStores: ['vivo'],
        },
      },
    })
    expect(Object.keys(added.profiles!).sort()).toEqual(['app-two', 'xrxs-android'])
    expect(added.profiles!['app-two']!.credentialRefs!['VIVO_ACCESS_KEY'])
      .toBe('ANDROID_PUBLISH_APP_TWO_VIVO_ACCESS_KEY')

    const removed = applySettingsPatch(added, { remove: ['app-two'] })
    expect(Object.keys(removed.profiles!)).toEqual(['xrxs-android'])

    expect(() => applySettingsPatch(removed, { remove: ['xrxs-android'] })).toThrow(/至少/)
  })

  it('rejects a profile id that cannot become a credential ref', () => {
    expect(() => applySettingsPatch(baseConfig(), {
      profiles: { 'Bad Id': { displayName: 'x' } },
    })).toThrow(/profile id/)
  })

  it('rewrites global settings and drops an emptied runtimeDir', () => {
    const next = applySettingsPatch({ ...baseConfig(), runtimeDir: '/tmp/rt' }, {
      global: { pythonExecutable: '/opt/python3', runtimeDir: '', outputMaxBytes: 65536, auditEnabled: false },
    })
    expect(next.pythonExecutable).toBe('/opt/python3')
    expect(next.runtimeDir).toBeUndefined()
    expect(next.outputMaxBytes).toBe(65536)
    expect(next.auditEnabled).toBe(false)
  })
})

describe('catalog', () => {
  it('offers all five stores and every secret group', () => {
    const catalog = buildCatalog()
    expect(catalog.stores.map(store => store.id)).toEqual(['yyb', 'xiaomi', 'huawei', 'oppo', 'vivo'])
    expect(catalog.secretGroups.map(group => group.id))
      .toEqual(['yyb', 'xiaomi', 'huawei', 'oppo', 'vivo', 'bugly', 'jiagu'])
    const keys = catalog.secretGroups.flatMap(group => group.keys.map(key => key.envKey))
    expect(keys).toContain('YYB_ACCESS_SECRET')
    expect(keys).toContain('BUGLY_APP_KEY')
    expect(keys).toContain('JIAGU_KEY_PASS')
  })

  it('only offers plain-only keys in plainEnv groups', () => {
    const plain = plainOnlyKeys()
    expect(plain).toContain('ANDROID_HOME')
    expect(plain).not.toContain('YYB_ACCESS_SECRET')
    const offered = buildCatalog().plainGroups.flatMap(group => group.keys.map(key => key.envKey))
    for (const key of offered) expect(plain).toContain(key)
  })
})
/* ------------------------------------------------------------------ *
 * Settings API wiring (fake credentials store + fake config editor)
 * ------------------------------------------------------------------ */

import { resolveConfig, type Config as RawConfig } from '../src/config.ts'
import { createSettingsApi } from '../src/settings.ts'
import type { PluginRuntime } from '../src/runtime.ts'

function fakeRuntime(raw: RawConfig = baseConfig()) {
  const secrets = new Map<string, string>()
  const writes: RawConfig[] = []
  const runtime = {
    ctx: {
      fiber: { entry: { id: 'xrxs-android-publish' } },
      credentials: {
        describe: async (ref: string) => ({
          configured: secrets.has(ref),
          source: secrets.has(ref) ? 'file' : undefined,
          writable: true,
        }),
        set: async (ref: string, value: string) => {
          secrets.set(ref, value)
        },
        unset: async (ref: string) => {
          secrets.delete(ref)
        },
      },
      get: (service: string) =>
        service === 'configEditor'
          ? {
              edit: async (entry: unknown, change: (cur: RawConfig | undefined) => RawConfig) => {
                writes.push(change(raw))
              },
            }
          : undefined,
    },
    config: resolveConfig(raw),
    rawConfig: raw,
    activeRuns: new Map<string, string>(),
    defaultRuntimeDir: '/tmp/android-publish',
  }
  return { api: createSettingsApi(runtime as unknown as PluginRuntime), secrets, writes }
}

describe('createSettingsApi', () => {
  it('reads profiles with credential state but never a value', async () => {
    const { api, secrets } = fakeRuntime()
    secrets.set('ANDROID_PUBLISH_XRXS_YYB_USER_ID', 'secret-value')
    const snapshot = await api.read()
    expect(snapshot.profiles['xrxs-android']!.displayName).toBe('薪人薪事 Android')
    expect(snapshot.credentials['xrxs-android']!['YYB_USER_ID']).toEqual({
      ref: 'ANDROID_PUBLISH_XRXS_YYB_USER_ID',
      configured: true,
      source: 'file',
      writable: true,
    })
    expect(JSON.stringify(snapshot)).not.toContain('secret-value')
    expect(snapshot.catalog.stores).toHaveLength(5)
  })

  it('stores and clears a credential for a mapped env key', async () => {
    const { api, secrets } = fakeRuntime()
    const saved = await api.saveCredential({ profileId: 'xrxs-android', envKey: 'YYB_USER_ID', value: '  abc123  ' })
    expect(saved.configured).toBe(true)
    expect(secrets.get('ANDROID_PUBLISH_XRXS_YYB_USER_ID')).toBe('abc123')
    const cleared = await api.unsetCredential({ profileId: 'xrxs-android', envKey: 'YYB_USER_ID' })
    expect(cleared.configured).toBe(false)
    expect(secrets.size).toBe(0)
  })

  it('refuses a credential whose env key is not mapped yet', async () => {
    const { api } = fakeRuntime()
    await expect(api.saveCredential({
      profileId: 'xrxs-android',
      envKey: 'MI_USER_NAME',
      value: 'x',
    })).rejects.toThrow(/先「保存配置」/)
  })

  it('writes the merged configuration through the editor', async () => {
    const { api, writes } = fakeRuntime()
    const result = await api.save({
      profiles: { 'xrxs-android': { displayName: '改名后', allowedStores: ['yyb', 'vivo'] } },
    })
    expect(result.saved).toEqual(['xrxs-android'])
    expect(writes).toHaveLength(1)
    const written = writes[0]!
    expect(written.profiles!['xrxs-android']!.displayName).toBe('改名后')
    expect(written.profiles!['xrxs-android']!.credentialRefs!['VIVO_ACCESS_KEY'])
      .toBe('ANDROID_PUBLISH_XRXS_ANDROID_VIVO_ACCESS_KEY')
    expect(written.profiles!['xrxs-android']!.allowUnhardenedSubmit).toBe(true)
  })
})
