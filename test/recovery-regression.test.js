import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { RecoveryService } from '../src/app/recovery-service.ts'
import { RuntimeDb } from '../src/infra/sqlite/runtime-db.ts'

const first = 9007199254740993n
const id = index => String(first + BigInt(index))
const message = index => ({
  event_id: id(index),
  message: {
    message_id: id(index + 1000), message_seq: index + 1,
    from_uid: 'actor', channel_id: 'actor', channel_type: 1,
    payload: { type: 1, content: 'hello' },
  },
})

function fixture(t, options = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 })
  const db = new RuntimeDb(':memory:', 'test')
  const calls = { cursors: [], directory: 0, acks: [], wake: 0, failures: 0 }
  const kind = options.kind ?? 'user'
  const events = options.events ?? []
  const api = {
    events: async (_signal, cursor) => {
      calls.cursors.push(cursor)
      return events.filter(e => BigInt(e.event_id) > BigInt(cursor)).slice(0, 20)
    },
    inboxDirectoryGroups: async () => { calls.directory++; return [] },
    ack: async eventId => { calls.acks.push(eventId) },
  }
  const make = () => new RecoveryService({
    store: db, api,
    transport: () => 'websocket',
    getBotConfig: () => ({
      botUid: 'bot_1', ownerUid: 'actor', botKind: kind, spaceId: kind === 'app' ? null : 'space_1',
      transport: 'websocket', senderPolicy: 'octo', allowed: new Set(), channelPolicy: 'joined',
      mentionPolicy: 'required', ...options.config,
    }),
    onEnqueued: () => { calls.wake++ },
    onPollError: () => { calls.failures++ },
    onCardEvent: options.onCardEvent,
    onRecoveredJob: options.onRecoveredJob,
    prepareIntercept: options.prepareIntercept,
    onMessageIntercept: options.onMessageIntercept,
  })
  const service = make()
  const tick = async (ms = 1000) => { t.mock.timers.tick(ms); await turn() }
  t.after(async () => { await service.stop(); db.close() })
  return { service, make, db, api, calls, tick }
}

for (const [kind, n] of [['user', 0], ['user', 20], ['user', 21], ['user', 41], ['app', 0], ['app', 41]]) {
  test(`reconnect drains ${n} events once and idles (${kind})`, async t => {
    const events = Array.from({ length: n }, (_, i) => message(i))
    const { service, calls, tick, db } = fixture(t, { kind, events })
    service.start()
    service.requestRecoveryPass()
    for (let i = 0; i < 7; i++) await tick()
    assert.equal(db.db.prepare('SELECT count(*) AS n FROM jobs').get().n, n)
    assert.deepEqual(calls.acks, events.map(e => e.event_id))
    assert.equal(calls.cursors.length, Math.floor(n / 20) + 1)
    assert.equal(calls.directory, kind === 'user' ? 1 : 0)
    assert.equal(calls.wake, Math.ceil(n / 20))
    assert.equal(service.hasActiveTimer, false)
    assert.equal(service.isIdle, true)
  })
}

test('future ACK survives restart, honors backoff, and a newly opened card advances the timer', async t => {
  const { service, calls, tick, db } = fixture(t)
  db.markInboxSeen('12')
  db.queueMessageEventAck('34', '12')
  db.markMessageEventAckFailed('34')
  db.markMessageEventAckFailed('34')
  service.start()
  assert.equal(service.hasActiveTimer, true)
  service.notifyCardOpened('card')
  await tick()
  assert.deepEqual(calls.cursors, ['0'])
  service.notifyCardClosed('card')
  await tick(999)
  assert.deepEqual(calls.acks, [])
  await tick(1)
  assert.deepEqual(calls.acks, ['34'])
  await tick()
  assert.equal(service.hasActiveTimer, false)
  assert.equal(service.pollCount, 2)
})

test('an ACK failure schedules exactly one retry without polling events', async t => {
  const { service, api, calls, tick, db } = fixture(t)
  db.markInboxSeen('12')
  db.queueMessageEventAck('34', '12')
  db.markMessageEventAckFailed('34')
  api.ack = async eventId => { calls.acks.push(eventId); if (calls.acks.length === 1) throw Error('offline') }
  service.start()
  await tick()
  await tick(1999)
  assert.deepEqual(calls.acks, ['34'])
  await tick(1)
  assert.deepEqual(calls.acks, ['34', '34'])
  assert.equal(service.hasActiveTimer, false)
  assert.deepEqual(calls.cursors, [])
})

