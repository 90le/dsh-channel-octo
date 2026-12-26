/**
 * Pure leaf helpers for Octo protocol primitives, validation, and route parsing.
 * Imports only shared contracts — zero Node I/O, zero cycles.
 */
import {
  AppBotUidSchema,
  BotTokenSchema,
  ChannelSeqSchema,
  DecimalIdSchema,
  GroupNoSchema,
  OFFICIAL_OCTO_API,
  ThreadShortIdSchema,
  UidSchema,
  type BotKind,
  type ChannelId,
  type ChannelSeq,
  type ChannelType,
  type DecimalId,
  type SlashCommand,
} from '../../contracts/index.ts'

export { OFFICIAL_OCTO_API }

const OFFICIAL_STORAGE = 'https://im-data-1255521909.cos.ap-beijing.myqcloud.com'
export const OFFICIAL_UPLOAD_ORIGINS: readonly string[] = Object.freeze([OFFICIAL_STORAGE])
export const OFFICIAL_DOWNLOAD_ORIGINS: readonly string[] = Object.freeze([
  'https://cdn.deepminer.com.cn',
  OFFICIAL_STORAGE,
])

export interface RuleScope {
  readonly group: string
  readonly thread?: string
}

export interface RouteRef {
  readonly channel_type: ChannelType
  readonly channel_id: string
}

export interface BotIdentityInput {
  readonly botUid?: unknown
  readonly spaceId?: unknown
  readonly botKind?: BotKind | undefined
}

export interface PermitsRouteConfig {
  readonly botUid: string
  readonly botKind?: BotKind | undefined
  readonly senderPolicy: 'octo' | 'allowlist'
  readonly channelPolicy: 'joined' | 'allowlist'
  readonly allowed: ReadonlySet<string>
  readonly groups?: ReadonlySet<string>
  readonly threads?: ReadonlySet<string>
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function validUid(value: unknown): value is string {
  return UidSchema.safeParse(value).ok
}

export function validToken(value: unknown): value is string {
  return BotTokenSchema.safeParse(value).ok
}

export function validBotIdentity(config: BotIdentityInput | null | undefined): boolean {
  if (!config || !validUid(config.botUid)) return false
  if (config.botKind === 'app') {
    return AppBotUidSchema.safeParse(config.botUid).ok && config.spaceId === null
  }
  return (config.botKind === undefined || config.botKind === 'user') && validUid(config.spaceId)
}

export function decimalId(value: unknown): DecimalId | undefined {
  const str = typeof value === 'string'
    ? value
    : typeof value === 'number' && Number.isSafeInteger(value)
      ? String(value)
      : ''
  const parsed = DecimalIdSchema.safeParse(str)
  return parsed.ok ? parsed.value : undefined
}

export function channelSequence(value: unknown): ChannelSeq | undefined {
  const parsed = ChannelSeqSchema.safeParse(value)
  return parsed.ok ? parsed.value : undefined
}

export function ruleScope(channelType: unknown, channelId: unknown): RuleScope | undefined {
  if (typeof channelId !== 'string') return undefined
  if (channelType === 2) {
    if (GroupNoSchema.safeParse(channelId).ok) return { group: channelId }
    return undefined
  }
  if (channelType === 5) {
    const idx = channelId.indexOf('____')
    if (idx === -1) return undefined
    const group = channelId.slice(0, idx)
    const thread = channelId.slice(idx + 4)
    if (GroupNoSchema.safeParse(group).ok && ThreadShortIdSchema.safeParse(thread).ok) {
      return { group, thread }
    }
    return undefined
  }
  return undefined
}

export function apiEndpoint(input: string): string {
  const url = new URL(input)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('api_base_must_be_https')
  }
  return url.href.replace(/\/+$/, '')
}

