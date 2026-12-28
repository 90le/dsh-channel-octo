/**
 * Typed HTTP client for /api/dsh-channel-octo/* v3 endpoints.
 * Portable: uses only standard Fetch / AbortController APIs (zero Node built-ins).
 */
import type {
  AccountCreateInput,
  AccountOptionsResponse,
  AccountRulesUpdate,
  AccountSummary,
  AccountUpdateInput,
  ChannelListResponse,
  DoctorReport,
  EcoCliStatus,
  EcoUpdateCheck,
  OverridesResponse,
  OverviewResponse,
  ProactivePushRequest,
  ProactivePushResult,
  ProactiveRoute,
  ProactiveRoutesResponse,
  ReviewListResponse,
  SaveOverrideInput,
  ServerEndpointInput,
  TelemetrySnapshot,
  UpgradeCheckResponse,
  WorkspaceInstructionsResponse,
} from '../../contracts/index.ts'

export const API_BASE = '/api/dsh-channel-octo'
export const CLIENT_HEADER = 'X-DSH-Octo-Client'

export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message?: string) {
    super(message ?? code)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export interface VerifyTokenResult {
  readonly ok?: boolean
  readonly botUid?: string
  readonly spaceId?: string | null
  readonly botKind?: 'user' | 'app'
  readonly label?: string
  readonly ownerUid?: string
  readonly error?: string
}

export type FetchOverviewResult =
  | { readonly notModified: true; readonly etag: string }
  | { readonly notModified: false; readonly etag: string; readonly data: OverviewResponse }

export interface RequestOptions {
  readonly method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly body?: unknown
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly headers?: Record<string, string>
}

export type FetchLike = typeof fetch

export interface ApiClientConfig {
  readonly basePath?: string
  readonly fetchImpl?: FetchLike
  readonly defaultTimeoutMs?: number
}

function combineSignals(caller: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const onCallerAbort = () => controller.abort(caller?.reason)
  if (caller) {
    if (caller.aborted) {
      controller.abort(caller.reason)
      return { signal: controller.signal, cleanup: () => {} }
    }
    caller.addEventListener('abort', onCallerAbort, { once: true })
  }
  if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => {
      controller.abort(new DOMException('Request timed out', 'TimeoutError'))
    }, timeoutMs)
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer)
      if (caller) caller.removeEventListener('abort', onCallerAbort)
    },
  }
}

