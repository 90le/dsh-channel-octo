import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { AccountTelemetry, TurnRunner } from '../src/app/index.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'
import { OFFICIAL_OCTO_API, OFFICIAL_UPLOAD_ORIGINS } from '../src/infra/octo/index.ts'

const longReply = 'A'.repeat(1400) + '\n\n' + 'B'.repeat(1200) + '\n\n' + 'C'.repeat(1300)
const absent = 'sensitive-filename.txt'

async function deliver(t, {
  paths = [], failAt, failUpload, text = 'Report', ready = false, disabled = false, noCard = false, failFinalWrite = false,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'octo-delivery-'))
  const store = new RuntimeDb(join(dir, 'test.sqlite'), 'test')
  t.after(() => {
    store.close()
    rmSync(dir, { force: true, recursive: true })
  })
  for (const path of paths) if (path !== absent) writeFileSync(join(dir, path), 'test-only')
  const account = {
    id: 'a', cwd: dir, botUid: 'testbot', botKind: 'user', senderPolicy: 'octo',
    permission: 'default', allowFiles: !disabled, progress: noCard ? 'off' : 'auto',
    toolScope: 'private', progressExpansion: 'collapsed', idleMinutes: 0,
  }
  const tel = new AccountTelemetry('a')
  const messages = [], edits = [], logs = [], states = []
  let runs = 0, uploads = 0, clock = 1000
  const record = async payload => {
    messages.push(payload)
    if (messages.length === failAt) throw new Error('opaque-test-transport-error')
    return String(700 + messages.length)
  }
  const runner = new TurnRunner({
    accountId: account.id, store, now: () => clock, telemetry: tel,
    getAccount: () => account, getBotConfig: () => ({ ...account, allowed: new Set() }),
    getToken: () => 'bf_' + 'x'.repeat(32), getApiBase: () => OFFICIAL_OCTO_API,
    log: s => logs.push(s), onConversationChanged: (_, o) => states.push(o.state),
    channelApi: { buildToolSpecs: () => ({ specs: [] }) },
    dsh: { run: async (_session, _text, _create, _signal, _rules, stage, _timeout, _permission, extras) => {
      runs++
      if (paths.length) {
        extras.onDeliverables(paths)
        clock += 1200
        stage('responding')
      }
      return text
    } },
    api: {
      allowsMessage: async () => true, recentMessages: async () => ({ rows: [] }),
      verifyLiveAccess: async () => true, readReceipt: async () => {},
      progressCard: async () => '45',
      editProgress: async (_r, _id, frame, _seq, transient) => edits.push({ frame, transient }),
      send: async (_id, content) => record({ type: 1, content }),
      sendPayload: async (_r, payload) => record(payload),
    },
    fetchImpl: async (url, { method }) => {
      const target = new URL(url)
      uploads++
      if (method === 'PUT') {
        return new Response(null, { status: target.pathname === '/' + failUpload ? 503 : 200 })
      }
      const filename = target.searchParams.get('filename')
      const object = OFFICIAL_UPLOAD_ORIGINS[0] + '/' + filename
      return Response.json({ uploadUrl: object + '?signed=test', downloadUrl: object, contentType: target.searchParams.get('contentType') })
    },
  })
  const { seq } = store.addJob('1', { sender: 'user', messageId: '1', messageSeq: 1, text: 'prompt' })
  if (ready) {
    store.markJobRunning(seq, 'resuming')
    store.markJobReady(seq, text, { delivery: 'text-v1' })
  }
  const job = store.getJob(seq)
  if (failFinalWrite) {
    store.db.exec(`CREATE TEMP TRIGGER reject_sent BEFORE UPDATE OF state ON jobs WHEN NEW.state = 'sent'
      BEGIN SELECT RAISE(ABORT, 'opaque-test-transport-error'); END`)
  }
  const writes = () => store.db.prepare('SELECT total_changes() AS n').get().n
  const start = writes()
  await runner.execute(job, new AbortController().signal)
  const delta = writes() - start
  const result = store.getJob(seq)
  const review = store.listReviewJobs()[0]
  const metrics = tel.metrics(clock)
  const card = JSON.stringify(edits.filter(e => !e.transient).at(-1)?.frame ?? {})
  const interim = JSON.stringify(edits.filter(e => e.transient))
  if (process.env.DELIVERY_TRACE === '1') {
    console.log(JSON.stringify({
      result: result.state, issue: result.issue, resultId: result.result_id, uploads, runs,
      sends: messages.map(m => m.type), edits: edits.length, writes: delta, failures: metrics.turnsFailed,
      leak: JSON.stringify([edits, logs, messages, review]).includes(absent),
    }))
  }
  assert.equal(runs, ready ? 0 : 1)
  return { result, review, messages, edits, card, interim, logs, metrics, states, uploads, store, seq, delta }
}

