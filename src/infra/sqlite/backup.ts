/**
 * Atomic SQLite backup helper using VACUUM INTO -> PRAGMA quick_check -> atomic rename.
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface BackupResult {
  readonly ok: true
  readonly backupPath: string
  readonly sizeBytes: number
  readonly integrityOk: true
}

export interface BackupOptions {
  readonly prefix?: string
  readonly now?: number
}

function sanitizePrefix(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64)
  return cleaned || 'sqlite-backup'
}

export function backupSqliteAtomic(
  sourcePath: string,
  destinationDir: string,
  options: BackupOptions = {},
): BackupResult {
  if (typeof sourcePath !== 'string' || !isAbsolute(sourcePath)) {
    throw new Error('invalid_source_path')
  }
  if (typeof destinationDir !== 'string' || !isAbsolute(destinationDir)) {
    throw new Error('invalid_destination_dir')
  }

  const prefix = sanitizePrefix(options.prefix ?? basename(sourcePath, '.sqlite'))
  const stamp = (options.now !== undefined ? new Date(options.now) : new Date())
    .toISOString()
    .replace(/[:.]/g, '-')

  mkdirSync(destinationDir, { recursive: true, mode: 0o700 })
  const finalPath = join(destinationDir, `${prefix}-${stamp}.sqlite`)
  const tempPath = join(dirname(finalPath), `.${prefix}-${randomUUID()}.tmp`)

  let srcDb: DatabaseSync | null = null
  let verifyDb: DatabaseSync | null = null
  try {
    srcDb = new DatabaseSync(sourcePath, { readOnly: true })
    // A main-file copy can pass quick_check while missing committed WAL rows.
    // Publish only a complete SQLite snapshot, keeping prior backups on error.
    const escaped = tempPath.replace(/'/g, "''")
    srcDb.exec(`VACUUM INTO '${escaped}'`)
    srcDb.close()
    srcDb = null

    verifyDb = new DatabaseSync(tempPath, { readOnly: true })
    const row = verifyDb.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined
    const integrityOk = row !== undefined && Object.values(row)[0] === 'ok'
    verifyDb.close()
    verifyDb = null

    if (!integrityOk) {
      throw new Error('backup_integrity_check_failed')
    }

    renameSync(tempPath, finalPath)
    const sizeBytes = statSync(finalPath).size
    return {
      ok: true,
      backupPath: finalPath,
      sizeBytes,
      integrityOk: true,
    }
  } catch (error) {
    try { srcDb?.close() } catch { /* ignore */ }
    try { verifyDb?.close() } catch { /* ignore */ }
    try { unlinkSync(tempPath) } catch { /* ignore */ }
    throw error
  }
}
