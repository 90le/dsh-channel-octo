import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { AccountTelemetry, LaneScheduler, TurnRunner } from '../src/app/index.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'
import { readApiError } from '../src/infra/octo/index.ts'

function fixture(t, now) {
  const store = new RuntimeDb(':memory:', 'turns')
  t.after(() => store.close())
  const account = {
    id: 'test', botUid: 'bot1', botKind: 'user', toolScope: 'private', permission: 'text-only',
    dmCommands: 'safe', sendMode: 'queue', progress: 'auto', progressExpansion: 'collapsed',
    idleMinutes: 0, senderPolicy: 'octo', channelPolicy: 'joined', mentionPolicy: 'required',
  }
  let seq = 0
  const add = (text = 'question', sender = 'u1') => {
    const key = String(++seq)
    return store.addJob(key, { sender, text, messageId: key, messageSeq: seq }).seq
  }
  const calls = { dsh: 0, replies: [], open: 0, typing: 0, checks: 0, closed: 0 }
  const api = {
    allowsMessage: async () => true,
    readReceipt: async () => {},
    recentMessages: async () => ({ rows: [], more: false }),
    progressCard: async () => '345',
    editProgress: async () => {},
    typing: async () => { calls.typing++ },
    verifyLiveAccess: async () => { calls.checks++; return true },
    send: async (_id, text) => { calls.replies.push(text); return '456' },
  }
  const dsh = { run: async () => { calls.dsh++; return 'new answer' } }
  const channelApi = { buildToolSpecs: () => ({ specs: [] }) }
  const telemetry = new AccountTelemetry(account.id, { now })
  const runner = new TurnRunner({
    accountId: account.id, getAccount: () => account,
    getBotConfig: () => ({ ...account, ownerUid: 'u1', allowed: new Set() }),
    getApiBase: () => 'https://example.invalid/api', getToken: () => '',
    store, api, channelApi,
    telemetry, dsh, now,
    onCardOpened: () => calls.open++,
    onCardClosed: () => { calls.closed++; calls.open-- },
  })
  const run = (id) => runner.execute(store.dispatchJob(id), new AbortController().signal)
  return { store, runner, calls, dsh, api, account, add, run, channelApi, telemetry }
}

test('plain queue replies avoid all tool schemas without disabling normal or steer turns', async t => {
  const { account, dsh, channelApi, add, run } = fixture(t, Date.now)
  account.permission = 'workspace-write'
  let builds = 0
  channelApi.buildToolSpecs = () => { builds++; return { specs: [{}] } }
  const routes = []
  dsh.run = async (_s, _p, _c, _a, _r, _stage, _timeout, allowed, extras) => {
    routes.push([allowed, !!extras.channelTools, !!extras.approval])
    return 'answer'
  }
  await run(add('请只回复 GLM-FIX-01'))
  await run(add('不调用工具，写一篇约800字的徒步计划'))
  await run(add('请只回复 README 的内容'))
  await run(add('读取文件后请只回复 OK'))
  account.sendMode = 'steer'
  await run(add('请只回复 OK'))
  assert.deepEqual(routes, [false, false, true, true, true].map(x => [x, x, x]))
  assert.equal(builds, 3)
})

test('a slow terminal edit never lets the progress ticker reopen a failed task', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let now = 10000
  const { api, add, run } = fixture(t, () => now)
  const edits = []
  const pending = Promise.withResolvers()
  api.verifyLiveAccess = async () => { throw new Error('transport_timeout') }
  api.editProgress = async (_, _id, _frame, _seq, transient) => {
    edits.push(transient)
    if (!transient) await pending.promise
  }
  const task = run(add())
  await tick()
  now += 2600
  t.mock.timers.tick(2600)
  pending.resolve()
  await task
  assert.deepEqual(edits, [false])
})

