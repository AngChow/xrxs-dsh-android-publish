/**
 * Web client half of the settings page: 项目/渠道/策略配置 + 商店凭据录入 +
 * 一键体检. Registered as a sidebar entry (`sidebar.panellist`) that opens a
 * `main` panel, mirroring `xrxs-dsh-testpack`; the release cards stay in
 * `tool.call.toolview`.
 *
 * The page talks to the Host only through `POST /api/xrxs-android-publish`
 * (see `../settings.ts`). Credential inputs are `type=password`, posted once,
 * and never read back — the Host returns configured state only.
 *
 * Only `react` is required from the browser module table.
 *
 * @module xrxs-dsh-android-publish/client/settings
 */

/** The slice of React this module uses; the module table provides it. */
export interface ReactLike {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void]
  useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => void
}

const RPC_CHANNEL = '/api/xrxs-android-publish'
const ACCENT = '#3DDC84'

/** The client bundle runs in the Web page; only keyboard events are read here. */
declare const document: {
  addEventListener(type: string, listener: (event: { key: string; stopPropagation: () => void }) => void, capture?: boolean): void
  removeEventListener(type: string, listener: (event: { key: string; stopPropagation: () => void }) => void, capture?: boolean): void
}

/* ------------------------------------------------------------------ *
 * Wire types (mirror src/settings.ts; the Host stays authoritative)
 * ------------------------------------------------------------------ */

interface CatalogKey {
  envKey: string
  label: string
  hint?: string
  optional?: boolean
}

interface SecretGroup {
  id: string
  label: string
  store?: string
  note?: string
  keys: CatalogKey[]
}

interface PlainGroup {
  id: string
  label: string
  keys: CatalogKey[]
}

interface Catalog {
  stores: { id: string; label: string }[]
  secretGroups: SecretGroup[]
  plainGroups: PlainGroup[]
  hardeningModes: { value: string; label: string }[]
}

interface ProfileForm {
  displayName: string
  projectRoot: string
  packageName: string
  allowedStores: string[]
  storePackageNames: Record<string, string>
  allowProductionSubmit: boolean
  allowGitTag: boolean
  allowUnhardenedSubmit: boolean
  hardeningMode: string
  requireBugly: boolean
  requireManagedCredentialSource: boolean
  credentialRefs: Record<string, string>
  plainEnv: Record<string, string>
  projectRootExists: boolean
}

interface CredentialStatus {
  ref: string
  configured: boolean
  source: string | null
  writable?: boolean
}

interface GlobalForm {
  pythonExecutable: string
  runtimeDir: string
  outputMaxBytes: number
  processTimeoutMs: number
  auditEnabled: boolean
}

interface Snapshot {
  global: GlobalForm
  profiles: Record<string, ProfileForm>
  credentials: Record<string, Record<string, CredentialStatus>>
  catalog: Catalog
}

interface DoctorView {
  ok: boolean
  displayName: string
  projectRoot: string
  python: { ok: boolean; version: string; dependencies: boolean }
  java: { ok: boolean }
  gradle: { ok: boolean }
  androidBuildTools: { ok: boolean }
  steps: { label: string; state: string }[]
  stores: { id: string; name: string; state: string; detail?: string }[]
  issues: string[]
  warnings: string[]
}

interface Note {
  ok: boolean
  text: string
}

/** A profile that has not been written to the row yet. */
const EMPTY_PROFILE: ProfileForm = {
  displayName: '',
  projectRoot: '',
  packageName: '',
  allowedStores: [],
  storePackageNames: {},
  allowProductionSubmit: false,
  allowGitTag: false,
  allowUnhardenedSubmit: false,
  hardeningMode: 'required',
  requireBugly: false,
  requireManagedCredentialSource: true,
  credentialRefs: {},
  plainEnv: {},
  projectRootExists: false,
}

