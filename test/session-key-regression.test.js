import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotSupervisor } from '../src/app/index.ts'
import { conversationKey, parseRouteKey, routeKey } from '../src/core/index.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'
import { DatabaseSync } from 'node:sqlite'

test('legacy session upgrade keeps bindings and explicit history boundaries survive reopen, rotation and backup', t => {
  const dir = mkdtempSync(join(tmpdir(), 'octo-history-boundary-'))
  const file = join(dir, 'old.sqlite')
  const legacy = new DatabaseSync(file)
  legacy.exec("CREATE TABLE conversations(sender TEXT PRIMARY KEY, session_id TEXT NOT NULL, created INTEGER NOT NULL DEFAULT 0, last_ms INTEGER NOT NULL DEFAULT 0); INSERT INTO conversations VALUES ('a','old',1,100)")
  legacy.close()
  let store = new RuntimeDb(file, 'test')
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  assert.deepEqual(store.session('a'), { session_id: 'old', created: 1 })
  const fresh = store.session('a', 0, 120, true, 91)
  assert.equal(fresh.historyAfterSeq, 91)
  store.sessionCreated('a', fresh.session_id)
  store.session('b', 0, 120, true, 0)
  const snapshot = store.backupAtomic(dir)
  store.close()
  for (const path of [file, snapshot.backupPath]) {
    store = new RuntimeDb(path, 'test')
    assert.equal(store.session('a').historyAfterSeq, 91)
    assert.equal(store.session('a', 0, 130, true).historyAfterSeq, 91)
    assert.equal(store.session('b').historyAfterSeq, 0)
    assert.equal(store.session('c').historyAfterSeq, undefined)
    assert.equal(store.session('a', 0, 140, true, 110).historyAfterSeq, 110)
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    store.close()
  }
})

const group = 'a'.repeat(32)
const thread = group + '____1234567890123456'
const channels = [[1, 'user_1'], [2, group], [5, thread]]

function dbFor(t) {
  const store = new RuntimeDb(':memory:', 'local')
  t.after(() => store.close())
  return store
}

function sent(store, type, address, sessionId, i) {
  const { seq } = store.addJob(String(i), {
    messageId: String(i), channelType: type, channelId: address,
    sender: type === 1 ? address : 'user_1', text: 'test', messageSeq: i,
  }, i)
  store.markJobRunning(seq, sessionId)
  store.markJobReady(seq, 'answer')
  store.markJobSending(seq)
  store.markJobSent(seq, String(100 + i))
}

test('confirmed native deletion is not undone by backfill and preserves the delivery audit', t => {
  const store = dbFor(t)
  sent(store, 1, 'user_1', 'removed', 1)
  sent(store, 1, 'user_1', 'removed', 2)
  sent(store, 1, 'user_2', 'other', 3)
  assert.equal(store.backfillSentSessions(), 2)
  store.forgetSession('removed')
  assert.equal(store.backfillSentSessions(), 0)
  assert.equal(store.hasSession('removed'), false)
  assert.equal(store.hasSession('other'), true)
  for (const seq of [1, 2]) {
    const job = store.getJob(seq)
    assert.deepEqual([job.state, job.session_id, job.result_id, job.attempts], ['sent', 'removed', String(100 + seq), 1])
  }
})

test('route display decodes conversation tuples and scoped tuples without exposing the scope', () => {
  for (const [channelType, channelId] of channels) {
    const expected = { channelType, channelId }
    assert.deepEqual(parseRouteKey(routeKey(channelType, channelId)), expected)
    assert.deepEqual(parseRouteKey(conversationKey(channelType, channelId, 'scope:other')), expected)
    if (channelType !== 1) assert.deepEqual(parseRouteKey(conversationKey(channelType, channelId)), expected)
  }
  for (const bad of ['[', '[9,"abc"]', '["2","abc"]', '[2,""]', '[2,"__proto__"]', '[2,"abc",{}]', '[2,"abc","s",1]']) {
    assert.equal(parseRouteKey(bad), undefined)
  }
})

