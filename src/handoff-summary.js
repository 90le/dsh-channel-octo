const TOKEN_RE = /(?:bf|app)_[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|Bearer\s+[A-Za-z0-9._-]{12,}/gi
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu

function cleanLine(raw, maxLen = 140) {
  if (typeof raw !== 'string') return ''
  const normalized = raw.replace(CONTROL_RE, ' ').replace(TOKEN_RE, '[REDACTED]').replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  return normalized.length > maxLen ? normalized.slice(0, maxLen - 1) + '…' : normalized
}

/**
 * Build a concise 3–5 line handoff summary from recent turns before `/new` or idle rotation.
 * Always redacts tokens/secrets and enforces strict line and character caps.
 */
export function buildHandoffSummary(turns = [], { maxLines = 5, maxChars = 600 } = {}) {
  if (!Array.isArray(turns) || !turns.length) return { text: '', count: 0 }
  const limitLines = Math.max(1, Math.min(10, Math.floor(maxLines)))
  const limitChars = Math.max(80, Math.min(2000, Math.floor(maxChars)))
  const selected = turns.slice(-limitLines)
  const lines = []
  let used = 0
  for (const item of selected) {
    let raw = ''
    if (typeof item === 'string') {
      raw = item
    } else if (item && typeof item === 'object') {
      const q = cleanLine(item.input, 80)
      const a = cleanLine(item.reply, 80)
      raw = q && a ? `${q} -> ${a}` : (q || a)
    }
    const line = cleanLine(raw, 160)
    if (!line) continue
    const bullet = `- ${line}`
    const nextUsed = used + bullet.length + (lines.length ? 1 : 0)
    if (nextUsed > limitChars) break
    lines.push(bullet)
    used = nextUsed
  }
  return { text: lines.join('\n'), count: lines.length }
}
