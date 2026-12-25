/**
 * Message, identity, search, authorized search, and target delivery operations.
 * Zero webhooks, zero OBO send, zero deferred forms.
 */
import { createHash, randomUUID } from 'node:crypto'
import { ChannelTypeSchema, DecimalIdSchema, s, UidSchema } from '../../../contracts/index.ts'
import { isPlainObject, normalizeOctoContent, officialApiErrorCode, ruleScope, validUid } from '../../octo/index.ts'
import { assertEditableDisplayCard, normalizeDisplayCard, renderDisplayCard } from '../cards-codec.ts'
import { defineOp, type ErasedOpDefinition } from '../registry.ts'
import {
  bareUid,
  boundedText,
  ChannelApiError,
  displayWork,
  fail,
  flag,
  id,
  identityName,
  isAdmin,
  list,
  MAX_MEMBERS,
  MAX_ROWS,
  personUid,
  responseRows,
  SEARCH_TIME_RE,
  seq,
  trimWhitespace,
  type ChannelServices,
  type MemberRow,
  type OpDefinition,
  type OpScope,
} from '../types.ts'

const IdentityUidSchema = s.string({ min: 1, max: 64, pattern: /^[A-Za-z0-9_.:@-]{1,64}$/ })
const SearchTimeSchema = s.string({ max: 35, pattern: SEARCH_TIME_RE })
const SearchFiltersSchema = s.object({
  sender_ids: s.optional(s.array(UidSchema, { min: 1, max: 50 })),
  sent_at_from: s.optional(SearchTimeSchema),
  sent_at_to: s.optional(SearchTimeSchema),
})
const AuthSearchFiltersSchema = s.object({
  sender_ids: s.optional(s.array(UidSchema, { min: 1, max: 50 })),
  sent_at_from: s.optional(SearchTimeSchema),
  sent_at_to: s.optional(SearchTimeSchema),
  member_uids: s.optional(s.array(UidSchema, { min: 1, max: 20 })),
})
const AuthFileFiltersSchema = s.object({
  sender_ids: s.optional(s.array(UidSchema, { min: 1, max: 50 })),
  sent_at_from: s.optional(SearchTimeSchema),
  sent_at_to: s.optional(SearchTimeSchema),
  member_uids: s.optional(s.array(UidSchema, { min: 1, max: 20 })),
  file_exts: s.optional(s.array(s.enum([
    'doc', 'docx', 'xls', 'xlsx', 'pdf', 'zip', 'rar', '7z', 'tar', 'gz',
    'html', 'htm', 'txt', 'md', 'gif', 'mp4', 'avi', 'mov', 'mkv', 'webm',
  ] as const), { min: 1, max: 20 })),
  file_size_min: s.optional(s.integer({ min: 0 })),
  file_size_max: s.optional(s.integer({ min: 0 })),
})
const TargetRouteSchema = s.object({
  channel_id: UidSchema,
  channel_type: ChannelTypeSchema,
})
const AuthTargetSchema = s.object({
  channel_id: UidSchema,
  channel_type: s.enum([2, 5] as const),
})
const ContinuationSchema = s.string({ max: 36, pattern: /^ocs_[a-f0-9]{32}$/ })

const SEARCH_ENDPOINTS: Readonly<Record<string, string>> = Object.freeze({
  'messages.search': '/v1/bot/messages/_search',
  'messages.search_files': '/v1/bot/messages/_search_files',
  'messages.search_media': '/v1/bot/messages/_search_media',
  'messages.search_all': '/v1/bot/messages/_search_all',
  'messages.search_around': '/v1/bot/messages/_search_around',
})

const AUTH_SEARCH_ENDPOINTS: Readonly<Record<string, string>> = Object.freeze({
  'messages.search_authorized': '/v1/bot/messages/_search_global_messages',
  'messages.search_authorized_files': '/v1/bot/messages/_search_global_files',
  'messages.search_authorized_groups': '/v1/bot/messages/_search_global_groups',
})

