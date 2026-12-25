/**
 * Octo API error classification with WeakMap-branded official error evidence.
 *
 * Strictly distinguishes HTTP 403 with a non-official/HTML body (e.g., WAF block page)
 * from an official JSON business 403 (err.server.bot_api.*, err.shared.*).
 * Official JSON 403s NEVER trigger WAF fallback. Tokens are never included in errors.
 */
import type { ApiErrorCategory } from '../../contracts/index.ts'
import { isPlainObject } from './primitives.ts'

export type ExtendedApiErrorCode =
  | ApiErrorCategory
  | 'api_server_error'
  | 'api_request_failed'
  | 'api_search_not_found'
  | 'api_search_depth_exceeded'

interface OfficialEntry {
  readonly status: number
  readonly apiCode: ExtendedApiErrorCode
}

interface ClassifiedEvidence {
  readonly status: number
  readonly apiCode: ExtendedApiErrorCode
  readonly officialCode: string | undefined
}

const OFFICIAL_CODES = new Map<string, OfficialEntry>()

function registerCodes(
  prefix: string,
  status: number,
  apiCode: ExtendedApiErrorCode,
  names: string,
): void {
  for (const name of names.split(' ')) {
    OFFICIAL_CODES.set(prefix + name, { status, apiCode })
  }
}

// Local source contract: octo-server f984d40549f66d56b1e90a048d28315eb12c92df.
// Exact code/status pairs only — never prefix or prose matching.
registerCodes('err.shared.', 401, 'api_authentication_failed', 'auth.required auth.token_missing auth.token_invalid auth.token_expired')
registerCodes('err.shared.', 403, 'api_permission_denied', 'auth.forbidden')
registerCodes('err.shared.', 400, 'api_invalid_request', 'param.invalid')
registerCodes('err.shared.', 404, 'api_not_found', 'not_found')
registerCodes('err.shared.', 429, 'api_rate_limited', 'rate.limited')
registerCodes('err.shared.', 500, 'api_server_error', 'internal')

registerCodes('err.server.bot_api.', 400, 'api_invalid_request', 'request_invalid limit_exceeded content_too_large file_too_large member_not_human thread_channel_not_accepted obo_reserved_field card_invalid')
registerCodes('err.server.bot_api.', 413, 'api_invalid_request', 'payload_too_large')
registerCodes('err.server.bot_api.', 400, 'api_unsupported', 'file_type_unsupported obo_mode_unsupported card_edit_forbidden')
registerCodes('err.server.bot_api.', 400, 'api_disabled', 'card_disabled')
registerCodes('err.server.bot_api.', 400, 'api_unavailable', 'bot_not_provisioned')
registerCodes('err.server.bot_api.', 400, 'api_permission_denied', 'card_obo_forbidden')
registerCodes('err.server.bot_api.', 401, 'api_authentication_failed', 'auth_failed')
registerCodes('err.server.bot_api.', 403, 'api_permission_denied', 'not_group_member group_disbanded not_group_admin cannot_remove_privileged not_space_member app_bot_dm_only not_friend conversation_not_started message_edit_forbidden obo_not_authorized card_revision_clear_forbidden')
registerCodes('err.server.bot_api.', 403, 'api_unsupported', 'app_bot_unsupported')
registerCodes('err.server.bot_api.', 403, 'api_unavailable', 'bot_unavailable')
registerCodes('err.server.bot_api.', 404, 'api_not_found', 'group_not_found message_not_found user_not_found bot_not_registered obo_grant_not_found obo_scope_not_found obo_channel_not_found')
registerCodes('err.server.bot_api.', 409, 'api_conflict', 'obo_grant_exists obo_scope_exists message_not_delivered card_seq_conflict')
registerCodes('err.server.bot_api.', 500, 'api_server_error', 'query_failed store_failed send_failed upload_failed im_token_failed auth_check_failed obo_internal')
registerCodes('err.server.bot_api.', 502, 'api_unavailable', 'upstream_failed')

registerCodes('err.server.messages_search.', 400, 'api_invalid_request', 'validation_failed')
registerCodes('err.server.messages_search.', 400, 'api_search_depth_exceeded', 'depth_exceeded')
registerCodes('err.server.messages_search.', 404, 'api_search_not_found', 'not_found')
registerCodes('err.server.messages_search.', 429, 'api_rate_limited', 'rate_limited')
registerCodes('err.server.messages_search.', 500, 'api_server_error', 'internal')
registerCodes('err.server.messages_search.', 503, 'api_unavailable', 'upstream_unavailable')
registerCodes('err.server.messages_search.', 503, 'api_disabled', 'disabled')

registerCodes('err.server.ai_team.', 403, 'api_permission_denied', 'container_protected')

registerCodes('err.server.thread.', 400, 'api_invalid_request', 'group_no_invalid short_id_invalid request_invalid name_invalid source_message_invalid status_invalid creator_cannot_leave group_md_content_empty group_md_content_too_large setting_invalid')
registerCodes('err.server.thread.', 403, 'api_permission_denied', 'not_group_member group_disbanded permission_denied')
registerCodes('err.server.thread.', 404, 'api_not_found', 'not_found group_md_not_found')
registerCodes('err.server.thread.', 410, 'api_not_found', 'deleted')
registerCodes('err.server.thread.', 409, 'api_conflict', 'not_active status_changed')
registerCodes('err.server.thread.', 500, 'api_server_error', 'store_failed')

