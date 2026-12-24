import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const BASE_SCHEMA_VERSION = '0.26.18'
export const CURRENT_SCHEMA_VERSION = '1.0.0'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeVersion(version) {
  if (typeof version !== 'string') return ''
  return version.trim().replace(/^v/, '')
}

export function compareVersions(a, b) {
  const pa = normalizeVersion(a).split('.').map(Number)
  const pb = normalizeVersion(b).split('.').map(Number)
  if (pa.length !== 3 || pb.length !== 3 || pa.some(n => !Number.isInteger(n) || n < 0) || pb.some(n => !Number.isInteger(n) || n < 0)) {
    throw new Error('invalid_schema_version')
  }
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1
  }
  return 0
}

function backupTimestamp(now = new Date()) {
  return now.toISOString().replace(/[-:.]/g, '')
}

function atomicWriteFile(filePath, content) {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = join(dir, `.${basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmpPath, filePath)
  } catch (error) {
    try { unlinkSync(tmpPath) } catch {}
    throw error
  }
}

export function createAtomicBackup(filePath, { backupDir, now = new Date(), sqliteSnapshot = false } = {}) {
  if (!existsSync(filePath)) return null
  const targetDir = backupDir ?? dirname(filePath)
  mkdirSync(targetDir, { recursive: true })
  const suffix = `${backupTimestamp(now)}-${randomBytes(4).toString('hex')}`
  const backupPath = join(targetDir, `${basename(filePath)}.bak-${suffix}`)
  const tmpPath = join(targetDir, `.${basename(filePath)}.bak-tmp-${process.pid}-${randomBytes(6).toString('hex')}`)

  try {
    if (sqliteSnapshot) {
      let snapDb
      try {
        snapDb = new DatabaseSync(filePath, { readOnly: true })
        const escaped = tmpPath.replace(/'/g, "''")
        snapDb.exec(`VACUUM INTO '${escaped}'`)
        snapDb.close()
        snapDb = undefined
      } catch {
        snapDb?.close()
        try { unlinkSync(tmpPath) } catch {}
        copyFileSync(filePath, tmpPath)
      }
    } else {
      copyFileSync(filePath, tmpPath)
    }
    renameSync(tmpPath, backupPath)
    return backupPath
  } catch (error) {
    try { unlinkSync(tmpPath) } catch {}
    throw error
  }
}

export function restoreBackup(backupPath, targetPath) {
  if (!backupPath || !existsSync(backupPath)) throw new Error('backup_not_found')
  const dir = dirname(targetPath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = join(dir, `.${basename(targetPath)}.restore-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    copyFileSync(backupPath, tmpPath)
    renameSync(tmpPath, targetPath)
  } catch (error) {
    try { unlinkSync(tmpPath) } catch {}
    throw error
  }
}

function applyV1ConfigDefaults(target) {
  if (!Object.hasOwn(target, 'channelOverrides')) {
    target.channelOverrides = {}
  } else if (!isPlainObject(target.channelOverrides)) {
    throw new Error('invalid_channel_overrides')
  }
  if (!Object.hasOwn(target, 'autoTranscribeVoice')) {
    target.autoTranscribeVoice = false
  } else if (typeof target.autoTranscribeVoice !== 'boolean') {
    throw new Error('invalid_auto_transcribe_voice')
  }
  if (!Object.hasOwn(target, 'proactiveRoutes')) {
    target.proactiveRoutes = []
  } else if (!Array.isArray(target.proactiveRoutes)) {
    throw new Error('invalid_proactive_routes')
  }
}

export const CONFIG_MIGRATIONS = Object.freeze([
  Object.freeze({
    from: BASE_SCHEMA_VERSION,
    to: CURRENT_SCHEMA_VERSION,
    migrate(config) {
      applyV1ConfigDefaults(config)
      if (Array.isArray(config.accounts)) {
        for (const account of config.accounts) {
          if (isPlainObject(account)) applyV1ConfigDefaults(account)
        }
      }
      config.schemaVersion = CURRENT_SCHEMA_VERSION
      return config
    },
  }),
])

