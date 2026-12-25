/**
 * WAF 403 elastic fallback state machine:
 *   compact -> display -> typing
 *
 * CRITICAL INVARIANT: Official JSON business 403 errors (err.shared.* / err.server.*)
 * NEVER trigger WAF fallback and must fail closed.
 */
import type { OctoCardHealth, WafProfile } from '../../contracts/index.ts'

export const WAF_FALLBACK_ORDER: readonly WafProfile[] = Object.freeze([
  'compact',
  'display',
  'typing',
])

const OFFICIAL_CODE_PREFIX_RE = /^err\.(?:shared|server)\.[A-Za-z0-9_.-]+$/
const HTML_CONTENT_TYPE_RE = /^\s*(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i

export interface WafErrorLike {
  readonly status?: number
  readonly officialCode?: string | null
  readonly isOfficial?: boolean
  readonly wafBlocked?: boolean
  readonly contentType?: string | null
}

export interface WafFallbackDecision {
  readonly fellBack: boolean
  readonly previousProfile: WafProfile
  readonly profile: WafProfile
  readonly reason: 'waf_blocked' | 'official_business_403' | 'card_validation_400' | 'already_typing' | 'ignored'
}

export function isOfficialBusiness403(error: WafErrorLike | null | undefined): boolean {
  if (!error || error.status !== 403) return false
  if (error.isOfficial === true) return true
  if (typeof error.officialCode === 'string' && OFFICIAL_CODE_PREFIX_RE.test(error.officialCode)) {
    return true
  }
  return false
}

export function isWafBlockSignal(error: WafErrorLike | null | undefined): boolean {
  if (!error) return false
  if (isOfficialBusiness403(error)) return false
  if (error.wafBlocked === true) return true
  if (error.status !== 403) return false
  return typeof error.contentType === 'string' && HTML_CONTENT_TYPE_RE.test(error.contentType)
}

export function nextWafProfile(current: WafProfile): WafProfile {
  if (current === 'compact') return 'display'
  if (current === 'display') return 'typing'
  return 'typing'
}

export class WafFallbackState {
  #profile: WafProfile
  #wafBlockedCount = 0
  #lastWafAt: string | null = null

  constructor(initialProfile: WafProfile = 'compact') {
    this.#profile = initialProfile
  }

  get profile(): WafProfile {
    return this.#profile
  }

  get wafBlockedCount(): number {
    return this.#wafBlockedCount
  }

  get lastWafAt(): string | null {
    return this.#lastWafAt
  }

  canSendCard(): boolean {
    return this.#profile !== 'typing'
  }

  recordError(error: WafErrorLike | null | undefined, nowMs = Date.now()): WafFallbackDecision {
    const previousProfile = this.#profile
    if (isOfficialBusiness403(error)) {
      return {
        fellBack: false,
        previousProfile,
        profile: this.#profile,
        reason: 'official_business_403',
      }
    }

    if (isWafBlockSignal(error)) {
      this.#wafBlockedCount += 1
      this.#lastWafAt = new Date(nowMs).toISOString()
      const next = nextWafProfile(this.#profile)
      if (next === this.#profile) {
        return {
          fellBack: false,
          previousProfile,
          profile: this.#profile,
          reason: 'already_typing',
        }
      }
      this.#profile = next
      return {
        fellBack: true,
        previousProfile,
        profile: this.#profile,
        reason: 'waf_blocked',
      }
    }

    if (error?.status === 400 && this.#profile === 'compact') {
      this.#profile = 'display'
      return {
        fellBack: true,
        previousProfile,
        profile: this.#profile,
        reason: 'card_validation_400',
      }
    }

    return {
      fellBack: false,
      previousProfile,
      profile: this.#profile,
      reason: 'ignored',
    }
  }

  reset(profile: WafProfile = 'compact', clearCounters = false): void {
    this.#profile = profile
    if (clearCounters) {
      this.#wafBlockedCount = 0
      this.#lastWafAt = null
    }
  }

  getHealth(): OctoCardHealth {
    return {
      profile: this.#profile,
      wafBlockedCount: this.#wafBlockedCount,
      lastWafAt: this.#lastWafAt,
    }
  }
}