test('card ACK retries share one page of pending work with message ACKs', async t => {
  const { service, calls, db } = fixture(t)
  for (let i = 0; i < 20; i++) {
    db.markInboxSeen(id(i))
    db.queueMessageEventAck(id(i), id(i))
    db.queuePendingCardAck(id(i + 20))
  }
  await service.pollOnce()
  assert.equal(calls.acks.length, 20)
  assert.ok(calls.acks.includes(id(0)) && calls.acks.includes(id(20)))
  await service.pollOnce()
  assert.equal(new Set(calls.acks).size, 40)
  assert.equal(service.isIdle, true)
})

test('failed card ACKs rotate before backoff so later ACKs cannot starve', async t => {
  const { service, db, api, calls, tick } = fixture(t)
  for (let i = 0; i < 21; i++) db.queuePendingCardAck(id(i))
  api.ack = async eventId => {
    calls.acks.push(eventId)
    if (eventId !== id(20)) throw Error('offline')
  }
  service.start()
  await tick()
  assert.equal(calls.acks.length, 20)
  await tick()
  assert.equal(calls.acks.at(-1), id(20))
  assert.equal(db.checkUpgradeIdle().pendingCardAcks, 20)
  await tick()
  const before = calls.acks.length
  await tick()
  assert.equal(calls.acks.length, before)
  await tick()
  assert.equal(calls.acks.length, before + 20)
  assert.deepEqual(calls.cursors, [])
})

for (const phase of ['fetch', 'card callback']) test(`admission after ${phase} uses the latest sender policy`, async t => {
  const config = {}
  const stop = message(1)
  stop.message.payload.content = '/stop'
  let stops = 0
  const { service, calls, api } = fixture(t, {
    config, events: phase === 'fetch' ? [stop] : [{ event_id: id(0), event_type: 'card_action' }, stop],
    onCardEvent: async () => { config.senderPolicy = 'allowlist' },
    onMessageIntercept: () => { stops++; return true },
  })
  const original = api.events
  api.events = async (...args) => {
    const rows = await original(...args)
    if (phase === 'fetch') config.senderPolicy = 'allowlist'
    return rows
  }
  service.requestRecoveryPass()
  await service.pollOnce()
  assert.equal(stops, 0)
  assert.equal(calls.acks.includes(stop.event_id), false)
})

test('a prepared answer executes only after durable consumption, even on retry', async t => {
  let answers = 0
  const { service, db, calls } = fixture(t, {
    events: [message(0)],
    prepareIntercept: admitted => () => {
      assert.ok(db.inboxSeen(admitted.messageId))
      assert.equal(db.db.isTransaction, false)
      answers++
    },
  })
  db.db.exec("CREATE TEMP TRIGGER fail_ack BEFORE INSERT ON message_event_acks BEGIN SELECT RAISE(ABORT, 'no ack'); END")
  service.requestRecoveryPass()
  await assert.rejects(service.pollOnce(), /no ack/)
  assert.equal(answers, 0)
  assert.deepEqual(calls.acks, [])
  db.db.exec('DROP TRIGGER fail_ack')
  await service.pollOnce()
  assert.equal(answers, 1)
  assert.deepEqual(calls.acks, [id(0)])
  assert.equal(calls.wake, 0)
})

test('directory failure does not re-poll a completed message recovery indefinitely', async t => {
  const { service, calls, tick, api } = fixture(t)
  api.inboxDirectoryGroups = async () => { throw Error('directory unavailable') }
  service.start()
  service.requestRecoveryPass()
  await tick()
  await tick()
  assert.equal(calls.cursors.length, 1)
  assert.equal(calls.failures, 1)
  assert.equal(service.hasActiveTimer, false)
})

test('a completed card action is not replayed after an ACK failure and restart', async t => {
  let handled = 0
  const { service, make, db, api, calls } = fixture(t, {
    events: [{ event_id: id(0), event_type: 'card_action' }],
    onCardEvent: async () => { handled++ },
  })
  api.ack = async eventId => { calls.acks.push(eventId); if (calls.acks.length === 1) throw Error('offline') }
  service.requestRecoveryPass()
  await service.pollOnce()
  assert.equal(db.checkUpgradeIdle().idle, false)
  await service.stop()
  const next = make()
  next.requestRecoveryPass()
  t.mock.timers.tick(2000)
  await next.pollOnce()
  await next.stop()
  assert.equal(handled, 1)
  assert.deepEqual(calls.acks, [id(0), id(0)])
  assert.equal(db.checkUpgradeIdle().idle, true)
})

