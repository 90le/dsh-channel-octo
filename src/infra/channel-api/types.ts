/**
 * Shared types, helpers, and error taxonomy for the v3.0 declarative Channel-API.
 * Zero webhooks, zero OBO send, zero deferred forms.
 */
import type { BotKind, ChannelType, Schema } from '../../contracts/index.ts'
import { isPlainObject, isTruthyFlag, validUid } from '../octo/index.ts'

export const MAX_MEMBERS = 1000
export const MAX_ROWS = 50
export const SEARCH_TIME_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/

export const errorHints: Readonly<Record<string, string>> = Object.freeze({
  account_configuration_changed: 'Account configuration changed; pending operation stopped without retrying.',
  private_operation_required: 'This operation is available only in a private DM with the Bot.',
  shared_topic_target_required: 'Select another active topic under the same parent group.',
  shared_topic_operator_required: 'Requester lacks shared-topic send authorization.',
  requester_not_topic_member: 'Requester must be a current member of source and target topics.',
  bot_not_topic_member: 'Bot must be a current member of source and target topics.',
  invalid_target_response: 'Target channel metadata failed validation.',
  thread_not_active: 'Topic is archived or unavailable.',
  private_search_required: 'Cross-channel authorized search is DM-only.',
  delegated_search_unavailable: 'Server did not confirm delegated search support.',
  delegated_search_denied: 'Delegated search permission denied by Octo.',
  delegated_target_not_allowed: 'Target group/topic is outside the configured Space or route policy.',
  search_continuation_invalid: 'Continuation handle expired or does not match this user and query.',
  api_permission_denied: 'Octo denied this bot credential for the requested operation.',
  api_authentication_failed: 'Reconnect with a valid bot credential.',
  api_invalid_request: 'Octo rejected the request arguments.',
  api_not_found: 'Endpoint or resource not found.',
  api_method_not_allowed: 'HTTP method not supported by this server.',
  api_conflict: 'Resource changed; refresh before retrying.',
  api_rate_limited: 'Rate limited by Octo; no automatic retry attempted.',
  api_server_error: 'Octo reported an internal server error.',
  api_request_failed: 'Request failed.',
  api_disabled: 'Feature is disabled on this Octo server.',
  api_unavailable: 'Feature or upstream service is unavailable.',
  api_unsupported: 'Operation is unsupported for this bot kind or server capability.',
  api_search_not_found: 'Search anchor not found in this visible conversation.',
  api_search_depth_exceeded: 'Search cursor exceeded server depth limit.',
  requester_admin_required: 'Requester must be group owner or administrator.',
  identity_outside_channel: 'UID is not currently visible in this conversation.',
  owner_dm_required: 'Operation requires the verified bot owner DM.',
  owner_identity_required: 'Verified bot owner identity is required.',
  requester_owner_required: 'Only the verified bot owner can perform this operation.',
  human_member_required: 'Only live human members of the configured Space are allowed.',
  protected_member: 'Cannot remove the calling bot or a group owner/administrator.',
  bot_permission_required: 'Bot must be thread creator or current group owner/administrator.',
  mutation_permission_changed: 'Live membership or role changed before write; aborted.',
  mutation_unconfirmed: 'Server did not confirm the write; inspect before retrying.',
  unsupported_bot_endpoint: 'No reviewed bot-token endpoint exists for this operation.',
  thread_rules_clear_unsupported: 'Blank topic rules are rejected by Octo.',
  unsafe_mention_label: 'Member display name resembles a broadcast or contains @.',
  invalid_mention_target: 'Broadcast sentinel UIDs cannot be used as individual mention targets.',
  explicit_confirmation_required: 'Explicit confirmation flag is required.',
  files_disabled: 'File handling is disabled for this account.',
})

export class ChannelApiError extends Error {
  readonly code: string

  constructor(code: string, hint = '') {
    const baseHint = Object.hasOwn(errorHints, code) ? errorHints[code] : undefined
    super(code + (baseHint ? `: ${baseHint}` : '') + (hint ? ` ${hint}` : ''))
    this.name = 'ChannelApiError'
    this.code = code
  }
}

export function fail(code: string): never {
  throw new ChannelApiError(code)
}

const STATUS_ERRORS = new Map<number, string>([
  [400, 'api_invalid_request'],
  [401, 'api_authentication_failed'],
  [403, 'api_permission_denied'],
  [404, 'api_not_found'],
  [405, 'api_method_not_allowed'],
  [409, 'api_conflict'],
  [413, 'api_invalid_request'],
  [429, 'api_rate_limited'],
])

