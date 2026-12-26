/**
 * Configuration, policy, override, and proactive push schemas for v3.0.
 * Zero legacy v1/v2 baggage: no assistants dual-track, no octo-text, no handoffOnNew.
 */
import { s, type Infer } from './schema.ts'
import { BotKindSchema, ChannelIdSchema, ChannelTypeSchema, TransportModeSchema, UidSchema } from './octo.ts'

export const OFFICIAL_OCTO_API = 'https://im.deepminer.com.cn/api'
export const DEFAULT_REPLY_TIMEOUT_MS = 180_000
export const MAX_CONCURRENT_TURNS = 8
export const CLOSE_DEADLINE_MS = 4_000

export const SenderPolicySchema = s.enum(['octo', 'allowlist'] as const)
export type SenderPolicy = Infer<typeof SenderPolicySchema>

export const ChannelPolicySchema = s.enum(['joined', 'allowlist'] as const)
export type ChannelPolicy = Infer<typeof ChannelPolicySchema>

export const MentionPolicySchema = s.enum(['required', 'octo'] as const)
export type MentionPolicy = Infer<typeof MentionPolicySchema>

export const ThreadRuleModeSchema = s.enum(['thread-only', 'inherit-group'] as const)
export type ThreadRuleMode = Infer<typeof ThreadRuleModeSchema>

export const ProgressModeSchema = s.enum(['auto', 'typing', 'off'] as const)
export type ProgressMode = Infer<typeof ProgressModeSchema>

export const ProgressExpansionSchema = s.enum(['collapsed', 'list', 'all'] as const)
export type ProgressExpansion = Infer<typeof ProgressExpansionSchema>

export const ProgressDetailSchema = s.enum(['minimal', 'standard', 'detailed'] as const)
export type ProgressDetail = Infer<typeof ProgressDetailSchema>

export const ToolScopeSchema = s.enum(['private', 'owner', 'admitted'] as const)
export type ToolScope = Infer<typeof ToolScopeSchema>

export const SendModeSchema = s.enum(['queue', 'steer'] as const)
export type SendMode = Infer<typeof SendModeSchema>

export const CommandPolicySchema = s.enum(['off', 'safe'] as const)
export type CommandPolicy = Infer<typeof CommandPolicySchema>

export const IdleMinutesSchema = s.enum([0, 15, 30, 60, 120] as const)
export type IdleMinutes = Infer<typeof IdleMinutesSchema>

export const SlashCommandSchema = s.enum([
  'help',
  'status',
  'new',
  'stop',
  'compact',
  'rules',
  'tools',
  'model',
] as const)
export type SlashCommand = Infer<typeof SlashCommandSchema>

export const TimeoutMsSchema = s.union([
  s.literal('unlimited'),
  s.integer({ min: 1_000, max: 30 * 86_400_000 }),
])
export type TimeoutMs = Infer<typeof TimeoutMsSchema>

