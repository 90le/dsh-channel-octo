import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { OpsService } from '../src/app/ops-service.ts'
import { RuntimeDb } from '../src/infra/sqlite/index.ts'

function fixture(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'octo-db-stability-'))
  const store = new RuntimeDb(join(dir, 'runtime.sqlite'), 'test', options)
  t.after(() => {
    if (store.db.isOpen) {
      store.db.exec('DROP TRIGGER IF EXISTS fail_batch')
      store.close()
      if (store.db.isOpen) store.db.close()
    }
    rmSync(dir, { recursive: true, force: true })
  })
  return store
}

function failBatch(store, table = 'inbox_seen') {
  store.db.exec(`CREATE TEMP TRIGGER fail_batch BEFORE INSERT ON ${table}
    BEGIN SELECT RAISE(ABORT, 'simulated_batch_failure'); END`)
}

test('batch rollback retains all four queues, last name and successful ACK win on retry', (t) => {
  const store = fixture(t)
  store.db.exec("INSERT INTO message_event_acks(event_id,message_id) VALUES ('101','201'), ('102','202')")
  failBatch(store, 'pending_card_acks')
  store.markInboxSeen('100', true)
  store.rememberNavigationNames([[2, 'group', 'Old']], true)
  store.markMessageEventAcked('101', true)
  store.markMessageEventAckFailed('102', 500, true)
  store.queuePendingCardAck('300', true)
  assert.throws(() => store.batch.flush(), /simulated_batch_failure/)
  assert.equal(store.inboxSeen('100'), false)
  assert.equal(store.navigationNamesMap().size, 0)
  assert.equal(store.db.prepare('SELECT SUM(acked+attempt) n FROM message_event_acks').get().n, 0)
  assert.equal(store.batch.flushCount, 0)
  assert.equal(store.batch.pendingCount, 5)

  store.db.exec('DROP TRIGGER fail_batch')
  store.markMessageEventAckFailed('101', 800, true)
  store.rememberNavigationNames([[2, 'group', 'New']], true)
  assert.deepEqual(store.batch.flush(), { inboxSeen: 1, navigationNames: 1, eventAcks: 2, cardAcks: 1 })
  assert.equal(store.inboxSeen('100'), true)
  assert.equal(store.navigationNamesMap().get('2:group'), 'New')
  assert.deepEqual(store.db.prepare('SELECT acked, attempt, retry_ms FROM message_event_acks ORDER BY event_id')
    .all().map((r) => [r.acked, r.attempt, r.retry_ms]), [[1, 0, 0], [0, 1, 1500]])
  assert.equal(store.db.prepare('SELECT event_id FROM pending_card_acks').get().event_id, '300')
  assert.equal(store.batch.pendingCount, 0)
  assert.equal(store.batch.hasPendingTimer, false)
})

test('failed automatic flush backs off, resumes without a new write, then goes fully idle', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const errors = []
  const store = fixture(t, { batch: { flushIntervalMs: 16, onError: (err) => errors.push(err) } })
  failBatch(store)
  store.markInboxSeen('103', true)
  t.mock.timers.tick(16)
  assert.equal(errors.length, 1)
  assert.equal(store.batch.hasPendingTimer, true)
  t.mock.timers.tick(16)
  assert.equal(errors.length, 1)
  store.db.exec('DROP TRIGGER fail_batch')
  t.mock.timers.tick(1000)
  assert.equal(store.inboxSeen('103'), true)
  assert.equal(store.batch.hasPendingTimer, false)
  assert.equal(store.batch.flushCount, 1)
  t.mock.timers.tick(60_000)
  assert.equal(store.batch.flushCount, 1)
})

test('failed close is retryable, cancels its timer and persists the original pending batch', (t) => {
  const store = fixture(t)
  failBatch(store)
  store.markInboxSeen('104', true)
  assert.throws(() => store.close(), /simulated_batch_failure/)
  assert.equal(store.batch.hasPendingTimer, false)
  store.db.exec('DROP TRIGGER fail_batch')
  store.close()
  assert.equal(store.db.isOpen, false)
  const reopened = new DatabaseSync(store.dbPath, { readOnly: true })
  try {
    assert.equal(reopened.prepare("SELECT COUNT(*) n FROM inbox_seen WHERE message_id='104'").get().n, 1)
  } finally {
    reopened.close()
  }
})

test('locked BEGIN IMMEDIATE preserves the pending batch for the next backup', (t) => {
  const store = fixture(t)
  const dest = join(dirname(store.dbPath), 'backups')
  store.db.exec('PRAGMA busy_timeout=0')
  const writer = new DatabaseSync(store.dbPath)
  try {
    writer.exec('BEGIN IMMEDIATE')
    store.markInboxSeen('110', true)
    assert.throws(() => store.backupAtomic(dest), /locked/i)
  } finally {
    writer.close()
  }
  const snapshot = new DatabaseSync(store.backupAtomic(dest).backupPath, { readOnly: true })
  try {
    assert.equal(snapshot.prepare("SELECT COUNT(*) n FROM inbox_seen WHERE message_id='110'").get().n, 1)
  } finally {
    snapshot.close()
  }
})

