/**
 * Cooperative `__dshNativeTabs` sidebar host & native WorkspaceBrowser Octo tab
 * for DSH >= 0.3.0 (0.3.x / 0.4.x+). Zero polling once attached, zero DOM observers.
 */
import { useMemo, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { ConversationSummary, DshClientContext } from '../../contracts/index.ts'
import type { StudioStore } from '../store/sse-store.ts'
import {
  filterSessionList,
  filterTaskWorkspaces,
  isSyntheticOctoWorkspace,
  projectOctoWorkspaces,
  type OctoTreeLabels,
} from './octo-tree-projection.ts'

export type TabLang = 'zh' | 'en'
type StatusFilter = '' | 'active' | 'review'

export interface NativeTabDef {
  readonly id: string
  readonly label: string | (() => string)
  readonly order?: number
  readonly matchSession?: (sessionId: string) => boolean
  readonly render: ComponentType<Record<string, unknown>>
}

export interface NativeTabOpener {
  readonly id: string
  readonly order?: number
  readonly matchSession: (sessionId: string) => boolean
  readonly open: (sessionId: string, hostOpen?: (id: string) => void) => void
}

export interface NativeTabRegistry {
  readonly version: number
  readonly officialTree: ComponentType<Record<string, unknown>>
  readonly sessionFilters: Array<(sessionId: string) => boolean>
  readonly sessionOpeners: NativeTabOpener[]
  getTabs(): NativeTabDef[]
  getRevision(): number
  subscribe(listener: () => void): () => void
  insert(tab: NativeTabDef): () => void
  addSessionFilter(fn: (sessionId: string) => boolean): () => void
  addSessionOpener(opener: NativeTabOpener): () => void
}

interface SlotEntryLike {
  component?: ComponentType<Record<string, unknown>> & {
    __dshNativeTabs?: NativeTabRegistry
    __dshNativeTabHost?: boolean
    __dshNativeTabWrapped?: boolean
  }
  locale?: string
  registrant?: string
}

type SlotsWithInspect = DshClientContext['slots'] & {
  entriesOfSlot?: (name: string) => SlotEntryLike[] | undefined
  entries?: (name: string) => SlotEntryLike[] | undefined
  subscribe?: (name: string, listener: () => void) => () => void
}

type SessionListLike = {
  readonly ids: readonly string[]
  readonly byId: Readonly<Record<string, { readonly title?: string; readonly updatedAt?: number } | undefined>>
}

type WorkspaceListLike = {
  readonly items: ReadonlyArray<{ readonly sessionIds?: readonly string[] }>
  readonly archivedSessionIds?: readonly string[]
}

type SelectorHook<T> = <R>(select: (state: T) => R, equal?: (a: R, b: R) => boolean) => R
type SearchFn = (...args: unknown[]) => Promise<{ items: Array<{ id?: string; sessionId?: string }>; hasMore?: boolean }>
type WsTarget = { value?: { workspaceId?: unknown } } | undefined

interface NativeViewState {
  groupBy: 'workspace' | 'workspace-tree' | 'flat'
  archivedFilter: 'default' | 'show' | 'only'
  orderBy: 'manual' | 'updated'
  groupExpansion: Record<string, boolean>
  sessionOrderByAccount: Record<string, string[]>
}

export const SIDEBAR_TAB_CSS = `.d-ts,.d-fb{--db:var(--dsw-alias-border-l3,color-mix(in srgb,currentColor 14%,transparent));--bp:var(--dsw-alias-brand-primary,#3471d4)}.d-ts{display:flex;flex-direction:column;min-height:0;flex:1}.d-tb{display:flex;gap:3px;padding:4px 8px 2px;border-bottom:1px solid var(--db)}.d-tt{border:0;background:0 0;color:inherit;opacity:.68;padding:4px 8px;border-radius:6px;font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}.d-tt[aria-selected=true]{opacity:1;font-weight:650;background:color-mix(in srgb,currentColor 9%,transparent)}.d-fb{display:flex;align-items:center;justify-content:space-between;gap:6px;margin:2px 12px 0;min-height:28px;font-size:12px}.d-fc{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;opacity:.68;font-size:11.5px;min-width:0}.d-fa{display:flex;align-items:center;gap:4px;flex:none}.d-fn{border:1px solid var(--db);background:0 0;color:inherit;padding:2px 7px;border-radius:6px;font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}.d-fm{position:relative}.d-fm>summary{display:flex;align-items:center;gap:4px;list-style:none;padding:3px 7px;border-radius:6px;font-size:11px;cursor:pointer;user-select:none}.d-fm>summary::-webkit-details-marker{display:none}.d-fn:hover,.d-fm>summary:hover,.d-fm[open]>summary{background:color-mix(in srgb,currentColor 7%,transparent)}.d-fd{width:5px;height:5px;border-radius:50%;background:var(--bp)}.d-fp{position:absolute;inset-inline-end:0;top:calc(100% + 5px);z-index:40;width:206px;max-width:calc(100vw - 32px);box-sizing:border-box;display:grid;gap:8px;padding:10px;border:1px solid var(--db);background:var(--dsw-alias-bg-layer-1,Canvas);box-shadow:0 8px 24px #0002;border-radius:10px}.d-fp label{display:grid;gap:3px;font-size:11.5px;font-weight:550}.d-fp select{width:100%;min-height:28px;padding:3px 6px;border:1px solid var(--db);border-radius:6px;background:0 0;color:inherit;font:inherit;font-size:12px}.d-fr{border:0;background:color-mix(in srgb,currentColor 7%,transparent);color:inherit;font:inherit;font-size:11.5px;border-radius:6px;cursor:pointer;padding:4px}`

const TEXT = {
  zh: ['任务', '工作台', '筛选', '全部 Bot', '全部', '类型', '状态', '私聊', '群聊', '子区', '主群聊', '其他子区', '处理中', '待留意', '重置', '暂无 Octo 会话', 'Bot'],
  en: ['Tasks', 'Studio', 'Filter', 'All bots', 'All', 'Type', 'Status', 'DM', 'Group', 'Topic', 'Main', 'Other', 'Active', 'Review', 'Reset', 'No Octo chats', 'Bot'],
} as const

const copyOrders = (o: Readonly<Record<string, readonly string[]>>): Record<string, string[]> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, [...v]]))

