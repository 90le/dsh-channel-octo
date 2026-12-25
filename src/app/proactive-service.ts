/**
 * Long-lived ProactiveService backed by durable SQLite proactive_routes and
 * proactive_ledger in RegistryDb.
 *
 * Sliding-window rate limits, 24h idempotency keys, and in-flight claims all
 * survive process restarts (fixes v2 per-request reset bug).
 */
import {
  ProactivePushRequestSchema,
  ProactiveRouteSchema,
  type ChannelType,
  type ProactivePushRequest,
  type ProactivePushResult,
  type ProactiveRoute,
  type ProactiveRoutesResponse,
} from '../contracts/index.ts'
import {
  boundedMarkdown,
  normalizeDisplayCard,
  renderDisplayCard,
  textSegments,
  type DisplayCardProfile,
} from '../core/index.ts'
import {
  isInQuietHours,
  type RegistryDb,
  type StoredProactiveRoute,
} from '../infra/sqlite/index.ts'
import { AppError } from './errors.ts'

export { isInQuietHours }

export interface ProactiveSenderAdapter {
  verifyAccess(
    accountId: string,
    route: { readonly channel_type: ChannelType; readonly channel_id: string },
    signal?: AbortSignal,
  ): Promise<boolean>
  sendText(
    accountId: string,
    route: { readonly channel_type: ChannelType; readonly channel_id: string },
    text: string,
    signal?: AbortSignal,
  ): Promise<string>
  sendCard(
    accountId: string,
    route: { readonly channel_type: ChannelType; readonly channel_id: string },
    frame: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<string>
  getDisplayCardProfile?(
    accountId: string,
    signal?: AbortSignal,
  ): Promise<DisplayCardProfile | undefined>
}

export interface ProactiveServiceOptions {
  readonly registry: RegistryDb
  readonly sender?: ProactiveSenderAdapter
  readonly now?: () => number
  readonly getAccountRevision?: (accountId: string) => string
}

function toProactiveRouteDto(stored: StoredProactiveRoute): ProactiveRoute {
  return {
    routeId: stored.routeId,
    channel_type: stored.channel_type,
    channel_id: stored.channel_id,
    label: stored.label ?? null,
    enabled: stored.enabled,
    rateLimit: {
      max: stored.rateLimit.max,
      windowMs: stored.rateLimit.windowMs,
    },
    quietHours: stored.quietHours ?? null,
  }
}

export class ProactiveService {
  readonly #registry: RegistryDb
  #sender: ProactiveSenderAdapter | undefined
  readonly #now: () => number
  readonly #getAccountRevision: ((accountId: string) => string) | undefined

  constructor(options: ProactiveServiceOptions) {
    this.#registry = options.registry
    this.#sender = options.sender
    this.#now = options.now ?? Date.now
    this.#getAccountRevision = options.getAccountRevision
  }

  setSender(sender: ProactiveSenderAdapter | undefined): void {
    this.#sender = sender
  }

  listRoutes(accountId: string): ProactiveRoutesResponse {
    const entry = this.#registry.getAccount(accountId)
    if (!entry) throw new AppError('account_not_found')
    const routes = this.#registry.listProactiveRoutes(accountId)
      .filter((r) => !r.revoked)
      .map(toProactiveRouteDto)
    return {
      accountId,
      accountRevision: this.#getAccountRevision?.(accountId) ?? entry.revision,
      routes,
    }
  }

  saveRoute(accountId: string, rawRoute: ProactiveRoute): ProactiveRoutesResponse {
    const entry = this.#registry.getAccount(accountId)
    if (!entry) throw new AppError('account_not_found')
    const parsed = ProactiveRouteSchema.safeParse(rawRoute)
    if (!parsed.ok) {
      throw new AppError('invalid_route', parsed.error.message)
    }
    this.#registry.upsertProactiveRoute(accountId, parsed.value, this.#now())
    return this.listRoutes(accountId)
  }

  setRouteEnabled(
    accountId: string,
    channelType: ChannelType,
    channelId: string,
    enabled: boolean,
  ): boolean {
    return this.#registry.setProactiveRouteEnabled(accountId, channelType, channelId, enabled, this.#now())
  }

