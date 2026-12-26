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
import type {
  ChannelOverride,
  ChannelSummary,
  ChannelType,
  JobState,
  ReviewJob,
} from '../../contracts/index.ts'
import {
  UNEXECUTED_REVIEW_ISSUES,
  isDecimalInt64,
  isDirectoryGroup,
  isValidChannelId,
  redactSecrets,
  validateChannelOverride,
} from '../../core/index.ts'
import { backupSqliteAtomic, type BackupOptions, type BackupResult } from './backup.ts'
import { BatchWriter, type BatchWriterOptions } from './batch-writer.ts'
import { StatementRegistry, configureWalPragmas, withTransaction } from './statement-registry.ts'

export const RUNTIME_SCHEMA_VERSION = '3.0.0'

export interface JobRow {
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

function isRequeueEligible(row: {
  state: string
  attempts: number
  result_id: string | null
  issue: string | null
  input: string
}): { eligible: boolean; reason: string } {
  if (row.state !== 'review') return { eligible: false, reason: 'not_in_review' }
  if (row.result_id !== null && row.result_id !== '') return { eligible: false, reason: 'already_sent' }
  if ((row.attempts ?? 0) > 0) return { eligible: false, reason: 'already_attempted' }
  const baseIssue = row.issue ? row.issue.split(':')[0]!.trim() : ''
  if (!baseIssue || !UNEXECUTED_REVIEW_ISSUES.has(baseIssue)) {
    return { eligible: false, reason: 'ambiguous_or_executed_issue' }
  }
  if (typeof row.input !== 'string' || row.input.length === 0) {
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
        last_ms INTEGER NOT NULL DEFAULT 0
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
      CREATE INDEX IF NOT EXISTS jobs_by_route
        ON jobs(channel_type, COALESCE(channel_id, sender), seq)
        WHERE state IN ('queued', 'ready', 'running', 'sending');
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

    this.stmts.run(
      'INSERT OR IGNORE INTO schema_version(id, version, applied_ms) VALUES (1, ?, ?)',
      RUNTIME_SCHEMA_VERSION,
      Date.now(),
    )
    this.stmts.run('INSERT OR IGNORE INTO event_recovery(id, started_at) VALUES (1, 0)')
    this.stmts.run('INSERT OR IGNORE INTO directory_recovery(id) VALUES (1)')
    // Move any in-flight jobs from a crashed process into review (no silent replay!).
    this.db.exec("UPDATE jobs SET state = 'review', issue = 'interrupted_' || state WHERE state IN ('running', 'sending')")
  }

  // ---- Conversations & sessions ----

  session(sender: string, idleMinutes = 0, now = Date.now(), rotate = false): { session_id: string; created: number } {
    return withTransaction(this.db, () => {
      const row = this.stmts.getRow<{ session_id: string; created: number; last_ms: number }>(
        'SELECT session_id, created, last_ms FROM conversations WHERE sender = ?',
        sender,
      )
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
          `INSERT INTO conversations(sender, session_id, created, last_ms) VALUES (?, ?, 0, ?)
           ON CONFLICT(sender) DO UPDATE SET session_id = excluded.session_id, created = 0, last_ms = excluded.last_ms`,
          sender,
          fresh,
          now,
        )
        return { session_id: fresh, created: 0 }
      }
      this.stmts.run('UPDATE conversations SET last_ms = ? WHERE sender = ?', now, sender)
      return { session_id: row.session_id, created: row.created }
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
      this.stmts.run(
        "UPDATE jobs SET state = 'review', issue = 'session_missing', input = '', reply = NULL, metadata = NULL WHERE session_id = ? AND state = 'ready'",
        sessionId,
      )
    })
  }

  sessionRoutes(): Array<{ id: string; route: string; updatedAt: number }> {
    return this.stmts.allRows<{ id: string; route: string; updatedAt: number }>(
      `SELECT id, route, MAX(updatedAt) AS updatedAt FROM (
         SELECT session_id AS id, sender AS route, last_ms AS updatedAt FROM conversations WHERE created = 1
         UNION ALL
         SELECT session_id AS id, sender AS route, last_ms AS updatedAt FROM conversation_history
       )
       GROUP BY id
       ORDER BY updatedAt DESC`,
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

  /**
   * One-shot idempotent backfill: restore any `sent` jobs whose `session_id`
   * was previously forgotten by premature `api-session/removed` events.
   */
  backfillSentSessions(): number {
    return withTransaction(this.db, () => {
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
      const known = new Set(this.knownSessions())
      let restored = 0
      const latestByRoute = new Map<string, { session_id: string; last_ms: number }>()
      for (const row of rows) {
        const route = `${row.channel_type}:${row.channel_id ?? row.sender}`
        if (!latestByRoute.has(route)) {
          latestByRoute.set(route, { session_id: row.session_id, last_ms: row.received_ms || Date.now() })
          continue
        }
        if (known.has(row.session_id)) continue
        known.add(row.session_id)
        this.stmts.run(
          'INSERT INTO conversation_history(sender, session_id, last_ms) VALUES (?, ?, ?)',
          route,
          row.session_id,
          row.received_ms || Date.now(),
        )
        restored += 1
      }
      for (const [route, latest] of latestByRoute) {
        const active = this.stmts.getRow<{ session_id: string; created: number }>(
          'SELECT session_id, created FROM conversations WHERE sender = ?',
          route,
        )
        if (!active) {
          this.stmts.run(
            'INSERT INTO conversations(sender, session_id, created, last_ms) VALUES (?, ?, 1, ?)',
            route,
            latest.session_id,
            latest.last_ms,
          )
          restored += 1
        } else if (active.session_id === latest.session_id && active.created === 0) {
          this.stmts.run(
            'UPDATE conversations SET created = 1 WHERE sender = ? AND session_id = ?',
            route,
            latest.session_id,
          )
          restored += 1
        } else if (active.session_id !== latest.session_id && !known.has(latest.session_id)) {
          known.add(latest.session_id)
          this.stmts.run(
            'INSERT INTO conversation_history(sender, session_id, last_ms) VALUES (?, ?, ?)',
            route,
            latest.session_id,
            latest.last_ms,
          )
          restored += 1
        }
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

  navigationNamesMap(): Map<string, string> {
    const rows = this.stmts.allRows<{ channel_type: number; address: string; name: string }>(
      'SELECT channel_type, address, name FROM channel_navigation_names',
    )
    return new Map(rows.map((r) => [`${r.channel_type}:${r.address}`, r.name]))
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

  getJob(seq: number): JobRow | null {
    return this.stmts.getRow<JobRow>('SELECT * FROM jobs WHERE seq = ?', seq) ?? null
  }

  nextDueJob(nowMs: number, busyRoutes: readonly [ChannelType, string][] = []): JobRow | null {
    const busyJson = JSON.stringify(busyRoutes)
    return this.stmts.getRow<JobRow>(
      `SELECT j.* FROM jobs j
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
       ORDER BY j.next_ms ASC, j.seq ASC LIMIT 1`,
      nowMs,
      busyJson,
    ) ?? null
  }

  /**
   * Returns the earliest future `next_ms` among runnable (unblocked, non-busy-lane)
   * pending jobs, or `null` when idle so the scheduler runs 0 SQL queries/sec.
   */
  nextScheduledAt(busyRoutes: readonly [ChannelType, string][] = []): number | null {
    const busyJson = JSON.stringify(busyRoutes)
    const row = this.stmts.getRow<{ next_at: number | null }>(
      `SELECT MIN(j.next_ms) AS next_at FROM jobs j
       WHERE j.state IN ('queued', 'ready')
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
         )`,
      busyJson,
    )
    return row && row.next_at !== null && row.next_at !== undefined ? Number(row.next_at) : null
  }

  hasPendingJobs(): boolean {
    return (
      this.stmts.getRow("SELECT 1 FROM jobs WHERE state IN ('queued', 'running', 'ready', 'sending') LIMIT 1") !== undefined
      || this.stmts.getRow('SELECT 1 FROM inbox_staged LIMIT 1') !== undefined
    )
  }

  markJobRunning(seq: number, sessionId: string | null = null): void {
    this.stmts.run(
      "UPDATE jobs SET state = 'running', session_id = COALESCE(?, session_id) WHERE seq = ?",
      sessionId,
      seq,
    )
  }

  markJobReady(seq: number, reply: string, metadata?: Record<string, unknown> | null): void {
    this.stmts.run(
      "UPDATE jobs SET state = 'ready', reply = ?, metadata = ? WHERE seq = ?",
      reply,
      metadata ? JSON.stringify(metadata) : null,
      seq,
    )
  }

  markJobSending(seq: number): void {
    this.stmts.run("UPDATE jobs SET state = 'sending', attempts = attempts + 1 WHERE seq = ?", seq)
  }

  markJobSent(seq: number, resultId: string, merged: readonly number[] = []): void {
    const stmt = this.stmts.get(
      "UPDATE jobs SET state = 'sent', result_id = ?, input = '', reply = NULL, metadata = NULL WHERE seq = ?",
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
    this.stmts.run("UPDATE jobs SET state = 'ready', next_ms = ? WHERE seq = ?", nextMs, seq)
  }

  reviewJob(seq: number, issue: string): void {
    this.stmts.run("UPDATE jobs SET state = 'review', issue = ? WHERE seq = ?", redactSecrets(issue), seq)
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
      "UPDATE jobs SET state = 'ignored', issue = ?, input = '', reply = NULL, metadata = NULL WHERE seq = ?",
      redactSecrets(issue),
      seq,
    )
  }

  // ---- Review queue helpers ----

  listReviewJobs(options: { readonly limit?: number; readonly offset?: number } = {}): ReviewJob[] {
    const limit = Number.isInteger(options.limit) && (options.limit ?? 0) > 0 ? Math.min(options.limit!, 200) : 50
    const offset = Number.isInteger(options.offset) && (options.offset ?? 0) >= 0 ? options.offset! : 0
    const rows = this.stmts.allRows<JobRow>(
      "SELECT * FROM jobs WHERE state = 'review' ORDER BY seq DESC LIMIT ? OFFSET ?",
      limit,
      offset,
    )
    return rows.map((row) => {
      const hasResultId = Boolean(row.result_id)
      const eligibility = isRequeueEligible(row)
      return {
        seq: row.seq,
        messageId: row.message_id,
        channelType: row.channel_type,
        channelId: row.channel_id ?? row.sender,
        issue: row.issue ? redactSecrets(row.issue) : 'review',
        attempts: row.attempts ?? 0,
        hasResultId,
        canRequeue: eligibility.eligible,
        receivedMs: row.received_ms ?? 0,
      }
    })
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
    const eligibility = isRequeueEligible(row)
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
        "SELECT COUNT(*) AS total FROM jobs WHERE state IN ('queued', 'running', 'ready', 'sending')",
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
    this.#closed = true
    this.batch.close()
    this.stmts.clear()
    this.db.close()
  }
}
