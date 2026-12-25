/**
 * Native DSH session existence check.
 * A live agent/session or durable persistence metadata is authoritative.
 * Read failures are never treated as deletion; no event log or body is inspected.
 */
import type { DshRuntimeServices } from '../../contracts/index.ts'

interface SessionPersistenceLike {
  stat?: (sessionId: string, opts?: { signal?: AbortSignal }) => Promise<unknown>
}

interface SessionsWithGet {
  get?: (id: string) => unknown
}

export interface SessionExistsOptions {
  readonly removed?: boolean
}

export async function sessionExists(
  ctx: Partial<DshRuntimeServices> | undefined,
  sessionId: string,
  signal?: AbortSignal,
  options: SessionExistsOptions = {},
): Promise<boolean | undefined> {
  signal?.throwIfAborted()
  const removed = options.removed === true
  const sessions = ctx?.sessions as SessionsWithGet | undefined
  const live = (): unknown =>
    removed ? sessions?.get?.(sessionId) : ctx?.agents?.get?.(sessionId)

  if (live()) return true

  const persistence = ctx?.get?.('sessionPersistence') as SessionPersistenceLike | undefined
  if (typeof persistence?.stat !== 'function') return undefined

  const stored = await persistence.stat(sessionId, { signal })
  signal?.throwIfAborted()
  return Boolean(stored) || Boolean(live())
}