test('backup of an open WAL includes committed and pending batch data', (t) => {
  const store = fixture(t)
  store.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  store.markInboxSeen('105')
  store.markInboxSeen('106', true)
  assert.ok(statSync(store.dbPath + '-wal').size > 0)
  const result = store.backupAtomic(join(dirname(store.dbPath), 'backups'))
  const snapshot = new DatabaseSync(result.backupPath, { readOnly: true })
  try {
    assert.equal(snapshot.prepare('SELECT COUNT(*) n FROM inbox_seen').get().n, 2)
    assert.equal(snapshot.prepare('PRAGMA quick_check').get().quick_check, 'ok')
  } finally {
    snapshot.close()
  }
})

test('VACUUM failure never publishes a stale main-file copy or replaces a previous backup', (t) => {
  const store = fixture(t)
  const dest = join(dirname(store.dbPath), 'backups')
  store.markInboxSeen('107')
  store.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  store.markInboxSeen('108')
  const previous = store.backupAtomic(dest, { now: 1000 })
  store.markInboxSeen('109')
  assert.ok(statSync(store.dbPath + '-wal').size > 0)
  const exec = DatabaseSync.prototype.exec
  const fault = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql.startsWith('VACUUM INTO')) throw new Error('simulated_vacuum_failure')
    return exec.call(this, sql)
  })
  try {
    assert.throws(() => store.backupAtomic(dest, { now: 1000 }), /simulated_vacuum_failure/)
  } finally {
    fault.mock.restore()
  }
  assert.equal(readdirSync(dest).length, 1)
  const snapshot = new DatabaseSync(previous.backupPath, { readOnly: true })
  try {
    assert.equal(snapshot.prepare('SELECT COUNT(*) n FROM inbox_seen').get().n, 2)
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM inbox_seen').get().n, 3)
  } finally {
    snapshot.close()
  }
})

test('upgrade check reports a failed registry backup without leaking its cause', () => {
  let attempts = 0
  const ops = new OpsService({
    registry: {
      dbPath: 'registry.sqlite',
      listAccounts: () => [],
      backupAtomic: () => {
        attempts++
        throw new Error('private_failure_detail')
      },
    },
    backupDir: tmpdir(),
  })
  assert.equal(ops.upgradeCheck().idle, true)
  assert.equal(attempts, 0)
  assert.throws(() => ops.upgradeCheck({ backup: true }), {
    name: 'AppError',
    code: 'upgrade_check_unavailable',
    status: 503,
    message: 'upgrade_check_unavailable',
  })
  assert.equal(attempts, 1)
})

test('steer reservation is exclusive and a partial send transition rolls back', t => {
  const store = fixture(t)
  const add = (key,sender='u1') => store.addJob(key,{sender,messageId:key,messageSeq:Number(key),text:key}).seq
  const main = add('1')
  const other = add('2','u2')
  const before = add('3')
  const later = add('4')
  assert.equal(store.markJobRunning(main,'session'),true)
  assert.equal(store.reserveSteer(other,main,'session'),false)
  assert.equal(store.reserveSteer(before,main,'wrong'),false)
  assert.equal(store.reserveSteer(later,main,'session'),false)
  assert.equal(store.reserveSteer(before,main,'session'),true)
  assert.equal(store.reserveSteer(before,main,'session'),false)
  assert.equal(store.reserveSteer(later,main,'session'),true)
  store.stopJob(later)
  assert.throws(()=>store.markJobSending(main,[before,later]),/steer_not_sendable/)
  assert.deepEqual([main,before].map(id=>store.getJob(id).attempts),[0,0])
  assert.equal(store.markJobSending(main,[before]),true)
  store.stopRouteJobs(1,'u1')
  store.markJobSent(main,'receipt',[before])
  assert.deepEqual([main,before].map(id=>store.getJob(id).result_id),['receipt','receipt'])
})

test('restart cannot replay a reserved, unconfirmed steer', t => {
  const store = fixture(t)
  const file = store.db.prepare('PRAGMA database_list').get().file
  const first = store.addJob('1',{sender:'u1',messageId:'1',messageSeq:1,text:'first'}).seq
  const second = store.addJob('2',{sender:'u1',messageId:'2',messageSeq:2,text:'second'}).seq
  store.markJobRunning(first,'session')
  assert.equal(store.reserveSteer(second,first,'session'),true)
  store.close()
  const reopened = new RuntimeDb(file,'test')
  try {
    assert.equal(reopened.nextScheduledJob(),null)
    for (const id of [first,second]) {
      assert.equal(reopened.getJob(id).state,'review')
      assert.equal(reopened.requeueReviewJob(id).ok,false)
    }
  } finally { reopened.close() }
})
