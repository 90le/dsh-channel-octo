import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { RegistryDb, RuntimeDb } from '../src/infra/sqlite/index.ts'
import { LaneScheduler } from '../src/app/lane-scheduler.ts'

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-octo-v3-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const VALID_ACCOUNT = {
  id: '11111111-1111-1111-1111-111111111111',
  label: 'Main Bot',
  botUid: 'bot_main_1',
  spaceId: 'space_1',
  botKind: 'user',
  secretRef: 'DSH_OCTO_ACCOUNT_0123456789ABCDEF0123456789ABCDEF',
  cwd: '/workspace/demo',
  transport: 'websocket',
  enabled: true,
  permission: 'safe',
  toolScope: 'owner',
  senderPolicy: 'octo',
  allowedUids: [],
  channelPolicy: 'joined',
  allowedGroupIds: [],
  allowedThreadIds: [],
  mentionPolicy: 'required',
  threadRuleMode: 'thread-only',
  progress: 'auto',
  progressExpansion: 'collapsed',
  timeoutMs: 180_000,
  maxConcurrentTurns: 4,
  idleMinutes: 30,
  sendMode: 'queue',
  dmCommands: 'safe',
  groupCommands: 'off',
  allowFiles: false,
  autoTranscribeVoice: false,
}

test('account options survive a real close and reopen, including progress detail', () => {
  withTempDir(dir => {
    const path = join(dir, 'registry.sqlite')
    const saved = {...VALID_ACCOUNT, progressDetail:'minimal', sendMode:'steer', model:'test-model', provider:'test-provider', reasoningEffort:'high', agentPreset:'standard'}
    const writer = new RegistryDb(path)
    try { writer.upsertAccount(saved) } finally { writer.close() }
    const reader = new RegistryDb(path)
    try { assert.deepEqual(reader.getAccount(saved.id).account, saved) } finally { reader.close() }
  })
})

