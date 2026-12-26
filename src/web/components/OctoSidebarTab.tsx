/**
 * Lightweight, zero-polling, pure slot-driven cooperative `__dshNativeTabs`
 * sidebar host & Octo conversation tab for DSH >= 0.3.0 (0.3.x / 0.4.x+).
 */
import { useMemo, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { ConversationSummary, DshClientContext } from '../../contracts/index.ts'
import type { StudioStore } from '../store/sse-store.ts'

export type TabLang = 'zh' | 'en'
type FilterMode = 'all' | 'dm' | 'group' | 'topic' | 'active' | 'review'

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

export const SIDEBAR_TAB_CSS = `.dsho-tab{--db:var(--dsw-alias-border-l3,color-mix(in srgb,currentColor 16%,transparent));--bp:var(--dsw-alias-brand-primary,#3471d4);--bw:var(--dsw-alias-text-warning,#a05a15);display:flex;flex-direction:column;gap:8px;padding:6px 4px 10px;min-width:0;min-height:0;flex:1;font-size:12px}.dsho-tab-hd{display:flex;align-items:center;gap:6px;padding:0 2px}.dsho-tab-hd strong{font-size:13px;font-weight:650}.dsho-tab-cnt{font-size:11px;opacity:.65}.dsho-tab-sp{flex:1}.dsho-tab-lnk{border:1px solid var(--db);background:0 0;color:inherit;border-radius:6px;padding:2px 7px;font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}.dsho-tab-lnk:hover{background:color-mix(in srgb,currentColor 7%,transparent)}.dsho-tab-search{position:relative;display:flex;align-items:center}.dsho-tab-search input{width:100%;min-width:0;padding:5px 24px 5px 8px;border-radius:7px;border:1px solid var(--db);background:var(--dsw-alias-bg-layer-1,transparent);color:inherit;font:inherit;font-size:12px;outline:none}.dsho-tab-search input:focus{border-color:var(--bp)}.dsho-tab-clr{position:absolute;right:5px;border:0;background:0 0;color:inherit;opacity:.6;cursor:pointer;padding:2px 4px}.dsho-tab-filters{display:flex;flex-wrap:wrap;gap:3px}.dsho-tab-chip{border:1px solid transparent;background:0 0;color:inherit;opacity:.72;border-radius:6px;padding:2px 6px;font:inherit;font-size:11px;cursor:pointer;white-space:nowrap}.dsho-tab-chip[aria-pressed=true]{opacity:1;font-weight:600;border-color:var(--db);background:color-mix(in srgb,currentColor 8%,transparent)}.dsho-tab-chip.is-warn{color:var(--bw)}.dsho-tab-sel{width:100%;padding:4px 6px;border-radius:6px;border:1px solid var(--db);background:var(--dsw-alias-bg-layer-1,Canvas);color:inherit;font:inherit;font-size:11px}.dsho-tab-list{display:flex;flex-direction:column;gap:2px;overflow-y:auto;min-height:0;flex:1;margin:0;padding:0;list-style:none}.dsho-tab-item{display:flex;align-items:center;gap:2px;border-radius:8px}.dsho-tab-item:hover{background:color-mix(in srgb,currentColor 6%,transparent)}.dsho-tab-row{display:flex;align-items:center;gap:7px;flex:1;min-width:0;border:0;background:0 0;color:inherit;text-align:left;padding:6px;cursor:pointer;font:inherit}.dsho-tab-kind{flex:none;width:18px;height:18px;border-radius:5px;display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:650;background:color-mix(in srgb,currentColor 10%,transparent)}.dsho-tab-kind[data-t="2"]{background:color-mix(in srgb,var(--bp) 16%,transparent);color:var(--bp)}.dsho-tab-kind[data-t="5"]{background:color-mix(in srgb,#7a5af8 16%,transparent);color:#7a5af8}.dsho-tab-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}.dsho-tab-title,.dsho-tab-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.dsho-tab-title{font-size:12px;font-weight:520}.dsho-tab-meta{font-size:10.5px;opacity:.62}.dsho-tab-st{flex:none;font-size:10px;padding:1px 5px;border-radius:999px;white-space:nowrap;opacity:.88;background:color-mix(in srgb,currentColor 8%,transparent)}.dsho-tab-st[data-s=running],.dsho-tab-st[data-s=waiting]{color:var(--bp);background:color-mix(in srgb,var(--bp) 14%,transparent)}.dsho-tab-st[data-s=review]{color:var(--bw);background:color-mix(in srgb,var(--bw) 16%,transparent)}.dsho-tab-cp{flex:none;border:0;background:0 0;color:inherit;opacity:0;cursor:pointer;padding:4px;font-size:11px;border-radius:5px}.dsho-tab-item:hover .dsho-tab-cp,.dsho-tab-cp:focus-visible{opacity:.7}.dsho-tab-empty{padding:18px 8px;text-align:center;opacity:.65;font-size:11.5px;line-height:1.5}.dsho-tab-bar{display:flex;gap:3px;padding:4px 4px 2px;border-bottom:1px solid var(--db)}.dsho-tab-bt{border:0;background:0 0;color:inherit;opacity:.68;padding:4px 8px;border-radius:6px;font:inherit;font-size:12px;font-weight:550;cursor:pointer;white-space:nowrap}.dsho-tab-bt[aria-selected=true]{opacity:1;font-weight:650;background:color-mix(in srgb,currentColor 9%,transparent)}.dsho-tab-shell{display:flex;flex-direction:column;min-height:0;flex:1}`

const TAB_TEXT = {
  zh: {
    studio: '工作台',
    search: '搜索会话、群名、机器人…',
    all: '全部',
    dm: '私聊',
    group: '群聊',
    topic: '子区',
    active: '处理中',
    review: '待留意',
    allBots: '全部机器人',
    empty: '还没有 Octo 会话',
    emptySub: '机器人收到消息后会实时出现在这里。',
    noMatch: '没有匹配的会话',
    copy: '复制 Octo 会话 ID',
    copied: '已复制',
    tasks: '任务',
    k1: '私',
    k2: '群',
    k5: '区',
    s_queued: '排队',
    s_running: '处理中',
    s_ready: '待发',
    s_sending: '发送中',
    s_sent: '已回',
    s_stopped: '已停',
    s_review: '留意',
    s_ignored: '忽略',
    s_waiting: '待答',
  },
  en: {
    studio: 'Studio',
    search: 'Search chats, groups, bots…',
    all: 'All',
    dm: 'DM',
    group: 'Group',
    topic: 'Topic',
    active: 'Active',
    review: 'Review',
    allBots: 'All bots',
    empty: 'No Octo chats yet',
    emptySub: 'Chats appear here in real time.',
    noMatch: 'No matching chats',
    copy: 'Copy Octo ID',
    copied: 'Copied',
    tasks: 'Tasks',
    k1: 'DM',
    k2: 'G',
    k5: 'T',
    s_queued: 'Q',
    s_running: 'Run',
    s_ready: 'Rdy',
    s_sending: 'Snd',
    s_sent: 'Ok',
    s_stopped: 'Stop',
    s_review: 'Rev',
    s_ignored: 'Ign',
    s_waiting: 'Wait',
  },
} as const

function relTime(ts: number, lang: TabLang): string {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diff < 60) return lang === 'zh' ? '刚刚' : 'now'
  if (diff < 3600) return `${Math.floor(diff / 60)}${lang === 'zh' ? '分' : 'm'}`
  if (diff < 86400) return `${Math.floor(diff / 3600)}${lang === 'zh' ? '时' : 'h'}`
  return `${Math.floor(diff / 86400)}${lang === 'zh' ? '天' : 'd'}`
}

