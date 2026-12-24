import { listReviewJobs, dismissReviewJob, archiveReviewJob, requeueReviewJob } from '../review-queue.js'

export const jobMethods = {
  add(eventId, m) {
    return this.db.prepare(`
      INSERT INTO jobs (message_id,event_id,sender,input,channel_type,channel_id,ambient,metadata,message_seq,route_order,received_ms) VALUES (?,?,?,?,?,?,?,?,?,?,unixepoch()*1000)
      ON CONFLICT(message_id) DO NOTHING
    `).run(m.messageId, eventId, m.sender, m.text, m.channelType ?? 1, m.channelId ?? m.sender, m.ambient ? 1 : 0,
      m.attachment || m.attachments || m.parts || m.quoteId || m.command || m.commandArg !== undefined || m.cardAction || m.deferredForm || m.directoryRecovery ? JSON.stringify({
        attachment: m.attachment, attachments: m.attachments, parts: m.parts, quoteId: m.quoteId, command: m.command,
        ...(m.commandArg !== undefined && { commandArg: m.commandArg }),
        cardAction: m.cardAction,
        deferredForm: m.deferredForm, directoryRecovery: m.directoryRecovery,
      }) : null, m.messageSeq ?? null, m.messageSeq ??
        (this.db.prepare('SELECT MAX(message_seq) AS n FROM jobs WHERE channel_type=? AND COALESCE(channel_id,sender)=?')
          .get(m.channelType ?? 1, m.channelId ?? m.sender).n ?? 0) + 0.5)
  },

  steerCandidate(job) {
    return this.db.prepare(`SELECT * FROM jobs WHERE state='queued'
      AND channel_type=? AND COALESCE(channel_id,sender)=? AND sender=?
      AND (route_order>? OR route_order=? AND seq>?) ORDER BY route_order,seq LIMIT 1`)
      .get(job.channel_type, job.channel_id ?? job.sender, job.sender, job.route_order, job.route_order, job.seq)
  },

  followupHead(job) {
    return this.db.prepare(`SELECT * FROM jobs WHERE state IN ('queued','ready')
      AND channel_type=? AND COALESCE(channel_id,sender)=?
      AND (route_order>? OR route_order=? AND seq>?) ORDER BY route_order,seq LIMIT 1`)
      .get(job.channel_type, job.channel_id ?? job.sender, job.route_order, job.route_order, job.seq)
  },

  next(now, busy = []) {
    // Keep per-conversation reply order when an earlier send was rate-limited.
    return this.db.prepare(`
      SELECT j.* FROM jobs j WHERE j.state IN ('queued','ready') AND j.next_ms <= ?
        AND NOT EXISTS (SELECT 1 FROM json_each(?) lane WHERE json_extract(lane.value,'$[0]')=j.channel_type
          AND json_extract(lane.value,'$[1]')=COALESCE(j.channel_id,j.sender))
        AND NOT EXISTS (SELECT 1 FROM inbox_routes r WHERE r.channel_type=j.channel_type
          AND r.channel_id=COALESCE(j.channel_id,j.sender) AND r.blocked=1)
        AND NOT EXISTS (
          SELECT 1 FROM jobs prior WHERE prior.channel_type=j.channel_type
            AND COALESCE(prior.channel_id, prior.sender)=COALESCE(j.channel_id, j.sender)
            AND (prior.route_order<j.route_order OR prior.route_order=j.route_order AND prior.seq<j.seq)
            AND prior.state IN ('queued','ready','running','sending')
        )
      ORDER BY j.seq LIMIT 1
    `).get(now, JSON.stringify(busy))
  },

  hasPending() {
    return !!this.db.prepare("SELECT 1 FROM jobs WHERE state IN ('queued','running','ready','sending') LIMIT 1").get()
      || !!this.db.prepare('SELECT 1 FROM inbox_staged LIMIT 1').get()
  },

  running(seq, sessionId = null) {
    this.db.prepare("UPDATE jobs SET state='running', session_id=COALESCE(?,session_id) WHERE seq=?").run(sessionId, seq)
  },

  ready(seq, reply, metadata) {
    this.db.prepare("UPDATE jobs SET state='ready', reply=?, metadata=? WHERE seq=?")
      .run(reply, metadata ? JSON.stringify(metadata) : null, seq)
  },

  sending(seq) { this.db.prepare("UPDATE jobs SET state='sending', attempts=attempts+1 WHERE seq=?").run(seq) },

  sent(seq, id, merged = []) {
    const write = this.db.prepare("UPDATE jobs SET state='sent', result_id=?, input='', reply=NULL, metadata=NULL WHERE seq=?")
    if (!merged.length) { write.run(id, seq); return }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const item of [seq, ...merged]) write.run(id, item)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  },

  recordDelivery(seq, id) { this.db.prepare('UPDATE jobs SET result_id=? WHERE seq=?').run(id, seq) },
  retry(seq, at) { this.db.prepare("UPDATE jobs SET state='ready', next_ms=? WHERE seq=?").run(at, seq) },
  review(seq, issue) { this.db.prepare("UPDATE jobs SET state='review', issue=? WHERE seq=?").run(issue, seq) },

  stopWork(seq, merged = []) {
    const stop = this.db.prepare(`UPDATE jobs SET state='stopped', issue='stopped_by_user', input='', reply=NULL, metadata=NULL
      WHERE seq=? AND state IN ('queued','running','ready','sending')`)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const stopped = stop.run(seq).changes > 0
      if (stopped) for (const item of merged) stop.run(item)
      this.db.exec('COMMIT')
      return stopped
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  discard(seq, issue, state = 'ignored') {
    this.db.prepare("UPDATE jobs SET state=?, issue=?, input='', reply=NULL, metadata=NULL WHERE seq=?").run(state, issue, seq)
  },

  listReviewJobs(options) {
    return listReviewJobs(this.db, options)
  },

  dismissReviewJob(seq, options) {
    return dismissReviewJob(this.db, seq, options)
  },

  archiveReviewJob(seq, options) {
    return archiveReviewJob(this.db, seq, options)
  },

  requeueReviewJob(seq) {
    return requeueReviewJob(this.db, seq)
  },
}
