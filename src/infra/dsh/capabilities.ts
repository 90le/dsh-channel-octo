/**
 * Forward-compatible DSH Host capability detection, preset resolution,
 * and HTTP authentication gate (>= 0.3.0, including 0.4.x+).
 * Zero 0.2.x compatibility hacks; zero octo-text preset references.
 */
import type { DshRuntimeServices, HostCapabilities, HostPeer } from '../../contracts/index.ts'

export type AuthRejection = 401 | 403 | 503 | number | undefined

interface RawServiceLike {
  [key: string]: unknown
}

export interface AuthRequestLike {
  readonly headers?: Record<string, string | string[] | undefined>
  readonly method?: string
  readonly url?: string
  readonly socket?: { readonly encrypted?: boolean }
}

interface ConnectionAdmissionResult {
  readonly rejection?: number | null
  readonly peer?: HostPeer
}

interface ConnectionServiceLike {
  admit?: (req: {
    headers: Record<string, string | string[] | undefined>
    method: string
    url: string
    transport: 'http'
    socket: unknown
  }) => ConnectionAdmissionResult | null | undefined
}

function getService(ctx: Partial<DshRuntimeServices> | undefined, name: string): RawServiceLike | undefined {
  if (!ctx || typeof ctx.get !== 'function') return undefined
  const value = ctx.get(name)
  return value && typeof value === 'object' ? (value as RawServiceLike) : undefined
}

/**
 * Runtime feature detection for optional and evolving DSH host services.
 * Never inspects host version strings.
 */
export function probeHostCapabilities(ctx: Partial<DshRuntimeServices> | undefined): HostCapabilities {
  const webServer = (ctx?.webServer ?? getService(ctx, 'webServer')) as RawServiceLike | undefined
  const connection = getService(ctx, 'connection')
  const permissionPresets = getService(ctx, 'permissionPresets')
  const userQuestions = getService(ctx, 'userQuestions')
  const compaction = getService(ctx, 'compaction')
  const stt = getService(ctx, 'speechToText') ?? getService(ctx, 'speech')
  const credentials = getService(ctx, 'credentials')
  const workspaceRegistry = getService(ctx, 'workspaceRegistry')
  const subagents = getService(ctx, 'subagents')
  const jobs = getService(ctx, 'jobs')
  const llm = getService(ctx, 'llm')
  const progressUpdates = getService(ctx, 'progressUpdates') ?? getService(ctx, 'progress')

  return Object.freeze({
    webServer: typeof webServer?.['register'] === 'function',
    connectionAdmit: typeof connection?.['admit'] === 'function',
    permissionPresets: typeof permissionPresets?.['set'] === 'function',
    userQuestions:
      typeof userQuestions?.['answer'] === 'function' ||
      typeof userQuestions?.['attachWait'] === 'function',
    compaction:
      typeof compaction?.['compactManual'] === 'function' ||
      typeof compaction?.['compactIfNeeded'] === 'function',
    speechToText:
      typeof stt?.['transcribe'] === 'function' ||
      typeof stt?.['recognize'] === 'function',
    credentials:
      typeof credentials?.['resolve'] === 'function' &&
      typeof credentials?.['set'] === 'function',
    workspaceRegistry: typeof workspaceRegistry?.['list'] === 'function',
    subagents:
      typeof subagents?.['waitForTreeWork'] === 'function' ||
      typeof subagents?.['waitForChildren'] === 'function',
    jobs: typeof jobs?.['list'] === 'function',
    llm:
      typeof llm?.['listModels'] === 'function' ||
      typeof llm?.['listProviders'] === 'function' ||
      typeof llm?.['resolveModelInfo'] === 'function',
    progressUpdates: progressUpdates !== undefined,
  })
}

const LEGACY_PRESET_NAME = 'octo-text'

/**
 * Resolve the native DSH agent preset to mount.
 * Never returns the removed legacy 'octo-text' preset; defaults to
 * ctx.agentPresets.defaultId or 'standard'.
 */
export function resolveAgentPreset(
  ctx: Partial<DshRuntimeServices> | undefined,
  requestedPreset?: string | null,
): string {
  const normalized = typeof requestedPreset === 'string' ? requestedPreset.trim() : ''
  if (normalized && normalized !== LEGACY_PRESET_NAME) return normalized
  const rawDefault = ctx?.agentPresets?.defaultId
  const hostDefault = typeof rawDefault === 'string' ? rawDefault.trim() : ''
  if (hostDefault && hostDefault !== LEGACY_PRESET_NAME) return hostDefault
  return 'standard'
}

/**
 * Authenticate an HTTP management request against DSH >= 0.3.0 (0.3.x / 0.4.x+).
 * Uses connection.admit(request) with owner-principal check, falling back to
 * the host-authorized owner peer. Fails closed with 503 if neither is available.
 * Never uses removed 0.2.x connection.requestRejection().
 */
export function checkHostAuth(
  ctx: Partial<DshRuntimeServices> | undefined,
  gateCtx: Partial<DshRuntimeServices> | undefined,
  req: AuthRequestLike,
  peer?: HostPeer,
): AuthRejection {
  const sourceCtx = gateCtx ?? ctx
  const connection = getService(sourceCtx, 'connection') as ConnectionServiceLike | undefined

  if (typeof connection?.admit === 'function') {
    const protocol =
      ctx?.webServer?.protocol ??
      (req.socket?.encrypted ? 'https:' : 'http:')
    const hostHeader = req.headers?.['host']
    const host = typeof hostHeader === 'string' && hostHeader ? hostHeader : 'localhost'
    let url: string
    try {
      url = new URL(req.url ?? '/', `${protocol}//${host}`).href
    } catch {
      return 403
    }

    let admission: ConnectionAdmissionResult | null | undefined
    try {
      admission = connection.admit({
        headers: req.headers ?? {},
        method: req.method ?? 'GET',
        url,
        transport: 'http',
        socket: req.socket,
      })
    } catch {
      // Un-injected Cordis context missing connection.authentication:
      // fall through to the host-provided peer instead of returning 500.
      admission = null
    }

    if (admission !== null) {
      if (!admission || typeof admission !== 'object') return 503
      if ('rejection' in admission) {
        return typeof admission.rejection === 'number' ? admission.rejection : 401
      }
      if (admission.peer?.signal?.aborted) return 401
      if (admission.peer?.principal?.kind && admission.peer.principal.kind !== 'owner') {
        return 403
      }
      return undefined
    }
  }

  if (peer && typeof peer === 'object' && peer.principal) {
    if (peer.signal?.aborted) return 401
    return peer.principal.kind === 'owner' ? undefined : 403
  }

  return 503
}
