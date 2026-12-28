import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { AccountTelemetry, LaneScheduler } from '../src/app/index.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'
import { finalMentions, textSegments } from '../src/core/index.ts'
import { OctoClient } from '../src/infra/octo/index.ts'

test('HTTP deadlines stop at body completion, preserve caller abort and still bound slow requests', async () => {
  const signals = []
  const client = new OctoClient({
    apiBase: 'https://example.invalid/api', token: 'bf_' + 'x'.repeat(32),
    fetchImpl: async (url, { signal }) => {
      signals.push(signal)
      if (url.endsWith('/ok')) return Response.json({ ok: true })
      if (url.endsWith('/failure')) throw new Error('failure')
      return new Promise((_, reject) => {
        const guard = setTimeout(() => reject(new Error('deadline missed')), 1000)
        signal.addEventListener('abort', () => { clearTimeout(guard); reject(signal.reason) }, { once: true })
      })
    },
  })
  await client.requestRaw('/ok', undefined, undefined, { timeout: 10 })
  await assert.rejects(client.requestRaw('/failure', undefined, undefined, { timeout: 10 }))
  const c = new AbortController()
  const aborting = client.requestRaw('/cancel', undefined, c.signal)
  c.abort(new Error('cancelled'))
  await assert.rejects(aborting, /cancelled/)
  await assert.rejects(client.requestRaw('/slow', undefined, undefined, { timeout: 30 }))
  assert.deepEqual(signals.map(s => s.aborted), [false, false, true, true])
})

test('a single bounded head query respects blocked lanes and a delayed out-of-order predecessor', async t => {
  const db = new RuntimeDb(':memory:', 'heads')
  const starts = []
  let now = 1000
  const s = new LaneScheduler(db, async row => {
    starts.push(row.seq)
    db.markJobSent(row.seq, 'ok')
  }, { now: () => now })
  t.after(async () => { await s.stop(); db.close() })
  const add = (id, sender, messageSeq) => db.addJob(id, { messageId: id, sender, text: 'test', messageSeq }).seq
  const second = add('11', 'a', 2)
  const first = add('12', 'a', 1)
  db.retryJob(first, 2000)
  const blocked = add('13', 'b', 1)
  db.enrolInboxRoute(1, 'b', 1, true)
  s.wake()
  assert.equal(s.hasTimer, true)
  const queries = s.stats.sqlQueries
  const immediate = add('14', 'c', 1)
  s.enqueue(1, 'c')
  await tick()
  assert.deepEqual(starts, [immediate])
  now = 2000
  s.wake()
  await tick()
  assert.deepEqual(starts, [immediate, first, second])
  assert.equal(db.getJob(blocked).state, 'queued')
  assert.equal(s.hasTimer, false)
  assert.equal(queries, 1)
})

test('busy-only inserts preserve the existing retry timer and cold routes, then drain in order', async t => {
  const b = new RuntimeDb(':memory:', 'busy')
  const first = Promise.withResolvers()
  const runs = []
  const add = (id, sender) => b.addJob(String(id), {
    messageId: String(id), messageSeq: id, sender, text: 'task',
  }).seq
  const scheduler = new LaneScheduler(b, async job => {
    runs.push(job.seq)
    if (job.seq === 1) await first.promise
    b.markJobSent(job.seq, 'ok')
  })
  t.after(async () => { first.resolve(); await scheduler.stop(); b.close() })
  add(1, 'busy')
  const retry = add(2, 'other')
  b.retryJob(retry, Date.now() + 60_000)
  scheduler.wake()
  await tick()
  assert.equal(scheduler.hasTimer, true)
  const before = scheduler.stats.sqlQueries
  for (let i = 3; i < 43; i++) {
    add(i, 'busy')
    scheduler.enqueue(1, 'busy')
  }
  const delta = scheduler.stats.sqlQueries - before
  assert.equal(scheduler.hasTimer, true)
  add(43, 'cold')
  scheduler.enqueue(1, 'cold')
  await tick()
  assert.deepEqual(runs, [1, 43])
  first.resolve()
  await tick()
  assert.deepEqual(runs, [1, 43, ...Array.from({ length: 40 }, (_, i) => i + 3)])
  assert.equal(b.getJob(retry).state, 'ready')
  assert.equal(delta, 0)
})

test('no-mention Markdown returns verbatim; true mentions keep UTF-16 offsets and code exclusions', () => {
  const members = [{ uid: 'alice', name: 'Alice' }]
  for (const text of ['', 'foo@bar', '你好🪷', '> abc\n\n| text |', 'hello\r\nworld', '@ [alice:hi]']) {
    assert.deepEqual(finalMentions(text, members), { text })
  }
  assert.deepEqual(finalMentions('🪷 @[alice:x] `@[alice:y]`', members), {
    text: '🪷 @Alice `@[alice:y]`',
    mention: { uids: ['alice'], entities: [{ uid: 'alice', offset: 3, length: 6 }] },
  })
})

test('short text preserves empty and whitespace semantics and long text still splits on blocks', () => {
  for (const text of ['hello', ' ', '\n', '**hello**', '🪷'.repeat(900), 'foo\n\nbar', 'a'.repeat(1800)]) {
    assert.deepEqual(textSegments(text), [text])
  }
  assert.deepEqual(textSegments(''), [])
  assert.deepEqual(textSegments('a\n\nb', 2), ['a', '\n\nb'])
})

test('telemetry percentiles match sorted nearest ranks, including missing TTFT, eviction, and expiry', () => {
  const a = new AccountTelemetry('a', { windowMs: 20000, now: () => 0 })
  const values = []
  for (let i = 0; i < 10011; i++) {
    const sample = { at: i, outcome: 'succeeded', durationMs: (i * 31) % 901 }
    if (i % 3) sample.ttftMs = (i * 7) % 12
    values.push(sample)
    a.recordTurn(sample)
  }
  for (const at of [10011, 29000, 30010]) {
    const actual = a.metrics(at)
    const kept = values.slice(-10000).filter(s => s.at > at - 20000)
    for (const [prop, label] of [['durationMs', 'DurationMs'], ['ttftMs', 'TtftMs']]) {
      const data = kept.map(s => s[prop]).filter(v => v !== undefined).sort((a, b) => a - b)
      assert.equal(actual['p95' + label], data[Math.ceil(data.length * .95) - 1] ?? null)
      assert.equal(actual['avg' + label], data.length ? Math.round(data.reduce((s, x) => s+x, 0) / data.length) : null)
    }
    assert.deepEqual(a.metrics(at), actual)
  }
})