test('slow progress updates do not stack or delay a terminal frame', async t => {
  let now = 10000
  const { api, dsh, add, run } = fixture(t, () => now)
  const edits = []
  const pending = Promise.withResolvers()
  api.editProgress = async (_, id, frame, seq, transient) => {
    edits.push([seq, transient])
    if (transient) await pending.promise
  }
  dsh.run = async (_s, _p, _c, _a, _r, _stage, _timeout, _allowed, extras) => {
    for (let i = 1; i <= 6; i++) {
      now += 1500
      extras.onStream({ kind: 'answering', chars: i })
    }
    return 'answer'
  }
  const task = run(add())
  await tick()
  const observed = edits.map(x => x[1])
  pending.resolve()
  await task
  assert.deepEqual(observed, [true, false])
})

test('TTFT uses the first answer delta, not inbox claim, reasoning, or a status callback', async t => {
  let clock = 10000
  const { telemetry, dsh, add, run, api } = fixture(t, () => clock)
  const edits = []
  api.editProgress = async (_route, _id, frame) => edits.push(JSON.stringify(frame))
  dsh.run = async (_s, _p, _onCreated, _sig, _rules, stage, _timeout, _tools, extras) => {
    clock += 100
    stage('running')
    clock += 50
    extras.onStream({ kind: 'thinking', chars: 42 })
    clock += 50
    stage('responding')
    extras.onStream({ kind: 'answering', chars: 0 })
    clock += 515
    extras.onStream({ kind: 'answering', chars: 1 })
    clock += 600
    extras.onStream({ kind: 'answering', chars: 6 })
    return 'answer'
  }
  await run(add())
  await run(add('/help'))
  const metrics = telemetry.metrics()
  assert.deepEqual([metrics.turnsSucceeded, metrics.avgTtftMs, metrics.p95TtftMs], [2, 715, 715])
  assert.ok(edits.some(x => x.includes('首字 715ms')))
})

test('non-streaming replies use their completed text; failures before text do not create a TTFT', async t => {
  let clock = 10000
  const { telemetry, dsh, add, run } = fixture(t, () => clock)
  dsh.run = async (_s, _p, _onCreated, _sig, _rules, stage) => {
    stage('running')
    clock += 880
    throw new Error('session_timeout')
  }
  await run(add())
  assert.equal(telemetry.metrics().avgTtftMs, null)
  dsh.run = async () => { clock += 330; return 'non-streaming' }
  await run(add())
  const metrics = telemetry.metrics()
  assert.deepEqual([metrics.turnsFailed, metrics.turnsSucceeded, metrics.avgTtftMs], [1, 1, 330])
})

test('native channel tools remain available without host tools, but not after route revocation', async t => {
  const { channelApi, account, dsh, run, add } = fixture(t)
  channelApi.buildToolSpecs = () => ({ specs: [{ name: 'inspect' }], opByToolName: new Map([['inspect', 'inspect']]) })
  channelApi.dispatch = async () => 'ok'
  const observed = []
  dsh.run = async (_s, _q, _new, signal, _rules, _stage, _timeout, hostTools, opts) => {
    observed.push(hostTools, opts.authorizeTools())
    const probe = () => opts.channelTools.execute('inspect', {}, signal).catch(error => error.message)
    observed.push(await probe())
    account.senderPolicy = 'allowlist'
    observed.push(await probe())
    return 'done'
  }
  await run(add())
  assert.deepEqual(observed, [false, false, 'ok', 'octo_access_denied'])
})

test('untrusted public error fields cannot lower the progress card profile', t => {
  const { runner } = fixture(t)
  runner.recordCardError({ status: 403, contentType: 'text/html', wafBlocked: true })
  assert.equal(runner.wafState.profile, 'compact')
})

test('/new excludes pre-reset IM history on every subsequent turn while keeping newer messages', async t => {
  const { api, add, run, dsh, store } = fixture(t)
  const contexts = []
  api.recentMessages = async (_cfg, _route, before) => ({
    rows: Array.from({ length: before - 1 }, (_, i) => ({ seq: i + 1, sender: 'u1', text: 'item ' + (i + 1) })),
  })
  dsh.run = async (_s, _p, created, _signal, _rules, _stage, _ms, _tools, extra) => {
    if (!_s.created) await created()
    contexts.push(extra.channelContext?.messages.map(row => row.seq) ?? [])
    return 'ok'
  }
  for (const input of ['first', 'second', '/new', 'fresh', 'resume']) await run(add(input))
  assert.deepEqual(contexts, [[], [1], [], [4]])
  assert.equal(store.getJob(4).session_id, store.getJob(5).session_id)
  assert.notEqual(store.getJob(2).session_id, store.getJob(4).session_id)
})

