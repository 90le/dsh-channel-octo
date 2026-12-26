/**
 * Offline Event & Directory recovery + event-driven card callback polling.
 *
 * CRITICAL PERFORMANCE INVARIANT:
 *   NO 500ms idle busy-loop when no open cards exist and recovery is idle!
 *   Timer is armed ONLY when open cards > 0 or pending recovery work exists.
 */
import type { TransportMode } from '../contracts/index.ts'
import { decimalId } from '../core/index.ts'
import { admit, type AdmittedMessage, type OctoBotConfig, type OctoClient } from '../infra/octo/index.ts'
import type { RuntimeDb } from '../infra/sqlite/index.ts'

export interface RecoveryServiceOptions {
  readonly store: RuntimeDb
  readonly api: OctoClient
  readonly getBotConfig: () => OctoBotConfig
  readonly transport: () => TransportMode
  readonly onEnqueued?: () => void
  readonly onCardEvent?: (event: unknown) => Promise<void> | void
  readonly onMessageIntercept?: (admitted: AdmittedMessage) => boolean
  readonly pollIntervalMs?: number
  readonly now?: () => number
}

export interface RecoveryPollSummary {
  readonly ackedEvents: number
  readonly discoveredGroups: number
  readonly ingestedEvents: number
  readonly openCards: number
}

export class RecoveryService {
  readonly #store: RuntimeDb
  readonly #api: OctoClient
  readonly #getBotConfig: () => OctoBotConfig
  readonly #transport: () => TransportMode
  readonly #onEnqueued: (() => void) | undefined
  readonly #onCardEvent: ((event: unknown) => Promise<void> | void) | undefined
  readonly #onMessageIntercept: ((admitted: AdmittedMessage) => boolean) | undefined
  readonly #pollIntervalMs: number
  readonly #now: () => number

  readonly #openCards = new Set<string>()
  #timer: ReturnType<typeof setTimeout> | undefined
  #running = false
  #polling = false
  #needsRecoveryPass = false
  #eventCursor = '0'
  #pollCount = 0

  constructor(options: RecoveryServiceOptions) {
    this.#store = options.store
    this.#api = options.api
    this.#getBotConfig = options.getBotConfig
    this.#transport = options.transport
    this.#onEnqueued = options.onEnqueued
    this.#onCardEvent = options.onCardEvent
    this.#onMessageIntercept = options.onMessageIntercept
    this.#pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1_000)
    this.#now = options.now ?? Date.now
    this.#eventCursor = this.#store.eventRecovery().bootstrapCursor || '0'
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

  get isIdle(): boolean {
    if (this.#openCards.size > 0 || this.#needsRecoveryPass) return false
    if (this.#transport() === 'events') return false
    if (this.#store.pendingMessageEventAcks(this.#now()).length > 0) return false
    return true
  }

  start(): void {
    this.#running = true
    this.#syncTimer()
  }

  stop(): void {
    this.#running = false
    this.#clearTimer()
  }

  notifyCardOpened(messageId: string): void {
    this.#openCards.add(messageId)
    this.#syncTimer()
  }

  notifyCardClosed(messageId: string): void {
    this.#openCards.delete(messageId)
    this.#syncTimer()
  }

  requestRecoveryPass(): void {
    this.#needsRecoveryPass = true
    this.#syncTimer()
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
  }

  #syncTimer(): void {
    if (!this.#running || this.isIdle) {
      // Strictly ZERO idle timer when no open cards and no recovery work!
      this.#clearTimer()
      return
    }
    if (this.#timer !== undefined) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.pollOnce().finally(() => {
        if (this.#running) this.#syncTimer()
      })
    }, this.#pollIntervalMs)
    this.#timer.unref?.()
  }

  async pollOnce(signal?: AbortSignal): Promise<RecoveryPollSummary> {
    if (this.#polling) {
      return { ackedEvents: 0, discoveredGroups: 0, ingestedEvents: 0, openCards: this.#openCards.size }
    }
    this.#polling = true
    this.#pollCount += 1
    let ackedEvents = 0
    let discoveredGroups = 0
    let ingestedEvents = 0

    try {
      const nowMs = this.#now()
      const botConfig = this.#getBotConfig()

      // 1. Drain due message event ACKs.
      const pendingAcks = this.#store.pendingMessageEventAcks(nowMs)
      for (const eventId of pendingAcks) {
        if (signal?.aborted) break
        try {
          await this.#api.ack(eventId, signal)
          this.#store.markMessageEventAcked(eventId, true)
          ackedEvents += 1
        } catch {
          this.#store.markMessageEventAckFailed(eventId, nowMs, true)
        }
      }

      // 2. Poll Octo /v1/bot/events ONLY when in events transport, open cards exist, or recovery requested.
      const shouldPollEvents =
        this.#transport() === 'events'
        || this.#openCards.size > 0
        || this.#needsRecoveryPass

      if (shouldPollEvents && !signal?.aborted) {
        const events = await this.#api.events(signal, this.#eventCursor, { wait: 0 })
        for (const event of events) {
          if (signal?.aborted) break
          const obj = event && typeof event === 'object' ? (event as Record<string, unknown>) : null
          const eventId = decimalId(obj?.['event_id'])
          if (eventId) this.#eventCursor = eventId

          if (obj && obj['event_type'] !== undefined) {
            await this.#onCardEvent?.(event)
            if (eventId) {
              try {
                await this.#api.ack(eventId, signal)
                ackedEvents += 1
              } catch {
                // Retry on next active poll.
              }
            }
            continue
          }

          const admitted = admit(event, botConfig)
          if (admitted && eventId) {
            if (this.#onMessageIntercept?.(admitted)) {
              try {
                await this.#api.ack(eventId, signal)
                ackedEvents += 1
              } catch {
                // Retry ACK on next active poll.
              }
              continue
            }
            const added = this.#store.addJob(
              eventId,
              {
                messageId: admitted.messageId,
                sender: admitted.sender,
                text: admitted.text,
                channelType: admitted.channelType,
                channelId: admitted.channelId,
                ambient: admitted.ambient,
                ...(admitted.messageSeq !== undefined ? { messageSeq: admitted.messageSeq } : {}),
                metadata: {
                  ...(admitted.command ? { command: admitted.command } : {}),
                  ...(admitted.commandArg ? { commandArg: admitted.commandArg } : {}),
                  ...(admitted.quoteId ? { quoteId: admitted.quoteId } : {}),
                  ...(admitted.attachments ? { attachments: admitted.attachments } : {}),
                },
              },
              nowMs,
            )
            this.#store.markInboxSeen(admitted.messageId, true)
            if (this.#store.queueMessageEventAck(eventId, admitted.messageId)) {
              ingestedEvents += added.inserted ? 1 : 0
            }
          }
        }
      }

      // 3. Offline directory recovery when explicitly requested for User Bots.
      if (this.#needsRecoveryPass && botConfig.botKind !== 'app' && !signal?.aborted) {
        try {
          const groups = await this.#api.inboxDirectoryGroups(botConfig, signal)
          for (const groupNo of groups) {
            if (this.#store.recordDirectoryGroup(groupNo)) discoveredGroups += 1
          }
        } catch {
          // Directory recovery failure is non-fatal; keep idle guard intact.
        }
        this.#needsRecoveryPass = false
      }

      if (ingestedEvents > 0) {
        this.#onEnqueued?.()
      }

      return {
        ackedEvents,
        discoveredGroups,
        ingestedEvents,
        openCards: this.#openCards.size,
      }
    } finally {
      this.#polling = false
    }
  }
}
