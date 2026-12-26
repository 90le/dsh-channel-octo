/**
 * Permission-clamped per-channel overrides.
 *
 * CRITICAL SECURITY INVARIANT: Overrides can NEVER widen `permission`,
 * `hostPermissions`, `toolScope`, `allowedUids`, `senderPolicy`, or `channelPolicy`
 * beyond the account ceiling — even if raw persisted data was tampered with.
 */
import {
  ChannelOverrideSchema,
  type ChannelOverride,
  type ProgressDetail,
  type ProgressExpansion,
  type ThreadRuleMode,
  type TimeoutMs,
  type ToolScope,
} from '../../contracts/index.ts'
import { isValidChannelId } from '../primitives.ts'

export const CHANNEL_OVERRIDE_KEYS: readonly (keyof ChannelOverride)[] = Object.freeze([
  'provider',
  'model',
  'reasoningEffort',
  'agentPreset',
  'soul',
  'progressDetail',
  'progressExpansion',
  'autoTranscribeVoice',
  'timeoutMs',
  'threadRuleMode',
])

export const PRIVILEGE_CEILING_KEYS: ReadonlySet<string> = new Set([
  'permission',
  'hostPermissions',
  'toolScope',
  'allowedUids',
  'senderPolicy',
  'channelPolicy',
])

const DANGEROUS_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_KEYS: ReadonlySet<string> = new Set(CHANNEL_OVERRIDE_KEYS)
const IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/
const MAX_CHANNEL_OVERRIDES = 200

const TOOL_SCOPE_RANK: Readonly<Record<ToolScope, number>> = Object.freeze({
  private: 0,
  owner: 1,
  admitted: 2,
})

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isValidToolScope(value: unknown): value is ToolScope {
  return value === 'private' || value === 'owner' || value === 'admitted'
}

function isValidProgressExpansion(value: unknown): value is ProgressExpansion {
  return value === 'collapsed' || value === 'list' || value === 'all'
}

function isValidProgressDetail(value: unknown): value is ProgressDetail {
  return value === 'minimal' || value === 'standard' || value === 'detailed'
}

function isValidTimeoutMs(value: unknown): value is TimeoutMs {
  return value === 'unlimited' || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1_000 && value <= 30 * 86_400_000)
}

export class ChannelOverrideError extends Error {
  readonly code: 'invalid_channel_override' | 'invalid_channel_overrides' | 'invalid_channel_id' | 'channel_override_privilege_escalation'
  constructor(code: ChannelOverrideError['code']) {
    super(code)
    this.name = 'ChannelOverrideError'
    this.code = code
  }
}

export function clampToolScope(requested: unknown, accountCeiling: ToolScope = 'private'): ToolScope {
  const ceiling: ToolScope = isValidToolScope(accountCeiling) ? accountCeiling : 'private'
  if (!isValidToolScope(requested)) return ceiling
  return TOOL_SCOPE_RANK[requested] <= TOOL_SCOPE_RANK[ceiling] ? requested : ceiling
}

export function clampHostPermissions(
  requested: unknown,
  accountCeiling: readonly string[] | undefined,
): string[] | undefined {
  if (!Array.isArray(accountCeiling)) return undefined
  const ceilingSet = new Set(accountCeiling.filter((item): item is string => typeof item === 'string'))
  if (!Array.isArray(requested)) return [...ceilingSet]
  const clamped: string[] = []
  for (const item of requested) {
    if (typeof item === 'string' && ceilingSet.has(item) && !clamped.includes(item)) {
      clamped.push(item)
    }
  }
  return clamped
}

