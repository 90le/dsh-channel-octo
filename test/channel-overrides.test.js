import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CHANNEL_OVERRIDE_KEYS,
  clampHostPermissions,
  clampToolScope,
  isValidChannelId,
  resolveChannelConfig,
  validateChannelOverride,
  validateChannelOverrides,
} from '../src/channel-overrides.js'
import { UNLIMITED_REPLY_TIMEOUT } from '../src/reply-timeout.js'

const baseAccount = Object.freeze({
  provider: 'anthropic',
  model: 'claude-3-7-sonnet',
  reasoningEffort: 'high',
  agentPreset: 'octo-text',
  soul: 'Default assistant soul',
  progressExpansion: 'collapsed',
  autoTranscribeVoice: false,
  timeoutMs: 600_000,
  threadRuleMode: 'thread-only',
  toolScope: 'owner',
  hostPermissions: ['read', 'write'],
})

test('supports all required override keys and rejects unknown or invalid values', () => {
  assert.deepEqual([...CHANNEL_OVERRIDE_KEYS], [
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

  const valid = validateChannelOverride({
    provider: 'openai',
    model: 'gpt-4.1',
    reasoningEffort: 'medium',
    agentPreset: 'coder',
    soul: 'Concise engineering reviewer.',
    progressExpansion: 'all',
    autoTranscribeVoice: true,
    timeoutMs: UNLIMITED_REPLY_TIMEOUT,
    threadRuleMode: 'inherit-group',
  })
  assert.equal(valid.provider, 'openai')
  assert.equal(valid.model, 'gpt-4.1')
  assert.equal(valid.autoTranscribeVoice, true)
  assert.equal(valid.timeoutMs, UNLIMITED_REPLY_TIMEOUT)

  for (const bad of [
    null,
    [],
    'invalid',
    { unknown: 1 },
    { provider: 'openai' }, // missing model
    { model: 'gpt-4.1' }, // missing provider
    { reasoningEffort: 'high' }, // missing model
    { progressExpansion: 'verbose' },
    { autoTranscribeVoice: 'true' },
    { timeoutMs: 500 },
    { threadRuleMode: 'all' },
    { soul: 'x'.repeat(4001) },
    { soul: 'bad\0soul' },
    { agentPreset: '../bad' },
  ]) {
    assert.throws(() => validateChannelOverride(bad), /^Error: invalid_channel_override$/)
  }
})

test('validateChannelOverride rejects privilege-widening keys', () => {
  for (const key of ['hostPermissions', 'toolScope', 'permission']) {
    assert.throws(
      () => validateChannelOverride({ [key]: key === 'hostPermissions' ? ['admin'] : 'admitted' }),
      /^Error: channel_override_privilege_escalation$/
    )
  }
})

test('validateChannelOverrides validates channel_id and blocks prototype pollution', () => {
  assert.equal(isValidChannelId('0123456789abcdef0123456789abcdef'), true)
  assert.equal(isValidChannelId('0123456789abcdef0123456789abcdef____123456789012345'), true)
  assert.equal(isValidChannelId('__proto__'), false)
  assert.equal(isValidChannelId('constructor'), false)
  assert.equal(isValidChannelId('bad channel'), false)

  const map = validateChannelOverrides({
    'ch-1': { soul: 'Helper', autoTranscribeVoice: true },
  })
  assert.deepEqual(map, { 'ch-1': { soul: 'Helper', autoTranscribeVoice: true } })
  assert.throws(() => validateChannelOverrides({ 'bad channel': {} }), /^Error: invalid_channel_id$/)
  assert.throws(() => validateChannelOverrides([]), /^Error: invalid_channel_overrides$/)
})

test('clampToolScope and clampHostPermissions never widen beyond account ceiling', () => {
  assert.equal(clampToolScope('admitted', 'private'), 'private')
  assert.equal(clampToolScope('admitted', 'owner'), 'owner')
  assert.equal(clampToolScope('owner', 'private'), 'private')
  assert.equal(clampToolScope('private', 'owner'), 'private')
  assert.equal(clampToolScope('private', 'admitted'), 'private')
  assert.equal(clampToolScope('unknown', 'owner'), 'owner')

  assert.deepEqual(clampHostPermissions(['read', 'exec', 'admin'], ['read', 'write']), ['read'])
  assert.deepEqual(clampHostPermissions(['admin'], ['read', 'write']), [])
  assert.deepEqual(clampHostPermissions('invalid', ['read', 'write']), ['read', 'write'])
})

test('resolveChannelConfig applies overrides, clears stale reasoningEffort on model switch, and clamps tampered privileges', () => {
  const account = {
    ...baseAccount,
    channelOverrides: {
      'ch-override': {
        provider: 'openai',
        model: 'gpt-4.1',
        soul: 'Channel soul',
        progressExpansion: 'list',
        autoTranscribeVoice: true,
        timeoutMs: 120_000,
        threadRuleMode: 'inherit-group',
        // Simulated tampered fields in persisted config
        toolScope: 'admitted',
        hostPermissions: ['read', 'write', 'shell', 'root'],
      },
    },
  }

  const resolved = resolveChannelConfig(account, 'ch-override')
  assert.equal(resolved.overridden, true)
  assert.equal(resolved.provider, 'openai')
  assert.equal(resolved.model, 'gpt-4.1')
  assert.equal(resolved.reasoningEffort, '', 'stale reasoningEffort cleared when model changes')
  assert.equal(resolved.soul, 'Channel soul')
  assert.equal(resolved.progressExpansion, 'list')
  assert.equal(resolved.autoTranscribeVoice, true)
  assert.equal(resolved.timeoutMs, 120_000)
  assert.equal(resolved.threadRuleMode, 'inherit-group')
  // Security invariants: clamped strictly to account ceiling
  assert.equal(resolved.toolScope, 'owner')
  assert.deepEqual(resolved.hostPermissions, ['read', 'write'])

  // Original account config untouched
  assert.equal(account.provider, 'anthropic')
  assert.equal(account.toolScope, 'owner')

  // Unknown channel returns defaults without override
  const fallback = resolveChannelConfig(account, 'ch-unknown')
  assert.equal(fallback.overridden, false)
  assert.equal(fallback.provider, 'anthropic')
  assert.equal(fallback.reasoningEffort, 'high')
  assert.equal(fallback.toolScope, 'owner')
  assert.deepEqual(fallback.hostPermissions, ['read', 'write'])

  // Prototype keys never resolve to Object.prototype
  assert.equal(resolveChannelConfig(account, 'toString').overridden, false)
  assert.equal(resolveChannelConfig(null, 'ch-1').toolScope, 'private')
})