export function createApiClient(config: ApiClientConfig = {}) {
  const basePath = (config.basePath ?? API_BASE).replace(/\/+$/, '')
  const fetchFn: FetchLike = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  const defaultTimeoutMs = config.defaultTimeoutMs ?? 15_000

  function buildHeaders(hasBody: boolean, extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      [CLIENT_HEADER]: '1',
      ...extra,
    }
    if (hasBody && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json'
    }
    return headers
  }

  async function requestRaw(path: string, opts: RequestOptions = {}): Promise<Response> {
    const hasBody = opts.body !== undefined
    const { signal, cleanup } = combineSignals(opts.signal, opts.timeoutMs ?? defaultTimeoutMs)
    try {
      const init: RequestInit = {
        method: opts.method ?? 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: buildHeaders(hasBody, opts.headers),
        signal,
      }
      if (hasBody) {
        init.body = JSON.stringify(opts.body)
      }
      return await fetchFn(`${basePath}${path}`, init)
    } finally {
      cleanup()
    }
  }

  async function parseError(res: Response): Promise<ApiError> {
    const body = await res.json().catch(() => null) as { error?: unknown } | null
    const rawCode = typeof body?.error === 'string' && body.error
      ? body.error
      : res.status === 401
        ? 'authentication_required'
        : res.status === 403
          ? 'forbidden'
          : `http_${res.status}`
    return new ApiError(res.status, rawCode)
  }

  async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const res = await requestRaw(path, opts)
    if (!res.ok) throw await parseError(res)
    return (await res.json()) as T
  }

  const enc = encodeURIComponent

  return {
    basePath,

    async fetchOverview(opts?: { etag?: string; signal?: AbortSignal }): Promise<FetchOverviewResult> {
      const headers: Record<string, string> = {}
      if (opts?.etag) headers['If-None-Match'] = opts.etag
      const res = await requestRaw('', { method: 'GET', headers, signal: opts?.signal, timeoutMs: 10_000 })
      const etag = res.headers.get('etag') ?? opts?.etag ?? ''
      if (res.status === 304) return { notModified: true, etag }
      if (!res.ok) throw await parseError(res)
      const data = (await res.json()) as OverviewResponse
      return { notModified: false, etag, data }
    },

    fetchAccountOptions(signal?: AbortSignal): Promise<AccountOptionsResponse> {
      return request<AccountOptionsResponse>('/account-options', { signal })
    },

    verifyToken(token: string, accountId?: string, signal?: AbortSignal): Promise<VerifyTokenResult> {
      return request<VerifyTokenResult>('/accounts/verify', {
        method: 'POST',
        body: accountId ? { token, accountId } : { token },
        signal,
        timeoutMs: 20_000,
      })
    },

    createAccount(input: AccountCreateInput, signal?: AbortSignal): Promise<{ account?: AccountSummary; accountRevision?: string } & Partial<OverviewResponse>> {
      return request('/accounts', { method: 'POST', body: input, signal, timeoutMs: 25_000 })
    },

    updateAccount(accountId: string, input: AccountUpdateInput, signal?: AbortSignal): Promise<{ account?: AccountSummary; accountRevision?: string } & Partial<OverviewResponse>> {
      return request(`/accounts/${enc(accountId)}`, { method: 'PUT', body: input, signal, timeoutMs: 25_000 })
    },

    setAccountEnabled(accountId: string, enabled: boolean, revision: string, signal?: AbortSignal): Promise<unknown> {
      return request(`/accounts/${enc(accountId)}/state`, { method: 'PUT', body: { enabled, revision }, signal })
    },

    reconnectAccount(accountId: string, revision: string, signal?: AbortSignal): Promise<unknown> {
      return request(`/accounts/${enc(accountId)}/reconnect`, { method: 'POST', body: { revision }, signal, timeoutMs: 25_000 })
    },

    removeAccount(accountId: string, revision: string, signal?: AbortSignal): Promise<unknown> {
      return request(`/accounts/${enc(accountId)}/remove`, { method: 'POST', body: { revision }, signal })
    },

    saveAccountRules(accountId: string, input: AccountRulesUpdate, signal?: AbortSignal): Promise<unknown> {
      return request(`/accounts/${enc(accountId)}/settings`, { method: 'PUT', body: input, signal })
    },

    updateBotCommands(accountId: string, action: 'publish' | 'clear', revision: string, signal?: AbortSignal): Promise<unknown> {
      return request(`/accounts/${enc(accountId)}/commands`, { method: 'POST', body: { action, revision }, signal, timeoutMs: 25_000 })
    },

    fetchWorkspaceInstructions(accountId: string, signal?: AbortSignal): Promise<WorkspaceInstructionsResponse> {
      return request<WorkspaceInstructionsResponse>(`/accounts/${enc(accountId)}/instructions`, { signal })
    },

    saveWorkspaceInstruction(
      accountId: string,
      file: 'AGENTS.md' | 'SOUL.md',
      input: { text: string; version: string },
      signal?: AbortSignal,
    ): Promise<{ version: string; bytes: number; exists: boolean }> {
      return request(`/accounts/${enc(accountId)}/instructions/${enc(file)}`, { method: 'PUT', body: input, signal })
    },

    fetchChannels(accountId: string, refresh = false, signal?: AbortSignal): Promise<ChannelListResponse> {
      return request<ChannelListResponse>(`/accounts/${enc(accountId)}/channels${refresh ? '?refresh=1' : ''}`, { signal, timeoutMs: 20_000 })
    },

    fetchOverrides(accountId: string, signal?: AbortSignal): Promise<OverridesResponse> {
      return request<OverridesResponse>(`/accounts/${enc(accountId)}/overrides`, { signal })
    },

    saveOverride(accountId: string, input: SaveOverrideInput, signal?: AbortSignal): Promise<OverridesResponse> {
      return request<OverridesResponse>(`/accounts/${enc(accountId)}/overrides`, { method: 'PUT', body: input, signal })
    },

    fetchProactiveRoutes(accountId: string, signal?: AbortSignal): Promise<ProactiveRoutesResponse> {
      return request<ProactiveRoutesResponse>(`/accounts/${enc(accountId)}/proactive-routes`, { signal })
    },

    saveProactiveRoute(accountId: string, route: ProactiveRoute, signal?: AbortSignal): Promise<ProactiveRoutesResponse> {
      return request<ProactiveRoutesResponse>(`/accounts/${enc(accountId)}/proactive-routes`, { method: 'PUT', body: route, signal })
    },

    sendProactivePush(accountId: string, input: ProactivePushRequest, signal?: AbortSignal): Promise<ProactivePushResult> {
      return request<ProactivePushResult>(`/accounts/${enc(accountId)}/proactive-push`, { method: 'POST', body: input, signal, timeoutMs: 20_000 })
    },

    fetchEcoCliStatus(refresh = false, signal?: AbortSignal): Promise<EcoCliStatus> {
      return request<EcoCliStatus>(`/eco/cli-status${refresh ? '?refresh=1' : ''}`, { signal })
    },

    checkEcoCliUpdate(signal?: AbortSignal): Promise<EcoUpdateCheck> {
      return request<EcoUpdateCheck>('/eco/check-update', { signal, timeoutMs: 20_000 })
    },

    installEcoCli(signal?: AbortSignal): Promise<EcoCliStatus> {
      return request<EcoCliStatus>('/eco/install', { method: 'POST', body: {}, signal, timeoutMs: 120_000 })
    },

    applyEcoToWorkspaces(accountIds: string[], signal?: AbortSignal): Promise<{ results?: Array<{ accountId: string; ok: boolean; error?: string }> }> {
      return request('/eco/apply-workspace', { method: 'POST', body: { accountIds }, signal })
    },

    fetchTelemetry(accountId: string, signal?: AbortSignal): Promise<TelemetrySnapshot> {
      return request<TelemetrySnapshot>(`/accounts/${enc(accountId)}/telemetry`, { signal })
    },

    runDoctor(accountId: string, signal?: AbortSignal): Promise<DoctorReport> {
      return request<DoctorReport>(`/accounts/${enc(accountId)}/doctor`, { method: 'POST', body: {}, signal, timeoutMs: 25_000 })
    },

    fetchReviews(accountId: string, signal?: AbortSignal, beforeSeq?: number): Promise<ReviewListResponse> {
      const query = beforeSeq === undefined ? '' : `?beforeSeq=${enc(String(beforeSeq))}`
      return request<ReviewListResponse>(`/accounts/${enc(accountId)}/reviews${query}`, { signal })
    },

    disposeReview(accountId: string, seq: number, action: 'archive' | 'dismiss' | 'requeue', signal?: AbortSignal): Promise<unknown> {
      return request(`/accounts/${enc(accountId)}/reviews/${enc(String(seq))}`, { method: 'POST', body: { action }, signal })
    },

    exportConfig(signal?: AbortSignal): Promise<unknown> {
      return request('/config/export', { signal })
    },

    importConfig(payload: unknown, signal?: AbortSignal): Promise<unknown> {
      return request('/config/import', { method: 'POST', body: payload, signal })
    },

    runUpgradeCheck(opts?: { accountId?: string; backup?: boolean; signal?: AbortSignal }): Promise<UpgradeCheckResponse> {
      return request<UpgradeCheckResponse>('/upgrade-check', {
        method: 'POST',
        body: { accountId: opts?.accountId, backup: opts?.backup === true },
        signal: opts?.signal,
        timeoutMs: 30_000,
      })
    },

    saveServerEndpoint(input: ServerEndpointInput, signal?: AbortSignal): Promise<unknown> {
      return request('/server', { method: 'PUT', body: input, signal })
    },
  }
}

export type ApiClient = ReturnType<typeof createApiClient>
