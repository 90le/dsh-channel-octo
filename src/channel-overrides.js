import { UNLIMITED_REPLY_TIMEOUT } from './reply-timeout.js'

const validProgressExpansion = value => ['collapsed', 'list', 'all'].includes(value)
const validToolScope = scope => ['private', 'owner', 'admitted'].includes(scope)

export const CHANNEL_OVERRIDE_KEYS = Object.freeze([
  'provider',
  'model',
  'reasoningEffort',
  'agentPreset',
  'soul',
  'progressExpansion',
  'autoTranscribeVoice',
  'timeoutMs',
  'threadRuleMode',
])

const allowedOverrideKeys = new Set(CHANNEL_OVERRIDE_KEYS)
const privilegeKeys = new Set(['hostPermissions', 'toolScope', 'permission'])
const dangerousKeys = new Set(['__proto__', 'constructor', 'prototype'])
const channelIdPattern = /^[A-Za-z0-9_.:@-]{1,128}$/
const identifierPattern = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/
const maxSoulLength = 4000
const maxChannelOverrides = 200

const TOOL_SCOPE_RANK = Object.freeze({
  private: 0,
  owner: 1,
  admitted: 2,
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isValidChannelId(channelId) {
  return typeof channelId === 'string' && !dangerousKeys.has(channelId) && channelIdPattern.test(channelId)
}

export function isValidTimeoutMs(value) {
  return value === UNLIMITED_REPLY_TIMEOUT || (Number.isSafeInteger(value) && value >= 1000)
}

/**
 * Clamp a requested toolScope so it can never widen beyond accountCeiling.
 * Unknown/malformed values fall back to the ceiling (or 'private').
 */
export function clampToolScope(requested, accountCeiling = 'private') {
  const ceiling = validToolScope(accountCeiling) ? accountCeiling : 'private'
  if (!validToolScope(requested)) return ceiling
  return TOOL_SCOPE_RANK[requested] <= TOOL_SCOPE_RANK[ceiling] ? requested : ceiling
}

/**
 * Clamp requested hostPermissions so it can never widen beyond accountCeiling.
 * If accountCeiling is an array, only entries already present in it are allowed.
 * Otherwise, accountCeiling is preserved verbatim.
 */
export function clampHostPermissions(requested, accountCeiling) {
  if (!Array.isArray(accountCeiling)) {
    return accountCeiling === undefined ? undefined : accountCeiling
  }
  const ceilingSet = new Set(accountCeiling.filter(item => typeof item === 'string'))
  if (!Array.isArray(requested)) return [...ceilingSet]
  const clamped = []
  for (const item of requested) {
    if (typeof item === 'string' && ceilingSet.has(item) && !clamped.includes(item)) {
      clamped.push(item)
    }
  }
  return clamped
}

/**
 * Strictly validate a single channel override object.
 * Rejects unknown keys, invalid types/bounds, and privilege-widening keys
 * (`hostPermissions`, `toolScope`, `permission`).
 */
export function validateChannelOverride(raw) {
  if (!isPlainObject(raw)) throw new Error('invalid_channel_override')

  const result = {}
  for (const key of Object.keys(raw)) {
    if (dangerousKeys.has(key)) throw new Error('invalid_channel_override')
    if (privilegeKeys.has(key)) throw new Error('channel_override_privilege_escalation')
    if (!allowedOverrideKeys.has(key)) throw new Error('invalid_channel_override')

    const value = raw[key]
    if (value === undefined) continue

    switch (key) {
      case 'provider':
      case 'model':
        if (typeof value !== 'string' || !identifierPattern.test(value)) {
          throw new Error('invalid_channel_override')
        }
        result[key] = value
        break
      case 'reasoningEffort':
        if (typeof value !== 'string' || (value !== '' && !/^[A-Za-z0-9._-]{1,64}$/.test(value))) {
          throw new Error('invalid_channel_override')
        }
        result[key] = value
        break
      case 'agentPreset':
        if (typeof value !== 'string' || (value !== '' && !identifierPattern.test(value))) {
          throw new Error('invalid_channel_override')
        }
        result[key] = value
        break
      case 'soul':
        if (typeof value !== 'string' || value.length > maxSoulLength || value.includes('\0')) {
          throw new Error('invalid_channel_override')
        }
        result[key] = value
        break
      case 'progressExpansion':
        if (!validProgressExpansion(value)) {
          throw new Error('invalid_channel_override')
        }
        result[key] = value
        break
      case 'autoTranscribeVoice':
        if (typeof value !== 'boolean') {
          throw new Error('invalid_channel_override')
        }
        result[key] = value
        break
      case 'timeoutMs':
        if (!isValidTimeoutMs(value)) {
          throw new Error('invalid_channel_override')
        }
        result[key] = value
        break
      case 'threadRuleMode':
        if (value !== 'thread-only' && value !== 'inherit-group') {
          throw new Error('invalid_channel_override')
        }
        result[key] = value
        break
    }
  }

  if (Object.hasOwn(result, 'provider') !== Object.hasOwn(result, 'model')) {
    throw new Error('invalid_channel_override')
  }
  if (result.reasoningEffort && !Object.hasOwn(result, 'model')) {
    throw new Error('invalid_channel_override')
  }

  return result
}

/**
 * Strictly validate a channelOverrides map keyed by channel_id.
 */
export function validateChannelOverrides(raw) {
  if (raw === undefined) return {}
  if (!isPlainObject(raw)) throw new Error('invalid_channel_overrides')
  const keys = Object.keys(raw)
  if (keys.length > maxChannelOverrides) throw new Error('invalid_channel_overrides')
  const out = {}
  for (const channelId of keys) {
    if (!isValidChannelId(channelId)) throw new Error('invalid_channel_id')
    out[channelId] = validateChannelOverride(raw[channelId])
  }
  return out
}

function safeField(key, value) {
  if (value === undefined) return undefined
  switch (key) {
    case 'provider':
    case 'model':
      return typeof value === 'string' && identifierPattern.test(value) ? value : undefined
    case 'agentPreset':
      return typeof value === 'string' && (value === '' || identifierPattern.test(value)) ? value : undefined
    case 'reasoningEffort':
      return typeof value === 'string' && (value === '' || /^[A-Za-z0-9._-]{1,64}$/.test(value))
        ? value
        : undefined
    case 'soul':
      return typeof value === 'string' && value.length <= maxSoulLength && !value.includes('\0')
        ? value
        : undefined
    case 'progressExpansion':
      return validProgressExpansion(value) ? value : undefined
    case 'autoTranscribeVoice':
      return typeof value === 'boolean' ? value : undefined
    case 'timeoutMs':
      return isValidTimeoutMs(value) ? value : undefined
    case 'threadRuleMode':
      return value === 'thread-only' || value === 'inherit-group' ? value : undefined
    default:
      return undefined
  }
}

/**
 * Resolve effective per-channel configuration by applying validated overrides
 * on top of accountConfig while strictly clamping permissions to the account ceiling.
 * Never mutates accountConfig or allows widening `hostPermissions` / `toolScope`.
 */
export function resolveChannelConfig(accountConfig, channelId) {
  const base = isPlainObject(accountConfig) ? accountConfig : {}
  const ceilingToolScope = validToolScope(base.toolScope) ? base.toolScope : 'private'
  const ceilingHostPermissions = Array.isArray(base.hostPermissions)
    ? [...new Set(base.hostPermissions.filter(item => typeof item === 'string'))]
    : base.hostPermissions

  const resolved = {
    channelId: typeof channelId === 'string' ? channelId : undefined,
    provider: typeof base.provider === 'string' ? base.provider : '',
    model: typeof base.model === 'string' ? base.model : '',
    reasoningEffort: typeof base.reasoningEffort === 'string' ? base.reasoningEffort : '',
    agentPreset: typeof base.agentPreset === 'string' ? base.agentPreset : '',
    soul: typeof base.soul === 'string' ? base.soul : '',
    progressExpansion: validProgressExpansion(base.progressExpansion) ? base.progressExpansion : 'collapsed',
    autoTranscribeVoice: base.autoTranscribeVoice === true,
    timeoutMs: base.timeoutMs !== undefined && isValidTimeoutMs(base.timeoutMs) ? base.timeoutMs : undefined,
    threadRuleMode: base.threadRuleMode === 'inherit-group' ? 'inherit-group' : 'thread-only',
    toolScope: ceilingToolScope,
    ...(ceilingHostPermissions !== undefined ? { hostPermissions: ceilingHostPermissions } : {}),
    overridden: false,
    appliedKeys: [],
  }

  const overrides = base.channelOverrides
  if (!isPlainObject(overrides) || !isValidChannelId(channelId) || !Object.hasOwn(overrides, channelId)) {
    return resolved
  }

  const candidate = overrides[channelId]
  if (!isPlainObject(candidate)) return resolved

  const applied = []
  const nextProvider = Object.hasOwn(candidate, 'provider') ? safeField('provider', candidate.provider) : undefined
  const nextModel = Object.hasOwn(candidate, 'model') ? safeField('model', candidate.model) : undefined
  const modelChanged = nextProvider !== undefined && nextModel !== undefined
    && (nextProvider !== resolved.provider || nextModel !== resolved.model)

  if (nextProvider !== undefined && nextModel !== undefined) {
    resolved.provider = nextProvider
    resolved.model = nextModel
    applied.push('provider', 'model')
    if (!Object.hasOwn(candidate, 'reasoningEffort') && modelChanged) {
      resolved.reasoningEffort = ''
    }
  }

  for (const key of CHANNEL_OVERRIDE_KEYS) {
    if (key === 'provider' || key === 'model') continue
    if (!Object.hasOwn(candidate, key)) continue
    const val = safeField(key, candidate[key])
    if (val === undefined) continue
    if (key === 'reasoningEffort' && val !== '' && !resolved.model) continue
    resolved[key] = val
    applied.push(key)
  }

  // CRITICAL security invariant: NEVER allow overrides to widen hostPermissions or toolScope.
  // Always clamp defensively against the account ceiling even if storage was tampered with.
  if (Object.hasOwn(candidate, 'toolScope')) {
    resolved.toolScope = clampToolScope(candidate.toolScope, ceilingToolScope)
  }
  if (Object.hasOwn(candidate, 'hostPermissions') && ceilingHostPermissions !== undefined) {
    resolved.hostPermissions = clampHostPermissions(candidate.hostPermissions, ceilingHostPermissions)
  } else if (ceilingHostPermissions !== undefined) {
    resolved.hostPermissions = ceilingHostPermissions
  }

  resolved.overridden = applied.length > 0
  resolved.appliedKeys = applied
  return resolved
}
