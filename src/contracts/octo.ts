/**
 * Octo protocol primitives and wire DTO contracts.
 * Portable: zero Node.js or external imports.
 */
import { s, type Infer } from './schema.ts'

export const MAX_INT64 = 9223372036854775807n
const DECIMAL_ID_RE = /^[1-9]\d{0,18}$/
const UID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/
const APP_BOT_UID_RE = /^app_[A-Za-z0-9_-]+_bot$/
const BOT_TOKEN_RE = /^(app|bf)_[A-Za-z0-9_-]{1,512}$/
const GROUP_NO_RE = /^[a-fA-F0-9]{32}$/
const THREAD_SHORT_ID_RE = /^[0-9]{15,20}$/

export const DecimalIdSchema = s.string({
  min: 1,
  max: 19,
  pattern: DECIMAL_ID_RE,
  refine: (value) => BigInt(value) <= MAX_INT64,
  message: 'expected positive signed int64 decimal string',
})
export type DecimalId = Infer<typeof DecimalIdSchema>

export const ChannelSeqSchema = s.integer({ min: 1, max: 0xffffffff })
export type ChannelSeq = Infer<typeof ChannelSeqSchema>

export const UidSchema = s.string({ min: 1, max: 128, pattern: UID_RE })
export type Uid = Infer<typeof UidSchema>

export const AppBotUidSchema = s.string({ min: 1, max: 128, pattern: APP_BOT_UID_RE })
export const BotTokenSchema = s.string({ min: 4, max: 520, pattern: BOT_TOKEN_RE })
export const GroupNoSchema = s.string({ min: 32, max: 32, pattern: GROUP_NO_RE })
export const ThreadShortIdSchema = s.string({ min: 15, max: 20, pattern: THREAD_SHORT_ID_RE })

export const ChannelIdSchema = s.string({ min: 1, max: 128, pattern: UID_RE })
export type ChannelId = Infer<typeof ChannelIdSchema>

export const ChannelTypeSchema = s.enum([1, 2, 5] as const)
export type ChannelType = Infer<typeof ChannelTypeSchema>

export const BotKindSchema = s.enum(['user', 'app'] as const)
export type BotKind = Infer<typeof BotKindSchema>

export const TransportModeSchema = s.enum(['websocket', 'events'] as const)
export type TransportMode = Infer<typeof TransportModeSchema>

export const WafProfileSchema = s.enum(['compact', 'display', 'typing'] as const)
export type WafProfile = Infer<typeof WafProfileSchema>

export const ApiErrorCategorySchema = s.enum([
  'api_invalid_request',
  'api_authentication_failed',
  'api_permission_denied',
  'api_not_found',
  'api_method_not_allowed',
  'api_conflict',
  'api_rate_limited',
  'api_disabled',
  'api_unavailable',
  'api_unsupported',
  'api_internal_error',
  'waf_blocked',
] as const)
export type ApiErrorCategory = Infer<typeof ApiErrorCategorySchema>

export const OctoGroupSummarySchema = s.object({
  group_no: GroupNoSchema,
  space_id: s.optional(UidSchema),
  name: s.optional(s.string({ max: 200 })),
  status: s.optional(s.integer({ min: 0, max: 10 })),
})
export type OctoGroupSummary = Infer<typeof OctoGroupSummarySchema>

export const OctoThreadSummarySchema = s.object({
  group_no: GroupNoSchema,
  short_id: ThreadShortIdSchema,
  channel_id: ChannelIdSchema,
  channel_type: s.literal(5),
  name: s.optional(s.string({ max: 200 })),
  status: s.integer({ min: 0, max: 10 }),
})
export type OctoThreadSummary = Infer<typeof OctoThreadSummarySchema>

export const OctoBotIdentitySchema = s.object({
  botUid: UidSchema,
  spaceId: s.nullable(UidSchema),
  botKind: BotKindSchema,
  ownerUid: s.optional(UidSchema),
})
export type OctoBotIdentity = Infer<typeof OctoBotIdentitySchema>

export const OctoCardHealthSchema = s.object({
  profile: WafProfileSchema,
  wafBlockedCount: s.integer({ min: 0 }),
  lastWafAt: s.nullable(s.string({ max: 64 })),
})
export type OctoCardHealth = Infer<typeof OctoCardHealthSchema>
