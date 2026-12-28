/**
 * Event-driven concurrent lane scheduler (1-8 parallel routes per bot,
 * strictly serialized within each route).
 *
 * Performance invariants:
 *   - enqueue()/wake() immediately wakes dispatch (<1ms, 0ms polling delay).
 *   - Idle state runs ZERO SQL queries/sec and holds ZERO timers.
 *   - Delayed retries schedule a single precise setTimeout().unref().
 *   - Graceful shutdown honors CLOSE_DEADLINE_MS = 4000.
 */
import {
  CLOSE_DEADLINE_MS,
  MAX_CONCURRENT_TURNS,
  type ChannelType,
} from '../contracts/index.ts'
import { routeKey } from '../core/index.ts'

export interface ScheduledJob {
  readonly seq: number
  readonly channel_type: ChannelType
  readonly channel_id: string | null
  readonly sender: string
  readonly next_ms: number
}

export interface LaneSchedulerStore {
  nextScheduledJob?(busyRoutes: readonly [ChannelType, string][]): ScheduledJob | null
  nextDueJob(nowMs: number, busyRoutes: readonly [ChannelType, string][]): ScheduledJob | null
  nextScheduledAt(busyRoutes: readonly [ChannelType, string][]): number | null
}

export interface LaneSchedulerStats {
  readonly dispatched: number
  readonly completed: number
  readonly failed: number
  readonly wakeCalls: number
  readonly sqlQueries: number
}

export interface LaneSchedulerShutdownResult {
  readonly drained: boolean
  readonly remaining: number
  readonly timedOut: boolean
}

export interface LaneSchedulerOptions {
  readonly maxConcurrentTurns?: number
  readonly now?: () => number
  readonly onError?: (error: unknown, job: ScheduledJob) => void
}

function clampConcurrency(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return 1
  return Math.max(1, Math.min(MAX_CONCURRENT_TURNS, value))
}

export class LaneScheduler {
  readonly #store: LaneSchedulerStore
  readonly #execute: (job: ScheduledJob, signal: AbortSignal) => Promise<void>
  readonly #now: () => number
  readonly #onError?: (error: unknown, job: ScheduledJob) => void
  readonly #abortController = new AbortController()

  #maxConcurrentTurns: number
  readonly #activeRoutes = new Map<string, [ChannelType, string]>()
  readonly #inFlight = new Set<Promise<void>>()

  #timer: ReturnType<typeof setTimeout> | undefined
  #timerDueAt: number | undefined
  #dispatching = false
  #wakePending = false
  #stopped = false

  #dispatched = 0
  #completed = 0
  #failed = 0
  #wakeCalls = 0
  #sqlQueries = 0

  constructor(
    store: LaneSchedulerStore,
    execute: (job: ScheduledJob, signal: AbortSignal) => Promise<void>,
    options: LaneSchedulerOptions = {},
  ) {
    this.#store = store
    this.#execute = execute
    this.#maxConcurrentTurns = clampConcurrency(options.maxConcurrentTurns ?? 4)
    this.#now = options.now ?? (() => Date.now())
    this.#onError = options.onError
  }

  get maxConcurrentTurns(): number {
    return this.#maxConcurrentTurns
  }

