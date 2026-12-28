/**
 * HTTP API response/request DTO contracts and canonical error table for v3.0.
 * Zero legacy webhook/OBO/deferred/assistant codes.
 */
import { s, type Infer } from './schema.ts'
import {
  AccountIdSchema,
  ChannelOverrideSchema,
  CommandPolicySchema,
  IdleMinutesSchema,
  MentionPolicySchema,
  ProactiveRouteSchema,
  ProgressDetailSchema,
  ProgressExpansionSchema,
  ProgressModeSchema,
  SendModeSchema,
  SenderPolicySchema,
  ChannelPolicySchema,
  ThreadRuleModeSchema,
  TimeoutMsSchema,
  ToolScopeSchema,
} from './config.ts'
import { BotKindSchema, ChannelIdSchema, ChannelTypeSchema, TransportModeSchema, UidSchema, WafProfileSchema } from './octo.ts'

export const API_ERROR_STATUS = {
  authentication_required: 401,
  forbidden: 403,
  auth_unavailable: 503,
  not_found: 404,
  accounts_unavailable: 503,
  credential_provider_unavailable: 503,
  account_not_found: 404,
  account_changed: 409,
  account_transition: 409,
  duplicate_bot: 409,
  invalid_account: 400,
  invalid_bot_token: 400,
  bot_identity_mismatch: 400,
  bot_verification_failed: 400,
  workspace_unavailable: 400,
  model_unavailable: 400,
  reasoning_unavailable: 400,
  permission_unavailable: 400,
  settings_changed: 409,
  channel_not_configured: 409,
  transport_managed_by_host: 400,
  invalid_settings: 400,
  invalid_concurrent_turns: 400,
  settings_not_saved: 500,
  invalid_instruction: 400,
  instruction_changed: 409,
  instruction_unavailable: 500,
  invalid_bot_commands: 400,
  bot_commands_failed: 502,
  invalid_server: 400,
  app_bot_operation_unavailable: 400,
  review_not_found: 404,
  invalid_review_action: 400,
  invalid_review_seq: 400,
  requeue_refused: 409,
  invalid_config_object: 400,
  invalid_import_payload: 400,
  invalid_channel_override: 400,
  invalid_channel_id: 400,
  channel_override_privilege_escalation: 403,
  invalid_route: 400,
  invalid_route_label: 400,
  invalid_channel_type: 400,
  invalid_quiet_hours: 400,
  invalid_quiet_hours_offset: 400,
  invalid_rate_limit: 400,
  route_not_registered: 404,
  route_disabled: 409,
  quiet_hours_active: 429,
  rate_limited: 429,
  permission_denied: 403,
  telemetry_unavailable: 503,
  eco_unavailable: 503,
  doctor_unavailable: 503,
  reviews_unavailable: 503,
  upgrade_check_unavailable: 503,
  unsupported_platform: 400,
  release_not_found: 502,
  release_asset_not_found: 502,
  checksum_missing: 502,
  checksum_mismatch: 502,
  untrusted_download_origin: 502,
  download_failed: 502,
  download_too_large: 502,
  invalid_archive: 502,
  corrupt_archive: 502,
  unsafe_archive_entry: 502,
  archive_binary_not_found: 502,
  invalid_bin_dir: 500,
  channel_status_unavailable: 500,
} as const satisfies Record<string, number>

export type ApiErrorCode = keyof typeof API_ERROR_STATUS

export const AccountStatusSchema = s.enum([
  'disabled',
  'starting',
  'online',
  'reconnecting',
  'stopping',
  'waiting_credentials',
  'faulted',
] as const)
export type AccountStatus = Infer<typeof AccountStatusSchema>

export const JobStateSchema = s.enum([
  'queued',
  'running',
  'ready',
  'sending',
  'sent',
  'stopped',
  'review',
  'ignored',
] as const)
export type JobState = Infer<typeof JobStateSchema>

