const DEFAULT_RATE_LIMIT = Object.freeze({ max: 10, windowMs: 60_000 })
const DEFAULT_MAX_SEGMENT_CHARS = 1800
const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_MAX_IDEMPOTENCY_KEYS = 10_000
const VALID_CHANNEL_TYPES = new Set([1, 2, 5])
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/
const CHANNEL_ID_RE = /^[A-Za-z0-9_.:@-]{1,128}$/
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{1,160}$/

export function normalizeRouteKey(channelType, channelId) {
  if (!VALID_CHANNEL_TYPES.has(channelType)) throw new Error('invalid_channel_type')
  if (typeof channelId !== 'string' || !CHANNEL_ID_RE.test(channelId)) throw new Error('invalid_channel_id')
  return `${channelType}:${channelId}`
}

function parseMinutes(hhmm) {
  if (typeof hhmm !== 'string') throw new Error('invalid_quiet_hours')
  const match = hhmm.match(TIME_RE)
  if (!match) throw new Error('invalid_quiet_hours')
  return Number(match[1]) * 60 + Number(match[2])
}

export function validateQuietHours(quietHours) {
  if (quietHours === undefined || quietHours === null) return null
  if (typeof quietHours !== 'object') throw new Error('invalid_quiet_hours')
  const startMinutes = parseMinutes(quietHours.start)
  const endMinutes = parseMinutes(quietHours.end)
  const offsetMinutes = quietHours.timezoneOffsetMinutes ?? 0
  if (!Number.isInteger(offsetMinutes) || offsetMinutes < -720 || offsetMinutes > 840) {
    throw new Error('invalid_quiet_hours_offset')
  }
  return Object.freeze({
    start: quietHours.start,
    end: quietHours.end,
    startMinutes,
    endMinutes,
    timezoneOffsetMinutes: offsetMinutes,
  })
}

export function isInQuietHours(quietHours, nowMs = Date.now()) {
  if (!quietHours) return false
  const startMinutes = quietHours.startMinutes ?? parseMinutes(quietHours.start)
  const endMinutes = quietHours.endMinutes ?? parseMinutes(quietHours.end)
  if (startMinutes === endMinutes) return false
  const offsetMinutes = quietHours.timezoneOffsetMinutes ?? 0
  const local = new Date(nowMs + offsetMinutes * 60_000)
  const current = local.getUTCHours() * 60 + local.getUTCMinutes()
  if (startMinutes < endMinutes) {
    return current >= startMinutes && current < endMinutes
  }
  return current >= startMinutes || current < endMinutes
}

export function validateRateLimit(rateLimit) {
  if (rateLimit === undefined || rateLimit === null) return DEFAULT_RATE_LIMIT
  if (typeof rateLimit !== 'object') throw new Error('invalid_rate_limit')
  const max = rateLimit.max
  const windowMs = rateLimit.windowMs
  if (!Number.isInteger(max) || max < 1 || max > 1000) throw new Error('invalid_rate_limit')
  if (!Number.isInteger(windowMs) || windowMs < 1000 || windowMs > 86_400_000) throw new Error('invalid_rate_limit')
  return Object.freeze({ max, windowMs })
}

export function validateRoute(input) {
  if (!input || typeof input !== 'object') throw new Error('invalid_route')
  const channel_type = input.channel_type
  const channel_id = input.channel_id
  normalizeRouteKey(channel_type, channel_id)
  let label = null
  if (input.label !== undefined && input.label !== null) {
    if (typeof input.label !== 'string' || input.label.length > 120 || /[\x00-\x1f\x7f]/.test(input.label)) {
      throw new Error('invalid_route_label')
    }
    label = input.label.trim() || null
  }
  const enabled = input.enabled === undefined ? true : Boolean(input.enabled)
  const rateLimit = validateRateLimit(input.rateLimit)
  const quietHours = validateQuietHours(input.quietHours)
  return {
    channel_type,
    channel_id,
    label,
    enabled,
    revoked: false,
    rateLimit,
    quietHours,
  }
}

export function splitTextSegments(text, target = DEFAULT_MAX_SEGMENT_CHARS) {
  const normalized = typeof text === 'string' ? text.trim() : ''
  if (!normalized) return []
  const limit = Number.isInteger(target) && target > 0 ? target : DEFAULT_MAX_SEGMENT_CHARS
  if (Array.from(normalized).length <= limit) return [normalized]
  const blocks = normalized.split(/\n{2,}/)
  const chunks = []
  let current = ''
  for (const block of blocks) {
    const piece = block.trim()
    if (!piece) continue
    if (!current) {
      current = piece
      continue
    }
    const candidate = `${current}\n\n${piece}`
    if (Array.from(candidate).length <= limit) {
      current = candidate
    } else {
      chunks.push(current)
      current = piece
    }
  }
  if (current) chunks.push(current)
  return chunks
}