test('one bad callback cannot skip its event or strand earlier persisted jobs', async t => {
  let attempts = 0
  const { service, calls, db } = fixture(t, {
    events: [message(0), { event_id: id(1), event_type: 'card_action' }, message(2)],
    onCardEvent: async () => { if (++attempts === 1) throw Error('not yet handled') },
  })
  service.requestRecoveryPass()
  await assert.rejects(service.pollOnce(), /not yet handled/)
  assert.equal(calls.wake, 1)
  assert.equal(calls.acks.length, 0)
  await service.pollOnce()
  await service.pollOnce()
  assert.equal(attempts, 2)
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 2)
  assert.deepEqual([...new Set(calls.acks)].sort(), [id(0), id(1), id(2)])
})

test('duplicate delivery does not repeat a synchronous command or answer after restart', async t => {
  let intercepted = 0
  const { service, make, calls, db } = fixture(t, {
    events: [message(0), { ...message(0), event_id: id(1) }],
    onMessageIntercept: () => { intercepted++; return true },
  })
  service.requestRecoveryPass()
  await service.pollOnce()
  await service.stop()
  const next = make()
  next.requestRecoveryPass()
  await next.pollOnce()
  await next.stop()
  assert.equal(intercepted, 1)
  assert.equal(db.inboxSeen(message(0).message.message_id), true)
  assert.deepEqual(calls.acks, [id(0), id(1)])
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 0)
})

test('a second reconnect during the last page is not consumed by the first', async t => {
  const { service, api, calls, tick } = fixture(t)
  const events = api.events
  api.events = async (...args) => {
    if (!calls.cursors.length) service.requestRecoveryPass()
    return events(...args)
  }
  service.start()
  service.requestRecoveryPass()
  await tick()
  await tick()
  assert.equal(calls.cursors.length, 2)
  assert.equal(service.hasActiveTimer, false)
})

test('out-of-order int64 event IDs and a replayed row advance a single durable high-water mark', async t => {
  const { service, make, db, calls } = fixture(t, { events: [message(2), message(0), message(0), message(1)] })
  service.requestRecoveryPass()
  await service.pollOnce()
  await service.stop()
  const next = make()
  next.requestRecoveryPass()
  await next.pollOnce()
  await next.stop()
  assert.deepEqual(calls.cursors, ['0', id(2)])
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 3)
  assert.deepEqual([...calls.acks].sort(), [id(0), id(1), id(2)])
})

test('restart between pages resumes the full-page continuation without another reconnect', async t => {
  const events = Array.from({ length: 21 }, (_, i) => message(i))
  const { service, make, db, calls, tick } = fixture(t, { events })
  service.requestRecoveryPass()
  await service.pollOnce()
  await service.stop()
  const next = make()
  next.start()
  await tick()
  await tick()
  await next.stop()
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 21)
  assert.deepEqual(calls.cursors, ['0', id(19)])
  assert.equal(calls.acks.length, 21)
})

test('an interrupted durable ACK enqueue rolls back the new job and cursor together', async t => {
  const { service, calls, db } = fixture(t, { events: [message(0)] })
  db.db.exec("CREATE TEMP TRIGGER fail_ack BEFORE INSERT ON message_event_acks BEGIN SELECT RAISE(ABORT, 'no ack'); END")
  service.requestRecoveryPass()
  await assert.rejects(service.pollOnce(), /no ack/)
  assert.equal(db.inboxSeen(message(0).message.message_id), false)
  assert.equal(db.eventRecovery().bootstrapCursor, '0')
  assert.equal(calls.wake, 0)
  assert.deepEqual(calls.acks, [])
  db.db.exec('DROP TRIGGER fail_ack')
  await service.pollOnce()
  await service.pollOnce()
  assert.equal(calls.wake, 1)
  assert.deepEqual(calls.acks, [id(0)])
})

