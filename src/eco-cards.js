import { CARD_VERSION, DISPLAY_PROFILE, escapeCardMarkdown, isPlainRecord, utf8Bytes } from './card-schema.js'

const TOKEN_RE = /(?:bf|app)_[A-Za-z0-9_-]{6,}|sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|Bearer\s+[A-Za-z0-9._-]{12,}/gi
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu
const MAX_CARD_BYTES = 12 * 1024

const DOMAIN_LABELS = Object.freeze({
  docs: ['在线文档', 'Docs'],
  drive: ['云网盘', 'Drive'],
  html: ['网页文档', 'HTML Docs'],
  loop: ['Loop 任务', 'Loop Task'],
  mail: ['邮件', 'Mail'],
  marketplace: ['插件市场', 'Marketplace'],
  generic: ['Octo 生态结果', 'Octo Result'],
})

export function redactCardText(value, maxLen = 240) {
  if (value == null) return ''
  const clean = String(value).replace(CONTROL_RE, '').replace(TOKEN_RE, '[REDACTED]').trim()
  return clean.length > maxLen ? clean.slice(0, maxLen - 1) + '…' : clean
}

export function safeHttpsUrl(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed.startsWith('https://') || /[\s\\<>]/u.test(trimmed) || CONTROL_RE.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null
    if (!host.includes('.') || host === 'localhost' || /(?:^|\.)(?:local|internal|lan|home)$/.test(host)) return null
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null
    if (TOKEN_RE.test(trimmed)) return null
    return parsed.href
  } catch {
    return null
  }
}

export function detectEcoDomain(payload) {
  if (!isPlainRecord(payload)) return null
  const explicit = typeof payload.domain === 'string' ? payload.domain.trim().toLowerCase() : ''
  if (explicit && Object.hasOwn(DOMAIN_LABELS, explicit)) return explicit
  const data = isPlainRecord(payload.data) ? payload.data : payload
  if (data.task_id || data.issue_id || data.project_id) return 'loop'
  if (data.html_doc_id || data.draft_id) return 'html'
  if (data.doc_id || data.document_id) return 'docs'
  if (data.file_id || data.folder_id || data.share_url) return 'drive'
  if (data.message_id && (data.subject || data.from || data.to)) return 'mail'
  if (data.plugin_id || data.marketplace_id) return 'marketplace'
  if (data.title || data.name || data.url || data.share_url || data.status) return 'generic'
  return null
}

/**
 * Convert a structured `octo-cli` JSON output (or parsed object) into a safe,
 * secret-redacted Octo DISPLAY card (`type: 17`, `profile: octo/v1`).
 * Returns `null` when the input is not a recognizable Eco-CLI result object.
 */
export function createEcoResultCard(rawInput, { lang = 'zh' } = {}) {
  let parsed = rawInput
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (!trimmed.startsWith('{') || trimmed.length > 64 * 1024) return null
    try { parsed = JSON.parse(trimmed) } catch { return null }
  }
  if (!isPlainRecord(parsed)) return null
  const domain = detectEcoDomain(parsed)
  if (!domain) return null

  const data = isPlainRecord(parsed.data) ? parsed.data : parsed
  const label = DOMAIN_LABELS[domain][lang === 'zh' ? 0 : 1]
  const rawTitle = data.title ?? data.name ?? data.subject ?? data.doc_id ?? data.task_id ?? data.file_id ?? label
  const title = redactCardText(rawTitle, 120) || label
  const summary = redactCardText(data.summary ?? data.description ?? data.snippet ?? '', 400)
  const url = safeHttpsUrl(data.url ?? data.share_url ?? data.web_url ?? data.link)

  const candidates = [
    ['类型', 'Type', label],
    ['状态', 'Status', data.status ?? data.state],
    ['ID', 'ID', data.doc_id ?? data.document_id ?? data.task_id ?? data.file_id ?? data.plugin_id ?? data.message_id ?? data.id],
    ['版本', 'Version', data.version],
    ['负责人', 'Assignee', data.assignee ?? data.owner],
    ['发件人', 'From', data.from],
  ]
  const facts = []
  for (const [zh, en, val] of candidates) {
    const text = redactCardText(val, 120)
    if (text) facts.push({ title: lang === 'zh' ? zh : en, value: text })
  }

  const body = [
    { type: 'TextBlock', text: escapeCardMarkdown(title), weight: 'Bolder', size: 'Medium', wrap: true },
  ]
  if (summary) body.push({ type: 'TextBlock', text: escapeCardMarkdown(summary), wrap: true })
  if (facts.length) body.push({ type: 'FactSet', facts })
  if (url) body.push({ type: 'TextBlock', text: `[${lang === 'zh' ? '打开查看' : 'Open'}](${url})`, wrap: true })

  const plainLines = [title]
  if (summary) plainLines.push(summary)
  for (const f of facts) plainLines.push(`${f.title}: ${f.value}`)
  if (url) plainLines.push(url)
  const plain = plainLines.join('\n')

  const payload = {
    type: 17,
    profile: DISPLAY_PROFILE,
    card_version: CARD_VERSION,
    plain,
    card: { type: 'AdaptiveCard', version: CARD_VERSION, body },
  }
  if (utf8Bytes(JSON.stringify(payload)) > MAX_CARD_BYTES) return null

  return { domain, title, summary, facts, url, card: payload, plain }
}