export class ProactivePushBridge {
  constructor(options = {}) {
    this.routes = new Map()
    this.rateBuckets = new Map()
    this.idempotencyKeys = new Map()
    this.inFlightKeys = new Set()
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.checkPermission = typeof options.checkPermission === 'function' ? options.checkPermission : null
    this.sendCard = typeof options.sendCard === 'function' ? options.sendCard : null
    this.sendText = typeof options.sendText === 'function' ? options.sendText : null
    this.maxSegmentChars = Number.isInteger(options.maxSegmentChars) && options.maxSegmentChars > 0
      ? options.maxSegmentChars
      : DEFAULT_MAX_SEGMENT_CHARS
    this.idempotencyTtlMs = Number.isInteger(options.idempotencyTtlMs) && options.idempotencyTtlMs > 0
      ? options.idempotencyTtlMs
      : DEFAULT_IDEMPOTENCY_TTL_MS
    this.maxIdempotencyKeys = Number.isInteger(options.maxIdempotencyKeys) && options.maxIdempotencyKeys > 0
      ? options.maxIdempotencyKeys
      : DEFAULT_MAX_IDEMPOTENCY_KEYS

    if (Array.isArray(options.routes)) {
      for (const route of options.routes) this.registerRoute(route)
    }
  }

  registerRoute(input) {
    const route = validateRoute(input)
    const key = normalizeRouteKey(route.channel_type, route.channel_id)
    const existing = this.routes.get(key)
    const stored = { ...route, registeredAt: existing?.registeredAt ?? this.now() }
    this.routes.set(key, stored)
    return { ...stored }
  }

  getRoute(channelType, channelId) {
    const key = normalizeRouteKey(channelType, channelId)
    const route = this.routes.get(key)
    return route ? { ...route } : null
  }

  listRoutes() {
    return [...this.routes.values()].map(route => ({ ...route }))
  }

  enableRoute(channelType, channelId) {
    const key = normalizeRouteKey(channelType, channelId)
    const route = this.routes.get(key)
    if (!route) return { ok: false, reason: 'route_unregistered' }
    if (route.revoked) return { ok: false, reason: 'route_revoked' }
    route.enabled = true
    return { ok: true, route: { ...route } }
  }

  disableRoute(channelType, channelId) {
    const key = normalizeRouteKey(channelType, channelId)
    const route = this.routes.get(key)
    if (!route) return { ok: false, reason: 'route_unregistered' }
    route.enabled = false
    return { ok: true, route: { ...route } }
  }

  revokeRoute(channelType, channelId, reason = 'revoked') {
    const key = normalizeRouteKey(channelType, channelId)
    const route = this.routes.get(key)
    if (!route) return { ok: false, reason: 'route_unregistered' }
    route.revoked = true
    route.enabled = false
    route.revokedAt = this.now()
    route.revokeReason = typeof reason === 'string' ? reason.slice(0, 120) : 'revoked'
    return { ok: true, route: { ...route } }
  }

  unregisterRoute(channelType, channelId) {
    const key = normalizeRouteKey(channelType, channelId)
    const deleted = this.routes.delete(key)
    this.rateBuckets.delete(key)
    return { ok: deleted }
  }

