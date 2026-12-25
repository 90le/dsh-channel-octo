/**
 * Explicit typed LRU prepared-statement cache wrapper for Node 24 node:sqlite.
 * NEVER monkey-patches db.prepare.
 */
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'

export const DEFAULT_STATEMENT_CACHE_SIZE = 128

export class StatementRegistry {
  readonly #db: DatabaseSync
  readonly #maxSize: number
  readonly #cache = new Map<string, StatementSync>()
  #hits = 0
  #misses = 0

  constructor(db: DatabaseSync, maxSize = DEFAULT_STATEMENT_CACHE_SIZE) {
    this.#db = db
    this.#maxSize = Number.isSafeInteger(maxSize) && maxSize > 0 ? maxSize : DEFAULT_STATEMENT_CACHE_SIZE
  }

  get(sql: string): StatementSync {
    const cached = this.#cache.get(sql)
    if (cached) {
      this.#hits += 1
      // Refresh LRU position.
      this.#cache.delete(sql)
      this.#cache.set(sql, cached)
      return cached
    }
    this.#misses += 1
    const stmt = this.#db.prepare(sql)
    if (this.#cache.size >= this.#maxSize) {
      const oldest = this.#cache.keys().next().value
      if (oldest !== undefined) this.#cache.delete(oldest)
    }
    this.#cache.set(sql, stmt)
    return stmt
  }

  run(sql: string, ...params: readonly SQLInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint } {
    return this.get(sql).run(...params)
  }

  getRow<T = Record<string, unknown>>(sql: string, ...params: readonly SQLInputValue[]): T | undefined {
    return this.get(sql).get(...params) as T | undefined
  }

  allRows<T = Record<string, unknown>>(sql: string, ...params: readonly SQLInputValue[]): T[] {
    return this.get(sql).all(...params) as T[]
  }

  has(sql: string): boolean {
    return this.#cache.has(sql)
  }

  get size(): number {
    return this.#cache.size
  }

  get hits(): number {
    return this.#hits
  }

  get misses(): number {
    return this.#misses
  }

  clear(): void {
    this.#cache.clear()
  }
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Preserve original error if rollback fails (e.g. closed DB).
    }
    throw error
  }
}

export function configureWalPragmas(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;
    PRAGMA busy_timeout = 2000;
  `)
}
