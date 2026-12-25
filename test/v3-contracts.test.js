import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  s,
  SchemaValidationError,
  DecimalIdSchema,
  ChannelOverrideSchema,
  AccountMetricsSchema,
  ChannelListResponseSchema,
  DoctorReportSchema,
  SseEventSchema,
  ProactivePushRequestSchema,
  SlashCommandSchema,
} from '../dist/contracts/index.js'

test('schema rejects prototype pollution and unknown keys in strict mode', () => {
  const UserSchema = s.object({ name: s.string({ min: 1 }) })
  assert.deepEqual(UserSchema.parse({ name: 'ok' }), { name: 'ok' })

  const polluted = JSON.parse('{"name":"ok","__proto__":{"polluted":true}}')
  const res1 = UserSchema.safeParse(polluted)
  assert.equal(res1.ok, false)
  assert.equal(res1.error.code, 'forbidden_key')

  const res2 = UserSchema.safeParse({ name: 'ok', constructor: 'bad' })
  assert.equal(res2.ok, false)
  assert.equal(res2.error.code, 'forbidden_key')

  const res3 = UserSchema.safeParse({ name: 'ok', prototype: 'bad' })
  assert.equal(res3.ok, false)
  assert.equal(res3.error.code, 'forbidden_key')

  const res4 = UserSchema.safeParse({ name: 'ok', extra: 1 })
  assert.equal(res4.ok, false)
  assert.equal(res4.error.code, 'unknown_key')
  assert.throws(() => UserSchema.parse({ name: 123 }), SchemaValidationError)
})

test('DecimalIdSchema enforces signed int64 bounds', () => {
  assert.equal(DecimalIdSchema.parse('1'), '1')
  assert.equal(DecimalIdSchema.parse('9223372036854775807'), '9223372036854775807')
  assert.equal(DecimalIdSchema.safeParse('9223372036854775808').ok, false)
  assert.equal(DecimalIdSchema.safeParse('0').ok, false)
  assert.equal(DecimalIdSchema.safeParse('-5').ok, false)
  assert.equal(DecimalIdSchema.safeParse('01').ok, false)
})

test('ChannelOverrideSchema forbids privilege escalation fields', () => {
  const valid = ChannelOverrideSchema.parse({
    provider: 'deepseek',
    model: 'deepseek-chat',
    progressExpansion: 'list',
    autoTranscribeVoice: true,
    timeoutMs: 60_000,
    threadRuleMode: 'inherit-group',
  })
  assert.equal(valid.model, 'deepseek-chat')

  for (const key of ['permission', 'toolScope', 'hostPermissions', 'senderPolicy', 'allowedUids', 'channelPolicy']) {
    const res = ChannelOverrideSchema.safeParse({ [key]: 'admin' })
    assert.equal(res.ok, false, `expected ${key} to be rejected`)
    assert.equal(res.error.code, 'unknown_key')
  }
})

test('AccountMetricsSchema, ChannelListResponseSchema, and DoctorReportSchema lock bug fixes', () => {
  const metrics = AccountMetricsSchema.parse({
    turnsTotal: 12,
    turnsSucceeded: 10,
    turnsFailed: 1,
    turnsStopped: 1,
    activeTurns: 0,
    avgTtftMs: 240,
    p95TtftMs: 410,
    avgDurationMs: 1200,
    p95DurationMs: 2100,
    wsReconnects: 0,
    wafBlocks: 2,
    rateLimited429Count: 0,
    contextTruncations: 0,
    questionWaits: 1,
    approvalWaits: 0,
    compactions: 1,
    reviewCount: 0,
  })
  assert.equal(metrics.turnsTotal, 12)
  assert.equal(metrics.wafBlocks, 2)
  assert.equal(AccountMetricsSchema.safeParse({ ...metrics, turnsTotal: undefined }).ok, false)

  const channels = ChannelListResponseSchema.parse({
    accountId: 'legacy',
    botKind: 'user',
    liveFetched: true,
    channels: [{ channelType: 2, channelId: 'g1', name: 'Dev Group', source: 'live' }],
  })
  assert.equal(channels.channels.length, 1)
  assert.equal(ChannelListResponseSchema.safeParse({ ...channels, channels: new Map() }).ok, false)

  const doctor = DoctorReportSchema.parse({
    accountId: 'legacy',
    checkedAt: new Date().toISOString(),
    overall: 'warn',
    cards: { profile: 'display', wafBlockedCount: 2 },
    checks: [{ id: 'cards', level: 'warn', title: 'Cards', detail: 'WAF fallback active' }],
  })
  assert.equal(doctor.cards.profile, 'display')
  assert.equal(doctor.cards.wafBlockedCount, 2)
})

test('SseEventSchema, ProactivePushRequestSchema, and SlashCommandSchema validate unions and enums', () => {
  assert.equal(SseEventSchema.safeParse({ type: 'ready', version: 1, ts: Date.now() }).ok, true)
  assert.equal(SseEventSchema.safeParse({ type: 'review.updated', version: 2, accountId: 'legacy', reviewCount: 3, ts: Date.now() }).ok, true)
  assert.equal(SseEventSchema.safeParse({ type: 'unknown', version: 1, ts: 0 }).ok, false)

  assert.equal(ProactivePushRequestSchema.safeParse({
    channel_type: 2,
    channel_id: 'group_1',
    idempotencyKey: 'job-2026-12-25-01',
    text: 'hello',
  }).ok, true)
  assert.equal(ProactivePushRequestSchema.safeParse({
    channel_type: 9,
    channel_id: 'group_1',
    idempotencyKey: 'bad',
  }).ok, false)

  for (const cmd of ['help', 'status', 'new', 'stop', 'compact', 'rules', 'tools', 'model']) {
    assert.equal(SlashCommandSchema.parse(cmd), cmd)
  }
  assert.equal(SlashCommandSchema.safeParse('handoff').ok, false)
})
