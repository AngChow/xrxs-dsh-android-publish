import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildChildArgv, DEFAULT_UPDATE_DESC, normalizeRequest, type PublishRequestInput } from '../src/request.ts'
import { resolveConfig } from '../src/config.ts'
import { createRuntime } from '../src/runtime.ts'
import { createRedactor } from '../src/redact.ts'

const fixtureRoot = path.join(os.tmpdir(), 'ap-test-project')

beforeAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true })
  mkdirSync(fixtureRoot, { recursive: true })
  writeFileSync(path.join(fixtureRoot, 'gradlew'), '#!/bin/sh\n')
  chmodSync(path.join(fixtureRoot, 'gradlew'), 0o755)
  // 两段式流程：submit 前必须存在第一步写下的构建记录
  mkdirSync(path.join(fixtureRoot, 'build/xrxs-publish'), { recursive: true })
  writeFileSync(path.join(fixtureRoot, 'build/xrxs-publish/manifest.json'), '{"schema":1}')
  writeFileSync(path.join(fixtureRoot, 'hardened.apk'), 'stub')
})

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true })
})

function runtime(overrides: Record<string, unknown> = {}) {
  const config = resolveConfig({
    profiles: {
      test: {
        displayName: 'T',
        projectRoot: fixtureRoot,
        allowedStores: ['yyb', 'xiaomi'],
        packageName: 'com.xrxs.example',
        ...overrides,
      },
    },
  })
  // @ts-expect-error partial fake context is fine for pure helpers
  return createRuntime({}, config)
}

function input(overrides: Partial<PublishRequestInput> = {}): PublishRequestInput {
  return {
    profileId: 'test',
    stores: ['yyb'],
    mode: 'packageOnly',
    ...overrides,
  }
}

describe('request normalization', () => {
  it('rejects empty store list', async () => {
    await expect(normalizeRequest(runtime(), input({ stores: [] })))
      .rejects.toThrow(/at least one explicit store/)
  })

  it('rejects stores outside allowedStores', async () => {
    await expect(normalizeRequest(runtime(), input({ stores: ['oppo'] as never })))
      .rejects.toThrow(/not in profile/)
  })

  it('blocks submit when allowProductionSubmit is false', async () => {
    await expect(normalizeRequest(runtime(), input({ mode: 'submit' })))
      .rejects.toThrow(/allowProductionSubmit/)
  })

  it('allows submit when profile policy permits and a hardened APK is given', async () => {
    const request = await normalizeRequest(
      runtime({ allowProductionSubmit: true }),
      input({ mode: 'submit', hardenedApkPath: path.join(fixtureRoot, 'hardened.apk') }),
    )
    expect(request.mode).toBe('submit')
    expect(request.willBuild).toBe(false)
    expect(request.willVerifyHardened).toBe(true)
    expect(request.willUploadBugly).toBe(true)
    expect(request.willGitTag).toBe(false)
  })

  it('rejects submit without hardenedApkPath', async () => {
    await expect(normalizeRequest(runtime({ allowProductionSubmit: true }), input({ mode: 'submit' })))
      .rejects.toThrow(/requires hardenedApkPath/)
  })

  it('rejects hardenedApkPath in packageOnly mode', async () => {
    await expect(normalizeRequest(runtime(), input({
      mode: 'packageOnly',
      hardenedApkPath: path.join(fixtureRoot, 'hardened.apk'),
    }))).rejects.toThrow(/must not take hardenedApkPath/)
  })

  it('uses the fixed default updateDesc when omitted or blank', async () => {
    expect((await normalizeRequest(runtime(), input())).updateDesc).toBe(DEFAULT_UPDATE_DESC)
    expect((await normalizeRequest(runtime(), input({ updateDesc: '   ' }))).updateDesc).toBe(DEFAULT_UPDATE_DESC)
  })

  it('passes an explicit updateDesc through unchanged', async () => {
    const request = await normalizeRequest(runtime(), input({ updateDesc: '  本次更新：安全加固。  ' }))
    expect(request.updateDesc).toBe('本次更新：安全加固。')
  })

  it('rejects an oversized updateDesc', async () => {
    await expect(normalizeRequest(runtime(), input({ updateDesc: 'x'.repeat(301) }))).rejects.toThrow(/300/)
  })

  it('rejects invalid onlineTime format', async () => {
    await expect(normalizeRequest(runtime(), input({ onlineTime: '2026/10/29 12:00' })))
      .rejects.toThrow(/YYYY-MM-DD HH:MM:SS/)
  })

  it('rejects relative hardenedApkPath', async () => {
    await expect(normalizeRequest(runtime(), input({ hardenedApkPath: 'relative.apk' })))
      .rejects.toThrow(/absolute/)
  })
})