const STYLE = `
  .ap-page { display:flex; flex-direction:column; gap:14px; color:var(--dsw-alias-label-primary); font-size:13px; max-width:860px; }
  .ap-lead { color:var(--dsw-alias-label-secondary); font-size:12.5px; line-height:1.65; }
  .ap-card { border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-1); padding:16px; display:flex; flex-direction:column; gap:12px; }
  .ap-card-head { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  .ap-card-head h3 { margin:0; font-size:13.5px; display:inline-flex; align-items:center; gap:8px; }
  .ap-badge { font-size:11px; padding:1px 8px; border-radius:10px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-weight:400; }
  .ap-badge.ok { color:var(--dsw-alias-state-success-primary); }
  .ap-badge.err { color:var(--dsw-alias-state-error-primary); }
  .ap-badge.warn { color:var(--dsw-alias-state-warn-primary); }
  .ap-grid { display:grid; grid-template-columns:1fr 1fr; gap:10px 14px; }
  .ap-row { display:flex; flex-direction:column; gap:5px; min-width:0; }
  .ap-row.wide { grid-column:1 / -1; }
  .ap-label { font-size:12px; font-weight:500; display:flex; align-items:center; gap:6px; }
  .ap-hint { font-size:11.5px; color:var(--dsw-alias-label-secondary); line-height:1.55; }
  .ap-input, .ap-select { border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); padding:7px 10px; font-size:12.5px; outline:none; width:100%; box-sizing:border-box; font-family:inherit; }
  .ap-input:focus, .ap-select:focus { border-color:${ACCENT}; }
  .ap-input.mono { font-family:var(--dsw-font-markdown-code-block-small, ui-monospace, monospace); }
  .ap-input:disabled { opacity:.5; }
  .ap-actions { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
  .ap-btn { border:none; border-radius:8px; background:var(--dsw-alias-state-business-primary, #4278EA); color:#fff; padding:7px 16px; font-size:12.5px; cursor:pointer; }
  .ap-btn.ghost { background:transparent; color:var(--dsw-alias-label-primary); border:1px solid var(--dsw-alias-border-l2); }
  .ap-btn.danger { background:transparent; color:var(--dsw-alias-state-error-primary); border:1px solid var(--dsw-alias-state-error-primary); }
  .ap-btn:disabled { opacity:.55; cursor:default; }
  .ap-note { font-size:12.5px; }
  .ap-note.ok { color:var(--dsw-alias-state-success-primary); }
  .ap-note.err { color:var(--dsw-alias-state-error-primary); }
  .ap-issues { margin:0; padding-left:18px; font-size:12px; color:var(--dsw-alias-state-error-primary); line-height:1.7; }
  .ap-oklist { margin:0; padding-left:18px; font-size:12px; color:var(--dsw-alias-label-secondary); line-height:1.7; }
  .ap-checkline { display:flex; align-items:flex-start; gap:8px; font-size:12.5px; line-height:1.5; }
  .ap-checkline input { margin-top:2px; accent-color:${ACCENT}; }
  .ap-checkline.danger { color:var(--dsw-alias-state-error-primary); }
  .ap-checks { display:flex; flex-wrap:wrap; gap:8px 16px; }
  .ap-cred { display:flex; gap:8px; align-items:center; }
  .ap-cred .ap-input { flex:1; min-width:0; }
  .ap-dot { width:8px; height:8px; border-radius:50%; flex:none; }
  .ap-dot.on { background:var(--dsw-alias-state-success-primary); }
  .ap-dot.off { background:var(--dsw-alias-state-error-primary); }
  .ap-dot.warn { background:var(--dsw-alias-state-warn-primary); }
  .ap-ref { font-size:11px; color:var(--dsw-alias-label-tertiary); overflow-wrap:anywhere; }
  .ap-chips { display:flex; flex-wrap:wrap; gap:6px; }
  .ap-chip { display:inline-flex; align-items:center; gap:5px; padding:2px 9px; border-radius:999px; border:1px solid var(--dsw-alias-border-l2); font-size:11.5px; color:var(--dsw-alias-label-secondary); }
  .ap-chip .ap-dot { width:6px; height:6px; }
  .ap-kv { display:grid; grid-template-columns:minmax(140px, 1fr) minmax(0, 1.6fr) auto; gap:8px; align-items:center; }
  .ap-group { border-top:1px solid var(--dsw-alias-border-l1); padding-top:12px; display:flex; flex-direction:column; gap:10px; }
  .ap-group:first-of-type { border-top:none; padding-top:0; }
  .ap-group-head { display:flex; align-items:center; gap:8px; font-size:12.5px; font-weight:500; }
  .ap-divider { height:1px; background:var(--dsw-alias-border-l1); }
  .ap-row-inline { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
`

/* ------------------------------------------------------------------ *
 * Module factory
 * ------------------------------------------------------------------ */

export interface SettingsModule {
  SidebarGlyph: (props: unknown) => unknown
  renderPanel: (onClose: () => void) => unknown
}