export function statusError(status: unknown): string {
  if (typeof status === 'number') {
    const mapped = STATUS_ERRORS.get(status)
    if (mapped) return mapped
    if (Number.isInteger(status) && status >= 500 && status <= 599) return 'api_server_error'
  }
  return 'api_request_failed'
}

export type RequestFn = (
  path: string,
  body?: BodyInit | null,
  signal?: AbortSignal,
  options?: {
    readonly method?: string
    readonly timeout?: number
    readonly auth?: boolean
    readonly multipart?: boolean
    readonly invalidResponseCode?: string
  },
) => Promise<unknown>

export interface ChannelApiConfig {
  readonly botUid: string
  readonly spaceId: string | null
  readonly botKind?: BotKind
  readonly ownerUid?: string
  readonly senderPolicy?: 'octo' | 'allowlist'
  readonly channelPolicy?: 'joined' | 'allowlist'
  readonly mentionPolicy?: 'required' | 'octo'
  readonly transport?: 'websocket' | 'events'
  readonly allowFiles?: boolean
  readonly allowed?: Iterable<string>
  readonly groups?: Iterable<string>
  readonly threads?: Iterable<string>
}

export interface InternalChannelConfig {
  readonly botUid: string
  readonly spaceId: string | null
  readonly botKind: BotKind
  readonly senderPolicy: 'octo' | 'allowlist'
  readonly channelPolicy: 'joined' | 'allowlist'
  readonly mentionPolicy: 'required' | 'octo'
  readonly transport: 'websocket' | 'events' | undefined
  readonly allowFiles: boolean
  readonly allowed: ReadonlySet<string>
  readonly groups: ReadonlySet<string>
  readonly threads: ReadonlySet<string>
}

export interface ChannelApiRuntime {
  readonly authorizeSharedSend?: () => boolean
  readonly richtextActive?: () => boolean
  readonly authorizeRichtext?: (signal: AbortSignal) => Promise<boolean> | boolean
  readonly registryActive?: () => boolean
  readonly authorizeRegistry?: (signal: AbortSignal) => Promise<boolean> | boolean
  readonly prepareFile?: (
    path: string,
    authorize: () => Promise<unknown>,
    signal: AbortSignal,
  ) => Promise<{
    readonly type: number
    readonly url: string
    readonly name: string
    readonly size: number
    readonly width?: number
    readonly height?: number
  }>
}

export interface OpRoute {
  readonly channel_id: string
  readonly channel_type: ChannelType
}

export interface OpScope {
  readonly route: OpRoute
  readonly group?: string
  readonly thread?: string
  readonly root?: string
}

export interface MemberRow {
  readonly uid: string
  readonly name: string
  readonly robot: 0 | 1
  readonly role: 0 | 1 | 2
}

export interface GroupInfo {
  readonly group_no: string
  readonly name: string
  readonly notice: string
  readonly status: 0 | 1 | 2
}

export interface ThreadInfo {
  readonly group_no: string
  readonly short_id: string
  readonly channel_id: string
  readonly channel_type: 5
  readonly name: string
  readonly creator_uid: string
  readonly status: 1 | 2
}

export interface ResolvedAccess {
  readonly rows?: MemberRow[]
  readonly actor?: MemberRow
  readonly bot?: MemberRow
  readonly group?: GroupInfo
}

export interface OpAuditReceipt {
  readonly operation: string
  readonly botKind: BotKind
  readonly channelType: ChannelType
  readonly mutating: boolean
  readonly ok: boolean
  readonly code?: string
  readonly durationMs: number
  readonly ts: number
}

export type OpScopeRequirement = 'any' | 'dm' | 'group' | 'group_or_thread' | 'owner_dm'

export interface OpDefinition<TInput = unknown, TOutput = unknown> {
  readonly name: string
  readonly description: string
  readonly botKinds: readonly BotKind[]
  readonly scope: OpScopeRequirement
  readonly mutating: boolean
  readonly requiresFiles?: boolean
  readonly requiresHostTools?: boolean
  readonly privateOnly?: boolean
  readonly ownerOnly?: boolean
  readonly sharedTopicSend?: boolean
  readonly skipDefaultAccess?: boolean
  readonly strictRead?: boolean
  readonly available?: boolean
  readonly unavailableReason?: string
  readonly input?: Schema<TInput>
  readonly handler: (ctx: OpHandlerContext<TInput>) => Promise<TOutput>
}