export function validateChannelOverride(raw: unknown): ChannelOverride {
  if (!isPlainObject(raw)) throw new ChannelOverrideError('invalid_channel_override')

  const cleaned: Record<string, unknown> = {}
  for (const key of Object.keys(raw)) {
    if (DANGEROUS_KEYS.has(key)) throw new ChannelOverrideError('invalid_channel_override')
    if (PRIVILEGE_CEILING_KEYS.has(key)) throw new ChannelOverrideError('channel_override_privilege_escalation')
    if (!ALLOWED_KEYS.has(key)) throw new ChannelOverrideError('invalid_channel_override')
    const val = raw[key]
    if (val === undefined) continue
    if ((key === 'provider' || key === 'model') && (typeof val !== 'string' || !IDENTIFIER_RE.test(val))) {
      throw new ChannelOverrideError('invalid_channel_override')
    }
    if (key === 'soul' && (typeof val !== 'string' || val.includes('\0'))) {
      throw new ChannelOverrideError('invalid_channel_override')
    }
    cleaned[key] = val
  }

  const parsed = ChannelOverrideSchema.safeParse(cleaned)
  if (!parsed.ok) throw new ChannelOverrideError('invalid_channel_override')

  const result = parsed.value
  const hasProvider = result.provider !== undefined
  const hasModel = result.model !== undefined
  if (hasProvider !== hasModel) throw new ChannelOverrideError('invalid_channel_override')
  return result
}

export function validateChannelOverrides(raw: unknown): Record<string, ChannelOverride> {
  if (raw === undefined) return {}
  if (!isPlainObject(raw)) throw new ChannelOverrideError('invalid_channel_overrides')
  const keys = Object.keys(raw)
  if (keys.length > MAX_CHANNEL_OVERRIDES) throw new ChannelOverrideError('invalid_channel_overrides')
  const out: Record<string, ChannelOverride> = {}
  for (const channelId of keys) {
    if (!isValidChannelId(channelId)) throw new ChannelOverrideError('invalid_channel_id')
    out[channelId] = validateChannelOverride(raw[channelId])
  }
  return out
}

export interface AccountConfigLike {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly agentPreset?: string
  readonly soul?: string
  readonly progressDetail?: ProgressDetail
  readonly progressExpansion?: ProgressExpansion
  readonly autoTranscribeVoice?: boolean
  readonly timeoutMs?: TimeoutMs
  readonly threadRuleMode?: ThreadRuleMode
  readonly permission?: string
  readonly toolScope?: ToolScope
  readonly hostPermissions?: readonly string[]
  readonly channelOverrides?: Readonly<Record<string, unknown>>
}

export interface ResolvedChannelConfig {
  readonly channelId?: string
  readonly provider: string
  readonly model: string
  readonly reasoningEffort: string
  readonly agentPreset: string
  readonly soul: string
  readonly progressDetail: ProgressDetail
  readonly progressExpansion: ProgressExpansion
  readonly autoTranscribeVoice: boolean
  readonly timeoutMs?: TimeoutMs
  readonly threadRuleMode: ThreadRuleMode
  readonly permission?: string
  readonly toolScope: ToolScope
  readonly hostPermissions?: readonly string[]
  readonly overridden: boolean
  readonly appliedKeys: readonly string[]
}

