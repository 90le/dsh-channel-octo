import { randomUUID } from 'node:crypto'

export const conversationMethods = {
  session(sender, idleMinutes = 0, now = Date.now(), rotate = false) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = this.db.prepare('SELECT session_id,created,last_ms FROM conversations WHERE sender=?').get(sender)
      if (!row || rotate || (idleMinutes > 0 && row.last_ms > 0 && now - row.last_ms >= idleMinutes * 60_000)) {
        const fresh = 'session-' + randomUUID()
        if (row?.created) {
          this.db.prepare('INSERT INTO conversation_history (sender,session_id,last_ms) VALUES (?,?,?)')
            .run(sender, row.session_id, row.last_ms)
        }
        this.db.prepare(`INSERT INTO conversations (sender,session_id,last_ms) VALUES (?,?,?)
          ON CONFLICT(sender) DO UPDATE SET session_id=excluded.session_id, created=0, last_ms=excluded.last_ms`)
          .run(sender, fresh, now)
        this.db.exec('COMMIT')
        return { session_id: fresh, created: 0 }
      }
      this.db.prepare('UPDATE conversations SET last_ms=? WHERE sender=?').run(now, sender)
      this.db.exec('COMMIT')
      return { session_id: row.session_id, created: row.created }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  },

  boundSession(conversation, sessionId) {
    const row = this.db.prepare(`SELECT session_id FROM conversations WHERE sender=? AND session_id=? AND created=1
      UNION ALL SELECT session_id FROM conversation_history WHERE sender=? AND session_id=? LIMIT 1`)
      .get(conversation, sessionId, conversation, sessionId)
    return row ? { session_id: row.session_id, created: 1 } : null
  },

  sessionCreated(sender, sessionId = this.db.prepare('SELECT session_id FROM conversations WHERE sender=?').get(sender)?.session_id) {
    return this.db.prepare('UPDATE conversations SET created=1 WHERE sender=? AND session_id=?')
      .run(sender, sessionId ?? '').changes === 1
  },

  knownSessions() {
    return this.db.prepare(`SELECT session_id FROM conversations WHERE created=1
      UNION SELECT session_id FROM conversation_history`).all().map(row => row.session_id)
  },

  hasSession(sessionId) {
    return !!this.db.prepare(`SELECT 1 FROM conversations WHERE session_id=? AND created=1
      UNION ALL SELECT 1 FROM conversation_history WHERE session_id=? LIMIT 1`).get(sessionId, sessionId)
  },

  forgetSession(sessionId) {
    // Forget only the routing/display mapping. Delivery receipts still prevent
    // replay, and existing native sessions/history are never deleted here.
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM conversations WHERE session_id=?').run(sessionId)
      this.db.prepare('DELETE FROM conversation_history WHERE session_id=?').run(sessionId)
      this.db.prepare(`UPDATE jobs SET state='review', issue='session_missing', input='', reply=NULL, metadata=NULL
        WHERE session_id=? AND state='ready'`).run(sessionId)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  rememberNavigationNames(entries) {
    const save = this.db.prepare(`INSERT INTO channel_navigation_names(channel_type,address,name) VALUES (?,?,?)
      ON CONFLICT(channel_type,address) DO UPDATE SET name=excluded.name WHERE name<>excluded.name`)
    for (const entry of entries) save.run(...entry)
  },

  navigationNames() {
    return new Map(this.db.prepare('SELECT channel_type,address,name FROM channel_navigation_names').all()
      .map(row => [row.channel_type + ':' + row.address, row.name]))
  },

  sessionRoutes() {
    return this.db.prepare(`SELECT session_id AS id, sender AS route, last_ms AS updatedAt FROM conversations WHERE created=1
      UNION ALL SELECT session_id AS id, sender AS route, last_ms AS updatedAt FROM conversation_history
      ORDER BY updatedAt DESC`).all()
  },

  overview() {
    const conversations = this.db.prepare(`
      WITH known AS (
        SELECT sender,session_id,last_ms,0 AS historical FROM conversations WHERE created=1
        UNION ALL SELECT sender,session_id,last_ms,1 FROM conversation_history
      ), routes AS (
        SELECT session_id,
          CASE WHEN substr(sender, 1, 1)='[' THEN json_extract(sender, '$[0]') ELSE 1 END AS type,
          CASE WHEN substr(sender, 1, 1)='[' THEN json_extract(sender, '$[1]') ELSE sender END AS address,
          CASE WHEN substr(sender, 1, 1)='[' THEN json_extract(sender, '$[2]') END AS scope,
          last_ms,historical
        FROM known ORDER BY last_ms DESC LIMIT 250
      )
      SELECT r.session_id AS id, r.type, r.address, r.scope, r.historical, j.state, j.issue
      FROM routes r LEFT JOIN jobs j ON j.seq=(
        SELECT COALESCE(
          (SELECT seq FROM jobs WHERE session_id=r.session_id AND state <> 'ignored' ORDER BY seq DESC LIMIT 1),
          CASE WHEN r.historical=0 AND (SELECT COUNT(*) FROM routes other
            WHERE other.type=r.type AND other.address=r.address)=1 THEN
            (SELECT seq FROM jobs WHERE session_id IS NULL AND channel_type=r.type AND COALESCE(channel_id, sender)=r.address
              AND state IN ('sent','review') ORDER BY seq DESC LIMIT 1)
          END
        )
      )
      ORDER BY r.last_ms DESC,j.seq DESC
    `).all()
    const counts = this.db.prepare('SELECT state, count(*) AS total FROM jobs GROUP BY state').all()
    const recentIssues = this.db.prepare(`SELECT COALESCE(issue,'review') AS issue, COUNT(*) AS total FROM jobs
      WHERE state='review' AND received_ms>=? GROUP BY issue ORDER BY total DESC LIMIT 20`).all(Date.now() - 86400000)
    const inbox = this.db.prepare(`SELECT COUNT(*) AS routes,COALESCE(SUM(blocked),0) AS recoveringRoutes,
      COALESCE(SUM(failed),0) AS failedRoutes,(SELECT COUNT(*) FROM inbox_staged) AS pendingMessages FROM inbox_routes`).get()
    return { conversations, counts, recentIssues, inbox }
  },
}