export function mediaOrigins(config: {
  readonly apiBase: string
  readonly mediaDownloadOrigins?: readonly string[] | undefined
  readonly mediaUploadOrigins?: readonly string[] | undefined
}): { readonly download: readonly string[] | undefined; readonly upload: readonly string[] | undefined } {
  let official = false
  try {
    official = apiEndpoint(config.apiBase) === OFFICIAL_OCTO_API
  } catch {
    official = false
  }
  return {
    download: config.mediaDownloadOrigins === undefined && official
      ? OFFICIAL_DOWNLOAD_ORIGINS
      : config.mediaDownloadOrigins,
    upload: config.mediaUploadOrigins === undefined && official
      ? OFFICIAL_UPLOAD_ORIGINS
      : config.mediaUploadOrigins,
  }
}

export function permitsRoute(
  config: PermitsRouteConfig,
  sender: unknown,
  channelType: unknown,
  channelId: unknown,
): boolean {
  if (
    typeof sender !== 'string'
    || !validUid(sender)
    || sender === config.botUid
    || (config.senderPolicy !== 'octo' && !config.allowed.has(sender))
  ) {
    return false
  }
  if (channelType === 1) return channelId === sender
  if (config.botKind === 'app') return false
  if (typeof channelId !== 'string') return false
  if (config.channelPolicy === 'joined') return ruleScope(channelType, channelId) !== undefined
  if (channelType === 2) return config.groups?.has(channelId) === true
  if (channelType === 5) return config.threads?.has(channelId) === true
  return false
}

export function isTruthyFlag(value: unknown): boolean {
  return value === 1 || value === true
}

/**
 * Parse JSON while preserving Go int64 `event_id` and `message_id` digits verbatim.
 */
export function readJson(text: string): unknown {
  return JSON.parse(text, (key, value: unknown, context?: { source?: string }) => {
    if ((key === 'event_id' || key === 'message_id') && typeof value === 'number' && typeof context?.source === 'string') {
      return context.source
    }
    return value
  })
}

export interface SafeCommandResult {
  readonly kind: 'text' | 'command' | 'blocked'
  readonly command?: SlashCommand
  readonly arg?: string
}

const SAFE_COMMANDS: ReadonlySet<SlashCommand> = new Set([
  'help',
  'status',
  'new',
  'stop',
  'compact',
  'rules',
  'tools',
  'model',
])

const COMMAND_ARGS_ALLOWED: ReadonlySet<SlashCommand> = new Set(['model', 'rules', 'tools'])
const REQUIRES_APPROVED_ACTOR: ReadonlySet<SlashCommand> = new Set(['stop', 'new', 'compact', 'model'])

/**
 * Safe slash command parser for inbound Octo messages.
 * Multi-segment POSIX paths (e.g. `/usr/bin/node`) pass through as ordinary text.
 */
const MENTION_PREFIX_RE = /^(?:@\[[^\]\r\n]+\]|[@＠]\S+)[ \t]+/u
const STRUCTURED_MENTION_PREFIX_RE = /^[@＠]\[([\w.-]+):[^\]\r\n]+\]$/u

function targetsOnlyBot(
  botUid: string | undefined,
  mention: {
    readonly uids?: readonly string[]
    readonly all?: unknown
    readonly ais?: unknown
    readonly humans?: unknown
  } | null | undefined,
): boolean {
  if (typeof botUid !== 'string' || !botUid || !mention || !Array.isArray(mention.uids)) return false
  if (mention.uids.length !== 1 || mention.uids[0] !== botUid) return false
  return [mention.all, mention.ais, mention.humans].every(
    (value) => value === undefined || value === null || value === false || value === 0,
  )
}