test('stop before the scheduler microtask is final even with a free slot', async t => {
  const { runner, store, calls, add } = fixture(t)
  const id = add()
  const scheduler = new LaneScheduler(store, (job, s) => runner.execute(store.getJob(job.seq), s))
  scheduler.wake()
  assert.equal(runner.stopRoute(1, 'u1'), 1)
  await tick()
  await scheduler.stop()
  assert.deepEqual([store.getJob(id).state, calls.dsh, calls.replies.length], ['stopped', 0, 0])
})

for (const step of ['allowsMessage', 'recentMessages', 'progressCard', 'verifyLiveAccess']) {
  test('stop while awaiting ' + step + ' cannot be undone by a late result', async t => {
    const { runner, store, calls, api, add, run } = fixture(t)
    const id = add()
    const original = api[step]
    let count
    api[step] = async (...args) => { count = runner.stopRoute(1, 'u1'); return original(...args) }
    await run(id)
    assert.deepEqual([count, store.getJob(id).state, calls.dsh, calls.replies.length, calls.open],
      [1, 'stopped', step === 'verifyLiveAccess' ? 1 : 0, 0, 0])
  })
}

test('cancellation while DSH ignores abort prevents follow-up calls and delivery', async t => {
  const { runner, store, calls, dsh, add, run } = fixture(t)
  const id = add()
  dsh.run = async () => { runner.stopRoute(1, 'u1'); return 'late' }
  await run(id)
  assert.deepEqual([store.getJob(id).state, calls.checks, calls.replies.length, calls.open], ['stopped', 0, 0, 0])
})

test('ready without delivery provenance and previously attempted jobs must never re-enter DSH', async t => {
  const { store, calls, add, run } = fixture(t)
  for (const attempted of [false, true]) {
    const id = add()
    store.markJobRunning(id)
    store.markJobReady(id, 'old result')
    if (attempted) { store.markJobSending(id); store.retryJob(id, 0) }
    await run(id)
    assert.deepEqual([store.getJob(id).state, calls.dsh, calls.replies.length], ['review', 0, 0])
    assert.equal(store.requeueReviewJob(id).refused, true)
  }
})

test('confirmed text-only ready is reauthorized and delivered exactly once without a DSH retry', async t => {
  const { store, calls, api, add, run } = fixture(t)
  for (const allowed of [true, false]) {
    const id = add()
    store.markJobRunning(id)
    store.markJobReady(id, 'original answer', { delivery: 'text-v1' })
    api.verifyLiveAccess = async () => { calls.checks++; return allowed }
    await run(id)
    await run(id)
    assert.equal(store.getJob(id).state, allowed ? 'sent' : 'ignored')
  }
  assert.deepEqual([calls.checks, calls.dsh, calls.replies], [2, 0, ['original answer']])
})

test('send stopped while receipt unknown is reviewed and cannot be replayed', async t => {
  const { store, runner, api, add, run } = fixture(t)
  const id = add()
  api.send = async () => { runner.stopRoute(1, 'u1'); throw new Error('timeout') }
  await run(id)
  assert.equal(store.getJob(id).state, 'review')
  assert.equal(store.requeueReviewJob(id).refused, true)
  assert.equal(store.getJob(id).attempts, 1)
})

test('a WAF downgrade after open still releases a progress card exactly once', async t => {
  const { runner, calls, store, add, run, dsh } = fixture(t)
  dsh.run = async () => {
    for (let i = 0; i < 2; i++) runner.recordCardError(await readApiError(
      new Response('<html>blocked</html>', { status: 403, headers: { 'content-type': 'text/html' } })))
    return 'answer'
  }
  const id = add()
  await run(id)
  assert.deepEqual([runner.wafState.profile, calls.open, calls.closed, store.getJob(id).state], ['typing', 0, 1, 'sent'])
})

