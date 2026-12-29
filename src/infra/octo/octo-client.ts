/**
 * High-efficiency Octo Bot REST client with:
 *  - Keep-Alive HTTP requests, redirect: 'manual', bounded 1 MiB JSON reader preserving Go int64 IDs
 *  - Singleflight coalescing on concurrent GET /groups, /members, /md, /card/profile
 *  - Tiered security cache:
 *      * cardProfile: 5m TTL (invalidated on WAF 403 / HTTP 400)
 *      * rules (/md): 10s TTL (invalidated on rule edits)
 *      * members (/members): 30s TTL (shared across context/delivery/admission, invalidated on member mutations or WS reconnect)
 *      * channels (listJoinedChannels): 30s TTL returning typed ChannelSummary[]
 *      * AdmissionTicket: 5s TTL strictly ONLY for read-only progress/typing ticks
 *        (live uncached verification REQUIRED for inbound admission, mutating tools, file uploads, and final delivery)
 *  - Promise.all parallelization of independent checks inside allowsMessage() and rules()
 */
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type {
  BotKind,
  ChannelSummary,
  ChannelType,
  OctoBotIdentity,
  SlashCommand,
  TransportMode,
} from '../../contracts/index.ts'
import { isWafBlocked, OctoError, readApiError } from './api-errors.ts'
import { normalizeOctoContent, type ContentPart } from './content.ts'
import type { NormalizedAttachment } from './media.ts'
import {
  channelSequence,
  decimalId,
  isPlainObject,
  isTruthyFlag,
  parseSafeSlashCommand,
  permitsRoute,
  readJson,
  ruleScope,
  validBotIdentity,
  validUid,
} from './primitives.ts'
import type { OctoQuoteMediaDescriptor } from './quote.ts'
import { Singleflight, TtlCache, type CacheStats, type SingleflightStats } from './singleflight.ts'

export { OctoError } from './api-errors.ts'
export { channelSequence, decimalId, permitsRoute, readJson } from './primitives.ts'

const MAX_BODY_BYTES = 1024 * 1024
const DIRECTORY_GROUP_RE = /^[a-fA-F0-9]{32}$/
const DIRECTORY_PAGE_SIZE = 100
const MAX_DIRECTORY_GROUPS = 1000
const MAX_DIRECTORY_PAGES = 10_000

export const CARD_PROFILE_TTL_MS = 5 * 60_000
export const RULES_TTL_MS = 10_000
export const MEMBERS_TTL_MS = 30_000
export const CHANNELS_TTL_MS = 30_000
export const ADMISSION_TICKET_TTL_MS = 5_000

export interface OctoClientConfig {
  readonly apiBase: string
  readonly token: string
  readonly waitSeconds?: number
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
}

export interface OctoBotConfig {
  readonly botUid: string
  readonly spaceId: string | null
  readonly botKind?: BotKind
  readonly ownerUid?: string
  readonly transport: TransportMode
  readonly senderPolicy: 'octo' | 'allowlist'
  readonly channelPolicy: 'joined' | 'allowlist'
  readonly mentionPolicy: 'required' | 'octo'
  readonly allowFiles?: boolean
  readonly dmCommands?: 'off' | 'safe'
  readonly groupCommands?: 'off' | 'safe'
  readonly allowed: ReadonlySet<string>
  readonly groups?: ReadonlySet<string>
  readonly threads?: ReadonlySet<string>
}

export interface RequestOptions {
  readonly timeout?: number
  readonly auth?: boolean
  readonly method?: string
  readonly multipart?: boolean
  readonly invalidResponseCode?: string
  readonly bypassCache?: boolean
}

export interface BotRegistration {
  readonly robot_id: string
  readonly im_token: string
  readonly ws_url: string
}

export interface RecoveryBounds {
  readonly since_ms: number
  readonly prefix_since_ms: number
  readonly prefix_until_seq: number
}

export interface AdmittedMessage {
  readonly messageId: string
  readonly sender: string
  readonly text: string
  readonly channelId: string
  readonly channelType: ChannelType
  readonly ambient: boolean
  readonly messageSeq?: number
  readonly quoteId?: string
  readonly stopSentAt?: number
  readonly attachment?: NormalizedAttachment
  readonly attachments?: readonly NormalizedAttachment[]
  readonly parts?: readonly ContentPart[]
  readonly command?: SlashCommand
  readonly commandArg?: string
  directoryRecovery?: RecoveryBounds
}

export interface RuleDocument {
  readonly kind: 'group' | 'thread'
  readonly version: number
  readonly status: 'present' | 'empty'
  readonly markdown: string
}

export interface AdmissionTicket {
  readonly channelType: ChannelType
  readonly channelId: string
  readonly sender: string
  readonly issuedAt: number
  readonly expiresAt: number
  readonly purpose: 'progress_tick_only'
}

export interface OctoCacheStats {
  readonly singleflight: SingleflightStats
  readonly cardProfile: CacheStats
  readonly rules: CacheStats
  readonly members: CacheStats
  readonly groups: CacheStats
  readonly channels: CacheStats
  readonly admissionTickets: CacheStats
}

export interface MemberRow {
  readonly uid: string
  readonly name?: string
  readonly robot?: number | boolean
  readonly role?: number
  readonly status?: number
  readonly is_deleted?: number | boolean
}

export interface GroupRow {
  readonly group_no: string
  readonly space_id?: string
  readonly name?: string
  readonly status?: number
}

export interface RecentMessageRow {
  readonly seq: number
  readonly messageId: string
  readonly sender: string
  readonly text: string
  readonly quote?: {
    readonly name?: string
    readonly type?: number
    readonly text?: string
    readonly media?: readonly OctoQuoteMediaDescriptor[]
    readonly truncated: boolean
  }
}

export interface AppMessageVerifier {
  (route: { readonly channel_id: string; readonly channel_type: 1 }, sender: string, messageId: string, signal?: AbortSignal): Promise<{
    readonly message_seq: number
    readonly from_uid: string
    readonly type: number
    readonly text: string
  }>
}

function isDirectoryBot(config: OctoBotConfig, token: string): boolean {
  return token.startsWith('bf_') && validBotIdentity(config) && config.botKind !== 'app'
}

function isDirectoryEligible(config: OctoBotConfig, token: string): boolean {
  return isDirectoryBot(config, token) && config.transport === 'websocket' && config.mentionPolicy === 'octo'
}

function isDirectoryGroupAllowed(config: OctoBotConfig, group: string): boolean {
  if (config.channelPolicy === 'joined') return true
  if (config.groups?.has(group) === true) return true
  for (const id of config.threads ?? []) {
    if (ruleScope(5, id)?.group === group) return true
  }
  return false
}

function isDirectoryRange(route: { readonly directory_all?: number; readonly prefix_until_seq?: number }, seq: number): boolean {
  if (route.directory_all === 1) return true
  const prefix = channelSequence(route.prefix_until_seq)
  return prefix !== undefined && seq <= prefix
}

function recoverySince(bounds: Partial<RecoveryBounds>, seq: number): number {
  const base = bounds.since_ms ?? 0
  const prefixUntil = bounds.prefix_until_seq ?? 0
  const prefixSince = seq <= prefixUntil ? (bounds.prefix_since_ms ?? 0) : 0
  return Math.max(base, prefixSince)
}

function parseRecoveryBounds(value: unknown): RecoveryBounds {
  if (!isPlainObject(value)) throw new OctoError('invalid_directory_recovery')
  const readNum = (key: 'since_ms' | 'prefix_since_ms' | 'prefix_until_seq'): number => {
    const raw = value[key] ?? 0
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || (key === 'prefix_until_seq' && raw > 0xffffffff)) {
      throw new OctoError('invalid_directory_recovery')
    }
    return raw
  }
  return {
    since_ms: readNum('since_ms'),
    prefix_since_ms: readNum('prefix_since_ms'),
    prefix_until_seq: readNum('prefix_until_seq'),
  }
}

function directoryProvenance(job: { readonly directoryRecovery?: unknown; readonly metadata?: unknown }): RecoveryBounds | undefined {
  let value = job.directoryRecovery
  if (value === undefined && job.metadata !== undefined && job.metadata !== null) {
    try {
      const parsed = typeof job.metadata === 'string' ? (JSON.parse(job.metadata) as unknown) : job.metadata
      if (isPlainObject(parsed)) value = parsed['directoryRecovery']
    } catch {
      throw new OctoError('invalid_directory_recovery')
    }
  }
  return value === undefined ? undefined : parseRecoveryBounds(value)
}

function extractList<T>(value: unknown, field: string): T[] {
  if (value === null) return []
  if (Array.isArray(value)) return value as T[]
  if (isPlainObject(value) && Array.isArray(value[field])) return value[field] as T[]
  throw new OctoError('invalid_access_response')
}

