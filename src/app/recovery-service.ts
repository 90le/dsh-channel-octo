/**
 * Offline event/directory recovery and interactive card polling.
 * One page per tick, one in-flight poll. Idle WebSockets have no timer.
 */
import type { ChannelType, TransportMode } from '../contracts/index.ts'
import { decimalId } from '../core/index.ts'
import { admit, admittedJobMessage, type AdmittedMessage, type OctoBotConfig, type OctoClient } from '../infra/octo/index.ts'
import type { RecoveredEvent, RuntimeDb } from '../infra/sqlite/index.ts'

export interface RecoveryServiceOptions {
  readonly store: RuntimeDb
  readonly api: OctoClient
  readonly getBotConfig: () => OctoBotConfig
  readonly transport: () => TransportMode
  readonly onEnqueued?: () => void
  readonly onRecoveredJob?: (type: ChannelType, id: string, seq: number) => void
  readonly onCardEvent?: (event: unknown, signal: AbortSignal) => Promise<void> | void
  readonly prepareIntercept?: (admitted: AdmittedMessage) => (() => void) | undefined
  /** Compatibility for older embedders. Use prepareIntercept for stateful actions. */
  readonly onMessageIntercept?: (admitted: AdmittedMessage) => boolean
  readonly onPollError?: () => void
  readonly pollIntervalMs?: number
  readonly now?: () => number
}

export interface RecoveryPollSummary {
  readonly ackedEvents: number
  readonly discoveredGroups: number
  readonly ingestedEvents: number
  readonly openCards: number
}

// OctoClient.events requests exactly 20. A full page requires a continuation.
const PAGE_SIZE = 20

export class RecoveryService {
  readonly #options: RecoveryServiceOptions
  readonly #store: RuntimeDb
  readonly #api: OctoClient
  readonly #pollIntervalMs: number
  readonly #now: () => number
  readonly #openCards = new Set<string>()
  #timer: ReturnType<typeof setTimeout> | undefined
  #timerDueAt = 0
  #running = false
  #controller = new AbortController()
  #flight: Promise<RecoveryPollSummary> | undefined
  #needsRecoveryPass: boolean
  #eventCursor: string
  #restored: boolean
  #prefixPending = false
  #prefixMessage?: string
  #coveredUntil = 0
  #prefixFlight?: Promise<void>
  #pollCount = 0
  #cardAckAfter = 0
  #cardAckFailures = 0
  #cardRoundFailed = false
  #cardRetryAt = 0

  constructor(options: RecoveryServiceOptions) {
    this.#options = options
    this.#store = options.store
    this.#api = options.api
    this.#pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1_000)
    this.#now = options.now ?? Date.now
    const recovery = this.#store.eventRecovery()
    this.#eventCursor = recovery.bootstrapCursor || '0'
    this.#restored = this.#eventCursor !== '0'
    this.#needsRecoveryPass = !recovery.ready && recovery.startedAt > 0
  }

  get hasActiveTimer(): boolean {
    return this.#timer !== undefined
  }

  get openCardCount(): number {
    return this.#openCards.size
  }

  get pollCount(): number {
    return this.#pollCount
  }

  // A cold WebSocket may overtake messages received while the process was down.
  // Move the first event read ahead of dispatch, without polling an idle socket.
  beforeLiveDispatch(messageId?: string): Promise<void> | undefined {
    this.#coveredUntil = 0
    if (this.#prefixFlight) {
      this.#prefixMessage = undefined
      return this.#prefixFlight
    }
    if (!this.#restored || this.#controller.signal.aborted) return undefined
    this.#restored = false
    this.#prefixPending = true
    this.#prefixMessage = messageId
    const signal = this.#controller.signal
    this.#prefixFlight = (async () => {
      try {
        while (this.#prefixPending && !signal.aborted) await this.pollOnce()
      } catch {
        if (!signal.aborted) this.#reportError()
      } finally {
        this.#prefixMessage = undefined
        this.#prefixFlight = undefined
        if (!signal.aborted) this.#options.onEnqueued?.()
      }
    })()
    return this.#prefixFlight
  }