test('overview preserves native and legacy channel types, topic parent, names and a route-shaped DM uid', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'octo-session-keys-'))
  const vault = new Map()
  const supervisor = new BotSupervisor({
    dataDir, ctx: { get: () => undefined }, disableRealtime: true,
    credentials: {
      set: async (k, v) => { vault.set(k, v) }, resolve: async k => vault.get(k),
      unset: async k => { vault.delete(k) },
    },
    fetchImpl: async () => Response.json({ bot_uid: 'bot_a', owner_uid: 'user_1', space_id: 'space_1' }),
    createDshHost: () => ({}),
  })
  t.after(async () => {
    await supervisor.stop()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const { account } = await supervisor.createAccount({
    revision: supervisor.overview().accountRevision,
    account: { label: 'local', token: 'bf_fixture_only_local', cwd: dataDir },
  })
  await supervisor.start()
  const store = supervisor.getRuntime(account.id).store
  store.rememberNavigationNames([[2, group, 'Group'], [5, thread, 'Topic']])
  const ids = []
  for (const [type, address] of [...channels, [1, routeKey(2, group)]]) {
    const key = conversationKey(type, address)
    const { session_id } = store.session(key)
    store.sessionCreated(key, session_id)
    ids.push(session_id)
  }
  store.db.prepare("INSERT INTO conversation_history VALUES (?, 'legacy', 1)").run(routeKey(5, thread))
  const rows = new Map(supervisor.overview().conversations.map(c => [c.id, c]))
  assert.deepEqual(ids.map(id => rows.get(id).type), [1, 2, 5, 1])
  assert.equal(rows.get(ids[1]).name, 'Group')
  assert.equal(rows.get(ids[2]).name, 'Topic')
  assert.equal(rows.get(ids[2]).groupName, 'Group')
  assert.equal(rows.get(ids[3]).address, routeKey(2, group))
  assert.equal(rows.get('legacy').type, 5)
})

test('backfill restores canonical session keys only once, even after multiple sent jobs per session', (t) => {
  const store = dbFor(t)
  let i = 0
  for (const [type, address] of channels) {
    for (const id of ['old', 'active', 'active']) sent(store, type, address, id + type, ++i)
  }
  assert.equal(store.backfillSentSessions(), 6)
  assert.equal(store.backfillSentSessions(), 0)
  for (const [type, address] of channels) {
    const key = conversationKey(type, address)
    assert.deepEqual(store.session(key), { session_id: 'active' + type, created: 1 })
    assert.ok(store.boundSession(key, 'old' + type))
    assert.doesNotThrow(() => store.session(key, 0, 100, true))
  }
  assert.equal(store.backfillSentSessions(), 0)
  assert.equal(store.db.prepare('SELECT count(*) n FROM conversation_history').get().n, 6)
})

test('backfill cannot alias an existing scoped conversation or reactivate it after /new', (t) => {
  const store = dbFor(t)
  const scoped = conversationKey(2, group, 'one')
  const first = store.session(scoped)
  store.sessionCreated(scoped, first.session_id)
  sent(store, 2, group, first.session_id, 1)
  assert.equal(store.backfillSentSessions(), 0)
  const main = conversationKey(2, group)
  assert.equal(store.boundSession(main, first.session_id), null)
  const fresh = store.session(scoped, 0, 100, true)
  assert.equal(store.backfillSentSessions(), 0)
  assert.deepEqual(store.session(scoped), fresh)
  assert.equal(store.db.prepare('SELECT count(*) n FROM conversations').get().n, 1)
})

test('sent-job provenance separates legacy group and raw colon uid, and preserves latest canonical /new', (t) => {
  const store = dbFor(t)
  const legacy = routeKey(2, group)
  const native = conversationKey(2, group)
  const dm = conversationKey(1, legacy)
  sent(store, 2, group, 'prior-group', 1)
  sent(store, 1, legacy, 'dm', 2)
  store.db.prepare("INSERT INTO conversations(sender, session_id, created, last_ms) VALUES (?, 'prior-group', 1, 1)").run(legacy)
  store.db.prepare("INSERT INTO conversation_history VALUES (?, 'prior-group', 1)").run(legacy)
  const clean = store.session(native, 0, 10, true)
  store.backfillSentSessions()
  assert.deepEqual(store.session(native), clean)
  assert.deepEqual(store.session(dm), { session_id: 'dm', created: 1 })
  assert.ok(store.boundSession(native, 'prior-group'))
  assert.equal(store.boundSession(dm, 'prior-group'), null)
  assert.equal(store.boundSession(native, 'dm'), null)
  assert.equal(store.backfillSentSessions(), 0)
})