async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) return null
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let content = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_BODY_BYTES) throw new OctoError('response_too_large')
      content += decoder.decode(value, { stream: true })
    }
    content += decoder.decode()
    return content ? readJson(content) : null
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function matchesMessageSpace(config: OctoBotConfig, payload: Record<string, unknown>): boolean {
  const spaceId = payload['space_id']
  if (config.botKind === 'app') return spaceId == null || validUid(spaceId)
  return spaceId == null || spaceId === config.spaceId
}

export class OctoClient {
  readonly base: string
  readonly wait: number
  readonly #token: string
  readonly #fetchImpl: typeof fetch
  readonly #now: () => number
  #appRegistration: (BotRegistration & { readonly owner_uid?: unknown }) | undefined
  readonly #channelNames = new Map<string, string>()

  readonly #singleflight = new Singleflight<unknown>()
  readonly #cardProfileCache: TtlCache<unknown>
  readonly #rulesCache: TtlCache<RuleDocument>
  readonly #membersCache: TtlCache<MemberRow[]>
  readonly #groupsCache: TtlCache<GroupRow[]>
  readonly #channelsCache: TtlCache<ChannelSummary[]>
  readonly #admissionTickets: TtlCache<AdmissionTicket>

  #appMessageVerifier: AppMessageVerifier | undefined

  constructor(config: OctoClientConfig) {
    this.base = config.apiBase
    this.#token = config.token
    this.wait = config.waitSeconds ?? 15
    this.#fetchImpl = config.fetchImpl ?? fetch
    this.#now = config.now ?? Date.now

    this.#cardProfileCache = new TtlCache({ ttlMs: CARD_PROFILE_TTL_MS, maxEntries: 4, now: this.#now })
    this.#rulesCache = new TtlCache({ ttlMs: RULES_TTL_MS, maxEntries: 256, now: this.#now })
    this.#membersCache = new TtlCache({ ttlMs: MEMBERS_TTL_MS, maxEntries: 256, now: this.#now })
    this.#groupsCache = new TtlCache({ ttlMs: MEMBERS_TTL_MS, maxEntries: 32, now: this.#now })
    this.#channelsCache = new TtlCache({ ttlMs: CHANNELS_TTL_MS, maxEntries: 16, now: this.#now })
    this.#admissionTickets = new TtlCache({ ttlMs: ADMISSION_TICKET_TTL_MS, maxEntries: 512, now: this.#now })
  }

  setAppMessageVerifier(verifier: AppMessageVerifier | undefined): void {
    this.#appMessageVerifier = verifier
  }