test('official card denial never falls back to typing or proceeds to DSH', async t => {
  const { api, runner, calls, add, run } = fixture(t)
  api.progressCard = async () => { throw await readApiError(Response.json({
    status: 403, error: { code: 'err.server.bot_api.not_group_member', http_status: 403 },
  }, { status: 403 })) }
  await run(add())
  assert.deepEqual([runner.wafState.profile, calls.typing, calls.dsh, calls.replies.length], ['compact', 0, 0, 0])
})

test('stale execution cannot resurrect a sent job or double-run parallel callers', async t => {
  const { runner, calls, store, add } = fixture(t)
  const row = store.getJob(add())
  const invoke = () => runner.execute(row, new AbortController().signal)
  await Promise.all([invoke(), invoke()])
  await invoke()
  assert.deepEqual([calls.dsh, calls.replies.length, store.getJob(row.seq).attempts], [1, 1, 1])
})

test('an interrupted command reply is an attempted send even if a stop races its receipt', async t => {
  const { runner, api, store, run, add } = fixture(t)
  const id = add('/help')
  api.send = async () => {
    runner.stopRoute(1, 'u1')
    throw new Error('transport_failure')
  }
  await run(id)
  assert.deepEqual([store.getJob(id).state, store.getJob(id).attempts], ['review', 1])
  assert.equal(store.requeueReviewJob(id).refused, true)
})

test('late host completion after the shutdown deadline does not touch closed SQLite', async t => {
  const { dsh, store, runner, calls, add, run } = fixture(t)
  const done = Promise.withResolvers()
  dsh.run = () => done.promise
  const pending = run(add())
  await tick()
  runner.abortAll()
  store.close()
  done.resolve('too late')
  await pending
  assert.equal(calls.replies.length, 0)
})

test('a running turn cannot retain revoked tools or prompt the removed sender', async t => {
  const { account, api, dsh, calls, run, add } = fixture(t)
  account.permission = 'default'
  const auth = []
  let asked = 0
  dsh.run = async (_s, _q, _new, _signal, _rules, _stage, _timeout, _tools, opts) => {
    auth.push(opts.authorizeTools())
    account.permission = 'text-only'
    account.senderPolicy = 'allowlist'
    auth.push(opts.authorizeTools())
    const ctrl = new AbortController()
    const text = api.send
    api.send = async () => { asked++; ctrl.abort(); return '123' }
    try { await opts.onQuestion([{ id: 'q', question: 'ok?' }], ctrl.signal) } catch {}
    api.send = text
    return 'done'
  }
  api.verifyLiveAccess = async () => false
  await run(add())
  assert.deepEqual([auth, asked, calls.replies.length], [[true, false], 0, 0])
})

test('route stop preserves other routes, established receipts and ambiguous sends', t => {
  const { store, runner, add } = fixture(t)
  const [queued, running, ready, sending, sent, review] = Array.from({ length: 6 }, () => add())
  const other = add('stay', 'u2')
  store.markJobRunning(running)
  store.markJobRunning(ready)
  store.markJobReady(ready, 'answer')
  store.markJobSending(sending)
  store.markJobSent(sent, 'receipt')
  store.reviewJob(review, 'send_unconfirmed')
  assert.equal(runner.stopRoute(1, 'u1'), 3)
  assert.equal(runner.stopRoute(1, 'u1'), 0)
  assert.deepEqual([queued, running, ready, sending, sent, review, other].map(id => store.getJob(id).state),
    ['stopped', 'stopped', 'stopped', 'sending', 'sent', 'review', 'queued'])
  assert.equal(store.getJob(sent).result_id, 'receipt')
  assert.equal(store.getJob(ready).reply, null)
})

test('a queued /stop cannot abort its own reply', async t => {
  const { store, calls, add, run } = fixture(t)
  const command = add('/stop')
  const following = add()
  await run(command)
  assert.deepEqual([store.getJob(command).state, store.getJob(following).state, calls.replies.length], ['sent', 'stopped', 1])
})

