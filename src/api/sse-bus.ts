/**
 * Delta SSE stream manager for /api/dsh-channel-octo/events.
 * Redacts all outbound payloads, sends monotonic event IDs, unref'd 25s heartbeats,
 * and cleans up closed sockets immediately with zero timer leaks.
 */
import type { SseEvent } from '../contracts/index.ts'
import { redactSecrets } from '../core/text/redact.ts'
import type { HttpRequestLike, HttpResponseLike } from './types.ts'

export const DEFAULT_HEARTBEAT_MS = 25_000

interface SseClient {
  readonly res: HttpResponseLike
  readonly cleanup: () => void
  readonly drain: () => void
  // undefined = writable, 0 = waiting for drain, positive = last missed version.
  skippedVersion?: number
}

function formatFrame(id: number, eventName: string, data: unknown): string {
  const safe = redactSecrets(data)
  return `id: ${id}\nevent: ${eventName}\ndata: ${JSON.stringify(safe)}\n\n`
}

export interface SseBusOptions {
  readonly heartbeatMs?: number
}

export class SseBus {
  private readonly clients = new Set<SseClient>()
  private readonly heartbeatMs: number
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private nextEventId = 1
  private closed = false

  constructor(options: SseBusOptions = {}) {
    const raw = options.heartbeatMs
    this.heartbeatMs = typeof raw === 'number' && Number.isFinite(raw) && raw > 0
      ? Math.floor(raw)
      : DEFAULT_HEARTBEAT_MS
  }

  get clientCount(): number {
    return this.clients.size
  }

  attach(req: HttpRequestLike, res: HttpResponseLike, version: number): () => void {
    if (this.closed || res.writableEnded || res.destroyed) {
      return () => {}
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })

    let detached = false
    const onClose = () => {
      if (detached) return
      detached = true
      req.off?.('close', onClose)
      res.off?.('close', onClose)
      res.off?.('error', onClose)
      res.off?.('drain', client.drain)
      this.clients.delete(client)
      if (this.clients.size === 0) {
        this.stopHeartbeat()
      }
    }

    const client: SseClient = {
      res,
      cleanup: onClose,
      drain: () => {
        const missed = client.skippedVersion
        client.skippedVersion = undefined
        if (detached || !missed) return
        const stale: SseEvent = {
          type: 'snapshot.stale', version: missed, reason: 'backpressure', ts: Date.now(),
        }
        this.safeWrite(client, formatFrame(this.nextEventId++, stale.type, stale))
      },
    }
    this.clients.add(client)
    this.ensureHeartbeat()

    req.once?.('close', onClose)
    res.once?.('close', onClose)
    res.once?.('error', onClose)

    const readyEvent: SseEvent = {
      type: 'ready',
      version: Number.isSafeInteger(version) && version >= 1 ? version : 1,
      ts: Date.now(),
    }
    this.safeWrite(client, formatFrame(this.nextEventId++, readyEvent.type, readyEvent))

    return () => {
      onClose()
      try {
        if (!res.writableEnded && !res.destroyed) {
          res.end()
        }
      } catch {
        // Ignore socket teardown errors.
      }
    }
  }

  publish(event: SseEvent): void {
    if (this.closed || this.clients.size === 0) return
    const frame = formatFrame(this.nextEventId++, event.type, event)
    for (const client of [...this.clients]) {
      this.safeWrite(client, frame, event.version)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.stopHeartbeat()
    for (const client of [...this.clients]) {
      client.cleanup()
      try {
        if (!client.res.writableEnded && !client.res.destroyed) {
          client.res.end()
        }
      } catch {
        // Ignore socket teardown errors.
      }
    }
    this.clients.clear()
  }

  private safeWrite(client: SseClient, chunk: string, version?: number): void {
    if (client.res.writableEnded || client.res.destroyed) {
      client.cleanup()
      return
    }
    if (client.skippedVersion !== undefined) {
      if (version !== undefined) client.skippedVersion = version
      return
    }
    try {
      // write(false) accepted this frame. Never buffer further deltas in JS.
      if (client.res.write(chunk) === false) {
        if (!client.res.once) {
          client.cleanup()
          client.res.end()
          return
        }
        client.skippedVersion = 0
        client.res.once('drain', client.drain)
      }
    } catch {
      client.cleanup()
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer !== null || this.closed) return
    this.heartbeatTimer = setInterval(() => {
      if (this.clients.size === 0) {
        this.stopHeartbeat()
        return
      }
      for (const client of [...this.clients]) {
        this.safeWrite(client, ': ping\n\n')
      }
    }, this.heartbeatMs)
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer === null) return
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }
}
