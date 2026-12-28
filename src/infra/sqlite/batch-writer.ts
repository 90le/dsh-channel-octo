/**
 * 16ms micro-batched transaction coalescer for high-frequency
 * inbox_seen, navigation_names, and ACK writes.
 *
 * Idle state holds zero timers and executes zero SQL statements.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { ChannelType } from '../../contracts/index.ts'
import { isDecimalInt64 } from '../../core/index.ts'
import { StatementRegistry, withTransaction } from './statement-registry.ts'

export const DEFAULT_BATCH_FLUSH_INTERVAL_MS = 16

export interface NavigationNameEntry {
  readonly channelType: ChannelType
  readonly address: string
  readonly name: string
}

export interface PendingEventAckUpdate {
  readonly eventId: string
  readonly status: 'acked' | 'failed'
  readonly nowMs: number
}

export interface BatchFlushStats {
  readonly inboxSeen: number
  readonly navigationNames: number
  readonly eventAcks: number
  readonly cardAcks: number
}

export interface BatchWriterOptions {
  readonly flushIntervalMs?: number
  readonly onFlush?: (stats: BatchFlushStats) => void
  readonly onError?: (error: unknown) => void
}

export class BatchWriter {
  readonly #db: DatabaseSync
  readonly #stmts: StatementRegistry
  readonly #flushIntervalMs: number
  readonly #onFlush?: (stats: BatchFlushStats) => void
  readonly #onError?: (error: unknown) => void

  readonly #inboxSeen = new Set<string>()
  readonly #navigationNames = new Map<string, NavigationNameEntry>()
  readonly #eventAcks = new Map<string, PendingEventAckUpdate>()
  readonly #cardAcks = new Set<string>()

  #timer: ReturnType<typeof setTimeout> | undefined
  #retryDelayMs = 0
  #flushCount = 0
  #closed = false

  constructor(db: DatabaseSync, stmts: StatementRegistry, options: BatchWriterOptions = {}) {
    this.#db = db
    this.#stmts = stmts
    this.#flushIntervalMs = typeof options.flushIntervalMs === 'number' && options.flushIntervalMs >= 1
      ? Math.floor(options.flushIntervalMs)
      : DEFAULT_BATCH_FLUSH_INTERVAL_MS
    this.#onFlush = options.onFlush
    this.#onError = options.onError
  }

  get pendingCount(): number {
    return this.#inboxSeen.size + this.#navigationNames.size + this.#eventAcks.size + this.#cardAcks.size
  }

  get flushCount(): number {
    return this.#flushCount
  }

  get hasPendingTimer(): boolean {
    return this.#timer !== undefined
  }

  queueInboxSeen(messageId: string): void {
    if (this.#closed || !messageId) return
    this.#inboxSeen.add(messageId)
    this.#schedule()
  }

  queueNavigationName(channelType: ChannelType, address: string, name: string): void {
    if (this.#closed || !address || !name) return
    this.#navigationNames.set(`${channelType}:${address}`, { channelType, address, name })
    this.#schedule()
  }

  queueEventAck(eventId: string, status: 'acked' | 'failed', nowMs = Date.now()): void {
    if (this.#closed || !isDecimalInt64(eventId)) return
    const existing = this.#eventAcks.get(eventId)
    // An 'acked' write always dominates an earlier 'failed' update in the same batch.
    if (existing?.status === 'acked' && status === 'failed') return
    this.#eventAcks.set(eventId, { eventId, status, nowMs })
    this.#schedule()
  }

  queueCardAck(eventId: string): void {
    if (this.#closed || !eventId) return
    this.#cardAcks.add(eventId)
    this.#schedule()
  }

  #schedule(): void {
    if (this.#timer !== undefined || this.#closed) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      try {
        this.flush()
      } catch (error) {
        this.#onError?.(error)
      }
    }, Math.max(this.#flushIntervalMs, this.#retryDelayMs))
    this.#timer.unref?.()
  }

  flush(): BatchFlushStats {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
    if (this.pendingCount === 0) {
      return { inboxSeen: 0, navigationNames: 0, eventAcks: 0, cardAcks: 0 }
    }

    // All SQL here is synchronous. Keep the original queues until COMMIT so
    // BEGIN, statement and COMMIT failures preserve the complete batch.
    const stats: BatchFlushStats = {
      inboxSeen: this.#inboxSeen.size,
      navigationNames: this.#navigationNames.size,
      eventAcks: this.#eventAcks.size,
      cardAcks: this.#cardAcks.size,
    }
    try {
      this.#writeBatch()
    } catch (error) {
      this.#retryDelayMs = Math.min(60_000, this.#retryDelayMs * 2 || 1000)
      this.#schedule()
      throw error
    }
    this.#retryDelayMs = 0
    this.#inboxSeen.clear()
    this.#navigationNames.clear()
    this.#eventAcks.clear()
    this.#cardAcks.clear()
    this.#flushCount += 1
    this.#onFlush?.(stats)
    return stats
  }

  #writeBatch(): void {
    withTransaction(this.#db, () => {
      if (this.#inboxSeen.size > 0) {
        const stmt = this.#stmts.get('INSERT OR IGNORE INTO inbox_seen(message_id) VALUES (?)')
        for (const id of this.#inboxSeen) stmt.run(id)
      }
      if (this.#navigationNames.size > 0) {
        const stmt = this.#stmts.get(`
          INSERT INTO channel_navigation_names(channel_type, address, name) VALUES (?, ?, ?)
          ON CONFLICT(channel_type, address) DO UPDATE SET name = excluded.name WHERE name <> excluded.name
        `)
        for (const entry of this.#navigationNames.values()) stmt.run(entry.channelType, entry.address, entry.name)
      }
      if (this.#eventAcks.size > 0) {
        const ackedStmt = this.#stmts.get(
          'UPDATE message_event_acks SET acked = 1, attempt = 0, retry_ms = 0 WHERE event_id = ?',
        )
        const failedStmt = this.#stmts.get(`
          UPDATE message_event_acks
          SET retry_ms = ? + MIN(60000, 1000 * (1 << MIN(attempt, 6))), attempt = MIN(attempt + 1, 7)
          WHERE event_id = ? AND acked = 0
        `)
        for (const upd of this.#eventAcks.values()) {
          if (upd.status === 'acked') ackedStmt.run(upd.eventId)
          else failedStmt.run(upd.nowMs, upd.eventId)
        }
      }
      if (this.#cardAcks.size > 0) {
        const stmt = this.#stmts.get('INSERT OR IGNORE INTO pending_card_acks(event_id) VALUES (?)')
        for (const id of this.#cardAcks) stmt.run(id)
      }
    })
  }

  close(): BatchFlushStats {
    this.#closed = true
    return this.flush()
  }
}
