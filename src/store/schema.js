import { CURRENT_SCHEMA_VERSION, BASE_SCHEMA_VERSION } from '../migrations.js'

export function isDecimalInt64(id) {
  return typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n
}

export function isDirectoryGroup(id) {
  return typeof id === 'string' && id.length === 32 && /^[a-fA-F0-9]{32}$/.test(id)
}

export function initializeSchema(db, identity) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;
    PRAGMA busy_timeout = 2000;
    CREATE TABLE IF NOT EXISTS binding (id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conversations (
      sender TEXT PRIMARY KEY, session_id TEXT NOT NULL, created INTEGER NOT NULL DEFAULT 0, last_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS conversation_history (
      sender TEXT NOT NULL, session_id TEXT PRIMARY KEY, last_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS card_bindings (
      message_id TEXT PRIMARY KEY, binding TEXT NOT NULL, expires_ms INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS jobs (
      seq INTEGER PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, event_id TEXT NOT NULL,
      sender TEXT NOT NULL, input TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
      reply TEXT, result_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
      next_ms INTEGER NOT NULL DEFAULT 0, issue TEXT
    );
  `)
  db.prepare('INSERT OR IGNORE INTO binding VALUES (1, ?)').run(identity)
  if (db.prepare('SELECT identity FROM binding WHERE id=1').get().identity !== identity) {
    throw new Error('state_bound_to_another_bot')
  }
  db.exec('BEGIN IMMEDIATE')
  if (!db.prepare('PRAGMA table_info(conversations)').all().some(row => row.name === 'last_ms')) {
    db.exec('ALTER TABLE conversations ADD COLUMN last_ms INTEGER NOT NULL DEFAULT 0')
  }
  const columns = new Set(db.prepare('PRAGMA table_info(jobs)').all().map(row => row.name))
  if (!columns.has('channel_type')) db.exec('ALTER TABLE jobs ADD COLUMN channel_type INTEGER NOT NULL DEFAULT 1')
  if (!columns.has('channel_id')) db.exec('ALTER TABLE jobs ADD COLUMN channel_id TEXT')
  if (!columns.has('ambient')) db.exec('ALTER TABLE jobs ADD COLUMN ambient INTEGER NOT NULL DEFAULT 0')
  if (!columns.has('received_ms')) db.exec('ALTER TABLE jobs ADD COLUMN received_ms INTEGER NOT NULL DEFAULT 0')
  if (!columns.has('metadata')) db.exec('ALTER TABLE jobs ADD COLUMN metadata TEXT')
  if (!columns.has('session_id')) db.exec('ALTER TABLE jobs ADD COLUMN session_id TEXT')
  if (!columns.has('message_seq')) db.exec('ALTER TABLE jobs ADD COLUMN message_seq INTEGER')
  if (!columns.has('route_order')) {
    db.exec('ALTER TABLE jobs ADD COLUMN route_order REAL NOT NULL DEFAULT 0')
  }
  // A rollback can insert rows using the former schema's column list.
  db.exec(`UPDATE jobs SET route_order=COALESCE(message_seq, COALESCE((SELECT MAX(p.message_seq) FROM jobs p
        WHERE p.channel_type=jobs.channel_type AND COALESCE(p.channel_id,p.sender)=COALESCE(jobs.channel_id,jobs.sender)
          AND p.seq<jobs.seq),0)+0.5) WHERE route_order=0;`)
  db.exec('CREATE INDEX IF NOT EXISTS jobs_by_session ON jobs(session_id, seq)')
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_card_acks (event_id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox_routes (
      channel_type INTEGER NOT NULL, channel_id TEXT NOT NULL,
      floor_seq INTEGER NOT NULL, checkpoint INTEGER NOT NULL,
      blocked INTEGER NOT NULL DEFAULT 0, checked_ms INTEGER NOT NULL DEFAULT 0,
      retry_ms INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
      since_ms INTEGER NOT NULL DEFAULT 0,
      directory_at INTEGER NOT NULL DEFAULT 0, directory_all INTEGER NOT NULL DEFAULT 0, prefix_until_seq INTEGER NOT NULL DEFAULT 0,
      prefix_since_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(channel_type, channel_id)
    );
    CREATE TABLE IF NOT EXISTS inbox_staged (
      message_id TEXT PRIMARY KEY, channel_type INTEGER NOT NULL, channel_id TEXT NOT NULL,
      message_seq INTEGER NOT NULL, event_id TEXT NOT NULL, message TEXT NOT NULL, live INTEGER NOT NULL, question_key TEXT
    );
    CREATE TABLE IF NOT EXISTS inbox_seen (message_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS event_recovery (
      id INTEGER PRIMARY KEY CHECK(id=1), ready INTEGER NOT NULL DEFAULT 0,
      baseline TEXT NOT NULL DEFAULT '0', bootstrap_cursor TEXT NOT NULL DEFAULT '0',
      failed INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS directory_recovery (
      id INTEGER PRIMARY KEY CHECK(id=1), started_at INTEGER NOT NULL DEFAULT 0,
      ready INTEGER NOT NULL DEFAULT 0, completed_at INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0, listed_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS channel_navigation_names (
      channel_type INTEGER NOT NULL, address TEXT NOT NULL, name TEXT NOT NULL,
      PRIMARY KEY (channel_type, address)
    );
    CREATE TABLE IF NOT EXISTS directory_groups (
      group_no TEXT PRIMARY KEY NOT NULL, page INTEGER NOT NULL DEFAULT 1,
      done INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0,
      checked_ms INTEGER NOT NULL DEFAULT 0, retry_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS message_event_acks (
      event_id TEXT PRIMARY KEY NOT NULL, message_id TEXT NOT NULL, acked INTEGER NOT NULL DEFAULT 0,
      attempt INTEGER NOT NULL DEFAULT 0, retry_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS inbox_event_discoveries (
      event_id TEXT PRIMARY KEY NOT NULL, message_id TEXT NOT NULL,
      channel_type INTEGER NOT NULL, channel_id TEXT NOT NULL, message_seq INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS inbox_event_discoveries_by_message ON inbox_event_discoveries(message_id);
    CREATE INDEX IF NOT EXISTS inbox_event_discoveries_by_route
      ON inbox_event_discoveries(channel_type,channel_id,message_seq);
    CREATE INDEX IF NOT EXISTS jobs_by_route
      ON jobs(channel_type, COALESCE(channel_id, sender), seq) WHERE state IN ('queued','ready','running','sending');
    CREATE INDEX IF NOT EXISTS jobs_route_history ON jobs(channel_type, COALESCE(channel_id, sender), seq);
    CREATE INDEX IF NOT EXISTS jobs_route_order ON jobs(channel_type, COALESCE(channel_id,sender),route_order,seq)
      WHERE state IN ('queued','ready','running','sending');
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
  db.prepare('INSERT OR IGNORE INTO schema_version (id, version, applied_ms, previous_version) VALUES (1, ?, ?, ?)')
    .run(CURRENT_SCHEMA_VERSION, Date.now(), BASE_SCHEMA_VERSION)
  const routeColumns = new Set(db.prepare('PRAGMA table_info(inbox_routes)').all().map(row => row.name))
  for (const column of ['since_ms', 'directory_at', 'directory_all', 'prefix_until_seq', 'prefix_since_ms']) {
    if (!routeColumns.has(column)) db.exec(`ALTER TABLE inbox_routes ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`)
  }
  if (!db.prepare('PRAGMA table_info(directory_groups)').all().some(row => row.name === 'retry_ms')) {
    db.exec('ALTER TABLE directory_groups ADD COLUMN retry_ms INTEGER NOT NULL DEFAULT 0')
  }
  if (!db.prepare('PRAGMA table_info(directory_recovery)').all().some(row => row.name === 'listed_at')) {
    db.exec('ALTER TABLE directory_recovery ADD COLUMN listed_at INTEGER NOT NULL DEFAULT 0')
  }
  const ackColumns = new Set(db.prepare('PRAGMA table_info(message_event_acks)').all().map(row => row.name))
  if (!ackColumns.has('attempt')) db.exec('ALTER TABLE message_event_acks ADD COLUMN attempt INTEGER NOT NULL DEFAULT 0')
  if (!ackColumns.has('retry_ms')) db.exec('ALTER TABLE message_event_acks ADD COLUMN retry_ms INTEGER NOT NULL DEFAULT 0')
  db.prepare('INSERT OR IGNORE INTO event_recovery(id,started_at) VALUES (1,0)').run()
  db.prepare('INSERT OR IGNORE INTO directory_recovery(id) VALUES (1)').run()
  db.exec('COMMIT')
  db.exec("UPDATE jobs SET state='review', issue='interrupted_' || state WHERE state IN ('running','sending')")
}
