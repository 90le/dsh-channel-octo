import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'

const legacy = `CREATE INDEX IF NOT EXISTS jobs_by_route
  ON jobs(channel_type, COALESCE(channel_id, sender), seq)
  WHERE state IN ('queued', 'ready', 'running', 'sending')`
const indexes = db => db.prepare("PRAGMA index_list('jobs')").all().map(x => x.name).sort()

test('obsolete active-route index upgrade is idempotent, reversible and preserves the queue and backup', t => {
  const folder = mkdtempSync(join(tmpdir(), 'octo-index-'))
  const path = join(folder, 'runtime.sqlite')
  const open = () => new RuntimeDb(path, 'test')
  let store = open()
  t.after(() => { store.close(); rmSync(folder, { recursive: true, force: true }) })
  store.db.exec(legacy)
  for (const i of [3, 1, 2]) store.addJob(String(i), { messageId: String(i), messageSeq: i, sender: 'user_1', text: 'hi' })
  const previous = indexes(store.db)
  const backup = store.backupAtomic(folder)
  store.close()
  assert.throws(() => new RuntimeDb(path, 'other'), /state_bound_to_another_bot/)
  for (let i = 0; i < 2; i++) {
    store = open()
    assert.deepEqual(indexes(store.db), previous.filter(x => x !== 'jobs_by_route'))
    assert.equal(store.nextDueJob(Date.now()).message_id, '1')
    assert.equal(store.hasPendingJobs(), true)
    assert.equal(store.checkUpgradeIdle().activeJobs, 3)
    store.close()
  }
  for (const file of [path, backup.backupPath]) {
    store = new RuntimeDb(file, 'test')
    store.db.exec(legacy)
    assert.deepEqual(indexes(store.db), previous)
    assert.equal(store.nextDueJob(Date.now()).message_id, '1')
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    store.close()
  }
})

test('a caller-created index of a different shape must not be dropped', t => {
  const folder = mkdtempSync(join(tmpdir(), 'octo-index-'))
  const path = join(folder, 'runtime.sqlite')
  let store = new RuntimeDb(path, 'test')
  t.after(() => { store.close(); rmSync(folder, { recursive: true, force: true }) })
  store.db.exec('DROP INDEX IF EXISTS jobs_by_route; CREATE INDEX jobs_by_route ON jobs(received_ms)')
  store.close()
  store = new RuntimeDb(path, 'test')
  assert.equal(store.db.prepare("PRAGMA index_info('jobs_by_route')").get().name, 'received_ms')
})