test('progress keeps every delta counter and respects the 1200 ms edit window and terminal edit', async t => {
  let clock = 1000
  const { dsh, api, run, add, calls } = fixture(t, () => clock)
  const edits = []
  api.editProgress = async (_r, _id, frame, seq, transient) => {
    edits.push({ clock, seq, transient, body: JSON.stringify(frame) })
  }
  dsh.run = async (_s, _t, _create, _sig, _rules, stage, _tm, _allowed, opts) => {
    for (const offset of [10, 1199, 1200, 1201, 2399, 2400]) {
      clock = 1000 + offset
      opts.onStream({ kind: 'answering', chars: offset })
      stage('responding')
    }
    return 'ok'
  }
  await run(add())
  assert.deepEqual(edits.map(({ clock, seq, transient }) => [clock, seq, transient]),
    [[2200, 2, true], [3400, 3, true], [3400, 4, false]])
  assert.ok(edits[1].body.includes('2,400'))
  assert.equal(calls.closed, 1)
})

// Reproduce overlapping DM arrivals without sleeping or contacting Octo.
// The optional hook also lets this workload measure the pre-coalescing runner.
async function burst(t, options = {}) {
  let now = 10000
  const f = fixture(t, () => now)
  const { store, runner, api, dsh, run } = f
  const ids = [], frames = []
  let opens = 0, edits = 0, turns = 0
  function enqueue(sender = 'u1') {
    const key = String(ids.length + 1)
    const { seq } = store.addJob(key, { sender, messageId: key, messageSeq: +key, text: 'request ' + key }, now)
    ids.push(seq)
    runner.notifyQueued?.(1, sender, seq)
  }
  api.progressCard = async (_, frame) => {
    const id = String(100 + ++opens)
    frames.push({ id, frame, seq: 1 })
    return id
  }
  api.editProgress = async (_, id, frame, seq, transient) => {
    edits++
    frames.push({ id, frame, seq, transient })
    if (options.reject && !transient) throw Error('failed edit')
    if (options.denial && transient && frames.at(-2)?.transient === false) throw options.denial
  }
  dsh.run = async (_s, _p, _c, _signal, _rules, stage) => {
    if (++turns === 1) {
      now += 2000
      if (!options.recovered) enqueue(options.sender)
      now += 2000
      if (!options.recovered) enqueue(options.sender)
      if (options.extra) enqueue(options.sender)
      stage('responding')
      now += 2000
    } else now += turns === 2 ? 1700 : 1400
    return 'reply ' + turns
  }
  enqueue()
  if (options.recovered) { enqueue(); enqueue() }
  await run(ids[0])
  if (options.delay) now += options.delay
  if (options.stop) runner.stopRoute(1, 'u1')
  if (options.mode) f.account.progress = options.mode
  for (const id of ids.slice(1)) await run(id)
  return { ...f, frames, opens, edits, ids }
}

test('overlapping private turns show pending count, wait, execution and end-to-end time', async t => {
  const { frames } = await burst(t)
  const live = frames.filter(x => x.transient)
  const done = frames.filter(x => x.transient === false)
  assert.match(JSON.stringify(live[0].frame), /排队中 2/)
  assert.equal(done.length, 3)
  assert.match(JSON.stringify(done[1].frame), /排队 4\.0s.*执行 1\.7s.*总计 5\.7s/)
  assert.match(JSON.stringify(done[2].frame), /排队 3\.7s.*执行 1\.4s.*总计 5\.1s/)
})