export interface ChannelServices {
  readonly config: InternalChannelConfig
  readonly getOwnerUid: () => string | undefined
  readonly request: RequestFn
  readonly verifyAccount?: (signal: AbortSignal) => Promise<{
    readonly botUid: string
    readonly spaceId: string | null
    readonly botKind?: BotKind
    readonly ownerUid?: string
  }>
  readonly isRevoked: () => boolean
  readonly searchContinuations: Map<string, { readonly query: string; readonly cursor: string; readonly expires: number }>
  readonly invalidateMembers?: (groupNo?: string) => void
  readonly invalidateRules?: (groupNo?: string, threadShortId?: string) => void
  call(path: string, body?: unknown, signal?: AbortSignal, method?: string, retainSendReceipt?: boolean): Promise<unknown>
  mutation(path: string, body?: unknown, signal?: AbortSignal, method?: string): Promise<unknown>
  resolveScope(route: OpRoute): OpScope
  membership(scope: OpScope, signal: AbortSignal): Promise<MemberRow[]>
  access(scope: OpScope, sender: string, mutating: boolean, signal: AbortSignal, strictRead?: boolean): Promise<ResolvedAccess>
  principal(target: string, signal: AbortSignal): Promise<'human' | 'user_bot'>
  readRulesDoc(path: string, signal: AbortSignal): Promise<{ readonly content: string; readonly version: number }>
  editRulesDoc(path: string, content: string, signal: AbortSignal, invalidateTarget?: { group: string; thread?: string }): Promise<{ readonly ok: true; readonly version: number }>
  threadPath(scope: OpScope, args: { readonly short_id?: string }): { readonly path: string; readonly selected: string }
  parseThread(raw: unknown, scope: OpScope, selected?: string): ThreadInfo
  listThreads(scope: OpScope, page: number, size: number, signal: AbortSignal): Promise<{ readonly threads: ThreadInfo[]; readonly total: number; readonly more: boolean }>
  currentReadScope(scope: OpScope, access: ResolvedAccess, signal: AbortSignal): Promise<string>
  visibleIdentities(scope: OpScope, sender: string, access: ResolvedAccess, signal: AbortSignal): Promise<Set<string>>
  requireOwnerDM(scope: OpScope, sender: string): void
  requireOwner(sender: string): void
  requireAdmin(scope: OpScope, access: ResolvedAccess): void
}

export interface OpHandlerContext<TInput = unknown> {
  readonly services: ChannelServices
  readonly route: OpRoute
  readonly scope: OpScope
  readonly sender: string
  readonly args: TInput
  readonly access: ResolvedAccess
  readonly signal: AbortSignal
  readonly runtime: ChannelApiRuntime | undefined
  readonly operation: string
}

export const flag = isTruthyFlag
export const isAdmin = (member: { readonly role?: number } | undefined): boolean =>
  member?.role === 1 || member?.role === 2

export function id(value: unknown): string | undefined {
  const s = typeof value === 'string'
    ? value
    : typeof value === 'number' && Number.isSafeInteger(value)
      ? String(value)
      : ''
  return /^[1-9]\d{0,18}$/.test(s) && BigInt(s) <= 9223372036854775807n ? s : undefined
}

export function seq(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffffffff
}

export function personUid(value: unknown): value is string {
  return validUid(value)
    && !/[:@]/.test(value)
    && !value.includes('____')
    && !['.', '..', 'all', 'all_bots', '-1', '-2', '-3'].includes(value.toLowerCase())
}

export function bareUid(value: string): string {
  return value.replace(/^s\d+_(.+)$/, '$1')
}

export function trimWhitespace(value: string): string {
  return value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')
}

export function boundedText(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return Array.from(value.slice(0, max * 2)).slice(0, max).join('').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
}

export function list(value: unknown, max: number): unknown[] {
  if (value === null) return []
  if (!Array.isArray(value)) fail('invalid_api_response')
  if (value.length > max) fail('response_limit_exceeded')
  return value
}

export function responseRows(raw: unknown, key: string, max: number, code: string): unknown[] {
  if (!isPlainObject(raw) || !Array.isArray(raw[key]) || raw[key].length > max) fail(code)
  return raw[key]
}

export function identityName(value: unknown): string {
  if (typeof value !== 'string' || value.length > 1000) fail('invalid_identity_response')
  return boundedText(value, 100)
}

export function displayWork<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    const allowed = new Set([
      'invalid_display_card',
      'display_card_sensitive_content',
      'display_card_unsafe_link',
      'display_card_unavailable',
      'display_card_limits_exceeded',
      'display_card_message_required',
      'invalid_richtext',
    ])
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : ''
    fail(allowed.has(code) ? code : 'invalid_arguments')
  }
}

export function isPlainData(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value)
}

export function safeJsonClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