export const AccountIdSchema = s.string({
  min: 1,
  max: 64,
  pattern: /^(?:legacy|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/,
})
export type AccountId = Infer<typeof AccountIdSchema>

export const HttpsEndpointSchema = s.string({
  min: 8,
  max: 2048,
  noControlChars: true,
  refine: (value) => {
    try {
      const url = new URL(value)
      return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash
    } catch {
      return false
    }
  },
  message: 'expected HTTPS URL without credentials, query, or hash',
})

export const ServerEndpointInputSchema = s.object({
  endpoint: HttpsEndpointSchema,
  revision: s.string({ min: 1, max: 128 }),
})
export type ServerEndpointInput = Infer<typeof ServerEndpointInputSchema>

/**
 * Per-channel override schema.
 * Structurally forbids permission, hostPermissions, toolScope, allowedUids,
 * senderPolicy, and channelPolicy so overrides can NEVER widen privileges.
 */
export const ChannelOverrideSchema = s.object({
  provider: s.optional(s.string({ min: 1, max: 128, noControlChars: true })),
  model: s.optional(s.string({ min: 1, max: 200, noControlChars: true })),
  reasoningEffort: s.optional(s.string({ min: 1, max: 64, noControlChars: true })),
  agentPreset: s.optional(s.string({ min: 1, max: 128, noControlChars: true })),
  soul: s.optional(s.string({ max: 8_192 })),
  progressDetail: s.optional(ProgressDetailSchema),
  progressExpansion: s.optional(ProgressExpansionSchema),
  autoTranscribeVoice: s.optional(s.boolean()),
  timeoutMs: s.optional(TimeoutMsSchema),
  threadRuleMode: s.optional(ThreadRuleModeSchema),
})
export type ChannelOverride = Infer<typeof ChannelOverrideSchema>

export const SaveOverrideInputSchema = s.object({
  channelId: ChannelIdSchema,
  override: s.nullable(ChannelOverrideSchema),
})
export type SaveOverrideInput = Infer<typeof SaveOverrideInputSchema>

export const AccountRecordSchema = s.object({
  id: AccountIdSchema,
  label: s.string({ min: 1, max: 80, noControlChars: true }),
  botUid: UidSchema,
  spaceId: s.nullable(UidSchema),
  botKind: BotKindSchema,
  secretRef: s.optional(s.string({ pattern: /^DSH_OCTO_ACCOUNT_[0-9A-F]{32}$/ })),
  cwd: s.string({ min: 1, max: 1024, noControlChars: true }),
  transport: TransportModeSchema,
  enabled: s.boolean(),
  provider: s.optional(s.string({ max: 128, noControlChars: true })),
  model: s.optional(s.string({ max: 200, noControlChars: true })),
  reasoningEffort: s.optional(s.string({ max: 64, noControlChars: true })),
  permission: s.string({ min: 1, max: 128, noControlChars: true }),
  agentPreset: s.optional(s.string({ max: 128, noControlChars: true })),
  toolScope: ToolScopeSchema,
  senderPolicy: SenderPolicySchema,
  allowedUids: s.array(UidSchema, { max: 20 }),
  channelPolicy: ChannelPolicySchema,
  allowedGroupIds: s.array(ChannelIdSchema, { max: 50 }),
  allowedThreadIds: s.array(ChannelIdSchema, { max: 50 }),
  mentionPolicy: MentionPolicySchema,
  threadRuleMode: ThreadRuleModeSchema,
  progress: ProgressModeSchema,
  progressDetail: s.optional(ProgressDetailSchema),
  progressExpansion: ProgressExpansionSchema,
  timeoutMs: TimeoutMsSchema,
  maxConcurrentTurns: s.integer({ min: 1, max: MAX_CONCURRENT_TURNS }),
  idleMinutes: IdleMinutesSchema,
  sendMode: SendModeSchema,
  dmCommands: CommandPolicySchema,
  groupCommands: CommandPolicySchema,
  allowFiles: s.boolean(),
  autoTranscribeVoice: s.boolean(),
})
export type AccountRecord = Infer<typeof AccountRecordSchema>

export const AccountCreateInputSchema = s.object({
  revision: s.string({ min: 1, max: 128 }),
  account: s.object({
    label: s.string({ min: 1, max: 80, noControlChars: true }),
    token: s.string({ min: 4, max: 520, pattern: /^(app|bf)_[A-Za-z0-9_-]{1,512}$/ }),
    cwd: s.string({ min: 1, max: 1024, noControlChars: true }),
    provider: s.optional(s.string({ max: 128, noControlChars: true })),
    model: s.optional(s.string({ max: 200, noControlChars: true })),
    reasoningEffort: s.optional(s.string({ max: 64, noControlChars: true })),
    permission: s.optional(s.string({ min: 1, max: 128, noControlChars: true })),
    agentPreset: s.optional(s.string({ max: 128, noControlChars: true })),
    toolScope: s.optional(ToolScopeSchema),
    enabled: s.optional(s.boolean()),
    senderPolicy: s.optional(SenderPolicySchema),
    allowedUids: s.optional(s.array(UidSchema, { max: 20 })),
    idleMinutes: s.optional(IdleMinutesSchema),
    progressDetail: s.optional(ProgressDetailSchema),
    progressExpansion: s.optional(ProgressExpansionSchema),
    sendMode: s.optional(SendModeSchema),
    dmCommands: s.optional(CommandPolicySchema),
    groupCommands: s.optional(CommandPolicySchema),
    allowFiles: s.optional(s.boolean()),
    autoTranscribeVoice: s.optional(s.boolean()),
  }),
})
export type AccountCreateInput = Infer<typeof AccountCreateInputSchema>

export const AccountUpdateInputSchema = s.object({
  revision: s.string({ min: 1, max: 128 }),
  account: s.object({
    label: s.optional(s.string({ min: 1, max: 80, noControlChars: true })),
    token: s.optional(s.string({ min: 4, max: 520, pattern: /^(app|bf)_[A-Za-z0-9_-]{1,512}$/ })),
    cwd: s.optional(s.string({ min: 1, max: 1024, noControlChars: true })),
    provider: s.optional(s.string({ max: 128, noControlChars: true })),
    model: s.optional(s.string({ max: 200, noControlChars: true })),
    reasoningEffort: s.optional(s.string({ max: 64, noControlChars: true })),
    permission: s.optional(s.string({ min: 1, max: 128, noControlChars: true })),
    agentPreset: s.optional(s.string({ max: 128, noControlChars: true })),
    toolScope: s.optional(ToolScopeSchema),
    enabled: s.optional(s.boolean()),
    senderPolicy: s.optional(SenderPolicySchema),
    allowedUids: s.optional(s.array(UidSchema, { max: 20 })),
    idleMinutes: s.optional(IdleMinutesSchema),
    progressDetail: s.optional(ProgressDetailSchema),
    progressExpansion: s.optional(ProgressExpansionSchema),
    sendMode: s.optional(SendModeSchema),
    dmCommands: s.optional(CommandPolicySchema),
    groupCommands: s.optional(CommandPolicySchema),
    allowFiles: s.optional(s.boolean()),
    autoTranscribeVoice: s.optional(s.boolean()),
  }),
})
export type AccountUpdateInput = Infer<typeof AccountUpdateInputSchema>

export const AccountRulesUpdateSchema = s.object({
  revision: s.string({ min: 1, max: 128 }),
  settings: s.object({
    channelPolicy: s.optional(ChannelPolicySchema),
    mentionPolicy: s.optional(MentionPolicySchema),
    threadRuleMode: s.optional(ThreadRuleModeSchema),
    allowedGroupIds: s.optional(s.array(ChannelIdSchema, { max: 50 })),
    allowedThreadIds: s.optional(s.array(ChannelIdSchema, { max: 50 })),
    progress: s.optional(ProgressModeSchema),
    progressDetail: s.optional(ProgressDetailSchema),
    timeoutMs: s.optional(TimeoutMsSchema),
    maxConcurrentTurns: s.optional(s.integer({ min: 1, max: MAX_CONCURRENT_TURNS })),
    autoTranscribeVoice: s.optional(s.boolean()),
  }),
})
export type AccountRulesUpdate = Infer<typeof AccountRulesUpdateSchema>

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,160}$/

