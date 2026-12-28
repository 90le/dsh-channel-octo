/**
 * Thin DSH >=0.3.0 (0.3.x / 0.4.x+) browser entry shell (<25 KB minified).
 * Registers native sidebar, lightweight Settings shortcut card, session row state,
 * copy-ID menu item, and lazy-loads /api/dsh-channel-octo/studio.{js,css}.
 *
 * Pure slot-driven shell with lazy-loaded Studio chunk and zero Node built-ins.
 */
import { useEffect, useState, useSyncExternalStore, type ComponentType } from 'react'
import type { DshClientContext, OverviewResponse } from '../contracts/index.ts'
import { mountNativeOctoSidebarTab, SIDEBAR_TAB_CSS } from './components/OctoSidebarTab.tsx'
import { StudioStore, selectKpiTotals, type StoreTransport } from './store/sse-store.ts'

export const inject = ['slots', 'sessions', 'workspaces', 'uiWorkspace', 'locale'] as const
const API_BASE = '/api/dsh-channel-octo'
const PANEL_ID = 'dsh-channel-octo'
const STYLE_ID = 'dsho-v3-entry-style'
const STUDIO_CSS_ID = 'dsho-v3-studio-css'

const ENTRY_CSS = `
.dsho-v3-dot{width:7px;height:7px;border-radius:50%;display:inline-block;background:var(--dsw-alias-text-success,#27764f)}
.dsho-v3-pill-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:11px;font-weight:600;background:color-mix(in srgb,var(--dsw-alias-text-warning,#a05a15) 18%,transparent);color:var(--dsw-alias-text-warning,#a05a15)}
.dsho-v3-settings-card{display:grid;gap:14px;max-width:560px;padding:18px;border:1px solid var(--dsw-alias-border-l3,color-mix(in srgb,currentColor 14%,transparent));border-radius:14px;background:var(--dsw-alias-bg-layer-1,Canvas)}
.dsho-v3-settings-stats{display:flex;flex-wrap:wrap;gap:10px}
.dsho-v3-settings-stat{padding:8px 12px;border-radius:10px;background:color-mix(in srgb,currentColor 5%,transparent);font-size:12px}
.dsho-v3-settings-stat strong{display:block;font-size:18px;line-height:1.25}
.dsho-v3-open-btn{width:fit-content;padding:7px 14px;border-radius:8px;border:0;background:var(--dsw-alias-brand-primary,#3471d4);color:#fff;font:inherit;font-size:13px;font-weight:600;cursor:pointer}
.dsho-v3-row-pill{font-size:11px;color:var(--dsw-alias-label-secondary,currentColor);opacity:.85;white-space:nowrap}
`

const SHELL_TEXT = {
  zh: {
    appTitle: 'Octo 工作台',
    settingsTitle: 'Octo 渠道',
    settingsSubtitle: '所有机器人配置、规则与运维已统一收敛到 Octo 工作台。',
    settingsOnlineBots: '在线机器人',
    settingsActiveTurns: '正在处理',
    settingsReviews: '待留意项',
    openStudio: '打开 Octo 工作台',
    loading: '正在加载 Octo 工作台…',
    retrying: '连接已断开，正在重连…',
    refresh: '刷新',
    copyConvId: '复制 Octo 会话 ID',
    conv_queued: '排队中',
    conv_running: '处理中',
    conv_ready: '待发送',
    conv_sending: '发送中',
    conv_sent: '已回复',
    conv_stopped: '已停止',
    conv_review: '待留意',
    conv_ignored: '未触发',
    conv_waiting: '等待确认',
  },
  en: {
    appTitle: 'Octo Studio',
    settingsTitle: 'Octo channel',
    settingsSubtitle: 'All bot configuration, rules, and operations now live in Octo Studio.',
    settingsOnlineBots: 'Online bots',
    settingsActiveTurns: 'In progress',
    settingsReviews: 'Needs attention',
    openStudio: 'Open Octo Studio',
    loading: 'Loading Octo Studio…',
    retrying: 'Disconnected. Reconnecting…',
    refresh: 'Refresh',
    copyConvId: 'Copy Octo conversation ID',
    conv_queued: 'Queued',
    conv_running: 'Working',
    conv_ready: 'Ready',
    conv_sending: 'Sending',
    conv_sent: 'Replied',
    conv_stopped: 'Stopped',
    conv_review: 'Review',
    conv_ignored: 'Ignored',
    conv_waiting: 'Waiting',
  },
} as const