  #needsEvents(): boolean {
    return this.#prefixPending || this.#openCards.size > 0 || this.#needsRecoveryPass || this.#options.transport() === 'events'
  }

  get isIdle(): boolean {
    return !this.#flight && !this.#needsEvents() && this.#store.nextEventAckAt(this.#cardRetryAt) === null
  }

  start(): void {
    if (this.#controller.signal.aborted) this.#controller = new AbortController()
    this.#running = true
    this.#syncTimer()
  }

  async stop(): Promise<void> {
    this.#running = false
    this.#clearTimer()
    this.#controller.abort()
    await this.#flight?.catch(() => {})
  }

  notifyCardOpened(messageId: string, kind: 'progress' | 'interactive' = 'interactive'): void {
    if (kind !== 'progress') {
      this.#coveredUntil = 0
      this.#prefixMessage = undefined
    }
    this.#openCards.add(messageId)
    this.#syncTimer()
  }

  notifyCardClosed(messageId: string): void {
    this.#openCards.delete(messageId)
    this.#syncTimer()
  }

  requestRecoveryPass(): void {
    this.#coveredUntil = 0
    this.#prefixMessage = undefined
    if (this.#controller.signal.aborted || this.#needsRecoveryPass) return
    this.#store.setRecoveryPending(true, this.#now())
    this.#needsRecoveryPass = true
    this.#syncTimer()
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
  }

  #reportError(): void {
    try {
      this.#options.onPollError?.()
    } catch {
      // Observability must not terminate the recovery loop.
    }
  }

  #syncTimer(): void {
    if (!this.#running || this.#flight) return
    const now = this.#now()
    const next = this.#needsEvents() ? now + this.#pollIntervalMs : this.#store.nextEventAckAt(this.#cardRetryAt)
    if (next === null) {
      this.#clearTimer()
      return
    }
    // Never turn a due backlog into a zero-delay loop. New work can preempt a later retry.
    const dueAt = next > now ? next : now + this.#pollIntervalMs
    if (this.#timer !== undefined && this.#timerDueAt <= dueAt) return
    this.#clearTimer()
    this.#timerDueAt = dueAt
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.pollOnce().catch(() => {
        if (this.#running) this.#reportError()
      })
    }, Math.min(2 ** 31 - 1, dueAt - now))
    this.#timer.unref?.()
  }

  pollOnce(signal?: AbortSignal): Promise<RecoveryPollSummary> {
    if (this.#flight) return this.#flight
    this.#clearTimer()
    const ownSignal = this.#controller.signal
    const combined = signal ? AbortSignal.any([ownSignal, signal]) : ownSignal
    this.#flight = this.#poll(combined).finally(() => {
      this.#flight = undefined
      this.#syncTimer()
    })
    return this.#flight
  }

  async #ack(eventId: string, kind: 'card' | 'message' | 'intercepted', signal: AbortSignal): Promise<boolean> {
    try {
      await this.#api.ack(eventId, signal)
    } catch {
      if (kind !== 'card' && !signal.aborted) this.#store.markMessageEventAckFailed(eventId, this.#now(), kind === 'message')
      // A failed card ACK stays queued. Only the ACK is retried, never the action.
      return false
    }
    if (signal.aborted) return false
    if (kind === 'card') this.#store.completePendingCardAck(eventId)
    else this.#store.markMessageEventAcked(eventId, kind === 'message')
    return true
  }

  /** Retry a bounded slice. Back off after a complete sweep, not before unseen cards. */
  async #drainAcks(signal: AbortSignal): Promise<number> {
    const now = this.#now()
    const messages = this.#store.pendingMessageEventAcks(now)
    const cards = this.#cardRetryAt <= now ? this.#store.pendingCardAcks(this.#cardAckAfter) : []
    const cardCount = Math.min(cards.length, Math.max(PAGE_SIZE / 2, PAGE_SIZE - messages.length))
    let acked = 0
    for (let i = 0; i < cardCount; i++) {
      if (signal.aborted) return acked
      if (await this.#ack(cards[i]!.event_id, 'card', signal)) acked++
      else this.#cardRoundFailed = true
      this.#cardAckAfter = cards[i]!.rowid
    }
    if (cardCount && cardCount === cards.length) {
      this.#cardAckAfter = 0
      this.#cardAckFailures = this.#cardRoundFailed ? Math.min(7, this.#cardAckFailures + 1) : 0
      this.#cardRetryAt = this.#cardRoundFailed
        ? this.#now() + Math.min(60_000, 1000 * 2 ** (this.#cardAckFailures - 1))
        : 0
      this.#cardRoundFailed = false
    }
    for (let i = 0; i < Math.min(messages.length, PAGE_SIZE - cardCount); i++) {
      if (signal.aborted) return acked
      if (await this.#ack(messages[i]!, 'message', signal)) acked++
    }
    // The timer must see committed retry_ms values and completed ACKs.
    if (messages.length && !signal.aborted) this.#store.batch.flush()
    return acked
  }

  async #poll(signal: AbortSignal): Promise<RecoveryPollSummary> {
    this.#pollCount++
    let ackedEvents = 0
    let discoveredGroups = 0
    let ingestedEvents = 0
    const summary = () => ({ ackedEvents, discoveredGroups, ingestedEvents, openCards: this.#openCards.size })
    if (signal.aborted) return summary()

    // Claim only the request already pending. A concurrent reconnect must survive this pass.
    const requested = this.#needsRecoveryPass
    this.#needsRecoveryPass = false
    let finished = false
    try {
      ackedEvents += await this.#drainAcks(signal)
      if (signal.aborted) return summary()
      if (!requested && !this.#needsEvents()) return summary()

      // The prefix already read this WS message. Spend that read once, only
      // on a passive card. ACKs ran above; interactive cards always poll.
      const covered = this.#coveredUntil
      this.#coveredUntil = 0
      if (covered > this.#now() && !requested && !this.#prefixPending && !this.#needsRecoveryPass
        && this.#options.transport() === 'websocket') return summary()
      const cursor = this.#eventCursor
      const events = await this.#api.events(signal, cursor, { wait: 0 })
      if (signal.aborted) return summary()
      // IDs are decimal int64. Commit a prefix only, including when a callback fails mid-page.
      const page = events.map(event => {
        const id = decimalId((event as { event_id?: unknown } | null)?.event_id)
        if (!id) throw new Error('invalid_event_id')
        return { event, id, order: BigInt(id) }
      }).sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0)
      const pending: RecoveredEvent[] = []
      const commit = () => {
        if (!pending.length) return
        ingestedEvents += this.#store.commitRecoveredEvents(pending, this.#now(), this.#options.onRecoveredJob)
        this.#eventCursor = pending.at(-1)!.id
        pending.length = 0
      }
      let sawLiveMessage = false
      let previous = BigInt(cursor)
      for (const { event, id, order } of page) {
        if (signal.aborted) return summary()
        if (order <= previous) continue
        previous = order
        if ((event as { event_type?: unknown }).event_type !== undefined) {
          // Never keep a SQLite transaction open across an async card action.
          commit()
          await this.#options.onCardEvent?.(event, signal)
          if (signal.aborted) return summary()
          pending.push({ id, kind: 'card' })
          commit()
          if (await this.#ack(id, 'card', signal)) ackedEvents++
          continue
        }

        const admitted = admit(event, this.#options.getBotConfig())
        if (!admitted) {
          pending.push({ id, kind: 'ignored' })
          continue
        }
        // Stop must see earlier jobs in this page. Answers are consumed synchronously.
        if (admitted.command === 'stop') commit()
        const { messageId } = admitted
        if (messageId === this.#prefixMessage) sawLiveMessage = true
        const seen = pending.some(row => row.kind === 'message' && row.messageId === messageId)
          || this.#store.inboxSeen(messageId)
        const action = seen ? undefined : this.#options.prepareIntercept?.(admitted)
        const intercepted = action || (!seen && !this.#options.prepareIntercept && this.#options.onMessageIntercept?.(admitted))
        if (signal.aborted) return summary()
        pending.push({
          id, kind: 'message', messageId,
          ...(!seen && !intercepted ? { job: admittedJobMessage(admitted) } : {}),
        })
        if (intercepted) {
          commit()
          action?.()
          if (signal.aborted) return summary()
          if (await this.#ack(id, 'intercepted', signal)) ackedEvents++
        }
      }

      if (signal.aborted) return summary()
      commit()
      if ((requested || this.#prefixPending) && page.length >= PAGE_SIZE && cursor !== this.#eventCursor) return summary()
      if (this.#prefixPending && sawLiveMessage && this.#prefixMessage && !requested
        && !this.#needsRecoveryPass && !this.#openCards.size) {
        this.#coveredUntil = this.#now() + 2 * this.#pollIntervalMs
      }
      this.#prefixPending = false
      this.#restored = false
      const config = this.#options.getBotConfig()
      if (requested && config.botKind !== 'app') {
        // Directory discovery is best effort and independent from the completed event stream.
        const groups = await this.#api.inboxDirectoryGroups(config, signal).catch(() => {
          if (!signal.aborted) this.#reportError()
          return []
        })
        if (signal.aborted) return summary()
        for (const groupNo of groups) {
          if (this.#store.recordDirectoryGroup(groupNo)) discoveredGroups++
        }
      }
      if (requested && !this.#needsRecoveryPass) this.#store.setRecoveryPending(false)
      finished = true
      return summary()
    } finally {
      if (requested && !finished) this.#needsRecoveryPass = true
      if (ingestedEvents > 0 && !this.#prefixFlight && !this.#controller.signal.aborted) this.#options.onEnqueued?.()
    }
  }
}
