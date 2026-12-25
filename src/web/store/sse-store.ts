/**
 * Normalized Studio state store updated incrementally via typed Delta SSE events.
 * Zero JSON.stringify deep diffing: uses structural immutability per slice.
 */
import type {
  AccountSummary,
  ConversationSummary,
  OverviewResponse,
  SseEvent,
} from '../../contracts/index.ts'

export interface StoreTransport {
  readonly basePath: string
  fetchOverview(opts?: { etag?: string; signal?: AbortSignal }): Promise<
    | { readonly notModified: true; readonly etag: string }
    | { readonly notModified: false; readonly etag: string; readonly data: OverviewResponse }
  >
}

export type SseConnectionState = 'idle' | 'connecting' | 'open' | 'error'

export interface ServerState {
  readonly current: string
  readonly pending: string
  readonly default: string
}

export interface StudioState {
  readonly version: number
  readonly uiVersion: string
  readonly accountRevision: string
  readonly canManage: boolean
  readonly credentialAvailable: boolean
  readonly server: ServerState
  readonly accountIds: readonly string[]
  readonly accountsById: Readonly<Record<string, AccountSummary>>
  readonly conversationIds: readonly string[]
  readonly conversationsById: Readonly<Record<string, ConversationSummary>>
  readonly etag: string
  readonly loading: boolean
  readonly stale: boolean
  readonly error: string | null
  readonly lastUpdatedAt: number
  readonly sseState: SseConnectionState
}

export interface KpiTotals {
  readonly totalBots: number
  readonly onlineBots: number
  readonly activeTurns: number
  readonly turnsTotal: number
  readonly avgTtftMs: number | null
  readonly p95TtftMs: number | null
  readonly reviewCount: number
  readonly wafBlocks: number
}

export function createInitialState(): StudioState {
  return {
    version: 0,
    uiVersion: '',
    accountRevision: '',
    canManage: true,
    credentialAvailable: true,
    server: { current: '', pending: '', default: '' },
    accountIds: [],
    accountsById: {},
    conversationIds: [],
    conversationsById: {},
    etag: '',
    loading: false,
    stale: false,
    error: null,
    lastUpdatedAt: 0,
    sseState: 'idle',
  }
}

function sortConversationIds(byId: Readonly<Record<string, ConversationSummary>>): string[] {
  return Object.keys(byId).sort((a, b) => (byId[b]?.updatedAt ?? 0) - (byId[a]?.updatedAt ?? 0))
}

export function applyOverview(
  prev: StudioState,
  overview: OverviewResponse,
  etag = prev.etag,
  now = Date.now(),
): StudioState {
  const accountsById: Record<string, AccountSummary> = {}
  const accountIds: string[] = []
  for (const acc of overview.accounts) {
    if (!Object.hasOwn(accountsById, acc.id)) {
      accountIds.push(acc.id)
    }
    accountsById[acc.id] = acc
  }

  const conversationsById: Record<string, ConversationSummary> = {}
  for (const conv of overview.conversations) {
    conversationsById[conv.id] = conv
  }
  const conversationIds = sortConversationIds(conversationsById)

  return {
    ...prev,
    version: overview.version,
    uiVersion: overview.uiVersion,
    accountRevision: overview.accountRevision,
    canManage: overview.canManage,
    credentialAvailable: overview.credentialAvailable,
    server: overview.server,
    accountIds,
    accountsById,
    conversationIds,
    conversationsById,
    etag,
    loading: false,
    stale: false,
    error: null,
    lastUpdatedAt: now,
  }
}

