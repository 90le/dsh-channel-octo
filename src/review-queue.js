import { copyFileSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const REDACTED = '[REDACTED]'

export const UNEXECUTED_REVIEW_ISSUES = new Set([
  'interrupted_queued',
  'never_started',
  'pre_send_error',
  'queued_timeout',
])

const SECRET_KEY_RE = /^(?:token|bottoken|accesstoken|refreshtoken|apikey|api_key|secret|webhooksecret|password|passwd|authorization|cookie|set-cookie|credential|credentials|privatekey|private_key|dsh_octo_bot_token|bearer)$/i
const SECRET_VALUE_PATTERNS = [
  /\b(?:bf|app)_[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /(["']?(?:token|api[_-]?key|secret|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',}&]{6,}/gi,
]

export function redactSecrets(value) {
  if (typeof value === 'string') {
    let out = value
    for (const pattern of SECRET_VALUE_PATTERNS) {
      out = out.replace(pattern, (match, prefix) => {
        if (prefix && pattern.source.startsWith('(')) return `${prefix}${REDACTED}`
        return REDACTED
      })
    }
    return out
  }
  if (Array.isArray(value)) return value.map(item => redactSecrets(item))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) ? REDACTED : redactSecrets(v)
    }
    return out
  }
  return value
}

function classifyRequeueEligibility(row) {
  if (!row || row.state !== 'review') {
    return { eligible: false, reason: 'not_in_review' }
  }
  if (row.result_id !== null && row.result_id !== undefined && row.result_id !== '') {
    return { eligible: false, reason: 'already_sent' }
  }
  if ((row.attempts ?? 0) > 0) {
    return { eligible: false, reason: 'already_attempted' }
  }
  if (!UNEXECUTED_REVIEW_ISSUES.has(row.issue)) {
    return { eligible: false, reason: 'ambiguous_or_executed_issue' }
  }
  if (typeof row.input !== 'string' || row.input.length === 0) {
    return { eligible: false, reason: 'missing_input' }
  }
  return { eligible: true, reason: 'explicitly_unexecuted' }
}

/**
 * Sanitized reader for jobs in `state='review'`.
 */
export function listReviewJobs(db, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 200) : 50
  const offset = Number.isInteger(options.offset) && options.offset >= 0 ? options.offset : 0
  const rows = db.prepare(`
    SELECT seq, message_id, event_id, sender, channel_type, channel_id,
           state, issue, attempts, next_ms, received_ms, result_id,
           input, reply, metadata
    FROM jobs
    WHERE state = 'review'
    ORDER BY seq DESC
    LIMIT ? OFFSET ?
  `).all(limit, offset)

  return rows.map(row => {
    const eligibility = classifyRequeueEligibility(row)
    const rawPreview = typeof row.input === 'string' && row.input
      ? row.input.slice(0, 160)
      : (typeof row.reply === 'string' && row.reply ? row.reply.slice(0, 160) : '')
    return {
      seq: row.seq,
      message_id: row.message_id,
      event_id: row.event_id,
      channel_type: row.channel_type,
      channel_id: row.channel_id ?? row.sender,
      issue: row.issue ? redactSecrets(row.issue) : 'review',
      attempts: row.attempts ?? 0,
      received_ms: row.received_ms ?? 0,
      next_ms: row.next_ms ?? 0,
      has_reply: typeof row.reply === 'string' && row.reply.length > 0,
      has_result_id: Boolean(row.result_id),
      requeue_eligible: eligibility.eligible,
      disposition_reason: eligibility.reason,
      preview: redactSecrets(rawPreview),
    }
  })
}

function sanitizeDispositionReason(reason, fallback) {
  if (typeof reason !== 'string') return fallback
  const cleaned = reason.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64)
  return cleaned || fallback
}

function closeOutReviewJob(db, seq, targetState, reason, fallback) {
  if (!Number.isInteger(seq) || seq < 1) return { ok: false, reason: 'invalid_seq' }
  const safeReason = sanitizeDispositionReason(reason, fallback)
  const result = db.prepare(`
    UPDATE jobs
    SET state = ?, issue = ?, input = '', reply = NULL, metadata = NULL
    WHERE seq = ? AND state = 'review'
  `).run(targetState, safeReason, seq)
  if (!result.changes) return { ok: false, reason: 'not_found_or_not_in_review' }
  return { ok: true, seq, state: targetState, issue: safeReason }
}

export function dismissReviewJob(db, seq, options = {}) {
  return closeOutReviewJob(db, seq, 'dismissed', options.reason, 'dismissed_by_operator')
}

export function archiveReviewJob(db, seq, options = {}) {
  return closeOutReviewJob(db, seq, 'archived', options.reason, 'archived_by_operator')
}

/**
 * Manual requeue ONLY for explicitly unexecuted jobs.
 * Refuses replay of ambiguous, attempted, or already-sent jobs.
 */
export function requeueReviewJob(db, seq) {
  if (!Number.isInteger(seq) || seq < 1) return { ok: false, refused: true, reason: 'invalid_seq' }
  const row = db.prepare(`
    SELECT seq, state, issue, attempts, result_id, input
    FROM jobs
    WHERE seq = ?
  `).get(seq)
  if (!row) return { ok: false, refused: true, reason: 'not_found' }
  const eligibility = classifyRequeueEligibility(row)
  if (!eligibility.eligible) {
    return { ok: false, refused: true, reason: eligibility.reason, seq }
  }
  const result = db.prepare(`
    UPDATE jobs
    SET state = 'queued', issue = NULL, next_ms = 0
    WHERE seq = ? AND state = 'review' AND attempts = 0 AND (result_id IS NULL OR result_id = '')
  `).run(seq)
  if (!result.changes) {
    return { ok: false, refused: true, reason: 'concurrent_state_change', seq }
  }
  return { ok: true, seq, state: 'queued' }
}

