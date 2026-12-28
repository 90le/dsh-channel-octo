/**
 * Declarative HTTP gateway router for /api/dsh-channel-octo/*.
 * Enforces DSH >= 0.3.0 owner auth (fail-closed 503), X-DSH-Octo-Client CSRF,
 * Sec-Fetch-Site isolation, JSON Content-Type, bounded bodies, Cache-Control: no-store,
 * ETag/304 negotiation, schema validation, and secret redaction.
 *
 * ZERO /assistants/* and ZERO /webhooks routes.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  API_ERROR_STATUS,
  AccountCreateInputSchema,
  AccountRulesUpdateSchema,
  AccountUpdateInputSchema,
  ProactivePushRequestSchema,
  ProactiveRouteSchema,
  ReviewActionInputSchema,
  SaveOverrideInputSchema,
  ServerEndpointInputSchema,
  type ApiErrorCode,
  type DshRuntimeServices,
  type HostPeer,
  type ProactiveRoute,
} from '../contracts/index.ts'
import { redactSecrets } from '../core/text/redact.ts'
import { checkHostAuth } from '../infra/dsh/capabilities.ts'
import type { SseBus } from './sse-bus.ts'
import type {
  GatewayHandler,
  HttpRequestLike,
  HttpResponseLike,
  OctoAppController,
  ProactiveRouteMutationInput,
  StudioAssetBundle,
  StudioAssetLoader,
} from './types.ts'

export const API_BASE = '/api/dsh-channel-octo'
export const DEFAULT_BODY_LIMIT = 32 * 1024
export const LARGE_BODY_LIMIT = 210 * 1024

const ACCOUNT_ID_SEGMENT = '(legacy|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})'
const INSTRUCTION_FILE_SEGMENT = '(AGENTS\\.md|SOUL\\.md)'
const REVIEW_SEQ_RE = /^[1-9]\d{0,15}$/
const JSON_CONTENT_TYPE_RE = /^application\/json(?:;|$)/i
const FORBIDDEN_FETCH_SITES = new Set(['cross-site', 'same-site'])
const PRIVILEGED_OVERRIDE_KEYS = new Set([
  'permission',
  'hostPermissions',
  'toolScope',
  'allowedUids',
  'senderPolicy',
  'channelPolicy',
])
const FS_ERROR_CODES = new Set(['EACCES', 'EROFS', 'ENOSPC', 'EPERM'])

const DEFAULT_CLIENT_DIR = resolve(fileURLToPath(new URL('../../dist/client', import.meta.url)))

class GatewayError extends Error {
  readonly code: ApiErrorCode

  constructor(code: ApiErrorCode) {
    super(code)
    this.name = 'GatewayError'
    this.code = code
  }
}

interface LoadedAssets {
  readonly js: string
  readonly css: string
  readonly uiVersion: string
  readonly jsEtag: string
  readonly cssEtag: string
}

export interface StudioAssetCache {
  load(): Promise<LoadedAssets | null>
  version(): Promise<string>
}

function computeUiVersion(bundle: StudioAssetBundle): string {
  return createHash('sha256')
    .update(bundle.js)
    .update('\0')
    .update(bundle.css)
    .digest('hex')
    .slice(0, 16)
}

export function createStudioAssetLoader(options?: {
  readonly assetLoader?: StudioAssetLoader
  readonly clientDir?: string
}): StudioAssetCache {
  const clientDir = options?.clientDir ?? DEFAULT_CLIENT_DIR
  const loader: StudioAssetLoader = options?.assetLoader ?? (async () => {
    try {
      const [js, css] = await Promise.all([
        readFile(resolve(clientDir, 'studio.js'), 'utf8'),
        readFile(resolve(clientDir, 'studio.css'), 'utf8'),
      ])
      return { js, css }
    } catch {
      return null
    }
  })

  let cached: LoadedAssets | null = null
  let inflight: Promise<LoadedAssets | null> | null = null

  const load = async (): Promise<LoadedAssets | null> => {
    if (cached) return cached
    if (inflight) return inflight
    inflight = Promise.resolve(loader())
      .then((bundle) => {
        if (!bundle || typeof bundle.js !== 'string' || typeof bundle.css !== 'string') {
          return null
        }
        const uiVersion = computeUiVersion(bundle)
        cached = {
          js: bundle.js,
          css: bundle.css,
          uiVersion,
          jsEtag: `"${uiVersion}-studio.js"`,
          cssEtag: `"${uiVersion}-studio.css"`,
        }
        return cached
      })
      .catch(() => null)
      .finally(() => {
        inflight = null
      })
    return inflight
  }

  return {
    load,
    async version(): Promise<string> {
      const loaded = await load()
      return loaded?.uiVersion ?? 'dev'
    },
  }
}

function headerValue(req: HttpRequestLike, name: string): string | undefined {
  const headers = req.headers
  if (!headers) return undefined
  const direct = headers[name]
  if (typeof direct === 'string') return direct
  if (Array.isArray(direct)) return typeof direct[0] === 'string' ? direct[0] : undefined
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : undefined
    }
  }
  return undefined
}

function isDisallowedFetchSite(req: HttpRequestLike): boolean {
  const site = headerValue(req, 'sec-fetch-site')?.trim().toLowerCase()
  return Boolean(site && FORBIDDEN_FETCH_SITES.has(site))
}

function isTrustedEditor(req: HttpRequestLike): boolean {
  return headerValue(req, 'x-dsh-octo-client') === '1' && !isDisallowedFetchSite(req)
}

function isJsonContentType(req: HttpRequestLike): boolean {
  const ct = headerValue(req, 'content-type')
  return Boolean(ct && JSON_CONTENT_TYPE_RE.test(ct.trim()))
}

function matchesIfNoneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false
  const normalize = (value: string) => value.trim().replace(/^W\//, '')
  const target = normalize(etag)
  return header
    .split(',')
    .map((part) => normalize(part))
    .some((candidate) => candidate === '*' || candidate === target)
}

function sendJson(res: HttpResponseLike, status: number, payload: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(JSON.stringify(payload))
}

function sendText(
  res: HttpResponseLike,
  status: number,
  contentType: string,
  body: string,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

function sendNotModified(res: HttpResponseLike, etag: string): void {
  res.writeHead(304, {
    ETag: etag,
    'Cache-Control': 'no-store',
  })
  res.end()
}

function replyError(res: HttpResponseLike, error: unknown, fallback: ApiErrorCode): void {
  const errObj = error && typeof error === 'object' ? (error as { code?: unknown; message?: unknown }) : undefined
  if (typeof errObj?.code === 'string' && FS_ERROR_CODES.has(errObj.code)) {
    sendJson(res, 500, { error: 'settings_not_saved' })
    return
  }
  const byCode = typeof errObj?.code === 'string' && Object.hasOwn(API_ERROR_STATUS, errObj.code)
    ? (errObj.code as ApiErrorCode)
    : undefined
  const candidate = error instanceof GatewayError
    ? error.code
    : byCode
      ?? (typeof errObj?.message === 'string' ? errObj.message : '')
  const code: ApiErrorCode = Object.hasOwn(API_ERROR_STATUS, candidate)
    ? (candidate as ApiErrorCode)
    : fallback
  sendJson(res, API_ERROR_STATUS[code], { error: code })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

async function readJsonBody(
  req: HttpRequestLike,
  limit: number,
  errorCode: ApiErrorCode = 'invalid_settings',
): Promise<unknown> {
  const contentLength = headerValue(req, 'content-length')
  if (contentLength) {
    const declared = Number(contentLength)
    if (Number.isFinite(declared) && declared > limit) {
      req.resume?.()
      throw new GatewayError(errorCode)
    }
  }

  const stream: AsyncIterable<Uint8Array | string> | undefined = typeof req.iterator === 'function'
    ? req.iterator({ destroyOnReturn: false })
    : typeof req[Symbol.asyncIterator] === 'function'
      ? { [Symbol.asyncIterator]: () => req[Symbol.asyncIterator]!() }
      : undefined

  if (!stream) {
    throw new GatewayError(errorCode)
  }

  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
    total += buf.byteLength
    if (total > limit) {
      req.resume?.()
      throw new GatewayError(errorCode)
    }
    chunks.push(buf)
  }

  if (total === 0) {
    throw new GatewayError(errorCode)
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new GatewayError(errorCode)
  }
}

function requireRevision(body: unknown, errorCode: ApiErrorCode = 'invalid_settings'): string {
  if (!isPlainObject(body) || typeof body['revision'] !== 'string' || !body['revision'].trim()) {
    throw new GatewayError(errorCode)
  }
  return body['revision']
}

function requireFn<T extends (...args: never[]) => unknown>(
  fn: T | undefined,
  code: ApiErrorCode,
): T {
  if (typeof fn !== 'function') throw new GatewayError(code)
  return fn
}

function parseProactiveRouteMutation(input: unknown): ProactiveRouteMutationInput {
  if (!isPlainObject(input)) {
    throw new GatewayError('invalid_route')
  }
  if (input['remove'] === true) {
    const routeId = input['routeId']
    if (typeof routeId !== 'string' || routeId.length < 3 || routeId.length > 132 || /[\x00-\x1f\x7f]/.test(routeId)) {
      throw new GatewayError('invalid_route')
    }
    return { remove: true, routeId }
  }
  const candidate = Object.hasOwn(input, 'route') ? input['route'] : input
  const parsed = ProactiveRouteSchema.safeParse(candidate)
  if (!parsed.ok) {
    throw new GatewayError('invalid_route')
  }
  return Object.hasOwn(input, 'route') ? { route: parsed.value as ProactiveRoute } : parsed.value
}

function parseOverrideInput(input: unknown) {
  if (isPlainObject(input) && isPlainObject(input['override'])) {
    for (const key of Object.keys(input['override'])) {
      if (PRIVILEGED_OVERRIDE_KEYS.has(key)) {
        throw new GatewayError('channel_override_privilege_escalation')
      }
    }
  }
  const parsed = SaveOverrideInputSchema.safeParse(input)
  if (!parsed.ok) {
    if (parsed.error.path.includes('channelId')) {
      throw new GatewayError('invalid_channel_id')
    }
    throw new GatewayError('invalid_channel_override')
  }
  return parsed.value
}

function parseInstructionSaveInput(input: unknown): { text: string; version: string } {
  if (!isPlainObject(input) || typeof input['text'] !== 'string' || typeof input['version'] !== 'string') {
    throw new GatewayError('invalid_instruction')
  }
  return { text: input['text'], version: input['version'] }
}

interface RouteContext {
  readonly req: HttpRequestLike
  readonly res: HttpResponseLike
  readonly url: URL
  readonly match: RegExpExecArray
  readonly body: unknown
}

interface RouteDefinition {
  readonly method: 'GET' | 'POST' | 'PUT'
  readonly pattern: RegExp
  readonly csrf: boolean
  readonly maxBodyBytes?: number
  readonly bodyErrorCode?: ApiErrorCode
  readonly redact?: boolean
  readonly fallbackError: ApiErrorCode
  readonly raw?: boolean
  readonly handler: (rc: RouteContext) => Promise<unknown> | unknown
}

function compileBasePath(basePath: string): string {
  return basePath.replace(/\/+$/, '')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildRoutes(
  basePath: string,
  app: OctoAppController,
  sseBus: SseBus,
  assets: StudioAssetCache,
): readonly RouteDefinition[] {
  const esc = escapeRegExp(basePath)
  const route = (suffix: string) => new RegExp(`^${esc}${suffix}$`)

  return [
    {
      method: 'GET',
      pattern: route('/events'),
      csrf: false,
      raw: true,
      fallbackError: 'channel_status_unavailable',
      handler: async ({ req, res }) => {
        let version = app.overviewVersion
        if (version === undefined) {
          try {
            const ov = await app.overview()
            version = ov.version
          } catch {
            version = 1
          }
        }
        sseBus.attach(req, res, version ?? 1)
      },
    },
    {
      method: 'GET',
      pattern: route(''),
      csrf: false,
      raw: true,
      fallbackError: 'channel_status_unavailable',
      handler: async ({ req, res }) => {
        await app.reconcileSessions?.()
        await app.refreshNavigation?.()
        const [overview, uiVersion] = await Promise.all([
          app.overview(),
          assets.version(),
        ])
        const resolvedUiVersion = uiVersion !== 'dev' ? uiVersion : (overview.uiVersion || 'dev')
        // Event versions can repeat after a restart, and telemetry expires without
        // an event. Bind the validator to exactly the snapshot we are returning.
        const body = JSON.stringify(redactSecrets({ ...overview, uiVersion: resolvedUiVersion }))
        const digest = createHash('sha256').update(body).digest('hex').slice(0, 32)
        const etag = `"${uiVersion}-${overview.version}-${digest}"`
        if (matchesIfNoneMatch(headerValue(req, 'if-none-match'), etag)) {
          sendNotModified(res, etag)
          return
        }
        sendText(res, 200, 'application/json; charset=utf-8', body, { ETag: etag })
      },
    },
    {
      method: 'GET',
      pattern: route('/studio\\.js'),
      csrf: false,
      raw: true,
      fallbackError: 'not_found',
      handler: async ({ req, res }) => {
        const loaded = await assets.load()
        if (!loaded) {
          sendJson(res, 404, { error: 'not_found' })
          return
        }
        if (matchesIfNoneMatch(headerValue(req, 'if-none-match'), loaded.jsEtag)) {
          sendNotModified(res, loaded.jsEtag)
          return
        }
        sendText(res, 200, 'application/javascript; charset=utf-8', loaded.js, {
          ETag: loaded.jsEtag,
          'X-Content-Type-Options': 'nosniff',
        })
      },
    },
    {
      method: 'GET',
      pattern: route('/studio\\.css'),
      csrf: false,
      raw: true,
      fallbackError: 'not_found',
      handler: async ({ req, res }) => {
        const loaded = await assets.load()
        if (!loaded) {
          sendJson(res, 404, { error: 'not_found' })
          return
        }
        if (matchesIfNoneMatch(headerValue(req, 'if-none-match'), loaded.cssEtag)) {
          sendNotModified(res, loaded.cssEtag)
          return
        }
        sendText(res, 200, 'text/css; charset=utf-8', loaded.css, {
          ETag: loaded.cssEtag,
          'X-Content-Type-Options': 'nosniff',
        })
      },
    },
    {
      method: 'GET',
      pattern: route('/account-options'),
      csrf: true,
      fallbackError: 'accounts_unavailable',
      handler: () => app.options(),
    },
    {
      method: 'PUT',
      pattern: route('/server'),
      csrf: true,
      bodyErrorCode: 'invalid_server',
      fallbackError: 'invalid_server',
      handler: ({ body }) => {
        const parsed = ServerEndpointInputSchema.safeParse(body)
        if (!parsed.ok) throw new GatewayError('invalid_server')
        return app.saveServer(parsed.value)
      },
    },
    {
      method: 'POST',
      pattern: route('/accounts/verify'),
      csrf: true,
      bodyErrorCode: 'invalid_bot_token',
      fallbackError: 'bot_verification_failed',
      handler: ({ body }) => {
        if (!isPlainObject(body) || typeof body['token'] !== 'string' || !body['token'].trim()) {
          throw new GatewayError('invalid_bot_token')
        }
        const accountId = typeof body['accountId'] === 'string' && body['accountId'].trim()
          ? body['accountId'].trim()
          : undefined
        return app.verify(body['token'], accountId)
      },
    },
    {
      method: 'POST',
      pattern: route('/accounts'),
      csrf: true,
      maxBodyBytes: LARGE_BODY_LIMIT,
      bodyErrorCode: 'invalid_account',
      fallbackError: 'invalid_account',
      handler: ({ body }) => {
        const parsed = AccountCreateInputSchema.safeParse(body)
        if (!parsed.ok) {
          throw new GatewayError(parsed.error.path.includes('token') ? 'invalid_bot_token' : 'invalid_account')
        }
        return app.save(undefined, parsed.value)
      },
    },
    {
      method: 'PUT',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}`),
      csrf: true,
      maxBodyBytes: LARGE_BODY_LIMIT,
      bodyErrorCode: 'invalid_account',
      fallbackError: 'invalid_account',
      handler: ({ match, body }) => {
        const parsed = AccountUpdateInputSchema.safeParse(body)
        if (!parsed.ok) {
          throw new GatewayError(parsed.error.path.includes('token') ? 'invalid_bot_token' : 'invalid_account')
        }
        return app.save(match[1]!, parsed.value)
      },
    },
    {
      method: 'PUT',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/state`),
      csrf: true,
      fallbackError: 'invalid_settings',
      handler: ({ match, body }) => {
        if (!isPlainObject(body) || typeof body['enabled'] !== 'boolean') {
          throw new GatewayError('invalid_settings')
        }
        const revision = requireRevision(body)
        return app.setEnabled(match[1]!, { enabled: body['enabled'], revision })
      },
    },
    {
      method: 'PUT',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/settings`),
      csrf: true,
      fallbackError: 'invalid_settings',
      handler: ({ match, body }) => {
        const parsed = AccountRulesUpdateSchema.safeParse(body)
        if (!parsed.ok) {
          throw new GatewayError(
            parsed.error.path.includes('maxConcurrentTurns') ? 'invalid_concurrent_turns' : 'invalid_settings',
          )
        }
        return app.saveRules(match[1]!, parsed.value)
      },
    },
    {
      method: 'POST',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/reconnect`),
      csrf: true,
      fallbackError: 'invalid_settings',
      handler: ({ match, body }) => app.reconnect(match[1]!, { revision: requireRevision(body) }),
    },
    {
      method: 'POST',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/remove`),
      csrf: true,
      fallbackError: 'invalid_settings',
      handler: ({ match, body }) => app.remove(match[1]!, { revision: requireRevision(body) }),
    },
    {
      method: 'POST',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/diagnose`),
      csrf: true,
      fallbackError: 'channel_status_unavailable',
      handler: ({ match }) => app.diagnose(match[1]!),
    },
    {
      method: 'POST',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/commands`),
      csrf: true,
      bodyErrorCode: 'invalid_bot_commands',
      fallbackError: 'bot_commands_failed',
      handler: ({ match, body }) => {
        if (!isPlainObject(body)) throw new GatewayError('invalid_bot_commands')
        const action = body['action']
        if (action !== 'publish' && action !== 'clear') {
          throw new GatewayError('invalid_bot_commands')
        }
        const revision = requireRevision(body, 'invalid_bot_commands')
        return app.updateBotCommands(match[1]!, { action, revision })
      },
    },
    {
      method: 'GET',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/instructions`),
      csrf: true,
      redact: false,
      fallbackError: 'instruction_unavailable',
      handler: ({ match }) => {
        const fn = requireFn(app.accountWorkspaceInstructions?.bind(app), 'instruction_unavailable')
        return fn(match[1]!)
      },
    },
    {
      method: 'PUT',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/instructions/${INSTRUCTION_FILE_SEGMENT}`),
      csrf: true,
      maxBodyBytes: LARGE_BODY_LIMIT,
      bodyErrorCode: 'invalid_instruction',
      fallbackError: 'instruction_unavailable',
      handler: ({ match, body }) => {
        const fn = requireFn(app.saveAccountWorkspaceInstruction?.bind(app), 'instruction_unavailable')
        const file = match[2] as 'AGENTS.md' | 'SOUL.md'
        return fn(match[1]!, file, parseInstructionSaveInput(body))
      },
    },
    {
      method: 'GET',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/overrides`),
      csrf: true,
      fallbackError: 'accounts_unavailable',
      handler: ({ match }) => {
        const fn = requireFn(app.listOverrides?.bind(app), 'accounts_unavailable')
        return fn(match[1]!)
      },
    },
    {
      method: 'PUT',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/overrides`),
      csrf: true,
      bodyErrorCode: 'invalid_channel_override',
      fallbackError: 'invalid_channel_override',
      handler: ({ match, body }) => {
        const fn = requireFn(app.saveOverride?.bind(app), 'accounts_unavailable')
        return fn(match[1]!, parseOverrideInput(body))
      },
    },
    {
      method: 'GET',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/channels`),
      csrf: true,
      fallbackError: 'accounts_unavailable',
      handler: async ({ match, url, res }) => {
        const fn = requireFn(app.listChannels?.bind(app), 'accounts_unavailable')
        const controller = new AbortController()
        const cancel = () => controller.abort()
        res.once?.('close', cancel)
        try {
          if (res.destroyed) return
          return await fn(match[1]!, { refresh: url.searchParams.get('refresh') === '1', signal: controller.signal })
        } finally {
          res.off?.('close', cancel)
        }
      },
    },
    {
      method: 'GET',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/proactive-routes`),
      csrf: true,
      fallbackError: 'accounts_unavailable',
      handler: ({ match }) => {
        const fn = requireFn(app.listProactiveRoutes?.bind(app), 'accounts_unavailable')
        return fn(match[1]!)
      },
    },
    {
      method: 'PUT',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/proactive-routes`),
      csrf: true,
      bodyErrorCode: 'invalid_route',
      fallbackError: 'invalid_route',
      handler: ({ match, body }) => {
        const fn = requireFn(app.saveProactiveRoute?.bind(app), 'accounts_unavailable')
        return fn(match[1]!, parseProactiveRouteMutation(body))
      },
    },
    {
      method: 'POST',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/proactive-push`),
      csrf: true,
      bodyErrorCode: 'invalid_route',
      fallbackError: 'invalid_route',
      handler: ({ match, body }) => {
        const fn = requireFn(app.proactivePush?.bind(app), 'accounts_unavailable')
        const parsed = ProactivePushRequestSchema.safeParse(body)
        if (!parsed.ok) throw new GatewayError('invalid_route')
        return fn(match[1]!, parsed.value)
      },
    },
    {
      method: 'GET',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/telemetry`),
      csrf: true,
      fallbackError: 'telemetry_unavailable',
      handler: ({ match }) => {
        const fn = requireFn(app.telemetry?.bind(app), 'telemetry_unavailable')
        return fn(match[1]!)
      },
    },
    {
      method: 'POST',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/doctor`),
      csrf: true,
      fallbackError: 'doctor_unavailable',
      handler: ({ match }) => {
        const fn = requireFn(app.doctor?.bind(app), 'doctor_unavailable')
        return fn(match[1]!)
      },
    },
    {
      method: 'GET',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/reviews`),
      csrf: true,
      fallbackError: 'reviews_unavailable',
      handler: ({ match, url }) => {
        const fn = requireFn(app.listReviews?.bind(app), 'reviews_unavailable')
        const cursors = url.searchParams.getAll('beforeSeq')
        if (!cursors.length) return fn(match[1]!)
        const beforeSeq = Number(cursors[0])
        if (cursors.length !== 1 || !REVIEW_SEQ_RE.test(cursors[0]!) || !Number.isSafeInteger(beforeSeq)) {
          throw new GatewayError('invalid_review_seq')
        }
        return fn(match[1]!, { beforeSeq })
      },
    },
    {
      method: 'POST',
      pattern: route(`/accounts/${ACCOUNT_ID_SEGMENT}/reviews/([^/]+)`),
      csrf: true,
      bodyErrorCode: 'invalid_review_action',
      fallbackError: 'reviews_unavailable',
      handler: ({ match, body }) => {
        const fn = requireFn(app.disposeReview?.bind(app), 'reviews_unavailable')
        const rawSeq = match[2] ?? ''
        if (!REVIEW_SEQ_RE.test(rawSeq)) throw new GatewayError('invalid_review_seq')
        const seq = Number(rawSeq)
        if (!Number.isSafeInteger(seq) || seq < 1) throw new GatewayError('invalid_review_seq')
        const parsed = ReviewActionInputSchema.safeParse(body)
        if (!parsed.ok) throw new GatewayError('invalid_review_action')
        return fn(match[1]!, seq, parsed.value.action)
      },
    },
    {
      method: 'GET',
      pattern: route('/eco/cli-status'),
      csrf: true,
      fallbackError: 'eco_unavailable',
      handler: ({ url }) => {
        const fn = requireFn(app.ecoCliStatus?.bind(app), 'eco_unavailable')
        return fn({ refresh: url.searchParams.get('refresh') === '1' })
      },
    },
    {
      method: 'GET',
      pattern: route('/eco/check-update'),
      csrf: true,
      fallbackError: 'eco_unavailable',
      handler: () => {
        const fn = requireFn(app.checkEcoCliUpdate?.bind(app), 'eco_unavailable')
        return fn()
      },
    },
    {
      method: 'POST',
      pattern: route('/eco/install'),
      csrf: true,
      fallbackError: 'eco_unavailable',
      handler: () => {
        const fn = requireFn(app.installEcoCli?.bind(app), 'eco_unavailable')
        return fn()
      },
    },
    {
      method: 'POST',
      pattern: route('/eco/apply-workspace'),
      csrf: true,
      fallbackError: 'eco_unavailable',
      handler: ({ body }) => {
        const fn = requireFn(app.applyEcoToWorkspaces?.bind(app), 'eco_unavailable')
        if (!isPlainObject(body)) throw new GatewayError('invalid_settings')
        const ids = Array.isArray(body['accountIds'])
          ? body['accountIds'].filter((item): item is string => typeof item === 'string' && item.length > 0)
          : typeof body['accountId'] === 'string' && body['accountId'].length > 0
            ? [body['accountId']]
            : []
        if (ids.length === 0) throw new GatewayError('invalid_settings')
        return fn(ids)
      },
    },
    {
      method: 'POST',
      pattern: route('/eco/skill-snippet'),
      csrf: true,
      fallbackError: 'eco_unavailable',
      handler: async ({ body }) => {
        const fn = requireFn(app.ecoSkillSnippet?.bind(app), 'eco_unavailable')
        const input = isPlainObject(body) ? body : {}
        const kind = input['kind'] === 'agents' ? 'agents' : 'skill'
        const accountId = typeof input['accountId'] === 'string' && input['accountId'].length > 0
          ? input['accountId']
          : undefined
        const includeDomains = Array.isArray(input['includeDomains'])
          ? input['includeDomains'].filter((item): item is string => typeof item === 'string')
          : undefined
        const out = await fn(accountId, kind, { includeDomains })
        return typeof out === 'string' ? { kind, snippet: out } : { ...out, kind }
      },
    },
    {
      method: 'GET',
      pattern: route('/config/export'),
      csrf: true,
      fallbackError: 'accounts_unavailable',
      handler: () => {
        const fn = requireFn(app.exportConfig?.bind(app), 'accounts_unavailable')
        return fn()
      },
    },
    {
      method: 'POST',
      pattern: route('/config/import'),
      csrf: true,
      bodyErrorCode: 'invalid_import_payload',
      fallbackError: 'invalid_import_payload',
      handler: ({ body }) => {
        const fn = requireFn(app.importConfig?.bind(app), 'accounts_unavailable')
        if (!isPlainObject(body)) throw new GatewayError('invalid_import_payload')
        return fn(body)
      },
    },
    {
      method: 'POST',
      pattern: route('/upgrade-check'),
      csrf: true,
      fallbackError: 'upgrade_check_unavailable',
      handler: ({ body }) => {
        const fn = requireFn(app.upgradeCheck?.bind(app), 'upgrade_check_unavailable')
        const input = isPlainObject(body) ? body : {}
        const accountId = typeof input['accountId'] === 'string' && input['accountId'].length > 0
          ? input['accountId']
          : undefined
        return fn(accountId, { backup: input['backup'] === true })
      },
    },
  ]
}

export function createGatewayHandler(
  ctx: Partial<DshRuntimeServices> | undefined,
  getGateCtx: () => Partial<DshRuntimeServices> | undefined,
  app: OctoAppController,
  sseBus: SseBus,
  options: {
    readonly basePath?: string
    readonly assetLoader?: StudioAssetLoader
    readonly clientDir?: string
  } = {},
): GatewayHandler {
  const basePath = compileBasePath(options.basePath ?? API_BASE)
  const assets = createStudioAssetLoader({
    assetLoader: options.assetLoader,
    clientDir: options.clientDir,
  })
  const routes = buildRoutes(basePath, app, sseBus, assets)

  return async (req: HttpRequestLike, res: HttpResponseLike, peer?: HostPeer): Promise<void> => {
    try {
      const rejection = checkHostAuth(ctx, getGateCtx(), req, peer)
      if (rejection === 503) {
        sendJson(res, 503, { error: 'auth_unavailable' })
        return
      }
      if (rejection !== undefined) {
        const status = typeof rejection === 'number' ? rejection : 401
        sendJson(res, status, { error: status === 403 ? 'forbidden' : 'authentication_required' })
        return
      }

      if (isDisallowedFetchSite(req)) {
        sendJson(res, 403, { error: 'forbidden' })
        return
      }

      let url: URL
      try {
        url = new URL(req.url ?? '/', 'http://localhost')
      } catch {
        sendJson(res, 400, { error: 'invalid_settings' })
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()
      const pathname = url.pathname

      let matched: { def: RouteDefinition; match: RegExpExecArray } | null = null
      for (const def of routes) {
        if (def.method !== method) continue
        const match = def.pattern.exec(pathname)
        if (match) {
          matched = { def, match }
          break
        }
      }

      if (!matched) {
        sendJson(res, 404, { error: 'not_found' })
        return
      }

      const { def, match } = matched
      if (def.csrf && !isTrustedEditor(req)) {
        sendJson(res, 403, { error: 'forbidden' })
        return
      }

      let body: unknown = undefined
      if (method === 'POST' || method === 'PUT') {
        if (!isJsonContentType(req)) {
          sendJson(res, 403, { error: 'forbidden' })
          return
        }
        try {
          body = await readJsonBody(req, def.maxBodyBytes ?? DEFAULT_BODY_LIMIT, def.bodyErrorCode ?? 'invalid_settings')
        } catch (err) {
          replyError(res, err, def.bodyErrorCode ?? 'invalid_settings')
          return
        }
      }

      try {
        const result = await def.handler({ req, res, url, match, body })
        if (def.raw || res.destroyed || res.writableEnded) return
        sendJson(res, 200, def.redact === false ? result : redactSecrets(result))
      } catch (err) {
        if (res.writableEnded || res.destroyed) return
        replyError(res, err, def.fallbackError)
      }
    } catch {
      if (!res.writableEnded && !res.destroyed) {
        sendJson(res, 500, { error: 'channel_status_unavailable' })
      }
    }
  }
}