  #pruneIdempotency(nowMs) {
    for (const [key, expiresAt] of this.idempotencyKeys) {
      if (expiresAt <= nowMs) this.idempotencyKeys.delete(key)
    }
    while (this.idempotencyKeys.size >= this.maxIdempotencyKeys) {
      const oldest = this.idempotencyKeys.keys().next().value
      if (oldest === undefined) break
      this.idempotencyKeys.delete(oldest)
    }
  }

  #checkRateLimit(key, rateLimit, nowMs) {
    const cutoff = nowMs - rateLimit.windowMs
    const bucket = (this.rateBuckets.get(key) ?? []).filter(ts => ts > cutoff)
    this.rateBuckets.set(key, bucket)
    if (bucket.length >= rateLimit.max) {
      const retryAfterMs = Math.max(0, bucket[0] + rateLimit.windowMs - nowMs)
      return { allowed: false, retryAfterMs }
    }
    return { allowed: true, bucket }
  }

  async push(request = {}) {
    const nowMs = this.now()
    const { channel_type, channel_id, idempotencyKey } = request

    let key
    try {
      key = normalizeRouteKey(channel_type, channel_id)
    } catch {
      return { ok: false, blocked: true, reason: 'invalid_route' }
    }

    if (typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
      return { ok: false, blocked: true, reason: 'invalid_idempotency_key' }
    }

    const route = this.routes.get(key)
    if (!route) return { ok: false, blocked: true, reason: 'route_unregistered' }
    if (route.revoked) return { ok: false, blocked: true, reason: 'route_revoked' }
    if (!route.enabled) return { ok: false, blocked: true, reason: 'route_disabled' }

    this.#pruneIdempotency(nowMs)
    if (this.idempotencyKeys.has(idempotencyKey) || this.inFlightKeys.has(idempotencyKey)) {
      return { ok: false, blocked: true, reason: 'duplicate_idempotency_key' }
    }

    if (isInQuietHours(route.quietHours, nowMs)) {
      return { ok: false, blocked: true, reason: 'quiet_hours' }
    }

    const rate = this.#checkRateLimit(key, route.rateLimit, nowMs)
    if (!rate.allowed) {
      return { ok: false, blocked: true, reason: 'rate_limited', retryAfterMs: rate.retryAfterMs }
    }

    const hasCard = request.card !== undefined && request.card !== null
    const hasText = typeof request.text === 'string' && request.text.trim().length > 0
    if (!hasCard && !hasText) {
      return { ok: false, blocked: true, reason: 'empty_payload' }
    }
    if (hasCard && !this.sendCard) {
      return { ok: false, blocked: true, reason: 'card_sender_unavailable' }
    }
    if (!hasCard && !this.sendText) {
      return { ok: false, blocked: true, reason: 'text_sender_unavailable' }
    }
    if (!this.checkPermission) {
      return { ok: false, blocked: true, reason: 'permission_checker_required' }
    }

    this.inFlightKeys.add(idempotencyKey)
    let allowed = false
    try {
      const result = await this.checkPermission({
        route: { ...route },
        channel_type,
        channel_id,
        idempotencyKey,
      })
      allowed = result === true || (result !== null && typeof result === 'object' && result.allowed === true)
    } catch {
      this.inFlightKeys.delete(idempotencyKey)
      return { ok: false, blocked: true, reason: 'permission_check_failed' }
    }

    if (!allowed) {
      this.inFlightKeys.delete(idempotencyKey)
      return { ok: false, blocked: true, reason: 'permission_denied' }
    }

    // Re-check route state after async permission check in case it was revoked/disabled in-flight.
    const latest = this.routes.get(key)
    if (!latest) {
      this.inFlightKeys.delete(idempotencyKey)
      return { ok: false, blocked: true, reason: 'route_unregistered' }
    }
    if (latest.revoked) {
      this.inFlightKeys.delete(idempotencyKey)
      return { ok: false, blocked: true, reason: 'route_revoked' }
    }
    if (!latest.enabled) {
      this.inFlightKeys.delete(idempotencyKey)
      return { ok: false, blocked: true, reason: 'route_disabled' }
    }

    // Consume rate-limit slot and idempotency key before invoking outbound delivery
    // so uncertain delivery failures never trigger silent duplicate pushes.
    const sendNow = this.now()
    const bucket = (this.rateBuckets.get(key) ?? []).filter(ts => ts > sendNow - latest.rateLimit.windowMs)
    bucket.push(sendNow)
    this.rateBuckets.set(key, bucket)
    this.idempotencyKeys.set(idempotencyKey, sendNow + this.idempotencyTtlMs)

    try {
      if (hasCard) {
        await this.sendCard({
          route: { ...latest },
          channel_type,
          channel_id,
          card: request.card,
          idempotencyKey,
        })
        return {
          ok: true,
          mode: 'card',
          delivered: 1,
          idempotencyKey,
          route: { channel_type, channel_id, label: latest.label },
        }
      }

      const segments = splitTextSegments(request.text, this.maxSegmentChars)
      for (let i = 0; i < segments.length; i++) {
        await this.sendText({
          route: { ...latest },
          channel_type,
          channel_id,
          text: segments[i],
          index: i,
          total: segments.length,
          idempotencyKey,
        })
      }
      return {
        ok: true,
        mode: 'text',
        delivered: segments.length,
        segments: segments.length,
        idempotencyKey,
        route: { channel_type, channel_id, label: latest.label },
      }
    } catch {
      return { ok: false, blocked: false, reason: 'delivery_failed', idempotencyKey }
    } finally {
      this.inFlightKeys.delete(idempotencyKey)
    }
  }
}