function stripSecretKeys(value, stripped, path = '') {
  if (typeof value === 'string') return redactSecrets(value)
  if (Array.isArray(value)) {
    return value.map((item, idx) => stripSecretKeys(item, stripped, `${path}[${idx}]`))
  }
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, val] of Object.entries(value)) {
      const nextPath = path ? `${path}.${key}` : key
      if (SECRET_KEY_RE.test(key)) {
        stripped.push(nextPath)
        continue
      }
      out[key] = stripSecretKeys(val, stripped, nextPath)
    }
    return out
  }
  return value
}

/**
 * Exports configuration with all tokens, API keys, and secret fields removed.
 */
export function exportRedactedConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('invalid_config_object')
  }
  const strippedKeys = []
  const data = stripSecretKeys(config, strippedKeys)
  return {
    version: 1,
    redacted: true,
    exportedAt: new Date().toISOString(),
    strippedKeys,
    config: data,
  }
}

/**
 * Imports a redacted config snapshot, stripping any secret fields so imports
 * can never inject or clobber live credentials.
 */
export function importRedactedConfig(snapshot, existingConfig = {}) {
  const raw = typeof snapshot === 'string' ? JSON.parse(snapshot) : snapshot
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('invalid_import_payload')
  }
  const candidate = raw.redacted === true && raw.config && typeof raw.config === 'object'
    ? raw.config
    : raw
  const ignoredSecretKeys = []
  const safeConfig = stripSecretKeys(candidate, ignoredSecretKeys)
  const merged = { ...(existingConfig && typeof existingConfig === 'object' ? existingConfig : {}), ...safeConfig }
  return {
    config: merged,
    ignoredSecretKeys,
  }
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
}

/**
 * Pre-upgrade idle check (read-only).
 */
export function checkUpgradeIdle(db) {
  let activeJobs = 0
  let pendingCardAcks = 0
  let unackedEventAcks = 0
  if (hasTable(db, 'jobs')) {
    activeJobs = Number(db.prepare(
      "SELECT COUNT(*) AS total FROM jobs WHERE state IN ('queued','running','ready','sending')",
    ).get()?.total ?? 0)
  }
  if (hasTable(db, 'pending_card_acks')) {
    pendingCardAcks = Number(db.prepare('SELECT COUNT(*) AS total FROM pending_card_acks').get()?.total ?? 0)
  }
  if (hasTable(db, 'message_event_acks')) {
    unackedEventAcks = Number(db.prepare('SELECT COUNT(*) AS total FROM message_event_acks WHERE acked=0').get()?.total ?? 0)
  }
  const blockingReasons = []
  if (activeJobs > 0) blockingReasons.push('active_jobs')
  if (pendingCardAcks > 0) blockingReasons.push('pending_card_acks')
  if (unackedEventAcks > 0) blockingReasons.push('unacked_event_acks')
  return {
    idle: blockingReasons.length === 0,
    activeJobs,
    pendingCardAcks,
    unackedEventAcks,
    blockingReasons,
  }
}

/**
 * Atomic SQLite backup using `VACUUM INTO` -> integrity check -> atomic rename.
 * Falls back to copy only if `VACUUM INTO` is not supported.
 */
export function backupSqliteAtomic(sourcePath, destinationDir, options = {}) {
  if (typeof sourcePath !== 'string' || !isAbsolute(sourcePath)) {
    throw new Error('invalid_source_path')
  }
  if (typeof destinationDir !== 'string' || !isAbsolute(destinationDir)) {
    throw new Error('invalid_destination_dir')
  }
  const prefix = sanitizeDispositionReason(options.prefix ?? basename(sourcePath, '.sqlite'), 'channel-backup')
  const stamp = (options.now ? new Date(options.now) : new Date()).toISOString().replace(/[:.]/g, '-')
  mkdirSync(destinationDir, { recursive: true, mode: 0o700 })
  const finalPath = join(destinationDir, `${prefix}-${stamp}.sqlite`)
  const tempPath = join(dirname(finalPath), `.${prefix}-${randomUUID()}.tmp`)

  let srcDb = null
  let verifyDb = null
  try {
    srcDb = new DatabaseSync(sourcePath, { readOnly: true })
    try {
      const escaped = tempPath.replace(/'/g, "''")
      srcDb.exec(`VACUUM INTO '${escaped}'`)
    } catch {
      copyFileSync(resolve(sourcePath), tempPath)
    }
    srcDb.close()
    srcDb = null

    verifyDb = new DatabaseSync(tempPath, { readOnly: true })
    const integrity = verifyDb.prepare('PRAGMA quick_check').get()
    const integrityOk = integrity && Object.values(integrity)[0] === 'ok'
    verifyDb.close()
    verifyDb = null
    if (!integrityOk) throw new Error('backup_integrity_check_failed')

    renameSync(tempPath, finalPath)
    const sizeBytes = statSync(finalPath).size
    return {
      ok: true,
      backupPath: finalPath,
      sizeBytes,
      integrityOk: true,
    }
  } catch (error) {
    try { srcDb?.close() } catch {}
    try { verifyDb?.close() } catch {}
    try { unlinkSync(tempPath) } catch {}
    throw error
  }
}