test('DM backlog shares a bounded card with monotone versions and three separate deliveries', async t => {
  const { frames, calls, opens, edits, store, ids } = await burst(t)
  assert.deepEqual(calls.replies, ['reply 1', 'reply 2', 'reply 3'])
  assert.deepEqual(ids.map(id => store.getJob(id).state), ['sent', 'sent', 'sent'])
  assert.equal(opens, 1)
  assert.equal(calls.open, 0)
  assert.ok(opens + edits <= 10)
  // The pre-change compact opener for this fixture was over 8 KiB.
  assert.ok(Buffer.byteLength(JSON.stringify(frames[0].frame)) < 8000)
  for (const { frame } of frames) {
    const ids = new Set()
    const references = []
    JSON.stringify(frame.card, (_, node) => {
      if (node?.id) {
        assert.ok(!ids.has(node.id))
        ids.add(node.id)
      }
      if (node?.targetElements) references.push(...node.targetElements)
      return node
    })
    assert.ok(references.length)
    for (const ref of references) assert.ok(ids.has(ref.elementId))
  }
  assert.deepEqual(frames.map(x => x.seq), frames.map((_, i) => i + 1))
  assert.match(JSON.stringify(frames.at(-1).frame), /第 1 条.*第 2 条/)
  assert.equal(frames.at(-1).transient, false)
})

test('an already committed recovery batch shares the same card without live notifications', async t => {
  const f = await burst(t, { recovered: true })
  assert.equal(f.opens, 1)
  assert.match(JSON.stringify(f.frames[0].frame), /排队中 2/)
  assert.equal(f.calls.replies.length, 3)
})

test('a fourth queued reply gets a fresh card, and expired handoffs are discarded', async t => {
  const f = await burst(t, {extra: true})
  assert.equal(f.opens, 2)
  assert.deepEqual(f.frames.filter(x => x.transient === false).map(x => x.id), ['101','101','101','102'])
  assert.doesNotMatch(JSON.stringify(f.frames.at(-1).frame), /第 1 条已完成/)
  const expired = await burst(t, {delay: 5001})
  assert.deepEqual(expired.frames.filter(x => x.transient === false).map(x => x.id), ['101','102','102'])
})

test('a future receipt timestamp cannot produce negative queue time', async t => {
  const f = fixture(t, () => 9000)
  const {seq} = f.store.addJob('a', {sender:'u1', text:'question', messageId:'a', messageSeq:1}, 10000)
  let terminal
  f.api.editProgress = async (_, _id, frame, _seq, transient) => { if (!transient) terminal = frame }
  await f.run(seq)
  assert.match(JSON.stringify(terminal), /排队 0ms.*总计 0ms/)
})

test('DM burst never crosses a route, failed terminal edit, stop, off or typing', async t => {
  const other = await burst(t, {sender: 'u2'})
  assert.deepEqual(other.frames.filter(x => x.transient === false).map(x => x.id), ['101','102','102'])
  assert.equal((await burst(t, {reject: true})).opens, 3)
  for (const mode of ['typing','off']) {
    const f = await burst(t, {mode})
    assert.equal(f.opens, 1)
    assert.equal(f.frames.filter(x => x.transient === false).length, 1)
  }
  const f = await burst(t, {stop: true})
  assert.deepEqual(f.calls.replies, ['reply 1'])
})

test('business denial reopening a queued card fails closed', async t => {
  const denial = await readApiError(Response.json({
    status: 403, error: { code: 'err.server.bot_api.not_group_member', http_status: 403 },
  }, { status: 403 }))
  const f = await burst(t, {denial})
  assert.equal(f.store.getJob(f.ids[1]).state, 'review')
  assert.equal(f.calls.typing, 0)
  assert.equal(f.calls.open, 0)
})


test('ordinary elapsed progress updates avoid canonical frame hashing but retain hour-scale deduplication', async t => {
  const { ProgressFrameDeduper } = await import('../src/core/index.ts')
  const evaluate = t.mock.method(ProgressFrameDeduper.prototype, 'evaluate')
  let now = 10000
  const f = fixture(t, () => now)
  const edits = []
  f.api.editProgress = async (_, _id, frame, seq, transient) => {
    if (seq === 5) assert.match(frame.plain, /正在发送回复/)
    edits.push([seq, transient])
  }
  f.dsh.run = async (_s,_p,_c,_signal,_rules,stage) => {
    // Let the resolved mock HTTP request settle before advancing virtual time.
    now += 1500
    stage('responding')
    await tick()
    now += 1800
    stage('responding')
    await tick()
    now += 3600000
    stage('responding')
    await tick()
    now += 1500
    stage('responding')
    return 'done'
  }
  await f.run(f.add())
  assert.deepEqual(edits, [[2,true],[3,true],[4,true],[5,true],[6,false]])
  assert.equal(evaluate.mock.callCount(), 3)
})

