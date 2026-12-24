import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, posix } from 'node:path'
import { gunzipSync } from 'node:zlib'

export const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
export const boundedStr = (v, max = 200) => typeof v === 'string' && v.length <= max && !/[\x00-\x1f\x7f]/.test(v)

export function atomicWriteFile(filePath, content, mode = 0o600) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const pending = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(pending, content, { mode, flag: 'wx', flush: true })
    renameSync(pending, filePath)
  } finally {
    try { unlinkSync(pending) } catch {}
  }
}

export const atomicWriteJson = (filePath, data, mode = 0o600) =>
  atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n', mode)

export function readPrivateJson(filePath, maxBytes = 3_000_000, missingValue = null) {
  try {
    const stat = lstatSync(filePath)
    if (!stat.isFile() || stat.size > maxBytes
      || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
      return { ok: false, reason: 'unsafe' }
    }
    return { ok: true, value: JSON.parse(readFileSync(filePath, 'utf8')) }
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, missing: true, value: missingValue }
    return { ok: false, reason: 'read_failed', error }
  }
}

const MAX_TAR_UNCOMPRESSED_BYTES = 128 * 1024 * 1024

function tarString(buf, start, len) {
  const slice = buf.subarray(start, start + len)
  const nul = slice.indexOf(0)
  return slice.subarray(0, nul === -1 ? len : nul).toString('utf8').trim()
}

function tarOctal(buf, start, len) {
  const raw = tarString(buf, start, len)
  if (!raw) return 0
  const val = parseInt(raw, 8)
  return Number.isSafeInteger(val) && val >= 0 ? val : -1
}

function safeEntryName(raw) {
  if (!raw || raw.includes('\0') || raw.includes('\\')) return null
  const normalized = posix.normalize(raw)
  if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) return null
  return normalized
}

/**
 * Pure-Node tar.gz single-file extractor (no shell, no external tar binary).
 * Supports POSIX ustar headers, rejects path traversal, and caps output size.
 */
export function extractTarGzSingleFile(gzBuffer, targetBasename) {
  if (!(gzBuffer instanceof Uint8Array) || !gzBuffer.byteLength) {
    throw new Error('invalid_archive')
  }
  if (typeof targetBasename !== 'string' || !targetBasename || /[\\/]|\.\./.test(targetBasename)) {
    throw new Error('invalid_archive_target')
  }
  const tar = gunzipSync(gzBuffer, { maxOutputLength: MAX_TAR_UNCOMPRESSED_BYTES })
  let offset = 0
  let paxPath = null
  while (offset + 512 <= tar.byteLength) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) break
    const nameField = tarString(header, 0, 100)
    const size = tarOctal(header, 124, 12)
    const typeFlag = header[156]
    const prefix = tarString(header, 345, 155)
    offset += 512
    if (size < 0 || offset + size > tar.byteLength) throw new Error('corrupt_archive')
    const data = tar.subarray(offset, offset + size)
    offset += Math.ceil(size / 512) * 512

    if (typeFlag === 120) { // 'x' PAX extended header
      const text = data.toString('utf8')
      const m = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(text)
      if (m) paxPath = m[1]
      continue
    }
    const rawName = paxPath ?? (prefix ? `${prefix}/${nameField}` : nameField)
    paxPath = null
    if (typeFlag !== 0 && typeFlag !== 48) continue // regular file ('\0' or '0')
    const safe = safeEntryName(rawName)
    if (!safe) throw new Error('unsafe_archive_entry')
    if (posix.basename(safe) === targetBasename) {
      return Buffer.from(data)
    }
  }
  throw new Error('archive_binary_not_found')
}
