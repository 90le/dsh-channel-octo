/**
 * Top-level BotSupervisor coordinator owning:
 *   - AccountFSM per bot
 *   - LaneScheduler per bot (0 idle SQL/s, <1ms wakeup)
 *   - RuntimeDb per bot (per-bot runtime.sqlite)
 *   - OctoClient, ChannelApi, DshHost, AccountTelemetry, TurnRunner, RecoveryService
 *   - Late credential exponential backoff restore
 *   - CLOSE_DEADLINE_MS = 4000 graceful shutdown
 *   - listOverrides / listChannels using RuntimeDb.navigationChannelSummaries() (never Map.map()!)
 *   - overview() returning full OverviewResponse (with real metrics.turnsTotal!)
 *   - Workspace instructions read/save
 *   - Native bot commands publish/clear
 *   - Typed Delta SSE event emitter (subscribeEvents)
 */
import { join } from 'node:path'
import {
  AccountCreateInputSchema,
  AccountUpdateInputSchema,
  CLOSE_DEADLINE_MS,
  type AccountCreateInput,
  type AccountId,
  type AccountOptionsResponse,
  type AccountRecord,
  type AccountRulesUpdate,
  type AccountStatus,
  type AccountSummary,
  type AccountUpdateInput,
  type ChannelListResponse,
  type ChannelOverride,
  type ChannelSummary,
  type ConversationSummary,
  type DoctorReport,
  type DshRuntimeServices,
  type OctoCardHealth,
  type OverridesResponse,
  type OverviewResponse,
  type ProactivePushRequest,
  type ProactivePushResult,
  type ProactiveRoutesResponse,
  type ReviewListResponse,
  type ReviewListOptions,
  type SaveOverrideInput,
  type ServerEndpointInput,
  type SseEvent,
  type TelemetrySnapshot,
  type UpgradeCheckResponse,
  type WorkspaceInstructionsResponse,
} from '../contracts/index.ts'
import type {
  EcoSkillSnippetResult,
  OctoAppController,
  ProactiveRouteMutationInput,
  VerifyTokenResponse,
} from '../api/types.ts'
import { AccountFSM, parseRouteKey, type DisplayCardProfile } from '../core/index.ts'
import { ChannelApi } from '../infra/channel-api/index.ts'
import {
  DshHost,
  readWorkspaceInstructions,
  saveInstruction,
  type InstructionFileName,
} from '../infra/dsh/index.ts'
import { generateEcoAgentsSnippet } from '../infra/eco/index.ts'
import { OctoClient, admit, admittedJobMessage, receiveRealtime, type AdmittedMessage, type OctoBotConfig } from '../infra/octo/index.ts'
import { RegistryDb, RuntimeDb, type StoredAccountEntry } from '../infra/sqlite/index.ts'
import { AccountRegistryService, type VaultCredentialsLike } from './account-registry.ts'
import { EcoService } from './eco-service.ts'
import { AppError } from './errors.ts'
import { LaneScheduler } from './lane-scheduler.ts'
import { OpsService } from './ops-service.ts'
import { ProactiveService } from './proactive-service.ts'
import { RecoveryService } from './recovery-service.ts'
import { AccountTelemetry, createEmptyMetrics } from './telemetry.ts'
import { TurnRunner } from './turn-runner.ts'

export interface BotSupervisorOptions {
  readonly dataDir: string
  readonly registry?: RegistryDb
  readonly ctx: DshRuntimeServices
  readonly credentials?: VaultCredentialsLike
  readonly uiVersion?: string
  readonly binDir?: string
  readonly backupDir?: string
  readonly canManage?: boolean
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
  readonly log?: (event: string) => void
  readonly disableRealtime?: boolean
  readonly createDshHost?: (entry: StoredAccountEntry) => DshHost
  readonly createRuntimeDb?: (entry: StoredAccountEntry) => RuntimeDb
}

export interface ManagedBotRuntime {
  readonly accountId: AccountId
  entry: StoredAccountEntry
  readonly fsm: AccountFSM
  readonly store: RuntimeDb
  readonly api: OctoClient
  readonly channelApi: ChannelApi
  readonly dsh: DshHost
  readonly telemetry: AccountTelemetry
  readonly turnRunner: TurnRunner
  readonly recovery: RecoveryService
  readonly scheduler: LaneScheduler
  token: string
  ownerUid?: string
  connectionIssue?: string
  realtimeAbort?: AbortController
  realtimeTask?: Promise<void>
}

function buildBotConfig(account: AccountRecord, ownerUid?: string): OctoBotConfig {
  return {
    botUid: account.botUid,
    spaceId: account.spaceId,
    botKind: account.botKind,
    ...(ownerUid ? { ownerUid } : {}),
    transport: account.transport,
    senderPolicy: account.senderPolicy,
    channelPolicy: account.channelPolicy,
    mentionPolicy: account.mentionPolicy,
    allowFiles: account.allowFiles,
    dmCommands: account.dmCommands,
    groupCommands: account.groupCommands,
    allowed: new Set(account.allowedUids),
    groups: new Set(account.allowedGroupIds),
    threads: new Set(account.allowedThreadIds),
  }
}

// These values are captured by the host, mounted tools or client. Mutable
// routing policy is refreshed separately and does not interrupt normal turns.
const RUNTIME_SETTINGS = [
  'secretRef', 'cwd', 'provider', 'model', 'reasoningEffort', 'permission',
  'agentPreset', 'toolScope', 'allowFiles', 'timeoutMs',
] as const

export class BotSupervisor implements OctoAppController {
  readonly dataDir: string
  readonly uiVersion: string
  readonly canManage: boolean
  readonly registryDb: RegistryDb
  readonly registry: AccountRegistryService
  readonly proactive: ProactiveService
  readonly ops: OpsService
  readonly eco: EcoService

  readonly #ctx: DshRuntimeServices
  readonly #fetchImpl: typeof fetch | undefined
  readonly #now: () => number
  readonly #log: (event: string) => void
  readonly #disableRealtime: boolean
  readonly #createDshHost: BotSupervisorOptions['createDshHost']
  readonly #createRuntimeDb: BotSupervisorOptions['createRuntimeDb']
  readonly #ownsRegistryDb: boolean

