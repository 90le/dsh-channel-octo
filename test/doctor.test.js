import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { OFFICIAL_OCTO_API } from '../src/config.js'
import { runDoctor } from '../src/doctor.js'

function createTempDb(dir) {
  const path = join(dir, 'channel.sqlite')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE jobs (
      seq INTEGER PRIMARY KEY, state TEXT NOT NULL
    );
    CREATE TABLE pending_card_acks (event_id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE message_event_acks (event_id TEXT PRIMARY KEY NOT NULL, acked INTEGER NOT NULL DEFAULT 0);
  `)
  return { db, path }
}

test('runDoctor returns green when all checks pass and never mutates sqlite', () => {
  const dir = mkdtempSync(join(tmpdir(), 'octo-doctor-'))
  try {
    const { db, path } = createTempDb(dir)
    db.close()

    const report = runDoctor({
      now: '2026-12-24T00:00:00.000Z',
      config: {
        apiBase: OFFICIAL_OCTO_API,
        botUid: 'bot_123',
        spaceId: 'space_1',
        cwd: dir,
        transport: 'websocket',
        mentionPolicy: 'octo',
      },
      transport: { mode: 'websocket', connected: true, reconnects: 0 },
      cards: { profile: 'compact', wafBlockedCount: 0, degraded: false },
      sqlitePath: path,
      dshModel: { ready: true, provider: 'deepseek', model: 'deepseek-chat' },
    })

    assert.equal(report.readOnly, true)
    assert.equal(report.status, 'green')
    assert.equal(report.summary.green, 7)
    assert.equal(report.summary.yellow, 0)
    assert.equal(report.summary.red, 0)
    assert.equal(report.checks.every(c => c.hint === null), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runDoctor flags yellow/red conditions with remediation hints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'octo-doctor-warn-'))
  try {
    const { db, path } = createTempDb(dir)
    db.prepare('INSERT INTO jobs (seq, state) VALUES (1, ?), (2, ?)').run('review', 'queued')
    db.prepare('INSERT INTO pending_card_acks (event_id) VALUES (?)').run('ev_1')
    db.prepare('INSERT INTO message_event_acks (event_id, acked) VALUES (?, 0)').run('ev_2')
    db.close()

    const report = runDoctor({
      config: {
        apiBase: 'https://custom.example.com/api',
        botUid: 'bad uid!',
        spaceId: '',
        cwd: join(dir, 'missing-dir'),
        transport: 'events',
        mentionPolicy: 'octo',
      },
      transport: { mode: 'events', connected: false },
      cards: { profile: 'typing', wafBlockedCount: 3, degraded: true },
      sqlitePath: path,
      dshModel: { ready: false },
    })

    assert.equal(report.status, 'red')
    const byId = Object.fromEntries(report.checks.map(c => [c.id, c]))
    assert.equal(byId.bot_identity.status, 'red')
    assert.equal(byId.transport.status, 'red')
    assert.equal(byId.card_waf_health.status, 'red')
    assert.equal(byId.media_origins.status, 'yellow')
    assert.equal(byId.sqlite_queue.status, 'yellow')
    assert.match(byId.sqlite_queue.detail, /review=1/)
    assert.match(byId.sqlite_queue.detail, /pendingCardAcks=1/)
    assert.match(byId.sqlite_queue.detail, /unackedEventAcks=1/)
    assert.equal(byId.workspace.status, 'red')
    assert.equal(byId.dsh_model.status, 'red')
    assert.ok(byId.card_waf_health.hint)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