export function createSettingsModule(R: ReactLike): SettingsModule {
  const h = R.createElement

  async function rpc<T>(method: string, payload?: unknown): Promise<T> {
    const res = await fetch(RPC_CHANNEL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method, payload: payload ?? null }),
    })
    const data = (await res.json().catch(() => null)) as
      | { ok?: boolean; value?: unknown; error?: { message?: string } }
      | null
    if (!data) throw new Error('RPC 响应为空')
    if (data.ok !== true) throw new Error(data.error?.message ?? `RPC 失败（HTTP ${String(res.status)}）`)
    return data.value as T
  }

  /* ---------------- primitives ---------------- */

  function Field(props: {
    label: string
    value: string
    onChange: (next: string) => void
    hint?: string
    placeholder?: string
    wide?: boolean
    mono?: boolean
    disabled?: boolean
    type?: string
  }): unknown {
    return h('div', { className: 'ap-row' + (props.wide === true ? ' wide' : '') },
      h('label', { className: 'ap-label' }, props.label),
      h('input', {
        className: 'ap-input' + (props.mono === true ? ' mono' : ''),
        value: props.value,
        type: props.type ?? 'text',
        placeholder: props.placeholder ?? '',
        spellCheck: false,
        disabled: props.disabled === true,
        onChange: (event: { target: { value: string } }) => props.onChange(event.target.value),
      }),
      props.hint ? h('div', { className: 'ap-hint' }, props.hint) : null)
  }

  function SelectField(props: {
    label: string
    value: string
    options: { value: string; label: string }[]
    onChange: (next: string) => void
    hint?: string
    disabled?: boolean
  }): unknown {
    return h('div', { className: 'ap-row' },
      h('label', { className: 'ap-label' }, props.label),
      h('select', {
        className: 'ap-select',
        value: props.value,
        disabled: props.disabled === true,
        onChange: (event: { target: { value: string } }) => props.onChange(event.target.value),
      }, ...props.options.map(option => h('option', { key: option.value, value: option.value }, option.label))),
      props.hint ? h('div', { className: 'ap-hint' }, props.hint) : null)
  }

  function CheckField(props: {
    label: string
    checked: boolean
    onChange: (next: boolean) => void
    hint?: string
    danger?: boolean
  }): unknown {
    return h('label', { className: 'ap-checkline' + (props.danger === true ? ' danger' : '') },
      h('input', {
        type: 'checkbox',
        checked: props.checked,
        onChange: (event: { target: { checked: boolean } }) => props.onChange(event.target.checked),
      }),
      h('span', null,
        props.label,
        props.hint ? h('div', { className: 'ap-hint' }, props.hint) : null))
  }

  function Card(props: { title: string; badges?: unknown[]; children: unknown[] }): unknown {
    return h('div', { className: 'ap-card' },
      h('div', { className: 'ap-card-head' },
        h('h3', null, props.title, ...(props.badges ?? []))),
      ...props.children)
  }

  function Badge(props: { text: string; tone?: 'ok' | 'err' | 'warn' }): unknown {
    return h('span', { className: 'ap-badge' + (props.tone === undefined ? '' : ` ${props.tone}`) }, props.text)
  }

  function dotClass(status: CredentialStatus | undefined): string {
    if (status === undefined || !status.configured) return 'ap-dot off'
    if (status.source !== null && status.source !== 'file') return 'ap-dot warn'
    return 'ap-dot on'
  }

  function credHint(status: CredentialStatus | undefined): string {
    if (status === undefined) return '尚未映射到凭据库：先「保存配置」，插件会按 profile 自动补 ref'
    if (!status.configured) return `未配置（ref ${status.ref}）`
    if (status.source !== null && status.source !== 'file') {
      return `值来自 ${status.source}，生产策略要求托管凭据库（file）：在此录入会覆盖，或清掉环境变量`
    }
    return `已配置（ref ${status.ref}）`
  }

  /* ---------------- credential row ---------------- */

  function CredRow(props: {
    profileId: string
    meta: CatalogKey
    status: CredentialStatus | undefined
    onSaved: (envKey: string, status: CredentialStatus) => void
  }): unknown {
    const [value, setValue] = R.useState('')
    const [busy, setBusy] = R.useState(false)
    const [note, setNote] = R.useState<Note | null>(null)

    async function save(): Promise<void> {
      setBusy(true)
      setNote(null)
      try {
        const view = await rpc<CredentialStatus & { envKey: string }>('credential.save', {
          profileId: props.profileId,
          envKey: props.meta.envKey,
          value,
        })
        props.onSaved(props.meta.envKey, view)
        setValue('')
        setNote({ ok: true, text: '已保存到凭据库' })
      } catch (error) {
        setNote({ ok: false, text: (error as Error)?.message ?? String(error) })
      } finally {
        setBusy(false)
      }
    }

    async function clear(): Promise<void> {
      setBusy(true)
      setNote(null)
      try {
        const view = await rpc<CredentialStatus & { envKey: string }>('credential.unset', {
          profileId: props.profileId,
          envKey: props.meta.envKey,
        })
        props.onSaved(props.meta.envKey, view)
        setNote({ ok: true, text: '已清除' })
      } catch (error) {
        setNote({ ok: false, text: (error as Error)?.message ?? String(error) })
      } finally {
        setBusy(false)
      }
    }

    const mapped = props.status !== undefined
    return h('div', { className: 'ap-row wide' },
      h('label', { className: 'ap-label' },
        h('span', { className: dotClass(props.status) }),
        props.meta.label,
        props.meta.optional === true ? h(Badge, { text: '可选' }) : null,
        h('span', { className: 'ap-ref' }, props.meta.envKey)),
      props.status === undefined
        ? h('div', { className: 'ap-hint' }, credHint(props.status))
        : h('div', { className: 'ap-cred' },
          h('input', {
            className: 'ap-input',
            type: 'password',
            value,
            placeholder: props.status.configured ? '已配置（输入新值可覆盖）' : '输入后保存',
            spellCheck: false,
            autoComplete: 'new-password',
            onChange: (event: { target: { value: string } }) => setValue(event.target.value),
          }),
          h('button', {
            className: 'ap-btn',
            disabled: busy || value.trim() === '',
            onClick: () => void save(),
          }, '保存'),
          props.status.configured
            ? h('button', { className: 'ap-btn ghost', disabled: busy, onClick: () => void clear() }, '清除')
            : null),
      props.meta.hint ? h('div', { className: 'ap-hint' }, props.meta.hint) : null,
      mapped ? h('div', { className: 'ap-hint' }, credHint(props.status)) : null,
      note ? h('span', { className: 'ap-note ' + (note.ok ? 'ok' : 'err') }, note.text) : null)
  }

  /* ---------------- settings page ---------------- */

  function SettingsPage(): unknown {
    const [snap, setSnap] = R.useState<Snapshot | null>(null)
    const [loadError, setLoadError] = R.useState('')
    const [busy, setBusy] = R.useState(false)
    const [note, setNote] = R.useState<Note | null>(null)
    const [activeId, setActiveId] = R.useState('')
    const [removed, setRemoved] = R.useState<string[]>([])
    const [confirmProd, setConfirmProd] = R.useState(false)
    const [draftId, setDraftId] = R.useState<string | null>(null)
    const [pendingDelete, setPendingDelete] = R.useState(false)
    const [doctor, setDoctor] = R.useState<DoctorView | null>(null)
    /** allowProductionSubmit as persisted, so the confirm box only shows on a false→true flip. */
    const [initialSubmit, setInitialSubmit] = R.useState<Record<string, boolean>>({})

    function flagsOf(next: Snapshot): Record<string, boolean> {
      const flags: Record<string, boolean> = {}
      for (const [id, item] of Object.entries(next.profiles)) flags[id] = item.allowProductionSubmit
      return flags
    }

    async function load(retry = 2): Promise<void> {
      for (let attempt = 0; attempt <= retry; attempt++) {
        try {
          const next = await rpc<Snapshot>('settings.get')
          setSnap(next)
          setInitialSubmit(flagsOf(next))
          setLoadError('')
          setActiveId(current => {
            if (current !== '' && next.profiles[current] !== undefined) return current
            return Object.keys(next.profiles)[0] ?? ''
          })
          return
        } catch (error) {
          if (attempt === retry) setLoadError((error as Error)?.message ?? String(error))
          // A saved config restarts the plugin; give it a moment to come back.
          else await new Promise(resolve => setTimeout(resolve, 700))
        }
      }
    }

    R.useEffect(() => {
      let alive = true
      void rpc<Snapshot>('settings.get')
        .then(value => {
          if (!alive) return
          setSnap(value)
          setInitialSubmit(flagsOf(value))
          setActiveId(Object.keys(value.profiles)[0] ?? '')
        })
        .catch((error: unknown) => {
          if (alive) setLoadError((error as Error)?.message ?? String(error))
        })
      return () => {
        alive = false
      }
    }, [])

    if (loadError !== '') {
      return h('div', { className: 'ap-page' },
        h('style', null, STYLE),
        h('div', { className: 'ap-note err' }, '读取设置失败：' + loadError),
        h('button', { className: 'ap-btn ghost', onClick: () => void load() }, '重试'))
    }
    if (snap === null) {
      return h('div', { className: 'ap-page' }, h('style', null, STYLE), h('div', { className: 'ap-hint' }, '读取设置中…'))
    }

    const ids = Object.keys(snap.profiles)
    const profile = snap.profiles[activeId]
    const credentials = snap.credentials[activeId] ?? {}
    const catalog = snap.catalog

    function patchGlobal(patch: Partial<GlobalForm>): void {
      setSnap(prev => (prev === null ? prev : { ...prev, global: { ...prev.global, ...patch } }))
    }

    function patchProfile(patch: Partial<ProfileForm>): void {
      setSnap(prev => {
        if (prev === null) return prev
        const current = prev.profiles[activeId]
        if (current === undefined) return prev
        return { ...prev, profiles: { ...prev.profiles, [activeId]: { ...current, ...patch } } }
      })
    }

    function toggleStore(storeId: string, on: boolean): void {
      if (profile === undefined) return
      const next = on
        ? [...new Set([...profile.allowedStores, storeId])]
        : profile.allowedStores.filter(item => item !== storeId)
      patchProfile({ allowedStores: next })
    }

    function setPlainEnv(envKey: string, value: string): void {
      if (profile === undefined) return
      const next = { ...profile.plainEnv }
      if (value === '') delete next[envKey]
      else next[envKey] = value
      patchProfile({ plainEnv: next })
    }

    function addDraft(): void {
      const id = (draftId ?? '').trim()
      if (id === '') {
        setNote({ ok: false, text: 'profile id 不能为空' })
        return
      }
      if (snap !== null && snap.profiles[id] !== undefined) {
        setNote({ ok: false, text: `profile id "${id}" 已存在` })
        return
      }
      setSnap(prev => prev === null ? prev : ({
        ...prev,
        profiles: {
          ...prev.profiles,
          [id]: { ...EMPTY_PROFILE, displayName: id, projectRoot: '', packageName: '' },
        },
        credentials: { ...prev.credentials, [id]: {} },
      }))
      setActiveId(id)
      setInitialSubmit(flags => ({ ...flags, [id]: false }))
      setDraftId(null)
      setNote({ ok: true, text: `已添加草稿 profile「${id}」，填完路径与包名后保存配置` })
    }

    function deleteActive(): void {
      if (profile === undefined) return
      const id = activeId
      setPendingDelete(false)
      const remaining = ids.filter(item => item !== id)
      setSnap(prev => {
        if (prev === null) return prev
        const profiles = { ...prev.profiles }
        delete profiles[id]
        return { ...prev, profiles }
      })
      setActiveId(remaining[0] ?? '')
      if (removed.indexOf(id) < 0) setRemoved(list => [...list, id])
      setNote({ ok: true, text: `已删除 profile「${id}」（保存配置后生效）` })
    }

    function wireProfile(item: ProfileForm): Record<string, unknown> {
      return {
        displayName: item.displayName,
        projectRoot: item.projectRoot,
        packageName: item.packageName,
        allowedStores: item.allowedStores,
        storePackageNames: item.storePackageNames,
        allowProductionSubmit: item.allowProductionSubmit,
        allowGitTag: item.allowGitTag,
        allowUnhardenedSubmit: item.allowUnhardenedSubmit,
        hardeningMode: item.hardeningMode,
        requireBugly: item.requireBugly,
        requireManagedCredentialSource: item.requireManagedCredentialSource,
        credentialRefs: item.credentialRefs,
        plainEnv: item.plainEnv,
      }
    }

    async function save(): Promise<void> {
      if (snap === null) return
      setBusy(true)
      setNote(null)
      try {
        const profiles: Record<string, Record<string, unknown>> = {}
        for (const [id, item] of Object.entries(snap.profiles)) profiles[id] = wireProfile(item)
        const flipping = snap.profiles[activeId] !== undefined
          && snap.profiles[activeId]!.allowProductionSubmit
          && initialSubmit[activeId] === false
        await rpc('settings.save', {
          global: snap.global,
          profiles,
          remove: removed,
          confirmProduction: flipping && confirmProd,
        })
        setRemoved([])
        setConfirmProd(false)
        setNote({ ok: true, text: '已保存，插件重载中…' })
        await load()
        setNote({ ok: true, text: '已保存并生效' })
      } catch (error) {
        setNote({ ok: false, text: '保存失败：' + ((error as Error)?.message ?? String(error)) })
      } finally {
        setBusy(false)
      }
    }

    async function runDoctor(): Promise<void> {
      setBusy(true)
      setNote(null)
      try {
        const report = await rpc<DoctorView>('doctor', { profileId: activeId })
        setDoctor(report)
      } catch (error) {
        setNote({ ok: false, text: '体检失败：' + ((error as Error)?.message ?? String(error)) })
      } finally {
        setBusy(false)
      }
    }

    function credentialSaved(envKey: string, status: CredentialStatus): void {
      setSnap(prev => {
        if (prev === null) return prev
        const forProfile = { ...(prev.credentials[activeId] ?? {}), [envKey]: status }
        return { ...prev, credentials: { ...prev.credentials, [activeId]: forProfile } }
      })
    }

    /* ---- derived pieces ---- */

    const profileBadges: unknown[] = []
    if (profile !== undefined) {
      profileBadges.push(h(Badge, {
        text: profile.projectRootExists ? '路径存在' : '路径不存在',
        tone: profile.projectRootExists ? 'ok' : 'err',
      }))
      profileBadges.push(h(Badge, {
        text: profile.allowProductionSubmit ? '允许生产提审' : '生产提审关闭',
        tone: profile.allowProductionSubmit ? 'warn' : undefined,
      }))
    }

    const storeBadges = catalog.secretGroups.map(group => {
      if (group.store === undefined) {
        const active = group.id === 'bugly' ? profile?.requireBugly === true
          : group.id === 'jiagu' ? (profile?.hardeningMode ?? 'required') !== 'disabled'
            : false
        return { group, active }
      }
      return { group, active: profile?.allowedStores.includes(group.store) === true }
    })

    const groups = storeBadges.map(({ group, active }) => {
      const rows = group.keys.map(key => {
        const status = credentials[key.envKey]
        return h(CredRow, {
          key: key.envKey,
          profileId: activeId,
          meta: key,
          status,
          onSaved: credentialSaved,
        })
      })
      return h('div', { className: 'ap-group', key: group.id },
        h('div', { className: 'ap-group-head' },
          group.label,
          h(Badge, {
            text: active ? '已在用' : group.store === undefined ? '未启用' : '未勾选该商店',
            tone: active ? 'ok' : undefined,
          }),
          group.note ? h('span', { className: 'ap-hint' }, group.note) : null),
        ...rows)
    })

    const plainGroups = catalog.plainGroups.map(group => {
      const rows = group.keys.map(key => {
        const value = profile?.plainEnv[key.envKey] ?? ''
        return h('div', { className: 'ap-kv', key: key.envKey },
          h('div', { className: 'ap-row' },
            h('label', { className: 'ap-label' }, key.label, h('span', { className: 'ap-ref' }, key.envKey)),
            key.hint ? h('div', { className: 'ap-hint' }, key.hint) : null),
          h('input', {
            className: 'ap-input mono',
            value,
            placeholder: '未设置',
            spellCheck: false,
            onChange: (event: { target: { value: string } }) => setPlainEnv(key.envKey, event.target.value),
          }),
          value === ''
            ? h('span')
            : h('button', { className: 'ap-btn ghost', onClick: () => setPlainEnv(key.envKey, '') }, '清空'))
      })
      return h('div', { className: 'ap-group', key: group.id },
        h('div', { className: 'ap-group-head' }, group.label),
        ...rows)
    })

    const doctorCard = doctor === null
      ? null
      : h(Card, {
          title: '体检结果',
          badges: [
            h(Badge, {
              text: doctor.ok ? '通过' : `${String(doctor.issues.length)} 项待修复`,
              tone: doctor.ok ? 'ok' : 'err',
            }),
            h(Badge, { text: doctor.displayName }),
          ],
          children: [
            h('div', { className: 'ap-chips' }, ...doctor.steps.map(step =>
              h('span', { className: 'ap-chip', key: step.label },
                h('span', { className: 'ap-dot ' + (step.state === 'done' ? 'on' : 'off') }),
                step.label))),
            doctor.stores.length > 0
              ? h('div', { className: 'ap-chips' }, ...doctor.stores.map(store =>
                  h('span', { className: 'ap-chip', key: store.id },
                    h('span', { className: 'ap-dot ' + (store.state === 'success' ? 'on' : 'off') }),
                    `${store.name}${store.detail === undefined ? '' : ` · ${store.detail}`}`)))
              : null,
            doctor.issues.length > 0
              ? h('ul', { className: 'ap-issues' }, ...doctor.issues.map(item => h('li', { key: item }, item)))
              : null,
            doctor.warnings.length > 0
              ? h('ul', { className: 'ap-oklist' }, ...doctor.warnings.map(item => h('li', { key: item }, item)))
              : null,
            h('div', { className: 'ap-hint' },
              `Python ${doctor.python.version || '未知'} · Java ${doctor.java.ok ? '可用' : '缺失'} · gradlew ${doctor.gradle.ok ? '存在' : '缺失'} · 构建工具 ${doctor.androidBuildTools.ok ? '就绪' : '缺失'}`),
            h('div', { className: 'ap-hint' }, '体检不打包、不上传；签名与版本号预检请在会话里让 Agent 跑 android_publish_preflight。'),
          ],
        })

    return h('div', { className: 'ap-page' },
      h('style', null, STYLE),
      h('div', { className: 'ap-lead' },
        'Android 发布配置：应用路径、渠道开关、提审策略写在插件配置里，商店密钥只进 DSH 凭据库（不回显、不进日志）。改完先「保存配置」再「一键体检」。'),

      // 工具栏 + profile 选择
      h(Card, {
        title: 'Profile',
        badges: [h(Badge, { text: `${String(ids.length)} 个` })],
        children: [
          h('div', { className: 'ap-row-inline' },
            h('select', {
              className: 'ap-select',
              style: { maxWidth: 320 },
              value: activeId,
              onChange: (event: { target: { value: string } }) => setActiveId(event.target.value),
            }, ...ids.map(id => h('option', { key: id, value: id }, `${id} — ${snap.profiles[id]?.displayName ?? ''}`))),
            h('button', {
              className: 'ap-btn ghost',
              disabled: busy,
              onClick: () => setDraftId(draftId === null ? '' : null),
            }, '新建'),
            h('button', {
              className: 'ap-btn danger',
              disabled: busy || profile === undefined,
              onClick: () => setPendingDelete(true),
            }, '删除'),
            h('button', { className: 'ap-btn', disabled: busy, onClick: () => void save() }, busy ? '处理中…' : '保存配置'),
            h('button', { className: 'ap-btn ghost', disabled: busy || activeId === '', onClick: () => void runDoctor() }, '一键体检'),
            h('button', { className: 'ap-btn ghost', disabled: busy, onClick: () => void load() }, '重新读取')),
          draftId === null
            ? null
            : h('div', { className: 'ap-row-inline' },
              h('input', {
                className: 'ap-input mono',
                style: { maxWidth: 260 },
                value: draftId,
                placeholder: '新 profile id，如 xrxs-android',
                spellCheck: false,
                onChange: (event: { target: { value: string } }) => setDraftId(event.target.value),
              }),
              h('button', { className: 'ap-btn', onClick: addDraft }, '确定添加'),
              h('button', { className: 'ap-btn ghost', onClick: () => setDraftId(null) }, '取消'),
              h('div', { className: 'ap-hint' }, 'id 会写进凭据 ref 名前缀，只能用 a-z、0-9、短横线。')),
          pendingDelete
            ? h('div', { className: 'ap-row-inline' },
              h('span', { className: 'ap-note err' }, `确认删除 profile「${activeId}」？保存配置后生效，凭据库里的值不会被删除。`),
              h('button', { className: 'ap-btn danger', onClick: deleteActive }, '确认删除'),
              h('button', { className: 'ap-btn ghost', onClick: () => setPendingDelete(false) }, '取消'))
            : null,
          removed.length > 0
            ? h('div', { className: 'ap-hint' }, `待删除：${removed.join('、')}（保存后从配置里移除）`)
            : null,
          note ? h('span', { className: 'ap-note ' + (note.ok ? 'ok' : 'err') }, note.text) : null,
        ],
      }),

      profile === undefined
        ? h(Card, { title: '还没有 profile', children: [h('div', { className: 'ap-hint' }, '先「新建」一个 profile，填好项目路径与包名后保存。')] })
        : h('div', { style: { display: 'contents' } },
          h(Card, {
            title: '应用信息',
            badges: profileBadges,
            children: [
              h('div', { className: 'ap-grid' },
                h(Field, {
                  label: '显示名',
                  value: profile.displayName,
                  onChange: (value: string) => patchProfile({ displayName: value }),
                  placeholder: '薪人薪事 Android',
                }),
                h(Field, {
                  label: '包名 (applicationId)',
                  value: profile.packageName,
                  onChange: (value: string) => patchProfile({ packageName: value }),
                  placeholder: 'com.example.app',
                  mono: true,
                }),
                h(Field, {
                  label: '项目根目录',
                  value: profile.projectRoot,
                  onChange: (value: string) => patchProfile({ projectRoot: value }),
                  placeholder: '/Users/me/workspace/mobile-android',
                  hint: profile.projectRootExists
                    ? '目录存在，需含 gradlew'
                    : '绝对路径；目录不存在时体检与打包都会被拦下',
                  wide: true,
                  mono: true,
                }),
                h('div', { className: 'ap-row wide' },
                  h('label', { className: 'ap-label' }, '目标商店'),
                  h('div', { className: 'ap-checks' }, ...catalog.stores.map(store =>
                    h(CheckField, {
                      key: store.id,
                      label: store.label,
                      checked: profile.allowedStores.includes(store.id),
                      onChange: (next: boolean) => toggleStore(store.id, next),
                    }))),
                  h('div', { className: 'ap-hint' }, '只有勾选的商店才能被提审；勾选后「保存配置」会自动补齐该商店的凭据 ref。')),
              ),
              h('div', { className: 'ap-divider' }),
              h('div', { className: 'ap-label' }, '分渠道包名覆盖（留空 = 用上面的包名）'),
              h('div', { className: 'ap-grid' }, ...catalog.stores.map(store =>
                h(Field, {
                  key: store.id,
                  label: store.label,
                  value: profile.storePackageNames[store.id] ?? '',
                  onChange: (value: string) => {
                    const next = { ...profile.storePackageNames }
                    if (value.trim() === '') delete next[store.id]
                    else next[store.id] = value
                    patchProfile({ storePackageNames: next })
                  },
                  placeholder: profile.packageName,
                  mono: true,
                }))),
            ],
          }),

          h(Card, {
            title: '提审策略',
            badges: [h(Badge, { text: '决定脚本能做什么' })],
            children: [
              h('div', { className: 'ap-grid' },
                h(SelectField, {
                  label: '加固方式',
                  value: profile.hardeningMode,
                  options: catalog.hardeningModes,
                  onChange: (value: string) => patchProfile({ hardeningMode: value }),
                  hint: 'disabled 时不需要 360 加固凭据',
                }),
                h('div', { className: 'ap-row' },
                  h('label', { className: 'ap-label' }, '开关'),
                  h(CheckField, {
                    label: '允许提审未加固包',
                    checked: profile.allowUnhardenedSubmit,
                    onChange: (next: boolean) => patchProfile({ allowUnhardenedSubmit: next }),
                  }),
                  h(CheckField, {
                    label: '要求 Bugly 符号表上传成功',
                    checked: profile.requireBugly,
                    onChange: (next: boolean) => patchProfile({ requireBugly: next }),
                  }),
                  h(CheckField, {
                    label: '凭据必须来自托管凭据库',
                    hint: '生产要求 true；关掉会允许从环境变量取密钥。',
                    checked: profile.requireManagedCredentialSource,
                    onChange: (next: boolean) => patchProfile({ requireManagedCredentialSource: next }),
                  }),
                  h(CheckField, {
                    label: '提审成功后打 git tag',
                    checked: profile.allowGitTag,
                    onChange: (next: boolean) => patchProfile({ allowGitTag: next }),
                  }),
                ),
              ),
              h('div', { className: 'ap-divider' }),
              h(CheckField, {
                label: '允许生产提审（allowProductionSubmit）',
                hint: '打开后 android_publish_start 才能以 submit 模式跑；每次仍会弹审批卡片由你点选确认。',
                checked: profile.allowProductionSubmit,
                onChange: (next: boolean) => {
                  patchProfile({ allowProductionSubmit: next })
                  if (!next) setConfirmProd(false)
                },
                danger: true,
              }),
              profile.allowProductionSubmit && initialSubmit[activeId] === false
                ? h(CheckField, {
                    label: '我确认这个 profile 可以向商店提交生产版本（保存时生效）',
                    checked: confirmProd,
                    onChange: (next: boolean) => setConfirmProd(next),
                    danger: true,
                  })
                : null,
            ],
          }),

          h(Card, {
            title: '商店凭据',
            badges: [h(Badge, { text: '只进凭据库' })],
            children: [
              h('div', { className: 'ap-hint' },
                '值一次性 POST 给本机 Host 并写入 DSH 凭据库，页面之后只显示「已配置 / 未配置」。新勾选的商店要先保存配置，凭据行才会出现。'),
              ...groups,
            ],
          }),

          h(Card, {
            title: '构建环境',
            badges: [h(Badge, { text: '本机路径' })],
            children: [
              h('div', { className: 'ap-grid' },
                h(Field, {
                  label: 'Python 解释器',
                  value: snap.global.pythonExecutable,
                  onChange: (value: string) => patchGlobal({ pythonExecutable: value }),
                  hint: '需已装 requests / pycryptodome / cryptography',
                  mono: true,
                }),
                h(Field, {
                  label: '输出上限（字节）',
                  value: String(snap.global.outputMaxBytes),
                  onChange: (value: string) => patchGlobal({ outputMaxBytes: Number(value.replace(/[^0-9]/g, '')) || 0 }),
                  hint: '工具单次返回与任务环形缓冲上限，最小 16384',
                  mono: true,
                }),
                h(Field, {
                  label: '任务超时（毫秒）',
                  value: String(snap.global.processTimeoutMs),
                  onChange: (value: string) => patchGlobal({ processTimeoutMs: Number(value.replace(/[^0-9]/g, '')) || 0 }),
                  hint: '打包 + 上传的整体上限，默认 1 小时',
                  mono: true,
                }),
                h(Field, {
                  label: '运行目录（留空用 ~/.dsh/android-publish）',
                  value: snap.global.runtimeDir ?? '',
                  onChange: (value: string) => patchGlobal({ runtimeDir: value }),
                  mono: true,
                }),
              ),
              h(CheckField, {
                label: '写审计日志（audit.ndjson）',
                checked: snap.global.auditEnabled,
                onChange: (next: boolean) => patchGlobal({ auditEnabled: next }),
              }),
              h('div', { className: 'ap-divider' }),
              ...plainGroups,
            ],
          }),

          doctorCard,
        ),
    )
  }

  /* ---------------- panel shell ---------------- */

  function PanelPage(props: { onClose: () => void }): unknown {
    R.useEffect(() => {
      const onKeyDown = (event: { key: string; stopPropagation: () => void }): void => {
        if (event.key !== 'Escape') return
        event.stopPropagation()
        props.onClose()
      }
      document.addEventListener('keydown', onKeyDown, true)
      return () => document.removeEventListener('keydown', onKeyDown, true)
    }, [props.onClose])

    return h('section', { className: 'ap-panel', 'aria-label': PANEL_LABEL },
      h('style', null, PANEL_STYLE),
      h('header', { className: 'ap-panel-head' },
        h('div', null,
          h('h2', { className: 'ap-panel-title' }, PANEL_LABEL),
          h('p', { className: 'ap-panel-sub' }, '应用路径、目标商店、提审策略与商店凭据；改完先「保存配置」再「一键体检」。')),
        h('button', { className: 'ap-panel-close', type: 'button', onClick: props.onClose }, '返回对话')),
      h('div', { className: 'ap-panel-body' }, h(SettingsPage)))
  }

  function SidebarGlyph(props: unknown): unknown {
    const size = (() => {
      const value = (props as { size?: unknown } | null)?.size
      return typeof value === 'number' ? value : 18
    })()
    return h('svg', {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.8,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    h('path', { d: 'M7 9.5a5 5 0 0 1 10 0v3a5 5 0 0 1-10 0z' }),
    h('path', { d: 'M9.5 9.8h.01M14.5 9.8h.01' }),
    h('path', { d: 'M8.4 7 6.8 4.8M15.6 7l1.6-2.2M7 9.5H4.6M17 9.5h2.4' }))
  }

  return {
    SidebarGlyph,
    renderPanel: onClose => h(PanelPage, { onClose }),
  }
}