export function applySseEvent(state: StudioState, event: SseEvent, now = Date.now()): StudioState {
  switch (event.type) {
    case 'ready': {
      const stale = state.version > 0 && event.version > state.version
      return {
        ...state,
        version: state.version === 0 ? event.version : Math.max(state.version, event.version),
        stale,
        sseState: 'open',
        lastUpdatedAt: now,
      }
    }

    case 'account.status': {
      const existing = state.accountsById[event.accountId]
      if (!existing) {
        return { ...state, version: Math.max(state.version, event.version), stale: true, lastUpdatedAt: now }
      }
      if (existing.status === event.status && existing.connectionIssue === event.connectionIssue && event.version <= state.version) {
        return state
      }
      const updated: AccountSummary = {
        ...existing,
        status: event.status,
      }
      if (event.connectionIssue !== undefined) {
        updated.connectionIssue = event.connectionIssue
      } else {
        delete updated.connectionIssue
      }
      return {
        ...state,
        version: Math.max(state.version, event.version),
        accountsById: { ...state.accountsById, [event.accountId]: updated },
        lastUpdatedAt: now,
      }
    }

    case 'account.updated': {
      const exists = Object.hasOwn(state.accountsById, event.account.id)
      const accountIds = exists ? state.accountIds : [...state.accountIds, event.account.id]
      return {
        ...state,
        version: Math.max(state.version, event.version),
        accountRevision: event.account.revision ?? state.accountRevision,
        accountIds,
        accountsById: { ...state.accountsById, [event.account.id]: event.account },
        lastUpdatedAt: now,
      }
    }

    case 'metrics.updated': {
      const existing = state.accountsById[event.accountId]
      if (!existing) {
        return { ...state, version: Math.max(state.version, event.version), stale: true, lastUpdatedAt: now }
      }
      return {
        ...state,
        version: Math.max(state.version, event.version),
        accountsById: {
          ...state.accountsById,
          [event.accountId]: { ...existing, metrics: event.metrics },
        },
        lastUpdatedAt: now,
      }
    }

    case 'conversation.updated': {
      const prevConv = state.conversationsById[event.conversation.id]
      const nextById = { ...state.conversationsById, [event.conversation.id]: event.conversation }
      const needsSort = !prevConv || prevConv.updatedAt !== event.conversation.updatedAt
      const conversationIds = needsSort ? sortConversationIds(nextById) : state.conversationIds
      return {
        ...state,
        version: Math.max(state.version, event.version),
        conversationsById: nextById,
        conversationIds,
        lastUpdatedAt: now,
      }
    }

    case 'review.updated': {
      const existing = state.accountsById[event.accountId]
      if (!existing) {
        return { ...state, version: Math.max(state.version, event.version), stale: true, lastUpdatedAt: now }
      }
      if (existing.metrics.reviewCount === event.reviewCount && event.version <= state.version) {
        return state
      }
      return {
        ...state,
        version: Math.max(state.version, event.version),
        accountsById: {
          ...state.accountsById,
          [event.accountId]: {
            ...existing,
            metrics: { ...existing.metrics, reviewCount: event.reviewCount },
          },
        },
        lastUpdatedAt: now,
      }
    }

    case 'server.updated': {
      if (
        state.server.current === event.current
        && state.server.pending === event.pending
        && event.version <= state.version
      ) {
        return state
      }
      return {
        ...state,
        version: Math.max(state.version, event.version),
        server: {
          ...state.server,
          current: event.current,
          pending: event.pending,
        },
        lastUpdatedAt: now,
      }
    }

    case 'snapshot.stale': {
      return {
        ...state,
        version: Math.max(state.version, event.version),
        stale: true,
        lastUpdatedAt: now,
      }
    }
  }
}

export function selectAccountsList(state: StudioState): AccountSummary[] {
  const out: AccountSummary[] = []
  for (const id of state.accountIds) {
    const acc = state.accountsById[id]
    if (acc) out.push(acc)
  }
  return out
}

export function selectConversationsList(state: StudioState): ConversationSummary[] {
  const out: ConversationSummary[] = []
  for (const id of state.conversationIds) {
    const conv = state.conversationsById[id]
    if (conv) out.push(conv)
  }
  return out
}

export function selectKpiTotals(state: StudioState): KpiTotals {
  let totalBots = 0
  let onlineBots = 0
  let activeTurns = 0
  let turnsTotal = 0
  let reviewCount = 0
  let wafBlocks = 0
  let ttftSum = 0
  let ttftCount = 0
  let maxP95Ttft: number | null = null

  for (const id of state.accountIds) {
    const acc = state.accountsById[id]
    if (!acc) continue
    totalBots++
    if (acc.status === 'online') onlineBots++
    activeTurns += acc.metrics.activeTurns
    turnsTotal += acc.metrics.turnsTotal
    reviewCount += acc.metrics.reviewCount
    wafBlocks += acc.metrics.wafBlocks
    if (acc.metrics.avgTtftMs !== null) {
      ttftSum += acc.metrics.avgTtftMs
      ttftCount++
    }
    if (acc.metrics.p95TtftMs !== null) {
      maxP95Ttft = maxP95Ttft === null ? acc.metrics.p95TtftMs : Math.max(maxP95Ttft, acc.metrics.p95TtftMs)
    }
  }

  return {
    totalBots,
    onlineBots,
    activeTurns,
    turnsTotal,
    avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
    p95TtftMs: maxP95Ttft,
    reviewCount,
    wafBlocks,
  }
}

export function stateToOverview(state: StudioState): OverviewResponse {
  return {
    version: Math.max(1, state.version),
    uiVersion: state.uiVersion,
    accountRevision: state.accountRevision,
    canManage: state.canManage,
    credentialAvailable: state.credentialAvailable,
    server: state.server,
    accounts: selectAccountsList(state),
    conversations: selectConversationsList(state),
  }
}

const KNOWN_SSE_TYPES = new Set<string>([
  'ready',
  'account.status',
  'account.updated',
  'metrics.updated',
  'conversation.updated',
  'review.updated',
  'server.updated',
  'snapshot.stale',
])