const wrapMemo = <T extends object>(hook: SelectorHook<T>, cache: WeakMap<object, T>, map: (raw: T) => T): SelectorHook<T> =>
  (select, equal) => hook((raw) => {
    let v = cache.get(raw)
    if (!v) { v = map(raw); cache.set(raw, v) }
    return select(v)
  }, equal)

const guardSyn = <F extends ((id: unknown, ...a: unknown[]) => unknown) | undefined>(fn: F) =>
  fn && ((id: unknown, ...a: unknown[]) => (isSyntheticOctoWorkspace(id) ? undefined : fn(id, ...a)))

const wrapSearch = (fn: SearchFn | undefined, keep: (id: string) => boolean, missingOk: boolean) =>
  fn && (async (...args: unknown[]) => {
    const r = await fn(...args)
    return { ...r, items: r.items.filter((x) => { const id = x.sessionId ?? x.id; return typeof id === 'string' ? keep(id) : missingOk }) }
  })

function createNativeTabRegistry(officialTree: ComponentType<Record<string, unknown>>): NativeTabRegistry {
  const tabs = new Map<string, NativeTabDef>()
  const listeners = new Set<() => void>()
  const sessionFilters: Array<(sessionId: string) => boolean> = []
  const sessionOpeners: NativeTabOpener[] = []
  let items: NativeTabDef[] = []
  let revision = 0
  const emit = () => { revision += 1; for (const fn of listeners) fn() }
  const rebuild = () => { items = [...tabs.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0)); emit() }
  const push = <T,>(arr: T[], v: T) => {
    arr.push(v); emit()
    return () => { const i = arr.indexOf(v); if (i !== -1) { arr.splice(i, 1); emit() } }
  }
  return {
    version: 1, officialTree, sessionFilters, sessionOpeners,
    getTabs: () => items,
    getRevision: () => revision,
    subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    insert: (tab) => {
      tabs.set(tab.id, tab); rebuild()
      return () => { if (tabs.get(tab.id) === tab) { tabs.delete(tab.id); rebuild() } }
    },
    addSessionFilter: (fn) => push(sessionFilters, fn),
    addSessionOpener: (op) => push(sessionOpeners, op),
  }
}