  readonly #runtimes = new Map<AccountId, ManagedBotRuntime>()
  readonly #starts = new Map<AccountId, {
    revision: string
    cancel: () => void
    ready: Promise<ManagedBotRuntime | null>
  }>()
  readonly #stops = new Map<AccountId, {
    done: Promise<void>
    shorten: (ms: number) => void
    failedStore?: RuntimeDb
  }>()
  readonly #fsms = new Map<AccountId, AccountFSM>()
  readonly #telemetries = new Map<AccountId, AccountTelemetry>()
  readonly #retryTimers = new Map<AccountId, ReturnType<typeof setTimeout>>()
  readonly #retryAttempts = new Map<AccountId, number>()
  readonly #sseListeners = new Map<(event: SseEvent) => void, (() => boolean) | undefined>()
  #eventVersion = 1
  #started = false
  #shutdown = false

  constructor(options: BotSupervisorOptions) {
    this.dataDir = options.dataDir
    this.uiVersion = options.uiVersion ?? '3.0.0'
    this.canManage = options.canManage ?? true
    this.#ctx = options.ctx
    this.#fetchImpl = options.fetchImpl
    this.#now = options.now ?? Date.now
    this.#log = options.log ?? (() => {})
    this.#disableRealtime = options.disableRealtime ?? false
    this.#createDshHost = options.createDshHost
    this.#createRuntimeDb = options.createRuntimeDb

    if (options.registry) {
      this.registryDb = options.registry
      this.#ownsRegistryDb = false
    } else {
      this.registryDb = new RegistryDb(join(options.dataDir, 'registry.sqlite'))
      this.#ownsRegistryDb = true
    }

    this.registry = new AccountRegistryService({
      registry: this.registryDb,
      ctx: options.ctx,
      credentials: options.credentials,
      fetchImpl: options.fetchImpl,
      now: this.#now,
      onServerChanged: (server) => {
        this.#emit({
          type: 'server.updated',
          version: this.#nextVersion(),
          current: server.endpoint,
          pending: server.pendingEndpoint,
          ts: this.#now(),
        })
      },
      onAccountChanged: (entry, action, tokenChanged) => {
        if (action === 'remove') return
        const rt = this.#runtimes.get(entry.account.id)
        if (rt && (tokenChanged || RUNTIME_SETTINGS.some(key => rt.entry.account[key] !== entry.account[key]))) {
          // Revoke synchronously at commit, before stale mounted tools can run.
          // The mutation below waits for the drain before starting a replacement.
          void this.stopAccount(entry.account.id).catch(() => this.#log('account_close_failed'))
        } else if (rt) {
          rt.channelApi.updatePolicy(entry.account)
          rt.entry = entry
        }
        this.#emit({
          type: 'account.updated',
          version: this.#nextVersion(),
          account: this.#accountSummary(entry),
          ts: this.#now(),
        })
      },
    })

    this.proactive = new ProactiveService({
      registry: this.registryDb,
      now: this.#now,
      getAccountRevision: (accountId) => this.registry.getEntry(accountId)?.revision ?? '',
      sender: {
        verifyAccess: async (accountId, route, signal) => {
          const rt = this.#runtimes.get(accountId)
          if (!rt) return false
          const acc = rt.entry.account
          if (route.channel_type === 1) {
            return acc.senderPolicy === 'octo' || acc.allowedUids.includes(route.channel_id)
          }
          if (acc.botKind === 'app') return false
          const groupId = route.channel_id.split('____')[0]
          if (!groupId) return false
          if (acc.channelPolicy === 'allowlist') {
            const allowed = route.channel_type === 2
              ? acc.allowedGroupIds.includes(route.channel_id)
              : acc.allowedThreadIds.includes(route.channel_id)
            if (!allowed) return false
          }
          const members = await rt.api.getGroupMembers(groupId, signal, { bypassCache: true })
          return members.some((m) => m.uid === acc.botUid)
        },
        sendText: async (accountId, route, text, signal) => {
          const rt = this.#runtimes.get(accountId)
          if (!rt) throw new AppError('channel_not_configured')
          return rt.api.send(route.channel_id, text, signal, route.channel_type)
        },
        sendCard: async (accountId, route, frame, signal) => {
          const rt = this.#runtimes.get(accountId)
          if (!rt) throw new AppError('channel_not_configured')
          return rt.api.progressCard(route, frame, signal)
        },
        getDisplayCardProfile: async (accountId, signal) => {
          const rt = this.#runtimes.get(accountId)
          if (!rt) return undefined
          try {
            const profile = await rt.api.cardProfile(signal)
            return profile && typeof profile === 'object' ? (profile as DisplayCardProfile) : undefined
          } catch {
            return undefined
          }
        },
      },
    })

    this.eco = new EcoService({
      binDir: options.binDir ?? join(options.dataDir, 'bin'),
      registry: this.registryDb,
      resolveCwd: (accountId) => this.registry.getEntry(accountId)?.account.cwd ?? null,
      fetchImpl: options.fetchImpl,
    })

    this.ops = new OpsService({
      registry: this.registryDb,
      getRuntimeStore: (accountId) => this.#runtimes.get(accountId)?.store ?? null,
      getAccountStatus: (accountId) => this.#getStatus(accountId),
      getTelemetry: (accountId) => this.#telemetries.get(accountId) ?? null,
      getCardHealth: (accountId) => this.getCardHealth(accountId),
      binDir: options.binDir ?? join(options.dataDir, 'bin'),
      backupDir: options.backupDir ?? join(options.dataDir, 'backups'),
      now: this.#now,
      onReviewChanged: (accountId, reviewCount) => {
        this.#emit({
          type: 'review.updated',
          version: this.#nextVersion(),
          accountId,
          reviewCount,
          ts: this.#now(),
        })
      },
    })
  }

  // ---- SSE Event Emitter ----

  #nextVersion(): number {
    this.#eventVersion += 1
    return this.#eventVersion
  }

  #emit(event: SseEvent | (() => SseEvent)): void {
    // Materialize expensive metrics synchronously, once, only if someone is listening.
    let snapshot: SseEvent | undefined
    for (const [listener, interested] of this.#sseListeners) {
      try {
        if (interested && !interested()) continue
        snapshot ??= typeof event === 'function' ? event() : event
        listener(snapshot)
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  subscribeEvents(listener: (event: SseEvent) => void, interested?: () => boolean): () => void {
    this.#sseListeners.set(listener, interested)
    try {
      listener({
        type: 'ready',
        version: this.#eventVersion,
        ts: this.#now(),
      })
    } catch {
      // Ignore listener failure on initial ready event.
    }
    return () => {
      this.#sseListeners.delete(listener)
    }
  }

  // ---- FSM & Status Helpers ----

  #getFsm(accountId: AccountId): AccountFSM {
    let fsm = this.#fsms.get(accountId)
    if (!fsm) {
      fsm = new AccountFSM('disabled')
      this.#fsms.set(accountId, fsm)
    }
    return fsm
  }

  #getTelemetry(accountId: AccountId): AccountTelemetry {
    let tracker = this.#telemetries.get(accountId)
    if (!tracker) {
      tracker = new AccountTelemetry(accountId, { now: this.#now })
      this.#telemetries.set(accountId, tracker)
    }
    return tracker
  }

  #getStatus(accountId: AccountId): AccountStatus {
    return this.#fsms.get(accountId)?.state ?? 'disabled'
  }

  #setStatus(accountId: AccountId, event: Parameters<AccountFSM['trySend']>[0], connectionIssue?: string): AccountStatus {
    const fsm = this.#getFsm(accountId)
    const result = fsm.trySend(event, this.#now())
    const next = result.ok ? result.to : fsm.state
    const rt = this.#runtimes.get(accountId)
    if (rt) rt.connectionIssue = connectionIssue
    this.#emit({
      type: 'account.status',
      version: this.#nextVersion(),
      accountId,
      status: next,
      ...(connectionIssue ? { connectionIssue } : {}),
      ts: this.#now(),
    })
    return next
  }

  getRuntime(accountId: AccountId): ManagedBotRuntime | null {
    return this.#runtimes.get(accountId) ?? null
  }

  getCardHealth(accountId: AccountId): OctoCardHealth {
    const rt = this.#runtimes.get(accountId)
    if (rt) return rt.turnRunner.getCardHealth()
    return { profile: 'compact', wafBlockedCount: 0, lastWafAt: null }
  }

  // ---- Account Lifecycle ----

  #runtimeDbPath(accountId: AccountId): string {
    return join(this.dataDir, 'accounts', accountId, 'runtime.sqlite')
  }

  #clearCredentialRetry(accountId: AccountId): void {
    const timer = this.#retryTimers.get(accountId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.#retryTimers.delete(accountId)
    }
    this.#retryAttempts.delete(accountId)
  }

  #scheduleCredentialRetry(accountId: AccountId): void {
    if (!this.#started || this.#retryTimers.has(accountId)) return
    const attempt = (this.#retryAttempts.get(accountId) ?? 0) + 1
    this.#retryAttempts.set(accountId, attempt)
    const delayMs = Math.min(60_000, 2_000 * 2 ** Math.min(attempt - 1, 5))
    const timer = setTimeout(() => {
      this.#retryTimers.delete(accountId)
      if (!this.#started) return
      const entry = this.registry.getEntry(accountId)
      if (!entry?.account.enabled) return
      void this.startAccount(accountId).catch(() => {
        this.#scheduleCredentialRetry(accountId)
      })
    }, delayMs)
    timer.unref?.()
    this.#retryTimers.set(accountId, timer)
  }

  async start(): Promise<void> {
    if (this.#shutdown && (this.#ownsRegistryDb || this.#stops.size)) return
    this.#shutdown = false
    this.#started = true
    const entries = this.registry.listEntries()
    await Promise.allSettled(
      entries.filter((e) => e.account.enabled).map((e) => this.#startEntry(e)),
    )
  }

  async startAccount(accountId: AccountId): Promise<ManagedBotRuntime | null> {
    if (this.#shutdown) return null
    return this.#startEntry(this.registry.requireEntry(accountId))
  }

  async #startEntry(entry: StoredAccountEntry): Promise<ManagedBotRuntime | null> {
    if (this.#shutdown) return null
    const accountId = entry.account.id
    const existing = this.#runtimes.get(accountId)
    if (existing) return existing
    const pending = this.#starts.get(accountId)
    if (pending?.revision === entry.revision) return pending.ready
    if (pending) this.#cancelStart(accountId)
    if (!entry.account.enabled) return null

    // The host vault has no cancellation API. Settle our wait even if the
    // provider never returns, and also propagate cancellation to Octo.
    const controller = new AbortController()
    const canceled = Promise.withResolvers<undefined>()
    const cancel = () => {
      controller.abort()
      canceled.resolve(undefined)
    }
    const ready = this.#bootAccount(entry, controller.signal, canceled.promise).finally(() => {
      if (this.#starts.get(accountId)?.cancel === cancel) this.#starts.delete(accountId)
    })
    this.#starts.set(accountId, { revision: entry.revision, cancel, ready })
    return ready
  }

  #cancelStart(accountId: AccountId): void {
    const pending = this.#starts.get(accountId)
    if (pending) {
      this.#starts.delete(accountId)
      pending.cancel()
    }
    const fsm = this.#fsms.get(accountId)
    if (!this.#runtimes.has(accountId) && !this.#stops.has(accountId) && fsm?.can('stop')) {
      this.#setStatus(accountId, 'stop')
      if (fsm.can('stopped')) this.#setStatus(accountId, 'stopped')
    }
  }

  async #bootAccount(
    entry: StoredAccountEntry,
    signal: AbortSignal,
    canceled: Promise<undefined>,
  ): Promise<ManagedBotRuntime | null> {
    const accountId = entry.account.id
    const draining = this.#stops.get(accountId)
    if (draining) {
      await Promise.race([draining.done, canceled])
      if (signal.aborted || this.#shutdown) return null
    }
    const fsm = this.#getFsm(accountId)
    const token = await Promise.race([this.registry.resolveToken(entry), canceled])
    if (signal.aborted) return null
    if (!token) {
      this.#setStatus(accountId, 'credentials_missing', 'credentials_unavailable')
      this.#scheduleCredentialRetry(accountId)
      return null
    }
    this.#clearCredentialRetry(accountId)

    if (fsm.state === 'waiting_credentials') {
      this.#setStatus(accountId, 'credentials_restored')
    } else if (fsm.state === 'disabled' || fsm.state === 'faulted') {
      this.#setStatus(accountId, 'enable')
    }

    if (signal.aborted) return null
    const apiBase = this.registry.getServerConfig().endpoint
    const api = new OctoClient({
      apiBase,
      token,
      fetchImpl: this.#fetchImpl,
      now: this.#now,
    })
    const initialIdentity = await Promise.race([api.identify(signal).catch(() => undefined), canceled])
    if (signal.aborted) return null

    // Rules can change while the credential or identity lookup is pending.
    // Do not allocate a database until all asynchronous startup work is done.
    const current = this.registry.getEntry(accountId)
    if (!current?.account.enabled) return null
    let store: RuntimeDb | undefined
    try {
      store = this.#createRuntimeDb
        ? this.#createRuntimeDb(current)
        : new RuntimeDb(this.#runtimeDbPath(accountId), current.account.botUid)
      return this.#activateAccount(current, token, api, store, initialIdentity?.ownerUid)
    } catch (error) {
      if (!this.#runtimes.has(accountId)) {
        store?.close()
        this.#setStatus(accountId, 'fatal_error', 'account_start_failed')
      }
      throw error
    }
  }

  #activateAccount(
    entry: StoredAccountEntry,
    token: string,
    api: OctoClient,
    store: RuntimeDb,
    initialOwnerUid: string | undefined,
  ): ManagedBotRuntime | null {
    const accountId = entry.account.id
    const fsm = this.#getFsm(accountId)
    try {
      const restored = store.backfillSentSessions()
      if (restored > 0) this.#log(`conversations_backfilled:${restored}`)
    } catch {
      // Non-fatal; never block bot startup.
    }
    const telemetry = this.#getTelemetry(accountId)
    telemetry.setReviewCount(store.reviewCount(), this.#now())

    const runtimeRef: { current?: ManagedBotRuntime } = {}

    const channelApi = new ChannelApi({
      request: (path, body, signal, opts) => api.requestRaw(path, body, signal, opts),
      verifyAccount: (signal) => api.verify(entry.account.botUid, entry.account.spaceId, signal),
      config: {
        botUid: entry.account.botUid,
        spaceId: entry.account.spaceId,
        botKind: entry.account.botKind,
        get ownerUid() {
          return runtimeRef.current?.ownerUid ?? initialOwnerUid
        },
        senderPolicy: entry.account.senderPolicy,
        channelPolicy: entry.account.channelPolicy,
        mentionPolicy: entry.account.mentionPolicy,
        transport: entry.account.transport,
        allowFiles: entry.account.allowFiles,
        allowed: entry.account.allowedUids,
        groups: entry.account.allowedGroupIds,
        threads: entry.account.allowedThreadIds,
      },
      invalidateMembers: (groupNo) => api.invalidateMembers(groupNo),
      invalidateRules: (groupNo, threadId) => api.invalidateRules(groupNo, threadId),
    })
    if (entry.account.botKind === 'app') {
      api.setAppMessageVerifier(channelApi.appMessage.bind(channelApi))
    }

    const dsh = this.#createDshHost
      ? this.#createDshHost(entry)
      : new DshHost(this.#ctx, entry.account.cwd, entry.account.timeoutMs, {
          provider: entry.account.provider,
          model: entry.account.model,
          reasoningEffort: entry.account.reasoningEffort,
          permission: entry.account.permission,
          agentPreset: entry.account.agentPreset,
        })

    const scheduler = new LaneScheduler(
      store,
      async (scheduled, signal) => {
        const job = store.dispatchJob(scheduled.seq)
        if (!job || !runtimeRef.current) return
        await runtimeRef.current.turnRunner.execute(job, signal)
      },
      {
        maxConcurrentTurns: entry.account.maxConcurrentTurns,
        now: this.#now,
        onError: () => {
          this.#log(`scheduler_job_error:${accountId}`)
        },
      },
    )

    // A redelivered stop or answer must never act on the next turn. Prepare
    // without side effects, then consume only after the inbound ID is durable.
    const prepareIntercept = (message: AdmittedMessage): (() => void) | undefined => {
      const runner = runtimeRef.current?.turnRunner
      if (!runner) return undefined
      return message.command === 'stop'
        ? () => { runner.stopRoute(message.channelType, message.channelId) }
        : runner.prepareQuestionText(message)
    }
    const recovery = new RecoveryService({
      store,
      api,
      getBotConfig: () => buildBotConfig(
        runtimeRef.current?.entry.account ?? entry.account,
        runtimeRef.current?.ownerUid ?? initialOwnerUid,
      ),
      transport: () => (runtimeRef.current?.entry.account ?? entry.account).transport,
      onEnqueued: () => scheduler.wake(),
      onRecoveredJob: (type, id, seq) => runtimeRef.current?.turnRunner.notifyQueued(type, id, seq),
      onPollError: () => this.#log('recovery_poll_failed'),
      onCardEvent: async (event, signal) => {
        await runtimeRef.current?.turnRunner.handleCardEvent(event, signal)
      },
      prepareIntercept,
      now: this.#now,
    })

    const turnRunner = new TurnRunner({
      accountId,
      getAccount: () => runtimeRef.current?.entry.account ?? entry.account,
      getBotConfig: () => buildBotConfig(
        runtimeRef.current?.entry.account ?? entry.account,
        runtimeRef.current?.ownerUid ?? initialOwnerUid,
      ),
      getApiBase: () => this.registry.getServerConfig().endpoint,
      getToken: () => runtimeRef.current?.token ?? token,
      store,
      api,
      channelApi,
      dsh,
      telemetry,
      fetchImpl: this.#fetchImpl,
      onCardOpened: (messageId, kind) => recovery.notifyCardOpened(messageId, kind),
      onCardClosed: (messageId) => recovery.notifyCardClosed(messageId),
      onMetricsChanged: () => {
        const version = this.#nextVersion()
        this.#emit(() => ({
          type: 'metrics.updated',
          version,
          accountId,
          metrics: telemetry.metrics(this.#now()),
          ts: this.#now(),
        }))
      },
      onConversationChanged: (sessionId, route) => {
        this.#emit({
          type: 'conversation.updated',
          version: this.#nextVersion(),
          conversation: {
            id: sessionId,
            accountId,
            accountLabel: (runtimeRef.current?.entry.account ?? entry.account).label,
            type: route.channelType,
            address: route.channelId,
            ...(route.name ? { name: route.name } : {}),
            state: route.state as ConversationSummary['state'],
            historical: false,
            updatedAt: this.#now(),
          },
          ts: this.#now(),
        })
      },
      onReviewChanged: (reviewCount) => {
        this.#emit({
          type: 'review.updated',
          version: this.#nextVersion(),
          accountId,
          reviewCount,
          ts: this.#now(),
        })
      },
      now: this.#now,
      log: this.#log,
    })

    const runtime: ManagedBotRuntime = {
      accountId,
      entry,
      fsm,
      store,
      api,
      channelApi,
      dsh,
      telemetry,
      turnRunner,
      recovery,
      scheduler,
      token,
      ...(initialOwnerUid ? { ownerUid: initialOwnerUid } : {}),
    }
    runtimeRef.current = runtime
    this.#runtimes.set(accountId, runtime)

    if (!this.#disableRealtime && entry.account.transport === 'websocket') {
      const ctrl = new AbortController()
      runtime.realtimeAbort = ctrl
      runtime.realtimeTask = receiveRealtime({
        api,
        botUid: entry.account.botUid,
        signal: ctrl.signal,
        log: this.#log,
        accept: (message) => {
          const admitted = admit({
            message: {
              message_id: message.messageId,
              message_seq: message.messageSeq,
              from_uid: message.fromUid,
              channel_id: message.channelId,
              channel_type: message.channelType,
              timestamp: message.timestamp,
              payload: message.payload,
            },
          }, buildBotConfig(runtime.entry.account, runtime.ownerUid ?? initialOwnerUid))
          if (!admitted || ctrl.signal.aborted || store.inboxSeen(admitted.messageId)) return
          const intercept = prepareIntercept(admitted)
          if (intercept) {
            store.markInboxSeen(admitted.messageId)
            intercept()
            return
          }
          const added = store.addJob(admitted.messageId, admittedJobMessage(admitted), this.#now())
          if (added.inserted) {
            if (added.seq !== null) runtime.turnRunner.notifyQueued(admitted.channelType, admitted.channelId, added.seq)
            if (!recovery.beforeLiveDispatch(admitted.messageId)) scheduler.enqueue(admitted.channelType, admitted.channelId)
          }
        },
        connection: (online) => {
          if (online) {
            this.#setStatus(accountId, 'connected')
          } else if (!ctrl.signal.aborted && fsm.can('disconnected')) {
            this.#setStatus(accountId, 'disconnected', 'ws_disconnected')
          }
        },
        onReconnect: () => {
          telemetry.recordWsReconnect(this.#now())
          if (!runtime.ownerUid) {
            void api.identify(ctrl.signal)
              .then((id) => {
                if (id.ownerUid) runtime.ownerUid = id.ownerUid
              })
              .catch(() => {})
          }
          recovery.requestRecoveryPass()
        },
      }).catch((error) => {
        if (!ctrl.signal.aborted) {
          this.#setStatus(accountId, 'fatal_error', error instanceof Error ? error.message : 'ws_error')
        }
      })
    } else {
      this.#setStatus(accountId, 'connected')
    }

    // A synchronous status subscriber can have stopped this runtime already.
    if (this.#runtimes.get(accountId) !== runtime) return null
    recovery.start()
    scheduler.wake()
    return runtime
  }

  async stopAccount(accountId: AccountId, deadlineMs = CLOSE_DEADLINE_MS): Promise<void> {
    this.#cancelStart(accountId)
    this.#clearCredentialRetry(accountId)
    const stopping = this.#stops.get(accountId)
    if (stopping?.failedStore) {
      // Keep a busy handle quarantined until a later close succeeds.
      stopping.failedStore.close()
      this.#stops.delete(accountId)
      this.#setStatus(accountId, 'stop')
      return
    }
    if (stopping) {
      stopping.shorten(deadlineMs)
      return stopping.done
    }
    const runtime = this.#runtimes.get(accountId)
    if (!runtime) return

    // Unpublish synchronously. A simultaneous enable waits for this same close
    // before it is allowed to acquire another handle to the account database.
    this.#runtimes.delete(accountId)
    const drain = Promise.withResolvers<void>()
    let timer: ReturnType<typeof setTimeout> | undefined
    let due = Infinity
    const shorten = (ms: number) => {
      const limit = Math.max(0, Math.min(CLOSE_DEADLINE_MS, ms))
      const end = performance.now() + limit
      if (end >= due) return
      due = end
      clearTimeout(timer)
      timer = setTimeout(drain.resolve, limit)
      timer.unref?.()
    }
    const done = drain.promise.then(() => {
      clearTimeout(timer)
      if (runtime.telemetry.endGeneration() > 0) {
        this.#emit({
          type: 'metrics.updated', version: this.#nextVersion(), accountId,
          metrics: runtime.telemetry.metrics(), ts: this.#now(),
        })
      }
      try {
        runtime.store.close()
      } catch (error) {
        this.#stops.get(accountId)!.failedStore = runtime.store
        this.#setStatus(accountId, 'fatal_error', 'account_close_failed')
        throw error
      }
      this.#stops.delete(accountId)
      this.#setStatus(accountId, 'stopped')
    })
    this.#stops.set(accountId, { done, shorten })
    shorten(deadlineMs)
    this.#setStatus(accountId, 'stop')
    const recoveryDrain = runtime.recovery.stop()
    runtime.channelApi.revoke()
    runtime.turnRunner.abortAll()
    runtime.realtimeAbort?.abort()

    void Promise.allSettled([
      recoveryDrain,
      runtime.scheduler.stop({ deadlineMs }),
      runtime.realtimeTask,
    ]).then(() => drain.resolve())
    return done
  }

  async reconnectAccount(accountId: AccountId, revision?: string): Promise<AccountSummary> {
    const entry = this.registry.requireEntry(accountId)
    if (revision !== undefined && !this.registry.matchesRevision(revision, entry.revision)) {
      throw new AppError('account_changed')
    }
    await Promise.all([this.stopAccount(accountId), this.#startEntry(entry)])
    if (this.#shutdown) throw new AppError('account_transition')
    return this.#accountSummary(this.registry.requireEntry(accountId))
  }

  /**
   * Graceful shutdown respecting CLOSE_DEADLINE_MS = 4000 across all bots.
   */
  async stop(deadlineMs = CLOSE_DEADLINE_MS): Promise<void> {
    const due = performance.now() + Math.min(deadlineMs, CLOSE_DEADLINE_MS)
    this.#shutdown = true
    this.#started = false
    for (const accountId of this.#starts.keys()) this.#cancelStart(accountId)
    for (const accountId of [...this.#retryTimers.keys()]) {
      this.#clearCredentialRetry(accountId)
    }
    const perAccountIds = [...this.#runtimes.keys(), ...this.#stops.keys()]
    const results = await Promise.allSettled(perAccountIds.map((id) => this.stopAccount(id, Math.max(0, due - performance.now()))))
    for (const result of results) if (result.status === 'rejected') throw result.reason
    if (this.#ownsRegistryDb) {
      this.registryDb.close()
    }
  }

  async nativeSessionRemoved(sessionId: string): Promise<void> {
    let forgot = false
    for (const rt of this.#runtimes.values()) {
      if (!rt.store.hasSession(sessionId)) continue
      // api-session/removed also fires on ordinary handle.dispose() after every turn.
      // Only forget the session when persistence explicitly confirms it no longer exists.
      const exists = typeof rt.dsh.exists === 'function'
        ? await rt.dsh.exists(sessionId, undefined, { removed: true }).catch(() => undefined)
        : undefined
      if (exists === false && this.#runtimes.get(rt.accountId) === rt) {
        rt.store.forgetSession(sessionId)
        forgot = true
      }
    }
    if (!forgot) return
    this.#emit({
      type: 'snapshot.stale',
      version: this.#nextVersion(),
      reason: 'session_removed',
      ts: this.#now(),
    })
  }

  get overviewVersion(): number {
    return this.#eventVersion
  }

  // ---- Account CRUD & Catalog Facades ----

  options(): Promise<AccountOptionsResponse> {
    return this.accountOptions()
  }

  accountOptions(): Promise<AccountOptionsResponse> {
    return this.registry.options()
  }

  verify(token: string, accountId?: string, signal?: AbortSignal): Promise<VerifyTokenResponse> {
    return this.verifyToken(token, accountId, signal)
  }

  verifyToken(token: string, accountId?: string, signal?: AbortSignal) {
    return this.registry.verifyToken(token, accountId, signal)
  }

  async save(
    accountId: AccountId | undefined,
    input: AccountCreateInput | AccountUpdateInput,
    signal?: AbortSignal,
  ): Promise<{ account: AccountSummary; accountRevision: string }> {
    if (accountId !== undefined) {
      const parsed = AccountUpdateInputSchema.safeParse(input)
      if (!parsed.ok) throw new AppError('invalid_account', parsed.error.message)
      return this.updateAccount(accountId, parsed.value, signal)
    }
    const parsed = AccountCreateInputSchema.safeParse(input)
    if (!parsed.ok) throw new AppError('invalid_account', parsed.error.message)
    return this.createAccount(parsed.value, signal)
  }

  async setEnabled(accountId: AccountId, input: { readonly enabled: boolean; readonly revision: string }): Promise<AccountSummary> {
    return this.setAccountEnabled(accountId, input.enabled, input.revision)
  }

  async saveRules(accountId: AccountId, input: AccountRulesUpdate): Promise<AccountSummary> {
    return this.saveAccountRules(accountId, input)
  }

  async reconnect(accountId: AccountId, input: { readonly revision: string }): Promise<AccountSummary> {
    return this.reconnectAccount(accountId, input.revision)
  }

  async remove(accountId: AccountId, input: { readonly revision: string }): Promise<{ ok: true; accountRevision: string }> {
    return this.removeAccount(accountId, input.revision)
  }

  diagnose(accountId: AccountId): DoctorReport {
    return this.doctor(accountId)
  }

  saveServer(input: ServerEndpointInput) {
    return this.saveServerEndpoint(input)
  }

  async createAccount(input: AccountCreateInput, signal?: AbortSignal): Promise<{ account: AccountSummary; accountRevision: string }> {
    const saved = await this.registry.createAccount(input, signal)
    if (saved.account.enabled && this.#started) {
      await this.startAccount(saved.account.id).catch(() => {})
    }
    return {
      account: this.#accountSummary(saved),
      accountRevision: this.registry.accountRevision(),
    }
  }

  async updateAccount(accountId: AccountId, input: AccountUpdateInput, signal?: AbortSignal): Promise<{ account: AccountSummary; accountRevision: string }> {
    const saved = await this.registry.updateAccount(accountId, input, signal)
    if (!saved.account.enabled) {
      await this.stopAccount(accountId)
    } else if (!this.#runtimes.has(accountId) && this.#started) {
      await this.startAccount(accountId)
    }
    return {
      account: this.#accountSummary(saved),
      accountRevision: this.registry.accountRevision(),
    }
  }

  async setAccountEnabled(accountId: AccountId, enabled: boolean, revision?: string): Promise<AccountSummary> {
    const saved = this.registry.setAccountEnabled(accountId, enabled, revision)
    if (enabled && this.#started) {
      await this.#startEntry(saved)
    } else if (!enabled) {
      await this.stopAccount(accountId)
    }
    return this.#accountSummary(saved)
  }

  async saveAccountRules(accountId: AccountId, input: AccountRulesUpdate): Promise<AccountSummary> {
    const wasRunning = this.#runtimes.has(accountId)
    const saved = this.registry.saveAccountRules(accountId, input)
    const rt = this.#runtimes.get(accountId)
    if (rt) {
      rt.entry = saved
      rt.scheduler.maxConcurrentTurns = saved.account.maxConcurrentTurns
    } else if (wasRunning && saved.account.enabled && this.#started) {
      await this.#startEntry(saved)
    }
    return this.#accountSummary(saved)
  }

  async removeAccount(accountId: AccountId, revision?: string): Promise<{ ok: true; accountRevision: string }> {
    if (revision !== undefined && !this.registry.matchesRevision(revision, this.registry.requireEntry(accountId).revision)) {
      throw new AppError('account_changed')
    }
    await this.stopAccount(accountId)
    await this.registry.removeAccount(accountId, revision)
    this.#fsms.delete(accountId)
    this.#telemetries.delete(accountId)
    this.#emit({ type: 'snapshot.stale', version: this.#nextVersion(), reason: 'account_removed', ts: this.#now() })
    return { ok: true, accountRevision: this.registry.accountRevision() }
  }

  saveServerEndpoint(input: ServerEndpointInput) {
    return this.registry.saveServerEndpoint(input)
  }

  // ---- Channels & Overrides (NEVER calls .map() on a Map!) ----

  #mergeChannels(live: readonly ChannelSummary[], local: readonly ChannelSummary[]): ChannelSummary[] {
    const seen = new Map<string, ChannelSummary>()
    for (const item of local) {
      seen.set(`${item.channelType}:${item.channelId}`, item)
    }
    for (const item of live) {
      seen.set(`${item.channelType}:${item.channelId}`, item)
    }
    return [...seen.values()]
  }

  async listChannels(
    accountId: AccountId,
    options: { readonly refresh?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<ChannelListResponse> {
    const entry = this.registry.requireEntry(accountId)
    const rt = this.#runtimes.get(accountId)
    const localChannels: ChannelSummary[] = rt ? rt.store.navigationChannelSummaries() : []
    let liveChannels: ChannelSummary[] = []
    let liveFetched = false

    if (rt && entry.account.botKind === 'user' && (options.refresh === true || rt.fsm.state === 'online')) {
      try {
        liveChannels = await rt.api.listJoinedChannels(
          { botKind: entry.account.botKind, spaceId: entry.account.spaceId },
          options.signal,
          { bypassCache: options.refresh === true },
        )
        liveFetched = true
        if (liveChannels.length > 0) {
          const toStore = liveChannels
            .filter((c): c is ChannelSummary & { channelType: 2 | 5 } => c.channelType === 2 || c.channelType === 5)
            .map((c) => [c.channelType, c.channelId, c.name] as [2 | 5, string, string])
          rt.store.rememberNavigationNames(toStore, true)
        }
      } catch {
        liveFetched = false
      }
    }

    return {
      accountId,
      botKind: entry.account.botKind,
      liveFetched,
      channels: this.#mergeChannels(liveChannels, localChannels),
    }
  }

  listOverrides(accountId: AccountId): OverridesResponse {
    const entry = this.registry.requireEntry(accountId)
    const rt = this.#runtimes.get(accountId)
    const overrides = rt ? rt.store.listChannelOverrides() : {}
    // ALWAYS uses RuntimeDb.navigationChannelSummaries() returning typed ChannelSummary[] (NEVER .map() on a Map!).
    const channels: ChannelSummary[] = rt ? rt.store.navigationChannelSummaries() : []
    return {
      accountId,
      accountRevision: entry.revision,
      overrides,
      channels,
    }
  }

  saveOverride(accountId: AccountId, input: SaveOverrideInput): OverridesResponse
  saveOverride(accountId: AccountId, channelId: string, override: ChannelOverride | null): OverridesResponse
  saveOverride(
    accountId: AccountId,
    inputOrChannelId: SaveOverrideInput | string,
    overrideArg?: ChannelOverride | null,
  ): OverridesResponse {
    const channelId = typeof inputOrChannelId === 'string' ? inputOrChannelId : inputOrChannelId.channelId
    const override = typeof inputOrChannelId === 'string' ? (overrideArg ?? null) : inputOrChannelId.override
    this.registry.requireEntry(accountId)
    const rt = this.#runtimes.get(accountId)
    if (!rt) throw new AppError('channel_not_configured')
    try {
      rt.store.saveChannelOverride(channelId, override, this.#now())
    } catch (error) {
      const code = (error as { code?: string })?.code
      if (code === 'channel_override_privilege_escalation') {
        throw new AppError('channel_override_privilege_escalation')
      }
      if (code === 'invalid_channel_id') {
        throw new AppError('invalid_channel_id')
      }
      throw new AppError('invalid_channel_override')
    }
    return this.listOverrides(accountId)
  }

  // ---- Workspace Instructions & Native Bot Commands ----

  accountWorkspaceInstructions(accountId: AccountId): WorkspaceInstructionsResponse {
    return this.readWorkspaceInstructions(accountId)
  }

  readWorkspaceInstructions(accountId: AccountId): WorkspaceInstructionsResponse {
    const entry = this.registry.requireEntry(accountId)
    return readWorkspaceInstructions(entry.account.cwd)
  }

  saveAccountWorkspaceInstruction(
    accountId: AccountId,
    file: InstructionFileName,
    input: { readonly text: string; readonly version: string },
  ): { readonly version: string; readonly bytes: number; readonly exists: boolean } {
    return this.saveWorkspaceInstruction(accountId, file, input)
  }

  saveWorkspaceInstruction(
    accountId: AccountId,
    file: InstructionFileName,
    input: { readonly text: string; readonly version: string },
  ): { readonly version: string; readonly bytes: number; readonly exists: boolean } {
    const entry = this.registry.requireEntry(accountId)
    try {
      const saved = saveInstruction(entry.account.cwd, file, {
        text: input.text,
        revision: input.version,
      })
      return {
        version: saved.revision ?? 'unavailable',
        bytes: saved.bytes ?? 0,
        exists: saved.state === 'present',
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'instruction_unavailable'
      if (msg === 'instruction_changed') throw new AppError('instruction_changed')
      if (msg === 'invalid_instruction') throw new AppError('invalid_instruction')
      throw new AppError('instruction_unavailable')
    }
  }

  updateBotCommands(
    accountId: AccountId,
    input: { readonly action: 'publish' | 'clear'; readonly revision: string },
    signal?: AbortSignal,
  ): Promise<{ ok: true; action: 'publish' | 'clear' }>
  updateBotCommands(
    accountId: AccountId,
    action: 'publish' | 'clear',
    revision: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; action: 'publish' | 'clear' }>
  async updateBotCommands(
    accountId: AccountId,
    inputOrAction: { readonly action: 'publish' | 'clear'; readonly revision: string } | 'publish' | 'clear',
    revisionOrSignal?: string | AbortSignal,
    maybeSignal?: AbortSignal,
  ): Promise<{ ok: true; action: 'publish' | 'clear' }> {
    const action = typeof inputOrAction === 'string' ? inputOrAction : inputOrAction.action
    const revision = typeof inputOrAction === 'string'
      ? (typeof revisionOrSignal === 'string' ? revisionOrSignal : '')
      : inputOrAction.revision
    const signal = typeof inputOrAction === 'string' ? maybeSignal : (revisionOrSignal instanceof AbortSignal ? revisionOrSignal : maybeSignal)
    const entry = this.registry.requireEntry(accountId)
    if (!this.registry.matchesRevision(revision, entry.revision)) throw new AppError('account_changed')
    if (entry.account.botKind === 'app') {
      throw new AppError('app_bot_operation_unavailable')
    }
    if (action !== 'publish' && action !== 'clear') {
      throw new AppError('invalid_bot_commands')
    }
    const rt = this.#runtimes.get(accountId)
    if (!rt) throw new AppError('channel_not_configured')
    try {
      const commands = action === 'clear'
        ? []
        : [
            { command: 'help', description: '查看频道命令帮助' },
            { command: 'status', description: '查看当前会话状态' },
            { command: 'new', description: '开始新会话' },
            { command: 'stop', description: '停止当前频道正在处理的任务' },
            { command: 'compact', description: '压缩当前会话上下文' },
            { command: 'rules', description: '查看当前频道规则' },
            { command: 'tools', description: '查看当前频道可用工具' },
            { command: 'model', description: '查看或切换当前频道模型' },
          ]
      const res = await rt.api.requestRaw('/v1/bot/setCommands', JSON.stringify({ commands }), signal, { method: 'POST' }) as Record<string, unknown> | null | undefined
      if (res && typeof res === 'object' && !Array.isArray(res)) {
        if ((res.status !== undefined && res.status !== 200) || res.error != null || res.ok === false) {
          throw new Error('bot_commands_failed')
        }
      }
      return { ok: true, action }
    } catch {
      throw new AppError('bot_commands_failed')
    }
  }

  // ---- Overview & Ops Facades ----

  #accountSummary(entry: StoredAccountEntry): AccountSummary {
    const id = entry.account.id
    const rt = this.#runtimes.get(id)
    const tracker = this.#telemetries.get(id)
    const metrics = tracker ? tracker.metrics(this.#now()) : createEmptyMetrics()
    return this.registry.toAccountSummary(entry, this.#getStatus(id), metrics, rt?.connectionIssue)
  }

  overview(): OverviewResponse {
    const entries = this.registry.listEntries()
    const accounts: AccountSummary[] = []
    const conversations: ConversationSummary[] = []

    for (const entry of entries) {
      accounts.push(this.#accountSummary(entry))
      const rt = this.#runtimes.get(entry.account.id)
      if (!rt) continue
      const routes = rt.store.overviewSessionRoutes()
      if (routes.length === 0) continue
      const namesMap = rt.store.navigationNamesMap()
      for (const row of routes) {
        const parsed = parseRouteKey(row.route)
        const channelType = parsed?.channelType ?? 1
        const address = parsed?.channelId ?? row.route
        const name = namesMap.get(`${channelType}:${address}`)
        const groupId = channelType === 5 && address.includes('____') ? address.split('____')[0] : undefined
        const groupName = groupId ? namesMap.get(`2:${groupId}`) : undefined
        conversations.push({
          id: row.id,
          accountId: entry.account.id,
          accountLabel: entry.account.label,
          type: channelType,
          address,
          ...(name ? { name } : {}),
          ...(groupId ? { groupId } : {}),
          ...(groupName ? { groupName } : {}),
          ...(row.state ? { state: row.state } : {}),
          ...(row.issue ? { issue: row.issue } : {}),
          historical: false,
          updatedAt: row.updatedAt,
        })
      }
    }

    conversations.sort((a, b) => b.updatedAt - a.updatedAt)

    return {
      version: this.#eventVersion,
      uiVersion: this.uiVersion,
      accountRevision: this.registry.accountRevision(),
      canManage: this.canManage,
      credentialAvailable: this.registry.credentialAvailable,
      server: this.registry.getServerView(),
      accounts,
      conversations: conversations.slice(0, 500),
    }
  }

  listProactiveRoutes(accountId: AccountId): ProactiveRoutesResponse {
    return this.proactive.listRoutes(accountId)
  }

  saveProactiveRoute(accountId: AccountId, input: ProactiveRouteMutationInput): ProactiveRoutesResponse {
    if ('remove' in input) {
      const existing = this.registryDb.listProactiveRoutes(accountId).find((r) => r.routeId === input.routeId)
      if (existing) {
        this.proactive.deleteRoute(accountId, existing.channel_type, existing.channel_id)
        return this.proactive.listRoutes(accountId)
      }
      const sep = input.routeId.indexOf(':')
      const typeNum = sep > 0 ? Number(input.routeId.slice(0, sep)) : NaN
      const channelId = sep > 0 ? input.routeId.slice(sep + 1) : ''
      if ((typeNum === 1 || typeNum === 2 || typeNum === 5) && channelId) {
        this.proactive.deleteRoute(accountId, typeNum, channelId)
        return this.proactive.listRoutes(accountId)
      }
      throw new AppError('route_not_registered')
    }
    const route = 'route' in input ? input.route : input
    return this.proactive.saveRoute(accountId, route)
  }

  proactivePush(accountId: AccountId, input: ProactivePushRequest, signal?: AbortSignal): Promise<ProactivePushResult> {
    return this.proactive.push(accountId, input, signal)
  }

  doctor(accountId: AccountId): DoctorReport {
    return this.ops.doctor(accountId)
  }

  telemetry(accountId: AccountId): TelemetrySnapshot {
    return this.ops.telemetry(accountId)
  }

  listReviews(accountId: AccountId, options?: ReviewListOptions): ReviewListResponse {
    return this.ops.listReviews(accountId, options)
  }

  disposeReview(accountId: AccountId, seq: number, action: 'archive' | 'dismiss' | 'requeue') {
    const res = this.ops.disposeReview(accountId, seq, action)
    if (action === 'requeue' && res.ok) {
      this.#runtimes.get(accountId)?.scheduler.wake()
    }
    return res
  }

  ecoCliStatus(opts?: { readonly refresh?: boolean }) {
    return this.eco.ecoCliStatus(opts)
  }

  checkEcoCliUpdate() {
    return this.eco.checkEcoCliUpdate()
  }

  installEcoCli() {
    return this.eco.installEcoCli()
  }

  applyEcoToWorkspaces(accountIds: string[]) {
    return this.eco.applyEcoToWorkspaces(accountIds)
  }

  ecoSkillSnippet(
    _accountId: string | undefined,
    kind: 'skill' | 'agents',
    opts?: { readonly includeDomains?: string[] },
  ): EcoSkillSnippetResult {
    const status = this.eco.ecoCliStatus()
    const snippetOpts = {
      available: status.available,
      version: status.version,
      ...(opts?.includeDomains ? { includeDomains: opts.includeDomains } : {}),
    }
    const snippet = kind === 'agents'
      ? generateEcoAgentsSnippet(snippetOpts)
      : this.eco.ecoSkillSnippet(snippetOpts)
    return { kind, snippet }
  }

  exportConfig(): Record<string, unknown> {
    return this.ops.exportConfig()
  }

  importConfig(payload: unknown) {
    const result = this.ops.importConfig(payload)
    if (result.importedAccounts > 0 || result.importedRoutes > 0) {
      for (const rt of this.#runtimes.values()) {
        rt.entry = this.registry.requireEntry(rt.accountId)
        rt.channelApi.updatePolicy(rt.entry.account)
        rt.scheduler.maxConcurrentTurns = rt.entry.account.maxConcurrentTurns
      }
      this.#emit({ type: 'snapshot.stale', version: this.#nextVersion(), reason: 'config_imported', ts: this.#now() })
    }
    return result
  }

  upgradeCheck(accountId: string | undefined, opts?: { readonly backup?: boolean }): UpgradeCheckResponse
  upgradeCheck(options?: { readonly accountId?: AccountId; readonly backup?: boolean }): UpgradeCheckResponse
  upgradeCheck(
    first?: AccountId | { readonly accountId?: AccountId; readonly backup?: boolean },
    opts?: { readonly backup?: boolean },
  ): UpgradeCheckResponse {
    if (typeof first === 'string' || first === undefined) {
      return this.ops.upgradeCheck({
        ...(first !== undefined ? { accountId: first } : {}),
        ...(opts?.backup !== undefined ? { backup: opts.backup } : {}),
      })
    }
    return this.ops.upgradeCheck(first)
  }
}
