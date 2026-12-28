/**
 * Rolling 24-hour in-memory telemetry tracker per bot account.
 * Always emits the full AccountMetrics DTO (including turnsTotal, wafBlocks, reviewCount).
 * Zero secrets stored; zero disk I/O.
 */
import type {
  AccountId,
  AccountMetrics,
  AccountStatus,
  TelemetrySnapshot,
} from '../contracts/index.ts'

export const TELEMETRY_WINDOW_MS = 24 * 60 * 60 * 1000
const MAX_SAMPLES = 10_000

export type TurnOutcome = 'succeeded' | 'failed' | 'stopped'

interface TimestampedValue {
  readonly at: number
  readonly value: number
}

interface TurnSample {
  readonly at: number
  readonly outcome: TurnOutcome
  readonly durationMs: number
  readonly ttftMs?: number
}

export interface TurnHandle {
  markTtft(nowMs?: number): void
  finish(outcome: TurnOutcome, nowMs?: number): void
}

export function createEmptyMetrics(reviewCount = 0): AccountMetrics {
  return {
    turnsTotal: 0,
    turnsSucceeded: 0,
    turnsFailed: 0,
    turnsStopped: 0,
    activeTurns: 0,
    avgTtftMs: null,
    p95TtftMs: null,
    avgDurationMs: null,
    p95DurationMs: null,
    wsReconnects: 0,
    wafBlocks: 0,
    rateLimited429Count: 0,
    contextTruncations: 0,
    questionWaits: 0,
    approvalWaits: 0,
    compactions: 0,
    reviewCount: Math.max(0, Math.floor(reviewCount)),
  }
}

function pruneEvents(list: TimestampedValue[], cutoff: number): void {
  let drop = 0
  while (drop < list.length && (list[drop]?.at ?? 0) <= cutoff) drop++
  if (drop > 0) list.splice(0, drop)
  if (list.length > MAX_SAMPLES) list.splice(0, list.length - MAX_SAMPLES)
}

function pruneTurns(list: TurnSample[], cutoff: number): void {
  let drop = 0
  while (drop < list.length && (list[drop]?.at ?? 0) <= cutoff) drop++
  if (drop > 0) list.splice(0, drop)
  if (list.length > MAX_SAMPLES) list.splice(0, list.length - MAX_SAMPLES)
}

function average(values: readonly number[]): number | null {
  if (values.length === 0) return null
  let sum = 0
  for (const v of values) sum += v
  return Math.max(0, Math.round(sum / values.length))
}

function p95(values: number[]): number | null {
  if (values.length === 0) return null
  // These are disposable projections, never the time-ordered sample window.
  // Native numeric sort avoids a JS comparator per comparison on large windows.
  const sorted = values.length < 64 ? values.sort((a, b) => a - b) : new Float64Array(values).sort()
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1))
  return Math.max(0, Math.round(sorted[index] ?? 0))
}

function safeDuration(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.round(value))
}

export class AccountTelemetry {
  readonly accountId: AccountId
  readonly #windowMs: number
  readonly #now: () => number
  readonly #startedAt: string
  #updatedAt: string
  readonly #activeTurns = new Set<TurnHandle>()
  #reviewCount = 0

  readonly #turns: TurnSample[] = []
  readonly #wsReconnects: TimestampedValue[] = []
  readonly #wafBlocks: TimestampedValue[] = []
  readonly #rateLimited429: TimestampedValue[] = []
  readonly #contextTruncations: TimestampedValue[] = []
  readonly #questionWaits: TimestampedValue[] = []
  readonly #approvalWaits: TimestampedValue[] = []
  readonly #compactions: TimestampedValue[] = []

  constructor(
    accountId: AccountId,
    options: { readonly windowMs?: number; readonly now?: () => number } = {},
  ) {
    this.accountId = accountId
    this.#windowMs = options.windowMs ?? TELEMETRY_WINDOW_MS
    this.#now = options.now ?? Date.now
    const iso = new Date(this.#now()).toISOString()
    this.#startedAt = iso
    this.#updatedAt = iso
  }

  #touch(nowMs: number): void {
    this.#updatedAt = new Date(nowMs).toISOString()
  }

