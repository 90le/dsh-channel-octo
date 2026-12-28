/**
 * Generic concurrent request coalescer (Singleflight) and bounded LRU TTL cache
 * with explicit key/prefix invalidation. Zero external dependencies.
 */

export interface CacheStats {
  readonly hits: number
  readonly misses: number
  readonly size: number
  readonly evictions: number
  readonly invalidations: number
}

export interface SingleflightStats {
  readonly leaders: number
  readonly coalesced: number
  readonly inFlight: number
}

export interface TtlCacheOptions {
  readonly maxEntries?: number
  readonly ttlMs: number
  readonly now?: () => number
}

interface CacheEntry<V> {
  readonly value: V
  readonly expiresAt: number
}

export class TtlCache<V> {
  readonly #maxEntries: number
  readonly #ttlMs: number
  readonly #now: () => number
  readonly #entries = new Map<string, CacheEntry<V>>()
  #hits = 0
  #misses = 0
  #evictions = 0
  #invalidations = 0

  constructor(options: TtlCacheOptions) {
    if (!Number.isSafeInteger(options.ttlMs) || options.ttlMs < 0) {
      throw new Error('invalid_cache_ttl')
    }
    const maxEntries = options.maxEntries ?? 256
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error('invalid_cache_max_entries')
    }
    this.#ttlMs = options.ttlMs
    this.#maxEntries = maxEntries
    this.#now = options.now ?? Date.now
  }

  get(key: string): V | undefined {
    const entry = this.#entries.get(key)
    if (!entry) {
      this.#misses++
      return undefined
    }
    if (this.#now() >= entry.expiresAt) {
      this.#entries.delete(key)
      this.#misses++
      return undefined
    }
    // Refresh LRU order.
    this.#entries.delete(key)
    this.#entries.set(key, entry)
    this.#hits++
    return entry.value
  }

  has(key: string): boolean {
    const entry = this.#entries.get(key)
    if (!entry) return false
    if (this.#now() >= entry.expiresAt) {
      this.#entries.delete(key)
      return false
    }
    return true
  }

  set(key: string, value: V, customTtlMs?: number): void {
    const ttl = customTtlMs ?? this.#ttlMs
    if (ttl <= 0) {
      this.#entries.delete(key)
      return
    }
    if (this.#entries.has(key)) {
      this.#entries.delete(key)
    } else if (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next()
      if (!oldest.done) {
        this.#entries.delete(oldest.value)
        this.#evictions++
      }
    }
    this.#entries.set(key, { value, expiresAt: this.#now() + ttl })
  }

  invalidate(key: string): boolean {
    const deleted = this.#entries.delete(key)
    if (deleted) this.#invalidations++
    return deleted
  }

  invalidatePrefix(prefix: string): number {
    let removed = 0
    for (const key of [...this.#entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.#entries.delete(key)
        removed++
      }
    }
    this.#invalidations += removed
    return removed
  }

  clear(): void {
    if (this.#entries.size > 0) {
      this.#invalidations += this.#entries.size
      this.#entries.clear()
    }
  }

  getStats(): CacheStats {
    return {
      hits: this.#hits,
      misses: this.#misses,
      size: this.#entries.size,
      evictions: this.#evictions,
      invalidations: this.#invalidations,
    }
  }
}

interface Flight<T> {
  readonly promise: Promise<T>
  readonly controller?: AbortController
  waiters: number
}

/**
 * Coalesces concurrent async operations sharing the same key so only one
 * underlying HTTP call runs in flight while waiters share its settled result.
 */
export class Singleflight<T = unknown> {
  readonly #inFlight = new Map<string, Flight<T>>()
  #leaders = 0
  #coalesced = 0

  do<R extends T = T>(key: string, fn: (sharedSignal?: AbortSignal) => Promise<R>, signal?: AbortSignal): Promise<R> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    let flight = this.#inFlight.get(key) as Flight<R> | undefined
    if (flight) {
      this.#coalesced++
    } else {
      this.#leaders++
      // A leader without a cancellation signal always needs the result.
      const controller = signal ? new AbortController() : undefined
      const clear = () => {
        if (this.#inFlight.get(key) === flight) this.#inFlight.delete(key)
      }
      try {
        const promise = fn(controller?.signal).then(
          value => { clear(); return value },
          error => { clear(); throw error },
        )
        flight = { promise, controller, waiters: 0 }
        this.#inFlight.set(key, flight)
      } catch (error) {
        return Promise.reject(error)
      }
    }
    flight.waiters++
    if (!signal) return flight.promise
    const shared = flight
    return new Promise<R>((resolve, reject) => {
      const abort = () => {
        reject(signal.reason)
        if (--shared.waiters === 0 && this.#inFlight.get(key) === shared) {
          // A retry must not join an abandoned flight, even during abort dispatch.
          this.#inFlight.delete(key)
          shared.controller?.abort(signal.reason)
        }
      }
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
      shared.promise.then(
        value => { signal.removeEventListener('abort', abort); resolve(value) },
        error => { signal.removeEventListener('abort', abort); reject(error) },
      )
    })
  }

  has(key: string): boolean {
    return this.#inFlight.has(key)
  }

  getStats(): SingleflightStats {
    return {
      leaders: this.#leaders,
      coalesced: this.#coalesced,
      inFlight: this.#inFlight.size,
    }
  }
}
