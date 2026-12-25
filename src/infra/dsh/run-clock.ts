/**
 * Pausable execution deadline clock.
 * Human interaction (user questions, tool approvals) pauses execution time;
 * caller lifetime AbortSignal still applies while paused or unlimited.
 */
import { DEFAULT_REPLY_TIMEOUT_MS, type TimeoutMs } from '../../contracts/index.ts'

// Delays above 2^31 - 1 overflow Node's timer and fire after 1 ms.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

export class RunClock {
  #remaining: number | 'unlimited'
  #started = 0
  #timer: ReturnType<typeof setTimeout> | undefined
  #holds = 0
  #closed = false
  #controller = new AbortController()

  constructor(ms?: TimeoutMs) {
    this.#remaining = ms ?? DEFAULT_REPLY_TIMEOUT_MS
    if (this.#remaining === 'unlimited') return
    if (!Number.isSafeInteger(this.#remaining) || this.#remaining < 0) {
      throw new Error('invalid_timeouts')
    }
    this.#start()
  }

  get signal(): AbortSignal {
    return this.#controller.signal
  }

  get paused(): boolean {
    return this.#holds > 0
  }

  #start(): void {
    this.#started = performance.now()
    this.#arm()
  }

  #left(): number {
    if (this.#remaining === 'unlimited') return Number.POSITIVE_INFINITY
    return this.#remaining - (performance.now() - this.#started)
  }

  #expire(): void {
    this.#controller.abort(new DOMException('Execution timed out', 'TimeoutError'))
  }

  #arm(): void {
    const left = this.#left()
    if (left <= 0) {
      this.#expire()
      return
    }
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      // Re-check elapsed time at each wakeup, including after delayed callbacks.
      this.#arm()
    }, Math.min(MAX_TIMER_DELAY_MS, Math.ceil(left)))
    this.#timer.unref?.()
  }

  #clearTimer(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer)
    this.#timer = undefined
  }

  pause(): void {
    if (this.#remaining === 'unlimited' || this.#closed || this.signal.aborted) return
    if (this.#holds++ !== 0) return
    this.#remaining = this.#left()
    this.#clearTimer()
    if (this.#remaining <= 0) this.#expire()
  }

  resume(): void {
    if (this.#closed || this.signal.aborted) return
    if (this.#holds > 0 && --this.#holds === 0) {
      if (this.#remaining !== 'unlimited') this.#start()
    }
  }

  close(): void {
    this.#closed = true
    this.#clearTimer()
  }
}