  revokeRoute(accountId: string, channelType: ChannelType, channelId: string): boolean {
    return this.#registry.revokeProactiveRoute(accountId, channelType, channelId, this.#now())
  }

  deleteRoute(accountId: string, channelType: ChannelType, channelId: string): boolean {
    return this.#registry.deleteProactiveRoute(accountId, channelType, channelId)
  }

  pruneLedger(nowMs = this.#now()): { removedKeys: number; removedRateEvents: number } {
    return this.#registry.pruneProactiveLedger(nowMs)
  }

  async push(
    accountId: string,
    rawRequest: ProactivePushRequest,
    signal?: AbortSignal,
  ): Promise<ProactivePushResult> {
    const entry = this.#registry.getAccount(accountId)
    if (!entry) throw new AppError('account_not_found')
    const parsed = ProactivePushRequestSchema.safeParse(rawRequest)
    if (!parsed.ok) {
      throw new AppError('invalid_route', parsed.error.message)
    }
    const req = parsed.value
    const hasCard = req.card !== undefined && req.card !== null
    const hasText = typeof req.text === 'string' && req.text.trim().length > 0
    if (!hasCard && !hasText) {
      throw new AppError('invalid_route', 'expected text or card payload')
    }
    if (!this.#sender) {
      throw new AppError('channel_not_configured', 'proactive sender unavailable')
    }

    const nowMs = this.#now()
    const claim = this.#registry.claimProactivePush({
      accountId,
      channelType: req.channel_type,
      channelId: req.channel_id,
      idempotencyKey: req.idempotencyKey,
      nowMs,
    })

    if (!claim.allowed) {
      return {
        ok: false,
        blocked: true,
        reason: claim.reason,
        ...(claim.retryAfterMs !== undefined ? { retryAfterMs: claim.retryAfterMs } : {}),
        idempotencyKey: req.idempotencyKey,
      }
    }

    const routeRef = { channel_type: req.channel_type, channel_id: req.channel_id }

    // Live Octo permission check BEFORE send; release pre-send claim if denied.
    let permitted = false
    try {
      permitted = await this.#sender.verifyAccess(accountId, routeRef, signal)
    } catch {
      this.#registry.releaseProactiveClaim(req.idempotencyKey)
      return {
        ok: false,
        blocked: true,
        reason: 'permission_check_failed',
        idempotencyKey: req.idempotencyKey,
      }
    }

    if (!permitted) {
      this.#registry.releaseProactiveClaim(req.idempotencyKey)
      return {
        ok: false,
        blocked: true,
        reason: 'permission_denied',
        idempotencyKey: req.idempotencyKey,
      }
    }

    try {
      if (hasCard) {
        let frame: Record<string, unknown>
        const normalized = normalizeDisplayCard(req.card)
        const profile = await this.#sender.getDisplayCardProfile?.(accountId, signal)
        if (profile) {
          frame = renderDisplayCard(normalized, profile).frame as unknown as Record<string, unknown>
        } else {
          frame = { card: normalized }
        }
        await this.#sender.sendCard(accountId, routeRef, frame, signal)
        this.#registry.completeProactivePush(req.idempotencyKey, 1, this.#now())
        return {
          ok: true,
          mode: 'card',
          delivered: 1,
          idempotencyKey: req.idempotencyKey,
        }
      }

      const bounded = boundedMarkdown(req.text ?? '')
      const segments = textSegments(bounded)
      const list = segments.length > 0 ? segments : [bounded]
      let delivered = 0
      for (const segment of list) {
        signal?.throwIfAborted()
        await this.#sender.sendText(accountId, routeRef, segment, signal)
        delivered += 1
      }
      this.#registry.completeProactivePush(req.idempotencyKey, delivered, this.#now())
      return {
        ok: true,
        mode: 'text',
        delivered,
        idempotencyKey: req.idempotencyKey,
      }
    } catch (error) {
      // Retain the idempotency key so uncertain outbound sends never auto-replay.
      this.#registry.failProactivePush(req.idempotencyKey, this.#now())
      throw error
    }
  }
}