export function createOctoSidebarTabComponent(opts: {
  store: StudioStore
  getLang: () => TabLang
  subscribeLang: (listener: () => void) => () => void
  onOpenSession: (sessionId: string) => void
  onOpenStudio: () => void
  officialTree?: ComponentType<Record<string, unknown>>
  getSessionTitle?: (sessionId: string) => string | undefined
}): ComponentType<Record<string, unknown>> {
  const { store, getLang, subscribeLang, onOpenSession, onOpenStudio, officialTree, getSessionTitle } = opts

  function NativeOctoView({ Official, hostProps }: {
    Official: ComponentType<Record<string, unknown>>
    hostProps: Record<string, unknown>
  }) {
    const lang = useSyncExternalStore(subscribeLang, getLang, getLang)
    const state = useSyncExternalStore(store.subscribe, store.getState, store.getState)
    const t = TEXT[lang]
    const [botId, setBotId] = useState('')
    const [kind, setKind] = useState('')
    const [status, setStatus] = useState<StatusFilter>('')
    const [view, setView] = useState<NativeViewState>({
      groupBy: 'workspace-tree', archivedFilter: 'default', orderBy: 'updated',
      groupExpansion: {}, sessionOrderByAccount: {},
    })

    const hostSessions = hostProps.useSessions as SelectorHook<SessionListLike>
    const hostWorkspaces = (hostProps.octoUseWorkspaces ?? hostProps.useWorkspaces) as SelectorHook<WorkspaceListLike>
    const sessions = hostSessions((s) => s)

    const accounts = useMemo(
      () => state.accountIds.map((id) => state.accountsById[id]).filter((a): a is NonNullable<typeof a> => Boolean(a)),
      [state.accountIds, state.accountsById],
    )
    const multiBot = accounts.length > 1 && !botId
    const labels = useMemo<OctoTreeLabels>(() => ({
      dm: t[7], group: t[8], topic: t[9], mainArea: t[10], otherTopics: t[11], botFallback: t[16],
    }), [t])

    const rows = useMemo(() => {
      const k = Number(kind) || 0
      const out: ConversationSummary[] = []
      for (const id of state.conversationIds) {
        const c = state.conversationsById[id]
        if (!c || (botId && c.accountId !== botId) || (k && c.type !== k)) continue
        if (status === 'active' && c.state !== 'running' && c.state !== 'waiting') continue
        if (status === 'review' && c.state !== 'review') continue
        out.push(c)
      }
      return out
    }, [state.conversationIds, state.conversationsById, botId, kind, status])

    const visibleIds = useMemo(() => new Set(rows.map((r) => r.id)), [rows])
    const sCache = useMemo(() => new WeakMap<object, SessionListLike>(), [visibleIds])
    const archiveOnly = view.archivedFilter === 'only'
    const wCache = useMemo(() => new WeakMap<object, WorkspaceListLike>(), [rows, sessions.byId, multiBot, labels, archiveOnly])
    const defaultExpansion = useMemo(
      () => projectOctoWorkspaces(rows, sessions.byId, { multiBot, labels, archivedOnly: false }).defaultExpansion,
      [rows, sessions.byId, multiBot, labels],
    )

    const actions = useMemo(() => ({
      setGroupBy: (groupBy: NativeViewState['groupBy']) => setView((c) => (c.groupBy === groupBy ? c : { ...c, groupBy })),
      setArchivedFilter: (archivedFilter: NativeViewState['archivedFilter']) => setView((c) => (c.archivedFilter === archivedFilter ? c : { ...c, archivedFilter })),
      setOrderBy: (orderBy: NativeViewState['orderBy'], orders?: Readonly<Record<string, readonly string[]>>) => setView((c) => (
        c.orderBy === orderBy ? c : { ...c, orderBy, sessionOrderByAccount: orderBy === 'manual' && orders ? copyOrders(orders) : {} }
      )),
      setSessionOrder: (key: string, order: readonly string[], init?: Readonly<Record<string, readonly string[]>>) => setView((c) => ({
        ...c, orderBy: 'manual',
        sessionOrderByAccount: { ...(c.orderBy === 'manual' ? c.sessionOrderByAccount : (init ? copyOrders(init) : {})), [key]: [...order] },
      })),
      setGroupExpanded: (key: string, expanded: boolean) => setView((c) => (
        c.groupExpansion[key] === expanded ? c : { ...c, groupExpansion: { ...c.groupExpansion, [key]: expanded } }
      )),
      retainAccountKeys: () => {},
      syncSessionOrders: (orders: Readonly<Record<string, readonly string[]>>) => setView((c) => (
        c.orderBy !== 'manual' ? c : { ...c, sessionOrderByAccount: { ...c.sessionOrderByAccount, ...copyOrders(orders) } }
      )),
    }), [])

    const viewProj = useMemo<NativeViewState>(() => ({
      ...view,
      groupBy: archiveOnly || view.groupBy === 'workspace' ? 'workspace' : view.groupBy,
      groupExpansion: { ...defaultExpansion, ...view.groupExpansion },
    }), [view, archiveOnly, defaultExpansion])

    const useSessions = useMemo(() => wrapMemo(hostSessions, sCache, (raw) => filterSessionList(raw, (id) => visibleIds.has(id))), [hostSessions, sCache, visibleIds])
    const useWorkspaces = useMemo(() => wrapMemo(hostWorkspaces, wCache, (raw) => ({
      ...raw,
      items: projectOctoWorkspaces(rows, sessions.byId, { multiBot, labels, archivedOnly: archiveOnly, archivedIds: raw.archivedSessionIds }).items,
    })), [hostWorkspaces, wCache, rows, sessions.byId, multiBot, labels, archiveOnly])

    const ctxMenu = hostProps.useContextMenu as (() => { getTriggerProps: (tg: WsTarget, ...a: unknown[]) => unknown } & Record<string, unknown>) | undefined
    const factory = hostProps.renderFactorySlot as ((sl: unknown, ow: { target?: WsTarget } | undefined, ...a: unknown[]) => unknown) | undefined
    const wsAccess = hostProps.useWorkspaceAccess as ((id: unknown, ...a: unknown[]) => unknown) | undefined
    const hostT = hostProps.t as ((k: string, p?: unknown) => string) | undefined

    const wrapField = (k: string, fn: unknown) => (fn ? { [k]: guardSyn(fn as (id: unknown, ...a: unknown[]) => unknown) } : {})
    const nativeProps: Record<string, unknown> = {
      ...hostProps, actions, useSessions, useWorkspaces,
      useStore: <R,>(sel: (s: NativeViewState) => R) => sel(viewProj),
      startSession: guardSyn(hostProps.startSession as ((id: unknown, ...a: unknown[]) => unknown) | undefined) ?? (() => undefined),
      useWorkspaceAccess: (id: unknown, ...a: unknown[]) => !isSyntheticOctoWorkspace(id) && Boolean(wsAccess?.(id, ...a)),
      ...(ctxMenu && {
        useContextMenu: () => {
          const m = ctxMenu()
          return { ...m, getTriggerProps: (tg: WsTarget, ...a: unknown[]) => m.getTriggerProps(isSyntheticOctoWorkspace(tg?.value?.workspaceId) ? undefined : tg, ...a) }
        },
      }),
      ...(factory && {
        renderFactorySlot: (sl: unknown, ow: { target?: WsTarget } | undefined, ...a: unknown[]) => (
          isSyntheticOctoWorkspace(ow?.target?.value?.workspaceId) ? null : factory(sl, ow, ...a)
        ),
      }),
      ...wrapField('renameWorkspace', hostProps.renameWorkspace),
      ...wrapField('deleteWorkspace', hostProps.deleteWorkspace),
      ...wrapField('insertWorkspaceBefore', hostProps.insertWorkspaceBefore),
      ...(hostProps.searchSessions ? { searchSessions: wrapSearch(hostProps.searchSessions as SearchFn, (id) => visibleIds.has(id), false) } : {}),
      t: (k: string, p?: unknown) => (k === 'section.workspaces' || k === 'section.sessions' ? 'Octo' : (hostT ? hostT(k, p) : k)),
    }

    const filtered = Boolean(botId || kind || status)
    const ctxText = [
      botId ? (accounts.find((a) => a.id === botId)?.label || t[16]) : t[3],
      kind === '1' ? t[7] : kind === '2' ? t[8] : kind === '5' ? t[9] : '',
      status === 'active' ? t[12] : status === 'review' ? t[13] : '',
    ].filter(Boolean).join(' · ')
    const sel = (lbl: string, val: string, set: (v: string) => void, optsList: ReadonlyArray<readonly [string, string]>) => (
      <label>{lbl}<select value={val} onChange={(e) => set(e.target.value)}>
        <option value="">{t[4]}</option>
        {optsList.map(([v, n]) => <option key={v} value={v}>{n}</option>)}
      </select></label>
    )

    return (
      <>
        {hostProps.wide !== false && (
          <div className="d-fb" data-octo-sidebar-tab="v3-native">
            <span className="d-fc" title={ctxText}>{ctxText}</span>
            <div className="d-fa">
              <details
                className="d-fm"
                onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) e.currentTarget.open = false }}
                onKeyDown={(e) => { if (e.key === 'Escape') { e.currentTarget.open = false; e.currentTarget.querySelector('summary')?.focus() } }}
              >
                <summary aria-label={t[2]}>
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <path d="M2 4h12M4 8h8M6 12h4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                  </svg>
                  {t[2]}{filtered && <span className="d-fd" />}
                </summary>
                <div className="d-fp">
                  {accounts.length > 1 && sel('Bot', botId, setBotId, accounts.map((a) => [a.id, a.label] as const))}
                  {sel(t[5], kind, setKind, [['1', t[7]], ['2', t[8]], ['5', t[9]]])}
                  {sel(t[6], status, (v) => setStatus(v as StatusFilter), [['active', t[12]], ['review', t[13]]])}
                  {filtered && <button type="button" className="d-fr" onClick={() => { setBotId(''); setKind(''); setStatus('') }}>{t[14]}</button>}
                </div>
              </details>
              <button type="button" className="d-fn" onClick={onOpenStudio}>{t[1]}</button>
            </div>
          </div>
        )}
        <Official {...nativeProps} />
      </>
    )
  }

  function FallbackView() {
    const lang = useSyncExternalStore(subscribeLang, getLang, getLang)
    const state = useSyncExternalStore(store.subscribe, store.getState, store.getState)
    const t = TEXT[lang]
    const convs = state.conversationIds.map((id) => state.conversationsById[id]).filter((c): c is ConversationSummary => Boolean(c))
    if (!convs.length) return <div data-octo-sidebar-tab="v3-fallback" className="d-fb">{t[15]}</div>
    return (
      <div data-octo-sidebar-tab="v3-fallback" style={{ display: 'grid', padding: 6 }}>
        {convs.map((c) => (
          <button key={c.id} type="button" className="d-tt" onClick={() => onOpenSession(c.id)}>
            {getSessionTitle?.(c.id) || c.name || c.groupName || c.address}
          </button>
        ))}
      </div>
    )
  }

  return function OctoSidebarTab(hostProps: Record<string, unknown>) {
    return typeof officialTree === 'function' && typeof hostProps?.useSessions === 'function' && typeof hostProps?.useWorkspaces === 'function'
      ? <NativeOctoView Official={officialTree} hostProps={hostProps} />
      : <FallbackView />
  }
}