test('an ACK insert failure near the end of a page leaves no partial batch or early ACK', async t => {
  const { service, calls, db } = fixture(t, { events: [message(0), message(1)] })
  db.db.exec(`CREATE TEMP TRIGGER fail_ack BEFORE INSERT ON message_event_acks
    WHEN NEW.event_id = '${id(1)}' BEGIN SELECT RAISE(ABORT, 'no ack'); END`)
  service.requestRecoveryPass()
  await assert.rejects(service.pollOnce(), /no ack/)
  assert.equal(db.eventRecovery().bootstrapCursor, '0')
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 0)
  assert.equal(calls.wake, 0)
  assert.deepEqual(calls.acks, [])
  db.db.exec('DROP TRIGGER fail_ack')
  await service.pollOnce()
  await service.pollOnce()
  assert.equal(calls.wake, 1)
  assert.deepEqual(calls.acks, [id(0), id(1)])
})

test('a page commits before /stop and interactive callbacks, consumes answers, and skips duplicate interception', async t => {
  const stop = message(1)
  stop.message.payload.content = '/stop'
  const answer = message(4)
  answer.message.payload.content = 'answer'
  const order = []
  const { service, calls, db } = fixture(t, {
    events: [message(0), stop, message(2), { event_id: id(3), event_type: 'card_action' }, answer,
      { ...answer, event_id: id(5) }],
    onMessageIntercept: admitted => {
      if (admitted.command === 'stop') {
        assert.ok(!db.db.isTransaction && db.inboxSeen(message(0).message.message_id))
        db.stopJob(1)
        order.push('stop')
        return true
      }
      if (admitted.text !== 'answer') return false
      order.push('answer')
      return true
    },
    onCardEvent: async () => {
      assert.ok(!db.db.isTransaction && db.inboxSeen(message(2).message.message_id))
      order.push('card')
    },
  })
  service.requestRecoveryPass()
  await service.pollOnce()
  assert.deepEqual(order, ['stop', 'card', 'answer'])
  assert.ok(calls.acks.includes(id(1)) && calls.acks.includes(id(4)))
  await service.pollOnce()
  assert.deepEqual([...calls.acks].sort(), Array.from({ length: 6 }, (_, i) => id(i)))
  assert.equal(db.getJob(1).state, 'stopped')
  assert.equal(db.getJob(2).state, 'queued')
  assert.equal(db.getJob(3), null)
})

test('a delayed ACK response after stop cannot mutate a closed DB or discard the pending ACK', async t => {
  const { service, db, api, calls } = fixture(t)
  db.markInboxSeen('12')
  db.queueMessageEventAck('34', '12')
  const pending = Promise.withResolvers()
  let ackSignal
  api.ack = async (_id, signal) => { ackSignal = signal; await pending.promise }
  const poll = service.pollOnce()
  await turn()
  const stop = service.stop()
  assert.ok(ackSignal.aborted)
  assert.deepEqual(db.pendingMessageEventAcks(), ['34'])
  db.close()
  pending.resolve()
  await Promise.all([poll, stop])
  assert.deepEqual(calls.cursors, [])
})

test('stop aborts and joins a pending poll, discarding late responses', async t => {
  const { service, api, db, calls } = fixture(t)
  let requestSignal, finish
  api.events = signal => new Promise(resolve => { requestSignal = signal; finish = resolve })
  service.start()
  service.requestRecoveryPass()
  const poll = service.pollOnce()
  await turn()
  let drained = false
  const stopping = Promise.resolve(service.stop()).then(() => { drained = true })
  await turn()
  const drainedEarly = drained
  finish([message(0)])
  await Promise.allSettled([stopping, poll])
  assert.equal(requestSignal?.aborted, true)
  assert.equal(drainedEarly, false)
  assert.equal(calls.wake, 0)
  assert.equal(db.inboxSeen(message(0).message.message_id), false)
  assert.equal(service.hasActiveTimer, false)
})

test('timer-driven transport failure is observed, retried and then idle', async t => {
  const { service, api, tick, calls } = fixture(t)
  let attempts = 0
  api.events = async () => { if (++attempts === 1) throw Error('network'); return [] }
  service.start()
  service.requestRecoveryPass()
  await tick()
  await tick()
  assert.equal(calls.failures, 1)
  assert.equal(attempts, 2)
  assert.equal(service.hasActiveTimer, false)
})

