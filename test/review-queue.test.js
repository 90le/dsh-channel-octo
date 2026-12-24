import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  archiveReviewJob,
  backupSqliteAtomic,
  checkUpgradeIdle,
  dismissReviewJob,
  exportRedactedConfig,
  importRedactedConfig,
  listReviewJobs,
  redactSecrets,
  requeueReviewJob,
} from '../src/review-queue.js'

function createJobsDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE jobs (
      seq INTEGER PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, event_id TEXT NOT NULL,
      sender TEXT NOT NULL, input TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
      reply TEXT, result_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
      next_ms INTEGER NOT NULL DEFAULT 0, issue TEXT,
      channel_type INTEGER NOT NULL DEFAULT 1, channel_id TEXT, received_ms INTEGER NOT NULL DEFAULT 0,
      metadata TEXT
    );
    CREATE TABLE pending_card_acks (event_id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE message_event_acks (event_id TEXT PRIMARY KEY NOT NULL, acked INTEGER NOT NULL DEFAULT 0);
  `)
  return db
}

test('redactSecrets strips tokens, API keys, and sensitive object fields', () => {
  const input = {
    message: 'Bearer eyJhbGciOiJIUzI1NiJ9.abcdefg token=bf_1234567890abcdef',
    nested: { apiKey: 'sk-1234567890abcdef', safe: 'hello' },
  }
  const out = redactSecrets(input)
  assert.doesNotMatch(out.message, /eyJhbGciOi/)
  assert.doesNotMatch(out.message, /bf_1234567890/)
  assert.equal(out.nested.apiKey, '[REDACTED]')
  assert.equal(out.nested.safe, 'hello')
})

test('listReviewJobs sanitizes output and marks only explicitly unexecuted jobs as requeue_eligible', () => {
  const db = createJobsDb()
  const insert = db.prepare(`
    INSERT INTO jobs (seq, message_id, event_id, sender, input, state, reply, result_id, attempts, issue, channel_type, channel_id, received_ms)
    VALUES (?, ?, ?, ?, ?, 'review', ?, ?, ?, ?, 2, 'grp_1', 1000)
  `)
  insert.run(1, 'm1', 'e1', 'u1', 'hello bf_secret_token_value', null, null, 0, 'interrupted_queued')
  insert.run(2, 'm2', 'e2', 'u1', 'ambiguous send', 'reply', null, 1, 'interrupted_sending')
  insert.run(3, 'm3', 'e3', 'u1', 'already sent', 'reply', 'res_99', 0, 'interrupted_queued')
  insert.run(4, 'm4', 'e4', 'u1', 'running job', null, null, 0, 'interrupted_running')

  const jobs = listReviewJobs(db)
  assert.equal(jobs.length, 4)
  const bySeq = Object.fromEntries(jobs.map(j => [j.seq, j]))
  assert.equal(bySeq[1].requeue_eligible, true)
  assert.doesNotMatch(bySeq[1].preview, /bf_secret_token_value/)
  assert.equal(bySeq[2].requeue_eligible, false)
  assert.equal(bySeq[2].disposition_reason, 'already_attempted')
  assert.equal(bySeq[3].requeue_eligible, false)
  assert.equal(bySeq[3].disposition_reason, 'already_sent')
  assert.equal(bySeq[4].requeue_eligible, false)
  assert.equal(bySeq[4].disposition_reason, 'ambiguous_or_executed_issue')

  // Safe requeue succeeds ONLY for seq 1
  assert.equal(requeueReviewJob(db, 1).ok, true)
  assert.equal(db.prepare('SELECT state FROM jobs WHERE seq=1').get().state, 'queued')

  // Refuses replay of ambiguous/sent jobs
  assert.equal(requeueReviewJob(db, 2).refused, true)
  assert.equal(requeueReviewJob(db, 3).refused, true)
  assert.equal(requeueReviewJob(db, 4).refused, true)
  assert.equal(db.prepare('SELECT state FROM jobs WHERE seq=2').get().state, 'review')

  // Dismiss and archive clear sensitive payload fields
  assert.equal(dismissReviewJob(db, 2, { reason: 'operator_checked' }).ok, true)
  assert.equal(archiveReviewJob(db, 3, { reason: 'already_delivered' }).ok, true)
  const row2 = db.prepare('SELECT state, input, reply FROM jobs WHERE seq=2').get()
  assert.deepEqual({ ...row2 }, { state: 'dismissed', input: '', reply: null })
  const row3 = db.prepare('SELECT state, input, reply FROM jobs WHERE seq=3').get()
  assert.deepEqual({ ...row3 }, { state: 'archived', input: '', reply: null })
  db.close()
})

test('exportRedactedConfig and importRedactedConfig never export or overwrite secrets', () => {
  const exported = exportRedactedConfig({
    botUid: 'bot_1',
    spaceId: 'space_1',
    token: 'bf_live_secret_token',
    nested: { apiKey: 'sk-live-secret-key', model: 'deepseek-chat' },
  })
  assert.equal(exported.redacted, true)
  assert.deepEqual(exported.strippedKeys.sort(), ['nested.apiKey', 'token'])
  assert.equal(exported.config.token, undefined)
  assert.equal(exported.config.nested.apiKey, undefined)
  assert.equal(exported.config.nested.model, 'deepseek-chat')

  const imported = importRedactedConfig(
    { ...exported, config: { ...exported.config, token: 'bf_attacker_token' } },
    { botUid: 'old', token: 'bf_preserve_me' },
  )
  assert.deepEqual(imported.ignoredSecretKeys, ['token'])
  assert.equal(imported.config.token, 'bf_preserve_me')
  assert.equal(imported.config.botUid, 'bot_1')
})

test('checkUpgradeIdle reports active jobs and pending ACKs accurately', () => {
  const db = createJobsDb()
  assert.equal(checkUpgradeIdle(db).idle, true)

  db.prepare("INSERT INTO jobs (seq, message_id, event_id, sender, input, state) VALUES (1, 'm1', 'e1', 'u1', 'hi', 'sending')").run()
  db.prepare("INSERT INTO pending_card_acks (event_id) VALUES ('c1')").run()
  db.prepare("INSERT INTO message_event_acks (event_id, acked) VALUES ('a1', 0)").run()
  const status = checkUpgradeIdle(db)
  assert.equal(status.idle, false)
  assert.deepEqual(status.blockingReasons, ['active_jobs', 'pending_card_acks', 'unacked_event_acks'])
  db.close()
})

test('backupSqliteAtomic creates a verified timestamped backup without modifying source', () => {
  const dir = mkdtempSync(join(tmpdir(), 'octo-backup-'))
  const srcPath = join(dir, 'channel.sqlite')
  const backupDir = join(dir, 'backups')
  try {
    const db = new DatabaseSync(srcPath)
    db.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO sample VALUES (1, \'ok\');')
    db.close()

    const res = backupSqliteAtomic(srcPath, backupDir, {
      prefix: 'channel',
      now: '2026-12-24T08:00:00.000Z',
    })
    assert.equal(res.ok, true)
    assert.equal(res.integrityOk, true)
    assert.ok(res.sizeBytes > 0)
    assert.equal(existsSync(res.backupPath), true)

    const verify = new DatabaseSync(res.backupPath, { readOnly: true })
    assert.equal(verify.prepare('SELECT val FROM sample WHERE id=1').get().val, 'ok')
    verify.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
