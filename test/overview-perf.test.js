import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BotSupervisor } from '../src/app/index.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'
import { conversationKey, routeKey } from '../src/core/index.ts'

function fixture(t) {
  const store = new RuntimeDb(':memory:', 'overview')
  t.after(() => store.close())
  return store
}

function compareOverview(store) {
  const latest = store.latestJobStatesBySession()
  const reference = store.sessionRoutes().slice(0, 200).map(row => ({
    ...row, state: latest.get(row.id)?.state ?? null, issue: latest.get(row.id)?.issue ?? null,
  }))
  const previous = store.stmts.hits + store.stmts.misses
  const rows = store.overviewSessionRoutes()
  assert.equal(store.stmts.hits + store.stmts.misses - previous, 1)
  assert.deepEqual(rows.map(row => ({ ...row, issue: row.issue || null })), reference)
}

test('overview reads visible routes and latest states together, excluding empty or unbound jobs', t => {
  const store = fixture(t)
  compareOverview(store)
  const group = 'b'.repeat(32)
  const topic = group + '____123456789012345'
  const add = store.db.prepare('INSERT INTO conversations(sender, session_id, created, last_ms) VALUES (?, ?, ?, ?)')
  const history = store.db.prepare('INSERT INTO conversation_history VALUES (?, ?, ?)')
  add.run('user', 'current', 1, 100)
  add.run('hidden', 'not-created', 0, 120)
  add.run('empty', '', 1, 10)
  add.run(conversationKey(5, topic), 'topic', 1, 90)
  history.run(routeKey(2, group), 'old-group', 10)
  history.run('previous', 'current', 25)
  history.run('previous-topic', 'topic', 90)
  store.db.exec(`
    INSERT INTO jobs(message_id,event_id,sender,input,state,session_id,issue,received_ms) VALUES
      ('1','1','user','','sent','current',NULL,400),
      ('2','2','user','','review','current','send_unconfirmed',3),
      ('3','3','user','','review','','not_visible',1),
      ('4','4','user','','review',NULL,'not_visible',1),
      ('5','5','user','','review','not-created','not_visible',1),
      ('6','6','user','','ignored','old-group','',1)
  `)
  compareOverview(store)
  const rows = store.overviewSessionRoutes()
  assert.deepEqual(rows.map(row => row.id), ['current', 'topic', 'old-group', ''])
  assert.equal(rows[0].issue, 'send_unconfirmed')
  assert.equal(rows[1].state, null)
  assert.equal(rows[3].state, null)
})

test('overview top 200 matches previous ordering across ties, rotation, and deep history', t => {
  const store = fixture(t)
  store.db.exec(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 240)
    INSERT INTO conversations(sender, session_id, created, last_ms) SELECT 'u'||i, 'session-'||i, 1, 1 FROM n;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 240)
    INSERT INTO conversation_history SELECT 'u'||i, 'old-'||i, 1 FROM n;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 3000)
    INSERT INTO jobs(message_id,event_id,sender,input,state,session_id)
    SELECT i,i,'user','',CASE WHEN i%3=0 THEN 'sent' ELSE 'review' END,'session-'||(1+i%240) FROM n
  `)
  compareOverview(store)
  assert.equal(store.overviewSessionRoutes().length, 200)
  store.db.exec('UPDATE conversations SET last_ms = rowid % 5; UPDATE conversation_history SET last_ms = rowid % 7')
  compareOverview(store)
  store.session('u9', 0, 55, true)
  compareOverview(store)
})

test('single navigation lookup matches the existing Map for misses, cross-type names, renames and batches', t => {
  const store = fixture(t)
  const check = () => {
    const map = store.navigationNamesMap()
    for (const type of [1, 2, 5]) {
      for (const address of ['g', 'g:part', 'other']) {
        assert.equal(store.navigationName(type, address), map.get(type + ':' + address))
      }
    }
  }
  check()
  store.rememberNavigationNames([[1, 'g', 'DM'], [2, 'g', 'Group'], [5, 'g:part', 'Topic']])
  check()
  store.rememberNavigationNames([[2, 'g', 'Renamed'], [1, 'g', '']], true)
  check()
  store.batch.flush()
  check()
  assert.equal(store.navigationName(2, 'g'), 'Renamed')
  assert.deepEqual(store.navigationNamesMap(), new Map([['1:g', 'DM'], ['2:g', 'Renamed'], ['5:g:part', 'Topic']]))
  store.stmts.clear()
  assert.equal(store.navigationNamesMap().get('5:g:part'), 'Topic')
  assert.equal(store.navigationChannelSummaries().length, 3)
})

test('overview preserves per-bot and global limits, stable cross-account ties and independent results', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'octo-overview-'))
  const credentials = new Map()
  const supervisor = new BotSupervisor({
    ctx: { get: () => undefined }, dataDir, disableRealtime: true,
    credentials: {
      set: async (k, v) => { credentials.set(k, v) },
      resolve: async k => credentials.get(k),
      unset: async k => { credentials.delete(k) },
    },
    fetchImpl: async (_url, init) => Response.json({
      bot_uid: 'bot_' + JSON.parse(init.body).bot_token.at(-1), space_id: 'space', owner_uid: 'user',
    }),
    createDshHost: () => ({}),
  })
  t.after(async () => {
    await supervisor.stop()
    rmSync(dataDir, { recursive: true, force: true })
  })
  for (let i = 0; i < 3; i++) {
    await supervisor.createAccount({
      revision: supervisor.overview().accountRevision,
      account: { label: 'A' + i, token: 'bf_local_fixture_' + i, cwd: dataDir },
    })
  }
  await supervisor.start()
  const expected = []
  for (const { account } of supervisor.registry.listEntries()) {
    const store = supervisor.getRuntime(account.id).store
    store.db.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 230)
      INSERT INTO conversations(sender, session_id, created, last_ms) SELECT 'u'||i, 'session-'||i, 1, 7 FROM n
    `)
    const routes = store.sessionRoutes().slice(0, 200)
    store.rememberNavigationNames([[1, routes[0].route, account.label]])
    expected.push(...routes.map(row => [account.id, row.id, row === routes[0] ? account.label : undefined]))
  }
  const result = supervisor.overview().conversations
  assert.equal(result.length, 500)
  assert.deepEqual(result.map(row => [row.accountId, row.id, row.name]), expected.slice(0, 500))
})