/** Sidebar label and panel id, shared with the client entry. */
export const PANEL_ID = 'xrxs-dsh-android-publish'
export const PANEL_LABEL = 'Android 发布'

const PANEL_STYLE = `
  .ap-panel { box-sizing:border-box; height:100%; min-height:0; display:flex; flex-direction:column;
    background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); }
  .ap-panel-head { display:flex; align-items:flex-start; justify-content:space-between; gap:16px;
    padding:calc(18px + var(--dsh-frame-top-clearance, 0px)) clamp(20px, 4vw, 48px) 14px;
    border-bottom:1px solid var(--dsw-alias-border-l3); }
  .ap-panel-title { margin:0; font-size:15px; font-weight:600; }
  .ap-panel-sub { margin:4px 0 0; font-size:12px; color:var(--dsw-alias-label-secondary); }
  .ap-panel-close { flex:none; border:1px solid var(--dsw-alias-border-l2); border-radius:8px;
    background:transparent; color:var(--dsw-alias-label-secondary); padding:5px 12px;
    font-size:12px; cursor:pointer; }
  .ap-panel-close:hover { color:var(--dsw-alias-label-primary); }
  .ap-panel-body { flex:1 1 auto; min-height:0; overflow:auto;
    padding:18px clamp(20px, 4vw, 48px) 40px; }
`