const STATUS_CODES = new Map<number, ExtendedApiErrorCode>([
  [400, 'api_invalid_request'],
  [401, 'api_authentication_failed'],
  [403, 'api_permission_denied'],
  [404, 'api_not_found'],
  [405, 'api_method_not_allowed'],
  [409, 'api_conflict'],
  [413, 'api_invalid_request'],
  [429, 'api_rate_limited'],
])

function statusToCode(status: unknown): ExtendedApiErrorCode {
  if (typeof status === 'number') {
    const mapped = STATUS_CODES.get(status)
    if (mapped) return mapped
    if (Number.isInteger(status) && status >= 500 && status <= 599) return 'api_server_error'
  }
  return 'api_request_failed'
}

/**
 * WeakMap branding prevents caller-mutated Error fields from spoofing official
 * JSON error classification or bypassing WAF/business-403 boundaries.
 */
const CLASSIFIED = new WeakMap<object, ClassifiedEvidence>()

export class OctoError extends Error {
  readonly code: string
  readonly status: number
  readonly retryAfterMs: number
  apiCode: ExtendedApiErrorCode | undefined
  officialCode: string | undefined
  semanticStatus: number | undefined

  constructor(code: string, status = 0, retryAfterMs = 0) {
    super(code)
    this.name = 'OctoError'
    this.code = code
    this.status = status
    this.retryAfterMs = retryAfterMs
  }
}

export function apiErrorCode(error: unknown): ExtendedApiErrorCode {
  if (error && typeof error === 'object') {
    const branded = CLASSIFIED.get(error)
    if (branded) return branded.apiCode
    if ('status' in error) return statusToCode((error as { status?: unknown }).status)
  }
  return 'api_request_failed'
}

export function officialApiErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object') {
    return CLASSIFIED.get(error)?.officialCode
  }
  return undefined
}

/**
 * Returns true ONLY for non-official / HTML HTTP 403 responses (e.g., WAF blocks).
 * Official JSON `err.server.*` / `err.shared.*` 403s ALWAYS return false and fail closed.
 */
export function isWafBlocked(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const entry = CLASSIFIED.get(error)
  if (entry) {
    return entry.status === 403 && !entry.officialCode
  }
  return error instanceof OctoError && error.status === 403
}

/**
 * Explicitly brand an OctoError in tests or transport adapters (internal use).
 */
export function brandOctoError(
  error: OctoError,
  evidence: { readonly status: number; readonly apiCode: ExtendedApiErrorCode; readonly officialCode?: string },
): OctoError {
  CLASSIFIED.set(error, {
    status: evidence.status,
    apiCode: evidence.apiCode,
    officialCode: evidence.officialCode,
  })
  return error
}

const MAX_ERROR_BYTES = 16 * 1024
const ERROR_READ_MS = 1_000

function cancelStream(stream: { cancel?: () => unknown } | null | undefined): void {
  try {
    void Promise.resolve(stream?.cancel?.()).catch(() => {})
  } catch {
    // Discard stream teardown errors.
  }
}

async function readErrorBody(response: Response, signal?: AbortSignal): Promise<unknown> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    if (!response.body || signal?.aborted) return null
    const length = response.headers.get('content-length')
    if (length !== null && Number(length) > MAX_ERROR_BYTES) return null
    reader = response.body.getReader()
    const stopped = new Promise<null>((resolve) => {
      onAbort = () => resolve(null)
      timer = setTimeout(onAbort, ERROR_READ_MS)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const deadline = Date.now() + ERROR_READ_MS
    let total = 0
    let chunks = 0
    let content = ''
    for (;;) {
      if (++chunks > MAX_ERROR_BYTES + 1 || signal?.aborted || Date.now() >= deadline) return null
      const chunk = await Promise.race([reader.read(), stopped])
      if (!chunk) return null
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > MAX_ERROR_BYTES) return null
      content += decoder.decode(chunk.value, { stream: true })
    }
    content += decoder.decode()
    return JSON.parse(content) as unknown
  } catch {
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
    cancelStream(reader ?? response.body)
  }
}

function parseRetryAfter(response: Response): number {
  if (response.status !== 429) return 0
  const header = response.headers.get('retry-after')
  if (header === null || header.length > 128) return 0
  let ms = 0
  if (/^\d{1,10}$/.test(header)) {
    ms = Number(header) * 1000
  } else if (/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(header)) {
    ms = Date.parse(header) - Date.now()
  }
  return Number.isFinite(ms) ? Math.max(0, ms) : 0
}

export async function readApiError(response: Response, signal?: AbortSignal): Promise<OctoError> {
  const status = response.status
  const defaultCode = statusToCode(status)
  const error = new OctoError(`http_${status}`, status, parseRetryAfter(response))
  error.apiCode = defaultCode
  let officialCode: string | undefined

  if (Number.isInteger(status) && status >= 400 && status <= 599) {
    const body = await readErrorBody(response, signal)
    const detail = isPlainObject(body) && isPlainObject(body['error']) ? body['error'] : null
    const rawCode = detail && typeof detail['code'] === 'string' ? detail['code'] : undefined
    const match = rawCode ? OFFICIAL_CODES.get(rawCode) : undefined
    // Top-level status must equal wire status; detail.http_status must equal canonical status.
    if (
      match
      && isPlainObject(body)
      && body['status'] === status
      && detail?.['http_status'] === match.status
      && (status === 400 || status === match.status)
    ) {
      officialCode = rawCode
      error.officialCode = rawCode
      error.semanticStatus = match.status
      error.apiCode = match.apiCode
    }
  } else {
    cancelStream(response.body)
  }

  CLASSIFIED.set(error, {
    status,
    apiCode: error.apiCode,
    officialCode,
  })
  return error
}