  #rememberChannelName(type: 2 | 5, address: string, name: unknown): void {
    if (typeof name !== 'string') return
    const safe = Array.from(name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()).slice(0, 100).join('')
    if (!safe) return
    this.#channelNames.set(`${type}:${address}`, safe)
    if (this.#channelNames.size > 1024) {
      const oldest = this.#channelNames.keys().next()
      if (!oldest.done) this.#channelNames.delete(oldest.value)
    }
  }

  navigationNames(type: number, address: string): Array<readonly [2 | 5, string, string]> {
    const scope = ruleScope(type, address)
    if (!scope) return []
    const out: Array<readonly [2 | 5, string, string]> = []
    const groupName = this.#channelNames.get(`2:${scope.group}`)
    if (groupName) out.push([2, scope.group, groupName])
    if (type === 5) {
      const threadName = this.#channelNames.get(`5:${address}`)
      if (threadName) out.push([5, address, threadName])
    }
    return out
  }

  // --- Cache invalidation & diagnostics ---

  invalidateCardProfile(): void {
    this.#cardProfileCache.clear()
  }

  invalidateRules(groupNo?: string, threadShortId?: string): void {
    if (!groupNo) {
      this.#rulesCache.clear()
      return
    }
    if (threadShortId) {
      this.#rulesCache.invalidate(`thread:${groupNo}:${threadShortId}`)
      return
    }
    this.#rulesCache.invalidate(`group:${groupNo}`)
    this.#rulesCache.invalidatePrefix(`thread:${groupNo}:`)
  }

  invalidateMembers(groupNo?: string): void {
    if (!groupNo) {
      this.#membersCache.clear()
      this.#admissionTickets.clear()
      return
    }
    this.#membersCache.invalidate(groupNo)
    this.#admissionTickets.invalidatePrefix(`2:${groupNo}:`)
    this.#admissionTickets.invalidatePrefix(`5:${groupNo}____`)
  }

  invalidateChannels(): void {
    this.#groupsCache.clear()
    this.#channelsCache.clear()
  }

  /**
   * Call whenever the WebSocket reconnects or credentials refresh.
   * Invalidates members, groups, channels, and short-lived progress tickets.
   */
  invalidateOnReconnect(): void {
    this.#membersCache.clear()
    this.#groupsCache.clear()
    this.#channelsCache.clear()
    this.#admissionTickets.clear()
  }

  getCacheStats(): OctoCacheStats {
    return {
      singleflight: this.#singleflight.getStats(),
      cardProfile: this.#cardProfileCache.getStats(),
      rules: this.#rulesCache.getStats(),
      members: this.#membersCache.getStats(),
      groups: this.#groupsCache.getStats(),
      channels: this.#channelsCache.getStats(),
      admissionTickets: this.#admissionTickets.getStats(),
    }
  }

  /**
   * Issue a short-lived (5s) AdmissionTicket strictly ONLY for read-only
   * progress/typing ticks. NEVER used for inbound admission, mutating tools,
   * file uploads, or final delivery.
   */
  issueAdmissionTicket(channelType: ChannelType, channelId: string, sender: string): AdmissionTicket {
    const now = this.#now()
    const ticket: AdmissionTicket = Object.freeze({
      channelType,
      channelId,
      sender,
      issuedAt: now,
      expiresAt: now + ADMISSION_TICKET_TTL_MS,
      purpose: 'progress_tick_only',
    })
    this.#admissionTickets.set(`${channelType}:${channelId}:${sender}`, ticket)
    return ticket
  }

  getProgressTickTicket(channelType: ChannelType, channelId: string, sender: string): AdmissionTicket | undefined {
    return this.#admissionTickets.get(`${channelType}:${channelId}:${sender}`)
  }

  // --- Transport ---

  // Only access reads and a final edit of an existing card with the same sequence.
  // Never retry a send, admission denial, malformed response or caller cancellation.
  async #recoverOnce(path: string, body: string, signal: AbortSignal | undefined, timeout: number): Promise<unknown> {
    const start = performance.now()
    try {
      return await this.requestRaw(path, body, signal, { timeout })
    } catch (error) {
      signal?.throwIfAborted()
      if (!(error instanceof OctoError) ||
        !['transport_timeout', 'transport_disconnected'].includes(error.code)) throw error
      const remaining = Math.floor(timeout + 1500 - (performance.now() - start))
      if (remaining <= 0) throw error
      return this.requestRaw(path, body, signal, { timeout: Math.min(remaining, timeout) })
    }
  }

  async requestRaw(
    path: string,
    body?: BodyInit | null,
    signal?: AbortSignal,
    options: RequestOptions = {},
  ): Promise<unknown> {
    const {
      timeout = 15_000,
      auth = true,
      method,
      multipart = false,
      invalidResponseCode = 'invalid_api_response',
    } = options
    signal?.throwIfAborted()
    if (!Number.isInteger(timeout) || timeout < 0 || timeout > 2 ** 31 - 1) {
      throw new OctoError('transport_or_invalid_response')
    }
    // The deadline owns only this request, including its response body. A
    // completed request should not leave a live timer until the full timeout.
    const deadline = new AbortController()
    const cancel = () => deadline.abort(signal?.reason)
    const timer = setTimeout(() => deadline.abort(new DOMException('Request timed out', 'TimeoutError')), timeout)
    timer.unref()
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      const requestSignal = deadline.signal
      const headers: Record<string, string> = {
        Connection: 'keep-alive',
        ...(body !== undefined && body !== null && !multipart ? { 'Content-Type': 'application/json' } : {}),
        ...(auth ? { Authorization: 'Bearer ' + this.#token } : {}),
      }
      const response = await this.#fetchImpl(this.base + path, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        redirect: 'manual',
        headers,
        body: body ?? undefined,
        signal: requestSignal,
      })
      if (!response.ok) {
        const err = await readApiError(response, requestSignal)
        if (path === '/v1/bot/card/profile' && (isWafBlocked(err) || err.status === 400)) {
          this.#cardProfileCache.clear()
        }
        throw err
      }
      const result = await boundedJson(response)
      requestSignal.throwIfAborted()
      if (
        isPlainObject(result)
        && (result['error'] != null
          || result['ok'] === false
          || (typeof result['status'] === 'number' && Number.isInteger(result['status']) && result['status'] >= 400))
      ) {
        throw new OctoError(invalidResponseCode, response.status)
      }
      return result
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (error instanceof OctoError) throw error
      if (deadline.signal.aborted) throw new OctoError('transport_timeout')
      const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code
      if (typeof code === 'string' && ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET',
        'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code)) {
        throw new OctoError('transport_disconnected')
      }
      throw new OctoError('transport_or_invalid_response')
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
  }

  // --- Singleflight + Tiered Cached GET helpers ---

  async #cachedGroups(spaceId: string, signal?: AbortSignal, bypassCache = false): Promise<GroupRow[]> {
    const cacheKey = `groups:${spaceId}`
    if (!bypassCache) {
      const hit = this.#groupsCache.get(cacheKey)
      if (hit) return hit
    }
    const query = new URLSearchParams({ space_id: spaceId }).toString()
    const path = `/v1/bot/groups?${query}`
    const run = async (active?: AbortSignal): Promise<GroupRow[]> => {
      const data = await this.requestRaw(path, undefined, active, { timeout: 5000 })
      active?.throwIfAborted()
      const rows = extractList<GroupRow>(data, 'groups')
      this.#groupsCache.set(cacheKey, rows)
      return rows
    }
    return bypassCache
      ? run(signal)
      : this.#singleflight.do(`GET:${path}`, run, signal)
  }

  async #cachedMembers(groupNo: string, signal?: AbortSignal, bypassCache = false): Promise<MemberRow[]> {
    if (!bypassCache) {
      const hit = this.#membersCache.get(groupNo)
      if (hit) return hit
    }
    const path = `/v1/bot/groups/${encodeURIComponent(groupNo)}/members`
    const run = async (): Promise<MemberRow[]> => {
      const data = await this.requestRaw(path, undefined, signal, { timeout: 5000 })
      const rows = extractList<MemberRow>(data, 'members')
      this.#membersCache.set(groupNo, rows)
      return rows
    }
    return bypassCache
      ? run()
      : this.#singleflight.do(`GET:${path}`, run)
  }

  /**
   * Public shared members accessor (30s cache + Singleflight).
   * Pass `bypassCache: true` for mutating or final-delivery checks.
   */
  getGroupMembers(groupNo: string, signal?: AbortSignal, options?: { readonly bypassCache?: boolean }): Promise<MemberRow[]> {
    return this.#cachedMembers(groupNo, signal, options?.bypassCache === true)
  }

  async #cachedRuleDoc(
    kind: 'group' | 'thread',
    groupNo: string,
    threadShortId: string | undefined,
    signal?: AbortSignal,
    bypassCache = false,
  ): Promise<RuleDocument> {
    const cacheKey = kind === 'thread' && threadShortId
      ? `thread:${groupNo}:${threadShortId}`
      : `group:${groupNo}`
    if (!bypassCache) {
      const hit = this.#rulesCache.get(cacheKey)
      if (hit) return hit
    }
    const root = `/v1/bot/groups/${encodeURIComponent(groupNo)}`
    const path = kind === 'thread' && threadShortId
      ? `${root}/threads/${threadShortId}/md`
      : `${root}/md`
    const run = async (): Promise<RuleDocument> => {
      const doc = await this.requestRaw(path, undefined, signal, { timeout: 8000 })
      if (
        !isPlainObject(doc)
        || typeof doc['content'] !== 'string'
        || typeof doc['version'] !== 'number'
        || !Number.isSafeInteger(doc['version'])
        || doc['version'] < 0
        || Buffer.byteLength(doc['content'], 'utf8') > 10_240
      ) {
        throw new OctoError('invalid_rule_document')
      }
      const markdown = doc['content'].trim() ? doc['content'] : ''
      const ruleDoc: RuleDocument = {
        kind,
        version: doc['version'],
        status: markdown ? 'present' : 'empty',
        markdown,
      }
      this.#rulesCache.set(cacheKey, ruleDoc)
      return ruleDoc
    }
    return bypassCache
      ? run()
      : this.#singleflight.do(`GET:${path}`, run)
  }

  /**
   * Read card capability profile with 5m TTL cache + Singleflight coalescing.
   * Automatically invalidated on WAF 403 or HTTP 400.
   */
  async cardProfile(signal?: AbortSignal, options?: { readonly bypassCache?: boolean }): Promise<unknown> {
    const cacheKey = 'cardProfile'
    const bypass = options?.bypassCache === true
    if (!bypass) {
      const hit = this.#cardProfileCache.get(cacheKey)
      if (hit !== undefined) return hit
    }
    const run = async (): Promise<unknown> => {
      try {
        const result = await this.requestRaw('/v1/bot/card/profile', undefined, signal, { timeout: 2000 })
        this.#cardProfileCache.set(cacheKey, result)
        return result
      } catch (error) {
        if (error instanceof OctoError && (isWafBlocked(error) || error.status === 400)) {
          this.#cardProfileCache.clear()
        }
        throw error
      }
    }
    return bypass ? run() : this.#singleflight.do('GET:/v1/bot/card/profile', run)
  }

  // --- Bot Identity & Registration ---

  async identify(signal?: AbortSignal): Promise<OctoBotIdentity> {
    if (this.#token.startsWith('app_')) {
      const data = await this.#fetchRegistration(signal)
      const ownerUid = typeof data.owner_uid === 'string' ? data.owner_uid : undefined
      if (
        !validBotIdentity({ botUid: data.robot_id, botKind: 'app', spaceId: null })
        || !validUid(ownerUid)
        || ownerUid === data.robot_id
        || ownerUid.includes(this.#token)
      ) {
        throw new OctoError('invalid_bot_identity')
      }
      this.#appRegistration = data
      return { botUid: data.robot_id, botKind: 'app', spaceId: null, ownerUid }
    }
    const result = await this.requestRaw('/v1/auth/verify-bot', JSON.stringify({ bot_token: this.#token }), signal, {
      auth: false,
      timeout: 8000,
    })
    const botUid = isPlainObject(result) ? result['bot_uid'] : undefined
    const spaceId = isPlainObject(result) ? result['space_id'] : undefined
    const ownerUid = isPlainObject(result) ? result['owner_uid'] : undefined
    if (
      !validUid(botUid)
      || !validUid(spaceId)
      || botUid.includes(this.#token)
      || spaceId.includes(this.#token)
    ) {
      throw new OctoError('invalid_bot_identity')
    }
    return {
      botUid,
      spaceId,
      botKind: 'user',
      ...(validUid(ownerUid) && ownerUid !== botUid ? { ownerUid } : {}),
    }
  }

  async verify(botUid: string, spaceId: string | null, signal?: AbortSignal): Promise<OctoBotIdentity> {
    const result = await this.identify(signal)
    if (result.botUid !== botUid || result.spaceId !== spaceId) {
      throw new OctoError('bot_identity_mismatch')
    }
    return result
  }

  async #fetchRegistration(signal?: AbortSignal): Promise<BotRegistration & { readonly owner_uid?: unknown }> {
    const data = await this.requestRaw('/v1/bot/register', '{}', signal)
    if (
      !isPlainObject(data)
      || !validUid(data['robot_id'])
      || data['robot_id'].includes(this.#token)
      || typeof data['im_token'] !== 'string'
      || !data['im_token']
      || typeof data['ws_url'] !== 'string'
    ) {
      throw new OctoError('invalid_bot_registration')
    }
    const url = URL.parse(data['ws_url'])
    const loopback = url !== null && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    if (
      !url
      || (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback))
      || url.username
      || url.password
      || url.hash
    ) {
      throw new OctoError('invalid_ws_url')
    }
    return {
      robot_id: data['robot_id'],
      im_token: data['im_token'],
      ws_url: url.href,
      owner_uid: data['owner_uid'],
    }
  }

  async register(botUid: string, signal?: AbortSignal): Promise<BotRegistration> {
    signal?.throwIfAborted()
    const data = this.#appRegistration ?? await this.#fetchRegistration(signal)
    this.#appRegistration = undefined
    if (data.robot_id !== botUid) throw new OctoError('invalid_bot_registration')
    return { robot_id: botUid, im_token: data.im_token, ws_url: data.ws_url }
  }

  async #appHuman(sender: string, signal?: AbortSignal): Promise<boolean> {
    const people = await this.requestRaw('/v1/bot/users/batch', JSON.stringify({ uids: [sender] }), signal, { timeout: 5000 })
    if (!isPlainObject(people)) return false
    const users = people['users']
    const missing = people['missing_uids']
    const first = Array.isArray(users) ? users[0] : undefined
    return (
      Array.isArray(users)
      && users.length === 1
      && Array.isArray(missing)
      && missing.length === 0
      && isPlainObject(first)
      && first['uid'] === sender
      && first['status'] === 1
      && first['robot'] === 0
    )
  }

  // --- Access Control (Parallelized with Promise.all) ---

  /**
   * Authoritative inbound admission & live access verification.
   * NEVER relies on the 5s progress-tick AdmissionTicket!
   * Parallelizes independent checks (groups / members / mention_pref / directory)
   * with Promise.all and shares Singleflight + TTL caches for groups/members.
   */
  async allowsMessage(
    config: OctoBotConfig,
    job: {
      readonly sender: string
      readonly channel_type: ChannelType
      readonly channel_id?: string
      readonly ambient?: boolean
      readonly message_id?: string
      readonly directoryRecovery?: unknown
      readonly metadata?: unknown
    },
    signal?: AbortSignal,
    options?: { readonly bypassCache?: boolean },
  ): Promise<boolean> {
    const { sender, channel_type: type, ambient } = job
    const address = job.channel_id ?? sender
    const bypass = options?.bypassCache === true
    const app = this.#token.startsWith('app_')
    // Recheck local policy for queued jobs and delivery, even if ingress already admitted the route.
    if ((app && type !== 1) || !permitsRoute(config, sender, type, address)) return false
    if (type === 1) {
      if (config.senderPolicy !== 'octo' && !app) return true
      if (sender.includes('@')) return false
      if (app) {
        const [human, syncResult] = await Promise.all([
          this.#appHuman(sender, signal),
          this.requestRaw('/v1/bot/messages/sync', JSON.stringify({
            channel_id: sender, channel_type: 1, start_message_seq: 0, end_message_seq: 0, limit: 1, pull_mode: 0,
          }), signal, { timeout: 5000 }),
        ])
        if (!human) return false
        if (!isPlainObject(syncResult) || (syncResult['messages'] !== null && !Array.isArray(syncResult['messages']))) {
          throw new OctoError('invalid_access_response')
        }
        const inboundId = decimalId(job.message_id)
        let sourceId = inboundId
        if (!sourceId && typeof job.metadata === 'string') {
          try {
            const meta = JSON.parse(job.metadata) as unknown
            if (isPlainObject(meta) && isPlainObject(meta['cardAction'])) {
              sourceId = decimalId(meta['cardAction']['sourceMessageId'])
            }
          } catch {
            sourceId = undefined
          }
        }
        if (!sourceId || !this.#appMessageVerifier) return false
        try {
          const source = await this.#appMessageVerifier({ channel_id: sender, channel_type: 1 }, sender, sourceId, signal)
          // History can include both sides. Only the human may originate an inbound job.
          if (inboundId && source.from_uid !== sender) return false
        } catch (error) {
          const code = isPlainObject(error) || error instanceof Error ? (error as { code?: string }).code : undefined
          if (code && ['api_permission_denied', 'api_not_found', 'message_unavailable', 'message_outside_channel'].includes(code)) {
            return false
          }
          throw error
        }
        return true
      }
      const result = await this.#recoverOnce('/v1/bot/messages/sync', JSON.stringify({
        channel_id: sender, channel_type: 1, start_message_seq: 0, end_message_seq: 0, limit: 1, pull_mode: 0,
      }), signal, 5000)
      if (!isPlainObject(result) || (result['messages'] !== null && !Array.isArray(result['messages']))) {
        throw new OctoError('invalid_access_response')
      }
      return true
    }

    const scope = ruleScope(type, address)
    if (!scope || !config.spaceId) return false
    const root = `/v1/bot/groups/${encodeURIComponent(scope.group)}`
    const directoryRecovery = directoryProvenance(job)
    if (ambient && config.mentionPolicy !== 'octo') return false

    const needDir = Boolean(ambient || directoryRecovery)
    const needGroups = config.channelPolicy === 'joined'
    const needMembers = Boolean(ambient || directoryRecovery || config.senderPolicy === 'octo' || config.channelPolicy === 'joined')

    // Run independent authorization checks in parallel via Promise.all!
    const [dirAllowed, mentionPrefOk, groups, members] = await Promise.all([
      needDir ? this.inboxDirectoryAccess(config, { channel_type: type, channel_id: address }, signal, bypass) : Promise.resolve(true),
      ambient
        ? this.#singleflight.do(`GET:${root}/mention_pref`, () =>
          this.requestRaw(`${root}/mention_pref`, undefined, signal, { timeout: 3000 }),
        ).then((pref) => {
          if (!isPlainObject(pref)) return false
          if (pref['group_allow_no_mention'] !== undefined && !isTruthyFlag(pref['group_allow_no_mention'])) {
            return false
          }
          return isTruthyFlag(pref['effective'] ?? pref['no_mention'])
        })
        : Promise.resolve(true),
      needGroups ? this.#cachedGroups(config.spaceId, signal, bypass) : Promise.resolve(undefined),
      needMembers ? this.#cachedMembers(scope.group, signal, bypass) : Promise.resolve(undefined),
    ])

    if (!dirAllowed || !mentionPrefOk) return false
    let directoryGroup: GroupRow | undefined
    if (groups !== undefined) {
      directoryGroup = groups.find((g) => g?.group_no === scope.group && g.space_id === config.spaceId)
      if (!directoryGroup) return false
    }
    if (members !== undefined) {
      const actor = members.find((m) => m?.uid === sender)
      if (
        !actor
        || ((ambient || directoryRecovery || config.senderPolicy === 'octo') && actor.robot !== 0 && actor.robot !== false)
        || !members.some((m) => m?.uid === config.botUid)
      ) {
        return false
      }
    }
    if (directoryGroup) this.#rememberChannelName(2, scope.group, directoryGroup.name)
    // Cache a 5s read-only progress-tick ticket after full live admission passes.
    this.issueAdmissionTicket(type, address, sender)
    return true
  }

  /**
   * Live uncached access verification for mutating tools, file uploads, and final delivery.
   */
  verifyLiveAccess(
    config: OctoBotConfig,
    job: {
      readonly sender: string
      readonly channel_type: ChannelType
      readonly channel_id?: string
      readonly ambient?: boolean
      readonly message_id?: string
    },
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.allowsMessage(config, job, signal, { bypassCache: true })
  }

  // --- Navigation & Channels ---

  async refreshNavigation(
    config: OctoBotConfig,
    type: ChannelType,
    address: string,
    signal?: AbortSignal,
  ): Promise<Array<readonly [2 | 5, string, string]>> {
    if (config.botKind === 'app' || (type !== 2 && type !== 5) || !config.spaceId) return []
    const scope = ruleScope(type, address)
    if (!scope || (config.channelPolicy === 'allowlist' && !(type === 2 ? config.groups : config.threads)?.has(address))) {
      return []
    }
    const groups = await this.#cachedGroups(config.spaceId, signal)
    const group = groups.find((row) => row?.group_no === scope.group && row.space_id === config.spaceId)
    if (!group) return []
    this.#rememberChannelName(2, scope.group, group.name)
    if (type === 5 && scope.thread) {
      const path = `/v1/bot/groups/${encodeURIComponent(scope.group)}/threads/${scope.thread}`
      const detail = await this.#singleflight.do(`GET:${path}`, () => this.requestRaw(path, undefined, signal, { timeout: 3500 }))
      if (
        isPlainObject(detail)
        && detail['group_no'] === scope.group
        && detail['short_id'] === scope.thread
        && detail['channel_id'] === address
        && detail['channel_type'] === 5
        && (detail['status'] === 1 || detail['status'] === 2)
      ) {
        this.#rememberChannelName(5, address, detail['name'])
      }
    }
    return this.navigationNames(type, address)
  }

  /**
   * Fetch joined groups and their first page of topics as typed ChannelSummary[].
   * Cached for 30s; skips App Bots cleanly without hitting upstream.
   */
  async listJoinedChannels(
    config: { readonly botKind?: BotKind; readonly spaceId: string | null },
    signal?: AbortSignal,
    options: { readonly maxGroups?: number; readonly bypassCache?: boolean } = {},
  ): Promise<ChannelSummary[]> {
    if (config.botKind === 'app' || !config.spaceId || !this.#token.startsWith('bf_')) {
      return []
    }
    signal?.throwIfAborted()
    const maxGroups = options.maxGroups ?? 30
    const cacheKey = `channels:${config.spaceId}:${maxGroups}`
    if (!options.bypassCache) {
      const hit = this.#channelsCache.get(cacheKey)
      if (hit) return hit
    }
    const run = async (active?: AbortSignal): Promise<ChannelSummary[]> => {
      const data = await this.#cachedGroups(config.spaceId!, active, options.bypassCache === true)
      active?.throwIfAborted()
      const groupIds: string[] = []
      const seen = new Set<string>()
      for (const row of data) {
        if (!row || typeof row.group_no !== 'string' || !DIRECTORY_GROUP_RE.test(row.group_no)) continue
        if (row.space_id && row.space_id !== config.spaceId) continue
        if (seen.has(row.group_no)) continue
        seen.add(row.group_no)
        groupIds.push(row.group_no)
        if (groupIds.length >= maxGroups) break
      }

      // Each slot owns a pair of GETs. Refill the first free slot, but publish in directory order.
      let next = 0
      const pages: ChannelSummary[][] = []
      const get = (path: string) => this.#singleflight.do(
        `GET:${path}`, shared => this.requestRaw(path, undefined, shared, { timeout: 4000 }), active,
      )
      const worker = async () => {
        while (next < groupIds.length) {
          active?.throwIfAborted()
          const index = next++
          const groupId = groupIds[index]!
          const infoPath = `/v1/bot/groups/${encodeURIComponent(groupId)}`
          const [infoRes, threadsRes] = await Promise.allSettled([
            get(infoPath),
            get(`${infoPath}/threads?page_index=1&page_size=20`),
          ])
          active?.throwIfAborted()
          const groupName = infoRes.status === 'fulfilled' && isPlainObject(infoRes.value) && typeof infoRes.value['name'] === 'string'
            ? infoRes.value['name'].trim() : ''
          const page: ChannelSummary[] = [{ channelType: 2, channelId: groupId, name: groupName, source: 'live' }]
          pages[index] = page
          if (threadsRes.status !== 'fulfilled' || !isPlainObject(threadsRes.value) || !Array.isArray(threadsRes.value['list'])) continue
          for (const row of threadsRes.value['list']) {
            if (!isPlainObject(row) || typeof row['channel_id'] !== 'string' || row['channel_type'] !== 5) continue
            page.push({
              channelType: 5,
              channelId: row['channel_id'],
              name: typeof row['name'] === 'string' ? row['name'].trim() : '',
              groupId,
              ...(groupName ? { groupName } : {}),
              source: 'live',
            })
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(5, groupIds.length) }, worker))
      active?.throwIfAborted()
      const summaries: ChannelSummary[] = []
      for (const page of pages) {
        for (const item of page) {
          if (item.name && (item.channelType === 2 || item.channelType === 5)
            && this.#channelNames.get(`${item.channelType}:${item.channelId}`) !== item.name) {
            this.#rememberChannelName(item.channelType, item.channelId, item.name)
          }
          summaries.push(item.name ? item : { ...item, name: item.channelId })
        }
      }
      this.#channelsCache.set(cacheKey, summaries)
      return summaries
    }
    return options.bypassCache ? run(signal) : this.#singleflight.do(`channels:${cacheKey}`, run, signal)
  }

  // --- Directory & Inbox ---

  async inboxDirectoryGroups(config: OctoBotConfig, signal?: AbortSignal): Promise<string[]> {
    if (!isDirectoryEligible(config, this.#token)) return []
    return this.#directoryGroups(config, signal)
  }

  async #directoryGroups(config: OctoBotConfig, signal?: AbortSignal, bypassCache = false): Promise<string[]> {
    if (!config.spaceId) throw new OctoError('invalid_directory_response')
    const data = await this.#cachedGroups(config.spaceId, signal, bypassCache)
    if (data.length > MAX_DIRECTORY_GROUPS) throw new OctoError('invalid_directory_response')
    const groups = new Set<string>()
    for (const row of data) {
      if (!row || typeof row.group_no !== 'string' || !DIRECTORY_GROUP_RE.test(row.group_no) || row.space_id !== config.spaceId) {
        throw new OctoError('invalid_directory_response')
      }
      if (isDirectoryGroupAllowed(config, row.group_no)) groups.add(row.group_no)
    }
    return [...groups].sort()
  }

  async #directoryParent(config: OctoBotConfig, group: string, signal?: AbortSignal, bypassCache = false): Promise<boolean> {
    if (!(await this.#directoryGroups(config, signal, bypassCache)).includes(group)) return false
    const path = `/v1/bot/groups/${encodeURIComponent(group)}`
    const info = await this.#singleflight.do(`GET:${path}`, shared => this.requestRaw(path, undefined, shared, { timeout: 5000 }), signal)
    if (info === null) return false
    if (!isPlainObject(info) || info['group_no'] !== group || !Number.isInteger(info['status'])) {
      throw new OctoError('invalid_directory_response')
    }
    if (info['status'] === 1) this.#rememberChannelName(2, group, info['name'])
    return info['status'] === 1
  }

  #directoryThread(row: unknown, group: string): { readonly channel_type: 5; readonly channel_id: string } {
    if (!isPlainObject(row)) throw new OctoError('invalid_directory_response')
    const scope = ruleScope(5, row['channel_id'])
    if (
      !scope
      || row['group_no'] !== group
      || scope.group !== group
      || row['short_id'] !== scope.thread
      || row['channel_type'] !== 5
      || row['status'] !== 1
    ) {
      throw new OctoError('invalid_directory_response')
    }
    const channelId = row['channel_id'] as string
    this.#rememberChannelName(5, channelId, row['name'])
    return { channel_type: 5, channel_id: channelId }
  }

  async #directoryThreads(
    group: string,
    page: number,
    size: number,
    signal?: AbortSignal,
  ): Promise<{ readonly routes: Array<{ readonly channel_type: 5; readonly channel_id: string }>; readonly nextPage: number | null }> {
    const query = new URLSearchParams({ page_index: String(page), page_size: String(size) }).toString()
    const path = `/v1/bot/groups/${encodeURIComponent(group)}/threads?${query}`
    const data = await this.#singleflight.do(`GET:${path}`, shared => this.requestRaw(path, undefined, shared, { timeout: 5000 }), signal)
    const offset = (page - 1) * size
    if (
      !isPlainObject(data)
      || typeof data['count'] !== 'number'
      || !Number.isSafeInteger(data['count'])
      || data['count'] < 0
      || data['count'] > MAX_DIRECTORY_PAGES * DIRECTORY_PAGE_SIZE
      || !Array.isArray(data['list'])
      || data['list'].length !== Math.max(0, Math.min(size, data['count'] - offset))
    ) {
      throw new OctoError('invalid_directory_response')
    }
    const seen = new Set<string>()
    const routes = data['list'].map((row) => {
      const route = this.#directoryThread(row, group)
      if (seen.has(route.channel_id)) throw new OctoError('invalid_directory_response')
      seen.add(route.channel_id)
      return route
    })
    return { routes, nextPage: offset + data['list'].length < data['count'] ? page + 1 : null }
  }

  async inboxDirectoryAccess(
    config: OctoBotConfig,
    route: { readonly channel_type: ChannelType; readonly channel_id: string },
    signal?: AbortSignal,
    bypassCache = false,
  ): Promise<boolean> {
    const { channel_type: type, channel_id: id } = route
    const scope = ruleScope(type, id)
    if (
      !isDirectoryBot(config, this.#token)
      || !scope
      || !DIRECTORY_GROUP_RE.test(scope.group)
      || !(config.channelPolicy === 'joined' || (type === 2 ? config.groups?.has(id) : config.threads?.has(id)))
    ) {
      return false
    }
    const [parentOk, , detail] = await Promise.all([
      this.#directoryParent(config, scope.group, signal, bypassCache),
      this.#directoryThreads(scope.group, 1, 1, signal),
      type === 5 && scope.thread
        ? this.#singleflight.do(
          `GET:/v1/bot/groups/${encodeURIComponent(scope.group)}/threads/${scope.thread}`,
          () => this.requestRaw(`/v1/bot/groups/${encodeURIComponent(scope.group)}/threads/${scope.thread}`, undefined, signal, { timeout: 5000 }),
        )
        : Promise.resolve(undefined),
    ])
    if (!parentOk) return false
    if (type === 5) {
      if (detail === null) return false
      if (!isPlainObject(detail) || detail['status'] !== 1) {
        if (!isPlainObject(detail) || !Number.isInteger(detail['status'])) {
          throw new OctoError('invalid_directory_response')
        }
        return false
      }
      if (this.#directoryThread(detail, scope.group).channel_id !== id) {
        throw new OctoError('invalid_directory_response')
      }
    }
    return true
  }

  async #directoryPreference(group: string, signal?: AbortSignal): Promise<boolean> {
    const path = `/v1/bot/groups/${encodeURIComponent(group)}/mention_pref`
    const pref = await this.#singleflight.do(`GET:${path}`, () => this.requestRaw(path, undefined, signal, { timeout: 3000 }))
    if (!isPlainObject(pref)) throw new OctoError('invalid_directory_response')
    const effective = pref['effective'] ?? pref['no_mention']
    const allowNo = pref['group_allow_no_mention']
    if (
      ![true, false, 0, 1].includes(effective as boolean | number)
      || (allowNo !== undefined && ![true, false, 0, 1].includes(allowNo as boolean | number))
    ) {
      throw new OctoError('invalid_directory_response')
    }
    return isTruthyFlag(effective) && (allowNo === undefined || isTruthyFlag(allowNo))
  }

  async inboxDirectoryPage(
    config: OctoBotConfig,
    group: string,
    page: number,
    signal?: AbortSignal,
  ): Promise<{ readonly routes: Array<{ readonly channel_type: 2 | 5; readonly channel_id: string }>; readonly nextPage: number | null }> {
    if (!DIRECTORY_GROUP_RE.test(group) || !Number.isSafeInteger(page) || page < 1 || page > MAX_DIRECTORY_PAGES) {
      throw new OctoError('invalid_directory_scope')
    }
    const empty = { routes: [], nextPage: null }
    if (!isDirectoryEligible(config, this.#token) || !isDirectoryGroupAllowed(config, group)) return empty
    const [parentOk, prefOk] = await Promise.all([
      this.#directoryParent(config, group, signal),
      this.#directoryPreference(group, signal),
    ])
    if (!parentOk || !prefOk) return empty
    const result = await this.#directoryThreads(group, page, DIRECTORY_PAGE_SIZE, signal)
    const routes: Array<{ readonly channel_type: 2 | 5; readonly channel_id: string }> = result.routes.filter(
      (route) => config.channelPolicy === 'joined' || config.threads?.has(route.channel_id) === true,
    )
    if (page === 1 && (config.channelPolicy === 'joined' || config.groups?.has(group) === true)) {
      routes.unshift({ channel_type: 2, channel_id: group })
    }
    return { routes, nextPage: result.nextPage }
  }

  // --- History & Inbox Sync ---

  async recentMessages(
    config: OctoBotConfig,
    route: {
      readonly channel_type: ChannelType
      readonly channel_id: string
      readonly since_ms?: number
      readonly prefix_since_ms?: number
      readonly prefix_until_seq?: number
    },
    before: number | undefined,
    signal?: AbortSignal,
    quoteId?: string,
  ): Promise<{ readonly rows: RecentMessageRow[]; readonly more: boolean }> {
    const { channel_type: type, channel_id: id } = route
    if (type === 1 ? (!validUid(id) || id.includes('@')) : !ruleScope(type, id)) {
      throw new OctoError('invalid_history_scope')
    }
    const end = channelSequence(before)
    const hasBounds = 'since_ms' in route || 'prefix_since_ms' in route || 'prefix_until_seq' in route
    const bounds = hasBounds ? parseRecoveryBounds(route) : undefined
    if (config.botKind === 'app' && type !== 1) throw new OctoError('invalid_history_scope')
    if (end === 1) return { rows: [], more: false }
    const data = await this.requestRaw('/v1/bot/messages/sync', JSON.stringify({
      channel_type: type,
      channel_id: id,
      start_message_seq: end ? end - 1 : 0,
      end_message_seq: 0,
      pull_mode: 0,
      limit: 20,
    }), signal, { timeout: 4500 })
    if (!isPlainObject(data) || (data['messages'] !== null && !Array.isArray(data['messages']))) {
      throw new OctoError('invalid_history_response')
    }
    const rawMessages = (data['messages'] as unknown[] | null) ?? []
    const rows: RecentMessageRow[] = []
    const seenSeq = new Set<number>()
    const seenId = new Set<string>()
    for (const item of rawMessages.slice(0, 60)) {
      if (!isPlainObject(item)) continue
      const seq = channelSequence(item['message_seq'])
      const messageId = decimalId(item['message_id'])
      if (
        !seq
        || (end && seq >= end)
        || !messageId
        || seenId.has(messageId)
        || seenSeq.has(seq)
        || (item['channel_type'] != null && item['channel_type'] !== type)
        || (type !== 1 && item['channel_id'] != null && item['channel_id'] !== id)
        || (type === 1 && item['from_uid'] !== id && item['from_uid'] !== config.botUid)
        || [
          item['revoke'],
          item['revoked'],
          item['is_deleted'],
          isPlainObject(item['extra']) ? item['extra']['revoke'] : undefined,
          isPlainObject(item['message_extra']) ? item['message_extra']['revoke'] : undefined,
        ].some(isTruthyFlag)
      ) {
        continue
      }
      const since = bounds ? recoverySince(bounds, seq) : 0
      const ts = item['timestamp']
      if (since > 0 && (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0 || ts * 1000 > this.#now() + 300_000 || ts * 1000 <= since)) {
        continue
      }
      if (config.botKind === 'app') {
        if (!this.#appMessageVerifier) throw new OctoError('invalid_history_scope')
        const verified = await this.#appMessageVerifier({ channel_id: id, channel_type: 1 }, id, messageId, signal)
        if (verified.text.trim()) {
          rows.push({
            seq: verified.message_seq,
            messageId,
            sender: verified.from_uid,
            text: Array.from(verified.text).slice(0, 280).join(''),
            ...(messageId === quoteId ? { quote: { type: verified.type, truncated: Array.from(verified.text).length > 280 } } : {}),
          })
        }
        seenSeq.add(seq)
        seenId.add(messageId)
        continue
      }
      let payload: unknown = item['payload']
      if (typeof payload === 'string') {
        if (payload.length > 120_000) continue
        try {
          payload = readJson(payload.trimStart().startsWith('{') ? payload : Buffer.from(payload, 'base64').toString('utf8'))
        } catch {
          continue
        }
      }
      if (!isPlainObject(payload) || payload['event'] != null || !matchesMessageSpace(config, payload)) continue
      const content = normalizeOctoContent(payload)
      if (!content?.text.trim()) continue
      seenSeq.add(seq)
      seenId.add(messageId)
      const quote = messageId === quoteId ? normalizeOctoContent(payload, { historyQuote: true }) : undefined
      const quoteText = quote ? Array.from(quote.text) : undefined
      rows.push({
        seq,
        messageId,
        sender: validUid(item['from_uid']) ? item['from_uid'] : 'unknown',
        text: Array.from(content.text).slice(0, 280).join(''),
        ...(quote && quoteText ? {
          quote: {
            name: typeof item['from_name'] === 'string' ? item['from_name'].trim().slice(0, 80) : undefined,
            type: typeof payload['type'] === 'number' ? payload['type'] : undefined,
            text: quoteText.slice(0, 280).join(''),
            media: quote.media,
            truncated: quote.truncated || quoteText.length > 280,
          },
        } : {}),
      })
    }
    return {
      rows: rows.sort((a, b) => a.seq - b.seq).slice(-20),
      more: isTruthyFlag(data['more']) || rawMessages.length >= 20,
    }
  }

  async inboxPage(
    config: OctoBotConfig,
    route: {
      readonly channel_type: ChannelType
      readonly channel_id: string
      readonly directory_all?: number
      readonly prefix_until_seq?: number
      readonly since_ms?: number
      readonly prefix_since_ms?: number
    },
    start: number,
    through: number | null | undefined,
    signal?: AbortSignal,
  ): Promise<{
    readonly last: number
    readonly count: number
    readonly messages: AdmittedMessage[]
    readonly observed: string[]
    readonly suppressed: string[]
    readonly skippedThrough?: number
    readonly scannedThrough?: number
  }> {
    const { channel_type: type, channel_id: id } = route
    if (
      (type === 1 ? (!validUid(id) || id.includes('@')) : !ruleScope(type, id))
      || !Number.isInteger(start)
      || start < 0
      || start > 0xffffffff
      || (through != null && (!channelSequence(through) || start > through))
    ) {
      throw new OctoError('invalid_inbox_scope')
    }
    const app = this.#token.startsWith('app_')
    if (app && (type !== 1 || id === config.botUid || !this.#appMessageVerifier || !(await this.#appHuman(id, signal)))) {
      throw new OctoError('app_inbox_access_denied')
    }
    const prefix = channelSequence(route.prefix_until_seq) ?? 0
    const latest = through == null
    const all = type !== 1 && route.directory_all === 1
    const readsPrefix = type !== 1 && !all && !latest && prefix > 0 && start <= prefix
    const pageThrough = readsPrefix ? Math.min(through, prefix) : through
    if (all || readsPrefix) {
      const skip = () => ({ last: 0, count: 0, messages: [] as AdmittedMessage[], observed: [] as string[], suppressed: [] as string[], skippedThrough: pageThrough ?? undefined })
      if (!isDirectoryEligible(config, this.#token)) {
        if (readsPrefix) return skip()
        throw new OctoError('directory_preference_denied')
      }
      const scope = ruleScope(type, id)
      const [accessOk, prefOk] = await Promise.all([
        this.inboxDirectoryAccess(config, route, signal),
        scope ? this.#directoryPreference(scope.group, signal) : Promise.resolve(false),
      ])
      if (!accessOk) {
        if (readsPrefix) return skip()
        throw new OctoError('directory_access_denied')
      }
      if (!prefOk) {
        if (readsPrefix) return skip()
        throw new OctoError('directory_preference_denied')
      }
    }
    const data = await this.requestRaw('/v1/bot/messages/sync', JSON.stringify({
      channel_type: type,
      channel_id: id,
      start_message_seq: latest ? 0 : start,
      end_message_seq: latest || pageThrough === 0xffffffff || pageThrough == null ? 0 : pageThrough + 1,
      pull_mode: latest ? 0 : 1,
      limit: latest ? 1 : 100,
    }), signal, { timeout: 8000 })
    if (
      !isPlainObject(data)
      || (data['messages'] !== null && !Array.isArray(data['messages']))
      || (Array.isArray(data['messages']) && data['messages'].length > (latest ? 1 : 100))
    ) {
      throw new OctoError('invalid_inbox_response')
    }
    const rawRows = (data['messages'] as unknown[] | null) ?? []
    const seen = new Set<number>()
    const ids = new Set<string>()
    const messages: AdmittedMessage[] = []
    const suppressed: string[] = []
    let last = 0
    for (const row of rawRows) {
      if (!isPlainObject(row)) throw new OctoError('invalid_inbox_response')
      const seq = channelSequence(row['message_seq'])
      const messageId = decimalId(row['message_id'])
      if (
        !seq
        || !messageId
        || seen.has(seq)
        || ids.has(messageId)
        || (!latest && pageThrough != null && (seq < start || seq > pageThrough))
        || (row['channel_type'] != null && row['channel_type'] !== type)
        || (type !== 1 && row['channel_id'] != null && row['channel_id'] !== id)
        || (type === 1 && row['from_uid'] !== id && row['from_uid'] !== config.botUid)
      ) {
        throw new OctoError('invalid_inbox_response')
      }
      seen.add(seq)
      ids.add(messageId)
      last = Math.max(last, seq)
      if (latest) continue
      const effectiveSince = recoverySince(route, seq)
      if (effectiveSince > 0) {
        const ts = row['timestamp']
        if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0 || ts * 1000 > this.#now() + 300_000) {
          throw new OctoError('invalid_inbox_timestamp')
        }
        if (ts * 1000 <= effectiveSince) {
          suppressed.push(messageId)
          continue
        }
      }
      const extra = isPlainObject(row['extra']) ? row['extra'] : undefined
      const msgExtra = isPlainObject(row['message_extra']) ? row['message_extra'] : undefined
      if ([row['revoke'], row['revoked'], row['is_deleted'], extra?.['revoke'], msgExtra?.['revoke']].some(isTruthyFlag)) {
        suppressed.push(messageId)
        continue
      }
      let payload: unknown = msgExtra?.['content_edit'] ?? extra?.['content_edit'] ?? row['payload']
      if (typeof payload === 'string') {
        if (payload.length > 120_000) {
          suppressed.push(messageId)
          continue
        }
        try {
          payload = readJson(payload.trimStart().startsWith('{') ? payload : Buffer.from(payload, 'base64').toString('utf8'))
        } catch {
          suppressed.push(messageId)
          continue
        }
      }
      const m = admit({
        message: {
          message_id: messageId,
          message_seq: seq,
          from_uid: row['from_uid'],
          channel_type: type,
          channel_id: id,
          payload,
          timestamp: row['timestamp'],
        },
      }, config)
      if (m) {
        if (app && this.#appMessageVerifier) {
          const verified = await this.#appMessageVerifier({ channel_type: 1, channel_id: id }, id, messageId, signal)
          if (verified.message_seq !== seq || verified.from_uid !== row['from_uid']) {
            throw new OctoError('invalid_inbox_response')
          }
        }
        if (type !== 1 && isDirectoryRange(route, seq)) {
          m.directoryRecovery = parseRecoveryBounds(route)
        }
        messages.push(m)
      } else {
        suppressed.push(messageId)
      }
    }
    return {
      last,
      messages: messages.sort((a, b) => (a.messageSeq ?? 0) - (b.messageSeq ?? 0)),
      count: seen.size,
      observed: [...ids],
      suppressed,
      ...(!latest && through != null && pageThrough != null && pageThrough < through && !seen.size
        ? { scannedThrough: pageThrough }
        : {}),
    }
  }

  // --- Events, ACK, Messaging, Progress, Presence, Voice ---

  async events(signal?: AbortSignal, cursor = '0', options: { readonly wait?: number } = {}): Promise<unknown[]> {
    const started = this.#now()
    if (cursor !== '0' && !decimalId(cursor)) throw new OctoError('invalid_event_id')
    const wait = options.wait ?? this.wait
    if (!Number.isInteger(wait) || wait < 0 || wait > 30) throw new OctoError('invalid_event_wait')
    const result = await this.requestRaw(
      '/v1/bot/events',
      `{"event_id":${cursor},"limit":20,"wait":${JSON.stringify(wait)}}`,
      signal,
      { timeout: (wait + 10) * 1000 },
    )
    if (!isPlainObject(result) || result['status'] !== 1 || (result['results'] !== null && !Array.isArray(result['results']))) {
      throw new OctoError('invalid_events_response')
    }
    const batch = (result['results'] as unknown[] | null) ?? []
    if (!batch.length && this.#now() - started < 750) {
      await delay(750, undefined, { signal })
    }
    return batch.map((event) => {
      if (!isPlainObject(event)) return event
      const message = event['message']
      if (
        !isPlainObject(message)
        || Object.hasOwn(event, 'event_type')
        || (isPlainObject(message['payload']) && message['payload']['event'] != null)
        || Object.hasOwn(message, 'channel_type')
        || Object.hasOwn(message, 'channel_id')
        || !validUid(message['from_uid'])
      ) {
        return event
      }
      return { ...event, message: { ...message, channel_type: 1, channel_id: message['from_uid'] } }
    })
  }

  async ack(id: string, signal?: AbortSignal): Promise<void> {
    if (!decimalId(id)) throw new OctoError('invalid_event_id')
    const result = await this.requestRaw(`/v1/bot/events/${id}/ack`, '{}', signal)
    if (!isPlainObject(result) || result['status'] !== 200) throw new OctoError('invalid_ack_response')
  }

  send(
    recipient: string,
    text: string,
    signal?: AbortSignal,
    channelType: ChannelType = 1,
    replyTo?: unknown,
    mention?: unknown,
  ): Promise<string> {
    return this.sendPayload(
      { channel_id: recipient, channel_type: channelType },
      { type: 1, content: text, ...(mention !== undefined ? { mention } : {}) },
      signal,
      replyTo,
    )
  }

  async sendPayload(
    route: { readonly channel_id: string; readonly channel_type: ChannelType },
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    replyTo?: unknown,
  ): Promise<string> {
    if (![1, 2, 5].includes(route.channel_type)) throw new OctoError('invalid_channel_type')
    const reply = isPlainObject(replyTo)
      && decimalId(replyTo['message_id'])
      && channelSequence(replyTo['message_seq'])
      && validUid(replyTo['from_uid'])
      && typeof replyTo['from_name'] === 'string'
      && replyTo['from_name'].trim()
      && isPlainObject(replyTo['payload'])
      && replyTo['payload']['type'] === 1
      && typeof replyTo['payload']['content'] === 'string'
      && replyTo['payload']['content'].trim()
      ? replyTo
      : undefined
    const result = await this.requestRaw('/v1/bot/sendMessage', JSON.stringify({
      channel_id: route.channel_id,
      channel_type: route.channel_type,
      payload: reply ? { ...payload, reply } : payload,
    }), signal)
    const sent = isPlainObject(result) ? decimalId(result['message_id']) : undefined
    if (!sent) throw new OctoError('send_result_unconfirmed')
    return sent
  }

  async progressCard(
    route: { readonly channel_id: string; readonly channel_type: ChannelType },
    frame: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string> {
    const result = await this.requestRaw('/v1/bot/sendMessage', JSON.stringify({
      ...route,
      client_msg_no: randomUUID().replaceAll('-', ''),
      payload: { type: 17, ...frame },
    }), signal, { timeout: 2500 })
    const id = isPlainObject(result) ? decimalId(result['message_id']) : undefined
    if (!id) throw new OctoError('card_send_unconfirmed')
    return id
  }

  async editProgress(
    route: { readonly channel_id: string; readonly channel_type: ChannelType },
    id: string,
    frame: Record<string, unknown>,
    seq: number,
    transient: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const update = { card_seq: seq, ...(transient ? { transient: true } : {}) }
    const body = JSON.stringify({
      ...route,
      message_id: id,
      ...(frame['template_ref']
        ? { ...frame, ...update }
        : { content_edit: JSON.stringify({ type: 17, ...frame, ...update }) }),
    })
    if (transient) await this.requestRaw('/v1/bot/message/edit', body, signal, { timeout: 2500 })
    else await this.#recoverOnce('/v1/bot/message/edit', body, signal, 2500)
  }

  async typing(route: { readonly channel_id: string; readonly channel_type: ChannelType }, signal?: AbortSignal): Promise<void> {
    await this.requestRaw('/v1/bot/typing', JSON.stringify(route), signal, { timeout: 2000 })
  }

  async heartbeat(signal?: AbortSignal): Promise<void> {
    await this.requestRaw('/v1/bot/heartbeat', '{}', signal, { timeout: 5000 })
  }

  async readReceipt(
    route: { readonly channel_id: string; readonly channel_type: ChannelType },
    messageId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!decimalId(messageId)) return
    await this.requestRaw('/v1/bot/readReceipt', JSON.stringify({ ...route, message_ids: [messageId] }), signal, { timeout: 2000 })
  }

  async transcribe(
    attachment: { readonly bytes: Uint8Array; readonly mime: string; readonly name?: string },
    mode: 'append' | 'edit',
    signal?: AbortSignal,
  ): Promise<{ readonly text: string; readonly mode: 'append' | 'edit' }> {
    if (!this.#token.startsWith('bf_')) throw new OctoError('voice_requires_user_bot')
    if (
      (mode !== 'append' && mode !== 'edit')
      || !(attachment.bytes instanceof Uint8Array)
      || !attachment.bytes.byteLength
      || attachment.bytes.byteLength > 16 * 1024 * 1024
      || !/^audio\/[a-z0-9][a-z0-9.+_-]{0,70}$/i.test(attachment.mime)
    ) {
      throw new OctoError('invalid_voice_attachment')
    }
    const baseName = (typeof attachment.name === 'string' ? attachment.name.split(/[/\\]/).at(-1) ?? '' : '')
      .replace(/[\x00-\x1f\x7f"<>]/g, '_')
      .slice(0, 160)
    const form = new FormData()
    form.set('audio', new Blob([new Uint8Array(attachment.bytes)], { type: attachment.mime }), baseName || 'recording')
    form.set('mode', mode)
    const result = await this.requestRaw('/v1/bot/voice/transcribe', form, signal, {
      multipart: true,
      timeout: 60_000,
      invalidResponseCode: 'invalid_voice_transcript',
    })
    if (
      !isPlainObject(result)
      || typeof result['text'] !== 'string'
      || !result['text'].trim()
      || result['text'].length > 24_000
      || (result['status'] != null && result['status'] !== 200)
    ) {
      throw new OctoError('invalid_voice_transcript')
    }
    return { text: result['text'], mode }
  }

  /**
   * Read group/thread rule documents with 10s TTL cache + Singleflight.
   * For thread with `inherit-group`, fetches both thread and parent in parallel
   * via Promise.all, while preserving fail-closed behavior if thread read fails.
   */
  async rules(
    type: ChannelType,
    address: string,
    threadRuleMode: 'thread-only' | 'inherit-group',
    signal?: AbortSignal,
    options?: { readonly bypassCache?: boolean },
  ): Promise<RuleDocument[]> {
    const scope = ruleScope(type, address)
    if (!scope) throw new OctoError('invalid_rule_scope')
    const bypass = options?.bypassCache === true
    if (!scope.thread) {
      return [await this.#cachedRuleDoc('group', scope.group, undefined, signal, bypass)]
    }
    if (threadRuleMode === 'inherit-group') {
      const [threadResult, groupResult] = await Promise.allSettled([
        this.#cachedRuleDoc('thread', scope.group, scope.thread, signal, bypass),
        this.#cachedRuleDoc('group', scope.group, undefined, signal, bypass),
      ])
      // Fail closed on thread error — never silently fall back to parent rules.
      if (threadResult.status === 'rejected') throw threadResult.reason
      if (groupResult.status === 'rejected') throw groupResult.reason
      return [groupResult.value, threadResult.value]
    }
    return [await this.#cachedRuleDoc('thread', scope.group, scope.thread, signal, bypass)]
  }
}

/**
 * Pure inbound event admission filter (no webhook commands, only safe slash commands).
 */
export function admit(event: unknown, config: OctoBotConfig): AdmittedMessage | undefined {
  if (!isPlainObject(event)) return undefined
  const message = event['message']
  if (!isPlainObject(message)) return undefined
  const sender = message['from_uid']
  const payload = message['payload']
  const messageId = decimalId(message['message_id'])
  const rawType = message['channel_type']
  if (rawType !== 1 && rawType !== 2 && rawType !== 5) return undefined
  const channelType: ChannelType = rawType
  const channelId = channelType === 1 ? sender : message['channel_id']
  if (
    !messageId
    || event['event_type']
    || !isPlainObject(payload)
    || payload['event'] != null
    || !permitsRoute(config, sender, channelType, channelId)
    || !matchesMessageSpace(config, payload)
  ) {
    return undefined
  }
  const content = normalizeOctoContent(payload, { allowFiles: config.allowFiles === true, historyQuote: false })
  if (!content) return undefined
  const { text, attachment, attachments, parts } = content
  const messageSeq = channelSequence(message['message_seq'])
  const replyObj = isPlainObject(payload['reply']) ? payload['reply'] : undefined
  const replyPayload = replyObj && isPlainObject(replyObj['payload']) ? replyObj['payload'] : undefined
  const quoteId = replyPayload && Number.isInteger(replyPayload['type'])
    ? undefined
    : decimalId(replyObj?.['message_id'])

  let ambient = false
  let mention: Record<string, unknown> | undefined
  if (channelType !== 1) {
    const rawMention = payload['mention']
    if (rawMention != null && !isPlainObject(rawMention)) return undefined
    if (rawMention) {
      if ([rawMention['all'], rawMention['ais'], rawMention['humans']].some(isTruthyFlag)) return undefined
      if (rawMention['uids'] != null && !Array.isArray(rawMention['uids'])) return undefined
      if (rawMention['entities'] != null && !Array.isArray(rawMention['entities'])) return undefined
      const entities = ((rawMention['entities'] as unknown[] | undefined) ?? [])
        .slice(0, 100)
        .flatMap((entry) => (isPlainObject(entry) && validUid(entry['uid']) ? [entry['uid']] : []))
      const uids = ((rawMention['uids'] as unknown[] | undefined) ?? [])
        .slice(0, 100)
        .filter((u): u is string => typeof u === 'string')
      const targets = [...new Set(entities.length ? entities : uids)]
      mention = { ...rawMention, uids: targets }
      if (!targets.includes(config.botUid)) {
        if (config.mentionPolicy !== 'octo' || targets.length || /(?:^|\s)[@＠]\S/u.test(text)) return undefined
        ambient = true
      }
    } else {
      if (config.mentionPolicy !== 'octo' || /(?:^|\s)[@＠]\S/u.test(text)) return undefined
      ambient = true
    }
  }

  const command = payload['type'] === 1
    ? parseSafeSlashCommand(text, config, {
      routeAllowed: true,
      channelType,
      hasAttachments: Boolean(attachment || attachments?.length || parts?.some((p) => p.media !== undefined)),
      actorApproved: sender === config.ownerUid || config.allowed.has(sender as string),
      isBotOwner: sender === config.ownerUid,
      botUid: config.botUid,
      mention,
    })
    : { kind: 'text' as const }
  if (command.kind === 'blocked' || (command.kind === 'command' && payload['type'] !== 1)) {
    return undefined
  }
  const ts = message['timestamp']
  return {
    messageId,
    sender: sender as string,
    text,
    channelId: channelId as string,
    channelType,
    ambient,
    ...(command.command === 'stop' && typeof ts === 'number' && Number.isSafeInteger(ts) && ts > 0
      ? { stopSentAt: ts }
      : {}),
    ...(messageSeq ? { messageSeq } : {}),
    ...(quoteId ? { quoteId } : {}),
    ...(attachment ? { attachment } : {}),
    ...(attachments ? { attachments } : {}),
    ...(parts ? { parts } : {}),
    ...(command.kind === 'command' && command.command ? { command: command.command } : {}),
    ...(command.kind === 'command' && command.arg !== undefined ? { commandArg: command.arg } : {}),
  }
}

/** WS and event recovery must persist the same media indices and quote boundaries. */
export function admittedJobMessage(admitted: AdmittedMessage) {
  const { messageId, sender, text, channelType, channelId, ambient, messageSeq,
    command, commandArg, quoteId, parts, directoryRecovery } = admitted
  const attachments = admitted.attachments ?? (admitted.attachment ? [admitted.attachment] : undefined)
  return {
    messageId, sender, text, channelType, channelId, ambient, messageSeq,
    metadata: { command, commandArg, quoteId, attachments, parts, directoryRecovery },
  }
}