function createNativeTabRegistry(officialTree: ComponentType<Record<string, unknown>>): NativeTabRegistry {
  const tabs = new Map<string, NativeTabDef>()
  const listeners = new Set<() => void>()
  const sessionFilters: Array<(sessionId: string) => boolean> = []
  const sessionOpeners: NativeTabOpener[] = []
  let items: NativeTabDef[] = []
  let revision = 0
  const emit = () => {
    revision += 1
    for (const fn of listeners) fn()
  }
  const rebuild = () => {
    items = [...tabs.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    emit()
  }
  return {
    version: 1,
    officialTree,
    sessionFilters,
    sessionOpeners,
    getTabs: () => items,
    getRevision: () => revision,
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    insert(tab) {
      tabs.set(tab.id, tab)
      rebuild()
      return () => {
        if (tabs.get(tab.id) === tab) {
          tabs.delete(tab.id)
          rebuild()
        }
      }
    },
    addSessionFilter(fn) {
      sessionFilters.push(fn)
      emit()
      return () => {
        const idx = sessionFilters.indexOf(fn)
        if (idx !== -1) {
          sessionFilters.splice(idx, 1)
          emit()
        }
      }
    },
    addSessionOpener(opener) {
      sessionOpeners.push(opener)
      emit()
      return () => {
        const idx = sessionOpeners.indexOf(opener)
        if (idx !== -1) {
          sessionOpeners.splice(idx, 1)
          emit()
        }
      }
    },
  }
}

export function createOctoSidebarTabComponent(opts: {
  store: StudioStore
  getLang: () => TabLang
  subscribeLang: (listener: () => void) => () => void
  onOpenSession: (sessionId: string) => void
  onOpenStudio: () => void
  getPinnedIds: () => readonly string[]
}): ComponentType<Record<string, unknown>> {
  const { store, getLang, subscribeLang, onOpenSession, onOpenStudio, getPinnedIds } = opts
  return function OctoSidebarTab() {
    const lang = useSyncExternalStore(subscribeLang, getLang, getLang)
    const state = useSyncExternalStore(store.subscribe, store.getState, store.getState)
    const text = TAB_TEXT[lang]
    const [filter, setFilter] = useState<FilterMode>('all')
    const [botId, setBotId] = useState('')
    const [query, setQuery] = useState('')
    const [copiedId, setCopiedId] = useState('')

    const accounts = useMemo(() => state.accountIds.map((id) => state.accountsById[id]).filter(Boolean), [state.accountIds, state.accountsById])
    const allConvs = useMemo(() => {
      const out: ConversationSummary[] = []
      for (const id of state.conversationIds) {
        const c = state.conversationsById[id]
        if (c) out.push(c)
      }
      return out
    }, [state.conversationIds, state.conversationsById])

    const counts = useMemo(() => {
      let dm = 0, group = 0, topic = 0, active = 0, review = 0
      for (const c of allConvs) {
        if (botId && c.accountId !== botId) continue
        if (c.type === 1) dm += 1
        else if (c.type === 2) group += 1
        else if (c.type === 5) topic += 1
        if (c.state === 'running' || c.state === 'waiting') active += 1
        if (c.state === 'review') review += 1
      }
      return { total: dm + group + topic, dm, group, topic, active, review }
    }, [allConvs, botId])

    const visible = useMemo(() => {
      const q = query.trim().toLowerCase()
      const pins = new Map(getPinnedIds().map((id, i) => [id, i]))
      const rows = allConvs.filter((c) => {
        if (botId && c.accountId !== botId) return false
        if (filter === 'dm' && c.type !== 1) return false
        if (filter === 'group' && c.type !== 2) return false
        if (filter === 'topic' && c.type !== 5) return false
        if (filter === 'active' && c.state !== 'running' && c.state !== 'waiting') return false
        if (filter === 'review' && c.state !== 'review') return false
        if (q) {
          const hay = `${c.name ?? ''} ${c.groupName ?? ''} ${c.address} ${c.accountLabel} ${c.id}`.toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })
      rows.sort((a, b) => {
        const pa = pins.get(a.id) ?? Number.MAX_SAFE_INTEGER
        const pb = pins.get(b.id) ?? Number.MAX_SAFE_INTEGER
        if (pa !== pb) return pa - pb
        const aa = a.state === 'running' || a.state === 'waiting' ? 0 : 1
        const ab = b.state === 'running' || b.state === 'waiting' ? 0 : 1
        if (aa !== ab) return aa - ab
        return b.updatedAt - a.updatedAt
      })
      return rows
    }, [allConvs, botId, filter, query, getPinnedIds])

    const copyAddr = (conv: ConversationSummary) => {
      void navigator.clipboard?.writeText(conv.address).catch(() => {})
      setCopiedId(conv.id)
      setTimeout(() => setCopiedId((cur) => (cur === conv.id ? '' : cur)), 1200)
    }

    return (
      <div className="dsho-tab" data-octo-sidebar-tab="v3">
        <div className="dsho-tab-hd">
          <strong>Octo</strong>
          <span className="dsho-tab-cnt">{counts.total}</span>
          <span className="dsho-tab-sp" />
          <button type="button" className="dsho-tab-lnk" onClick={onOpenStudio}>{text.studio}</button>
        </div>

        <div className="dsho-tab-search">
          <input
            type="search"
            value={query}
            placeholder={text.search}
            aria-label={text.search}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button type="button" className="dsho-tab-clr" aria-label="clear" onClick={() => setQuery('')}>×</button>
          )}
        </div>

        <div className="dsho-tab-filters" role="group">
          {([
            ['all', text.all, counts.total],
            ['dm', text.dm, counts.dm],
            ['group', text.group, counts.group],
            ['topic', text.topic, counts.topic],
          ] as const).map(([key, label, n]) => (
            <button
              key={key}
              type="button"
              className="dsho-tab-chip"
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {label}{n > 0 ? ` ${n}` : ''}
            </button>
          ))}
          {counts.active > 0 && (
            <button type="button" className="dsho-tab-chip" aria-pressed={filter === 'active'} onClick={() => setFilter(filter === 'active' ? 'all' : 'active')}>
              {text.active} {counts.active}
            </button>
          )}
          {counts.review > 0 && (
            <button type="button" className="dsho-tab-chip is-warn" aria-pressed={filter === 'review'} onClick={() => setFilter(filter === 'review' ? 'all' : 'review')}>
              {text.review} {counts.review}
            </button>
          )}
        </div>

        {accounts.length > 1 && (
          <select className="dsho-tab-sel" value={botId} onChange={(e) => setBotId(e.target.value)}>
            <option value="">{text.allBots}</option>
            {accounts.map((a) => (
              <option key={a!.id} value={a!.id}>{a!.label}</option>
            ))}
          </select>
        )}

        {visible.length === 0 ? (
          <div className="dsho-tab-empty">
            <div>{allConvs.length === 0 ? text.empty : text.noMatch}</div>
            {allConvs.length === 0 && <div>{text.emptySub}</div>}
          </div>
        ) : (
          <ul className="dsho-tab-list">
            {visible.map((c) => {
              const title = c.name || c.groupName || c.address
              const meta = [c.type === 5 ? c.groupName : '', c.accountLabel, relTime(c.updatedAt, lang)].filter(Boolean).join(' · ')
              const stateLabel = c.state ? text[`s_${c.state}` as keyof typeof text] : ''
              const kindLabel = c.type === 2 ? text.k2 : c.type === 5 ? text.k5 : text.k1
              return (
                <li key={c.id} className="dsho-tab-item">
                  <button type="button" className="dsho-tab-row" title={title} onClick={() => onOpenSession(c.id)}>
                    <span className="dsho-tab-kind" data-t={c.type}>{kindLabel}</span>
                    <span className="dsho-tab-body">
                      <span className="dsho-tab-title">{title}</span>
                      <span className="dsho-tab-meta">{meta}</span>
                    </span>
                    {stateLabel && <span className="dsho-tab-st" data-s={c.state}>{stateLabel}</span>}
                  </button>
                  <button type="button" className="dsho-tab-cp" title={copiedId === c.id ? text.copied : text.copy} onClick={() => copyAddr(c)}>
                    {copiedId === c.id ? '✓' : '⧉'}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    )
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
  const TabComp = createOctoSidebarTabComponent({
    store,
    getLang,
    subscribeLang,
    onOpenSession,
    onOpenStudio,
    getPinnedIds: () => ctx.workspaces?.list?.getSnapshot?.()?.pinnedSessionIds ?? [],
  })

  const octoIds = () => store.getState().conversationsById
  let activeRegistry: NativeTabRegistry | undefined
  let wrappedEntry: SlotEntryLike | undefined
  let originalComp: SlotEntryLike['component'] | undefined
  let wrappedComp: SlotEntryLike['component'] | undefined
  let removeTab: (() => void) | undefined
  let removeFilter: (() => void) | undefined
  let removeOpener: (() => void) | undefined
  let probeTimer: ReturnType<typeof setInterval> | undefined
  let probes = 0

  const detachTab = () => {
    removeTab?.()
    removeFilter?.()
    removeOpener?.()
    removeTab = removeFilter = removeOpener = undefined
  }

  const restoreWrapper = () => {
    if (wrappedEntry && originalComp && wrappedEntry.component === wrappedComp) {
      wrappedEntry.component = originalComp
    }
    wrappedEntry = originalComp = wrappedComp = undefined
  }

  const attachToRegistry = (registry: NativeTabRegistry) => {
    if (activeRegistry === registry && removeTab) return
    detachTab()
    activeRegistry = registry
    removeTab = registry.insert({
      id: 'octo',
      label: 'Octo',
      order: 25,
      matchSession: (id) => Boolean(octoIds()[id]),
      render: TabComp,
    })
    removeFilter = registry.addSessionFilter((id) => !octoIds()[id])
    removeOpener = registry.addSessionOpener({
      id: 'octo',
      order: 25,
      matchSession: (id) => Boolean(octoIds()[id]),
      open: (id) => onOpenSession(id),
    })
  }

  function StandaloneTabHost({ official, registry, hostProps }: {
    official: ComponentType<Record<string, unknown>>
    registry: NativeTabRegistry
    hostProps: Record<string, unknown>
  }) {
    const lang = useSyncExternalStore(subscribeLang, getLang, getLang)
    const rev = useSyncExternalStore(registry.subscribe, registry.getRevision, registry.getRevision)
    const [tabId, setTabId] = useState('tasks')
    const tabs = useMemo(() => registry.getTabs(), [rev])
    const activeTab = tabs.find((t) => t.id === tabId)
    const Official = official
    const ActiveRender = activeTab?.render
    return (
      <div className="dsho-tab-shell">
        <div className="dsho-tab-bar" role="tablist">
          <button type="button" role="tab" className="dsho-tab-bt" aria-selected={!activeTab} onClick={() => setTabId('tasks')}>
            {TAB_TEXT[lang].tasks}
          </button>
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              className="dsho-tab-bt"
              aria-selected={activeTab?.id === t.id}
              onClick={() => setTabId(t.id)}
            >
              {typeof t.label === 'function' ? t.label() : t.label}
            </button>
          ))}
        </div>
        {ActiveRender ? <ActiveRender {...hostProps} /> : <Official {...hostProps} />}
      </div>
    )
  }

  const sync = () => {
    const readSlots = slots.entriesOfSlot ?? slots.entries
    const list = readSlots?.call(slots, 'sidebar.workspaces') ?? []
    const entry = list.find((row) => typeof row?.component === 'function')
    if (!entry?.component) return

    const offered = entry.component.__dshNativeTabs
    if (offered && typeof offered.insert === 'function' && typeof offered.officialTree === 'function') {
      if (probeTimer) { clearInterval(probeTimer); probeTimer = undefined }
      attachToRegistry(offered)
      return
    }

    if (wrappedEntry === entry && entry.component === wrappedComp) return
    if (
      entry.locale === 'workspace'
      || /workspace|ui-workspace/i.test(entry.registrant ?? '')
      || entry.component.name === 'WorkspaceBrowser'
    ) {
      detachTab()
      restoreWrapper()
      const base = entry.component
      const own = createNativeTabRegistry(base)
      const HostComp: SlotEntryLike['component'] = (props) => (
        <StandaloneTabHost official={base} registry={own} hostProps={props} />
      )
      HostComp.__dshNativeTabs = own
      HostComp.__dshNativeTabHost = true
      HostComp.__dshNativeTabWrapped = true
      originalComp = base
      wrappedComp = HostComp
      wrappedEntry = entry
      entry.component = HostComp
      if (probeTimer) { clearInterval(probeTimer); probeTimer = undefined }
      attachToRegistry(own)
      window.dispatchEvent(new Event('dsh-native-sidebar-change'))
    }
  }

  sync()
  const unsubSlots = slots.subscribe?.('sidebar.workspaces', sync)
  window.addEventListener('dsh-native-sidebar-change', sync)
  if (!removeTab) {
    probeTimer = setInterval(() => {
      sync()
      if (removeTab || ++probes >= 16) {
        if (probeTimer) { clearInterval(probeTimer); probeTimer = undefined }
      }
    }, 250)
  }

  return () => {
    if (probeTimer) { clearInterval(probeTimer); probeTimer = undefined }
    unsubSlots?.()
    window.removeEventListener('dsh-native-sidebar-change', sync)
    detachTab()
    restoreWrapper()
  }
}