type ShellKey = keyof typeof SHELL_TEXT.zh
type Lang = 'zh' | 'en'

function detectLang(locale?: string | null): Lang {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

interface StudioModule {
  __loadStudio?: (req: unknown) => StudioModule
  createStudioApp?: (opts: {
    store: StudioStore
    getLang: () => Lang
    onOpenSession?: (sessionId: string) => void
    getSessionTitle?: (sessionId: string) => string | undefined
  }) => ComponentType
}

interface HostLayoutService {
  selectPanel?: (id: string | null) => void
}

type ContextWithEffect = DshClientContext & {
  effect?: (fn: () => unknown, label?: string) => void
}

function createOverviewTransport(): StoreTransport {
  return {
    basePath: API_BASE,
    async fetchOverview(opts) {
      const headers: Record<string, string> = { 'X-DSH-Octo-Client': '1' }
      if (opts?.etag) headers['If-None-Match'] = opts.etag
      const res = await fetch(API_BASE, {
        method: 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers,
        signal: opts?.signal,
      })
      const etag = res.headers.get('etag') ?? opts?.etag ?? ''
      if (res.status === 304) return { notModified: true, etag }
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: unknown } | null
        const err = new Error('request_failed') as Error & { code?: string }
        err.code = typeof body?.error === 'string' && body.error
          ? body.error
          : res.status === 401
            ? 'authentication_required'
            : 'unavailable'
        throw err
      }
      const data = (await res.json()) as OverviewResponse
      return { notModified: false, etag, data }
    },
  }
}

function OctoIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="10" r="6" stroke="currentColor" strokeWidth="1.9" />
      <circle cx="10" cy="9.5" r="1.1" fill="currentColor" />
      <circle cx="14" cy="9.5" r="1.1" fill="currentColor" />
      <path d="M7.2 14.5c-1.4 1.3-1.8 3.2-1.2 4.5M10 15.8c-.4 1.5-.3 3.2.2 4.4M14 15.8c.4 1.5.3 3.2-.2 4.4M16.8 14.5c1.4 1.3 1.8 3.2 1.2 4.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  )
}

function ensureStyleTag(id: string, css: string): void {
  if (typeof document === 'undefined' || document.getElementById(id)) return
  const el = document.createElement('style')
  el.id = id
  el.textContent = css
  document.head.appendChild(el)
}

function resolveAssetUrl(file: string, version: string): string {
  const rel = `api/dsh-channel-octo/${file}${version ? `?v=${encodeURIComponent(version)}` : ''}`
  if (typeof document !== 'undefined' && document.baseURI) {
    return new URL(rel, document.baseURI).href
  }
  return `${API_BASE}/${file}${version ? `?v=${encodeURIComponent(version)}` : ''}`
}

function ensureStudioCss(version: string): void {
  if (typeof document === 'undefined') return
  const href = resolveAssetUrl('studio.css', version)
  const existing = document.getElementById(STUDIO_CSS_ID) as HTMLLinkElement | null
  if (existing) {
    if (existing.getAttribute('href') !== href) existing.setAttribute('href', href)
    return
  }
  const link = document.createElement('link')
  link.id = STUDIO_CSS_ID
  link.rel = 'stylesheet'
  link.href = href
  document.head.appendChild(link)
}

function getMenuItemButton(): ComponentType<{ onClick?: () => void; children?: unknown }> | null {
  try {
    // Resolved via DSH ModuleLoader factory(require).
    const mod = require('@deepseek-ai/dsh-client-ui-primitives') as {
      MenuItemButton?: ComponentType<{ onClick?: () => void; children?: unknown }>
    }
    return mod?.MenuItemButton ?? null
  } catch {
    return null
  }
}