export function parseSafeSlashCommand(
  rawText: string,
  config: {
    readonly dmCommands?: 'off' | 'safe'
    readonly groupCommands?: 'off' | 'safe'
  },
  options: {
    readonly routeAllowed: boolean
    readonly channelType: ChannelType
    readonly hasAttachments: boolean
    readonly actorApproved: boolean
    readonly isBotOwner?: boolean
    readonly botUid?: string
    readonly mention?: {
      readonly uids?: readonly string[]
      readonly all?: unknown
      readonly ais?: unknown
      readonly humans?: unknown
      readonly entities?: readonly { readonly uid?: unknown; readonly offset?: unknown; readonly length?: unknown }[]
    } | null
  },
): SafeCommandResult {
  if (!options.routeAllowed) return { kind: 'text' }
  const isGroup = options.channelType === 2 || options.channelType === 5
  const rawTrimmed = rawText.trimStart()
  let trimmed = rawTrimmed.trim()
  let strippedMentionPrefix = false

  if (isGroup) {
    // 1. Prefer exact mention entity at offset 0 (handles bot display names with spaces).
    const entities = options.mention?.entities
    const leadingEntity = Array.isArray(entities)
      ? entities.find((e) => (
          e
          && e.offset === 0
          && typeof e.length === 'number'
          && e.length > 0
          && e.length <= rawTrimmed.length
          && e.uid === options.botUid
        ))
      : undefined
    if (leadingEntity && typeof leadingEntity.length === 'number') {
      const after = rawTrimmed.slice(leadingEntity.length)
      if (/^[ \t]+/u.test(after)) {
        trimmed = after.trim()
        strippedMentionPrefix = true
      }
    } else {
      const prefixMatch = MENTION_PREFIX_RE.exec(trimmed)
      if (prefixMatch) {
        const prefixToken = prefixMatch[0].trimEnd()
        const structured = STRUCTURED_MENTION_PREFIX_RE.exec(prefixToken)
        if (structured && options.botUid && structured[1] !== options.botUid) {
          return { kind: 'text' }
        }
        trimmed = trimmed.slice(prefixMatch[0].length).trim()
        strippedMentionPrefix = true
      }
    }
  }

  if (!trimmed.startsWith('/')) return { kind: 'text' }
  // Multi-segment POSIX path like /foo/bar passes through as ordinary text.
  const firstTokenEnd = trimmed.search(/\s/)
  const firstToken = firstTokenEnd === -1 ? trimmed : trimmed.slice(0, firstTokenEnd)
  if (firstToken.slice(1).includes('/')) return { kind: 'text' }
  // Strip optional @bot mention suffix like /status@my_bot.
  const match = /^\/([a-z][a-z0-9_-]{0,31})(?:@([A-Za-z0-9_.:@-]{1,128}))?$/i.exec(firstToken)
  if (!match || !match[1]) return { kind: 'text' }
  const candidate = match[1].toLowerCase() as SlashCommand
  if (!SAFE_COMMANDS.has(candidate)) return { kind: 'text' }

  const suffixTarget = match[2]
  if (isGroup) {
    const targetedBySuffix = Boolean(suffixTarget && options.botUid && suffixTarget === options.botUid)
    if (suffixTarget && options.botUid && suffixTarget !== options.botUid) {
      return { kind: 'text' }
    }
    const targetedByMention = strippedMentionPrefix && targetsOnlyBot(options.botUid, options.mention)
    if (!targetedByMention && !targetedBySuffix) {
      // Bare `/new` or multi-mention commands in groups are left alone as ordinary text.
      return { kind: 'text' }
    }
    // Reject additional leading mentions like `@Bot @Other /new`.
    if (strippedMentionPrefix && MENTION_PREFIX_RE.test(trimmed)) {
      return { kind: 'text' }
    }
  }

  if (options.hasAttachments) return { kind: 'blocked' }
  const policy = options.channelType === 1
    ? (config.dmCommands ?? 'safe')
    : (config.groupCommands ?? 'safe')
  if (policy === 'off') return { kind: 'blocked' }
  if (REQUIRES_APPROVED_ACTOR.has(candidate) && !options.actorApproved && !options.isBotOwner) {
    return { kind: 'blocked' }
  }
  const rest = firstTokenEnd === -1 ? '' : trimmed.slice(firstTokenEnd).trim()
  if (rest && !COMMAND_ARGS_ALLOWED.has(candidate)) {
    return { kind: 'blocked' }
  }
  return {
    kind: 'command',
    command: candidate,
    ...(rest ? { arg: rest.slice(0, 200) } : {}),
  }
}

export function sanitizeChannelId(value: unknown): ChannelId | undefined {
  if (typeof value !== 'string') return undefined
  return validUid(value) ? value : undefined
}
