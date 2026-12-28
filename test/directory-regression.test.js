import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { OctoClient } from '../src/infra/octo/index.ts'

const config = { botKind: 'user', spaceId: 'space_1' }
const group = i => i.toString(16).padStart(32, '0')
const topic = i => group(i) + '____1234567890123456'

function directory({ count = 30, pauseOn = '', failures = false } = {}) {
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const groups = Array.from({ length: count }, (_, i) => ({ group_no: group(i), space_id: config.spaceId }))
  const calls = []
  let active = 0, peak = 0
  const activeGroups = new Map()
  let groupPeak = 0
  const client = new OctoClient({
    apiBase: 'https://example.invalid/api',
    token: 'bf_' + 'x'.repeat(36),
    fetchImpl: async (url, { signal }) => {
      const tail = new URL(url).pathname.split('/groups')[1]
      const [, id, kind] = tail.split('/')
      const i = parseInt(id, 16)
      const endpoint = id ? i + '/' + (kind ?? 'info') : 'groups'
      calls.push(endpoint)
      if (id) activeGroups.set(i, (activeGroups.get(i) ?? 0) + 1)
      groupPeak = Math.max(groupPeak, activeGroups.size)
      peak = Math.max(peak, ++active)
      try {
        if (endpoint === pauseOn) {
          entered.resolve()
          await gate.promise
        }
        signal.throwIfAborted()
        if (!id) return Response.json([groups[0], { group_no: 'bad' }, ...groups])
        if (failures && (endpoint === '1/info' || endpoint === '2/threads')) return Response.json({}, { status: 500 })
        if (!kind) return Response.json({ name: 'Group ' + i })
        return Response.json({ list: [{ channel_type: 5, channel_id: topic(i), name: 'Topic ' + i }] })
      } finally {
        active--
        if (id && activeGroups.get(i) === 1) activeGroups.delete(i)
        else if (id) activeGroups.set(i, activeGroups.get(i) - 1)
      }
    },
  })
  return { client, calls, gate, entered, peaks: () => [peak, groupPeak] }
}

test('directory refills free slots while one group is slow, preserves order and individual failures', async () => {
  const { client, calls, gate, entered, peaks } = directory({ pauseOn: '0/threads', failures: true })
  const result = client.listJoinedChannels(config)
  await entered.promise
  await tick()
  const refilled = calls.includes('5/info')
  gate.resolve()
  const rows = await result
  assert.ok(refilled, 'sixth group should start before first group finishes')
  assert.ok(peaks()[0] <= 10 && peaks()[1] <= 5)
  assert.equal(calls.length, 61)
  assert.deepEqual(rows.map(r => r.channelId), Array.from({ length: 30 }, (_, i) =>
    i === 2 ? [group(i)] : [group(i), topic(i)]).flat())
  assert.equal(rows[2].name, group(1))
  assert.equal(rows[3].groupName, undefined)
  assert.equal(rows[5].name, 'Group 3')
  assert.deepEqual(await client.listJoinedChannels(config), rows)
  assert.deepEqual(await client.listJoinedChannels({ ...config, botKind: 'app' }), [])
  assert.equal(calls.length, 61)
  assert.deepEqual(await client.listJoinedChannels(config, undefined, { bypassCache: true }), rows)
  assert.equal(calls.length, 122)
})

for (const [pauseOn, canceled] of [['groups', 0], ['0/info', 0], ['0/threads', 1]]) {
  test('directory waiter ' + canceled + ' may cancel independently at ' + pauseOn, async () => {
    const { client, calls, gate, entered } = directory({ count: 6, pauseOn })
    const controllers = [new AbortController(), new AbortController()]
    const work = controllers.map(c => client.listJoinedChannels(config, c.signal))
    const settled = Promise.allSettled(work)
    await entered.promise
    controllers[canceled].abort()
    gate.resolve()
    const results = await settled
    assert.equal(results[canceled].status, 'rejected')
    assert.equal(results[canceled].reason, controllers[canceled].signal.reason)
    const rows = results[1 - canceled].value
    assert.equal(rows?.length, 12)
    assert.equal(rows[0].name, 'Group 0')
    assert.deepEqual(await client.listJoinedChannels(config), rows)
    assert.equal(calls.length, 13)
  })
}

