import { mkdirSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readSqliteSchemaVersion } from '../migrations.js'
import { initializeSchema } from './schema.js'
import { jobMethods } from './jobs.js'
import { conversationMethods } from './conversations.js'
import { recoveryMethods } from './recovery.js'
import { proactiveMethods } from './proactive.js'

export class Store {
  constructor(dir, identity) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
      throw new Error('state_directory_must_be_private')
    }
    // Separate SQLite writer lock: OS releases it even on process termination.
    this.lease = new DatabaseSync(join(dir, 'worker.sqlite'))
    try {
      this.lease.exec('BEGIN IMMEDIATE')
      this.db = new DatabaseSync(join(dir, 'channel.sqlite'))
      initializeSchema(this.db, identity)
    } catch (error) {
      this.close()
      throw error
    }
  }

  schemaVersion() {
    return readSqliteSchemaVersion(this.db)
  }

  close() {
    try { this.db?.close() } finally { this.lease.close() }
  }
}

Object.assign(Store.prototype, jobMethods, conversationMethods, recoveryMethods, proactiveMethods)
