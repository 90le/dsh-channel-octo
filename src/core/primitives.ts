/**
 * Pure Octo protocol & routing primitives.
 * Leaf module: zero Node.js I/O imports.
 */
import {
  AppBotUidSchema,
  BotTokenSchema,
  ChannelIdSchema,
  GroupNoSchema,
  MAX_INT64,
  OctoBotIdentitySchema,
  ThreadShortIdSchema,
  UidSchema,
  type BotKind,
  type ChannelType,
  type OctoBotIdentity,
} from '../contracts/index.ts'

const DECIMAL_ID_RE = /^[1-9]\d{0,18}$/
const THREAD_ADDRESS_RE = /^([A-Fa-f0-9]{32})____([0-9]{15,20})$/
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface RuleScope {
  readonly group: string
  readonly thread?: string
}

export interface RoutePermissionConfig {
  readonly botUid: string
  readonly botKind: BotKind
  readonly senderPolicy: 'octo' | 'allowlist'
  readonly allowed: ReadonlySet<string>
  readonly channelPolicy: 'joined' | 'allowlist'
  readonly groups?: ReadonlySet<string>
  readonly threads?: ReadonlySet<string>
}

export function decimalId(value: unknown): string | undefined {
  const raw = typeof value === 'string'
    ? value
    : typeof value === 'number' && Number.isSafeInteger(value)
      ? String(value)
      : ''
  if (!DECIMAL_ID_RE.test(raw)) return undefined
  return BigInt(raw) <= MAX_INT64 ? raw : undefined
}

export function isDecimalInt64(value: unknown): value is string {
  return typeof value === 'string' && decimalId(value) === value
}

export function channelSequence(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffffffff
    ? value
    : undefined
}

export function isValidChannelType(value: unknown): value is ChannelType {
  return value === 1 || value === 2 || value === 5
}

export function isValidChannelId(value: unknown): value is string {
  if (typeof value !== 'string' || DANGEROUS_KEYS.has(value)) return false
  return ChannelIdSchema.safeParse(value).ok
}

export function isDirectoryGroup(value: unknown): value is string {
  return typeof value === 'string' && GroupNoSchema.safeParse(value).ok
}

export function isThreadShortId(value: unknown): value is string {
  return typeof value === 'string' && ThreadShortIdSchema.safeParse(value).ok
}

export function routeKey(channelType: ChannelType, channelId: string): string {
  if (!isValidChannelType(channelType)) {
    throw new Error('invalid_channel_type')
  }
  if (!isValidChannelId(channelId)) {
    throw new Error('invalid_channel_id')
  }
  return `${channelType}:${channelId}`
}

export function parseRouteKey(key: string): { channelType: ChannelType; channelId: string } | undefined {
  if (typeof key !== 'string') return undefined
  // The persisted conversation key is a tuple, while scheduler and older
  // backfill rows use type:address. Never expose the optional session scope.
  if (key.startsWith('[')) {
    let tuple: unknown
    try { tuple = JSON.parse(key) } catch { return undefined }
    if (!Array.isArray(tuple) || (tuple.length !== 2 && tuple.length !== 3)) return undefined
    if (tuple.length === 3 && typeof tuple[2] !== 'string') return undefined
    const [channelType, channelId] = tuple
    if (!isValidChannelType(channelType) || !isValidChannelId(channelId)) return undefined
    return { channelType, channelId }
  }
  const idx = key.indexOf(':')
  if (idx <= 0) return undefined
  const typeNum = Number(key.slice(0, idx))
  const channelId = key.slice(idx + 1)
  if (!isValidChannelType(typeNum) || !isValidChannelId(channelId)) return undefined
  return { channelType: typeNum, channelId }
}

export function conversationKey(channelType: ChannelType, channelId: string, scope?: string): string {
  // A UID can contain a colon. Escape route-shaped UIDs to avoid accidentally
  // resuming a group session stored under a legacy backfill key.
  if (channelType === 1 && !scope && !parseRouteKey(channelId)) return channelId
  return scope === undefined
    ? JSON.stringify([channelType, channelId])
    : JSON.stringify([channelType, channelId, scope])
}

export function ruleScope(channelType: number, address: unknown): RuleScope | undefined {
  if (typeof address !== 'string') return undefined
  if (
    channelType === 2
    && isValidChannelId(address)
    && !address.includes('____')
    && address !== '.'
    && address !== '..'
  ) {
    return { group: address }
  }
  if (channelType === 5) {
    const parts = THREAD_ADDRESS_RE.exec(address)
    if (parts && parts[1] && parts[2]) {
      return { group: parts[1], thread: parts[2] }
    }
  }
  return undefined
}

export function permitsRoute(
  config: RoutePermissionConfig,
  sender: unknown,
  channelType: number,
  channelId: unknown,
): boolean {
  if (
    typeof sender !== 'string'
    || !UidSchema.safeParse(sender).ok
    || sender === config.botUid
    || (config.senderPolicy !== 'octo' && !config.allowed.has(sender))
  ) {
    return false
  }
  if (typeof channelId !== 'string') return false
  if (channelType === 1) return channelId === sender
  if (config.botKind === 'app') return false
  if (config.channelPolicy === 'joined') return ruleScope(channelType, channelId) !== undefined
  if (channelType === 2) return config.groups?.has(channelId) === true
  if (channelType === 5) return config.threads?.has(channelId) === true
  return false
}

export function tokenBotKind(token: unknown): BotKind | undefined {
  if (typeof token !== 'string' || !BotTokenSchema.safeParse(token).ok) return undefined
  if (token.startsWith('app_')) return 'app'
  if (token.startsWith('bf_')) return 'user'
  return undefined
}

export function validToken(value: unknown, expectedKind?: BotKind): value is string {
  const kind = tokenBotKind(value)
  if (!kind) return false
  if (expectedKind !== undefined && kind !== expectedKind) return false
  return true
}

export function validBotIdentity(value: unknown): value is OctoBotIdentity {
  const parsed = OctoBotIdentitySchema.safeParse(value)
  if (!parsed.ok) return false
  const { botUid, botKind } = parsed.value
  const isAppUid = AppBotUidSchema.safeParse(botUid).ok
  if (botKind === 'app') return isAppUid
  return !isAppUid
}