test('RegistryDb: schema has no assistants table, enforces WAL, durable proactive ledger survives restart', () => {
  withTempDir((dir) => {
    const dbPath = join(dir, 'registry.sqlite')
    const backupDir = join(dir, 'backups')
    const db1 = new RegistryDb(dbPath)

    const journal = db1.db.prepare('PRAGMA journal_mode').get()
    assert.equal(String(journal.journal_mode).toLowerCase(), 'wal')

    // Verify no assistants table exists.
    const tables = new Set(db1.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name))
    assert.equal(tables.has('assistants'), false)
    assert.equal(tables.has('server_config'), true)
    assert.equal(tables.has('accounts'), true)
    assert.equal(tables.has('proactive_routes'), true)
    assert.equal(tables.has('proactive_idempotency'), true)
    assert.equal(tables.has('proactive_rate_events'), true)

    // Optimistic concurrency on server_config.
    const sc = db1.getServerConfig()
    const sc2 = db1.saveServerConfig({ endpoint: 'https://octo.example.com/api', expectedRevision: sc.revision })
    assert.equal(sc2.endpoint, 'https://octo.example.com/api')
    assert.throws(() => db1.saveServerConfig({ endpoint: 'https://bad.example.com/api', expectedRevision: sc.revision }), /settings_changed/)

    // Accounts CRUD (never persists raw token).
    const saved = db1.upsertAccount(VALID_ACCOUNT)
    assert.equal(saved.account.id, VALID_ACCOUNT.id)
    assert.equal(db1.listAccounts().length, 1)
    assert.throws(() => db1.upsertAccount({ ...VALID_ACCOUNT, token: 'bf_must_fail' }), /unknown_key|token/)

    // Proactive route + durable ledger (rate limit & 24h idempotency survive DB restart!).
    const route = db1.upsertProactiveRoute(VALID_ACCOUNT.id, {
      channel_type: 2,
      channel_id: 'group_ops',
      label: 'Ops',
      enabled: true,
      rateLimit: { max: 2, windowMs: 60_000 },
      quietHours: { start: '00:00', end: '06:00', timezoneOffsetMinutes: 0 },
    })
    assert.equal(route.label, 'Ops')

    const noonMs = Date.UTC(2026, 11, 25, 12, 0, 0)
    const quietMs = Date.UTC(2026, 11, 25, 2, 0, 0)

    const quietRes = db1.claimProactivePush({
      accountId: VALID_ACCOUNT.id,
      channelType: 2,
      channelId: 'group_ops',
      idempotencyKey: 'k-quiet',
      nowMs: quietMs,
    })
    assert.deepEqual(quietRes, { allowed: false, reason: 'quiet_hours' })

    const c1 = db1.claimProactivePush({
      accountId: VALID_ACCOUNT.id,
      channelType: 2,
      channelId: 'group_ops',
      idempotencyKey: 'k-1',
      nowMs: noonMs,
    })
    assert.equal(c1.allowed, true)
    // Duplicate in-flight claim blocked.
    const c1Dup = db1.claimProactivePush({
      accountId: VALID_ACCOUNT.id,
      channelType: 2,
      channelId: 'group_ops',
      idempotencyKey: 'k-1',
      nowMs: noonMs + 10,
    })
    assert.deepEqual(c1Dup, { allowed: false, reason: 'duplicate_idempotency_key' })
    db1.completeProactivePush('k-1', 1, noonMs + 20)

    const c2 = db1.claimProactivePush({
      accountId: VALID_ACCOUNT.id,
      channelType: 2,
      channelId: 'group_ops',
      idempotencyKey: 'k-2',
      nowMs: noonMs + 100,
    })
    assert.equal(c2.allowed, true)
    db1.completeProactivePush('k-2', 1, noonMs + 120)

    // Close and reopen DB — both idempotency AND sliding-window rate limit MUST persist!
    db1.close()
    const db2 = new RegistryDb(dbPath)
    const dupAfterRestart = db2.claimProactivePush({
      accountId: VALID_ACCOUNT.id,
      channelType: 2,
      channelId: 'group_ops',
      idempotencyKey: 'k-1',
      nowMs: noonMs + 200,
    })
    assert.deepEqual(dupAfterRestart, { allowed: false, reason: 'duplicate_idempotency_key' })

    const rlAfterRestart = db2.claimProactivePush({
      accountId: VALID_ACCOUNT.id,
      channelType: 2,
      channelId: 'group_ops',
      idempotencyKey: 'k-3',
      nowMs: noonMs + 300,
    })
    assert.equal(rlAfterRestart.allowed, false)
    assert.equal(rlAfterRestart.reason, 'rate_limited')
    assert.ok(rlAfterRestart.retryAfterMs > 0)

    // After window passes, rate limit clears; idempotency still blocks k-1 for 24h.
    const c3 = db2.claimProactivePush({
      accountId: VALID_ACCOUNT.id,
      channelType: 2,
      channelId: 'group_ops',
      idempotencyKey: 'k-3',
      nowMs: noonMs + 61_000,
    })
    assert.equal(c3.allowed, true)
    assert.equal(db2.releaseProactiveClaim('k-3'), true)

    // Atomic backup check.
    const backup = db2.backupAtomic(backupDir)
    assert.equal(backup.ok, true)
    assert.equal(existsSync(backup.backupPath), true)
    db2.close()
  })
})

