import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mediaOrigins, validBotIdentity } from './config.js'

function check(id, title, status, detail, hint = null) {
  return { id, title, status, detail, hint: status === 'green' ? null : hint }
}

function checkBotIdentity(config) {
  if (!config || typeof config !== 'object') {
    return check('bot_identity', 'Bot identity & Space', 'red', 'No account configuration provided.', 'Configure botUid and spaceId (or botKind: "app" with spaceId: null).')
  }
  if (!validBotIdentity(config)) {
    return check('bot_identity', 'Bot identity & Space', 'red', 'Bot identity or Space ID is invalid or incomplete.', 'Verify botUid matches account kind and User Bot has a valid spaceId.')
  }
  const kind = config.botKind === 'app' ? 'app' : 'user'
  const space = kind === 'app' ? 'none (DM-only App Bot)' : config.spaceId
  return check('bot_identity', 'Bot identity & Space', 'green', `Verified ${kind} bot ${config.botUid} (space: ${space}).`)
}

function checkTransport(transport, config) {
  const mode = transport?.mode ?? config?.transport ?? 'events'
  const mentionPolicy = config?.mentionPolicy ?? 'required'
  if (mentionPolicy === 'octo' && mode !== 'websocket') {
    return check('transport', 'WS / Events transport', 'red', `mentionPolicy "octo" requires websocket transport (got "${mode}").`, 'Switch account transport to websocket or change mentionPolicy to required.')
  }
  if (!transport || typeof transport !== 'object') {
    return check('transport', 'WS / Events transport', 'yellow', `Transport (${mode}) runtime status unavailable.`, 'Start the worker or pass live transport status to Doctor.')
  }
  if (transport.connected === false) {
    return check('transport', 'WS / Events transport', 'red', `Transport (${mode}) is disconnected.`, 'Check network reachability, API base URL, and worker logs for reconnect errors.')
  }
  if ((transport.reconnects ?? 0) >= 5) {
    return check('transport', 'WS / Events transport', 'yellow', `Transport (${mode}) connected with ${transport.reconnects} recent reconnects.`, 'Inspect gateway stability or proxy timeouts.')
  }
  return check('transport', 'WS / Events transport', 'green', `Transport (${mode}) is connected.`)
}

function checkCardWafHealth(cards) {
  if (!cards || typeof cards !== 'object') {
    return check('card_waf_health', 'Card profile & WAF health', 'yellow', 'Card profile telemetry unavailable.', 'Provide live card profile health snapshot when available.')
  }
  const profile = cards.profile ?? 'compact'
  const wafCount = Number.isInteger(cards.wafBlockedCount) ? cards.wafBlockedCount : 0
  if (cards.degraded === true || (profile === 'typing' && wafCount > 0)) {
    return check('card_waf_health', 'Card profile & WAF health', 'red', `Card profile degraded to "${profile}" after ${wafCount} WAF 403 block(s).`, 'Review WAF rules on the card create/edit endpoint; fallback typing remains active.')
  }
  if (wafCount > 0) {
    return check('card_waf_health', 'Card profile & WAF health', 'yellow', `Card profile "${profile}" recorded ${wafCount} WAF 403 block(s).`, 'Monitor card fallback transitions (compact -> display -> typing) and gateway WAF rules.')
  }
  return check('card_waf_health', 'Card profile & WAF health', 'green', `Card profile "${profile}" healthy with 0 WAF blocks.`)
}

function validHttpsOrigin(value) {
  if (typeof value !== 'string') return false
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.search && !parsed.hash
  } catch {
    return false
  }
}

function checkMediaOrigins(config) {
  if (!config || typeof config !== 'object') {
    return check('media_origins', 'Media origins', 'yellow', 'No account configuration provided for media origin check.', 'Provide config with apiBase and optional media origin lists.')
  }
  const origins = mediaOrigins(config)
  const download = origins.download
  const upload = origins.upload
  if (download === undefined || upload === undefined) {
    return check('media_origins', 'Media origins', 'yellow', 'Media download or upload origins are not explicitly configured.', 'Configure HTTPS mediaDownloadOrigins and mediaUploadOrigins for non-official API hosts.')
  }
  if (!Array.isArray(download) || !Array.isArray(upload)) {
    return check('media_origins', 'Media origins', 'red', 'Media origin configuration is malformed.', 'Set mediaDownloadOrigins and mediaUploadOrigins to arrays of HTTPS origins.')
  }
  if (download.length === 0 || upload.length === 0) {
    return check('media_origins', 'Media origins', 'yellow', `Media origins disabled (download: ${download.length}, upload: ${upload.length}).`, 'Add allowed HTTPS origins if image/file transfers are required.')
  }
  const bad = [...download, ...upload].filter(item => !validHttpsOrigin(item))
  if (bad.length > 0) {
    return check('media_origins', 'Media origins', 'red', `Found ${bad.length} invalid or non-HTTPS media origin(s).`, 'Use clean https:// origin URLs without credentials, query strings, or fragments.')
  }
  return check('media_origins', 'Media origins', 'green', `Configured ${download.length} download and ${upload.length} upload HTTPS media origin(s).`)
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
}

