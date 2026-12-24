import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  BASE_SCHEMA_VERSION,
  CURRENT_SCHEMA_VERSION,
  compareVersions,
  migrateConfig,
  migrateConfigFile,
  migrateSqliteFile,
  readSqliteSchemaVersion,
  runMigrations,
} from '../src/migrations.js'

function withTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-octo-migrations-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('compareVersions compares semantic versions and rejects invalid inputs', () => {
  assert.equal(compareVersions('v0.26.18', '1.0.0'), -1)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('1.1.0', '1.0.9'), 1)
  assert.throws(() => compareVersions('invalid', '1.0.0'), /^Error: invalid_schema_version$/)
})

test('migrateConfig upgrades v0.26.18 -> v1.0.0 and is idempotent', () => {
  const legacy = {
    version: 1,
    accounts: [{ id: 'acc-1', label: 'Primary', dmCommands: 'safe' }],
  }
  const first = migrateConfig(legacy)
  assert.equal(first.migrated, true)
  assert.equal(first.from, BASE_SCHEMA_VERSION)
  assert.equal(first.to, CURRENT_SCHEMA_VERSION)
  assert.equal(first.config.schemaVersion, '1.0.0')
  assert.deepEqual(first.config.channelOverrides, {})
  assert.equal(first.config.autoTranscribeVoice, false)
  assert.deepEqual(first.config.proactiveRoutes, [])
  assert.deepEqual(first.config.accounts[0].channelOverrides, {})
  assert.equal(first.config.accounts[0].autoTranscribeVoice, false)
  assert.deepEqual(first.config.accounts[0].proactiveRoutes, [])
  // Legacy object not mutated
  assert.equal(Object.hasOwn(legacy, 'channelOverrides'), false)

  // Idempotent second run
  const second = migrateConfig(first.config)
  assert.equal(second.migrated, false)
  assert.deepEqual(second.applied, [])
  assert.deepEqual(second.config, first.config)
})

test('migrateConfigFile creates timestamped atomic backup and rolls back on error', t => {
  const dir = withTempDir(t)
  const configPath = join(dir, 'config.json')
  const originalContent = JSON.stringify({ accounts: [{ id: 'a1', label: 'Bot' }] }, null, 2)
  writeFileSync(configPath, originalContent, 'utf8')

  const result = migrateConfigFile(configPath, { now: new Date('2026-12-24T08:00:00.000Z') })
  assert.equal(result.migrated, true)
  assert.ok(result.backupPath && existsSync(result.backupPath))
  assert.match(result.backupPath, /config\.json\.bak-20261224T080000000Z-/)
  assert.equal(readFileSync(result.backupPath, 'utf8'), originalContent)

  const migrated = JSON.parse(readFileSync(configPath, 'utf8'))
  assert.equal(migrated.schemaVersion, '1.0.0')
  assert.deepEqual(migrated.channelOverrides, {})
  assert.equal(migrated.autoTranscribeVoice, false)
  assert.deepEqual(migrated.proactiveRoutes, [])

  // Second run is a no-op with no new backup
  const rerun = migrateConfigFile(configPath)
  assert.equal(rerun.migrated, false)
  assert.equal(rerun.backupPath, null)

  // Rollback on migration failure
  const failingPath = join(dir, 'failing.json')
  const failingOriginal = JSON.stringify({ accounts: [{ id: 'a2' }] })
  writeFileSync(failingPath, failingOriginal, 'utf8')
  let caught
  try {
    migrateConfigFile(failingPath, {
      migrations: [{
        from: '0.26.18',
        to: '1.0.0',
        migrate() { throw new Error('boom_migration') },
      }],
    })
  } catch (error) {
    caught = error
  }
  assert.ok(caught)
  assert.equal(caught.message, 'boom_migration')
  assert.equal(caught.rolledBack, true)
  assert.ok(existsSync(caught.backupPath))
  assert.equal(readFileSync(failingPath, 'utf8'), failingOriginal)

  // Corrupted JSON is rejected cleanly
  const badPath = join(dir, 'corrupted.json')
  writeFileSync(badPath, '{not json', 'utf8')
  assert.throws(() => migrateConfigFile(badPath), /^Error: corrupted_config_file$/)
})

