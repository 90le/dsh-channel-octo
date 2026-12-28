/**
 * Normalized Studio state store updated incrementally via typed Delta SSE events.
 * Zero JSON.stringify deep diffing: uses structural immutability per slice.
 */
import { REVIEW_COUNT_CAP } from '../../contracts/review-limit.ts'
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
  readonly reviewCountLabel: string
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
  const { version } = event
  if (event.type === 'ready') {
    return {
      ...state,
      version,
      stale: state.stale || (state.version > 0 && version !== state.version),
      sseState: 'open',
      lastUpdatedAt: now,
    }
  }
  if (version <= state.version && event.type !== 'snapshot.stale') return state

  const next = {
    ...state,
    version: Math.max(version, state.version),
    stale: state.stale || state.loading || version > state.version + 1,
    lastUpdatedAt: now,
  }
  switch (event.type) {
    case 'account.status':
    case 'metrics.updated':
    case 'review.updated': {
      const existing = state.accountsById[event.accountId]
      if (!existing) {
        next.stale = true
        break
      }
      const updated = { ...existing }
      if (event.type === 'account.status') {
        updated.status = event.status
        if (event.connectionIssue !== undefined) updated.connectionIssue = event.connectionIssue
        else delete updated.connectionIssue
      } else {
        updated.metrics = event.type === 'metrics.updated'
          ? event.metrics
          : { ...existing.metrics, reviewCount: event.reviewCount }
      }
      next.accountsById = { ...state.accountsById, [event.accountId]: updated }
      break
    }
    case 'account.updated': {
      const { account } = event
      if (!Object.hasOwn(state.accountsById, account.id)) next.accountIds = [...state.accountIds, account.id]
      next.accountRevision = account.revision ?? state.accountRevision
      next.accountsById = { ...state.accountsById, [account.id]: account }
      break
    }
    case 'conversation.updated': {
      const { conversation } = event
      const prev = state.conversationsById[conversation.id]
      next.conversationsById = { ...state.conversationsById, [conversation.id]: conversation }
      if (!prev || prev.updatedAt !== conversation.updatedAt) {
        next.conversationIds = sortConversationIds(next.conversationsById)
      }
      break
    }
    case 'server.updated':
      next.server = { ...state.server, current: event.current, pending: event.pending }
      break
    case 'snapshot.stale':
      next.stale = true
      break
  }
  return next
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

export function formatReviewCount(count: number, capped = count >= REVIEW_COUNT_CAP): string {
  return capped ? `≥${count}` : String(count)
}

export function selectKpiTotals(state: StudioState): KpiTotals {
  let totalBots = 0
  let onlineBots = 0
  let activeTurns = 0
  let turnsTotal = 0
  let reviewCount = 0
  let capped = false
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
    if (acc.metrics.reviewCount >= REVIEW_COUNT_CAP) capped = true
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
    reviewCountLabel: formatReviewCount(reviewCount, capped),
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
  private stream = 0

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
    const next = applySseEvent(this.state, event)
    // An EventSource reconnect can start a new server generation at the same version.
    this.setState(event.type === 'ready' && ++this.stream > 1 ? { ...next, stale: true } : next)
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
    const signal = opts?.signal
    if (signal?.aborted) return Promise.resolve()
    if (this.refreshFlight) {
      // Coalesce queued consumers, but never inherit a cancelled caller's signal.
      return this.refreshFlight.then(() => this.refreshFlight ?? this.refresh(api, opts))
    }
    const { version, etag, stale } = this.state
    const stream = this.stream
    if (!version) this.setLoading(true)
    const outdated = () => signal?.aborted || (stream !== this.stream && (this.stream > 1 || this.state.stale))
    const run = (async () => {
      try {
        const res = await api.fetchOverview({
          etag: opts?.force || stale ? undefined : etag || undefined,
          signal,
        })
        if (outdated()) return
        if (res.notModified) {
          this.setState({ ...this.state, loading: false, error: null })
          return
        }
        // A disconnected GET-only client can observe a legitimate server restart.
        if (res.data.version < this.state.version && (version !== this.state.version || this.state.sseState === 'open')) return
        this.hydrate(res.data, res.etag)
      } catch (err) {
        if (outdated()) return
        const code = err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'unavailable'
        this.setError(code)
      }
    })().finally(() => {
      this.refreshFlight = null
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

    // One catch-up at a time. A burst across its GET becomes at most one
    // follow-up, and only if the stream actually advanced during the attempt.
    let catchingUp = false
    const catchUp = () => {
      if (catchingUp || disposed || !this.state.stale) return
      catchingUp = true
      const { version } = this.state
      const stream = this.stream
      void this.refresh(api, { force: true, signal: controller.signal }).finally(() => {
        catchingUp = false
        if (disposed || !this.state.stale || this.state.error) return
        if (version !== this.state.version || stream !== this.stream) catchUp()
        else if (this.state.loading) this.setLoading(false)
      })
    }

    const handleEvent = (raw: string, fallbackType?: string) => {
      const event = parseSseData(raw, fallbackType)
      if (!event || disposed) return
      this.dispatchEvent(event)
      catchUp()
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