// Exercise the same post-insert callback for WS and recovered jobs. The
// execution promise deliberately stays open while the new messages arrive.
async function steeringCase(t, options = {}) {
  const f = fixture(t)
  f.account.sendMode = options.mode ?? 'steer'
  const captured = [], receipts = [], ids = []
  const gate = Promise.withResolvers()
  const ready = Promise.withResolvers()
  let turns = 0
  f.api.readReceipt = async (_, id) => { receipts.push(id) }
  f.api.allowsMessage = async (_, msg) => {
    if (msg.message_id !== '1' && options.check) return options.check(f)
    return true
  }
  f.dsh.run = async (_s, _text, _created, signal, _rules, stage, _timeout, _tools, extras) => {
    if (++turns !== 1) return 'queued reply'
    if (!options.unsupported) extras.onSteer?.((text, reserve) => {
      if (options.busy || captured.length >= 4) return false
      reserve()
      captured.push(text)
      if (options.uncertain) return false
      return true
    })
    stage(options.stage ?? 'running')
    ready.resolve()
    try {
      await gate.promise
      signal.throwIfAborted()
      if (options.failure) throw Error('prompt_discarded')
      return 'one reply'
    } finally { extras.onSteer?.(undefined) }
  }
  const main = f.add()
  const running = f.run(main)
  await ready.promise
  function add(text, props = {}) {
    const n = ids.length + 2
    const {seq} = f.store.addJob(String(n), {sender:'u1',text,messageId:String(n),messageSeq:n,...props})
    ids.push(seq)
    f.runner.notifyQueued(1, 'u1', seq)
    return seq
  }
  const finish = async () => {
    await tick()
    gate.resolve()
    await running
    await tick()
  }
  return { ...f, main, ids, captured, receipts, add, finish, turns: () => turns }
}

test('steer joins two durable messages to one execution and one confirmed receipt', async t => {
  const f = await steeringCase(t)
  f.add('first change')
  f.add('second change')
  await f.finish()
  assert.deepEqual(f.captured,['first change','second change'])
  assert.deepEqual(f.receipts,['1','2','3'])
  assert.equal(f.turns(),1)
  assert.deepEqual(f.calls.replies,['one reply'])
  for (const seq of [f.main,...f.ids]) {
    const j = f.store.getJob(seq)
    assert.deepEqual([j.state,j.result_id,j.attempts,j.input],['sent','456',1,''])
  }
})

for (const opts of [{mode:'queue'},{unsupported:true},{busy:true},{stage:'approval'},{stage:'question'}]) {
  test('ordinary dispatch survives unavailable steering ' + JSON.stringify(opts), async t => {
    const f = await steeringCase(t,opts)
    const id = f.add('follow-up')
    await f.finish()
    assert.deepEqual(f.captured,[])
    assert.equal(f.store.getJob(id).state,'queued')
    await f.run(id)
    assert.equal(f.turns(),2)
    assert.equal(f.calls.replies.length,2)
  })
}

test('steer cannot overtake commands, quoted content, attachments, other senders or denied inputs', async t => {
  for (const [text,props,opts] of [
    ['/new',{},{}],['question',{metadata:{quoteId:'99'}},{}],['media',{metadata:{attachments:[{}]}},{}],
    ['other',{sender:'u2'},{}],['ambient',{ambient:true},{}],['old',{messageSeq:1},{}],
    ['denied',{}, {check:()=>false}],['revoked',{}, {check:f=>{f.account.sendMode='queue';return true}}],
  ]) {
    const f = await steeringCase(t,opts)
    f.add(text,props)
    f.add('later')
    await f.finish()
    assert.deepEqual(f.captured,[],text)
    assert.deepEqual(f.ids.map(id=>f.store.getJob(id).state),['queued','queued'])
  }
})