function readSqliteStats(db) {
  const stats = {
    queued: 0,
    ready: 0,
    running: 0,
    sending: 0,
    review: 0,
    pendingCardAcks: 0,
    unackedEventAcks: 0,
  }
  if (tableExists(db, 'jobs')) {
    const rows = db.prepare('SELECT state, COUNT(*) AS total FROM jobs GROUP BY state').all()
    for (const row of rows) {
      if (row.state in stats) stats[row.state] = Number(row.total)
    }
  }
  if (tableExists(db, 'pending_card_acks')) {
    stats.pendingCardAcks = Number(db.prepare('SELECT COUNT(*) AS total FROM pending_card_acks').get()?.total ?? 0)
  }
  if (tableExists(db, 'message_event_acks')) {
    stats.unackedEventAcks = Number(db.prepare('SELECT COUNT(*) AS total FROM message_event_acks WHERE acked=0').get()?.total ?? 0)
  }
  return stats
}

function checkSqliteQueue(options) {
  let db = options.db ?? null
  let shouldClose = false
  try {
    if (!db && options.sqlitePath) {
      if (typeof options.sqlitePath !== 'string' || !isAbsolute(options.sqlitePath)) {
        return check('sqlite_queue', 'SQLite queue & ACK health', 'red', 'sqlitePath must be an absolute path.', 'Pass the absolute path to channel.sqlite.')
      }
      db = new DatabaseSync(options.sqlitePath, { readOnly: true })
      shouldClose = true
    }
    if (!db) {
      return check('sqlite_queue', 'SQLite queue & ACK health', 'yellow', 'SQLite database not provided.', 'Pass a read-only sqlitePath or DatabaseSync handle.')
    }
    const stats = readSqliteStats(db)
    const detail = `active: ${stats.queued + stats.ready + stats.running + stats.sending} (queued=${stats.queued}, ready=${stats.ready}, running=${stats.running}, sending=${stats.sending}), review=${stats.review}, pendingCardAcks=${stats.pendingCardAcks}, unackedEventAcks=${stats.unackedEventAcks}.`
    if (stats.review >= 20 || stats.pendingCardAcks >= 50 || stats.unackedEventAcks >= 50) {
      return check('sqlite_queue', 'SQLite queue & ACK health', 'red', detail, 'Inspect the sanitized review queue and ACK backlog before upgrading or restarting.')
    }
    if (stats.review > 0 || stats.pendingCardAcks > 0 || stats.unackedEventAcks > 0) {
      return check('sqlite_queue', 'SQLite queue & ACK health', 'yellow', detail, 'Review pending items and verify ACK delivery is draining.')
    }
    return check('sqlite_queue', 'SQLite queue & ACK health', 'green', detail)
  } catch {
    return check('sqlite_queue', 'SQLite queue & ACK health', 'red', 'Failed to read SQLite queue diagnostics.', 'Verify channel.sqlite exists, is readable, and is not corrupted.')
  } finally {
    if (shouldClose && db) {
      try { db.close() } catch {}
    }
  }
}

function checkWorkspace(config, options) {
  const cwd = options.cwd ?? config?.cwd
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
    return check('workspace', 'Workspace readiness', 'red', 'Workspace path is missing or not absolute.', 'Configure an absolute cwd directory for the account.')
  }
  try {
    const stat = statSync(cwd)
    if (!stat.isDirectory()) {
      return check('workspace', 'Workspace readiness', 'red', 'Configured workspace path is not a directory.', 'Point cwd to an existing directory.')
    }
    return check('workspace', 'Workspace readiness', 'green', 'Workspace directory exists and is accessible.')
  } catch {
    return check('workspace', 'Workspace readiness', 'red', 'Workspace directory does not exist or is inaccessible.', 'Create the workspace directory and verify read permissions.')
  }
}

function checkDshModel(dshModel) {
  if (!dshModel || typeof dshModel !== 'object') {
    return check('dsh_model', 'DSH model readiness', 'yellow', 'DSH model status unavailable.', 'Provide DSH model readiness snapshot when running live diagnostics.')
  }
  if (dshModel.ready === false) {
    return check('dsh_model', 'DSH model readiness', 'red', 'DSH model is not ready.', 'Check provider configuration, model availability, and DSH runtime health.')
  }
  const label = [dshModel.provider, dshModel.model].filter(Boolean).join('/') || 'configured model'
  return check('dsh_model', 'DSH model readiness', 'green', `DSH model ready (${label}).`)
}

function checkEcoCli(ecoCli) {
  if (ecoCli?.available === true) {
    const version = ecoCli.version ? `v${ecoCli.version}` : 'detected'
    const source = ecoCli.managed ? 'managed' : 'system PATH'
    return check('eco_cli', 'Octo CLI ecosystem', 'green', `Octo CLI ready (${version}, ${source}).`)
  }
  return check(
    'eco_cli',
    'Octo CLI ecosystem',
    'yellow',
    'Octo CLI is not installed (optional; IM chat works without it).',
    'Open Octo Studio -> Ecosystem to install octo-cli from GitHub in one click.',
  )
}

/**
 * Strictly read-only diagnostic engine.
 * Never sends test messages, never writes state, and never returns secrets.
 */
export function runDoctor(options = {}) {
  const config = options.config ?? null
  const checks = [
    checkBotIdentity(config),
    checkTransport(options.transport, config),
    checkCardWafHealth(options.cards),
    checkMediaOrigins(config),
    checkSqliteQueue(options),
    checkWorkspace(config, options),
    checkDshModel(options.dshModel),
  ]
  if (options.ecoCli !== undefined) checks.push(checkEcoCli(options.ecoCli))

  const summary = { green: 0, yellow: 0, red: 0, total: checks.length }
  for (const item of checks) summary[item.status]++
  const status = summary.red > 0 ? 'red' : summary.yellow > 0 ? 'yellow' : 'green'

  return {
    status,
    summary,
    checkedAt: options.now ? new Date(options.now).toISOString() : new Date().toISOString(),
    readOnly: true,
    checks,
  }
}