export const SQLITE_MIGRATIONS = Object.freeze([
  Object.freeze({
    from: BASE_SCHEMA_VERSION,
    to: CURRENT_SCHEMA_VERSION,
    up(db) {
      const nowMs = Date.now()
      db.exec(`
        CREATE TABLE IF NOT EXISTS schema_version (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          version TEXT NOT NULL,
          applied_ms INTEGER NOT NULL,
          previous_version TEXT
        );
        CREATE TABLE IF NOT EXISTS migration_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          from_version TEXT,
          to_version TEXT NOT NULL,
          applied_ms INTEGER NOT NULL,
          status TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS channel_overrides (
          channel_id TEXT PRIMARY KEY NOT NULL,
          override_json TEXT NOT NULL,
          updated_ms INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS proactive_routes (
          route_id TEXT PRIMARY KEY NOT NULL,
          channel_type INTEGER NOT NULL,
          channel_id TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          config_json TEXT NOT NULL DEFAULT '{}',
          updated_ms INTEGER NOT NULL
        );
      `)
      db.prepare(`
        INSERT INTO schema_version (id, version, applied_ms, previous_version)
        VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          version = excluded.version,
          applied_ms = excluded.applied_ms,
          previous_version = excluded.previous_version
      `).run(CURRENT_SCHEMA_VERSION, nowMs, BASE_SCHEMA_VERSION)
      db.prepare(`
        INSERT INTO migration_history (from_version, to_version, applied_ms, status)
        VALUES (?, ?, ?, 'applied')
      `).run(BASE_SCHEMA_VERSION, CURRENT_SCHEMA_VERSION, nowMs)
    },
  }),
])

export function migrateConfig(config, {
  targetVersion = CURRENT_SCHEMA_VERSION,
  migrations = CONFIG_MIGRATIONS,
} = {}) {
  if (!isPlainObject(config)) throw new Error('invalid_config_object')
  const from = normalizeVersion(config.schemaVersion ?? BASE_SCHEMA_VERSION)
  const target = normalizeVersion(targetVersion)
  const cmp = compareVersions(from, target)
  if (cmp > 0) throw new Error('config_version_newer_than_supported')
  if (cmp === 0) {
    return { config: structuredClone(config), migrated: false, from, to: from, applied: [] }
  }

  let current = from
  const draft = structuredClone(config)
  const applied = []

  while (compareVersions(current, target) < 0) {
    const step = migrations.find(m =>
      compareVersions(m.from, current) <= 0
      && compareVersions(m.to, current) > 0
      && compareVersions(m.to, target) <= 0
    )
    if (!step) throw new Error(`missing_config_migration_${current}_to_${target}`)
    step.migrate(draft)
    const next = normalizeVersion(step.to)
    draft.schemaVersion = next
    applied.push({ from: current, to: next })
    current = next
  }

  return { config: draft, migrated: true, from, to: current, applied }
}

export function migrateConfigFile(configPath, {
  backupDir,
  now = new Date(),
  targetVersion = CURRENT_SCHEMA_VERSION,
  migrations = CONFIG_MIGRATIONS,
} = {}) {
  if (!existsSync(configPath)) throw new Error('config_file_not_found')

  let parsed
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch {
    const error = new Error('corrupted_config_file')
    error.rolledBack = false
    throw error
  }
  if (!isPlainObject(parsed)) {
    const error = new Error('corrupted_config_file')
    error.rolledBack = false
    throw error
  }

  const from = normalizeVersion(parsed.schemaVersion ?? BASE_SCHEMA_VERSION)
  const target = normalizeVersion(targetVersion)
  if (compareVersions(from, target) === 0) {
    return { migrated: false, backupPath: null, from, to: from, applied: [], config: parsed }
  }

  const backupPath = createAtomicBackup(configPath, { backupDir, now })
  try {
    const result = migrateConfig(parsed, { targetVersion: target, migrations })
    atomicWriteFile(configPath, JSON.stringify(result.config, null, 2) + '\n')
    return { ...result, backupPath }
  } catch (error) {
    if (backupPath) {
      try {
        restoreBackup(backupPath, configPath)
        error.rolledBack = true
      } catch (restoreError) {
        error.rolledBack = false
        error.restoreError = restoreError
      }
    }
    error.backupPath = backupPath
    throw error
  }
}

