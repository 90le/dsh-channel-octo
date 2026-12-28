/**
 * Tier-1 unified registry.sqlite store.
 *
 * Stores:
 *   - server_config
 *   - accounts (NO assistants table; NO raw bot tokens!)
 *   - proactive_routes
 *   - proactive_ledger (proactive_idempotency + proactive_rate_events):
 *     durable SQLite sliding-window rate limits, 24h idempotency keys,
 *     and in-flight claims that survive restarts.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  AccountRecordSchema,
  OFFICIAL_OCTO_API,
  ProactiveRouteSchema,
  type AccountRecord,
  type ChannelType,
  type ProactiveRoute,
  type QuietHours,
} from '../../contracts/index.ts'
import { routeKey } from '../../core/index.ts'
import { backupSqliteAtomic, type BackupOptions, type BackupResult } from './backup.ts'
import { StatementRegistry, configureWalPragmas, withTransaction } from './statement-registry.ts'

export const REGISTRY_SCHEMA_VERSION = '3.0.0'
export const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,160}$/

export interface ServerConfigRecord {
  readonly endpoint: string
  readonly pendingEndpoint: string
  readonly revision: string
  readonly updatedMs: number
}

export interface StoredAccountEntry {
  readonly account: AccountRecord
  readonly revision: string
  readonly createdMs: number
  readonly updatedMs: number
}

export interface StoredProactiveRoute extends ProactiveRoute {
  readonly routeId: string
  readonly accountId: string
  readonly revoked: boolean
  readonly updatedMs: number
}

export type ProactiveClaimResult =
  | { readonly allowed: true; readonly route: StoredProactiveRoute; readonly idempotencyKey: string }
  | {
      readonly allowed: false
      readonly reason:
        | 'invalid_route'
        | 'invalid_idempotency_key'
        | 'route_unregistered'
        | 'route_revoked'
        | 'route_disabled'
        | 'duplicate_idempotency_key'
        | 'quiet_hours'
        | 'rate_limited'
      readonly retryAfterMs?: number
    }

function makeRouteId(accountId: string, channelType: ChannelType, channelId: string): string {
  return `${accountId}:${routeKey(channelType, channelId)}`
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

export function isInQuietHours(quietHours: QuietHours | null | undefined, nowMs = Date.now()): boolean {
  if (!quietHours) return false
  const start = parseMinutes(quietHours.start)
  const end = parseMinutes(quietHours.end)
  if (start === end) return false
  const local = new Date(nowMs + quietHours.timezoneOffsetMinutes * 60_000)
  const current = local.getUTCHours() * 60 + local.getUTCMinutes()
  if (start < end) return current >= start && current < end
  return current >= start || current < end
}

export class RegistryDb {
  readonly db: DatabaseSync
  readonly stmts: StatementRegistry
  readonly dbPath: string
  #closed = false

  constructor(dbPath: string) {
    this.dbPath = dbPath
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
  }

  #initSchema(): void {
    configureWalPragmas(this.db)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        version TEXT NOT NULL,
        applied_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS server_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        endpoint TEXT NOT NULL,
        pending_endpoint TEXT NOT NULL,
        revision TEXT NOT NULL,
        updated_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY NOT NULL,
        label TEXT NOT NULL,
        bot_uid TEXT NOT NULL,
        space_id TEXT,
        bot_kind TEXT NOT NULL CHECK (bot_kind IN ('user', 'app')),
        secret_ref TEXT,
        cwd TEXT NOT NULL,
        transport TEXT NOT NULL CHECK (transport IN ('websocket', 'events')),
        enabled INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL,
        revision TEXT NOT NULL,
        created_ms INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL,
        UNIQUE(bot_uid)
      );

      CREATE TABLE IF NOT EXISTS proactive_routes (
        route_id TEXT PRIMARY KEY NOT NULL,
        account_id TEXT NOT NULL,
        channel_type INTEGER NOT NULL CHECK (channel_type IN (1, 2, 5)),
        channel_id TEXT NOT NULL,
        label TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        revoked INTEGER NOT NULL DEFAULT 0,
        rate_limit_max INTEGER NOT NULL CHECK (rate_limit_max >= 1 AND rate_limit_max <= 1000),
        rate_limit_window_ms INTEGER NOT NULL CHECK (rate_limit_window_ms >= 1000 AND rate_limit_window_ms <= 86400000),
        quiet_hours_json TEXT,
        updated_ms INTEGER NOT NULL,
        UNIQUE(account_id, channel_type, channel_id)
      );

      CREATE TABLE IF NOT EXISTS proactive_idempotency (
        idempotency_key TEXT PRIMARY KEY NOT NULL,
        account_id TEXT NOT NULL,
        route_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('in_flight', 'sent', 'failed')),
        created_ms INTEGER NOT NULL,
        expires_ms INTEGER NOT NULL,
        completed_ms INTEGER,
        delivered_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS proactive_idempotency_expires
        ON proactive_idempotency(expires_ms);

      CREATE TABLE IF NOT EXISTS proactive_rate_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id TEXT NOT NULL,
        route_id TEXT NOT NULL,
        created_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS proactive_rate_events_window
        ON proactive_rate_events(account_id, route_id, created_ms);
    `)

    const now = Date.now()
    this.stmts.run(
      'INSERT OR IGNORE INTO schema_version(id, version, applied_ms) VALUES (1, ?, ?)',
      REGISTRY_SCHEMA_VERSION,
      now,
    )
    this.stmts.run(
      'INSERT OR IGNORE INTO server_config(id, endpoint, pending_endpoint, revision, updated_ms) VALUES (1, ?, ?, ?, ?)',
      OFFICIAL_OCTO_API,
      OFFICIAL_OCTO_API,
      randomUUID(),
      now,
    )
  }

  getServerConfig(): ServerConfigRecord {
    const row = this.stmts.getRow<{
      endpoint: string
      pending_endpoint: string
      revision: string
      updated_ms: number
    }>('SELECT endpoint, pending_endpoint, revision, updated_ms FROM server_config WHERE id = 1')
    if (!row) {
      throw new Error('server_config_missing')
    }
    return {
      endpoint: row.endpoint,
      pendingEndpoint: row.pending_endpoint,
      revision: row.revision,
      updatedMs: row.updated_ms,
    }
  }

  saveServerConfig(input: {
    readonly endpoint: string
    readonly pendingEndpoint?: string
    readonly expectedRevision?: string
    readonly nowMs?: number
  }): ServerConfigRecord {
    const now = input.nowMs ?? Date.now()
    const nextRevision = randomUUID()
    const pending = input.pendingEndpoint ?? input.endpoint
    return withTransaction(this.db, () => {
      const current = this.getServerConfig()
      if (input.expectedRevision !== undefined && current.revision !== input.expectedRevision) {
        const err = new Error('settings_changed')
        ;(err as Error & { code: string }).code = 'settings_changed'
        throw err
      }
      this.stmts.run(
        'UPDATE server_config SET endpoint = ?, pending_endpoint = ?, revision = ?, updated_ms = ? WHERE id = 1',
        input.endpoint,
        pending,
        nextRevision,
        now,
      )
      return {
        endpoint: input.endpoint,
        pendingEndpoint: pending,
        revision: nextRevision,
        updatedMs: now,
      }
    })
  }

  #rowToAccount(row: Record<string, unknown>): StoredAccountEntry {
    const parsedConfig = JSON.parse(String(row['config_json'] ?? '{}')) as Record<string, unknown>
    const record = AccountRecordSchema.parse({
      ...parsedConfig,
      id: row['id'],
      label: row['label'],
      botUid: row['bot_uid'],
      spaceId: row['space_id'] ?? null,
      botKind: row['bot_kind'],
      ...(row['secret_ref'] ? { secretRef: row['secret_ref'] } : {}),
      cwd: row['cwd'],
      transport: row['transport'],
      enabled: Number(row['enabled']) === 1,
    })
    return {
      account: record,
      revision: String(row['revision']),
      createdMs: Number(row['created_ms']),
      updatedMs: Number(row['updated_ms']),
    }
  }

  listAccounts(): StoredAccountEntry[] {
    const rows = this.stmts.allRows<Record<string, unknown>>(
      'SELECT * FROM accounts ORDER BY created_ms ASC, id ASC',
    )
    return rows.map((row) => this.#rowToAccount(row))
  }

  getAccount(id: string): StoredAccountEntry | null {
    const row = this.stmts.getRow<Record<string, unknown>>('SELECT * FROM accounts WHERE id = ?', id)
    return row ? this.#rowToAccount(row) : null
  }

  upsertAccount(
    input: AccountRecord,
    options: { readonly expectedRevision?: string; readonly nowMs?: number } = {},
  ): StoredAccountEntry {
    // Defense in depth: strictly validate and never persist raw token fields.
    const record = AccountRecordSchema.parse(input)
    const now = options.nowMs ?? Date.now()
    const nextRevision = randomUUID()
    const configJson = JSON.stringify({
      provider: record.provider,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
      permission: record.permission,
      agentPreset: record.agentPreset,
      toolScope: record.toolScope,
      senderPolicy: record.senderPolicy,
      allowedUids: record.allowedUids,
      channelPolicy: record.channelPolicy,
      allowedGroupIds: record.allowedGroupIds,
      allowedThreadIds: record.allowedThreadIds,
      mentionPolicy: record.mentionPolicy,
      threadRuleMode: record.threadRuleMode,
      progress: record.progress,
      progressDetail: record.progressDetail,
      progressExpansion: record.progressExpansion,
      timeoutMs: record.timeoutMs,
      maxConcurrentTurns: record.maxConcurrentTurns,
      idleMinutes: record.idleMinutes,
      sendMode: record.sendMode,
      dmCommands: record.dmCommands,
      groupCommands: record.groupCommands,
      allowFiles: record.allowFiles,
      autoTranscribeVoice: record.autoTranscribeVoice,
    })

    return withTransaction(this.db, () => {
      const existing = this.stmts.getRow<{ revision: string; created_ms: number }>(
        'SELECT revision, created_ms FROM accounts WHERE id = ?',
        record.id,
      )
      if (existing && options.expectedRevision !== undefined && existing.revision !== options.expectedRevision) {
        const err = new Error('account_changed')
        ;(err as Error & { code: string }).code = 'account_changed'
        throw err
      }
      const createdMs = existing?.created_ms ?? now
      this.stmts.run(
        `INSERT INTO accounts(
          id, label, bot_uid, space_id, bot_kind, secret_ref, cwd, transport, enabled, config_json, revision, created_ms, updated_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          label = excluded.label,
          bot_uid = excluded.bot_uid,
          space_id = excluded.space_id,
          bot_kind = excluded.bot_kind,
          secret_ref = excluded.secret_ref,
          cwd = excluded.cwd,
          transport = excluded.transport,
          enabled = excluded.enabled,
          config_json = excluded.config_json,
          revision = excluded.revision,
          updated_ms = excluded.updated_ms`,
        record.id,
        record.label,
        record.botUid,
        record.spaceId,
        record.botKind,
        record.secretRef ?? null,
        record.cwd,
        record.transport,
        record.enabled ? 1 : 0,
        configJson,
        nextRevision,
        createdMs,
        now,
      )
      return { account: record, revision: nextRevision, createdMs, updatedMs: now }
    })
  }

  deleteAccount(id: string): boolean {
    const res = this.stmts.run('DELETE FROM accounts WHERE id = ?', id)
    return Number(res.changes) > 0
  }

  #rowToProactiveRoute(row: Record<string, unknown>): StoredProactiveRoute {
    const quietHours = row['quiet_hours_json']
      ? (JSON.parse(String(row['quiet_hours_json'])) as QuietHours)
      : null
    return {
      routeId: String(row['route_id']),
      accountId: String(row['account_id']),
      channel_type: Number(row['channel_type']) as ChannelType,
      channel_id: String(row['channel_id']),
      label: row['label'] !== null && row['label'] !== undefined ? String(row['label']) : null,
      enabled: Number(row['enabled']) === 1,
      revoked: Number(row['revoked']) === 1,
      rateLimit: {
        max: Number(row['rate_limit_max']),
        windowMs: Number(row['rate_limit_window_ms']),
      },
      quietHours,
      updatedMs: Number(row['updated_ms']),
    }
  }

  upsertProactiveRoute(accountId: string, input: ProactiveRoute, nowMs = Date.now()): StoredProactiveRoute {
    const route = ProactiveRouteSchema.parse(input)
    const routeId = makeRouteId(accountId, route.channel_type, route.channel_id)
    const quietJson = route.quietHours ? JSON.stringify(route.quietHours) : null
    this.stmts.run(
      `INSERT INTO proactive_routes(
        route_id, account_id, channel_type, channel_id, label, enabled, revoked,
        rate_limit_max, rate_limit_window_ms, quiet_hours_json, updated_ms
      ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
      ON CONFLICT(account_id, channel_type, channel_id) DO UPDATE SET
        label = excluded.label,
        enabled = excluded.enabled,
        revoked = 0,
        rate_limit_max = excluded.rate_limit_max,
        rate_limit_window_ms = excluded.rate_limit_window_ms,
        quiet_hours_json = excluded.quiet_hours_json,
        updated_ms = excluded.updated_ms`,
      routeId,
      accountId,
      route.channel_type,
      route.channel_id,
      route.label ?? null,
      route.enabled ? 1 : 0,
      route.rateLimit.max,
      route.rateLimit.windowMs,
      quietJson,
      nowMs,
    )
    return {
      routeId,
      accountId,
      channel_type: route.channel_type,
      channel_id: route.channel_id,
      label: route.label ?? null,
      enabled: route.enabled,
      revoked: false,
      rateLimit: route.rateLimit,
      quietHours: route.quietHours ?? null,
      updatedMs: nowMs,
    }
  }

  getProactiveRoute(accountId: string, channelType: ChannelType, channelId: string): StoredProactiveRoute | null {
    const row = this.stmts.getRow<Record<string, unknown>>(
      'SELECT * FROM proactive_routes WHERE account_id = ? AND channel_type = ? AND channel_id = ?',
      accountId,
      channelType,
      channelId,
    )
    return row ? this.#rowToProactiveRoute(row) : null
  }

  listProactiveRoutes(accountId: string): StoredProactiveRoute[] {
    const rows = this.stmts.allRows<Record<string, unknown>>(
      'SELECT * FROM proactive_routes WHERE account_id = ? ORDER BY updated_ms DESC, route_id ASC',
      accountId,
    )
    return rows.map((row) => this.#rowToProactiveRoute(row))
  }

  setProactiveRouteEnabled(accountId: string, channelType: ChannelType, channelId: string, enabled: boolean, nowMs = Date.now()): boolean {
    const res = this.stmts.run(
      'UPDATE proactive_routes SET enabled = ?, updated_ms = ? WHERE account_id = ? AND channel_type = ? AND channel_id = ? AND revoked = 0',
      enabled ? 1 : 0,
      nowMs,
      accountId,
      channelType,
      channelId,
    )
    return Number(res.changes) > 0
  }

  revokeProactiveRoute(accountId: string, channelType: ChannelType, channelId: string, nowMs = Date.now()): boolean {
    const res = this.stmts.run(
      'UPDATE proactive_routes SET revoked = 1, enabled = 0, updated_ms = ? WHERE account_id = ? AND channel_type = ? AND channel_id = ?',
      nowMs,
      accountId,
      channelType,
      channelId,
    )
    return Number(res.changes) > 0
  }

  deleteProactiveRoute(accountId: string, channelType: ChannelType, channelId: string): boolean {
    return withTransaction(this.db, () => {
      const routeId = makeRouteId(accountId, channelType, channelId)
      this.stmts.run('DELETE FROM proactive_rate_events WHERE account_id = ? AND route_id = ?', accountId, routeId)
      const res = this.stmts.run(
        'DELETE FROM proactive_routes WHERE account_id = ? AND channel_type = ? AND channel_id = ?',
        accountId,
        channelType,
        channelId,
      )
      return Number(res.changes) > 0
    })
  }

  /**
   * Atomically claims an idempotency key and sliding-window rate-limit slot in SQLite.
   * Survives restarts so duplicate pushes and rate-limit resets cannot happen.
   */
  claimProactivePush(input: {
    readonly accountId: string
    readonly channelType: ChannelType
    readonly channelId: string
    readonly idempotencyKey: string
    readonly nowMs?: number
    readonly ttlMs?: number
  }): ProactiveClaimResult {
    if (typeof input.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
      return { allowed: false, reason: 'invalid_idempotency_key' }
    }
    let routeId: string
    try {
      routeId = makeRouteId(input.accountId, input.channelType, input.channelId)
    } catch {
      return { allowed: false, reason: 'invalid_route' }
    }

    const nowMs = input.nowMs ?? Date.now()
    const ttlMs = input.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS

    return withTransaction(this.db, () => {
      // Prune expired idempotency keys first.
      this.stmts.run('DELETE FROM proactive_idempotency WHERE expires_ms <= ?', nowMs)

      const route = this.getProactiveRoute(input.accountId, input.channelType, input.channelId)
      if (!route) return { allowed: false, reason: 'route_unregistered' }
      if (route.revoked) return { allowed: false, reason: 'route_revoked' }
      if (!route.enabled) return { allowed: false, reason: 'route_disabled' }

      const existingKey = this.stmts.getRow<{ status: string; expires_ms: number }>(
        'SELECT status, expires_ms FROM proactive_idempotency WHERE idempotency_key = ?',
        input.idempotencyKey,
      )
      if (existingKey && existingKey.expires_ms > nowMs) {
        return { allowed: false, reason: 'duplicate_idempotency_key' }
      }

      if (isInQuietHours(route.quietHours, nowMs)) {
        return { allowed: false, reason: 'quiet_hours' }
      }

      const cutoff = nowMs - route.rateLimit.windowMs
      this.stmts.run(
        'DELETE FROM proactive_rate_events WHERE account_id = ? AND route_id = ? AND created_ms <= ?',
        input.accountId,
        routeId,
        cutoff,
      )
      const bucketRow = this.stmts.getRow<{ cnt: number; oldest: number | null }>(
        'SELECT COUNT(*) AS cnt, MIN(created_ms) AS oldest FROM proactive_rate_events WHERE account_id = ? AND route_id = ? AND created_ms > ?',
        input.accountId,
        routeId,
        cutoff,
      )
      const count = Number(bucketRow?.cnt ?? 0)
      if (count >= route.rateLimit.max) {
        const oldest = Number(bucketRow?.oldest ?? nowMs)
        const retryAfterMs = Math.max(0, oldest + route.rateLimit.windowMs - nowMs)
        return { allowed: false, reason: 'rate_limited', retryAfterMs }
      }

      // Reserve both the idempotency claim and rate-limit slot atomically.
      this.stmts.run(
        `INSERT INTO proactive_idempotency(idempotency_key, account_id, route_id, status, created_ms, expires_ms, delivered_count)
         VALUES (?, ?, ?, 'in_flight', ?, ?, 0)`,
        input.idempotencyKey,
        input.accountId,
        routeId,
        nowMs,
        nowMs + ttlMs,
      )
      this.stmts.run(
        'INSERT INTO proactive_rate_events(account_id, route_id, created_ms) VALUES (?, ?, ?)',
        input.accountId,
        routeId,
        nowMs,
      )

      return { allowed: true, route, idempotencyKey: input.idempotencyKey }
    })
  }

  completeProactivePush(idempotencyKey: string, deliveredCount = 1, nowMs = Date.now()): void {
    this.stmts.run(
      `UPDATE proactive_idempotency SET status = 'sent', completed_ms = ?, delivered_count = ?
       WHERE idempotency_key = ?`,
      nowMs,
      Math.max(0, Math.floor(deliveredCount)),
      idempotencyKey,
    )
  }

  failProactivePush(idempotencyKey: string, nowMs = Date.now()): void {
    // Retain the idempotency key so uncertain outbound sends never auto-replay.
    this.stmts.run(
      `UPDATE proactive_idempotency SET status = 'failed', completed_ms = ?
       WHERE idempotency_key = ?`,
      nowMs,
      idempotencyKey,
    )
  }

  /**
   * Release ONLY a pre-send in-flight claim (e.g. permission denied before delivery).
   */
  releaseProactiveClaim(idempotencyKey: string): boolean {
    return withTransaction(this.db, () => {
      const row = this.stmts.getRow<{ account_id: string; route_id: string; created_ms: number; status: string }>(
        'SELECT account_id, route_id, created_ms, status FROM proactive_idempotency WHERE idempotency_key = ?',
        idempotencyKey,
      )
      if (!row || row.status !== 'in_flight') return false
      this.stmts.run('DELETE FROM proactive_idempotency WHERE idempotency_key = ?', idempotencyKey)
      this.stmts.run(
        `DELETE FROM proactive_rate_events WHERE id = (
          SELECT id FROM proactive_rate_events
          WHERE account_id = ? AND route_id = ? AND created_ms = ?
          ORDER BY id DESC LIMIT 1
        )`,
        row.account_id,
        row.route_id,
        row.created_ms,
      )
      return true
    })
  }

  pruneProactiveLedger(nowMs = Date.now()): { removedKeys: number; removedRateEvents: number } {
    return withTransaction(this.db, () => {
      const keys = this.stmts.run('DELETE FROM proactive_idempotency WHERE expires_ms <= ?', nowMs)
      const events = this.stmts.run('DELETE FROM proactive_rate_events WHERE created_ms <= ?', nowMs - 86_400_000)
      return {
        removedKeys: Number(keys.changes),
        removedRateEvents: Number(events.changes),
      }
    })
  }

  backupAtomic(destinationDir: string, options: BackupOptions = {}): BackupResult {
    if (this.dbPath === ':memory:') {
      throw new Error('cannot_backup_memory_db')
    }
    return backupSqliteAtomic(this.dbPath, destinationDir, { prefix: 'registry', ...options })
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.stmts.clear()
    this.db.close()
  }
}
