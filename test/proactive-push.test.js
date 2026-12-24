import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ProactivePushBridge, isInQuietHours } from '../src/proactive-push.js'

test('isInQuietHours handles normal windows and overnight wrap-around', () => {
  const overnight = { start: '22:00', end: '08:00', timezoneOffsetMinutes: 0 }
  assert.equal(isInQuietHours(overnight, Date.parse('2026-12-24T23:30:00Z')), true)
  assert.equal(isInQuietHours(overnight, Date.parse('2026-12-24T07:59:00Z')), true)
  assert.equal(isInQuietHours(overnight, Date.parse('2026-12-24T08:00:00Z')), false)
  assert.equal(isInQuietHours(overnight, Date.parse('2026-12-24T12:00:00Z')), false)

  const daytime = { start: '12:00', end: '14:00', timezoneOffsetMinutes: 0 }
  assert.equal(isInQuietHours(daytime, Date.parse('2026-12-24T12:30:00Z')), true)
  assert.equal(isInQuietHours(daytime, Date.parse('2026-12-24T14:00:00Z')), false)

  // Timezone offset (+08:00): 15:00Z == 23:00 local
  const tzOvernight = { start: '22:00', end: '07:00', timezoneOffsetMinutes: 480 }
  assert.equal(isInQuietHours(tzOvernight, Date.parse('2026-12-24T15:00:00Z')), true)
  assert.equal(isInQuietHours(tzOvernight, Date.parse('2026-12-24T02:00:00Z')), false)
})

test('ProactivePushBridge delivers segmented text and structured card after permission check', async () => {
  const sentTexts = []
  const sentCards = []
  let nowMs = Date.parse('2026-12-24T10:00:00Z')
  const bridge = new ProactivePushBridge({
    now: () => nowMs,
    maxSegmentChars: 40,
    checkPermission: async () => ({ allowed: true }),
    sendText: async msg => { sentTexts.push(msg) },
    sendCard: async msg => { sentCards.push(msg) },
  })
  bridge.registerRoute({
    channel_type: 2,
    channel_id: 'group_alpha',
    label: 'Alpha Alerts',
    rateLimit: { max: 5, windowMs: 60_000 },
  })

  const textRes = await bridge.push({
    channel_type: 2,
    channel_id: 'group_alpha',
    idempotencyKey: 'evt-1',
    text: 'First paragraph that is definitely longer than forty characters.\n\nSecond paragraph here.',
  })
  assert.equal(textRes.ok, true)
  assert.equal(textRes.mode, 'text')
  assert.equal(textRes.segments, 2)
  assert.equal(sentTexts.length, 2)
  assert.equal(sentTexts[0].index, 0)
  assert.equal(sentTexts[1].index, 1)

  const cardRes = await bridge.push({
    channel_type: 2,
    channel_id: 'group_alpha',
    idempotencyKey: 'evt-2',
    card: { title: 'Alert', body: 'All green' },
  })
  assert.equal(cardRes.ok, true)
  assert.equal(cardRes.mode, 'card')
  assert.equal(sentCards.length, 1)
  assert.deepEqual(sentCards[0].card, { title: 'Alert', body: 'All green' })
})

test('ProactivePushBridge strictly blocks unregistered, disabled, revoked, quiet-hour, rate-limited, duplicate, and denied routes', async () => {
  let nowMs = Date.parse('2026-12-24T23:00:00Z')
  let permissionAllowed = true
  let sendCount = 0
  const bridge = new ProactivePushBridge({
    now: () => nowMs,
    checkPermission: async () => permissionAllowed,
    sendText: async () => { sendCount++ },
  })

  // Unregistered
  assert.equal((await bridge.push({
    channel_type: 2,
    channel_id: 'unreg',
    idempotencyKey: 'k0',
    text: 'hello',
  })).reason, 'route_unregistered')

  // Quiet hours
  bridge.registerRoute({
    channel_type: 2,
    channel_id: 'ops',
    rateLimit: { max: 2, windowMs: 60_000 },
    quietHours: { start: '22:00', end: '08:00', timezoneOffsetMinutes: 0 },
  })
  assert.equal((await bridge.push({
    channel_type: 2,
    channel_id: 'ops',
    idempotencyKey: 'k1',
    text: 'quiet',
  })).reason, 'quiet_hours')

  // Move outside quiet hours
  nowMs = Date.parse('2026-12-24T12:00:00Z')

  // Permission denied
  permissionAllowed = false
  assert.equal((await bridge.push({
    channel_type: 2,
    channel_id: 'ops',
    idempotencyKey: 'k1',
    text: 'denied',
  })).reason, 'permission_denied')

  // Allowed now (note: blocked attempt did not poison k1)
  permissionAllowed = true
  assert.equal((await bridge.push({
    channel_type: 2,
    channel_id: 'ops',
    idempotencyKey: 'k1',
    text: 'ok-1',
  })).ok, true)

  // Duplicate idempotency key
  assert.equal((await bridge.push({
    channel_type: 2,
    channel_id: 'ops',
    idempotencyKey: 'k1',
    text: 'dup',
  })).reason, 'duplicate_idempotency_key')

  // Second allowed within window
  assert.equal((await bridge.push({
    channel_type: 2,
    channel_id: 'ops',
    idempotencyKey: 'k2',
    text: 'ok-2',
  })).ok, true)

  // Third hits rate limit
  const limited = await bridge.push({
    channel_type: 2,
    channel_id: 'ops',
    idempotencyKey: 'k3',
    text: 'too-many',
  })
  assert.equal(limited.reason, 'rate_limited')
  assert.ok(limited.retryAfterMs > 0)

  // Disabled route
  bridge.disableRoute(2, 'ops')
  assert.equal((await bridge.push({
    channel_type: 2,
    channel_id: 'ops',
    idempotencyKey: 'k4',
    text: 'disabled',
  })).reason, 'route_disabled')

  // Revoked route cannot be re-enabled without explicit re-registration
  bridge.revokeRoute(2, 'ops', 'membership_removed')
  assert.equal(bridge.enableRoute(2, 'ops').reason, 'route_revoked')
  assert.equal((await bridge.push({
    channel_type: 2,
    channel_id: 'ops',
    idempotencyKey: 'k5',
    text: 'revoked',
  })).reason, 'route_revoked')

  assert.equal(sendCount, 2)
})