  #prune(nowMs: number): void {
    const cutoff = nowMs - this.#windowMs
    pruneTurns(this.#turns, cutoff)
    pruneEvents(this.#wsReconnects, cutoff)
    pruneEvents(this.#wafBlocks, cutoff)
    pruneEvents(this.#rateLimited429, cutoff)
    pruneEvents(this.#contextTruncations, cutoff)
    pruneEvents(this.#questionWaits, cutoff)
    pruneEvents(this.#approvalWaits, cutoff)
    pruneEvents(this.#compactions, cutoff)
  }

  beginTurn(startMs = this.#now()): TurnHandle {
    this.#touch(startMs)
    let ttftMs: number | undefined
    const handle: TurnHandle = {
      markTtft: (nowMs = this.#now()) => {
        if (!this.#activeTurns.has(handle) || ttftMs !== undefined) return
        ttftMs = safeDuration(nowMs - startMs)
        this.#touch(nowMs)
      },
      finish: (outcome: TurnOutcome, nowMs = this.#now()) => {
        if (!this.#activeTurns.delete(handle)) return
        this.recordTurn({
          outcome,
          durationMs: nowMs - startMs,
          ...(ttftMs !== undefined ? { ttftMs } : {}),
          at: nowMs,
        })
      },
    }
    this.#activeTurns.add(handle)
    return handle
  }

  /** Settle exactly the handles left behind by a runtime that exceeded its drain deadline. */
  endGeneration(nowMs = this.#now()): number {
    const remaining = this.#activeTurns.size
    for (const turn of this.#activeTurns) turn.finish('stopped', nowMs)
    return remaining
  }

  recordTurn(sample: {
    readonly outcome: TurnOutcome
    readonly durationMs: number
    readonly ttftMs?: number
    readonly at?: number
  }): void {
    const at = sample.at ?? this.#now()
    this.#turns.push({
      at,
      outcome: sample.outcome,
      durationMs: safeDuration(sample.durationMs),
      ...(sample.ttftMs !== undefined ? { ttftMs: safeDuration(sample.ttftMs) } : {}),
    })
    this.#touch(at)
    this.#prune(at)
  }

  recordWsReconnect(at = this.#now()): void {
    this.#wsReconnects.push({ at, value: 1 })
    this.#touch(at)
    this.#prune(at)
  }

  recordWafBlock(at = this.#now()): void {
    this.#wafBlocks.push({ at, value: 1 })
    this.#touch(at)
    this.#prune(at)
  }

  recordRateLimited429(at = this.#now()): void {
    this.#rateLimited429.push({ at, value: 1 })
    this.#touch(at)
    this.#prune(at)
  }

  recordContextTruncation(count = 1, at = this.#now()): void {
    const n = Math.max(1, Math.floor(count))
    for (let i = 0; i < n; i++) this.#contextTruncations.push({ at, value: 1 })
    this.#touch(at)
    this.#prune(at)
  }

  recordQuestionWait(at = this.#now()): void {
    this.#questionWaits.push({ at, value: 1 })
    this.#touch(at)
    this.#prune(at)
  }

  recordApprovalWait(at = this.#now()): void {
    this.#approvalWaits.push({ at, value: 1 })
    this.#touch(at)
    this.#prune(at)
  }

  recordCompaction(at = this.#now()): void {
    this.#compactions.push({ at, value: 1 })
    this.#touch(at)
    this.#prune(at)
  }

  setReviewCount(count: number, at = this.#now()): void {
    this.#reviewCount = Math.max(0, Math.floor(count))
    this.#touch(at)
  }

  metrics(nowMs = this.#now()): AccountMetrics {
    this.#prune(nowMs)
    let turnsSucceeded = 0
    let turnsFailed = 0
    let turnsStopped = 0
    const durations: number[] = []
    const ttfts: number[] = []

    for (const sample of this.#turns) {
      if (sample.outcome === 'succeeded') turnsSucceeded += 1
      else if (sample.outcome === 'failed') turnsFailed += 1
      else turnsStopped += 1
      durations.push(sample.durationMs)
      if (sample.ttftMs !== undefined) ttfts.push(sample.ttftMs)
    }

    return {
      turnsTotal: this.#turns.length,
      turnsSucceeded,
      turnsFailed,
      turnsStopped,
      activeTurns: this.#activeTurns.size,
      avgTtftMs: average(ttfts),
      p95TtftMs: p95(ttfts),
      avgDurationMs: average(durations),
      p95DurationMs: p95(durations),
      wsReconnects: this.#wsReconnects.length,
      wafBlocks: this.#wafBlocks.length,
      rateLimited429Count: this.#rateLimited429.length,
      contextTruncations: this.#contextTruncations.length,
      questionWaits: this.#questionWaits.length,
      approvalWaits: this.#approvalWaits.length,
      compactions: this.#compactions.length,
      reviewCount: this.#reviewCount,
    }
  }

  snapshot(status: AccountStatus, nowMs = this.#now()): TelemetrySnapshot {
    return {
      accountId: this.accountId,
      status,
      startedAt: this.#startedAt,
      updatedAt: this.#updatedAt,
      metrics: this.metrics(nowMs),
    }
  }
}
