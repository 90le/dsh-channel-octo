/**
 * Pure secret redaction and stripping utilities.
 * Zero Node.js I/O imports.
 */

export const REDACTED = '[REDACTED]'

const SECRET_KEY_RE = /^(?:token|bottoken|accesstoken|refreshtoken|apikey|api_key|secret|webhooksecret|password|passwd|pwd|authorization|cookie|set-cookie|credential|credentials|privatekey|private_key|dsh_octo_bot_token|bearer)$/i

const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:bf|app)_[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bAKIA[0-9A-Z]{12,}\b/g,
  /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
]

const SECRET_ASSIGNMENT_RE = /(["']?(?:token|bot[_-]?token|access[_-]?token|api[_-]?key|secret|password|passwd|authorization|cookie)["']?\s*[:=]\s*["']?)[^\s"',}&]{6,}/gi

const SECRET_QUERY_WORDS_RE = /token|api[_-]?key|secret|password|passwd|pwd|authorization|bearer|access[_-]?key|credential|密码|密钥|口令/i

const STRICT_SECRET_PREFIXES: readonly RegExp[] = [
  /(?:bf|app)_[A-Za-z0-9_-]+/,
  /AKIA[0-9A-Z]{12,}/,
  /(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/,
  /xapp-[0-9]-[A-Za-z0-9-]{10,}/,
  /sk-[A-Za-z0-9_-]{16,}/,
  /[srp]k_(?:live|test)_[A-Za-z0-9]{10,}/,
  /glpat-[A-Za-z0-9_-]{16,}/,
  /AIza[0-9A-Za-z_-]{30,}/,
  /npm_[A-Za-z0-9]{30,}/,
  /shpat_[A-Fa-f0-9]{32,}/,
  /dop_v1_[A-Fa-f0-9]{32,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b[0-9a-fA-F]{32,}\b/,
]

export function isSecretKeyName(key: string): boolean {
  return SECRET_KEY_RE.test(key)
}

export function isSecretQueryKey(key: string): boolean {
  return SECRET_QUERY_WORDS_RE.test(key)
}

export function redactString(input: string): string {
  let out = input
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    out = out.replace(pattern, REDACTED)
  }
  out = out.replace(SECRET_ASSIGNMENT_RE, (_match, prefix: string) => `${prefix}${REDACTED}`)
  return out
}

export function redactSecrets<T>(value: T): T {
  if (typeof value === 'string') {
    return redactString(value) as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item)) as T
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_KEY_RE.test(k) ? REDACTED : redactSecrets(v)
    }
    return out as T
  }
  return value
}

export function containsSecret(value: string): boolean {
  const assignment = /(?:api[_-]?key|secret|password|passwd|pwd|authorization|bearer|access[_-]?key|credential|密码|密钥|口令)\s*[:=：]\s*["']?\S{4,}/i
  if (assignment.test(value) || STRICT_SECRET_PREFIXES.some((pattern) => pattern.test(value))) {
    return true
  }
  const runs = value.match(/[A-Za-z0-9_+=-]{32,}/g) ?? []
  if (runs.some((run) => (/[0-9]/.test(run) && /[A-Za-z]/.test(run)) || /[_+=-]/.test(run))) {
    return true
  }
  // Linear JWT detection (including tokens split across adjacent segments).
  let older: { text: string; start: number; end: number } | undefined
  let previous: { text: string; start: number; end: number } | undefined
  for (const match of value.matchAll(/[A-Za-z0-9_-]+/g)) {
    const index = match.index ?? 0
    const current = { text: match[0], start: index, end: index + match[0].length }
    if (
      older
      && previous
      && previous.start === older.end + 1
      && value[older.end] === '.'
      && current.start === previous.end + 1
      && value[previous.end] === '.'
      && previous.text.length >= 8
    ) {
      const head = older.text.indexOf('eyJ')
      if (head !== -1 && older.text.length - head >= 11) return true
    }
    older = previous
    previous = current
  }
  return false
}

export function stripSecretKeys(
  value: unknown,
  path = '',
  strippedKeys: string[] = [],
): { value: unknown; strippedKeys: string[] } {
  if (typeof value === 'string') {
    return { value: redactString(value), strippedKeys }
  }
  if (Array.isArray(value)) {
    const out = value.map((item, idx) => stripSecretKeys(item, `${path}[${idx}]`, strippedKeys).value)
    return { value: out, strippedKeys }
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value)) {
      const nextPath = path ? `${path}.${key}` : key
      if (SECRET_KEY_RE.test(key)) {
        strippedKeys.push(nextPath)
        continue
      }
      out[key] = stripSecretKeys(val, nextPath, strippedKeys).value
    }
    return { value: out, strippedKeys }
  }
  return { value, strippedKeys }
}