  set maxConcurrentTurns(value: number) {
    this.#maxConcurrentTurns = clampConcurrency(value)
    if (!this.#stopped) this.wake()
  }

  get activeCount(): number {
    return this.#activeRoutes.size
  }

  get activeRoutes(): string[] {
    return [...this.#activeRoutes.keys()]
  }

  get isIdle(): boolean {
    return this.#activeRoutes.size === 0 && !this.#dispatching
  }

  get hasTimer(): boolean {
    return this.#timer !== undefined
  }

  get stopped(): boolean {
    return this.#stopped
  }

  get stats(): LaneSchedulerStats {
    return {
      dispatched: this.#dispatched,
      completed: this.#completed,
      failed: this.#failed,
      wakeCalls: this.#wakeCalls,
      sqlQueries: this.#sqlQueries,
    }
  }

  /**
   * Immediately wakes dispatch (<1ms, zero polling delay).
   * Call after persisting a new job, clearing a route block, or adjusting concurrency.
   */
  enqueue(channelType?: ChannelType, channelId?: string): void {
    // Only a newly inserted job on this exact lane is known to be blocked.
    // Completion always calls dispatch, and unrelated retry timers stay armed.
    if (channelType !== undefined && channelId !== undefined
      && this.#activeRoutes.has(routeKey(channelType, channelId))) return
    this.wake()
  }

  wake(): void {
    if (this.#stopped) return
    this.#wakeCalls += 1
    this.#clearTimer()
    if (this.#dispatching) {
      this.#wakePending = true
      return
    }
    this.#dispatch()
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
      this.#timerDueAt = undefined
    }
  }

  #scheduleNext(dueAt: number): void {
    if (this.#stopped) return
    if (this.#timer !== undefined && this.#timerDueAt !== undefined && this.#timerDueAt <= dueAt) {
      return
    }
    this.#clearTimer()
    const delay = Math.max(0, Math.min(2 ** 31 - 1, dueAt - this.#now()))
    this.#timerDueAt = dueAt
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      this.#timerDueAt = undefined
      this.#dispatch()
    }, delay)
    this.#timer.unref?.()
  }

  #dispatch(): void {
    if (this.#stopped || this.#dispatching) return
    this.#dispatching = true

    try {
      do {
        this.#wakePending = false
        while (!this.#stopped && this.#activeRoutes.size < this.#maxConcurrentTurns) {
          const busy = [...this.#activeRoutes.values()]
          this.#sqlQueries += 1
          const now = this.#now()
          const job = this.#store.nextScheduledJob
            ? this.#store.nextScheduledJob(busy)
            : this.#store.nextDueJob(now, busy)
          if (!job) break
          if (job.next_ms > now) {
            this.#scheduleNext(job.next_ms)
            break
          }

          const channelId = job.channel_id ?? job.sender
          const key = routeKey(job.channel_type, channelId)
          if (this.#activeRoutes.has(key)) break

          this.#activeRoutes.set(key, [job.channel_type, channelId])
          this.#dispatched += 1

          const task = Promise.resolve()
            .then(() => this.#execute(job, this.#abortController.signal))
            .then(
              () => {
                this.#completed += 1
              },
              (error: unknown) => {
                this.#failed += 1
                this.#onError?.(error, job)
              },
            )
            .finally(() => {
              this.#activeRoutes.delete(key)
              this.#inFlight.delete(task)
              if (!this.#stopped) {
                this.#dispatch()
              }
            })

          this.#inFlight.add(task)
        }
      } while (this.#wakePending && !this.#stopped)

      // Compatibility with stores that only return jobs already due.
      if (!this.#store.nextScheduledJob && !this.#stopped && this.#activeRoutes.size < this.#maxConcurrentTurns) {
        const busy = [...this.#activeRoutes.values()]
        this.#sqlQueries += 1
        const nextAt = this.#store.nextScheduledAt(busy)
        if (nextAt !== null) {
          this.#scheduleNext(nextAt)
        }
      }
    } finally {
      this.#dispatching = false
    }
  }

  /**
   * Graceful shutdown with CLOSE_DEADLINE_MS = 4000 default.
   */
  async stop(options: { readonly deadlineMs?: number } = {}): Promise<LaneSchedulerShutdownResult> {
    this.#stopped = true
    this.#clearTimer()
    this.#abortController.abort(new Error('scheduler_stopping'))

    if (this.#inFlight.size === 0) {
      return { drained: true, remaining: 0, timedOut: false }
    }

    const deadlineMs = typeof options.deadlineMs === 'number' && options.deadlineMs >= 0
      ? options.deadlineMs
      : CLOSE_DEADLINE_MS

    let timer: ReturnType<typeof setTimeout> | undefined
    const drained = await Promise.race([
      Promise.allSettled([...this.#inFlight]).then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), deadlineMs)
        timer.unref?.()
      }),
    ])
    if (timer !== undefined) clearTimeout(timer)

    const remaining = this.#inFlight.size
    return {
      drained: drained && remaining === 0,
      remaining,
      timedOut: !drained,
    }
  }
}
