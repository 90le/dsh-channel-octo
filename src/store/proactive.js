export const proactiveMethods = {
  rememberAnswer(eventId, message, sessionId) {
    return this.db.prepare(`INSERT INTO jobs (message_id,event_id,sender,input,channel_type,channel_id,state,session_id)
      VALUES (?,?,?,'',?,?,'ignored',?) ON CONFLICT(message_id) DO NOTHING`)
      .run(message.messageId, eventId, message.sender, message.channelType, message.channelId, sessionId ?? null).changes > 0
  },

  bindCard(binding) {
    const now = Date.now()
    // Deferred feedback is a durable obligation, including after expiry/restart.
    this.db.prepare(`DELETE FROM card_bindings WHERE expires_ms <= ? AND (
      json_extract(binding,'$.deferred') IS NULL OR (expires_ms <= ?
        AND json_extract(binding,'$.deferred.state') <> 'pending'
        AND json_extract(binding,'$.deferred.feedback') = 1))`).run(now, now - 30 * 86_400_000)
    this.db.prepare('INSERT INTO card_bindings (message_id,binding,expires_ms) VALUES (?,?,?)')
      .run(binding.messageId, JSON.stringify(binding), binding.expiresAt)
  },

  canPublishDeferred(sessionId) {
    // Each Store is already bound to one account. Check before the external send;
    // confirmed receipts must still be saved if concurrent sends fill the quota.
    const row = this.db.prepare(`SELECT COUNT(*) AS total,
      COALESCE(SUM(json_extract(binding,'$.deferred.sessionId') = ?),0) AS session_total
      FROM card_bindings WHERE expires_ms > ? AND claimed=0
        AND json_extract(binding,'$.deferred.state') = 'pending'`).get(sessionId, Date.now())
    return row.total < 50 && row.session_total < 10
  },

  bindDeferredCard(binding, jobSeq) {
    if (binding.deferred?.state !== 'pending') throw new Error('invalid_deferred_card_state')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.bindCard(binding)
      const recorded = this.db.prepare('UPDATE jobs SET result_id=? WHERE seq=?').run(binding.messageId, jobSeq)
      if (!recorded.changes) throw new Error('deferred_job_missing')
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  deferredCard(id) {
    const row = this.db.prepare(`SELECT binding FROM card_bindings WHERE message_id=?
      AND json_extract(binding,'$.deferred') IS NOT NULL`).get(id)
    if (!row) return null
    const binding = JSON.parse(row.binding)
    if (binding.deferred.responseId) {
      const response = this.db.prepare('SELECT state FROM jobs WHERE message_id=?').get(binding.deferred.responseId)
      if (response) binding.responseState = response.state
    }
    return binding
  },

  claimDeferredCard(action, m) {
    if (m.messageId !== 'card_action:' + action.eventId) throw new Error('invalid_deferred_response_id')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const claimed = this.db.prepare(`UPDATE card_bindings SET claimed=1,
        binding=json_set(binding,'$.deferred.state','submitted','$.deferred.responseId',?,
          '$.deferred.feedback',json('false'))
        WHERE message_id=? AND expires_ms>? AND claimed=0
          AND json_extract(binding,'$.deferred.state')='pending'`).run(m.messageId, action.messageId, Date.now()).changes > 0
      if (!claimed || !this.add(action.eventId, m).changes) {
        this.db.exec('ROLLBACK')
        return false
      }
      if (!this.queueCardAck(action.eventId)) throw new Error('deferred_ack_receipt_missing')
      this.db.exec('COMMIT')
      return true
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  closeDeferredCard(id, state, summary) {
    if (!['cancelled', 'expired', 'invalid', 'unavailable'].includes(state)) throw new Error('invalid_deferred_card_state')
    // One statement, so rejection can include this transition in its transaction.
    return this.db.prepare(`UPDATE card_bindings SET claimed=1,
      binding=json_set(binding,'$.deferred.state',?,'$.deferred.summary',?,'$.deferred.feedback',json('false'))
      WHERE message_id=? AND json_extract(binding,'$.deferred.state')='pending'`).run(state, summary, id).changes > 0
  },

  rejectDeferredCard(action, m, state, summary) {
    if (m.messageId !== 'card_action:' + action.eventId) throw new Error('invalid_deferred_response_id')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const eligible = this.db.prepare(`SELECT 1 FROM card_bindings WHERE message_id=? AND expires_ms>? AND claimed=0
        AND json_extract(binding,'$.deferred.state')='pending'`).get(action.messageId, Date.now())
      if (!eligible || !this.closeDeferredCard(action.messageId, state, summary)
        || !this.rememberAnswer(action.eventId, m, null)) {
        this.db.exec('ROLLBACK')
        return false
      }
      if (!this.queueCardAck(action.eventId)) throw new Error('deferred_ack_receipt_missing')
      this.db.exec('COMMIT')
      return true
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  acknowledgeDeferredEvent(action, m) {
    if (m.messageId !== 'card_action:' + action.eventId) throw new Error('invalid_deferred_response_id')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      // The caller validates account/route/operator/nonce/action even for a
      // closed card. A new event on that card is a receipt, never another task.
      const known = this.db.prepare(`SELECT 1 FROM card_bindings WHERE message_id=?
        AND json_extract(binding,'$.deferred.state') IS NOT NULL
        AND (json_extract(binding,'$.deferred.state') <> 'pending' OR expires_ms<=?)`).get(action.messageId, Date.now())
      if (!known) {
        this.db.exec('ROLLBACK')
        return false
      }
      const inserted = this.rememberAnswer(action.eventId, m, null)
      if (!this.queueCardAck(action.eventId)) throw new Error('deferred_ack_receipt_missing')
      this.db.exec('COMMIT')
      return inserted
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  },

  expireDeferredCards(now = Date.now()) {
    return this.db.prepare(`UPDATE card_bindings SET claimed=1,
      binding=json_set(binding,'$.deferred.state','expired','$.deferred.summary','表单已过期，无法继续提交。',
        '$.deferred.feedback',json('false'))
      WHERE message_id IN (SELECT message_id FROM card_bindings WHERE expires_ms<=?
        AND json_extract(binding,'$.deferred.state')='pending' ORDER BY expires_ms,message_id LIMIT 50)`).run(now).changes
  },

  deferredFeedback() {
    return this.db.prepare(`SELECT binding FROM card_bindings
      WHERE json_extract(binding,'$.deferred.state') <> 'pending'
        AND COALESCE(json_extract(binding,'$.deferred.feedback'),0)=0
        AND COALESCE(json_extract(binding,'$.deferred.nextFeedbackAt'),0)<=?
      ORDER BY expires_ms,message_id LIMIT 20`).all(Date.now()).map(row => JSON.parse(row.binding))
  },

  deferredFeedbackAttempt(id) {
    this.db.prepare(`UPDATE card_bindings SET binding=json_set(binding,'$.deferred.nextFeedbackAt',?)
      WHERE message_id=? AND json_extract(binding,'$.deferred.state') <> 'pending'`).run(Date.now() + 60000, id)
  },

  deferredFeedbackSent(id) {
    this.db.prepare(`UPDATE card_bindings SET binding=json_set(binding,'$.deferred.feedback',json('true'))
      WHERE message_id=? AND json_extract(binding,'$.deferred.state') <> 'pending'`).run(id)
  },

  hasEvent(id) {
    return !!this.db.prepare('SELECT 1 FROM jobs WHERE message_id=? AND event_id=?').get('card_action:' + id, id)
  },

  queueCardAck(id) {
    // Never coerce an int64 through Number, or enqueue an ACK without our receipt.
    if (typeof id !== 'string' || !/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) {
      throw new Error('invalid_card_event_id')
    }
    if (!this.hasEvent(id)) return false
    this.db.prepare('INSERT OR IGNORE INTO pending_card_acks (event_id) VALUES (?)').run(id)
    return true
  },

  pendingCardAcks() {
    return this.db.prepare('SELECT event_id FROM pending_card_acks ORDER BY rowid LIMIT 20').all().map(row => row.event_id)
  },

  cardAcked(id) {
    this.db.prepare('DELETE FROM pending_card_acks WHERE event_id=?').run(id)
  },

  hasOpenCard() {
    return !!this.db.prepare('SELECT 1 FROM card_bindings WHERE expires_ms>? AND claimed=0 LIMIT 1').get(Date.now())
  },

  hasDeferredCards() {
    return !!this.db.prepare(`SELECT 1 FROM card_bindings WHERE expires_ms>?
      AND json_extract(binding,'$.deferred') IS NOT NULL LIMIT 1`).get(Date.now() - 30 * 86_400_000)
  },

  unfinishedQuestionCards() {
    return this.db.prepare(`SELECT binding FROM card_bindings
      WHERE json_extract(binding,'$.questionKey') IS NOT NULL
      AND COALESCE(json_extract(binding,'$.questionFeedback'),0)=0
      ORDER BY expires_ms DESC LIMIT 50`).all().map(row => JSON.parse(row.binding))
  },

  finishQuestionCard(id, summary) {
    this.db.prepare(`UPDATE card_bindings SET claimed=1,
      binding=json_set(binding,'$.questionSummary',?) WHERE message_id=?`).run(summary, id)
  },

  questionFeedbackSent(id) {
    this.db.prepare("UPDATE card_bindings SET binding=json_set(binding,'$.questionFeedback',1) WHERE message_id=?").run(id)
  },

  cardBinding(id) {
    const row = this.db.prepare('SELECT binding FROM card_bindings WHERE message_id=? AND expires_ms>? AND claimed=0')
      .get(id, Date.now())
    return row ? JSON.parse(row.binding) : null
  },

  claimCard(action, m, sessionId) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const claimed = this.db.prepare('UPDATE card_bindings SET claimed=1 WHERE message_id=? AND expires_ms>? AND claimed=0')
        .run(action.messageId, Date.now()).changes > 0
      let inserted = false
      if (claimed) inserted = sessionId !== undefined ? this.rememberAnswer(action.eventId, m, sessionId)
        : this.add(action.eventId, m).changes > 0
      // Claim, local action receipt and retry obligation survive or roll back together.
      if (inserted) this.queueCardAck(action.eventId)
      this.db.exec('COMMIT')
      return inserted
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  },

  getChannelOverride(channelId) {
    const row = this.db.prepare('SELECT override_json, updated_ms FROM channel_overrides WHERE channel_id=?').get(channelId)
    if (!row) return null
    try { return { channelId, override: JSON.parse(row.override_json), updatedMs: row.updated_ms } }
    catch { return null }
  },

  setChannelOverride(channelId, override) {
    const nowMs = Date.now()
    this.db.prepare(`
      INSERT INTO channel_overrides (channel_id, override_json, updated_ms) VALUES (?, ?, ?)
      ON CONFLICT(channel_id) DO UPDATE SET override_json=excluded.override_json, updated_ms=excluded.updated_ms
    `).run(channelId, JSON.stringify(override), nowMs)
    return { channelId, override, updatedMs: nowMs }
  },

  deleteChannelOverride(channelId) {
    return this.db.prepare('DELETE FROM channel_overrides WHERE channel_id=?').run(channelId).changes > 0
  },

  listChannelOverrides() {
    const rows = this.db.prepare('SELECT channel_id, override_json, updated_ms FROM channel_overrides ORDER BY channel_id').all()
    const out = {}
    for (const row of rows) {
      try { out[row.channel_id] = JSON.parse(row.override_json) } catch {}
    }
    return out
  },

  listProactiveRoutes() {
    const rows = this.db.prepare('SELECT route_id, channel_type, channel_id, enabled, config_json, updated_ms FROM proactive_routes ORDER BY route_id').all()
    return rows.map(row => {
      let config = {}
      try { config = JSON.parse(row.config_json) } catch {}
      return {
        routeId: row.route_id,
        channel_type: row.channel_type,
        channel_id: row.channel_id,
        enabled: !!row.enabled,
        ...config,
        updatedMs: row.updated_ms,
      }
    })
  },

  upsertProactiveRoute(route) {
    const routeId = `${route.channel_type}:${route.channel_id}`
    const nowMs = Date.now()
    const config = {
      ...(route.label !== undefined && { label: route.label }),
      ...(route.rateLimit !== undefined && { rateLimit: route.rateLimit }),
      ...(route.quietHours !== undefined && { quietHours: route.quietHours }),
    }
    this.db.prepare(`
      INSERT INTO proactive_routes (route_id, channel_type, channel_id, enabled, config_json, updated_ms)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(route_id) DO UPDATE SET
        enabled=excluded.enabled, config_json=excluded.config_json, updated_ms=excluded.updated_ms
    `).run(routeId, route.channel_type, route.channel_id, route.enabled === false ? 0 : 1, JSON.stringify(config), nowMs)
    return { routeId, channel_type: route.channel_type, channel_id: route.channel_id, enabled: route.enabled !== false, ...config, updatedMs: nowMs }
  },

  deleteProactiveRoute(routeId) {
    return this.db.prepare('DELETE FROM proactive_routes WHERE route_id=?').run(routeId).changes > 0
  },
}
