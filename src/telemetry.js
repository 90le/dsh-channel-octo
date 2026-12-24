// Lightweight in-memory rolling telemetry (leaf module, zero secrets, zero message content).
const MAX_SAMPLES = 500
const WINDOW_MS = 24 * 60 * 60 * 1000

function percentile(values, p) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return Math.round(sorted[index])
}

function average(values) {
  if (!values.length) return null
  let sum = 0
  for (const v of values) sum += v
  return Math.round(sum / values.length)
}

export class AccountTelemetry {
  constructor(now = () => Date.now()) {
    this.now = now
    this.startedAt = new Date(this.now()).toISOString()
    this.updatedAt = this.startedAt
    this.turnsTotal = 0
    this.turnsSucceeded = 0
    this.turnsFailed = 0
    this.turnsStopped = 0
    this.activeTurns = 0
    this.wsReconnects = 0
    this.wafBlockedCount = 0
    this.rateLimited429Count = 0
    this.contextTruncations = 0
    this.questionWaits = 0
    this.approvalWaits = 0
    this.compactions = 0
    this.ttftSamples = []
    this.durationSamples = []
  }

  #touch() {
    this.updatedAt = new Date(this.now()).toISOString()
  }

  #pushSample(list, value) {
    if (!Number.isFinite(value) || value < 0) return
    const ts = this.now()
    list.push({ ts, value })
    if (list.length > MAX_SAMPLES) list.splice(0, list.length - MAX_SAMPLES)
    this.#prune(list, ts)
  }

  #prune(list, now = this.now()) {
    const cutoff = now - WINDOW_MS
    let drop = 0
    while (drop < list.length && list[drop].ts < cutoff) drop++
    if (drop > 0) list.splice(0, drop)
  }

  turnStarted() {
    this.turnsTotal++
    this.activeTurns++
    this.#touch()
  }

  recordTtft(ms) {
    this.#pushSample(this.ttftSamples, ms)
    this.#touch()
  }

  turnFinished(outcome = 'succeeded', durationMs) {
    if (this.activeTurns > 0) this.activeTurns--
    if (outcome === 'failed') this.turnsFailed++
    else if (outcome === 'stopped') this.turnsStopped++
    else this.turnsSucceeded++
    if (durationMs !== undefined) this.#pushSample(this.durationSamples, durationMs)
    this.#touch()
  }

  recordWsReconnect() { this.wsReconnects++; this.#touch() }
  recordWafBlock() { this.wafBlockedCount++; this.#touch() }
  recordRateLimit429() { this.rateLimited429Count++; this.#touch() }
  recordContextTruncation() { this.contextTruncations++; this.#touch() }
  recordQuestionWait() { this.questionWaits++; this.#touch() }
  recordApprovalWait() { this.approvalWaits++; this.#touch() }
  recordCompaction() { this.compactions++; this.#touch() }

  snapshot() {
    const now = this.now()
    this.#prune(this.ttftSamples, now)
    this.#prune(this.durationSamples, now)
    const ttftValues = this.ttftSamples.map(item => item.value)
    const durationValues = this.durationSamples.map(item => item.value)
    return {
      startedAt: this.startedAt,
      updatedAt: this.updatedAt,
      turnsTotal: this.turnsTotal,
      turnsSucceeded: this.turnsSucceeded,
      turnsFailed: this.turnsFailed,
      turnsStopped: this.turnsStopped,
      activeTurns: this.activeTurns,
      avgTtftMs: average(ttftValues),
      p95TtftMs: percentile(ttftValues, 0.95),
      avgDurationMs: average(durationValues),
      p95DurationMs: percentile(durationValues, 0.95),
      wsReconnects: this.wsReconnects,
      wafBlockedCount: this.wafBlockedCount,
      rateLimited429Count: this.rateLimited429Count,
      contextTruncations: this.contextTruncations,
      questionWaits: this.questionWaits,
      approvalWaits: this.approvalWaits,
      compactions: this.compactions,
      sampleCount: {
        ttft: ttftValues.length,
        duration: durationValues.length,
      },
    }
  }
}