test('previous backfill duplicates cannot violate history uniqueness on rotation', (t) => {
  const store = dbFor(t)
  const key = conversationKey(1, 'user_1')
  sent(store, 1, 'user_1', 'existing', 1)
  for (const sender of [key, '1:user_1']) {
    store.db.prepare("INSERT INTO conversations(sender, session_id, created, last_ms) VALUES (?, 'existing', 1, 3)").run(sender)
  }
  store.db.prepare("INSERT INTO conversation_history VALUES ('1:user_1', 'existing', 2)").run()
  store.backfillSentSessions()
  assert.equal(store.db.prepare('SELECT count(*) n FROM conversations').get().n, 1)
  assert.doesNotThrow(() => store.session(key, 0, 5, true))
  assert.equal(store.backfillSentSessions(), 0)
  assert.ok(store.boundSession(key, 'existing'))
})

test('existing raw route-shaped uid retains its own DM session when proven by a delivered job', (t) => {
  const store = dbFor(t)
  const uid = routeKey(2, group)
  const raw = conversationKey(1, uid)
  const groupKey = conversationKey(2, group)
  sent(store, 1, uid, 'dm-active', 1)
  sent(store, 2, group, 'group-active', 2)
  store.db.prepare("INSERT INTO conversations(sender, session_id, created, last_ms) VALUES (?, 'dm-active', 1, 22)").run(uid)
  store.backfillSentSessions()
  assert.equal(store.session(raw).session_id, 'dm-active')
  assert.equal(store.session(groupKey).session_id, 'group-active')
  assert.equal(store.boundSession(groupKey, 'dm-active'), null)
  assert.equal(store.boundSession(raw, 'group-active'), null)
  assert.equal(store.db.prepare('SELECT count(*) n FROM conversations').get().n, 2)
})

test('legacy-only group session is recovered with its history and can rotate cleanly', (t) => {
  const store = dbFor(t)
  const legacy = routeKey(2, group)
  const native = conversationKey(2, group)
  sent(store, 2, group, 'group-old', 1)
  sent(store, 2, group, 'group-active', 2)
  store.db.prepare("INSERT INTO conversations(sender, session_id, created, last_ms) VALUES (?, 'group-active', 1, 30)").run(legacy)
  store.db.prepare("INSERT INTO conversation_history VALUES (?, 'group-active', 10), (?, 'group-old', 5)").run(legacy, legacy)
  store.backfillSentSessions()
  assert.equal(store.session(native).session_id, 'group-active')
  assert.ok(store.boundSession(native, 'group-old'))
  assert.doesNotThrow(() => store.session(native, 0, 50, true))
  assert.equal(store.backfillSentSessions(), 0)
  assert.equal(store.db.prepare('SELECT count(*) n FROM conversation_history').get().n, 2)
})

test('conflicting job routes cannot claim a shared legacy session for either current conversation', (t) => {
  const store = dbFor(t)
  const raw = routeKey(2, group)
  sent(store, 2, group, 'mixed', 1)
  sent(store, 1, raw, 'mixed', 2)
  store.db.prepare("INSERT INTO conversations(sender, session_id, created, last_ms) VALUES (?, 'mixed', 1, 20)").run(raw)
  store.backfillSentSessions()
  assert.notEqual(store.session(conversationKey(1, raw)).session_id, 'mixed')
  assert.notEqual(store.session(conversationKey(2, group)).session_id, 'mixed')
  assert.equal(store.hasSession('mixed'), true)
})

test('missing bindings with contradictory sent jobs do not resume the wrong channel', (t) => {
  const store = dbFor(t)
  sent(store, 2, group, 'mixed', 1)
  sent(store, 5, thread, 'mixed', 2)
  assert.equal(store.backfillSentSessions(), 0)
  assert.equal(store.hasSession('mixed'), false)
  assert.equal(store.getJob(1).session_id, 'mixed')
  assert.equal(store.getJob(2).session_id, 'mixed')
})

test('a failed key conversion rolls back unchanged legacy bindings and sent-job history', (t) => {
  const store = dbFor(t)
  const legacy = routeKey(2, group)
  sent(store, 2, group, 'group-active', 1)
  store.db.prepare("INSERT INTO conversations(sender, session_id, created, last_ms) VALUES (?, 'group-active', 1, 30)").run(legacy)
  const before = store.sessionRoutes()
  store.db.exec("CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON conversations BEGIN SELECT RAISE(ABORT, 'forced failure'); END")
  assert.throws(() => store.backfillSentSessions(), /forced failure/)
  assert.deepEqual(store.sessionRoutes(), before)
  assert.equal(store.getJob(1).session_id, 'group-active')
  assert.equal(store.getJob(1).state, 'sent')
  store.db.exec('DROP TRIGGER fail_insert')
  store.backfillSentSessions()
  assert.equal(store.session(conversationKey(2, group)).session_id, 'group-active')
})