/**
 * Unified telemetry & KPI metrics contract.
 * Explicitly includes turnsTotal, wafBlocks, and reviewCount to prevent drift.
 */
export const AccountMetricsSchema = s.object({
  turnsTotal: s.integer({ min: 0 }),
  turnsSucceeded: s.integer({ min: 0 }),
  turnsFailed: s.integer({ min: 0 }),
  turnsStopped: s.integer({ min: 0 }),
  activeTurns: s.integer({ min: 0 }),
  avgTtftMs: s.nullable(s.integer({ min: 0 })),
  p95TtftMs: s.nullable(s.integer({ min: 0 })),
  avgDurationMs: s.nullable(s.integer({ min: 0 })),
  p95DurationMs: s.nullable(s.integer({ min: 0 })),
  wsReconnects: s.integer({ min: 0 }),
  wafBlocks: s.integer({ min: 0 }),
  rateLimited429Count: s.integer({ min: 0 }),
  contextTruncations: s.integer({ min: 0 }),
  questionWaits: s.integer({ min: 0 }),
  approvalWaits: s.integer({ min: 0 }),
  compactions: s.integer({ min: 0 }),
  reviewCount: s.integer({ min: 0 }),
})
export type AccountMetrics = Infer<typeof AccountMetricsSchema>

export const TelemetrySnapshotSchema = s.object({
  accountId: AccountIdSchema,
  status: AccountStatusSchema,
  startedAt: s.string({ max: 64 }),
  updatedAt: s.string({ max: 64 }),
  metrics: AccountMetricsSchema,
})
export type TelemetrySnapshot = Infer<typeof TelemetrySnapshotSchema>

export const ConversationSummarySchema = s.object({
  id: s.string({ min: 1, max: 128 }),
  accountId: AccountIdSchema,
  accountLabel: s.string({ max: 80 }),
  type: ChannelTypeSchema,
  address: ChannelIdSchema,
  name: s.optional(s.string({ max: 200 })),
  groupId: s.optional(s.string({ max: 128 })),
  groupName: s.optional(s.string({ max: 200 })),
  state: s.optional(s.enum(['queued', 'running', 'ready', 'sending', 'sent', 'stopped', 'review', 'ignored', 'waiting'] as const)),
  issue: s.optional(s.string({ max: 128 })),
  historical: s.boolean(),
  updatedAt: s.integer({ min: 0 }),
})
export type ConversationSummary = Infer<typeof ConversationSummarySchema>

export const AccountConfigViewSchema = s.object({
  botUid: UidSchema,
  spaceId: s.nullable(UidSchema),
  botKind: BotKindSchema,
  apiBase: s.string({ max: 2048 }),
  cwd: s.string({ max: 1024 }),
  transport: TransportModeSchema,
  senderPolicy: SenderPolicySchema,
  channelPolicy: ChannelPolicySchema,
  mentionPolicy: MentionPolicySchema,
  threadRuleMode: ThreadRuleModeSchema,
  progress: ProgressModeSchema,
  progressDetail: s.optional(ProgressDetailSchema),
  progressExpansion: ProgressExpansionSchema,
  timeoutMs: TimeoutMsSchema,
  maxConcurrentTurns: s.integer({ min: 1, max: 8 }),
  autoTranscribeVoice: s.boolean(),
  allowedUids: s.array(UidSchema),
  allowedGroupIds: s.array(ChannelIdSchema),
  allowedThreadIds: s.array(ChannelIdSchema),
})
export type AccountConfigView = Infer<typeof AccountConfigViewSchema>