test('a restored WS cursor drains older messages before dispatching a live successor', async t => {
  const events = [message(0)]
  const {service, make, calls, db} = fixture(t, {events})
  service.requestRecoveryPass()
  await service.pollOnce()
  await service.stop()
  db.ignoreJob(1, 'fixture')
  const restart = make()
  restart.start()
  t.after(() => restart.stop())
  events.push(message(1), message(2), message(3))
  const live = message(3)
  db.addJob(live.event_id, {sender:'actor', messageId:live.message.message_id, messageSeq:4, text:'hello'})
  const first = restart.beforeLiveDispatch()
  assert.ok(first)
  assert.equal(restart.beforeLiveDispatch(), first)
  await first
  assert.equal(restart.beforeLiveDispatch(), undefined)
  assert.equal(calls.directory, 1)
  assert.deepEqual(calls.cursors, ['0', id(0)])
  const head = db.nextScheduledJob()
  assert.equal(db.getJob(head.seq).message_seq, 2)
  assert.deepEqual(db.dispatchJob(head.seq).following, [4,2])
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 4)
})

test('fresh WS startup stays idle and adds no event queries', async t => {
  const {service,calls} = fixture(t)
  service.start()
  assert.equal(service.beforeLiveDispatch(), undefined)
  assert.equal(service.hasActiveTimer, false)
  assert.deepEqual(calls.cursors, [])
})

test('only newly committed recovery jobs announce their route, never WS duplicates', async t => {
  const seen = []
  const {db, service} = fixture(t, {events: [message(1), message(2)], onRecoveredJob(type, channel, seq) {
    seen.push([type,channel,seq,db.db.isTransaction])
  }})
  db.addJob('existing',{sender:'actor',text:'existing',messageSeq:2,messageId:message(1).message.message_id})
  service.requestRecoveryPass()
  await service.pollOnce()
  const recovered = db.db.prepare('SELECT seq FROM jobs WHERE message_seq = 3').get()
  assert.deepEqual(seen, [[1,'actor',recovered.seq,false]])
})

test('cold WS catch-up coalesces arrivals across multiple pages and never wakes a partial prefix', async t => {
  const events = [message(0)]
  const { service, make, db, calls, tick } = fixture(t, {events})
  service.requestRecoveryPass()
  await service.pollOnce()
  await service.stop()
  events.push(...Array.from({length:41},(_,i)=>message(i+1)))
  const next=make()
  next.start()
  const wake=calls.wake
  const first=next.beforeLiveDispatch()
  assert.equal(next.beforeLiveDispatch(),first)
  await first
  assert.equal(calls.wake-wake,1)
  assert.deepEqual(calls.cursors,['0',id(0),id(20),id(40)])
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM jobs').get().n,42)
  await tick()
  assert.equal(next.isIdle,true)
  await next.stop()
})

test('an interrupted WS prefix read never wakes a stopped runtime', async t => {
  const {service,make,api,calls} = fixture(t,{events:[message(0)]})
  service.requestRecoveryPass()
  await service.pollOnce()
  await service.stop()
  const next=make()
  next.start()
  const gate=Promise.withResolvers()
  api.events=()=>gate.promise
  const wake=calls.wake
  const first=next.beforeLiveDispatch()
  await turn()
  const stop=next.stop()
  gate.resolve([message(1)])
  await Promise.all([stop,first])
  assert.equal(calls.wake,wake)
  assert.equal(next.hasActiveTimer,false)
})

for (const mode of ['progress','interactive','later-message','reconnect','not-covered','expired']) {
  test('restored WS event budget ' + mode, async t => {
    const events = [message(0)]
    const { service, make, db, calls, tick } = fixture(t, {events})
    service.requestRecoveryPass()
    await service.pollOnce()
    await service.stop()
    const next = make()
    next.start()
    t.after(() => next.stop())
    const live = message(1)
    db.addJob('ws', {sender:'actor',text:'request',messageId:live.message.message_id,messageSeq:2})
    if (mode !== 'not-covered') events.push(live)
    const reads = calls.cursors.length
    await next.beforeLiveDispatch(live.message.message_id)
    if (mode === 'expired') await tick(6000)
    next.notifyCardOpened('progress', 'progress')
    if (mode === 'interactive') next.notifyCardOpened('question')
    if (mode === 'later-message') next.beforeLiveDispatch(message(2).message.message_id)
    if (mode === 'reconnect') next.requestRecoveryPass()
    await tick()
    assert.equal(calls.cursors.length - reads, mode === 'progress' ? 1 : 2)
    if (mode !== 'not-covered') assert.ok(calls.acks.includes(id(1)))
    await tick()
    assert.equal(calls.cursors.length - reads, mode === 'progress' ? 2 : 3)
  })
}