function requireReview(f, issue, receipt) {
  const { result, review, store, seq, metrics } = f
  assert.deepEqual([result.state, result.issue, result.result_id, result.attempts], ['review', issue, receipt, 1])
  assert.equal(review.hasResultId, receipt !== null)
  assert.equal(review.canRequeue, false)
  assert.equal(store.requeueReviewJob(seq).refused, true)
  assert.deepEqual([metrics.turnsSucceeded, metrics.turnsFailed, metrics.reviewCount], [0, 1, 1])
  assert.doesNotMatch(JSON.stringify([f.logs, f.review, f.edits]), /opaque-test-transport-error|sensitive-filename|signed=test/)
}

test('one missing file preserves the other documents in order and explicitly reports incomplete delivery', async t => {
  const f = await deliver(t, { paths: ['one.txt', absent, 'three.txt'] })
  assert.equal(f.uploads, 4)
  assert.deepEqual(f.messages.map(m => m.name ?? m.type), [1, 'one.txt', 'three.txt'])
  assert.match(f.messages[0].content, /2\s*\/\s*3/)
  assert.match(f.card, /2\s*\/\s*3/)
  assert.doesNotMatch(f.interim, /已发|sensitive-filename/)
  assert.equal(f.states.at(-1), 'review')
  requireReview(f, 'delivery_incomplete:2/3', '701')
})

test('failed upload cannot be counted as sent, including without a progress card', async t => {
  const f = await deliver(t, { paths: ['one.txt', 'two.txt'], failUpload: 'one.txt', noCard: true })
  assert.deepEqual(f.messages.map(m => m.name ?? m.type), [1, 'two.txt'])
  assert.match(f.messages[0].content, /1\s*\/\s*2/)
  assert.equal(f.uploads, 4)
  assert.equal(f.edits.length, 0)
  requireReview(f, 'delivery_incomplete:1/2', '701')
})

for (const disabled of [false, true]) {
  test('all requested files unavailable, files disabled=' + disabled, async t => {
    const f = await deliver(t, { paths: [absent], disabled })
    assert.equal(f.uploads, 0)
    assert.equal(f.messages.length, 1)
    assert.match(f.messages[0].content, /0\s*\/\s*1/)
    assert.ok(!f.messages[0].content.includes(absent))
    requireReview(f, 'delivery_incomplete:0/1', '701')
  })
}

test('an ambiguous attachment send retains the confirmed body and stops without retrying', async t => {
  const f = await deliver(t, { paths: ['a.txt', 'b.txt', 'c.txt'], failAt: 3 })
  assert.deepEqual(f.messages.map(m => m.name ?? m.type), [1, 'a.txt', 'b.txt'])
  assert.match(f.card, /1\s*\/\s*3/)
  requireReview(f, 'delivery_incomplete:1/3', '701')
})

test('a type 14 receipt confirms all its images but not subsequent files', async t => {
  const f = await deliver(t, { paths: ['p1.png', 'other.txt', 'p2.png'], failAt: 2 })
  assert.deepEqual(f.messages.map(m => m.type), [14, 8])
  assert.equal(f.messages[0].content.filter(c => c.type === 'image').length, 2)
  assert.match(f.card, /2\s*\/\s*3/)
  requireReview(f, 'delivery_incomplete:2/3', '701')
})

for (const ready of [false, true]) {
  test('interrupted multi-part text retains its last confirmed receipt, resumed=' + ready, async t => {
    const f = await deliver(t, { text: longReply, failAt: 3, ready })
    assert.equal(f.messages.length, 3)
    requireReview(f, 'send_partial', '702')
  })
}

test('first message failure is unconfirmed with no fabricated receipt', async t => {
  const f = await deliver(t, { paths: ['p.png', 'f.txt'], failAt: 1 })
  assert.deepEqual(f.messages.map(m => m.type), [14])
  requireReview(f, 'send_unconfirmed', null)
})

test('successful file delivery retains its original order, confirmed receipt and terminal card', async t => {
  const f = await deliver(t, { paths: ['a.txt', 'b.txt'] })
  assert.deepEqual(f.messages.map(m => m.name ?? m.type), [1, 'a.txt', 'b.txt'])
  assert.equal(f.messages[0].content, 'Report')
  assert.equal(f.uploads, 4)
  assert.deepEqual([f.result.state, f.result.result_id, f.metrics.turnsSucceeded], ['sent', '701', 1])
  assert.doesNotMatch(f.interim, /已发/)
  assert.match(f.card, /已发 2 个文件/)
})

for (const ready of [false, true]) {
  test('a failed final SQLite write preserves the confirmed ID without resending, resumed=' + ready, async t => {
    const f = await deliver(t, { ready, failFinalWrite: true, paths: ready ? [] : ['a.txt'] })
    assert.deepEqual(f.messages.map(m => m.type), ready ? [1] : [1, 8])
    requireReview(f, 'delivery_state_unconfirmed', '701')
  })
}

test('a partial attachment notice cannot create an extra text segment at the split boundary', async t => {
  const f = await deliver(t, { paths: [absent], text: 'A'.repeat(1799) })
  assert.equal(f.messages.length, 1)
  assert.match(f.messages[0].content, /0\s*\/\s*1/)
  requireReview(f, 'delivery_incomplete:0/1', '701')
})