function parseSseData(raw: string, fallbackType?: string): SseEvent | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object') return null
    const type = typeof parsed.type === 'string' ? parsed.type : fallbackType
    if (!type || !KNOWN_SSE_TYPES.has(type)) return null
    return { ...parsed, type } as unknown as SseEvent
  } catch {
    return null
  }
}

export class StudioStore {
  private state: StudioState
  private readonly listeners = new Set<() => void>()
  private refreshFlight: Promise<void> | null = null
  private refreshQueued = false

  constructor(initial?: OverviewResponse) {
    this.state = initial ? applyOverview(createInitialState(), initial) : createInitialState()
  }

  getState = (): StudioState => this.state

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private setState(next: StudioState): void {
    if (next === this.state) return
    this.state = next
    for (const listener of this.listeners) {
      listener()
    }
  }

  hydrate(overview: OverviewResponse, etag?: string): void {
    this.setState(applyOverview(this.state, overview, etag))
  }

  dispatchEvent(event: SseEvent): void {
    this.setState(applySseEvent(this.state, event))
  }

  setLoading(loading: boolean): void {
    if (this.state.loading === loading) return
    this.setState({ ...this.state, loading })
  }

  setError(error: string | null): void {
    if (this.state.error === error) return
    this.setState({ ...this.state, error, loading: false })
  }

  setSseState(sseState: SseConnectionState): void {
    if (this.state.sseState === sseState) return
    this.setState({ ...this.state, sseState })
  }

  refresh(api: StoreTransport, opts?: { force?: boolean; signal?: AbortSignal }): Promise<void> {
    if (this.refreshFlight) {
      this.refreshQueued = true
      return this.refreshFlight
    }
    const force = opts?.force === true
    if (this.state.version === 0) this.setLoading(true)
    const run = (async () => {
      try {
        const res = await api.fetchOverview({
          etag: force ? undefined : this.state.etag || undefined,
          signal: opts?.signal,
        })
        if (res.notModified) {
          this.setState({ ...this.state, loading: false, stale: false, error: null })
          return
        }
        this.hydrate(res.data, res.etag)
      } catch (err) {
        if (opts?.signal?.aborted) return
        const code = err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'unavailable'
        this.setError(code)
      }
    })().finally(() => {
      this.refreshFlight = null
      if (this.refreshQueued && !opts?.signal?.aborted) {
        this.refreshQueued = false
        void this.refresh(api, { force: true, signal: opts?.signal })
      }
    })
    this.refreshFlight = run
    return run
  }

  /**
   * Opens a live SSE connection with ETag/304 fallback polling and visibility resync.
   * Returns a cleanup function that aborts all timers and listeners.
   */
  connect(api: StoreTransport): () => void {
    const controller = new AbortController()
    let sse: EventSource | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let disposed = false

    const schedulePoll = () => {
      if (disposed) return
      if (timer !== undefined) clearTimeout(timer)
      const intervalMs = sse?.readyState === 1 ? 45_000 : 10_000
      timer = setTimeout(() => {
        if (!disposed && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
          void this.refresh(api, { signal: controller.signal })
        }
        schedulePoll()
      }, intervalMs)
    }

    const handleEvent = (raw: string, fallbackType?: string) => {
      const event = parseSseData(raw, fallbackType)
      if (!event) return
      this.dispatchEvent(event)
      if (this.state.stale || event.type === 'snapshot.stale') {
        void this.refresh(api, { force: true, signal: controller.signal })
      }
    }

    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        void this.refresh(api, { signal: controller.signal })
      }
    }

    if (typeof EventSource === 'function') {
      try {
        this.setSseState('connecting')
        const url = `${api.basePath}/events`
        sse = new EventSource(url, { withCredentials: true })
        sse.onopen = () => { this.setSseState('open') }
        sse.onerror = () => { this.setSseState('error') }
        sse.onmessage = (ev) => { handleEvent(String(ev.data)) }
        for (const name of KNOWN_SSE_TYPES) {
          sse.addEventListener(name, (ev) => {
            handleEvent(String((ev as MessageEvent).data), name)
          })
        }
        // Fallback compatibility if a server emits generic "update" event
        sse.addEventListener('update', (ev) => {
          const parsed = parseSseData(String((ev as MessageEvent).data))
          if (parsed) handleEvent(String((ev as MessageEvent).data))
          else void this.refresh(api, { force: true, signal: controller.signal })
        })
      } catch {
        this.setSseState('error')
        sse = null
      }
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }

    void this.refresh(api, { signal: controller.signal })
    schedulePoll()

    return () => {
      disposed = true
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
      sse?.close()
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
      this.setSseState('idle')
    }
  }
}