export function apply(ctx: ContextWithEffect): void {
  const transport = createOverviewTransport()
  const store = new StudioStore()

  const getLang = () => detectLang(ctx.locale?.getSnapshot?.()?.active)
  const subscribeLang = (listener: () => void) => (
    typeof ctx.locale?.subscribe === 'function' ? ctx.locale.subscribe(listener) : () => {}
  )
  const useLang = () => useSyncExternalStore(subscribeLang, getLang, getLang)
  const useStoreState = () => useSyncExternalStore(store.subscribe, store.getState, store.getState)

  let loadedStudio: ComponentType | null = null
  let studioLoadPromise: Promise<ComponentType> | null = null

  const openSession = (sessionId: string) => {
    const layout = ctx.get?.('layout') as HostLayoutService | undefined
    layout?.selectPanel?.(null)
    ctx.uiWorkspace?.openSession?.(sessionId)
  }

  const getSessionTitle = (id: string) => (
    ctx.sessions?.list?.getSnapshot?.()?.byId?.[id]?.title?.trim() || undefined
  )

  const loadStudio = (version: string): Promise<ComponentType> => {
    ensureStudioCss(version)
    if (loadedStudio) return Promise.resolve(loadedStudio)
    if (studioLoadPromise) return studioLoadPromise
    const url = resolveAssetUrl('studio.js', version)
    studioLoadPromise = import(/* @vite-ignore */ url)
      .then((mod: StudioModule) => {
        const resolved = typeof mod.__loadStudio === 'function' ? mod.__loadStudio(require) : mod
        if (typeof resolved.createStudioApp !== 'function') {
          throw new Error('studio_module_invalid')
        }
        const Comp = resolved.createStudioApp({ store, getLang, onOpenSession: openSession, getSessionTitle })
        loadedStudio = Comp
        return Comp
      })
      .catch((err) => {
        studioLoadPromise = null
        throw err
      })
    return studioLoadPromise
  }

  function StudioPage() {
    const lang = useLang()
    const state = useStoreState()
    const text = SHELL_TEXT[lang]
    const [Comp, setComp] = useState<ComponentType | null>(() => loadedStudio)
    const [error, setError] = useState(false)

    useEffect(() => {
      let active = true
      setError(false)
      loadStudio(state.uiVersion).then(
        (Loaded) => { if (active) setComp(() => Loaded) },
        () => { if (active) setError(true) },
      )
      return () => { active = false }
    }, [state.uiVersion])

    if (error) {
      return (
        <div style={{ padding: 24 }}>
          <p>{text.retrying}</p>
          <button
            type="button"
            className="dsho-v3-open-btn"
            onClick={() => {
              studioLoadPromise = null
              setError(false)
              loadStudio(state.uiVersion).then(
                (Loaded) => setComp(() => Loaded),
                () => setError(true),
              )
            }}
          >
            {text.refresh}
          </button>
        </div>
      )
    }

    if (!Comp) {
      return <div style={{ padding: 24, opacity: 0.7 }}>{text.loading}</div>
    }
    return <Comp />
  }

  function PanelTrailing() {
    const state = useStoreState()
    const kpis = selectKpiTotals(state)
    if (kpis.reviewCount > 0) {
      return <span className="dsho-v3-pill-badge">{kpis.reviewCountLabel}</span>
    }
    if (kpis.onlineBots > 0) {
      return <span className="dsho-v3-dot" aria-label="online" />
    }
    return null
  }

  function SettingsSummary({ close }: { close?: () => void }) {
    const lang = useLang()
    const state = useStoreState()
    const text = SHELL_TEXT[lang]
    const kpis = selectKpiTotals(state)
    const openStudio = () => {
      close?.()
      const layout = ctx.get?.('layout') as HostLayoutService | undefined
      layout?.selectPanel?.(PANEL_ID)
    }
    return (
      <div className="dsho-v3-settings-card" data-octo-settings="v3">
        <div>
          <h3 style={{ margin: 0, fontSize: 16 }}>{text.settingsTitle}</h3>
          <p style={{ margin: '4px 0 0', fontSize: 12, opacity: 0.72 }}>{text.settingsSubtitle}</p>
        </div>
        <div className="dsho-v3-settings-stats">
          <div className="dsho-v3-settings-stat">
            <strong>{kpis.onlineBots}</strong>
            <span>{text.settingsOnlineBots}</span>
          </div>
          <div className="dsho-v3-settings-stat">
            <strong>{kpis.activeTurns}</strong>
            <span>{text.settingsActiveTurns}</span>
          </div>
          <div className="dsho-v3-settings-stat">
            <strong>{kpis.reviewCountLabel}</strong>
            <span>{text.settingsReviews}</span>
          </div>
        </div>
        <button type="button" className="dsho-v3-open-btn" onClick={openStudio}>
          {text.openStudio}
        </button>
      </div>
    )
  }

  function SessionRowStatus({ sessionId }: { sessionId?: string }) {
    const lang = useLang()
    const state = useStoreState()
    if (!sessionId) return null
    const conv = state.conversationsById[sessionId]
    if (!conv?.state) return null
    const key = `conv_${conv.state}` as ShellKey
    return <span className="dsho-v3-row-pill">{SHELL_TEXT[lang][key]}</span>
  }

  const MenuItemButton = getMenuItemButton()

  function SessionCopyMenuItem({ sessionId, close }: { sessionId?: string; close?: () => void }) {
    const lang = useLang()
    const state = useStoreState()
    if (!sessionId || !state.conversationsById[sessionId]) return null
    const conv = state.conversationsById[sessionId]!
    const label = SHELL_TEXT[lang].copyConvId
    const onClick = () => {
      void navigator.clipboard?.writeText(conv.address).catch(() => {})
      close?.()
    }
    if (MenuItemButton) {
      return <MenuItemButton onClick={onClick}>{label}</MenuItemButton>
    }
    return (
      <button type="button" onClick={onClick} style={{ width: '100%', textAlign: 'left', padding: '6px 10px', border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer' }}>
        {label}
      </button>
    )
  }

  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, StudioPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 35,
    label: () => SHELL_TEXT[getLang()].appTitle,
  }, OctoIcon))
  ctx.slots.inject('sidebar.panellist.trailing', () => ctx.slots.register({
    name: 'sidebar.panellist.trailing',
    id: PANEL_ID,
    order: 0,
  }, PanelTrailing))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: PANEL_ID,
    order: 41,
    label: () => SHELL_TEXT[getLang()].settingsTitle,
  }, SettingsSummary))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon',
    id: PANEL_ID,
  }, OctoIcon))
  ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register({
    name: 'sidebar.workspaces.session.row.action',
    id: `${PANEL_ID}-status`,
    order: 40,
  }, SessionRowStatus))
  ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
    name: 'sidebar.workspaces.session.menu.item',
    id: `${PANEL_ID}-copy-id`,
    order: 490,
  }, SessionCopyMenuItem))

  const start = () => {
    ensureStyleTag(STYLE_ID, ENTRY_CSS + SIDEBAR_TAB_CSS)
    const disconnect = store.connect(transport)
    const unmountSidebarTab = typeof window !== 'undefined'
      ? mountNativeOctoSidebarTab({
          ctx,
          store,
          getLang,
          subscribeLang,
          onOpenSession: openSession,
          onOpenStudio: () => {
            const layout = ctx.get?.('layout') as HostLayoutService | undefined
            layout?.selectPanel?.(PANEL_ID)
          },
        })
      : () => {}
    return () => {
      unmountSidebarTab()
      disconnect()
      if (typeof document !== 'undefined') {
        document.getElementById(STYLE_ID)?.remove()
        document.getElementById(STUDIO_CSS_ID)?.remove()
      }
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(start, 'Octo Studio v3')
  } else {
    start()
  }
}