export const QuietHoursSchema = s.object({
  start: s.string({ pattern: HHMM_RE }),
  end: s.string({ pattern: HHMM_RE }),
  timezoneOffsetMinutes: s.integer({ min: -720, max: 840 }),
})
export type QuietHours = Infer<typeof QuietHoursSchema>

export const RateLimitSchema = s.object({
  max: s.integer({ min: 1, max: 1_000 }),
  windowMs: s.integer({ min: 1_000, max: 86_400_000 }),
})
export type RateLimit = Infer<typeof RateLimitSchema>

export const ProactiveRouteSchema = s.object({
  routeId: s.optional(s.string({ min: 3, max: 132 })),
  channel_type: ChannelTypeSchema,
  channel_id: ChannelIdSchema,
  label: s.optional(s.nullable(s.string({ max: 120, noControlChars: true }))),
  enabled: s.boolean(),
  rateLimit: RateLimitSchema,
  quietHours: s.optional(s.nullable(QuietHoursSchema)),
})
export type ProactiveRoute = Infer<typeof ProactiveRouteSchema>

export const ProactivePushRequestSchema = s.object({
  channel_type: ChannelTypeSchema,
  channel_id: ChannelIdSchema,
  idempotencyKey: s.string({ min: 1, max: 160, pattern: IDEMPOTENCY_KEY_RE }),
  text: s.optional(s.string({ max: 20_000 })),
  card: s.optional(s.unknown()),
})
export type ProactivePushRequest = Infer<typeof ProactivePushRequestSchema>

export const ProactivePushResultSchema = s.object({
  ok: s.boolean(),
  blocked: s.optional(s.boolean()),
  reason: s.optional(s.string({ max: 64 })),
  mode: s.optional(s.enum(['text', 'card'] as const)),
  delivered: s.optional(s.integer({ min: 0 })),
  retryAfterMs: s.optional(s.integer({ min: 0 })),
  idempotencyKey: s.optional(s.string({ max: 160 })),
})
export type ProactivePushResult = Infer<typeof ProactivePushResultSchema>
