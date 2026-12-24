// Priority-based context budgeter with configurable byte/char limits and
// frozen per-turn snapshot generation.
export const CONTEXT_PRIORITY = Object.freeze([
  'rules',
  'currentQuote',
  'soul',
  'groupHistory',
  'attachmentPreview',
])

export const DEFAULT_CONTEXT_BUDGET = Object.freeze({
  maxBytes: 32_768,
  maxChars: 16_384,
})

const TRUNCATION_MARKER = '\n…[truncated]'

const positiveInt = (value, fallback) =>
  Number.isSafeInteger(value) && value >= 0 ? value : fallback

function sliceToUtf8Bytes(text, maxBytes) {
  if (maxBytes <= 0 || !text) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    end += ch.length
  }
  return text.slice(0, end)
}

function truncateText(text, maxChars, maxBytes) {
  if (!text) return { text: '', truncated: false }
  if (maxChars <= 0 || maxBytes <= 0) return { text: '', truncated: true }
  const origBytes = Buffer.byteLength(text, 'utf8')
  if (text.length <= maxChars && origBytes <= maxBytes) {
    return { text, truncated: false }
  }
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8')
  const useMarker = maxChars > TRUNCATION_MARKER.length && maxBytes > markerBytes
  const targetChars = useMarker ? maxChars - TRUNCATION_MARKER.length : maxChars
  const targetBytes = useMarker ? maxBytes - markerBytes : maxBytes
  let out = text.length > targetChars ? text.slice(0, targetChars) : text
  // Avoid leaving a dangling high surrogate at the cut boundary.
  if (out.length > 0) {
    const last = out.charCodeAt(out.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
  }
  out = sliceToUtf8Bytes(out, targetBytes)
  return {
    text: useMarker ? out + TRUNCATION_MARKER : out,
    truncated: true,
  }
}

export function budgetContext(input = {}, options = {}) {
  const maxBytes = positiveInt(options.maxBytes, DEFAULT_CONTEXT_BUDGET.maxBytes)
  const maxChars = positiveInt(options.maxChars, DEFAULT_CONTEXT_BUDGET.maxChars)
  const limits = options.limits && typeof options.limits === 'object' ? options.limits : {}

  let remainingBytes = maxBytes
  let remainingChars = maxChars
  const sections = {}
  const truncated = []
  const dropped = []

  for (const key of CONTEXT_PRIORITY) {
    const raw = typeof input[key] === 'string' ? input[key] : ''
    if (!raw) {
      sections[key] = ''
      continue
    }
    const sectionLimit = limits[key] && typeof limits[key] === 'object' ? limits[key] : {}
    const capChars = Math.min(remainingChars, positiveInt(sectionLimit.maxChars, maxChars))
    const capBytes = Math.min(remainingBytes, positiveInt(sectionLimit.maxBytes, maxBytes))
    const result = truncateText(raw, capChars, capBytes)
    sections[key] = result.text
    if (result.truncated) {
      if (!result.text) dropped.push(key)
      else truncated.push(key)
    }
    remainingChars = Math.max(0, remainingChars - result.text.length)
    remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(result.text, 'utf8'))
  }

  return {
    sections,
    truncated,
    dropped,
    usedChars: maxChars - remainingChars,
    usedBytes: maxBytes - remainingBytes,
    maxChars,
    maxBytes,
  }
}

export function deepFreeze(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return value
  seen.add(value)
  for (const key of Object.keys(value)) {
    deepFreeze(value[key], seen)
  }
  return Object.freeze(value)
}

export function buildTurnSnapshot(input = {}, options = {}) {
  const source = input.sections && typeof input.sections === 'object' ? input.sections : input
  const budgeted = budgetContext(source, options)
  const snapshot = {
    createdAt: Number.isFinite(input.createdAt) ? input.createdAt : Date.now(),
    turnId: typeof input.turnId === 'string' ? input.turnId : undefined,
    channelId: typeof input.channelId === 'string' ? input.channelId : undefined,
    channelType: Number.isInteger(input.channelType) ? input.channelType : undefined,
    senderId: typeof input.senderId === 'string' ? input.senderId : undefined,
    sections: budgeted.sections,
    budget: {
      maxChars: budgeted.maxChars,
      maxBytes: budgeted.maxBytes,
      usedChars: budgeted.usedChars,
      usedBytes: budgeted.usedBytes,
      truncated: budgeted.truncated,
      dropped: budgeted.dropped,
    },
    ...(input.metadata && typeof input.metadata === 'object' ? { metadata: structuredClone(input.metadata) } : {}),
  }
  return deepFreeze(snapshot)
}