describe('command construction policy', () => {
  it('packageOnly runs the build phase only', async () => {
    const request = await normalizeRequest(runtime(), input({ mode: 'packageOnly' }))
    const argv = buildChildArgv(request)
    expect(argv).toContain('--phase')
    expect(argv[argv.indexOf('--phase') + 1]).toBe('build')
    expect(argv).toContain('--skip-check')
    expect(argv).toContain('--skip-git')
    expect(argv).not.toContain('--store')
    expect(argv).not.toContain('--i-know-this-submits-to-production')
  })

  it('submit runs the distribute phase with the hardened APK and manifest', async () => {
    const request = await normalizeRequest(
      runtime({ allowProductionSubmit: true }),
      input({ mode: 'submit', hardenedApkPath: path.join(fixtureRoot, 'hardened.apk') }),
    )
    const argv = buildChildArgv(request)
    expect(argv[argv.indexOf('--phase') + 1]).toBe('distribute')
    expect(argv).toContain('--manifest')
    expect(argv).toContain('--hardened-apk')
    expect(argv).toContain('--i-know-this-submits-to-production')
    expect(argv).toContain('--skip-git') // allowGitTag defaults false
  })

  it('allowGitTag omits --skip-git and keeps the main-branch merge', async () => {
    const request = await normalizeRequest(
      runtime({ allowProductionSubmit: true, allowGitTag: true }),
      input({ mode: 'submit', hardenedApkPath: path.join(fixtureRoot, 'hardened.apk') }),
    )
    const argv = buildChildArgv(request)
    expect(argv).not.toContain('--skip-git')
    expect(argv).not.toContain('--no-git-merge')
  })

  it('gitMergeToMain=false only tags without touching the main branch', async () => {
    const request = await normalizeRequest(
      runtime({ allowProductionSubmit: true, allowGitTag: true, gitMergeToMain: false }),
      input({ mode: 'submit', hardenedApkPath: path.join(fixtureRoot, 'hardened.apk') }),
    )
    expect(buildChildArgv(request)).toContain('--no-git-merge')
  })

  it('passes explicit repeated stores in submit mode', async () => {
    const request = await normalizeRequest(
      runtime({ allowProductionSubmit: true }),
      input({ mode: 'submit', stores: ['yyb', 'xiaomi'], hardenedApkPath: path.join(fixtureRoot, 'hardened.apk') }),
    )
    const argv = buildChildArgv(request)
    expect(argv.filter(a => a === '--store')).toHaveLength(2)
    expect(argv).toContain('yyb')
    expect(argv).toContain('xiaomi')
  })

  it('passes updateDesc and projectRoot', async () => {
    const request = await normalizeRequest(runtime(), input())
    const argv = buildChildArgv(request)
    expect(argv).toContain('--update-desc')
    expect(argv[argv.indexOf('--update-desc') + 1]).toBe(DEFAULT_UPDATE_DESC)
    expect(argv[argv.length - 1]).toBe(request.projectRoot)
  })
})

describe('redactor', () => {
  it('replaces exact secret substrings', () => {
    const redactor = createRedactor(['super-secret-value', 'short'])
    expect(redactor.redact('token=super-secret-value rest')).toBe('token=[redacted] rest')
    expect(redactor.redact('normal output')).toBe('normal output')
  })

  it('ignores very short values to avoid destructive replacement', () => {
    const redactor = createRedactor(['ab'])
    expect(redactor.redact('ab ab ab')).toBe('ab ab ab')
  })

  it('redacts inside nested JSON values', () => {
    const redactor = createRedactor(['super-secret-value'])
    const out = redactor.redactKnown({ a: ['token=super-secret-value'], b: { c: 'ok' } })
    expect(JSON.stringify(out)).not.toContain('super-secret-value')
  })
})