export const AccountSummarySchema = s.object({
  id: AccountIdSchema,
  label: s.string({ max: 80 }),
  enabled: s.boolean(),
  status: AccountStatusSchema,
  connectionIssue: s.optional(s.string({ max: 128 })),
  botUid: UidSchema,
  spaceId: s.nullable(UidSchema),
  botKind: BotKindSchema,
  cwd: s.string({ max: 1024 }),
  transport: TransportModeSchema,
  provider: s.string({ max: 128 }),
  model: s.string({ max: 200 }),
  reasoningEffort: s.string({ max: 64 }),
  permission: s.string({ max: 128 }),
  agentPreset: s.string({ max: 128 }),
  toolScope: ToolScopeSchema,
  idleMinutes: IdleMinutesSchema,
  progressDetail: s.optional(ProgressDetailSchema),
  progressExpansion: ProgressExpansionSchema,
  sendMode: SendModeSchema,
  dmCommands: CommandPolicySchema,
  groupCommands: CommandPolicySchema,
  allowFiles: s.boolean(),
  autoTranscribeVoice: s.boolean(),
  senderPolicy: SenderPolicySchema,
  allowedUids: s.array(UidSchema),
  revision: s.optional(s.string({ max: 128 })),
  config: s.nullable(AccountConfigViewSchema),
  metrics: AccountMetricsSchema,
})
export type AccountSummary = Infer<typeof AccountSummarySchema>

export const OverviewResponseSchema = s.object({
  version: s.integer({ min: 1 }),
  uiVersion: s.string({ max: 64 }),
  accountRevision: s.string({ max: 128 }),
  canManage: s.boolean(),
  credentialAvailable: s.boolean(),
  server: s.object({
    current: s.string({ max: 2048 }),
    pending: s.string({ max: 2048 }),
    default: s.string({ max: 2048 }),
  }),
  accounts: s.array(AccountSummarySchema),
  conversations: s.array(ConversationSummarySchema),
})
export type OverviewResponse = Infer<typeof OverviewResponseSchema>

export const ChannelSummarySchema = s.object({
  channelType: ChannelTypeSchema,
  channelId: ChannelIdSchema,
  name: s.string({ max: 200 }),
  groupId: s.optional(s.string({ max: 128 })),
  groupName: s.optional(s.string({ max: 200 })),
  source: s.enum(['live', 'local'] as const),
})
export type ChannelSummary = Infer<typeof ChannelSummarySchema>

export const ChannelListResponseSchema = s.object({
  accountId: AccountIdSchema,
  botKind: BotKindSchema,
  liveFetched: s.boolean(),
  channels: s.array(ChannelSummarySchema),
})
export type ChannelListResponse = Infer<typeof ChannelListResponseSchema>

export const OverridesResponseSchema = s.object({
  accountId: AccountIdSchema,
  accountRevision: s.string({ max: 128 }),
  overrides: s.record(ChannelIdSchema, ChannelOverrideSchema),
  channels: s.array(ChannelSummarySchema),
})
export type OverridesResponse = Infer<typeof OverridesResponseSchema>

export const ProactiveRoutesResponseSchema = s.object({
  accountId: AccountIdSchema,
  accountRevision: s.string({ max: 128 }),
  routes: s.array(ProactiveRouteSchema),
})
export type ProactiveRoutesResponse = Infer<typeof ProactiveRoutesResponseSchema>

export const DoctorCheckLevelSchema = s.enum(['ok', 'warn', 'error'] as const)
export const DoctorCheckSchema = s.object({
  id: s.string({ min: 1, max: 64 }),
  level: DoctorCheckLevelSchema,
  title: s.string({ max: 120 }),
  detail: s.string({ max: 400 }),
})
export type DoctorCheck = Infer<typeof DoctorCheckSchema>

export const DoctorReportSchema = s.object({
  accountId: AccountIdSchema,
  checkedAt: s.string({ max: 64 }),
  overall: DoctorCheckLevelSchema,
  cards: s.object({
    profile: WafProfileSchema,
    wafBlockedCount: s.integer({ min: 0 }),
  }),
  checks: s.array(DoctorCheckSchema),
})
export type DoctorReport = Infer<typeof DoctorReportSchema>

export const ReviewActionInputSchema = s.object({
  action: s.enum(['archive', 'dismiss', 'requeue'] as const),
})
export type ReviewActionInput = Infer<typeof ReviewActionInputSchema>