export function mountNativeOctoSidebarTab(opts: {
  ctx: DshClientContext
  store: StudioStore
  getLang: () => TabLang
  subscribeLang: (listener: () => void) => () => void
  onOpenSession: (sessionId: string) => void
  onOpenStudio: () => void
}): () => void {
  const { ctx, store, getLang, subscribeLang, onOpenSession, onOpenStudio } = opts
  const slots = ctx.slots as SlotsWithInspect
  const getSessionTitle = (id: string) => ctx.sessions?.list?.getSnapshot?.()?.byId?.[id]?.title?.trim() || undefined
  const isOcto = (id: string) => Boolean(store.getState().conversationsById[id])

  let activeRegistry: NativeTabRegistry | undefined
  let wrappedEntry: SlotEntryLike | undefined
  let originalComp: SlotEntryLike['component'] | undefined
  let wrappedComp: SlotEntryLike['component'] | undefined
  let unsubs: Array<() => void> = []
  let probeTimer: ReturnType<typeof setInterval> | undefined
  let probes = 0

  const detach = () => { for (const fn of unsubs) fn(); unsubs = [] }
  const restore = () => {
    if (wrappedEntry && originalComp && wrappedEntry.component === wrappedComp) wrappedEntry.component = originalComp
    wrappedEntry = originalComp = wrappedComp = undefined
  }
  const stopProbe = () => { if (probeTimer) { clearInterval(probeTimer); probeTimer = undefined } }

  const attach = (registry: NativeTabRegistry) => {
    if (activeRegistry === registry && unsubs.length) return
    detach()
    activeRegistry = registry
    const render = createOctoSidebarTabComponent({
      store, getLang, subscribeLang, onOpenSession, onOpenStudio,
      officialTree: registry.officialTree, getSessionTitle,
    })
    unsubs = [
      registry.insert({ id: 'octo', label: 'Octo', order: 25, matchSession: isOcto, render }),
      registry.addSessionFilter((id) => !isOcto(id)),
      registry.addSessionOpener({ id: 'octo', order: 25, matchSession: isOcto, open: (id) => onOpenSession(id) }),
    ]
  }

  function CooperativeTabHost({ official, registry, hostProps }: {
    official: ComponentType<Record<string, unknown>>
    registry: NativeTabRegistry
    hostProps: Record<string, unknown>
  }) {
    const lang = useSyncExternalStore(subscribeLang, getLang, getLang)
    const rev = useSyncExternalStore(registry.subscribe, registry.getRevision, registry.getRevision)
    const [tabId, setTabId] = useState('tasks')
    const tabs = useMemo(() => registry.getTabs(), [rev])
    const activeTab = tabs.find((x) => x.id === tabId)
    const allowed = useMemo(() => (id: string) => registry.sessionFilters.every((fn) => fn(id)), [rev])
    const sCache = useMemo(() => new WeakMap<object, SessionListLike>(), [allowed])
    const wCache = useMemo(() => new WeakMap<object, WorkspaceListLike>(), [allowed])
    const taskProps = useMemo<Record<string, unknown>>(() => ({
      ...hostProps,
      ...(hostProps.useSessions ? { useSessions: wrapMemo(hostProps.useSessions as SelectorHook<SessionListLike>, sCache, (r) => filterSessionList(r, allowed)) } : {}),
      ...(hostProps.useWorkspaces ? { useWorkspaces: wrapMemo(hostProps.useWorkspaces as SelectorHook<WorkspaceListLike>, wCache, (r) => filterTaskWorkspaces(r, (id) => !allowed(id))) } : {}),
      ...(hostProps.searchSessions ? { searchSessions: wrapSearch(hostProps.searchSessions as SearchFn, allowed, true) } : {}),
    }), [hostProps, sCache, wCache, allowed])

    const Official = official
    const Active = activeTab?.render
    const wide = hostProps.wide !== false
    return (
      <div className="d-ts">
        {wide && (
          <div className="d-tb" role="tablist">
            <button type="button" role="tab" className="d-tt" aria-selected={!activeTab} onClick={() => setTabId('tasks')}>{TEXT[lang][0]}</button>
            {tabs.map((x) => (
              <button key={x.id} type="button" role="tab" className="d-tt" aria-selected={activeTab?.id === x.id} onClick={() => setTabId(x.id)}>
                {typeof x.label === 'function' ? x.label() : x.label}
              </button>
            ))}
          </div>
        )}
        {Active && wide ? <Active {...hostProps} /> : <Official {...taskProps} />}
      </div>
    )
  }

  const sync = () => {
    const read = slots.entriesOfSlot ?? slots.entries
    const entry = read?.call(slots, 'sidebar.workspaces')?.find((r) => typeof r?.component === 'function')
    if (!entry?.component) return
    const offered = entry.component.__dshNativeTabs
    if (offered && typeof offered.insert === 'function' && typeof offered.officialTree === 'function') {
      stopProbe(); attach(offered); return
    }
    if (wrappedEntry === entry && entry.component === wrappedComp) return
    if (entry.locale === 'workspace' || /workspace|ui-workspace/i.test(entry.registrant ?? '') || entry.component.name === 'WorkspaceBrowser') {
      detach(); restore()
      const base = entry.component
      const own = createNativeTabRegistry(base)
      const Host: SlotEntryLike['component'] = (p) => <CooperativeTabHost official={base} registry={own} hostProps={p} />
      Host.__dshNativeTabs = own
      Host.__dshNativeTabHost = true
      Host.__dshNativeTabWrapped = true
      originalComp = base; wrappedComp = Host; wrappedEntry = entry; entry.component = Host
      stopProbe(); attach(own)
      window.dispatchEvent(new Event('dsh-native-sidebar-change'))
    }
  }

  sync()
  const unsubSlots = slots.subscribe?.('sidebar.workspaces', sync)
  window.addEventListener('dsh-native-sidebar-change', sync)
  if (!unsubs.length) {
    probeTimer = setInterval(() => { sync(); if (unsubs.length || ++probes >= 16) stopProbe() }, 250)
  }
  return () => {
    stopProbe(); unsubSlots?.(); window.removeEventListener('dsh-native-sidebar-change', sync)
    detach(); restore()
  }
}
