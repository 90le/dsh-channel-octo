import { isDecimalInt64, isDirectoryGroup } from './schema.js'

export const recoveryMethods = {
  // Enrol only from an actually received message. Old conversation/job rows are
  // not evidence that any preceding history was accepted for execution.
  enrolInbox(m, blocked = false) {
    this.db.prepare(`INSERT INTO inbox_routes(channel_type,channel_id,floor_seq,checkpoint,blocked,checked_ms)
      VALUES (?,?,?,?,?,?) ON CONFLICT(channel_type,channel_id) DO NOTHING`)
      .run(m.channelType, m.channelId, m.messageSeq - 1, m.messageSeq - 1, blocked ? 1 : 0, Date.now())
    this.promoteDirectoryRoute(m, 0)
    return this.inboxRoute(m.channelType, m.channelId)
  },

  // Actual delivery/events establish an accepted upper range independently of
  // directory auto-discovery. Replays of already handled rows do not expand it.
  promoteDirectoryRoute(m, since) {
    if (![2, 5].includes(m.channelType) || !Number.isSafeInteger(m.messageSeq)
      || m.messageSeq < 1 || m.messageSeq > 0xffffffff || this.inboxSeen(m.messageId)) return false
    return this.db.prepare(`UPDATE inbox_routes SET
      prefix_since_ms=MAX(since_ms,prefix_since_ms,directory_at),prefix_until_seq=?,
      since_ms=CASE WHEN directory_all=1 THEN ? ELSE MIN(since_ms,?) END,
      directory_all=0,checkpoint=MIN(checkpoint,?),blocked=1,retry_ms=0,checked_ms=0
      WHERE channel_type=? AND channel_id=? AND (directory_all=1 OR prefix_until_seq>=?)`)
      .run(m.messageSeq - 1, since, since, m.messageSeq - 1,
        m.channelType, m.channelId, m.messageSeq).changes > 0
  },

  inboxRoute(type, id) {
    return this.db.prepare('SELECT * FROM inbox_routes WHERE channel_type=? AND channel_id=?').get(type, id)
  },

  blockInbox() { this.db.exec('UPDATE inbox_routes SET blocked=1,retry_ms=0') },

  dueInbox(now, interval) {
    return this.db.prepare('SELECT * FROM inbox_routes WHERE retry_ms<=? AND (blocked=1 OR checked_ms<=?) ORDER BY checked_ms LIMIT 100')
      .all(now, now - interval)
  },

  blockInboxRoute(route) {
    this.db.prepare('UPDATE inbox_routes SET blocked=1,checked_ms=? WHERE channel_type=? AND channel_id=?')
      .run(Date.now(), route.channel_type, route.channel_id)
  },

  failInbox(route, now = Date.now()) {
    this.db.prepare('UPDATE inbox_routes SET failed=1,retry_ms=? WHERE channel_type=? AND channel_id=?')
      .run(now + 30_000, route.channel_type, route.channel_id)
  },

  stageInbox(eventId, m, live = false, questionKey = null) {
    if (this.inboxSeen(m.messageId)) return
    this.db.prepare(`INSERT INTO inbox_staged(message_id,channel_type,channel_id,message_seq,event_id,message,live,question_key)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(message_id) DO NOTHING`)
      .run(m.messageId, m.channelType, m.channelId, m.messageSeq, eventId, JSON.stringify(m), live ? 1 : 0, questionKey)
  },

  inboxSeen(id) {
    return !!this.db.prepare('SELECT 1 FROM inbox_seen WHERE message_id=? UNION ALL SELECT 1 FROM jobs WHERE message_id=? LIMIT 1').get(id, id)
  },

  checkpointInbox(route, checkpoint, messages, observed = [], suppressed = []) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const m of messages) {
        this.stageInbox('history:' + m.messageId, m)
        const prior = this.db.prepare('SELECT * FROM inbox_staged WHERE message_id=?').get(m.messageId)
        if (prior) {
          if (prior.channel_type !== m.channelType || prior.channel_id !== m.channelId || prior.message_seq !== m.messageSeq) {
            throw new Error('inbox_message_conflict')
          }
          const old = JSON.parse(prior.message)
          this.db.prepare('UPDATE inbox_staged SET message=?,live=? WHERE message_id=?')
            .run(JSON.stringify(m), prior.live && old.text === m.text && old.command === m.command ? 1 : 0, m.messageId)
        }
      }
      for (const id of suppressed) {
        this.removeStagedInbox(id)
        this.db.prepare(`UPDATE jobs SET state='ignored',issue='inbox_revoked_or_ineligible',input='',metadata=NULL
          WHERE message_id=? AND state='queued'`).run(id)
      }
      const seen = this.db.prepare('INSERT OR IGNORE INTO inbox_seen(message_id) VALUES (?)')
      for (const id of observed) seen.run(id)
      this.db.prepare(`UPDATE inbox_routes SET checkpoint=MAX(checkpoint,?),failed=0,retry_ms=0 WHERE channel_type=? AND channel_id=?`)
        .run(checkpoint, route.channel_type, route.channel_id)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  stagedInbox(route) {
    return this.db.prepare(`SELECT * FROM inbox_staged WHERE channel_type=? AND channel_id=?
      ORDER BY message_seq,message_id LIMIT 250`).all(route.channel_type, route.channel_id)
  },

  removeStagedInbox(id) { this.db.prepare('DELETE FROM inbox_staged WHERE message_id=?').run(id) },

  releaseInbox(route) {
    this.db.prepare(`UPDATE inbox_routes SET blocked=0, failed=0,retry_ms=0,checked_ms=? WHERE channel_type=? AND channel_id=?`)
      .run(Date.now(), route.channel_type, route.channel_id)
  },

  eventRecovery() {
    const row = this.db.prepare('SELECT ready,baseline,bootstrap_cursor,failed,started_at FROM event_recovery WHERE id=1').get()
    return { ready: !!row.ready, baseline: row.baseline, bootstrapCursor: row.bootstrap_cursor,
      failed: !!row.failed, startedAt: row.started_at }
  },

  activateEventRecovery(now = Date.now()) {
    if (!Number.isSafeInteger(now) || now <= 0) return false
    // Opening a disabled/non-WS account must not establish its recovery boundary.
    // The first actual recovery start wins, including across later restarts.
    return this.db.prepare('UPDATE event_recovery SET started_at=? WHERE id=1 AND started_at=0')
      .run(now).changes > 0
  },

  advanceEventBootstrap(id) {
    if (!isDecimalInt64(id)) return false
    // SQLite compares signed int64 values exactly; JS Number would lose precision.
    return this.db.prepare(`UPDATE event_recovery SET bootstrap_cursor=?
      WHERE id=1 AND ready=0 AND CAST(bootstrap_cursor AS INTEGER)<CAST(? AS INTEGER)`).run(id, id).changes > 0
  },

  finishEventBootstrap() {
    // Publishing the baseline and marking it ready must be one atomic write.
    this.db.exec('UPDATE event_recovery SET ready=1,baseline=bootstrap_cursor WHERE id=1 AND ready=0')
  },

  eventRecoveryFailed(failed) {
    this.db.prepare('UPDATE event_recovery SET failed=? WHERE id=1').run(failed ? 1 : 0)
  },

  directoryRecovery() {
    const row = this.db.prepare(`SELECT started_at,ready,completed_at,failed,
      (SELECT COUNT(*) FROM directory_groups WHERE done=0) AS pending_groups
      FROM directory_recovery WHERE id=1`).get()
    return { startedAt: row.started_at, ready: !!row.ready, completedAt: row.completed_at,
      failed: !!row.failed, pendingGroups: row.pending_groups }
  },

  activateDirectoryRecovery(now = Date.now()) {
    if (!Number.isSafeInteger(now) || now <= 0) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const activated = this.db.prepare('UPDATE directory_recovery SET started_at=? WHERE id=1 AND started_at=0')
        .run(now).changes > 0
      // Only routes present at first activation retain their original recovery
      // range. Later WS/event discoveries need the directory prefix below.
      if (activated) this.db.prepare('UPDATE inbox_routes SET directory_at=? WHERE channel_type IN (2,5)').run(now)
      this.db.exec('COMMIT')
      return activated
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  beginDirectoryScan(groupIds, now = Date.now()) {
    if (this.directoryRecovery().pendingGroups) return false
    return this.mergeDirectoryScan(groupIds, now)
  },

  directoryListedAt() {
    // Scheduling metadata stays out of the public account recovery status.
    return this.db.prepare('SELECT listed_at FROM directory_recovery WHERE id=1').get().listed_at
  },

  mergeDirectoryScan(groupIds, now = Date.now()) {
    // Match the bounded group listing; reject a malformed/partial list before
    // merging any durable scan. Exact IDs are kept, without case rewriting.
    if (!Array.isArray(groupIds) || groupIds.length > 1000 || !Number.isSafeInteger(now) || now <= 0) return false
    const ids = new Set(groupIds)
    if (ids.size !== groupIds.length || [...ids].some(id => !isDirectoryGroup(id))) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const recovery = this.directoryRecovery()
      if (!recovery.startedAt) { this.db.exec('ROLLBACK'); return false }
      this.db.prepare('DELETE FROM directory_groups WHERE group_no NOT IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify(groupIds))
      // Pending pages retain their exact deadline and position. Completed
      // groups restart at page 1, retaining their last turn for fair scheduling.
      const insert = this.db.prepare(`INSERT INTO directory_groups(group_no) VALUES (?)
        ON CONFLICT(group_no) DO UPDATE SET page=1,done=0,failed=0,retry_ms=0 WHERE directory_groups.done=1`)
      for (const id of ids) insert.run(id)
      this.db.prepare(`UPDATE directory_recovery SET ready=?,completed_at=?,listed_at=?,
        failed=EXISTS(SELECT 1 FROM directory_groups WHERE failed=1) WHERE id=1`)
        .run(ids.size ? 0 : 1, ids.size ? 0 : now, now)
      this.db.exec('COMMIT')
      return true
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  nextDirectoryGroup(now = Date.now()) {
    return this.db.prepare('SELECT * FROM directory_groups WHERE done=0 AND retry_ms<=? ORDER BY checked_ms,group_no LIMIT 1').get(now)
  },

  retryDirectoryStep(group, retryAt, now = Date.now()) {
    if (!isDirectoryGroup(group) || !Number.isSafeInteger(now) || now <= 0
      || !Number.isSafeInteger(retryAt) || retryAt <= now) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      // Keep the failed page pending across restarts. Other due groups can run
      // while this one waits; it must not trigger a replacement catalog scan.
      const changed = this.db.prepare(`UPDATE directory_groups SET failed=1,retry_ms=?,checked_ms=?
        WHERE group_no=? AND done=0`).run(retryAt, now, group).changes > 0
      if (changed) this.db.exec('UPDATE directory_recovery SET failed=1 WHERE id=1')
      this.db.exec('COMMIT')
      return changed
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  completeDirectoryStep(group, nextPage = null, failed = false, now = Date.now()) {
    if (!isDirectoryGroup(group) || nextPage !== null && (!Number.isSafeInteger(nextPage) || nextPage <= 0)
      || !Number.isSafeInteger(now) || now <= 0) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const changed = this.db.prepare(`UPDATE directory_groups
        SET page=COALESCE(?,page),done=?,failed=?,retry_ms=0,checked_ms=? WHERE group_no=? AND done=0`)
        .run(nextPage, nextPage === null ? 1 : 0, failed ? 1 : 0, now, group).changes > 0
      if (changed) this.db.exec(`UPDATE directory_recovery SET
        failed=EXISTS(SELECT 1 FROM directory_groups WHERE failed=1) WHERE id=1`)
      if (changed) this.db.prepare(`UPDATE directory_recovery SET ready=1,completed_at=?,
        failed=EXISTS(SELECT 1 FROM directory_groups WHERE failed=1)
        WHERE id=1 AND NOT EXISTS(SELECT 1 FROM directory_groups WHERE done=0)`).run(now)
      this.db.exec('COMMIT')
      return changed
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  directoryRecoveryFailed(failed) {
    this.db.prepare('UPDATE directory_recovery SET failed=? WHERE id=1').run(failed ? 1 : 0)
  },

  seedDirectoryRoute(type, id) {
    if (!(type === 2 ? isDirectoryGroup(id) : type === 5 && typeof id === 'string'
      && id === id.trim() && /^[a-fA-F0-9]{32}____[0-9]{15,20}$/.test(id))) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const startedAt = this.directoryRecovery().startedAt
      if (!startedAt) { this.db.exec('ROLLBACK'); return false }
      let changed = this.db.prepare(`INSERT INTO inbox_routes
        (channel_type,channel_id,floor_seq,checkpoint,blocked,since_ms,directory_at,directory_all)
        VALUES (?,?,0,0,1,?,?,1) ON CONFLICT(channel_type,channel_id) DO NOTHING`)
        .run(type, id, startedAt, startedAt).changes > 0
      if (!changed) {
        // WS/events raced after activation. Bound only the newly added prefix
        // by directory time, retaining since_ms for the original upper range.
        changed = this.db.prepare(`UPDATE inbox_routes SET
          prefix_until_seq=CASE WHEN floor_seq>0 THEN floor_seq ELSE prefix_until_seq END,
          prefix_since_ms=CASE WHEN floor_seq>0 THEN ? ELSE prefix_since_ms END,
          checkpoint=CASE WHEN floor_seq>0 THEN 0 ELSE checkpoint END,
          blocked=CASE WHEN floor_seq>0 THEN 1 ELSE blocked END,
          retry_ms=CASE WHEN floor_seq>0 THEN 0 ELSE retry_ms END,
          checked_ms=CASE WHEN floor_seq>0 THEN 0 ELSE checked_ms END,
          floor_seq=0,directory_at=?
          WHERE channel_type=? AND channel_id=? AND directory_at=0`)
          .run(startedAt, startedAt, type, id).changes > 0
      }
      this.db.exec('COMMIT')
      return changed
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  queueMessageEventAck(eventId, messageId) {
    if (!isDecimalInt64(eventId) || !isDecimalInt64(messageId)) return false
    // Receipt validation and insertion share a statement (and any caller transaction).
    // Keep completed mappings: a duplicate must not reopen an ACK or change its message.
    return this.db.prepare(`INSERT INTO message_event_acks(event_id,message_id)
      SELECT ?,? WHERE EXISTS (
        SELECT 1 FROM jobs WHERE message_id=?
        UNION ALL SELECT 1 FROM inbox_staged WHERE message_id=?
        UNION ALL SELECT 1 FROM inbox_seen WHERE message_id=?
        UNION ALL SELECT 1 FROM inbox_event_discoveries WHERE message_id=?
      ) ON CONFLICT(event_id) DO UPDATE SET message_id=excluded.message_id
        WHERE message_event_acks.message_id=excluded.message_id`)
      .run(eventId, messageId, messageId, messageId, messageId, messageId).changes > 0
  },

  pendingMessageEventAcks(now = Date.now()) {
    return this.db.prepare('SELECT event_id FROM message_event_acks WHERE acked=0 AND retry_ms<=? ORDER BY retry_ms,rowid LIMIT 20')
      .all(now).map(row => row.event_id)
  },

  messageEventAckDue(id, now = Date.now()) {
    if (!isDecimalInt64(id)) return false
    return !!this.db.prepare('SELECT 1 FROM message_event_acks WHERE event_id=? AND (acked=1 OR retry_ms<=?)').get(id, now)
  },

  messageEventAckFailed(id, now = Date.now()) {
    if (!isDecimalInt64(id)) return
    // One failed ACK cannot monopolize the bounded pending batch. Saturate both
    // the exponent and counter: 1s, 2s, 4s, ... up to 60s, even after a restart.
    this.db.prepare(`UPDATE message_event_acks SET
      retry_ms=?+MIN(60000,1000*(1 << MIN(attempt,6))),attempt=MIN(attempt+1,7)
      WHERE event_id=? AND acked=0`).run(now, id)
  },

  messageEventAcked(id) {
    // Only an exact decimal string may complete an existing retry obligation.
    if (!isDecimalInt64(id)) return
    this.db.prepare('UPDATE message_event_acks SET acked=1,attempt=0,retry_ms=0 WHERE event_id=?').run(id)
  },

  pendingInboxDiscoveries(route) {
    // A stage or remote ACK is not proof that current history was observed.
    return this.db.prepare(`SELECT event_id,message_id,message_seq FROM inbox_event_discoveries d
      WHERE channel_type=? AND channel_id=?
        AND NOT EXISTS (SELECT 1 FROM inbox_seen WHERE message_id=d.message_id)
        AND NOT EXISTS (SELECT 1 FROM jobs WHERE message_id=d.message_id)
      ORDER BY message_seq,event_id LIMIT 100`).all(route.channel_type, route.channel_id)
  },

  seedInboxEvent(eventId, m) {
    if (!isDecimalInt64(eventId) || !isDecimalInt64(m?.messageId)
      || !Number.isSafeInteger(m.messageSeq) || m.messageSeq <= 0 || m.messageSeq > 0xffffffff
      || ![1, 2, 5].includes(m.channelType) || typeof m.channelId !== 'string' || !m.channelId) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const startedAt = this.eventRecovery().startedAt
      if (!(startedAt > 0)) { this.db.exec('ROLLBACK'); return false }
      // An event only discovers an unknown route. History must fetch the current
      // body and apply revocations before any message becomes executable.
      let enrolled = this.db.prepare(`INSERT INTO inbox_routes(channel_type,channel_id,floor_seq,checkpoint,blocked,checked_ms,since_ms)
        VALUES (?,?,?,?,1,?,?) ON CONFLICT(channel_type,channel_id) DO NOTHING`)
        .run(m.channelType, m.channelId, m.messageSeq - 1, m.messageSeq - 1, Date.now(), startedAt).changes > 0
      if (!enrolled) enrolled = this.promoteDirectoryRoute(m, startedAt)
      // A smaller sequence may arrive after the first discovery. Only these
      // time-bounded routes can lower their floor; legacy live-route floors stay
      // intact. Existing message receipts suppress already handled rows.
      if (!enrolled && !this.inboxSeen(m.messageId)) enrolled = this.db.prepare(`UPDATE inbox_routes
        SET floor_seq=?,checkpoint=MIN(checkpoint,?),blocked=1,retry_ms=0,checked_ms=0
        WHERE channel_type=? AND channel_id=? AND since_ms>0 AND floor_seq>=?`)
        .run(m.messageSeq - 1, m.messageSeq - 1, m.channelType, m.channelId, m.messageSeq).changes > 0
      const recorded = enrolled && this.db.prepare(`INSERT INTO inbox_event_discoveries
        (event_id,message_id,channel_type,channel_id,message_seq) VALUES (?,?,?,?,?) ON CONFLICT(event_id) DO NOTHING`)
        .run(eventId, m.messageId, m.channelType, m.channelId, m.messageSeq).changes > 0
      if (!recorded || !this.queueMessageEventAck(eventId, m.messageId)) {
        this.db.exec('ROLLBACK')
        return false
      }
      this.db.exec('COMMIT')
      return true
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  retirePending() {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare("UPDATE jobs SET state='review', issue='account_removed', input='', reply=NULL, metadata=NULL WHERE state IN ('queued','ready')").run()
      // A staged/discovered message may already be ACKed. Retain its receipt
      // before retiring it, including for older versions that only consult inbox_seen.
      // Activation boundaries and pending/completed ACK mappings survive. A
      // re-added account needs a fresh directory scan, not abandoned page work.
      this.db.exec(`INSERT OR IGNORE INTO inbox_seen(message_id) SELECT message_id FROM inbox_staged;
        INSERT OR IGNORE INTO inbox_seen(message_id) SELECT message_id FROM inbox_event_discoveries;
        DELETE FROM inbox_staged; DELETE FROM inbox_routes; DELETE FROM directory_groups;
        UPDATE directory_recovery SET ready=0,completed_at=0,failed=0,listed_at=0 WHERE id=1; COMMIT;`)
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },
}