function searchTimeSeconds(value: string, endOfDay = false): number {
  if (!SEARCH_TIME_RE.test(value)) fail('invalid_arguments')
  const day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`)
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) fail('invalid_arguments')
  const time = value.length === 10
    ? day / 1000 - 8 * 3600 + (endOfDay ? 86399 : 0)
    : Math.floor(Date.parse(value) / 1000)
  if (!Number.isFinite(time)) fail('invalid_arguments')
  return time
}

function validateSearchFilters(
  operation: string,
  args: { readonly keyword?: string; readonly sort?: string; readonly filters?: { readonly sender_ids?: readonly string[]; readonly sent_at_from?: string; readonly sent_at_to?: string } },
): void {
  const filters = args.filters ?? {}
  const from = filters.sent_at_from === undefined ? undefined : searchTimeSeconds(filters.sent_at_from)
  const to = filters.sent_at_to === undefined ? undefined : searchTimeSeconds(filters.sent_at_to, true)
  if (from !== undefined && to !== undefined && from > to) fail('invalid_arguments')
  if (
    (operation === 'messages.search' || operation === 'messages.search_all')
    && !args.keyword?.trim()
    && !filters.sender_ids?.length
    && from === undefined
    && to === undefined
  ) {
    fail('invalid_arguments')
  }
  if (args.sort === 'relevance' && !args.keyword?.trim()) fail('invalid_arguments')
}

function truncateMessageText(value: unknown): string {
  let result = ''
  let bytes = 0
  for (const rune of boundedText(value, 2000)) {
    bytes += Buffer.byteLength(JSON.stringify(rune), 'utf8') - 2
    if (bytes > 800) break
    result += rune
  }
  return result
}

export function notificationPayload(
  text: string,
  uids: readonly string[],
  rows: readonly MemberRow[] = [],
  all = false,
): Record<string, unknown> {
  if (all) return { type: 1, content: `${text}\n@所有人 `, mention: { all: 1, humans: 1 } }
  if (!uids.length) return { type: 1, content: text }
  const members = new Map(rows.map((r) => [r.uid, r]))
  let content = `${text}\n`
  const entities: Array<{ uid: string; offset: number; length: number }> = []
  for (const targetUid of uids) {
    if (['all', '-1', '-2', '-3'].includes(targetUid.toLowerCase())) fail('invalid_mention_target')
    const member = members.get(targetUid)
    if (!member) fail('mention_not_member')
    const name = member.name.replace(/\p{Cf}/gu, '').replace(/\s+/gu, ' ').trim()
    const canonical = name.normalize('NFKC').toLowerCase()
    if (!name || canonical.includes('@') || /^(?:所有人|所有ai|all)(?:$|[^\p{L}\p{N}])/u.test(canonical)) {
      fail('unsafe_mention_label')
    }
    const label = `@${name}`
    entities.push({ uid: targetUid, offset: content.length, length: label.length })
    content += `${label} `
  }
  return { type: 1, content, mention: { uids, entities } }
}

export interface ParsedMessage {
  readonly message_id: string
  readonly message_seq: number
  readonly from_uid: string
  readonly type: number
  readonly text: string
  readonly attachments?: Array<{ readonly kind: string; readonly name: string; readonly mime: string; readonly size?: number }>
  readonly attachments_truncated?: boolean
}

export function parseAndValidateMessage(
  config: ChannelServices['config'],
  raw: unknown,
  scope: OpScope,
  sender: string,
  details = false,
  editType?: number,
  expectedNeighbor?: { readonly message_id: string; readonly message_seq: number; readonly sender_id: string },
): ParsedMessage {
  if (
    !isPlainObject(raw)
    || !id(raw['message_id'])
    || !seq(raw['message_seq'])
    || !validUid(raw['from_uid'])
    || raw['channel_type'] !== scope.route.channel_type
  ) {
    fail('invalid_message_response')
  }
  const channel = scope.route.channel_id
  const dmIDs = [channel, `${channel}@${config.botUid}`, `${config.botUid}@${channel}`]
  if (scope.group ? raw['channel_id'] !== channel : (!dmIDs.includes(raw['channel_id'] as string) || ![channel, config.botUid].includes(raw['from_uid']))) {
    fail('message_outside_channel')
  }
  const messageId = id(raw['message_id'])!
  if (expectedNeighbor) {
    if (messageId !== expectedNeighbor.message_id) fail('message_outside_channel')
    if (raw['message_seq'] !== expectedNeighbor.message_seq || raw['from_uid'] !== expectedNeighbor.sender_id) {
      fail('invalid_search_response')
    }
  }
  const extra = isPlainObject(raw['extra']) ? raw['extra'] : undefined
  const msgExtra = isPlainObject(raw['message_extra']) ? raw['message_extra'] : undefined
  for (const part of [raw, extra, msgExtra]) {
    if (part && [part['revoke'], part['revoked'], part['is_deleted']].some(flag)) fail('message_unavailable')
  }
  let payload: unknown = raw['payload']
  if (typeof payload === 'string' && payload.length <= 120_000) {
    try {
      payload = JSON.parse(payload.trimStart().startsWith('{') ? payload : Buffer.from(payload, 'base64').toString('utf8'))
    } catch {
      fail('invalid_message_response')
    }
  }
  const matchesSpace = (val: Record<string, unknown>): boolean =>
    val['space_id'] == null || (config.botKind === 'app' ? validUid(val['space_id']) : val['space_id'] === config.spaceId)
  if (!isPlainObject(payload)) fail(expectedNeighbor ? 'invalid_message_response' : 'message_unavailable')
  if (payload['event'] != null || !matchesSpace(payload)) fail('message_unavailable')
  if (payload['visibles'] != null) {
    if (!Array.isArray(payload['visibles'])) fail(expectedNeighbor ? 'invalid_message_response' : 'message_unavailable')
    if (payload['visibles'].length > 0 && !payload['visibles'].includes(sender)) fail('message_unavailable')
  }
  const checkEditSource = (val: Record<string, unknown>): void => {
    if (val['type'] !== editType) {
      fail(editType === 17 ? 'display_card_message_required' : editType === 14 ? 'richtext_message_required' : 'plain_text_message_required')
    }
    if (editType === 17) displayWork(() => assertEditableDisplayCard(val))
  }
  if (editType) {
    checkEditSource(payload)
    for (const part of [raw, extra, msgExtra]) {
      if (!part) continue
      if (['revoke', 'revoked', 'is_deleted', 'is_mutual_deleted'].some((k) => part[k] != null && part[k] !== 0 && part[k] !== false)) {
        fail('message_unavailable')
      }
    }
  }
  const edited = msgExtra?.['content_edit'] ?? extra?.['content_edit']
  if (edited != null && edited !== '') {
    if (isPlainObject(edited)) {
      const encoded = JSON.stringify(edited)
      if (Buffer.byteLength(encoded, 'utf8') > 120_000) fail('invalid_message_response')
      payload = JSON.parse(encoded) as unknown
    } else if (typeof edited === 'string' && edited.length <= 120_000) {
      try {
        payload = JSON.parse(edited) as unknown
      } catch {
        payload = { type: 1, content: edited }
      }
    } else {
      fail('invalid_message_response')
    }
    if (!isPlainObject(payload) || payload['visibles'] != null || payload['event'] != null) fail('invalid_message_response')
  }
  if (editType) {
    if (!matchesSpace(payload)) fail('message_unavailable')
    checkEditSource(payload)
  }
  const normalized = normalizeOctoContent(payload, { allowFiles: details, historyQuote: false })
  const attachments = normalized?.attachment ? [normalized.attachment] : (normalized?.attachments ?? [])
  return {
    message_id: messageId,
    message_seq: raw['message_seq'] as number,
    from_uid: raw['from_uid'] as string,
    type: payload['type'] as number,
    text: truncateMessageText(normalized?.text),
    ...(details && attachments.length ? {
      attachments: attachments.slice(0, 2).map((item) => ({
        kind: item.kind,
        name: boundedText(item.name, 80),
        mime: boundedText(item.mime, 100),
        ...(item.size !== undefined ? { size: item.size } : {}),
      })),
      attachments_truncated: attachments.length > 2,
    } : {}),
  }
}

export async function readChannelMessage(
  services: ChannelServices,
  scope: OpScope,
  sender: string,
  messageId: string,
  signal: AbortSignal,
  details = false,
  editType?: number,
  expectedNeighbor?: { readonly message_id: string; readonly message_seq: number; readonly sender_id: string },
): Promise<ParsedMessage> {
  if (!id(messageId)) fail('invalid_arguments')
  const base = scope.group
    ? `${scope.root}${scope.thread ? `/threads/${scope.thread}` : ''}`
    : `/v1/bot/messages/person/${encodeURIComponent(scope.route.channel_id)}`
  const path = scope.group ? `${base}/messages/${messageId}` : `${base}/${messageId}`
  const raw = await services.call(path, undefined, signal)
  const result = parseAndValidateMessage(services.config, raw, scope, sender, details, editType, expectedNeighbor)
  if (result.message_id !== messageId) fail('message_outside_channel')
  return result
}

export async function readRawChannelMessage(
  services: ChannelServices,
  scope: OpScope,
  sender: string,
  messageId: string,
  signal: AbortSignal,
): Promise<unknown> {
  if (!id(messageId)) fail('invalid_arguments')
  const base = scope.group
    ? `${scope.root}${scope.thread ? `/threads/${scope.thread}` : ''}`
    : `/v1/bot/messages/person/${encodeURIComponent(scope.route.channel_id)}`
  const path = scope.group ? `${base}/messages/${messageId}` : `${base}/${messageId}`
  const raw = await services.call(path, undefined, signal)
  const parsed = parseAndValidateMessage(services.config, raw, scope, sender, false)
  if (parsed.message_id !== messageId) fail('message_outside_channel')
  return raw
}

export async function ensureActiveSendTopic(
  services: ChannelServices,
  scope: OpScope,
  sender: string,
  signal: AbortSignal,
): Promise<{ readonly topic: { readonly name: string; readonly status: number }; readonly members: Set<string> }> {
  const { path, selected } = services.threadPath(scope, {})
  const topic = services.parseThread(await services.call(path, undefined, signal), scope, selected)
  if (topic.status !== 1) fail('thread_not_active')
  const raw = await services.call(`${path}/members`, undefined, signal)
  if (!Array.isArray(raw)) fail('invalid_thread_response')
  const seen = new Set<string>()
  const members = new Set<string>()
  for (const row of list(raw, MAX_MEMBERS)) {
    if (!isPlainObject(row) || !validUid(row['uid']) || ![0, 1].includes(row['role'] as number) || seen.has(row['uid'])) {
      fail('invalid_thread_response')
    }
    seen.add(row['uid'])
    if (
      (row['is_deleted'] !== undefined && row['is_deleted'] !== 0 && row['is_deleted'] !== false)
      || (row['status'] !== undefined && row['status'] !== 1)
    ) {
      continue
    }
    members.add(row['uid'])
  }
  if (!members.has(sender)) fail('requester_not_topic_member')
  if (!members.has(services.config.botUid)) fail('bot_not_topic_member')
  return { topic, members }
}

async function runChannelSearch(
  services: ChannelServices,
  scope: OpScope,
  sender: string,
  operation: string,
  args: {
    readonly keyword?: string
    readonly sort?: string
    readonly limit?: number
    readonly cursor?: string
    readonly anchor_message_id?: string
    readonly filters?: { readonly sender_ids?: readonly string[]; readonly sent_at_from?: string; readonly sent_at_to?: string }
  },
  signal: AbortSignal,
): Promise<unknown> {
  validateSearchFilters(operation, args)
  const around = operation === 'messages.search_around'
  const size = args.limit ?? (around ? 5 : 10)
  if (around) {
    if (!args.anchor_message_id || !id(args.anchor_message_id)) fail('invalid_arguments')
    await readChannelMessage(services, scope, sender, args.anchor_message_id, signal)
  }
  const body = {
    ...scope.route,
    page_size: size,
    ...(args.filters ? { filters: args.filters } : {}),
    ...(around
      ? { anchor_message_id: args.anchor_message_id }
      : {
        sort: args.sort ?? 'time_desc',
        ...(args.keyword !== undefined ? { keyword: args.keyword.trim() } : {}),
        ...(args.cursor ? { cursor: args.cursor } : {}),
      }),
  }
  let raw: unknown
  try {
    raw = await services.call(SEARCH_ENDPOINTS[operation]!, body, signal)
  } catch (error) {
    if (around && error instanceof ChannelApiError && error.code === 'api_search_not_found') throw error
    if (error instanceof ChannelApiError && error.code.startsWith('api_')) {
      throw new ChannelApiError(error.code, 'Search requires a User Bot, enabled server search, and current channel access.')
    }
    throw error
  }
  if (!isPlainObject(raw)) fail('invalid_search_response')
  const seen = new Set<string>()
  const verifyHit = (row: unknown, kind: string | undefined, channelRequired = true) => {
    if (
      !isPlainObject(row)
      || typeof row['message_id'] !== 'string'
      || !id(row['message_id'])
      || !seq(row['message_seq'])
      || !validUid(row['sender_id'])
      || seen.has(row['message_id'])
      || ((channelRequired || Object.hasOwn(row, 'channel_id')) && row['channel_id'] !== scope.route.channel_id)
      || (Object.hasOwn(row, 'channel_type') && row['channel_type'] !== scope.route.channel_type)
    ) {
      fail('invalid_search_response')
    }
    seen.add(row['message_id'])
    return {
      row: {
        message_id: row['message_id'] as string,
        message_seq: row['message_seq'] as number,
        sender_id: row['sender_id'] as string,
        sender_name: row['sender_name'],
      },
      kind,
      value: undefined as Record<string, unknown> | undefined,
    }
  }
  const checkRows = (value: unknown): unknown[] => {
    if (!Array.isArray(value)) fail('invalid_search_response')
    if (value.length > size) fail('response_limit_exceeded')
    return value
  }
  type Entry = ReturnType<typeof verifyHit>
  let entries: Entry[]
  let before: Entry[] = []
  let anchor: Entry | undefined
  let after: Entry[] = []
  let pagination: { has_more: boolean; next_cursor: string } | undefined

  if (around) {
    if (
      typeof raw['has_more_before'] !== 'boolean'
      || typeof raw['has_more_after'] !== 'boolean'
      || !isPlainObject(raw['anchor'])
      || raw['anchor']['message_id'] !== args.anchor_message_id
    ) {
      fail('invalid_search_response')
    }
    anchor = verifyHit(raw['anchor'], undefined)
    before = checkRows(raw['before']).map((r) => verifyHit(r, undefined))
    after = checkRows(raw['after']).map((r) => verifyHit(r, undefined))
    entries = [anchor, ...before, ...after]
  } else {
    const pg = raw['pagination']
    if (
      !isPlainObject(pg)
      || typeof pg['has_more'] !== 'boolean'
      || typeof pg['next_cursor'] !== 'string'
      || pg['next_cursor'].length > 4096
      || (pg['has_more'] && !pg['next_cursor'])
    ) {
      fail('invalid_search_response')
    }
    pagination = { has_more: pg['has_more'], next_cursor: pg['next_cursor'] }
    entries = checkRows(raw['data']).map((row) => {
      if (operation === 'messages.search_all') {
        if (!isPlainObject(row) || !['message', 'file'].includes(row['result_type'] as string)) {
          fail('invalid_search_response')
        }
        const rt = row['result_type'] as 'message' | 'file'
        return verifyHit(row[rt], rt)
      }
      if (operation === 'messages.search_media') {
        if (!isPlainObject(row) || !['image', 'video'].includes(row['media_kind'] as string)) {
          fail('invalid_search_response')
        }
        return verifyHit(row, row['media_kind'] as string, false)
      }
      return verifyHit(row, operation === 'messages.search_files' ? 'file' : undefined, operation !== 'messages.search_files')
    })
  }

  for (const entry of entries) {
    const neighbor = around && entry !== anchor
    let msg: ParsedMessage
    try {
      msg = await readChannelMessage(services, scope, sender, entry.row.message_id, signal, true, undefined, neighbor ? entry.row : undefined)
    } catch (err) {
      if (neighbor && err instanceof ChannelApiError && err.code === 'message_unavailable') continue
      throw err
    }
    if (
      !Number.isInteger(msg.type)
      || msg.message_seq !== entry.row.message_seq
      || msg.from_uid !== entry.row.sender_id
      || (entry.kind === 'file' && msg.type !== 8)
      || (entry.kind === 'message' && msg.type === 8)
      || (entry.kind === 'image' && msg.type !== 2)
      || (entry.kind === 'video' && msg.type !== 5)
    ) {
      fail('invalid_search_response')
    }
    entry.value = {
      ...msg,
      name: boundedText(entry.row.sender_name, 100),
      ...(entry.kind ? { result_type: entry.kind } : {}),
    }
  }
  await services.access(scope, sender, false, signal, true)
  const visible = (arr: Entry[]) => arr.filter((e) => e.value).map((e) => e.value!)
  return around
    ? { before: visible(before), anchor: anchor?.value, after: visible(after), has_more_before: raw['has_more_before'], has_more_after: raw['has_more_after'] }
    : { messages: entries.map((e) => e.value!), more: pagination!.has_more, next_cursor: pagination!.next_cursor }
}

function projectAuthSearch(
  operation: string,
  raw: unknown,
  args: { readonly targets: readonly { readonly channel_type: 2 | 5; readonly channel_id: string }[]; readonly limit?: number },
): Record<string, unknown> {
  const grouped = operation === 'messages.search_authorized_groups'
  const files = operation === 'messages.search_authorized_files'
  if (!isPlainObject(raw) || !isPlainObject(raw['pagination'])) fail('invalid_authorized_search_response')
  const pg = raw['pagination']
  if (
    typeof pg['has_more'] !== 'boolean'
    || typeof pg['next_cursor'] !== 'string'
    || pg['next_cursor'].length > 4096
    || (grouped ? pg['next_cursor'] !== '' : pg['has_more'] && !pg['next_cursor'])
  ) {
    fail('invalid_authorized_search_response')
  }
  const keyOf = (r: { channel_type: number; channel_id: string }) => `${r.channel_type}:${r.channel_id}`
  const exact = new Set(args.targets.map(keyOf))
  const expandedParents = new Set(args.targets.filter((t) => t.channel_type === 2).map((t) => t.channel_id))
  let filtered = false
  const cleanText = (v: unknown, max: number, opt = false): string => {
    if (v === undefined && opt) return ''
    if (typeof v !== 'string') fail('invalid_authorized_search_response')
    return Array.from(v.slice(0, max * 2)).slice(0, max).join('').replace(/<\/?mark>/gi, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
  }
  const seen = new Set<string>()
  const projectHit = (row: unknown, kind: string, limit = 1200): Record<string, unknown> | null => {
    if (
      !isPlainObject(row)
      || !id(row['message_id'])
      || !seq(row['message_seq'])
      || !validUid(row['sender_id'])
      || seen.has(row['message_id'] as string)
    ) {
      fail('invalid_authorized_search_response')
    }
    const rScope = ruleScope(row['channel_type'], row['channel_id'])
    if (!rScope) fail('invalid_authorized_search_response')
    seen.add(row['message_id'] as string)
    const rk = `${row['channel_type']}:${row['channel_id']}`
    if (!exact.has(rk)) {
      if (rScope.thread && expandedParents.has(rScope.group)) {
        filtered = true
        return null
      }
      fail('invalid_authorized_search_response')
    }
    const base = {
      channel_id: row['channel_id'],
      channel_type: row['channel_type'],
      message_id: row['message_id'],
      message_seq: row['message_seq'],
      sender_id: row['sender_id'],
      sender_name: cleanText(row['sender_name'], 100, true),
      sent_at: String(row['sent_at'] ?? ''),
      result_type: kind,
    }
    if (kind === 'file') {
      return {
        ...base,
        file_name: cleanText(row['file_name'], 200),
        file_ext: cleanText(row['file_ext'], 20, true),
        excerpt: cleanText(row['content_snippet'], limit, true),
      }
    }
    return {
      ...base,
      message_kind: cleanText(row['message_kind'], 40),
      excerpt: cleanText(row['snippet'], limit, true),
    }
  }

  if (grouped) {
    const data = raw['data']
    if (!isPlainObject(data) || !Array.isArray(data['groups'])) fail('invalid_authorized_search_response')
    const groups: Record<string, unknown>[] = []
    for (const row of data['groups']) {
      if (!isPlainObject(row)) fail('invalid_authorized_search_response')
      const rScope = ruleScope(row['channel_type'], row['channel_id'])
      if (!rScope) fail('invalid_authorized_search_response')
      const rk = `${row['channel_type']}:${row['channel_id']}`
      if (!exact.has(rk)) {
        if (rScope.thread && expandedParents.has(rScope.group)) {
          filtered = true
          continue
        }
        fail('invalid_authorized_search_response')
      }
      const previewArr = Array.isArray(row['preview']) ? row['preview'] : []
      groups.push({
        channel_id: row['channel_id'],
        channel_type: row['channel_type'],
        group_name: cleanText(row['group_name'], 100),
        ...(rScope.thread ? { thread_name: cleanText(row['thread_name'], 100), thread_id: rScope.thread } : {}),
        latest_at: String(row['latest_at'] ?? ''),
        preview: previewArr.slice(0, 3).map((item) => projectHit(item, 'message', 320)).filter(Boolean),
        preview_truncated: previewArr.length > 3,
      })
    }
    return {
      groups,
      returned_groups: groups.length,
      counts: 'visible_returned_groups_only',
      scope: 'exact_requested_routes',
      projection: 'authorized_search_excerpts',
      filtered_expanded_topics: filtered,
      more: pg['has_more'],
    }
  }

  if (!Array.isArray(raw['data']) || raw['data'].length > (args.limit ?? 10)) fail('invalid_authorized_search_response')
  const entries = raw['data'].map((row) => {
    if (files) return projectHit(row, 'file')
    if (!isPlainObject(row) || !['message', 'file'].includes(row['result_type'] as string)) {
      fail('invalid_authorized_search_response')
    }
    const rt = row['result_type'] as 'message' | 'file'
    return projectHit(row[rt], rt)
  }).filter(Boolean)
  return {
    entries,
    scope: 'exact_requested_routes',
    projection: 'authorized_search_excerpts',
    filtered_expanded_topics: filtered,
    more: pg['has_more'],
    next_cursor: pg['next_cursor'],
  }
}

async function runAuthorizedSearch(
  services: ChannelServices,
  scope: OpScope,
  sender: string,
  operation: string,
  args: {
    readonly targets: readonly { readonly channel_type: 2 | 5; readonly channel_id: string }[]
    readonly keyword?: string
    readonly sort?: string
    readonly limit?: number
    readonly continuation?: string
    readonly filters?: Record<string, unknown>
  },
  signal: AbortSignal,
): Promise<unknown> {
  if (scope.group || scope.route.channel_id !== sender) fail('private_search_required')
  const targetKeys = args.targets.map((r) => `${r.channel_type}:${r.channel_id}`)
  if (new Set(targetKeys).size !== targetKeys.length) fail('invalid_arguments')
  if (args.targets.some((r) => !ruleScope(r.channel_type, r.channel_id))) fail('invalid_arguments')
  if (
    typeof args.filters?.['file_size_max'] === 'number'
    && args.filters['file_size_max'] > 0
    && (Number(args.filters['file_size_min'] ?? 0)) > args.filters['file_size_max']
  ) {
    fail('invalid_arguments')
  }
  validateSearchFilters(operation, args as Parameters<typeof validateSearchFilters>[1])
  const [senderP, botP] = await Promise.all([
    services.principal(sender, signal),
    services.principal(services.config.botUid, signal),
  ])
  if (senderP !== 'human' || botP !== 'user_bot') fail('delegated_search_denied')
  const scopes = args.targets.map((t) => {
    const sel = services.resolveScope(t)
    if (!sel.group || !/^[a-fA-F0-9]{32}$/.test(sel.group)) fail('delegated_target_not_allowed')
    return sel
  })
  const groups = list(await services.call(`/v1/bot/groups?${new URLSearchParams({ space_id: services.config.spaceId ?? '' })}`, undefined, signal), 1000)
  if (scopes.some((sel) => {
    const matches = groups.filter((row) => isPlainObject(row) && row['group_no'] === sel.group)
    return matches.length !== 1 || (matches[0] as Record<string, unknown>)['space_id'] !== services.config.spaceId
  })) {
    fail('delegated_target_not_allowed')
  }

  const body: Record<string, unknown> = {
    ...(args.keyword !== undefined ? { keyword: trimWhitespace(args.keyword) } : {}),
    filters: {
      ...args.filters,
      channel_ids: args.targets,
      channel_types: [...new Set(args.targets.map((r) => r.channel_type))],
    },
    ...(operation !== 'messages.search_authorized_groups' ? {
      page_size: args.limit ?? 10,
      sort: args.sort ?? 'time_desc',
    } : {}),
  }
  const canonical = (v: unknown): unknown => Array.isArray(v)
    ? v.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    : isPlainObject(v)
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])]))
      : v
  const queryHash = createHash('sha256')
    .update(JSON.stringify(canonical({ sender, route: scope.route, operation, body })))
    .digest('hex')
  for (const [handle, rec] of services.searchContinuations) {
    if (rec.expires <= Date.now()) services.searchContinuations.delete(handle)
  }
  if (args.continuation) {
    const rec = services.searchContinuations.get(args.continuation)
    if (!rec || rec.query !== queryHash) fail('search_continuation_invalid')
    body['cursor'] = rec.cursor
  }

  const endpoint = AUTH_SEARCH_ENDPOINTS[operation]!
  let recognized = false
  try {
    await services.request(endpoint, JSON.stringify({ keyword: 'x'.repeat(65), on_behalf_of: services.config.botUid }), signal, { method: 'POST' })
  } catch (err) {
    recognized = (err as { status?: number })?.status === 403
      && officialApiErrorCode(err) === 'err.server.bot_api.obo_not_authorized'
  }
  if (signal.aborted) fail('aborted')
  if (!recognized) fail('delegated_search_unavailable')

  let raw: unknown
  try {
    raw = await services.call(endpoint, { ...body, on_behalf_of: sender }, signal)
  } catch (err) {
    if (err instanceof ChannelApiError && err.code === 'api_permission_denied') fail('delegated_search_denied')
    throw err
  }
  const result = projectAuthSearch(operation, raw, args)
  const cursor = typeof result['next_cursor'] === 'string' ? result['next_cursor'] : ''
  delete result['next_cursor']
  if (result['more'] && cursor) {
    while (services.searchContinuations.size >= 64) {
      const oldest = services.searchContinuations.keys().next()
      if (!oldest.done) services.searchContinuations.delete(oldest.value)
    }
    const handle = `ocs_${randomUUID().replaceAll('-', '')}`
    services.searchContinuations.set(handle, { query: queryHash, cursor, expires: Date.now() + 5 * 60_000 })
    result['continuation'] = handle
  }
  return result
}

async function resolveTargetAccess(
  services: ChannelServices,
  target: { readonly channel_id: string; readonly channel_type: 1 | 2 | 5 },
  sender: string,
  signal: AbortSignal,
): Promise<{
  readonly scope: OpScope
  readonly access: { readonly actor: MemberRow; readonly rows: MemberRow[]; readonly bot?: MemberRow }
  readonly target: { readonly channel_id: string; readonly channel_type: 1 | 2 | 5; readonly name: string; readonly parent_name?: string }
}> {
  const scope = services.resolveScope(target)
  if (scope.route.channel_type === 1) {
    const person = scope.route.channel_id
    if (!personUid(person)) fail('invalid_route')
    const [sp, bp, pp] = await Promise.all([
      services.principal(sender, signal),
      services.principal(services.config.botUid, signal),
      services.principal(person, signal),
    ])
    if (sp !== 'human' || bp !== 'user_bot' || pp !== 'human') fail('human_member_required')
    const raw = await services.call(`/v1/bot/user/info?${new URLSearchParams({ uid: person })}`, undefined, signal)
    if (!isPlainObject(raw) || raw['uid'] !== person) fail('invalid_identity_response')
    return {
      scope,
      access: { actor: { uid: sender, name: sender, robot: 0 as const, role: 0 as const }, rows: [] as MemberRow[] },
      target: { ...scope.route, name: identityName(raw['name']) },
    }
  }
  if (!scope.group || !/^[a-fA-F0-9]{32}$/.test(scope.group)) fail('invalid_route')
  const access = await services.access(scope, sender, true, signal, true)
  let topic
  if (scope.thread) {
    topic = services.parseThread(await services.call(`${scope.root}/threads/${scope.thread}`, undefined, signal), scope, scope.thread)
    if (topic.status !== 1) fail('thread_not_active')
  }
  const rows = await services.membership(scope, signal)
  const actor = rows.find((r) => r.uid === sender)
  if (!actor || actor.robot !== 0) fail('requester_not_member')
  return {
    scope,
    access: { ...access, rows, actor, bot: rows.find((r) => r.uid === services.config.botUid) },
    target: {
      ...scope.route,
      name: topic?.name ?? access.group?.name ?? scope.group,
      ...(topic && access.group ? { parent_name: access.group.name } : {}),
    },
  }
}

async function executeTargetSend(
  services: ChannelServices,
  operation: 'messages.send_target' | 'messages.send_target_file' | 'messages.send_target_card',
  args: {
    readonly target: { readonly channel_id: string; readonly channel_type: 1 | 2 | 5 }
    readonly text?: string
    readonly path?: string
    readonly caption?: string
    readonly uids?: readonly string[]
    readonly all?: boolean
    readonly title?: string
    readonly blocks?: unknown
  },
  signal: AbortSignal,
  runtime: Parameters<OpDefinition['handler']>[0]['runtime'],
  authorize: () => Promise<Awaited<ReturnType<typeof resolveTargetAccess>>>,
  sharedOperator?: () => boolean,
): Promise<unknown> {
  let payload: Record<string, unknown> | undefined
  let fallbackBlocks: string[] | undefined
  if (operation === 'messages.send_target_card') {
    const prepared = displayWork(() => normalizeDisplayCard({
      ...(args.title !== undefined ? { title: args.title } : {}),
      blocks: args.blocks,
    }))
    const profile = await services.call('/v1/bot/card/profile', undefined, signal)
    const rendered = displayWork(() => renderDisplayCard(prepared, profile))
    payload = { type: 17, ...rendered.frame }
    fallbackBlocks = [...rendered.fallbacks]
  } else if (operation === 'messages.send_target_file') {
    if (typeof runtime?.prepareFile !== 'function') fail('file_delivery_unavailable')
    const file = await runtime.prepareFile(args.path!, authorize, signal)
    const parsedUrl = typeof file.url === 'string' ? URL.parse(file.url) : null
    if (
      ![2, 8].includes(file.type)
      || !parsedUrl
      || parsedUrl.protocol !== 'https:'
      || parsedUrl.username
      || parsedUrl.password
      || parsedUrl.hash
      || !file.name
      || !Number.isSafeInteger(file.size)
      || file.size < 0
      || file.size > 20 * 1024 * 1024
    ) {
      fail('invalid_prepared_file')
    }
    payload = {
      type: file.type,
      url: file.url,
      name: file.name,
      size: file.size,
      ...(file.type === 2 && file.width && file.height ? { width: file.width, height: file.height } : {}),
    }
  }

  const fresh = await authorize()
  const uids = args.uids ?? []
  if (args.all && !isAdmin(fresh.access.actor)) fail('requester_admin_required')
  if (sharedOperator && uids.some((u) => ['all', 'all_bots', '-1', '-2', '-3'].includes(u.toLowerCase()))) {
    fail('invalid_mention_target')
  }
  if (uids.some((u) => !fresh.access.rows.some((r) => r.uid === u))) fail('mention_not_member')
  payload ??= notificationPayload(args.text ?? '', uids, fresh.access.rows, Boolean(args.all))
  if (sharedOperator && !sharedOperator()) fail('shared_topic_operator_required')
  const raw = await services.mutation('/v1/bot/sendMessage', { ...fresh.scope.route, payload }, signal)
  const msgId = isPlainObject(raw) ? id(raw['message_id']) : undefined
  if (!msgId) fail('mutation_unconfirmed')
  if (operation === 'messages.send_target_card') {
    return { ok: true, message_id: msgId, ...fresh.target, sent_as: 'bot', format: 'display_card', fallbackBlocks, requiresFinalSummary: true }
  }
  if (operation === 'messages.send_target_file') {
    const receipt = {
      message_id: msgId,
      ...fresh.target,
      sent_as: 'bot',
      format: payload['type'] === 2 ? 'image' : 'file',
      file_name: payload['name'],
      size: payload['size'],
      requiresFinalSummary: true,
    }
    if (args.caption === undefined) return { ok: true, ...receipt }
    try {
      await authorize()
      if (sharedOperator && !sharedOperator()) fail('shared_topic_operator_required')
      const cap = await services.mutation('/v1/bot/sendMessage', {
        ...fresh.scope.route,
        payload: notificationPayload(args.caption, [], [], false),
      }, signal)
      const capId = isPlainObject(cap) ? id(cap['message_id']) : undefined
      if (!capId) fail('mutation_unconfirmed')
      return { ok: true, ...receipt, caption_message_id: capId, caption: args.caption }
    } catch (err) {
      return {
        ok: false,
        ...receipt,
        partial: true,
        caption_status: err instanceof ChannelApiError && err.code === 'mutation_unconfirmed' ? 'unconfirmed' : 'not_sent',
        retry_whole_delivery: false,
      }
    }
  }
  return {
    ok: true,
    message_id: msgId,
    ...fresh.target,
    sent_as: 'bot',
    text: payload['content'],
    ...(payload['mention'] ? { mention: payload['mention'] } : {}),
    ...(sharedOperator ? { requiresFinalSummary: true } : {}),
  }
}

async function dispatchTargetDelivery(
  operation: 'messages.send_target' | 'messages.send_target_file' | 'messages.send_target_card',
  ctx: Parameters<OpDefinition['handler']>[0],
): Promise<unknown> {
  const { services, scope, sender, signal, runtime } = ctx
  const args = ctx.args as {
    readonly target: { readonly channel_id: string; readonly channel_type: 1 | 2 | 5 }
    readonly confirm_send: boolean
    readonly text?: string
    readonly path?: string
    readonly caption?: string
    readonly uids?: readonly string[]
    readonly all?: boolean
    readonly title?: string
    readonly blocks?: unknown
  }
  if (args.confirm_send !== true) fail('explicit_confirmation_required')
  if (operation === 'messages.send_target' && (!args.text?.trim() || (args.all && args.uids?.length))) fail('invalid_arguments')
  if (operation === 'messages.send_target_file' && (!args.path?.trim() || (args.caption !== undefined && !args.caption.trim()))) fail('invalid_arguments')
  if (args.target.channel_type === 1 && (args.all || args.uids?.length)) fail('invalid_arguments')

  if (scope.group && typeof runtime?.authorizeSharedSend === 'function') {
    const selected = ruleScope(args.target.channel_type, args.target.channel_id)
    if (!selected?.thread || selected.group !== scope.group || args.target.channel_id === scope.route.channel_id) {
      fail('shared_topic_target_required')
    }
    const targetScope = services.resolveScope(args.target)
    const opOk = () => {
      try {
        return runtime.authorizeSharedSend!() === true
      } catch {
        return false
      }
    }
    const authorize = async () => {
      if (services.isRevoked()) fail('account_configuration_changed')
      if (signal.aborted) fail('aborted')
      if (!opOk()) fail('shared_topic_operator_required')
      const { group } = await services.access(scope, sender, true, signal, true)
      const [sp, bp] = await Promise.all([services.principal(sender, signal), services.principal(services.config.botUid, signal)])
      if (sp !== 'human' || bp !== 'user_bot') fail('requester_not_allowed')
      if (scope.thread) await ensureActiveSendTopic(services, scope, sender, signal)
      const { topic, members } = await ensureActiveSendTopic(services, targetScope, sender, signal)
      const rows = await services.membership(targetScope, signal)
      const actor = rows.find((r) => r.uid === sender && r.robot === 0)
      if (!actor) fail('requester_not_member')
      if (!opOk()) fail('shared_topic_operator_required')
      return {
        scope: targetScope,
        access: { actor, rows: rows.filter((r) => members.has(r.uid)) },
        target: { ...targetScope.route, name: topic.name, parent_name: group?.name ?? scope.group },
      }
    }
    return executeTargetSend(services, operation, args, signal, runtime, authorize, opOk)
  }

  if (scope.route.channel_type !== 1) fail('private_operation_required')
  await resolveTargetAccess(services, args.target, sender, signal)
  const authorize = async () => {
    signal.throwIfAborted()
    await services.access(scope, sender, true, signal, true)
    return resolveTargetAccess(services, args.target, sender, signal)
  }
  return executeTargetSend(services, operation, args, signal, runtime, authorize)
}

export const messageOps: readonly ErasedOpDefinition[] = [
  defineOp({
    name: 'messages.recent',
    description: 'Read one bounded page of current-channel history.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: false,
    input: s.object({
      limit: s.optional(s.integer({ min: 1, max: MAX_ROWS })),
      before_seq: s.optional(s.integer({ min: 1, max: 0xffffffff })),
    }),
    async handler({ services, scope, sender, args, signal }) {
      if (args.before_seq === 1) return { messages: [], more: false }
      const size = args.limit ?? 20
      const raw = await services.call('/v1/bot/messages/sync', {
        ...scope.route,
        limit: size,
        pull_mode: 0,
        start_message_seq: args.before_seq ? args.before_seq - 1 : 0,
        end_message_seq: 0,
      }, signal)
      if (!isPlainObject(raw)) fail('invalid_api_response')
      const rows = list(raw['messages'], size)
      const messages: ParsedMessage[] = []
      const seen = new Set<string>()
      for (const row of rows) {
        try {
          const msg = services.config.botKind === 'app'
            ? await readChannelMessage(services, scope, sender, id(isPlainObject(row) ? row['message_id'] : undefined) ?? '', signal)
            : parseAndValidateMessage(services.config, row, scope, sender)
          if ((!args.before_seq || msg.message_seq < args.before_seq) && !seen.has(msg.message_id)) {
            seen.add(msg.message_id)
            messages.push(msg)
          }
        } catch (err) {
          if (!(err instanceof ChannelApiError)) throw err
        }
      }
      return { messages: messages.sort((a, b) => a.message_seq - b.message_seq), more: flag(raw['more']) || rows.length === size }
    },
  }),

  defineOp({
    name: 'messages.read',
    description: 'Read one message from the current channel.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: false,
    input: s.object({ message_id: DecimalIdSchema }),
    async handler({ services, scope, sender, args, signal }) {
      return readChannelMessage(services, scope, sender, args.message_id, signal)
    },
  }),

  defineOp({
    name: 'messages.user_info',
    description: 'Read a visible participant name by exact UID in this conversation.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: false,
    strictRead: true,
    input: s.object({ uid: IdentityUidSchema }),
    async handler({ services, scope, sender, args, access, signal }) {
      if (['.', '..'].includes(bareUid(args.uid))) fail('invalid_arguments')
      const visible = await services.visibleIdentities(scope, sender, access, signal)
      if (!visible.has(args.uid)) fail('identity_outside_channel')
      const raw = await services.call(`/v1/bot/user/info?${new URLSearchParams({ uid: args.uid })}`, undefined, signal)
      if (!isPlainObject(raw) || raw['uid'] !== bareUid(args.uid)) fail('invalid_identity_response')
      const fresh = await services.access(scope, sender, false, signal, true)
      if (!(await services.visibleIdentities(scope, sender, fresh, signal)).has(args.uid)) fail('identity_outside_channel')
      return { uid: args.uid, name: identityName(raw['name']) }
    },
  }),

  defineOp({
    name: 'messages.users_batch',
    description: 'Look up 1-20 exact visible participant UIDs in this conversation.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: false,
    strictRead: true,
    input: s.object({ uids: s.array(IdentityUidSchema, { min: 1, max: 20 }) }),
    async handler({ services, scope, sender, args, access, signal }) {
      const lowered = args.uids.map((u) => bareUid(u).toLowerCase())
      if (new Set(lowered).size !== args.uids.length || args.uids.some((u) => ['.', '..'].includes(bareUid(u)))) {
        fail('invalid_arguments')
      }
      const visible = await services.visibleIdentities(scope, sender, access, signal)
      if (args.uids.some((u) => !visible.has(u))) fail('identity_outside_channel')
      const raw = await services.call('/v1/bot/users/batch', { uids: args.uids }, signal)
      const seen = new Set<string>()
      const accept = (t: string) => {
        if (!args.uids.includes(t) || seen.has(t)) fail('invalid_identity_response')
        seen.add(t)
      }
      const users = responseRows(raw, 'users', args.uids.length, 'invalid_identity_response').map((row) => {
        if (!isPlainObject(row) || row['status'] !== 1 || ![0, 1].includes(row['robot'] as number)) fail('invalid_identity_response')
        accept(row['uid'] as string)
        return { uid: row['uid'] as string, name: identityName(row['name']), status: 1, robot: row['robot'] }
      })
      const missing = responseRows(raw, 'missing_uids', args.uids.length, 'invalid_identity_response') as string[]
      missing.forEach(accept)
      if (seen.size !== args.uids.length) fail('invalid_identity_response')
      return {
        users: args.uids.flatMap((t) => users.filter((r) => r.uid === t)),
        missing_uids: args.uids.filter((t) => missing.includes(t)),
      }
    },
  }),

  defineOp({
    name: 'messages.notify',
    description: 'Send text with visible native @mentions for current member UIDs.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: true,
    input: s.object({
      text: s.string({ min: 1, max: 4000 }),
      uids: s.optional(s.array(UidSchema, { max: 10 })),
      all: s.optional(s.boolean()),
    }),
    async handler({ services, scope, args, access, signal }) {
      const uids = args.uids ?? []
      if (args.all && uids.length) fail('invalid_arguments')
      if (!scope.group && (args.all || uids.length)) fail('group_required')
      if (args.all) services.requireAdmin(scope, access)
      if (uids.some((u) => !access.rows?.some((r) => r.uid === u))) fail('mention_not_member')
      const payload = notificationPayload(args.text, uids, access.rows, Boolean(args.all))
      const raw = await services.call('/v1/bot/sendMessage', { ...scope.route, payload }, signal)
      const msgId = isPlainObject(raw) ? id(raw['message_id']) : undefined
      if (!msgId) fail('mutation_unconfirmed')
      return {
        ok: true,
        message_id: msgId,
        ...scope.route,
        text: payload['content'],
        ...(payload['mention'] ? { mention: payload['mention'] } : {}),
      }
    },
  }),

  defineOp({
    name: 'messages.edit',
    description: 'Edit a bot-authored plain text message in this channel.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: true,
    input: s.object({
      message_id: DecimalIdSchema,
      text: s.string({ min: 1, max: 4000 }),
    }),
    async handler({ services, scope, sender, args, access, signal }) {
      services.requireAdmin(scope, access)
      const msg = await readChannelMessage(services, scope, sender, args.message_id, signal, false, 1)
      if (msg.from_uid !== services.config.botUid) fail('bot_message_required')
      if (msg.type !== 1) fail('plain_text_message_required')
      const fresh = await services.access(scope, sender, true, signal, true)
      if (scope.group && !isAdmin(fresh.actor)) fail('mutation_permission_changed')
      const raw = await services.call('/v1/bot/message/edit', {
        ...scope.route,
        message_id: args.message_id,
        content_edit: JSON.stringify({ type: 1, content: args.text }),
      }, signal)
      if (!isPlainObject(raw) || raw['status'] !== 200) fail('mutation_unconfirmed')
      return { ok: true, message_id: args.message_id }
    },
  }),

  defineOp({
    name: 'messages.mark_read',
    description: 'Mark specified current-channel messages as read by the bot.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: true,
    input: s.object({ message_ids: s.array(DecimalIdSchema, { min: 1, max: 10 }) }),
    async handler({ services, scope, sender, args, signal }) {
      if (new Set(args.message_ids).size !== args.message_ids.length) fail('invalid_arguments')
      for (const messageId of args.message_ids) {
        await readChannelMessage(services, scope, sender, messageId, signal)
      }
      await services.access(scope, sender, true, signal, true)
      const raw = await services.call('/v1/bot/readReceipt', { ...scope.route, message_ids: args.message_ids }, signal)
      if (!isPlainObject(raw) || raw['status'] !== 200) fail('mutation_unconfirmed')
      return { ok: true, actor_uid: services.config.botUid, message_ids: args.message_ids }
    },
  }),

  // Channel search (User Bot only)
  defineOp({
    name: 'messages.search',
    description: 'Search current-channel messages.',
    botKinds: ['user'],
    scope: 'any',
    mutating: false,
    input: s.object({
      keyword: s.optional(s.string({ max: 64 })),
      filters: s.optional(SearchFiltersSchema),
      limit: s.optional(s.integer({ min: 1, max: 10 })),
      cursor: s.optional(s.string({ max: 4096 })),
      sort: s.optional(s.enum(['time_desc', 'time_asc', 'relevance'] as const)),
    }),
    handler: ({ services, scope, sender, args, signal }) => runChannelSearch(services, scope, sender, 'messages.search', args, signal),
  }),

  defineOp({
    name: 'messages.search_files',
    description: 'Search/list files in the current channel.',
    botKinds: ['user'],
    scope: 'any',
    mutating: false,
    input: s.object({
      keyword: s.optional(s.string({ max: 64 })),
      filters: s.optional(SearchFiltersSchema),
      limit: s.optional(s.integer({ min: 1, max: 10 })),
      cursor: s.optional(s.string({ max: 4096 })),
      sort: s.optional(s.enum(['time_desc', 'time_asc', 'relevance'] as const)),
    }),
    handler: ({ services, scope, sender, args, signal }) => runChannelSearch(services, scope, sender, 'messages.search_files', args, signal),
  }),

  defineOp({
    name: 'messages.search_media',
    description: 'List images/videos in the current channel.',
    botKinds: ['user'],
    scope: 'any',
    mutating: false,
    input: s.object({
      filters: s.optional(SearchFiltersSchema),
      limit: s.optional(s.integer({ min: 1, max: 10 })),
      cursor: s.optional(s.string({ max: 4096 })),
      sort: s.optional(s.enum(['time_desc', 'time_asc'] as const)),
    }),
    handler: ({ services, scope, sender, args, signal }) => runChannelSearch(services, scope, sender, 'messages.search_media', args, signal),
  }),

  defineOp({
    name: 'messages.search_all',
    description: 'Search messages and files together in the current channel.',
    botKinds: ['user'],
    scope: 'any',
    mutating: false,
    input: s.object({
      keyword: s.optional(s.string({ max: 64 })),
      filters: s.optional(SearchFiltersSchema),
      limit: s.optional(s.integer({ min: 1, max: 10 })),
      cursor: s.optional(s.string({ max: 4096 })),
      sort: s.optional(s.enum(['time_desc', 'time_asc', 'relevance'] as const)),
    }),
    handler: ({ services, scope, sender, args, signal }) => runChannelSearch(services, scope, sender, 'messages.search_all', args, signal),
  }),

  defineOp({
    name: 'messages.search_around',
    description: 'Read context around a visible current-channel message.',
    botKinds: ['user'],
    scope: 'any',
    mutating: false,
    input: s.object({
      anchor_message_id: DecimalIdSchema,
      filters: s.optional(SearchFiltersSchema),
      limit: s.optional(s.integer({ min: 1, max: 10 })),
    }),
    handler: ({ services, scope, sender, args, signal }) => runChannelSearch(services, scope, sender, 'messages.search_around', args, signal),
  }),

  // Authorized delegated search (DM only, User Bot only)
  defineOp({
    name: 'messages.search_authorized',
    description: 'Search mixed message/file excerpts across selected targets using delegated authorization.',
    botKinds: ['user'],
    scope: 'dm',
    mutating: false,
    privateOnly: true,
    strictRead: true,
    input: s.object({
      targets: s.array(AuthTargetSchema, { min: 1, max: 5 }),
      keyword: s.optional(s.string({ max: 64 })),
      filters: s.optional(AuthSearchFiltersSchema),
      limit: s.optional(s.integer({ min: 1, max: 10 })),
      continuation: s.optional(ContinuationSchema),
      sort: s.optional(s.enum(['time_desc', 'time_asc', 'relevance'] as const)),
    }),
    handler: ({ services, scope, sender, args, signal }) => runAuthorizedSearch(services, scope, sender, 'messages.search_authorized', args, signal),
  }),

  defineOp({
    name: 'messages.search_authorized_files',
    description: 'Search file names and indexed excerpts across selected targets using delegated authorization.',
    botKinds: ['user'],
    scope: 'dm',
    mutating: false,
    privateOnly: true,
    strictRead: true,
    input: s.object({
      targets: s.array(AuthTargetSchema, { min: 1, max: 5 }),
      keyword: s.optional(s.string({ max: 64 })),
      filters: s.optional(AuthFileFiltersSchema),
      limit: s.optional(s.integer({ min: 1, max: 10 })),
      continuation: s.optional(ContinuationSchema),
      sort: s.optional(s.enum(['time_desc', 'time_asc', 'relevance'] as const)),
    }),
    handler: ({ services, scope, sender, args, signal }) => runAuthorizedSearch(services, scope, sender, 'messages.search_authorized_files', args, signal),
  }),

  defineOp({
    name: 'messages.search_authorized_groups',
    description: 'Summarize channels with visible matching excerpts using delegated authorization.',
    botKinds: ['user'],
    scope: 'dm',
    mutating: false,
    privateOnly: true,
    strictRead: true,
    input: s.object({
      targets: s.array(AuthTargetSchema, { min: 1, max: 5 }),
      keyword: s.optional(s.string({ max: 64 })),
      filters: s.optional(AuthSearchFiltersSchema),
    }),
    handler: ({ services, scope, sender, args, signal }) => runAuthorizedSearch(services, scope, sender, 'messages.search_authorized_groups', args, signal),
  }),

  // Target discovery & delivery (User Bot only)
  defineOp({
    name: 'messages.resolve_targets',
    description: 'Resolve an explicitly named group/topic that both requester and Bot belong to.',
    botKinds: ['user'],
    scope: 'dm',
    mutating: false,
    privateOnly: true,
    strictRead: true,
    input: s.object({
      name: s.string({ min: 1, max: 100, trim: true }),
      kind: s.optional(s.enum(['all', 'group', 'thread'] as const)),
      limit: s.optional(s.integer({ min: 1, max: 5 })),
    }),
    async handler({ services, scope, sender, args, signal }) {
      const [sp, bp] = await Promise.all([services.principal(sender, signal), services.principal(services.config.botUid, signal)])
      if (sp !== 'human' || bp !== 'user_bot') fail('requester_not_allowed')
      const kind = args.kind ?? 'all'
      const size = args.limit ?? 5
      const q = new URLSearchParams({ name: trimWhitespace(args.name), kind, limit: '20' })
      const raw = await services.call(`/v1/bot/resolve/targets?${q}`, undefined, signal)
      if (!isPlainObject(raw) || !Array.isArray(raw['candidates']) || typeof raw['truncated'] !== 'boolean') {
        fail('invalid_target_response')
      }
      const candidates = []
      for (const c of raw['candidates']) {
        if (!isPlainObject(c)) continue
        try {
          const res = await resolveTargetAccess(services, { channel_id: c['channel_id'] as string, channel_type: c['channel_type'] as 1 | 2 | 5 }, sender, signal)
          candidates.push(res.target)
        } catch (err) {
          if (!(err instanceof ChannelApiError)) throw err
        }
      }
      await services.access(scope, sender, false, signal, true)
      const limited = candidates.slice(0, size)
      return {
        candidates: limited,
        truncated: raw['truncated'] || candidates.length > size,
        scope: 'requester_and_bot_member_routes',
        needs_choice: limited.length !== 1 || raw['truncated'] || candidates.length > size,
      }
    },
  }),

  defineOp({
    name: 'messages.resolve_people',
    description: 'Find an explicitly named human recipient in the configured Space.',
    botKinds: ['user'],
    scope: 'dm',
    mutating: false,
    privateOnly: true,
    strictRead: true,
    input: s.object({
      name: s.string({ min: 1, max: 80, trim: true }),
      limit: s.optional(s.integer({ min: 1, max: 5 })),
      page: s.optional(s.integer({ min: 1, max: 100 })),
    }),
    async handler({ services, scope, sender, args, signal }) {
      const [sp, bp] = await Promise.all([services.principal(sender, signal), services.principal(services.config.botUid, signal)])
      if (sp !== 'human' || bp !== 'user_bot') fail('requester_not_allowed')
      const size = args.limit ?? 5
      const page = args.page ?? 1
      const q = new URLSearchParams({
        space_id: services.config.spaceId ?? '',
        keyword: trimWhitespace(args.name),
        limit: String(size),
        page: String(page),
      })
      const raw = await services.call(`/v1/bot/space/members?${q}`, undefined, signal)
      const rows = list(raw, size)
      const candidates: Array<{ channel_id: string; channel_type: 1; name: string }> = []
      const seen = new Set<string>()
      for (const row of rows) {
        if (!isPlainObject(row) || !personUid(row['uid']) || ![0, 1].includes(row['robot'] as number) || seen.has(row['uid'])) {
          fail('invalid_member_response')
        }
        seen.add(row['uid'])
        if (row['robot'] !== 0 || row['uid'] === services.config.botUid) continue
        try {
          if ((await services.principal(row['uid'], signal)) === 'human') {
            candidates.push({ channel_id: row['uid'], channel_type: 1, name: identityName(row['name']) })
          }
        } catch (err) {
          if (!(err instanceof ChannelApiError && ['api_not_found', 'api_permission_denied'].includes(err.code))) throw err
        }
      }
      await services.access(scope, sender, false, signal, true)
      const more = rows.length === size
      return {
        candidates,
        page,
        more,
        scope: 'configured_space_humans',
        friendship_checked: false,
        needs_choice: candidates.length !== 1 || more || page !== 1,
      }
    },
  }),

  defineOp({
    name: 'messages.send_target',
    description: 'Send text/Markdown as this Bot to one explicitly identified target.',
    botKinds: ['user'],
    scope: 'any',
    mutating: true,
    privateOnly: true,
    sharedTopicSend: true,
    input: s.object({
      target: TargetRouteSchema,
      text: s.string({ min: 1, max: 4000 }),
      uids: s.optional(s.array(UidSchema, { max: 10 })),
      all: s.optional(s.boolean()),
      confirm_send: s.literal(true),
    }),
    handler: (ctx) => dispatchTargetDelivery('messages.send_target', ctx),
  }),

  defineOp({
    name: 'messages.send_target_file',
    description: 'Send one workspace file/image as this Bot to one explicitly identified target.',
    botKinds: ['user'],
    scope: 'any',
    mutating: true,
    privateOnly: true,
    sharedTopicSend: true,
    requiresFiles: true,
    input: s.object({
      target: TargetRouteSchema,
      path: s.string({ min: 1, max: 1024 }),
      caption: s.optional(s.string({ min: 1, max: 4000 })),
      confirm_send: s.literal(true),
    }),
    handler: (ctx) => dispatchTargetDelivery('messages.send_target_file', ctx),
  }),

  defineOp({
    name: 'messages.send_target_card',
    description: 'Send a structured display card as this Bot to one explicitly identified target.',
    botKinds: ['user'],
    scope: 'any',
    mutating: true,
    privateOnly: true,
    sharedTopicSend: true,
    input: s.object({
      target: TargetRouteSchema,
      confirm_send: s.literal(true),
      title: s.optional(s.string({ min: 1, max: 160 })),
      blocks: s.array(s.unknown(), { min: 1, max: 20 }),
    }),
    handler: (ctx) => dispatchTargetDelivery('messages.send_target_card', ctx),
  }),

  ...(['react', 'pin', 'delete'] as const).map((action) =>
    defineOp({
      name: `messages.${action}`,
      description: 'Unavailable: no reviewed bot-token endpoint for this message mutation.',
      botKinds: ['user'],
      scope: 'any',
      mutating: true,
      available: false,
      unavailableReason: 'unsupported_bot_endpoint',
      input: s.object({ message_id: DecimalIdSchema }),
      async handler() {
        fail('unsupported_bot_endpoint')
      },
    }),
  ),
]
