/**
 * Public entry barrel for the v3 HTTP + Delta SSE API gateway.
 */
import type { DshRuntimeServices, HostPeer } from '../contracts/index.ts'
import { API_BASE, createGatewayHandler, createStudioAssetLoader, DEFAULT_BODY_LIMIT, LARGE_BODY_LIMIT } from './router.ts'
import { SseBus, DEFAULT_HEARTBEAT_MS } from './sse-bus.ts'
import type {
  HttpRequestLike,
  HttpResponseLike,
  OctoAppController,
  RegisterWebOptions,
} from './types.ts'

export {
  API_BASE,
  DEFAULT_BODY_LIMIT,
  LARGE_BODY_LIMIT,
  DEFAULT_HEARTBEAT_MS,
  SseBus,
  createGatewayHandler,
  createStudioAssetLoader,
}
export type * from './types.ts'

/**
 * Registers /api/dsh-channel-octo/* on DSH webServer (>= 0.3.0 / 0.4.x+).
 * Subscribes to connection + connection.authentication via ctx.inject,
 * wires Delta SSE event streaming from app.subscribeEvents, and disposes cleanly.
 */
export function registerWeb(
  ctx: DshRuntimeServices,
  app: OctoAppController,
  options: RegisterWebOptions = {},
): () => void {
  if (!ctx.webServer || typeof ctx.webServer.register !== 'function') {
    throw new Error('web_server_unavailable')
  }

  const basePath = (options.basePath ?? API_BASE).replace(/\/+$/, '')
  let gateCtx: DshRuntimeServices | undefined

  const gateScope = typeof ctx.inject === 'function'
    ? ctx.inject(['connection', 'connection.authentication'], (loginCtx) => {
        gateCtx = loginCtx
        return () => {
          if (gateCtx === loginCtx) gateCtx = undefined
        }
      })
    : undefined

  const sseBus = new SseBus({ heartbeatMs: options.heartbeatMs })
  const unsubscribeEvents = typeof app.subscribeEvents === 'function'
    ? app.subscribeEvents((event) => {
        sseBus.publish(event)
      }, () => sseBus.clientCount > 0)
    : undefined

  const handler = createGatewayHandler(
    ctx,
    () => gateCtx,
    app,
    sseBus,
    {
      basePath,
      assetLoader: options.assetLoader,
      clientDir: options.clientDir,
    },
  )

  const disposeRoute = ctx.webServer.register({
    kind: 'prefix',
    path: basePath,
    handler: (req: unknown, res: unknown, peer?: HostPeer) =>
      handler(req as HttpRequestLike, res as HttpResponseLike, peer),
  })

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    try {
      disposeRoute?.()
    } finally {
      try {
        unsubscribeEvents?.()
      } catch {
        // Ignore listener cleanup errors.
      }
      sseBus.close()
      gateCtx = undefined
      try {
        Promise.resolve(gateScope?.dispose?.()).catch(() => {})
      } catch {
        // Ignore Cordis scope teardown errors.
      }
    }
  }
}