export function readSqliteSchemaVersion(db) {
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_version'").get()
  if (!table) return BASE_SCHEMA_VERSION
  const row = db.prepare('SELECT version FROM schema_version WHERE id = 1').get()
  return row?.version ? normalizeVersion(row.version) : BASE_SCHEMA_VERSION
}

export function migrateSqliteFile(dbPath, {
  backupDir,
  now = new Date(),
  targetVersion = CURRENT_SCHEMA_VERSION,
  migrations = SQLITE_MIGRATIONS,
} = {}) {
  if (!existsSync(dbPath)) throw new Error('sqlite_file_not_found')
  const target = normalizeVersion(targetVersion)

  let db
  let from
  try {
    db = new DatabaseSync(dbPath)
    from = readSqliteSchemaVersion(db)
  } catch {
    db?.close()
    const error = new Error('corrupted_sqlite_file')
    error.rolledBack = false
    throw error
  }

  const cmp = compareVersions(from, target)
  if (cmp > 0) {
    db.close()
    throw new Error('sqlite_version_newer_than_supported')
  }
  if (cmp === 0) {
    db.close()
    return { migrated: false, backupPath: null, from, to: from, applied: [] }
  }

  db.close()
  const backupPath = createAtomicBackup(dbPath, { backupDir, now, sqliteSnapshot: true })

  let current = from
  const applied = []
  let inTx = false
  try {
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA synchronous = FULL;')
    while (compareVersions(current, target) < 0) {
      const step = migrations.find(m =>
        compareVersions(m.from, current) <= 0
        && compareVersions(m.to, current) > 0
        && compareVersions(m.to, target) <= 0
      )
      if (!step) throw new Error(`missing_sqlite_migration_${current}_to_${target}`)
      db.exec('BEGIN IMMEDIATE')
      inTx = true
      step.up(db)
      db.exec('COMMIT')
      inTx = false
      const next = normalizeVersion(step.to)
      applied.push({ from: current, to: next })
      current = next
    }
    db.close()
    return { migrated: true, backupPath, from, to: current, applied }
  } catch (error) {
    if (inTx) {
      try { db?.exec('ROLLBACK') } catch {}
    }
    try { db?.close() } catch {}
    if (backupPath) {
      try {
        restoreBackup(backupPath, dbPath)
        error.rolledBack = true
      } catch (restoreError) {
        error.rolledBack = false
        error.restoreError = restoreError
      }
    }
    error.backupPath = backupPath
    throw error
  }
}

export function runMigrations({
  configPath,
  dbPath,
  backupDir,
  now = new Date(),
  targetVersion = CURRENT_SCHEMA_VERSION,
  configMigrations = CONFIG_MIGRATIONS,
  sqliteMigrations = SQLITE_MIGRATIONS,
} = {}) {
  const configResult = configPath
    ? migrateConfigFile(configPath, { backupDir, now, targetVersion, migrations: configMigrations })
    : null

  let sqliteResult = null
  if (dbPath) {
    try {
      sqliteResult = migrateSqliteFile(dbPath, { backupDir, now, targetVersion, migrations: sqliteMigrations })
    } catch (error) {
      if (configResult?.migrated && configResult.backupPath) {
        try {
          restoreBackup(configResult.backupPath, configPath)
          error.configRolledBack = true
        } catch (restoreError) {
          error.configRolledBack = false
          error.configRestoreError = restoreError
        }
      }
      throw error
    }
  }

  return { config: configResult, sqlite: sqliteResult }
}
