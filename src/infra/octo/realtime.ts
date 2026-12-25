/**
 * Resilient WuKong realtime connection loop with exponential backoff,
 * decoupled REST presence heartbeat, and automatic cache invalidation on reconnect.
 */
import { setTimeout as delay } from 'node:timers/promises'
import { OctoError } from './api-errors.ts'
import type { BotRegistration } from './octo-client.ts'
import { WukongConnection, type WukongMessage } from './wukong.ts'

export interface RealtimeApi {
  register(botUid: string, signal?: AbortSignal): Promise<BotRegistration>
  heartbeat?(signal?: AbortSignal): Promise<void>
  invalidateOnReconnect?(): void
}

export interface RealtimeConnectionLike {
  readonly connected: boolean
  connect(registration: BotRegistration): Promise<void>
  close(): Promise<void>
}

export interface ReceiveRealtimeOptions {
  readonly api: RealtimeApi
  readonly botUid: string
  readonly accept: (message: WukongMessage) => void
  readonly signal: AbortSignal
  readonly log: (event: string) => void
  readonly makeConnection?: (
    onMessage: (message: WukongMessage) => void,
    onDisconnect: (error?: Error) => void,
  ) => RealtimeConnectionLike
  readonly pause?: (ms: number, value?: undefined, options?: { signal?: AbortSignal }) => Promise<void>
  readonly connection?: (online: boolean) => void
  readonly onReconnect?: () => void
}

function codeOf(error: unknown): string {
  if (error instanceof OctoError) return error.code
  const msg = error instanceof Error ? error.message : ''
  return /^IM_[A-Z0-9_]+$/.test(msg) ? msg : 'connection_failed'
}

export async function receiveRealtime(options: ReceiveRealtimeOptions): Promise<void> {
  const {
    api,
    botUid,
    accept,
    signal,
    log,
    makeConnection,
    pause = delay,
    connection = () => {},
    onReconnect,
  } = options

  let failures = 0
  let everConnected = false

  while (!signal.aborted) {
    let ended!: (error?: Error) => void
    const disconnected = new Promise<Error | undefined>((resolve) => {
      ended = resolve
    })
    connection(false)
    const end = (error?: Error) => {
      connection(false)
      ended(error)
    }
    const conn: RealtimeConnectionLike = makeConnection
      ? makeConnection(accept, end)
      : new WukongConnection(accept, end)
    const heartbeatStop = new AbortController()
    const heartbeatSignal = AbortSignal.any([signal, heartbeatStop.signal])
    let heartbeat: Promise<void> | undefined
    const stop = () => {
      heartbeatStop.abort()
      end()
      void conn.close()
    }
    signal.addEventListener('abort', stop, { once: true })
    let backoff = 0
    try {
      const registration = await api.register(botUid, signal)
      signal.throwIfAborted()
      await conn.connect(registration)
      signal.throwIfAborted()
      if (everConnected) {
        api.invalidateOnReconnect?.()
        onReconnect?.()
      }
      everConnected = true
      connection(true)
      const connectedAt = Date.now()
      log('octo_ws_connected')
      if (typeof api.heartbeat === 'function') {
        heartbeat = (async () => {
          while (!heartbeatSignal.aborted) {
            if (!conn.connected) break
            try {
              await api.heartbeat!(heartbeatSignal)
            } catch {
              if (!heartbeatSignal.aborted) log('octo_heartbeat_unavailable')
            }
            try {
              await delay(30_000, undefined, { signal: heartbeatSignal })
            } catch {
              break
            }
          }
        })()
      }
      const error = await disconnected
      if (signal.aborted) break
      if (Date.now() - connectedAt >= 30_000) failures = 0
      throw error ?? new Error('IM_DISCONNECTED')
    } catch (error) {
      if (signal.aborted) break
      const retryable = error && typeof error === 'object' && 'retryable' in error
        ? (error as { retryable?: boolean }).retryable
        : undefined
      if (
        retryable === false
        || (error instanceof OctoError && (
          error.status === 401
          || error.status === 403
          || error.code === 'invalid_bot_registration'
          || error.code === 'invalid_ws_url'
        ))
      ) {
        throw new OctoError(`ws_${codeOf(error)}`)
      }
      failures++
      const retryAfterMs = error && typeof error === 'object' && 'retryAfterMs' in error
        ? Number((error as { retryAfterMs?: number }).retryAfterMs) || 0
        : 0
      backoff = Math.max(retryAfterMs, Math.min(30_000, 1000 * 2 ** Math.min(failures - 1, 5)))
      log(`octo_ws_retry_${codeOf(error)}`)
    } finally {
      connection(false)
      heartbeatStop.abort()
      await heartbeat
      signal.removeEventListener('abort', stop)
      await conn.close()
    }
    if (!signal.aborted) {
      await pause(backoff, undefined, { signal })
    }
  }
}