test('stop cancels all reserved steer inputs and late authorization cannot inject', async t => {
  const pending = Promise.withResolvers()
  let calls=0
  const f = await steeringCase(t,{check:()=>++calls===1 ? true : pending.promise})
  f.add('early')
  f.add('late')
  await tick()
  f.runner.stopRoute(1,'u1')
  pending.resolve(true)
  await f.finish()
  assert.deepEqual(f.captured,['early'])
  assert.deepEqual([f.main,...f.ids].map(id=>f.store.getJob(id).state),['stopped','stopped','stopped'])
  assert.equal(f.calls.replies.length,0)
})

test('unconfirmed consumption or send goes to review without replay', async t => {
  for (const failure of [true,false]) {
    const f = await steeringCase(t,{failure})
    if (!failure) f.api.send = async () => { throw Error('timeout') }
    const id = f.add('change')
    await f.finish()
    assert.equal(f.store.getJob(id).state,'review')
    assert.equal(f.store.requeueReviewJob(id).ok,false)
    assert.equal(f.store.nextScheduledJob(),null)
  }
})

test('an adapter declining after reservation must not confirm the parent or replay the input', async t => {
  const f = await steeringCase(t,{uncertain:true})
  const id = f.add('change')
  await f.finish()
  assert.deepEqual(f.calls.replies,[])
  for (const seq of [f.main,id]) {
    assert.equal(f.store.getJob(seq).state,'review')
    assert.equal(f.store.requeueReviewJob(seq).ok,false)
  }
})

test('four accepted steers are bounded and later messages keep FIFO', async t => {
  const f = await steeringCase(t)
  for (let i=0;i<6;i++) f.add('change '+i)
  await f.finish()
  assert.equal(f.captured.length,4)
  assert.deepEqual(f.ids.map(id=>f.store.getJob(id).state),['sent','sent','sent','sent','queued','queued'])
})


for (const channelType of [2,5]) {
  test('recovered steering respects same-sender FIFO on channel type ' + channelType, async t => {
    const f = fixture(t)
    const channelId = '1'.repeat(32) + (channelType === 5 ? '____1234567890123456' : '')
    f.account.sendMode = 'steer'
    f.api.rules = async () => []
    f.api.getGroupMembers = async () => []
    const msg = (n, sender = 'u1') => ({
      sender, channelId, channelType, messageId: String(n), messageSeq:n, text:'change '+n, metadata:{},
    })
    const first = f.store.addJob('1',msg(1)).seq
    const observed = []
    f.dsh.run = async (...args) => {
      const extra = args[8]
      extra.onSteer((text,reserve) => { reserve(); observed.push(text); return true })
      const events = [2,3,4].map(n=>({
        id:String(n),kind:'message',messageId:String(n),job:msg(n,n===3?'u2':'u1'),
      }))
      const notify = (type,id,seq) => f.runner.notifyQueued(type,id,seq)
      assert.equal(f.store.commitRecoveredEvents(events,Date.now(),notify),3)
      assert.equal(f.store.commitRecoveredEvents(events,Date.now(),notify),0)
      await tick()
      extra.onSteer(undefined)
      return 'reply'
    }
    await f.run(first)
    assert.deepEqual(observed,['change 2'])
    assert.deepEqual([1,2,3,4].map(id=>f.store.getJob(id).state),['sent','sent','queued','queued'])
  })
}

test('a corrected host turn clears abandoned progress counters without another card', async t => {
  let clock = 10000
  const f = fixture(t, () => clock)
  f.account.sendMode = 'steer'
  const edits = []
  f.api.editProgress = async (_r, _id, frame) => edits.push(frame.plain)
  f.dsh.run = async (_s,_p,_c,_sig,_r,stage,_timeout,_tools,extras) => {
    clock += 1500
    extras.onStream({ kind:'answering', chars:500 })
    await tick()
    stage('steered')
    clock += 1500
    extras.onStream({ kind:'thinking', chars:3 })
    return 'corrected'
  }
  await f.run(f.add())
  assert.match(edits[0],/500/)
  assert.match(edits[1],/正在深度思考/)
  assert.doesNotMatch(edits[1],/已输出 500/)
  assert.equal(f.calls.closed,1)
})
