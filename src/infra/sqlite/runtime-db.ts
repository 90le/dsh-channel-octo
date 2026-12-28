/**
 * Tier-2 per-bot runtime.sqlite store.
 *
 * Single source of truth for:
 *   - binding (bot identity guard)
 *   - conversations & conversation_history
 *   - jobs (with strict SQL CHECK constraint on state)
 *   - card_bindings
 *   - channel_overrides (validated & privilege-clamped on every write)
 *   - inbox_routes, inbox_staged, inbox_seen
 *   - event_recovery, directory_recovery, directory_groups
 *   - message_event_acks, inbox_event_discoveries, pending_card_acks
 *   - channel_navigation_names (returns BOTH Map and ChannelSummary[] helpers!)
 *
 * Uses StatementRegistry (NO monkey-patching db.prepare) + BatchWriter (16ms coalescer).
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { REVIEW_COUNT_CAP } from '../../contracts/review-limit.ts'
import type {
  ChannelOverride,
  ChannelSummary,
  ChannelType,
  JobState,
  ReviewJob,
  ReviewListOptions,
} from '../../contracts/index.ts'
import {
  UNEXECUTED_REVIEW_ISSUES,
  conversationKey,
  isDecimalInt64,
  isDirectoryGroup,
  isValidChannelId,
  isValidChannelType,
  redactSecrets,
  validateChannelOverride,
} from '../../core/index.ts'
import { backupSqliteAtomic, type BackupOptions, type BackupResult } from './backup.ts'
import { BatchWriter, type BatchWriterOptions } from './batch-writer.ts'
import { StatementRegistry, configureWalPragmas, withTransaction } from './statement-registry.ts'

export const RUNTIME_SCHEMA_VERSION = '3.0.0'

export interface JobRow {
  readonly following?: readonly number[]
  seq: number
  message_id: string
  event_id: string
  sender: string
  input: string
  state: JobState
  reply: string | null
  result_id: string | null
  attempts: number
  next_ms: number
  issue: string | null
  channel_type: ChannelType
  channel_id: string | null
  ambient: number
  received_ms: number
  metadata: string | null
  session_id: string | null
  message_seq: number | null
  route_order: number
}

export interface AddJobMessage {
  readonly messageId: string
  readonly sender: string
  readonly text: string
  readonly channelType?: ChannelType
  readonly channelId?: string
  readonly ambient?: boolean
  readonly messageSeq?: number
  readonly metadata?: Record<string, unknown> | null
}

export type RecoveredEvent =
  | { readonly id: string; readonly kind: 'message'; readonly messageId: string; readonly job?: AddJobMessage }
  | { readonly id: string; readonly kind: 'card' | 'ignored' }

export interface InboxRouteRow {
  channel_type: ChannelType
  channel_id: string
  floor_seq: number
  checkpoint: number
  blocked: number
  checked_ms: number
  retry_ms: number
  failed: number
  since_ms: number
  directory_at: number
  directory_all: number
  prefix_until_seq: number
  prefix_since_ms: number
}

export interface InboxStagedRow {
  message_id: string
  channel_type: ChannelType
  channel_id: string
  message_seq: number
  event_id: string
  message: string
  live: number
  question_key: string | null
}

export interface UpgradeIdleCheck {
  readonly idle: boolean
  readonly activeJobs: number
  readonly pendingCardAcks: number
  readonly unackedEventAcks: number
  readonly blockingReasons: readonly string[]
}

export interface RuntimeDbOptions {
  readonly batch?: BatchWriterOptions
}

function sanitizeReason(reason: unknown, fallback: string): string {
  if (typeof reason !== 'string') return fallback
  const cleaned = reason.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64)
  return cleaned || fallback
}

function isRequeueEligible(
  row: Pick<JobRow, 'state' | 'attempts' | 'issue'>,
  hasInput: boolean,
  hasResultId: boolean,
): { eligible: boolean; reason: string } {
  if (row.state !== 'review') return { eligible: false, reason: 'not_in_review' }
  if (hasResultId) return { eligible: false, reason: 'already_sent' }
  if ((row.attempts ?? 0) > 0) return { eligible: false, reason: 'already_attempted' }
  const baseIssue = row.issue ? row.issue.split(':')[0]!.trim() : ''
  if (!baseIssue || !UNEXECUTED_REVIEW_ISSUES.has(baseIssue)) {
    return { eligible: false, reason: 'ambiguous_or_executed_issue' }
  }
  if (!hasInput) {
    return { eligible: false, reason: 'missing_input' }
  }
  return { eligible: true, reason: 'explicitly_unexecuted' }
}

export class RuntimeDb {
  readonly db: DatabaseSync
  readonly stmts: StatementRegistry
  readonly batch: BatchWriter
  readonly dbPath: string
  readonly identity: string
  #closed = false

  constructor(dbPath: string, identity: string, options: RuntimeDbOptions = {}) {
    if (!identity || typeof identity !== 'string') {
      throw new Error('invalid_bot_identity')
    }
    this.dbPath = dbPath
    this.identity = identity
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 })
    }
    this.db = new DatabaseSync(dbPath)
    this.stmts = new StatementRegistry(this.db)
    try {
      this.#initSchema()
    } catch (error) {
      try { this.stmts.clear(); this.db.close() } catch { /* ignore */ }
      throw error
    }
    this.batch = new BatchWriter(this.db, this.stmts, options.batch)
  }

  #initSchema(): void {
    configureWalPragmas(this.db)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS binding (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        identity TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schema_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version TEXT NOT NULL,
        applied_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversations (
        sender TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        created INTEGER NOT NULL DEFAULT 0,
        last_ms INTEGER NOT NULL DEFAULT 0,
        history_after_seq INTEGER
      );

      CREATE TABLE IF NOT EXISTS conversation_history (
        sender TEXT NOT NULL,
        session_id TEXT PRIMARY KEY,
        last_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS card_bindings (
        message_id TEXT PRIMARY KEY,
        binding TEXT NOT NULL,
        expires_ms INTEGER NOT NULL,
        claimed INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS jobs (
        seq INTEGER PRIMARY KEY,
        message_id TEXT NOT NULL UNIQUE,
        event_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        input TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued'
          CHECK (state IN ('queued', 'running', 'ready', 'sending', 'sent', 'stopped', 'review', 'ignored')),
        reply TEXT,
        result_id TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_ms INTEGER NOT NULL DEFAULT 0,
        issue TEXT,
        channel_type INTEGER NOT NULL DEFAULT 1,
        channel_id TEXT,
        ambient INTEGER NOT NULL DEFAULT 0,
        received_ms INTEGER NOT NULL DEFAULT 0,
        metadata TEXT,
        session_id TEXT,
        message_seq INTEGER,
        route_order REAL NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS jobs_by_session ON jobs(session_id, seq);
      CREATE INDEX IF NOT EXISTS jobs_route_history
        ON jobs(channel_type, COALESCE(channel_id, sender), seq);
      CREATE INDEX IF NOT EXISTS jobs_route_order
        ON jobs(channel_type, COALESCE(channel_id, sender), route_order, seq)
        WHERE state IN ('queued', 'ready', 'running', 'sending');
      CREATE INDEX IF NOT EXISTS jobs_next_due
        ON jobs(next_ms, seq)
        WHERE state IN ('queued', 'ready');

      CREATE TABLE IF NOT EXISTS channel_overrides (
        channel_id TEXT PRIMARY KEY NOT NULL,
        override_json TEXT NOT NULL,
        updated_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_card_acks (
        event_id TEXT PRIMARY KEY NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inbox_routes (
        channel_type INTEGER NOT NULL,
        channel_id TEXT NOT NULL,
        floor_seq INTEGER NOT NULL,
        checkpoint INTEGER NOT NULL,
        blocked INTEGER NOT NULL DEFAULT 0,
        checked_ms INTEGER NOT NULL DEFAULT 0,
        retry_ms INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        since_ms INTEGER NOT NULL DEFAULT 0,
        directory_at INTEGER NOT NULL DEFAULT 0,
        directory_all INTEGER NOT NULL DEFAULT 0,
        prefix_until_seq INTEGER NOT NULL DEFAULT 0,
        prefix_since_ms INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (channel_type, channel_id)
      );

      CREATE TABLE IF NOT EXISTS inbox_staged (
        message_id TEXT PRIMARY KEY,
        channel_type INTEGER NOT NULL,
        channel_id TEXT NOT NULL,
        message_seq INTEGER NOT NULL,
        event_id TEXT NOT NULL,
        message TEXT NOT NULL,
        live INTEGER NOT NULL,
        question_key TEXT
      );

      CREATE TABLE IF NOT EXISTS inbox_seen (
        message_id TEXT PRIMARY KEY
      );

      CREATE TABLE IF NOT EXISTS event_recovery (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        ready INTEGER NOT NULL DEFAULT 0,
        baseline TEXT NOT NULL DEFAULT '0',
        bootstrap_cursor TEXT NOT NULL DEFAULT '0',
        failed INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS directory_recovery (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        started_at INTEGER NOT NULL DEFAULT 0,
        ready INTEGER NOT NULL DEFAULT 0,
        completed_at INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        listed_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS directory_groups (
        group_no TEXT PRIMARY KEY NOT NULL,
        page INTEGER NOT NULL DEFAULT 1,
        done INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0,
        checked_ms INTEGER NOT NULL DEFAULT 0,
        retry_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS message_event_acks (
        event_id TEXT PRIMARY KEY NOT NULL,
        message_id TEXT NOT NULL,
        acked INTEGER NOT NULL DEFAULT 0,
        attempt INTEGER NOT NULL DEFAULT 0,
        retry_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS inbox_event_discoveries (
        event_id TEXT PRIMARY KEY NOT NULL,
        message_id TEXT NOT NULL,
        channel_type INTEGER NOT NULL,
        channel_id TEXT NOT NULL,
        message_seq INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS inbox_event_discoveries_by_message
        ON inbox_event_discoveries(message_id);
      CREATE INDEX IF NOT EXISTS inbox_event_discoveries_by_route
        ON inbox_event_discoveries(channel_type, channel_id, message_seq);

      CREATE TABLE IF NOT EXISTS channel_navigation_names (
        channel_type INTEGER NOT NULL,
        address TEXT NOT NULL,
        name TEXT NOT NULL,
        PRIMARY KEY (channel_type, address)
      );
    `)

    this.stmts.run('INSERT OR IGNORE INTO binding(id, identity) VALUES (1, ?)', this.identity)
    const bound = this.stmts.getRow<{ identity: string }>('SELECT identity FROM binding WHERE id = 1')
    if (!bound || bound.identity !== this.identity) {
      throw new Error('state_bound_to_another_bot')
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('conversations') WHERE name='history_after_seq'").get()) {
      this.db.exec('ALTER TABLE conversations ADD COLUMN history_after_seq INTEGER')
    }

    // jobs_route_order already covers the active route prefix. Only retire
    // the exact old index we shipped, after verifying database ownership.
    const legacy = this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name='jobs_by_route'")
      .get()?.['sql']
    if (typeof legacy === 'string' && legacy.replace(/\s+/g, ' ') ===
      "CREATE INDEX jobs_by_route ON jobs(channel_type, COALESCE(channel_id, sender), seq) WHERE state IN ('queued', 'ready', 'running', 'sending')") {
      this.db.exec('DROP INDEX IF EXISTS jobs_by_route')
    }

    this.stmts.run(
      'INSERT OR IGNORE INTO schema_version(id, version, applied_ms) VALUES (1, ?, ?)',
      RUNTIME_SCHEMA_VERSION,
      Date.now(),
    )
    this.stmts.run('INSERT OR IGNORE INTO event_recovery(id, started_at) VALUES (1, 0)')
    this.stmts.run('INSERT OR IGNORE INTO directory_recovery(id) VALUES (1)')
    // A synchronous question cannot survive its waiting DSH turn. Preserve
    // unrelated bindings, including legacy rows that do not contain JSON.
    this.db.exec(`
      DELETE FROM card_bindings
       WHERE CASE WHEN json_valid(binding) THEN json_type(binding, '$.questionKey') = 'text' ELSE 0 END
    `)
    // Move any in-flight jobs from a crashed process into review (no silent replay!).
    this.db.exec("UPDATE jobs SET state = 'review', issue = 'interrupted_' || state WHERE state IN ('running', 'sending')")
  }

  // ---- Conversations & sessions ----

  session(sender: string, idleMinutes = 0, now = Date.now(), rotate = false, resetSeq?: number): {
    session_id: string; created: number; historyAfterSeq?: number
  } {
    return withTransaction(this.db, () => {
      const row = this.stmts.getRow<{ session_id: string; created: number; last_ms: number; history_after_seq: number | null }>(
        'SELECT session_id, created, last_ms, history_after_seq FROM conversations WHERE sender = ?',
        sender,
      )
      // A host session rotation must not erase an earlier explicit IM reset.
      // Zero denotes a reset without a trustworthy upstream sequence number.
      const floor = resetSeq ?? row?.history_after_seq ?? null
      const boundary = floor === null ? undefined : { historyAfterSeq: floor }
      if (!row || rotate || (idleMinutes > 0 && row.last_ms > 0 && now - row.last_ms >= idleMinutes * 60_000)) {
        const fresh = `session-${randomUUID()}`
        if (row && row.created) {
          this.stmts.run(
            'INSERT INTO conversation_history(sender, session_id, last_ms) VALUES (?, ?, ?)',
            sender,
            row.session_id,
            row.last_ms,
          )
        }
        this.stmts.run(
          `INSERT INTO conversations(sender, session_id, created, last_ms, history_after_seq) VALUES (?, ?, 0, ?, ?)
           ON CONFLICT(sender) DO UPDATE SET session_id = excluded.session_id, created = 0, last_ms = excluded.last_ms,
             history_after_seq = excluded.history_after_seq`,
          sender,
          fresh,
          now,
          floor,
        )
        return { session_id: fresh, created: 0, ...boundary }
      }
      this.stmts.run('UPDATE conversations SET last_ms = ? WHERE sender = ?', now, sender)
      return { session_id: row.session_id, created: row.created, ...boundary }
    })
  }

  boundSession(conversation: string, sessionId: string): { session_id: string; created: 1 } | null {
    const row = this.stmts.getRow<{ session_id: string }>(
      `SELECT session_id FROM conversations WHERE sender = ? AND session_id = ? AND created = 1
       UNION ALL SELECT session_id FROM conversation_history WHERE sender = ? AND session_id = ? LIMIT 1`,
      conversation,
      sessionId,
      conversation,
      sessionId,
    )
    return row ? { session_id: row.session_id, created: 1 } : null
  }

  sessionCreated(sender: string, sessionId?: string): boolean {
    const target = sessionId
      ?? this.stmts.getRow<{ session_id: string }>('SELECT session_id FROM conversations WHERE sender = ?', sender)?.session_id
      ?? ''
    return Number(this.stmts.run('UPDATE conversations SET created = 1 WHERE sender = ? AND session_id = ?', sender, target).changes) === 1
  }

  knownSessions(): string[] {
    return this.stmts.allRows<{ session_id: string }>(
      'SELECT session_id FROM conversations WHERE created = 1 UNION SELECT session_id FROM conversation_history',
    ).map((r) => r.session_id)
  }

  hasSession(sessionId: string): boolean {
    return this.stmts.getRow(
      `SELECT 1 FROM conversations WHERE session_id = ? AND created = 1
       UNION ALL SELECT 1 FROM conversation_history WHERE session_id = ? LIMIT 1`,
      sessionId,
      sessionId,
    ) !== undefined
  }

  forgetSession(sessionId: string): void {
    withTransaction(this.db, () => {
      this.stmts.run('DELETE FROM conversations WHERE session_id = ?', sessionId)
      this.stmts.run('DELETE FROM conversation_history WHERE session_id = ?', sessionId)
      // Mark one receipt, not every historical row. A confirmed host deletion
      // must be distinguishable from a missing binding during future backfills.
      this.stmts.run(
        `UPDATE jobs SET issue = 'session_removed' WHERE seq = (
           SELECT seq FROM jobs WHERE session_id = ? AND state = 'sent' ORDER BY seq DESC LIMIT 1
         )`,
        sessionId,
      )
      this.stmts.run(
        "UPDATE jobs SET state = 'review', issue = 'session_missing', input = '', reply = NULL, metadata = NULL WHERE session_id = ? AND state = 'ready'",
        sessionId,
      )
    })
  }

  static readonly #sessionRoutesSql = `
    SELECT id, route, MAX(updatedAt) AS updatedAt FROM (
      SELECT session_id AS id, sender AS route, last_ms AS updatedAt FROM conversations WHERE created = 1
      UNION ALL
      SELECT session_id AS id, sender AS route, last_ms AS updatedAt FROM conversation_history
    )
    GROUP BY id`

  sessionRoutes(): Array<{ id: string; route: string; updatedAt: number }> {
    return this.stmts.allRows(`${RuntimeDb.#sessionRoutesSql} ORDER BY updatedAt DESC`)
  }

  overviewSessionRoutes(): Array<{
    id: string; route: string; updatedAt: number; state: JobState | null; issue: string | null
  }> {
    // Bound the set before looking up each last job via jobs_by_session.
    // Keep the existing descending ID order for equal timestamps at the cutoff.
    return this.stmts.allRows(
      `WITH recent AS (${RuntimeDb.#sessionRoutesSql} ORDER BY updatedAt DESC, id DESC LIMIT 200)
       SELECT r.id, r.route, r.updatedAt, j.state, j.issue
       FROM recent r LEFT JOIN jobs j ON j.seq = (
         SELECT seq FROM jobs WHERE session_id = r.id AND r.id != '' ORDER BY seq DESC LIMIT 1
       )
       ORDER BY r.updatedAt DESC, r.id DESC`,
    )
  }

  latestJobStatesBySession(): Map<string, { state: JobState; issue?: string }> {
    const map = new Map<string, { state: JobState; issue?: string }>()
    const rows = this.stmts.allRows<{ session_id: string; state: JobState; issue: string | null }>(
      `SELECT session_id, state, issue FROM jobs
       WHERE session_id IS NOT NULL AND session_id != ''
       ORDER BY seq DESC`,
    )
    for (const row of rows) {
      if (!map.has(row.session_id)) {
        map.set(row.session_id, {
          state: row.state,
          ...(row.issue ? { issue: row.issue } : {}),
        })
      }
    }
    return map
  }

  #sentSessionSource(sessionId: string): { channel_type: ChannelType; address: string } | undefined {
    const rows = this.stmts.allRows<{ channel_type: ChannelType; address: string }>(
      `SELECT DISTINCT channel_type, COALESCE(channel_id, sender) AS address FROM jobs
       WHERE session_id = ? AND state = 'sent'
         AND NOT EXISTS (SELECT 1 FROM jobs WHERE session_id = ? AND issue = 'session_removed')
       LIMIT 2`,
      sessionId, sessionId,
    )
    const source = rows[0]
    if (rows.length !== 1 || !source || !isValidChannelType(source.channel_type) || !isValidChannelId(source.address)) return undefined
    return source
  }

  #restoreSession(key: string, sessionId: string, lastMs: number, mayActivate: boolean): void {
    const active = mayActivate && this.stmts.run(
      `INSERT INTO conversations(sender, session_id, created, last_ms) VALUES (?, ?, 1, ?)
       ON CONFLICT(sender) DO UPDATE SET created = 1
       WHERE conversations.session_id = excluded.session_id AND conversations.created = 0`,
      key, sessionId, lastMs,
    ).changes
    if (!active) {
      this.stmts.run('INSERT INTO conversation_history(sender, session_id, last_ms) VALUES (?, ?, ?)', key, sessionId, lastMs)
    }
  }

  // Older backfills wrote type:address in addition to the native conversation
  // key. A raw DM uid can have the very same shape. Only a delivered job can
  // establish the source route, and an existing native binding always wins.
  #reconcileSessionKeys(): Set<string> {
    type Binding = { sender: string; session_id: string; last_ms: number; active: number }
    const known = new Set<string>()
    const aliases: Binding[] = []
    const bindings = this.stmts.get(`
      SELECT sender, session_id, last_ms, 1 AS active FROM conversations WHERE created = 1
      UNION ALL SELECT sender, session_id, last_ms, 0 AS active FROM conversation_history
    `)
    for (const raw of bindings.iterate()) {
      const row = raw as Binding
      if (/^[125]:/.test(row.sender)) aliases.push(row)
      else known.add(row.session_id)
    }
    for (const row of aliases) {
      const job = this.#sentSessionSource(row.session_id)
      if (!job || (row.sender !== `${job.channel_type}:${job.address}`
        && !(job.channel_type === 1 && row.sender === job.address))) {
        known.add(row.session_id)
        continue
      }
      const key = conversationKey(job.channel_type, job.address)
      if (key === row.sender) {
        known.add(row.session_id)
        continue
      }
      this.stmts.run('DELETE FROM conversations WHERE sender = ? AND session_id = ? AND created = 1', row.sender, row.session_id)
      this.stmts.run('DELETE FROM conversation_history WHERE sender = ? AND session_id = ?', row.sender, row.session_id)
      if (known.has(row.session_id)) continue
      this.#restoreSession(key, row.session_id, row.last_ms, row.active === 1)
      known.add(row.session_id)
    }
    return known
  }

  /** Restore missing sent sessions without overwriting /new or reviving history. */
  backfillSentSessions(): number {
    return withTransaction(this.db, () => {
      const known = this.#reconcileSessionKeys()
      const rows = this.stmts.allRows<{
        session_id: string
        channel_type: ChannelType
        channel_id: string | null
        sender: string
        received_ms: number
      }>(
        `SELECT session_id, channel_type, channel_id, sender, received_ms
         FROM jobs
         WHERE state = 'sent' AND session_id IS NOT NULL AND session_id != ''
         ORDER BY seq DESC`,
      )
      let restored = 0
      const seenRoutes = new Set<string>()
      for (const row of rows) {
        const address = row.channel_id ?? row.sender
        const route = `${row.channel_type}:${address}`
        const latest = !seenRoutes.has(route)
        if (latest) seenRoutes.add(route)
        if (known.has(row.session_id)) continue
        known.add(row.session_id)
        // A previously collided session must not be assigned to a route by
        // whichever job happened to finish last. Keep its job history intact.
        if (!this.#sentSessionSource(row.session_id)) continue
        const key = conversationKey(row.channel_type, address)
        this.#restoreSession(key, row.session_id, row.received_ms || Date.now(), latest)
        restored += 1
      }
      return restored
    })
  }

  // ---- Navigation names (BOTH Map and typed ChannelSummary[]!) ----

  rememberNavigationNames(entries: readonly [ChannelType, string, string][], batched = false): void {
    if (batched) {
      for (const [channelType, address, name] of entries) {
        this.batch.queueNavigationName(channelType, address, name)
      }
      return
    }
    const stmt = this.stmts.get(`
      INSERT INTO channel_navigation_names(channel_type, address, name) VALUES (?, ?, ?)
      ON CONFLICT(channel_type, address) DO UPDATE SET name = excluded.name WHERE name <> excluded.name
    `)
    withTransaction(this.db, () => {
      for (const [channelType, address, name] of entries) {
        stmt.run(channelType, address, name)
      }
    })
  }

  navigationName(channelType: ChannelType, address: string): string | undefined {
    return this.stmts.getRow<{ name: string }>(
      'SELECT name FROM channel_navigation_names WHERE channel_type = ? AND address = ?',
      channelType, address,
    )?.name
  }

  navigationNamesMap(): Map<string, string> {
    // Ask SQLite for Map entries directly instead of allocating objects and a
    // second array of pairs. Restore the shared statement's default row mode.
    const pairs = this.stmts.get("SELECT channel_type || ':' || address AS route, name FROM channel_navigation_names")
    pairs.setReturnArrays(true)
    try {
      return new Map(pairs.all() as unknown as [string, string][])
    } finally {
      pairs.setReturnArrays(false)
    }
  }

  navigationChannelSummaries(): ChannelSummary[] {
    const rows = this.stmts.allRows<{ channel_type: ChannelType; address: string; name: string }>(
      'SELECT channel_type, address, name FROM channel_navigation_names ORDER BY channel_type ASC, name ASC, address ASC',
    )
    return rows.map((row) => {
      const groupId = row.channel_type === 5 && row.address.includes('____')
        ? row.address.split('____')[0]
        : undefined
      return {
        channelType: row.channel_type,
        channelId: row.address,
        name: row.name,
        ...(groupId ? { groupId } : {}),
        source: 'local' as const,
      }
    })
  }

  // ---- Channel overrides (single source of truth) ----

  getChannelOverride(channelId: string): ChannelOverride | null {
    if (!isValidChannelId(channelId)) return null
    const row = this.stmts.getRow<{ override_json: string }>(
      'SELECT override_json FROM channel_overrides WHERE channel_id = ?',
      channelId,
    )
    if (!row) return null
    return JSON.parse(row.override_json) as ChannelOverride
  }

  listChannelOverrides(): Record<string, ChannelOverride> {
    const rows = this.stmts.allRows<{ channel_id: string; override_json: string }>(
      'SELECT channel_id, override_json FROM channel_overrides ORDER BY channel_id ASC',
    )
    const out: Record<string, ChannelOverride> = {}
    for (const row of rows) {
      out[row.channel_id] = JSON.parse(row.override_json) as ChannelOverride
    }
    return out
  }

  saveChannelOverride(channelId: string, override: unknown, nowMs = Date.now()): ChannelOverride | null {
    if (!isValidChannelId(channelId)) {
      const err = new Error('invalid_channel_id')
      ;(err as Error & { code: string }).code = 'invalid_channel_id'
      throw err
    }
    if (override === null) {
      this.stmts.run('DELETE FROM channel_overrides WHERE channel_id = ?', channelId)
      return null
    }
    const validated = validateChannelOverride(override)
    this.stmts.run(
      `INSERT INTO channel_overrides(channel_id, override_json, updated_ms) VALUES (?, ?, ?)
       ON CONFLICT(channel_id) DO UPDATE SET override_json = excluded.override_json, updated_ms = excluded.updated_ms`,
      channelId,
      JSON.stringify(validated),
      nowMs,
    )
    return validated
  }

  // ---- Jobs & scheduler primitives ----

  addJob(eventId: string, msg: AddJobMessage, nowMs = Date.now()): { inserted: boolean; seq: number | null } {
    const channelType: ChannelType = msg.channelType ?? 1
    const channelId = msg.channelId ?? msg.sender
    const routeOrder = msg.messageSeq ?? (
      Number(this.stmts.getRow<{ n: number | null }>(
        'SELECT MAX(message_seq) AS n FROM jobs WHERE channel_type = ? AND COALESCE(channel_id, sender) = ?',
        channelType,
        channelId,
      )?.n ?? 0) + 0.5
    )
    const metadataJson = msg.metadata ? JSON.stringify(msg.metadata) : null
    const res = this.stmts.run(
      `INSERT INTO jobs(
        message_id, event_id, sender, input, channel_type, channel_id, ambient, metadata, message_seq, route_order, received_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id) DO NOTHING`,
      msg.messageId,
      eventId,
      msg.sender,
      msg.text,
      channelType,
      channelId,
      msg.ambient ? 1 : 0,
      metadataJson,
      msg.messageSeq ?? null,
      routeOrder,
      nowMs,
    )
    const inserted = Number(res.changes) > 0
    return { inserted, seq: inserted ? Number(res.lastInsertRowid) : null }
  }

  // Read at most two successors and one overflow marker on the existing route index.
  // Recovery batches can already be queued before the runner observes its first turn.
  dispatchJob(seq: number): JobRow | null {
    const row = this.stmts.getRow<JobRow & { successors: string | null }>(
      `SELECT j.*, CASE WHEN j.channel_type = 1 AND j.state = 'queued' THEN (
         SELECT json_group_array(seq) FROM (
           SELECT q.seq FROM jobs q
           WHERE q.channel_type = j.channel_type AND COALESCE(q.channel_id, q.sender) = COALESCE(j.channel_id, j.sender)
             AND q.state IN ('queued','ready','running','sending')
             AND (q.route_order, q.seq) > (j.route_order, j.seq)
           ORDER BY q.route_order, q.seq LIMIT 3
         )
       ) END AS successors FROM jobs j WHERE j.seq = ?`, seq,
    )
    if (!row || !row.successors || row.successors === '[]') return row ?? null
    return { ...row, following: JSON.parse(row.successors) as number[] }
  }

  getJob(seq: number): JobRow | null {
    return this.stmts.getRow<JobRow>('SELECT * FROM jobs WHERE seq = ?', seq) ?? null
  }

  // One ordering defines both due work and future wake-ups. The scheduler
  // only needs routing metadata; the runner rereads the current row after dispatch.
  static readonly #headSql = `FROM jobs j
       WHERE j.state IN ('queued', 'ready') AND j.next_ms <= ?
         AND NOT EXISTS (
           SELECT 1 FROM json_each(?) lane
           WHERE json_extract(lane.value, '$[0]') = j.channel_type
             AND json_extract(lane.value, '$[1]') = COALESCE(j.channel_id, j.sender)
         )
         AND NOT EXISTS (
           SELECT 1 FROM inbox_routes r
           WHERE r.channel_type = j.channel_type
             AND r.channel_id = COALESCE(j.channel_id, j.sender)
             AND r.blocked = 1
         )
         AND NOT EXISTS (
           SELECT 1 FROM jobs prior
           WHERE prior.channel_type = j.channel_type
             AND COALESCE(prior.channel_id, prior.sender) = COALESCE(j.channel_id, j.sender)
             AND (prior.route_order < j.route_order OR (prior.route_order = j.route_order AND prior.seq < j.seq))
             AND prior.state IN ('queued', 'ready', 'running', 'sending')
         )
       ORDER BY j.next_ms ASC, j.seq ASC LIMIT 1`

  nextDueJob(nowMs: number, busyRoutes: readonly [ChannelType, string][] = []): JobRow | null {
    return this.stmts.getRow<JobRow>(
      `SELECT j.* ${RuntimeDb.#headSql}`, nowMs, JSON.stringify(busyRoutes),
    ) ?? null
  }

  nextScheduledJob(busyRoutes: readonly [ChannelType, string][] = []) {
    return this.stmts.getRow<Pick<JobRow, 'seq' | 'channel_type' | 'channel_id' | 'sender' | 'next_ms'>>(
      `SELECT j.seq, j.channel_type, j.channel_id, j.sender, j.next_ms ${RuntimeDb.#headSql}`,
      Number.MAX_SAFE_INTEGER, JSON.stringify(busyRoutes),
    ) ?? null
  }

  nextScheduledAt(busyRoutes: readonly [ChannelType, string][] = []): number | null {
    return this.nextScheduledJob(busyRoutes)?.next_ms ?? null
  }

  hasPendingJobs(): boolean {
    return (
      this.stmts.getRow("SELECT 1 FROM jobs WHERE state IN ('queued', 'ready', 'running', 'sending') LIMIT 1") !== undefined
      || this.stmts.getRow('SELECT 1 FROM inbox_staged LIMIT 1') !== undefined
    )
  }

  markJobRunning(seq: number, sessionId: string | null = null): boolean {
    return Number(this.stmts.run(
      "UPDATE jobs SET state = 'running', session_id = COALESCE(?, session_id) WHERE seq = ? AND state = 'queued'",
      sessionId,
      seq,
    ).changes) === 1
  }

  replaceRunningSession(seq: number, sessionId: string): boolean {
    return Number(this.stmts.run(
      "UPDATE jobs SET session_id = ? WHERE seq = ? AND state = 'running'", sessionId, seq,
    ).changes) === 1
  }

  markJobReady(seq: number, reply: string, metadata?: Record<string, unknown> | null): boolean {
    return Number(this.stmts.run(
      "UPDATE jobs SET state = 'ready', reply = ?, metadata = ? WHERE seq = ? AND state = 'running'",
      reply,
      metadata ? JSON.stringify(metadata) : null,
      seq,
    ).changes) === 1
  }

  // Reserve immediately before the native inbox mutation. A crash after
  // this point must leave an interrupted running row, never a fresh prompt.
  reserveSteer(seq: number, parent: number, sessionId: string): boolean {
    return Number(this.stmts.run(
      `UPDATE jobs AS j SET state = 'running', session_id = ?
       WHERE j.seq = ? AND j.state = 'queued' AND j.attempts = 0 AND j.result_id IS NULL
         AND EXISTS (SELECT 1 FROM jobs p WHERE p.seq = ? AND p.state = 'running'
           AND p.session_id = ? AND p.sender = j.sender AND p.channel_type = j.channel_type
           AND COALESCE(p.channel_id, p.sender) = COALESCE(j.channel_id, j.sender))
         AND NOT EXISTS (SELECT 1 FROM jobs q WHERE q.channel_type = j.channel_type
           AND COALESCE(q.channel_id, q.sender) = COALESCE(j.channel_id, j.sender)
           -- Match the jobs_route_order partial index before narrowing to pending work.
           AND q.state IN ('queued','ready','running','sending')
           AND q.state IN ('queued','ready') AND (q.route_order, q.seq) < (j.route_order, j.seq))`,
      sessionId, seq, parent, sessionId,
    ).changes) === 1
  }

  markJobSending(seq: number, merged?: readonly number[]): boolean {
    if (merged?.length) {
      return withTransaction(this.db, () => {
        if (!this.markJobSending(seq)) return false
        for (const id of merged) {
          if (!this.markJobSending(id)) throw new Error('steer_not_sendable')
        }
        return true
      })
    }
    return Number(this.stmts.run(
      `UPDATE jobs SET state = 'sending', attempts = attempts + 1
       WHERE seq = ? AND state IN ('queued','ready','running') AND attempts = 0 AND result_id IS NULL`, seq,
    ).changes) === 1
  }

  markJobSent(seq: number, resultId: string, merged: readonly number[] = []): void {
    const stmt = this.stmts.get(
      "UPDATE jobs SET state = 'sent', result_id = ?, input = '', reply = NULL, metadata = NULL WHERE seq = ? AND state IN ('queued','running','ready','sending')",
    )
    if (merged.length === 0) {
      stmt.run(resultId, seq)
      return
    }
    withTransaction(this.db, () => {
      for (const id of [seq, ...merged]) stmt.run(resultId, id)
    })
  }

  retryJob(seq: number, nextMs: number): void {
    this.stmts.run("UPDATE jobs SET state = 'ready', next_ms = ? WHERE seq = ? AND state IN ('queued','ready','sending')", nextMs, seq)
  }

  reviewJob(seq: number, issue: string, confirmedId?: string): void {
    this.stmts.run(
      `UPDATE jobs SET state = 'review', issue = ?, result_id = COALESCE(result_id, ?)
       WHERE seq = ? AND state IN ('queued','running','ready','sending')`,
      redactSecrets(issue), confirmedId || null, seq,
    )
  }

  // A send already in progress must retain its receipt or go to review.
  stopRouteJobs(type: ChannelType, address: string, exceptSeq = 0): number {
    return Number(this.stmts.run(
      `UPDATE jobs SET state = 'stopped', issue = 'stopped_by_user', input = '', reply = NULL, metadata = NULL
       WHERE channel_type = ? AND COALESCE(channel_id, sender) = ? AND seq <> ?
         AND state IN ('queued', 'ready', 'running', 'sending') AND state <> 'sending'`,
      type, address, exceptSeq,
    ).changes)
  }

  stopJob(seq: number, merged: readonly number[] = []): boolean {
    const stmt = this.stmts.get(`
      UPDATE jobs SET state = 'stopped', issue = 'stopped_by_user', input = '', reply = NULL, metadata = NULL
      WHERE seq = ? AND state IN ('queued', 'running', 'ready', 'sending')
    `)
    return withTransaction(this.db, () => {
      const stopped = Number(stmt.run(seq).changes) > 0
      if (stopped) {
        for (const id of merged) stmt.run(id)
      }
      return stopped
    })
  }

  ignoreJob(seq: number, issue: string): void {
    this.stmts.run(
      "UPDATE jobs SET state = 'ignored', issue = ?, input = '', reply = NULL, metadata = NULL WHERE seq = ? AND state IN ('queued','running','ready')",
      redactSecrets(issue),
      seq,
    )
  }

  // ---- Review queue helpers ----

  reviewCount(): number {
    return this.stmts.getRow<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM jobs WHERE state = 'review' ORDER BY seq DESC LIMIT ?)",
      REVIEW_COUNT_CAP,
    )!.n
  }

  listReviewJobs(options: ReviewListOptions = {}): ReviewJob[] {
    return this.listReviewPage(options).items
  }

  listReviewPage(options: ReviewListOptions = {}): { items: ReviewJob[]; nextBeforeSeq?: number } {
    const limit = Number.isInteger(options.limit) && (options.limit ?? 0) > 0 ? Math.min(options.limit!, REVIEW_COUNT_CAP) : 50
    const offset = Number.isInteger(options.offset) && (options.offset ?? 0) >= 0 ? options.offset! : 0
    const { beforeSeq } = options
    if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1)) throw new Error('invalid_review_seq')
    // Project only presence flags. Never materialize messages, attachments or receipts in the list.
    const rows = this.stmts.allRows<Pick<JobRow, 'seq' | 'message_id' | 'state' | 'attempts' | 'issue' | 'channel_type' | 'received_ms'> & {
      channel_id: string; has_input: number; has_result_id: number
    }>(
      `SELECT seq, message_id, state, attempts, issue, channel_type, COALESCE(channel_id, sender) AS channel_id, received_ms,
              typeof(input) = 'text' AND input <> '' AS has_input, COALESCE(result_id, '') <> '' AS has_result_id
       FROM jobs WHERE state = 'review' AND seq <= ? ORDER BY seq DESC LIMIT ? OFFSET ?`,
      beforeSeq === undefined ? Number.MAX_SAFE_INTEGER : beforeSeq - 1, limit, offset,
    )
    const items = rows.map((row) => {
      const hasResultId = row.has_result_id === 1
      const eligibility = isRequeueEligible(row, row.has_input === 1, hasResultId)
      return {
        seq: row.seq,
        messageId: row.message_id,
        channelType: row.channel_type,
        channelId: row.channel_id,
        issue: row.issue ? redactSecrets(row.issue) : 'review',
        attempts: row.attempts ?? 0,
        hasResultId,
        canRequeue: eligibility.eligible,
        receivedMs: row.received_ms ?? 0,
      }
    })
    // A sparse queue may require scanning the entire history to find one more
    // row. Offer a cursor on full pages and let the operator choose to look.
    const last = items.at(-1)
    return items.length === limit && last && last.seq > 1 ? { items, nextBeforeSeq: last.seq } : { items }
  }

  dismissReviewJob(seq: number, reason?: string): { ok: boolean; seq?: number; issue?: string; reason?: string } {
    if (!Number.isInteger(seq) || seq < 1) return { ok: false, reason: 'invalid_seq' }
    const safeReason = sanitizeReason(reason, 'dismissed_by_operator')
    const res = this.stmts.run(
      "UPDATE jobs SET state = 'ignored', issue = ?, input = '', reply = NULL, metadata = NULL WHERE seq = ? AND state = 'review'",
      safeReason,
      seq,
    )
    return Number(res.changes) > 0 ? { ok: true, seq, issue: safeReason } : { ok: false, reason: 'not_found_or_not_in_review' }
  }

  archiveReviewJob(seq: number, reason?: string): { ok: boolean; seq?: number; issue?: string; reason?: string } {
    if (!Number.isInteger(seq) || seq < 1) return { ok: false, reason: 'invalid_seq' }
    const safeReason = sanitizeReason(reason, 'archived_by_operator')
    const res = this.stmts.run(
      "UPDATE jobs SET state = 'ignored', issue = ?, input = '', reply = NULL, metadata = NULL WHERE seq = ? AND state = 'review'",
      safeReason,
      seq,
    )
    return Number(res.changes) > 0 ? { ok: true, seq, issue: safeReason } : { ok: false, reason: 'not_found_or_not_in_review' }
  }

  requeueReviewJob(seq: number): { ok: boolean; refused?: boolean; seq?: number; state?: JobState; reason?: string } {
    if (!Number.isInteger(seq) || seq < 1) return { ok: false, refused: true, reason: 'invalid_seq' }
    const row = this.getJob(seq)
    if (!row) return { ok: false, refused: true, reason: 'not_found' }
    const eligibility = isRequeueEligible(row, typeof row.input === 'string' && row.input.length > 0, Boolean(row.result_id))
    if (!eligibility.eligible) {
      return { ok: false, refused: true, reason: eligibility.reason, seq }
    }
    const res = this.stmts.run(
      "UPDATE jobs SET state = 'queued', issue = NULL, next_ms = 0 WHERE seq = ? AND state = 'review' AND attempts = 0 AND (result_id IS NULL OR result_id = '')",
      seq,
    )
    if (Number(res.changes) === 0) {
      return { ok: false, refused: true, reason: 'concurrent_state_change', seq }
    }
    return { ok: true, seq, state: 'queued' }
  }

  // ---- Card bindings & ACKs ----

  saveCardBinding(messageId: string, binding: string, expiresMs: number): void {
    this.stmts.run(
      `INSERT INTO card_bindings(message_id, binding, expires_ms, claimed) VALUES (?, ?, ?, 0)
       ON CONFLICT(message_id) DO UPDATE SET binding = excluded.binding, expires_ms = excluded.expires_ms, claimed = 0`,
      messageId,
      binding,
      expiresMs,
    )
  }

  getCardBinding(messageId: string): { message_id: string; binding: string; expires_ms: number; claimed: number } | null {
    return this.stmts.getRow('SELECT * FROM card_bindings WHERE message_id = ?', messageId) ?? null
  }

  queuePendingCardAck(eventId: string, batched = false): void {
    if (batched) {
      this.batch.queueCardAck(eventId)
      return
    }
    this.stmts.run('INSERT OR IGNORE INTO pending_card_acks(event_id) VALUES (?)', eventId)
  }

  completePendingCardAck(eventId: string): void {
    this.stmts.run('DELETE FROM pending_card_acks WHERE event_id = ?', eventId)
  }

  // ---- Inbox & recovery helpers ----

  inboxSeen(messageId: string): boolean {
    return this.stmts.getRow(
      'SELECT 1 FROM inbox_seen WHERE message_id = ? UNION ALL SELECT 1 FROM jobs WHERE message_id = ? LIMIT 1',
      messageId,
      messageId,
    ) !== undefined
  }

  markInboxSeen(messageId: string, batched = false): void {
    if (batched) {
      this.batch.queueInboxSeen(messageId)
      return
    }
    this.stmts.run('INSERT OR IGNORE INTO inbox_seen(message_id) VALUES (?)', messageId)
  }

  enrolInboxRoute(channelType: ChannelType, channelId: string, messageSeq: number, blocked = false, nowMs = Date.now()): InboxRouteRow | null {
    this.stmts.run(
      `INSERT INTO inbox_routes(channel_type, channel_id, floor_seq, checkpoint, blocked, checked_ms)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(channel_type, channel_id) DO NOTHING`,
      channelType,
      channelId,
      Math.max(0, messageSeq - 1),
      Math.max(0, messageSeq - 1),
      blocked ? 1 : 0,
      nowMs,
    )
    return this.stmts.getRow<InboxRouteRow>(
      'SELECT * FROM inbox_routes WHERE channel_type = ? AND channel_id = ?',
      channelType,
      channelId,
    ) ?? null
  }

  stageInbox(eventId: string, msg: { messageId: string; channelType: ChannelType; channelId: string; messageSeq: number }, live = false, questionKey: string | null = null): void {
    if (this.inboxSeen(msg.messageId)) return
    this.stmts.run(
      `INSERT INTO inbox_staged(message_id, channel_type, channel_id, message_seq, event_id, message, live, question_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(message_id) DO NOTHING`,
      msg.messageId,
      msg.channelType,
      msg.channelId,
      msg.messageSeq,
      eventId,
      JSON.stringify(msg),
      live ? 1 : 0,
      questionKey,
    )
  }

  stagedInbox(channelType: ChannelType, channelId: string): InboxStagedRow[] {
    return this.stmts.allRows<InboxStagedRow>(
      'SELECT * FROM inbox_staged WHERE channel_type = ? AND channel_id = ? ORDER BY message_seq, message_id LIMIT 250',
      channelType,
      channelId,
    )
  }

  queueMessageEventAck(eventId: string, messageId: string): boolean {
    if (!isDecimalInt64(eventId) || !isDecimalInt64(messageId)) return false
    const res = this.stmts.run(
      `INSERT INTO message_event_acks(event_id, message_id)
       SELECT ?, ? WHERE EXISTS (
         SELECT 1 FROM jobs WHERE message_id = ?
         UNION ALL SELECT 1 FROM inbox_staged WHERE message_id = ?
         UNION ALL SELECT 1 FROM inbox_seen WHERE message_id = ?
         UNION ALL SELECT 1 FROM inbox_event_discoveries WHERE message_id = ?
       ) ON CONFLICT(event_id) DO UPDATE SET message_id = excluded.message_id
         WHERE message_event_acks.message_id = excluded.message_id`,
      eventId,
      messageId,
      messageId,
      messageId,
      messageId,
      messageId,
    )
    return Number(res.changes) > 0
  }

  pendingMessageEventAcks(nowMs = Date.now()): string[] {
    return this.stmts.allRows<{ event_id: string }>(
      'SELECT event_id FROM message_event_acks WHERE acked = 0 AND retry_ms <= ? ORDER BY retry_ms, rowid LIMIT 20',
      nowMs,
    ).map((r) => r.event_id)
  }

  pendingCardAcks(after: number): Array<{ rowid: number; event_id: string }> {
    return this.stmts.allRows(
      'SELECT rowid, event_id FROM pending_card_acks WHERE rowid > ? ORDER BY rowid LIMIT 21',
      after,
    )
  }

  nextEventAckAt(cardRetryAt: number): number | null {
    const row = this.stmts.getRow<{ due: number | null }>(
      `SELECT MIN(due) AS due FROM (
         SELECT ? AS due WHERE EXISTS (SELECT 1 FROM pending_card_acks)
         UNION ALL SELECT MIN(retry_ms) FROM message_event_acks WHERE acked = 0
       )`,
      cardRetryAt,
    )
    return row?.due ?? null
  }

  setRecoveryPending(pending: boolean, nowMs = Date.now()): void {
    this.stmts.run(
      'UPDATE event_recovery SET ready = ?, started_at = ? WHERE id = 1',
      pending ? 0 : 1, pending ? Math.max(1, nowMs) : 0,
    )
  }

  /** Commit a consecutive prefix, its ACK obligations and its cursor together. */
  commitRecoveredEvents(
    events: readonly RecoveredEvent[],
    nowMs: number,
    onInserted?: (type: ChannelType, id: string, seq: number) => void,
  ): number {
    const last = events.at(-1)
    if (!last) return 0
    const added: { job: AddJobMessage; seq: number }[] = []
    const count = withTransaction(this.db, () => {
      let inserted = 0
      for (const event of events) {
        if (event.kind === 'message') {
          if (event.job) {
            const { seq } = this.addJob(event.id, event.job, nowMs)
            if (seq !== null) {
              inserted++
              if (onInserted) added.push({ job: event.job, seq })
            }
          }
          this.markInboxSeen(event.messageId)
          if (!this.queueMessageEventAck(event.id, event.messageId)) throw new Error('event_ack_conflict')
        } else if (event.kind === 'card') {
          this.queuePendingCardAck(event.id)
        }
      }
      this.stmts.run('UPDATE event_recovery SET bootstrap_cursor = ? WHERE id = 1', last.id)
      return inserted
    })
    for (const { job, seq } of added) onInserted?.(job.channelType ?? 1, job.channelId ?? job.sender, seq)
    return count
  }

  markMessageEventAcked(eventId: string, batched = false): void {
    if (!isDecimalInt64(eventId)) return
    if (batched) {
      this.batch.queueEventAck(eventId, 'acked')
      return
    }
    this.stmts.run('UPDATE message_event_acks SET acked = 1, attempt = 0, retry_ms = 0 WHERE event_id = ?', eventId)
  }

  markMessageEventAckFailed(eventId: string, nowMs = Date.now(), batched = false): void {
    if (!isDecimalInt64(eventId)) return
    if (batched) {
      this.batch.queueEventAck(eventId, 'failed', nowMs)
      return
    }
    this.stmts.run(
      `UPDATE message_event_acks
       SET retry_ms = ? + MIN(60000, 1000 * (1 << MIN(attempt, 6))), attempt = MIN(attempt + 1, 7)
       WHERE event_id = ? AND acked = 0`,
      nowMs,
      eventId,
    )
  }

  eventRecovery(): { ready: boolean; baseline: string; bootstrapCursor: string; failed: boolean; startedAt: number } {
    const row = this.stmts.getRow<{
      ready: number
      baseline: string
      bootstrap_cursor: string
      failed: number
      started_at: number
    }>('SELECT ready, baseline, bootstrap_cursor, failed, started_at FROM event_recovery WHERE id = 1')!
    return {
      ready: row.ready === 1,
      baseline: row.baseline,
      bootstrapCursor: row.bootstrap_cursor,
      failed: row.failed === 1,
      startedAt: row.started_at,
    }
  }

  directoryRecovery(): { startedAt: number; ready: boolean; completedAt: number; failed: boolean; listedAt: number; pendingGroups: number } {
    const row = this.stmts.getRow<{
      started_at: number
      ready: number
      completed_at: number
      failed: number
      listed_at: number
      pending_groups: number
    }>(
      `SELECT started_at, ready, completed_at, failed, listed_at,
         (SELECT COUNT(*) FROM directory_groups WHERE done = 0) AS pending_groups
       FROM directory_recovery WHERE id = 1`,
    )!
    return {
      startedAt: row.started_at,
      ready: row.ready === 1,
      completedAt: row.completed_at,
      failed: row.failed === 1,
      listedAt: row.listed_at,
      pendingGroups: row.pending_groups,
    }
  }

  recordDirectoryGroup(groupNo: string): boolean {
    if (!isDirectoryGroup(groupNo)) return false
    const res = this.stmts.run('INSERT OR IGNORE INTO directory_groups(group_no) VALUES (?)', groupNo)
    return Number(res.changes) > 0
  }

  checkUpgradeIdle(): UpgradeIdleCheck {
    const activeJobs = Number(
      this.stmts.getRow<{ total: number }>(
        "SELECT COUNT(*) AS total FROM jobs WHERE state IN ('queued', 'ready', 'running', 'sending')",
      )?.total ?? 0,
    )
    const pendingCardAcks = Number(
      this.stmts.getRow<{ total: number }>('SELECT COUNT(*) AS total FROM pending_card_acks')?.total ?? 0,
    )
    const unackedEventAcks = Number(
      this.stmts.getRow<{ total: number }>('SELECT COUNT(*) AS total FROM message_event_acks WHERE acked = 0')?.total ?? 0,
    )
    const blockingReasons: string[] = []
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

  backupAtomic(destinationDir: string, options: BackupOptions = {}): BackupResult {
    this.batch.flush()
    if (this.dbPath === ':memory:') {
      throw new Error('cannot_backup_memory_db')
    }
    return backupSqliteAtomic(this.dbPath, destinationDir, { prefix: 'runtime', ...options })
  }

  close(): void {
    if (this.#closed) return
    this.batch.close()
    this.stmts.clear()
    this.db.close()
    this.#closed = true
  }
}