export function resolveChannelConfig(
  accountConfig: AccountConfigLike | null | undefined,
  channelId: string | undefined,
  externalOverrides?: Readonly<Record<string, unknown>>,
): ResolvedChannelConfig {
  const base: AccountConfigLike = isPlainObject(accountConfig) ? accountConfig : {}
  const ceilingToolScope: ToolScope = isValidToolScope(base.toolScope) ? base.toolScope : 'private'
  const ceilingHostPermissions = Array.isArray(base.hostPermissions)
    ? [...new Set(base.hostPermissions.filter((item): item is string => typeof item === 'string'))]
    : undefined

  let provider = typeof base.provider === 'string' ? base.provider : ''
  let model = typeof base.model === 'string' ? base.model : ''
  let reasoningEffort = typeof base.reasoningEffort === 'string' ? base.reasoningEffort : ''
  let agentPreset = typeof base.agentPreset === 'string' ? base.agentPreset : ''
  let soul = typeof base.soul === 'string' ? base.soul : ''
  let progressDetail: ProgressDetail = isValidProgressDetail(base.progressDetail)
    ? base.progressDetail
    : 'detailed'
  let progressExpansion: ProgressExpansion = isValidProgressExpansion(base.progressExpansion)
    ? base.progressExpansion
    : 'collapsed'
  let autoTranscribeVoice = base.autoTranscribeVoice === true
  let timeoutMs: TimeoutMs | undefined = isValidTimeoutMs(base.timeoutMs) ? base.timeoutMs : undefined
  let threadRuleMode: ThreadRuleMode = base.threadRuleMode === 'inherit-group' ? 'inherit-group' : 'thread-only'
  let toolScope: ToolScope = ceilingToolScope
  let hostPermissions: string[] | undefined = ceilingHostPermissions
  const permission = typeof base.permission === 'string' ? base.permission : undefined
  const appliedKeys: string[] = []

  const overrides = externalOverrides ?? base.channelOverrides
  if (
    isPlainObject(overrides)
    && typeof channelId === 'string'
    && isValidChannelId(channelId)
    && Object.hasOwn(overrides, channelId)
  ) {
    const rawCandidate = overrides[channelId]
    if (isPlainObject(rawCandidate)) {
      const nextProvider = typeof rawCandidate['provider'] === 'string' && IDENTIFIER_RE.test(rawCandidate['provider'])
        ? rawCandidate['provider']
        : undefined
      const nextModel = typeof rawCandidate['model'] === 'string' && IDENTIFIER_RE.test(rawCandidate['model'])
        ? rawCandidate['model']
        : undefined

      if (nextProvider !== undefined && nextModel !== undefined) {
        const modelChanged = nextProvider !== provider || nextModel !== model
        provider = nextProvider
        model = nextModel
        appliedKeys.push('provider', 'model')
        if (!Object.hasOwn(rawCandidate, 'reasoningEffort') && modelChanged) {
          reasoningEffort = ''
        }
      }

      if (typeof rawCandidate['reasoningEffort'] === 'string' && (rawCandidate['reasoningEffort'] === '' || /^[A-Za-z0-9._-]{1,64}$/.test(rawCandidate['reasoningEffort']))) {
        if (rawCandidate['reasoningEffort'] === '' || model) {
          reasoningEffort = rawCandidate['reasoningEffort']
          appliedKeys.push('reasoningEffort')
        }
      }
      if (typeof rawCandidate['agentPreset'] === 'string' && (rawCandidate['agentPreset'] === '' || IDENTIFIER_RE.test(rawCandidate['agentPreset']))) {
        agentPreset = rawCandidate['agentPreset']
        appliedKeys.push('agentPreset')
      }
      if (typeof rawCandidate['soul'] === 'string' && rawCandidate['soul'].length <= 8_192 && !rawCandidate['soul'].includes('\0')) {
        soul = rawCandidate['soul']
        appliedKeys.push('soul')
      }
      if (isValidProgressDetail(rawCandidate['progressDetail'])) {
        progressDetail = rawCandidate['progressDetail']
        appliedKeys.push('progressDetail')
      }
      if (isValidProgressExpansion(rawCandidate['progressExpansion'])) {
        progressExpansion = rawCandidate['progressExpansion']
        appliedKeys.push('progressExpansion')
      }
      if (typeof rawCandidate['autoTranscribeVoice'] === 'boolean') {
        autoTranscribeVoice = rawCandidate['autoTranscribeVoice']
        appliedKeys.push('autoTranscribeVoice')
      }
      if (isValidTimeoutMs(rawCandidate['timeoutMs'])) {
        timeoutMs = rawCandidate['timeoutMs']
        appliedKeys.push('timeoutMs')
      }
      if (rawCandidate['threadRuleMode'] === 'thread-only' || rawCandidate['threadRuleMode'] === 'inherit-group') {
        threadRuleMode = rawCandidate['threadRuleMode']
        appliedKeys.push('threadRuleMode')
      }

      // Defensive clamp even if raw storage was tampered with.
      if (Object.hasOwn(rawCandidate, 'toolScope')) {
        toolScope = clampToolScope(rawCandidate['toolScope'], ceilingToolScope)
      }
      if (Object.hasOwn(rawCandidate, 'hostPermissions') && ceilingHostPermissions !== undefined) {
        hostPermissions = clampHostPermissions(rawCandidate['hostPermissions'], ceilingHostPermissions)
      }
    }
  }

  return {
    ...(typeof channelId === 'string' ? { channelId } : {}),
    provider,
    model,
    reasoningEffort,
    agentPreset,
    soul,
    progressDetail,
    progressExpansion,
    autoTranscribeVoice,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    threadRuleMode,
    ...(permission !== undefined ? { permission } : {}),
    toolScope,
    ...(hostPermissions !== undefined ? { hostPermissions } : {}),
    overridden: appliedKeys.length > 0,
    appliedKeys,
  }
}