export const ReviewJobSchema = s.object({
  seq: s.integer({ min: 1 }),
  messageId: s.string({ max: 128 }),
  channelType: ChannelTypeSchema,
  channelId: ChannelIdSchema,
  issue: s.string({ max: 128 }),
  attempts: s.integer({ min: 0 }),
  hasResultId: s.boolean(),
  canRequeue: s.boolean(),
  receivedMs: s.integer({ min: 0 }),
})
export type ReviewJob = Infer<typeof ReviewJobSchema>

export interface ReviewListOptions {
  readonly limit?: number
  readonly offset?: number
  readonly beforeSeq?: number
}

export const ReviewListResponseSchema = s.object({
  accountId: AccountIdSchema,
  items: s.array(ReviewJobSchema),
  nextBeforeSeq: s.optional(s.integer({ min: 1 })),
})
export type ReviewListResponse = Infer<typeof ReviewListResponseSchema>

export const AccountOptionsResponseSchema = s.object({
  models: s.array(s.object({
    provider: s.string({ max: 128 }),
    model: s.string({ max: 200 }),
    label: s.string({ max: 200 }),
    reasoningEfforts: s.array(s.string({ max: 64 })),
  })),
  agentPresets: s.array(s.object({
    id: s.string({ max: 128 }),
    label: s.string({ max: 200 }),
    isDefault: s.optional(s.boolean()),
    defaultTarget: s.optional(s.string({ max: 128 })),
  })),
  workspaces: s.array(s.object({
    id: s.string({ max: 1024 }),
    path: s.string({ max: 1024 }),
    title: s.string({ max: 200 }),
  })),
  policies: s.array(s.object({
    id: s.string({ max: 128 }),
    label: s.string({ max: 200 }),
    disabled: s.optional(s.boolean()),
  })),
})
export type AccountOptionsResponse = Infer<typeof AccountOptionsResponseSchema>

export const EcoDomainSchema = s.object({
  id: s.string({ max: 64 }),
  name: s.string({ max: 64 }),
  labelZh: s.string({ max: 64 }),
})

export const EcoCliStatusSchema = s.object({
  available: s.boolean(),
  version: s.nullable(s.string({ max: 64 })),
  binaryPath: s.nullable(s.string({ max: 1024 })),
  managed: s.boolean(),
  domains: s.array(EcoDomainSchema),
})
export type EcoCliStatus = Infer<typeof EcoCliStatusSchema>

export const EcoUpdateCheckSchema = s.object({
  currentVersion: s.nullable(s.string({ max: 64 })),
  latestVersion: s.nullable(s.string({ max: 64 })),
  updateAvailable: s.boolean(),
})
export type EcoUpdateCheck = Infer<typeof EcoUpdateCheckSchema>

export const UpgradeCheckResponseSchema = s.object({
  idle: s.boolean(),
  accounts: s.array(s.object({
    accountId: AccountIdSchema,
    idle: s.boolean(),
    pendingCount: s.integer({ min: 0 }),
  })),
  backups: s.optional(s.array(s.object({
    accountId: AccountIdSchema,
    ok: s.boolean(),
    file: s.optional(s.string({ max: 1024 })),
  }))),
})
export type UpgradeCheckResponse = Infer<typeof UpgradeCheckResponseSchema>

export const WorkspaceInstructionFileSchema = s.object({
  exists: s.boolean(),
  text: s.string({ max: 65_536 }),
  version: s.string({ max: 128 }),
  bytes: s.integer({ min: 0 }),
})

export const WorkspaceInstructionsResponseSchema = s.object({
  cwd: s.string({ max: 1024 }),
  files: s.object({
    'AGENTS.md': WorkspaceInstructionFileSchema,
    'SOUL.md': WorkspaceInstructionFileSchema,
  }),
})
export type WorkspaceInstructionsResponse = Infer<typeof WorkspaceInstructionsResponseSchema>