test('migrateSqliteFile creates schema_version + v1 tables, backs up, is idempotent, and rolls back on failure', t => {
  const dir = withTempDir(t)
  const dbPath = join(dir, 'channel.sqlite')

  const init = new DatabaseSync(dbPath)
  init.exec(`
    CREATE TABLE binding (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL);
    INSERT INTO binding VALUES (1, 'bot-1');
  `)
  assert.equal(readSqliteSchemaVersion(init), BASE_SCHEMA_VERSION)
  init.close()

  const result = migrateSqliteFile(dbPath, { now: new Date('2026-12-24T08:00:00.000Z') })
  assert.equal(result.migrated, true)
  assert.equal(result.from, '0.26.18')
  assert.equal(result.to, '1.0.0')
  assert.ok(result.backupPath && existsSync(result.backupPath))

  const verify = new DatabaseSync(dbPath)
  assert.equal(readSqliteSchemaVersion(verify), '1.0.0')
  assert.equal(verify.prepare('SELECT identity FROM binding WHERE id=1').get().identity, 'bot-1')
  const tables = new Set(verify.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name))
  assert.ok(tables.has('schema_version'))
  assert.ok(tables.has('migration_history'))
  assert.ok(tables.has('channel_overrides'))
  assert.ok(tables.has('proactive_routes'))
  verify.close()

  // Idempotent rerun
  const rerun = migrateSqliteFile(dbPath)
  assert.equal(rerun.migrated, false)
  assert.equal(rerun.backupPath, null)

  // Rollback on failing SQLite migration
  const failDbPath = join(dir, 'fail.sqlite')
  const failInit = new DatabaseSync(failDbPath)
  failInit.exec('CREATE TABLE keep_me (id INTEGER PRIMARY KEY); INSERT INTO keep_me VALUES (42);')
  failInit.close()

  let caught
  try {
    migrateSqliteFile(failDbPath, {
      migrations: [{
        from: '0.26.18',
        to: '1.0.0',
        up(db) {
          db.exec('CREATE TABLE partial_table (id INTEGER);')
          throw new Error('sqlite_step_failed')
        },
      }],
    })
  } catch (error) {
    caught = error
  }
  assert.ok(caught)
  assert.equal(caught.message, 'sqlite_step_failed')
  assert.equal(caught.rolledBack, true)

  const afterRollback = new DatabaseSync(failDbPath)
  assert.equal(readSqliteSchemaVersion(afterRollback), BASE_SCHEMA_VERSION)
  assert.equal(afterRollback.prepare('SELECT id FROM keep_me').get().id, 42)
  const afterTables = new Set(afterRollback.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name))
  assert.equal(afterTables.has('partial_table'), false)
  afterRollback.close()
})

test('runMigrations rolls back config if SQLite migration fails', t => {
  const dir = withTempDir(t)
  const configPath = join(dir, 'config.json')
  const dbPath = join(dir, 'channel.sqlite')
  const originalConfig = JSON.stringify({ accounts: [] })
  writeFileSync(configPath, originalConfig, 'utf8')
  const init = new DatabaseSync(dbPath)
  init.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);')
  init.close()

  let caught
  try {
    runMigrations({
      configPath,
      dbPath,
      sqliteMigrations: [{
        from: '0.26.18',
        to: '1.0.0',
        up() { throw new Error('db_boom') },
      }],
    })
  } catch (error) {
    caught = error
  }
  assert.ok(caught)
  assert.equal(caught.configRolledBack, true)
  assert.equal(readFileSync(configPath, 'utf8'), originalConfig)
})