test('last cancellation discards incomplete results, halts scheduling and leaves a fresh retry possible', async () => {
  const { client, calls, gate, entered } = directory({ pauseOn: '0/info' })
  const c = new AbortController()
  const result = client.listJoinedChannels(config, c.signal)
  await entered.promise
  c.abort()
  gate.resolve()
  await assert.rejects(result, c.signal.reason)
  await tick()
  assert.ok(calls.length <= 11)
  assert.equal(client.getCacheStats().channels.size, 0)
  assert.equal(client.getCacheStats().singleflight.inFlight, 0)
  assert.deepEqual(client.navigationNames(2, group(1)), [])
  assert.equal((await client.listJoinedChannels(config)).length, 60)
})

test('a canceled directory request does not poison an independent group check', async () => {
  const { client, gate, entered, calls } = directory({ count: 1, pauseOn: 'groups' })
  const c = new AbortController()
  const load = client.listJoinedChannels(config, c.signal)
  await entered.promise
  const lookup = client.refreshNavigation({ ...config, channelPolicy: 'joined' }, 2, group(0))
  const result = Promise.allSettled([load, lookup])
  c.abort()
  gate.resolve()
  const [directoryResult, groupResult] = await result
  assert.equal(directoryResult.status, 'rejected')
  assert.equal(groupResult.status, 'fulfilled')
  assert.deepEqual(calls, ['groups'])
})

test('forced and ordinary readers share detail requests, not caller cancellation or listeners', async () => {
  const { client, calls, gate, entered } = directory({ count: 1, pauseOn: '0/info' })
  const a = new AbortController(), b = new AbortController()
  const forced = client.listJoinedChannels(config, a.signal, { bypassCache: true })
  await entered.promise
  const ordinary = client.listJoinedChannels(config, b.signal)
  await tick()
  a.abort()
  gate.resolve()
  await assert.rejects(forced, a.signal.reason)
  const rows = await ordinary
  assert.equal(rows[0].name, 'Group 0')
  assert.equal(calls.filter(p => p === '0/info').length, 1)
  assert.equal(getEventListeners(a.signal, 'abort').length + getEventListeners(b.signal, 'abort').length, 0)
  const n = calls.length
  await assert.rejects(client.listJoinedChannels(config, a.signal), a.signal.reason)
  assert.equal(calls.length, n)
})

test('abandoned flight cannot swallow a synchronous retry', async () => {
  const { client, calls, gate, entered } = directory({ count: 1, pauseOn: 'groups' })
  const a = new AbortController()
  const abandoned = client.listJoinedChannels(config, a.signal)
  await entered.promise
  a.abort()
  const retry = client.listJoinedChannels(config)
  gate.resolve()
  await assert.rejects(abandoned, a.signal.reason)
  assert.equal((await retry).length, 2)
  assert.equal(calls.filter(p => p === 'groups').length, 2)
  assert.equal(client.getCacheStats().singleflight.inFlight, 0)
})

test('navigation labels keep trimming, control removal and Unicode code point limits', async () => {
  const labels = ['  alpha  ', 'a\u0000\u200Eb', '🙂'.repeat(101), '语'.repeat(101), ' '.repeat(10)]
  const client = new OctoClient({
    apiBase: 'https://example.invalid/api', token: 'bf_' + 'x'.repeat(36),
    fetchImpl: async url => {
      const [, id, kind] = new URL(url).pathname.split('/groups')[1].split('/')
      if (!id) return Response.json(labels.map((_, i) => ({ group_no: group(i), space_id: config.spaceId })))
      return Response.json(kind ? { list: [] } : { name: labels[parseInt(id, 16)] })
    },
  })
  await client.listJoinedChannels(config)
  assert.deepEqual(labels.map((_, i) => client.navigationNames(2, group(i))[0]?.[2]),
    ['alpha', 'ab', '🙂'.repeat(100), '语'.repeat(100), undefined])
})