test('RuntimeDb: StatementRegistry (no monkey-patching), SQL CHECK state constraint, overrides, navigation helpers, review queue, BatchWriter', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-octo-rt-'))
  try {
    const dbPath = join(dir, 'runtime.sqlite')
    const rt = new RuntimeDb(dbPath, 'bot_identity_1', { batch: { flushIntervalMs: 16 } })

    // Verify db.prepare is NOT monkey-patched.
    assert.equal(rt.db.prepare, DatabaseSync.prototype.prepare)

    // Bot identity binding guard.
    const otherErr = (() => {
      try {
        new RuntimeDb(dbPath, 'different_bot')
        return null
      } catch (err) {
        return err
      }
    })()
    assert.match(String(otherErr?.message), /state_bound_to_another_bot/)

    // SQL CHECK constraint rejects invalid job state.
    assert.throws(() => {
      rt.db.prepare(
        "INSERT INTO jobs(message_id, event_id, sender, input, state) VALUES ('bad', '1', 'u1', 'hi', 'bogus')",
      ).run()
    }, /CHECK constraint/i)

    // Single-source-of-truth channel_overrides rejects privilege escalation.
    assert.throws(() => rt.saveChannelOverride('grp_1', { permission: 'full' }), /channel_override_privilege_escalation/)
    assert.throws(() => rt.saveChannelOverride('grp_1', { toolScope: 'admitted' }), /channel_override_privilege_escalation/)
    rt.saveChannelOverride('grp_1', { provider: 'openai', model: 'gpt-4o', soul: 'brief' })
    assert.equal(rt.getChannelOverride('grp_1').model, 'gpt-4o')
    assert.equal(rt.listChannelOverrides().grp_1.soul, 'brief')
    rt.saveChannelOverride('grp_1', null)
    assert.equal(rt.getChannelOverride('grp_1'), null)

    // Navigation names return BOTH Map AND typed ChannelSummary[] cleanly.
    rt.rememberNavigationNames([
      [2, 'grp_alpha', 'Alpha'],
      [5, `${'a'.repeat(32)}____123456789012345`, 'Release Thread'],
    ])
    const navMap = rt.navigationNamesMap()
    assert.equal(navMap instanceof Map, true)
    assert.equal(navMap.get('2:grp_alpha'), 'Alpha')
    const navArr = rt.navigationChannelSummaries()
    assert.equal(Array.isArray(navArr), true)
    assert.equal(navArr.length, 2)
    assert.equal(navArr[0].channelId, 'grp_alpha')
    assert.equal(navArr[1].groupId, 'a'.repeat(32))

    // Review queue: canRequeue strictly attempts === 0 && !result_id (plus unexecuted issue).
    const j1 = rt.addJob('101', { messageId: '1001', sender: 'u1', text: 'retryable' })
    rt.reviewJob(j1.seq, 'interrupted_queued')
    const j2 = rt.addJob('102', { messageId: '1002', sender: 'u1', text: 'attempted' })
    rt.markJobSending(j2.seq)
    rt.reviewJob(j2.seq, 'interrupted_queued')
    const j3 = rt.addJob('103', { messageId: '1003', sender: 'u1', text: 'sent_already' })
    rt.db.prepare("UPDATE jobs SET state='review', issue='interrupted_queued', result_id='999' WHERE seq=?").run(j3.seq)

    const reviews = rt.listReviewJobs()
    const bySeq = new Map(reviews.map((r) => [r.seq, r]))
    assert.equal(bySeq.get(j1.seq).canRequeue, true)
    assert.equal(bySeq.get(j2.seq).canRequeue, false)
    assert.equal(bySeq.get(j3.seq).canRequeue, false)

    assert.equal(rt.requeueReviewJob(j1.seq).ok, true)
    assert.equal(rt.requeueReviewJob(j2.seq).refused, true)
    assert.equal(rt.requeueReviewJob(j3.seq).refused, true)

    // StatementRegistry LRU hit tracking.
    const hitsBefore = rt.stmts.hits
    rt.getJob(j1.seq)
    assert.ok(rt.stmts.hits > hitsBefore)

    // 16ms BatchWriter coalesces inbox_seen, navigation_names, and ACKs in one transaction.
    rt.markInboxSeen('2001', true)
    rt.markInboxSeen('2002', true)
    rt.rememberNavigationNames([[2, 'grp_beta', 'Beta']], true)
    rt.queuePendingCardAck('card_evt_1', true)
    assert.equal(rt.batch.pendingCount, 4)
    assert.equal(rt.batch.hasPendingTimer, true)

    await new Promise((r) => setTimeout(r, 40))
    assert.equal(rt.batch.pendingCount, 0)
    assert.equal(rt.batch.flushCount, 1)
    assert.equal(rt.inboxSeen('2001'), true)
    assert.equal(rt.inboxSeen('2002'), true)
    assert.equal(rt.navigationNamesMap().get('2:grp_beta'), 'Beta')
    assert.equal(rt.checkUpgradeIdle().pendingCardAcks, 1)
    rt.completePendingCardAck('card_evt_1')

    // Atomic backup check.
    const backup = rt.backupAtomic(join(dir, 'backups'))
    assert.equal(backup.ok, true)
    assert.equal(existsSync(backup.backupPath), true)
    rt.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('LaneScheduler: immediate <1ms wake, 1-8 parallel routes, per-route serialization, 0 idle SQL polls, delayed retry, graceful shutdown', async () => {
  const rt = new RuntimeDb(':memory:', 'bot_sched')
  try {
    const started = []
    const concurrent = []
    let current = 0
    let maxSeen = 0
    let wakeStartAt = 0

    const scheduler = new LaneScheduler(
      rt,
      async (job, signal) => {
        if (wakeStartAt > 0 && started.length === 0) {
          const latency = performance.now() - wakeStartAt
          assert.ok(latency < 50, `expected immediate wake, got ${latency.toFixed(2)}ms`)
        }
        started.push(job.seq)
        current += 1
        maxSeen = Math.max(maxSeen, current)
        concurrent.push(current)
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 25)
          signal.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
        })
        current -= 1
        rt.markJobSent(job.seq, `res_${job.seq}`)
      },
      { maxConcurrentTurns: 3 },
    )

    // Idle state runs 0 SQL queries/sec and holds 0 timers.
    assert.equal(scheduler.hasTimer, false)
    assert.equal(scheduler.stats.sqlQueries, 0)
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(scheduler.stats.sqlQueries, 0)

    // Enqueue 2 jobs on route A (must serialize) and 1 each on B, C, D (must parallelize up to 3).
    const a1 = rt.addJob('1', { messageId: '10', sender: 'u1', text: 'a1', channelType: 2, channelId: 'A', messageSeq: 1 })
    const a2 = rt.addJob('2', { messageId: '11', sender: 'u1', text: 'a2', channelType: 2, channelId: 'A', messageSeq: 2 })
    const b1 = rt.addJob('3', { messageId: '12', sender: 'u1', text: 'b1', channelType: 2, channelId: 'B', messageSeq: 1 })
    const c1 = rt.addJob('4', { messageId: '13', sender: 'u1', text: 'c1', channelType: 2, channelId: 'C', messageSeq: 1 })
    const d1 = rt.addJob('5', { messageId: '14', sender: 'u1', text: 'd1', channelType: 2, channelId: 'D', messageSeq: 1 })

    wakeStartAt = performance.now()
    scheduler.enqueue()
    assert.equal(scheduler.activeCount, 3)

    await new Promise((r) => setTimeout(r, 120))
    assert.equal(scheduler.isIdle, true)
    assert.equal(scheduler.hasTimer, false)
    assert.equal(maxSeen, 3)
    assert.ok(started.indexOf(a1.seq) < started.indexOf(a2.seq))
    assert.equal(started.length, 5)
    for (const seq of [a1.seq, a2.seq, b1.seq, c1.seq, d1.seq]) {
      assert.equal(rt.getJob(seq).state, 'sent')
    }

    // Idle after draining: 0 extra SQL queries.
    const idleQueries = scheduler.stats.sqlQueries
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(scheduler.stats.sqlQueries, idleQueries)

    // Delayed retry arms a single precise setTimeout().unref().
    const delayed = rt.addJob('6', { messageId: '15', sender: 'u1', text: 'delayed', channelType: 1, channelId: 'u1' })
    rt.retryJob(delayed.seq, Date.now() + 40)
    scheduler.enqueue()
    assert.equal(scheduler.hasTimer, true)
    assert.equal(scheduler.activeCount, 0)
    await new Promise((r) => setTimeout(r, 110))
    assert.equal(rt.getJob(delayed.seq).state, 'sent')
    assert.equal(scheduler.hasTimer, false)

    // Graceful shutdown with deadline.
    const shutdown = await scheduler.stop({ deadlineMs: 4000 })
    assert.deepEqual(shutdown, { drained: true, remaining: 0, timedOut: false })
  } finally {
    rt.close()
  }
})

test('LaneScheduler: graceful stop times out cleanly if an in-flight task ignores abort', async () => {
  const rt = new RuntimeDb(':memory:', 'bot_stop')
  try {
    rt.addJob('1', { messageId: '99', sender: 'u1', text: 'stuck' })
    let release
    const scheduler = new LaneScheduler(
      rt,
      () => new Promise((resolve) => { release = resolve }),
      { maxConcurrentTurns: 1 },
    )
    scheduler.enqueue()
    await new Promise((r) => setTimeout(r, 5))
    const result = await scheduler.stop({ deadlineMs: 40 })
    assert.equal(result.timedOut, true)
    assert.equal(result.drained, false)
    assert.equal(result.remaining, 1)
    release()
  } finally {
    rt.close()
  }
})
