/**
 * Operational diagnostics, review queue disposal, redacted config export/import,
 * upgrade-idle check + atomic VACUUM INTO backup, and telemetry snapshot service.
 */
import { existsSync, statSync } from 'node:fs'
import type {
  AccountId,
  AccountStatus,
  DoctorCheck,
  DoctorReport,
  OctoCardHealth,
  ReviewListResponse,
  ReviewListOptions,
  TelemetrySnapshot,
  UpgradeCheckResponse,
} from '../contracts/index.ts'
import { redactSecrets, stripSecretKeys } from '../core/index.ts'
import { detectOctoCli } from '../infra/eco/index.ts'
import { mediaOrigins } from '../infra/octo/index.ts'
import type { RegistryDb, RuntimeDb } from '../infra/sqlite/index.ts'
import { AppError } from './errors.ts'
import { createEmptyMetrics, type AccountTelemetry } from './telemetry.ts'

export interface OpsServiceOptions {
  readonly registry: RegistryDb
  readonly getRuntimeStore: (accountId: string) => RuntimeDb | null
  readonly getAccountStatus: (accountId: string) => AccountStatus
  readonly getTelemetry: (accountId: string) => AccountTelemetry | null
  readonly getCardHealth: (accountId: string) => OctoCardHealth
  readonly binDir?: string
  readonly backupDir?: string
  readonly now?: () => number
  readonly onReviewChanged?: (accountId: string, reviewCount: number) => void
}

function overallLevel(checks: readonly DoctorCheck[]): 'ok' | 'warn' | 'error' {
  let hasWarn = false
  for (const check of checks) {
    if (check.level === 'error') return 'error'
    if (check.level === 'warn') hasWarn = true
  }
  return hasWarn ? 'warn' : 'ok'
}

export class OpsService {
  readonly #registry: RegistryDb
  readonly #getRuntimeStore: (accountId: string) => RuntimeDb | null
  readonly #getAccountStatus: (accountId: string) => AccountStatus
  readonly #getTelemetry: (accountId: string) => AccountTelemetry | null
  readonly #getCardHealth: (accountId: string) => OctoCardHealth
  readonly #binDir: string | undefined
  readonly #backupDir: string | undefined
  readonly #now: () => number
  readonly #onReviewChanged: ((accountId: string, reviewCount: number) => void) | undefined

  constructor(options: OpsServiceOptions) {
    this.#registry = options.registry
    this.#getRuntimeStore = options.getRuntimeStore
    this.#getAccountStatus = options.getAccountStatus
    this.#getTelemetry = options.getTelemetry
    this.#getCardHealth = options.getCardHealth
    this.#binDir = options.binDir
    this.#backupDir = options.backupDir
    this.#now = options.now ?? Date.now
    this.#onReviewChanged = options.onReviewChanged
  }

  telemetry(accountId: AccountId): TelemetrySnapshot {
    const entry = this.#registry.getAccount(accountId)
    if (!entry) throw new AppError('account_not_found')
    const status = this.#getAccountStatus(accountId)
    const tracker = this.#getTelemetry(accountId)
    if (tracker) {
      return tracker.snapshot(status, this.#now())
    }
    const iso = new Date(this.#now()).toISOString()
    return {
      accountId,
      status,
      startedAt: iso,
      updatedAt: iso,
      metrics: createEmptyMetrics(),
    }
  }

  /**
   * Read-only health check reading REAL cards.profile & cards.wafBlockedCount
   * from TurnRunner's WafFallbackState + AccountTelemetry (fixes v2 always-0 bug).
   */
  doctor(accountId: AccountId): DoctorReport {
    const entry = this.#registry.getAccount(accountId)
    if (!entry) throw new AppError('account_not_found')
    const acc = entry.account
    const nowMs = this.#now()
    const status = this.#getAccountStatus(accountId)
    const cardHealth = this.#getCardHealth(accountId)
    const tracker = this.#getTelemetry(accountId)
    const telemetryMetrics = tracker?.metrics(nowMs)
    const wafBlockedCount = Math.max(cardHealth.wafBlockedCount, telemetryMetrics?.wafBlocks ?? 0)
    const server = this.#registry.getServerConfig()
    const store = this.#getRuntimeStore(accountId)

    const checks: DoctorCheck[] = []

    // 1. Identity
    checks.push({
      id: 'identity',
      level: acc.botUid && (acc.botKind === 'app' ? acc.spaceId === null : Boolean(acc.spaceId)) ? 'ok' : 'error',
      title: 'Bot 身份',
      detail: `${acc.botKind === 'app' ? 'App Bot' : 'User Bot'} · ${acc.botUid}`,
    })

    // 2. Transport
    checks.push({
      id: 'transport',
      level: status === 'online' ? 'ok' : (status === 'faulted' || status === 'waiting_credentials' ? 'error' : 'warn'),
      title: '连接传输',
      detail: `状态 ${status} · 模式 ${acc.transport}`,
    })

    // 3. Cards & REAL WAF fallback health
    const cardLevel = cardHealth.profile === 'typing'
      ? 'error'
      : (wafBlockedCount > 0 || cardHealth.profile === 'display' ? 'warn' : 'ok')
    checks.push({
      id: 'cards',
      level: cardLevel,
      title: '卡片与 WAF 健康',
      detail: `profile=${cardHealth.profile} · wafBlockedCount=${wafBlockedCount}${cardHealth.lastWafAt ? ` · last=${cardHealth.lastWafAt}` : ''}`,
    })

    // 4. Media origins
    const origins = mediaOrigins({ apiBase: server.endpoint })
    const hasHttpsOrigins = Boolean(origins.download?.length && origins.download.every((o) => o.startsWith('https://')))
    checks.push({
      id: 'media',
      level: hasHttpsOrigins ? 'ok' : 'warn',
      title: '媒体源白名单',
      detail: hasHttpsOrigins
        ? `下载 ${origins.download?.length ?? 0} 个 / 上传 ${origins.upload?.length ?? 0} 个 HTTPS 源`
        : '自定义部署需显式配置 HTTPS 媒体源',
    })

    // 5. SQLite runtime store
    if (store) {
      const idleCheck = store.checkUpgradeIdle()
      checks.push({
        id: 'sqlite',
        level: 'ok',
        title: 'SQLite 存储',
        detail: `WAL 正常 · 活跃任务 ${idleCheck.activeJobs} · 待确认回执 ${idleCheck.pendingCardAcks}`,
      })
    } else {
      checks.push({
        id: 'sqlite',
        level: acc.enabled ? 'warn' : 'ok',
        title: 'SQLite 存储',
        detail: acc.enabled ? '运行时存储尚未初始化' : '账号已停用',
      })
    }

    // 6. Workspace directory
    let wsOk = false
    try {
      wsOk = existsSync(acc.cwd) && statSync(acc.cwd).isDirectory()
    } catch {
      wsOk = false
    }
    checks.push({
      id: 'workspace',
      level: wsOk ? 'ok' : 'error',
      title: '工作区目录',
      detail: wsOk ? acc.cwd : `目录不可访问：${acc.cwd}`,
    })

    // 7. Model configuration
    const hasModel = Boolean(acc.provider && acc.model)
    checks.push({
      id: 'model',
      level: hasModel ? 'ok' : 'warn',
      title: '默认模型',
      detail: hasModel ? `${acc.provider}/${acc.model}` : '未显式指定（将沿用宿主默认模型）',
    })

    // 8. Eco CLI
    const eco = detectOctoCli({ ...(this.#binDir ? { binDir: this.#binDir } : {}) })
    checks.push({
      id: 'eco',
      level: eco.available ? 'ok' : 'warn',
      title: 'Octo Eco CLI',
      detail: eco.available ? `已就绪${eco.version ? ` v${eco.version}` : ''}` : '未检测到 octo-cli（可选）',
    })

    return {
      accountId,
      checkedAt: new Date(nowMs).toISOString(),
      overall: overallLevel(checks),
      cards: {
        profile: cardHealth.profile,
        wafBlockedCount,
      },
      checks,
    }
  }

  listReviews(accountId: AccountId, options: ReviewListOptions = {}): ReviewListResponse {
    const entry = this.#registry.getAccount(accountId)
    if (!entry) throw new AppError('account_not_found')
    const store = this.#getRuntimeStore(accountId)
    return store ? { accountId, ...store.listReviewPage(options) } : { accountId, items: [] }
  }

  disposeReview(
    accountId: AccountId,
    seq: number,
    action: 'archive' | 'dismiss' | 'requeue',
  ): { ok: true; seq: number; action: string; reviewCount: number } {
    if (!Number.isInteger(seq) || seq < 1) throw new AppError('invalid_review_seq')
    if (action !== 'archive' && action !== 'dismiss' && action !== 'requeue') {
      throw new AppError('invalid_review_action')
    }
    const entry = this.#registry.getAccount(accountId)
    if (!entry) throw new AppError('account_not_found')
    const store = this.#getRuntimeStore(accountId)
    if (!store) throw new AppError('review_not_found')

    const existing = store.getJob(seq)
    if (!existing || existing.state !== 'review') {
      throw new AppError('review_not_found')
    }

    if (action === 'requeue') {
      // Strictly enforces attempts === 0 && !result_id && explicitly unexecuted issue.
      const res = store.requeueReviewJob(seq)
      if (!res.ok) {
        throw new AppError('requeue_refused', res.reason ?? 'requeue_refused')
      }
    } else if (action === 'archive') {
      const res = store.archiveReviewJob(seq)
      if (!res.ok) throw new AppError('review_not_found')
    } else {
      const res = store.dismissReviewJob(seq)
      if (!res.ok) throw new AppError('review_not_found')
    }

    const reviewCount = store.reviewCount()
    this.#getTelemetry(accountId)?.setReviewCount(reviewCount, this.#now())
    this.#onReviewChanged?.(accountId, reviewCount)
    return { ok: true, seq, action, reviewCount }
  }

  exportConfig(): Record<string, unknown> {
    const server = this.#registry.getServerConfig()
    const accounts = this.#registry.listAccounts().map((entry) => {
      const store = this.#getRuntimeStore(entry.account.id)
      const routes = this.#registry.listProactiveRoutes(entry.account.id).filter((r) => !r.revoked)
      const overrides = store ? store.listChannelOverrides() : {}
      const { secretRef: _omitted, ...safeAccount } = entry.account
      return {
        ...safeAccount,
        proactiveRoutes: routes.map((r) => ({
          channel_type: r.channel_type,
          channel_id: r.channel_id,
          label: r.label,
          enabled: r.enabled,
          rateLimit: r.rateLimit,
          quietHours: r.quietHours,
        })),
        channelOverrides: overrides,
      }
    })
    const payload = {
      version: 3,
      exportedAt: new Date(this.#now()).toISOString(),
      server: {
        endpoint: server.endpoint,
      },
      accounts,
    }
    return redactSecrets(payload)
  }

  importConfig(rawPayload: unknown): { ok: true; importedAccounts: number; importedRoutes: number; strippedKeys: string[] } {
    if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
      throw new AppError('invalid_import_payload')
    }
    const { value: cleaned, strippedKeys } = stripSecretKeys(rawPayload)
    const obj = cleaned as Record<string, unknown>
    const rawAccounts = Array.isArray(obj['accounts']) ? obj['accounts'] : null
    if (!rawAccounts) {
      throw new AppError('invalid_import_payload', 'missing accounts array')
    }

    let importedAccounts = 0
    let importedRoutes = 0
    for (const rawAcc of rawAccounts) {
      if (!rawAcc || typeof rawAcc !== 'object' || Array.isArray(rawAcc)) continue
      const item = rawAcc as Record<string, unknown>
      const id = typeof item['id'] === 'string' ? item['id'] : undefined
      const existing = id ? this.#registry.getAccount(id) : null
      if (!existing) continue

      const channelPolicy = item['channelPolicy'] === 'joined' || item['channelPolicy'] === 'allowlist'
        ? item['channelPolicy']
        : existing.account.channelPolicy
      const mentionPolicy = item['mentionPolicy'] === 'required' || item['mentionPolicy'] === 'octo'
        ? item['mentionPolicy']
        : existing.account.mentionPolicy
      const threadRuleMode = item['threadRuleMode'] === 'thread-only' || item['threadRuleMode'] === 'inherit-group'
        ? item['threadRuleMode']
        : existing.account.threadRuleMode
      const progress = item['progress'] === 'auto' || item['progress'] === 'typing' || item['progress'] === 'off'
        ? item['progress']
        : existing.account.progress
      const maxConcurrentTurns = typeof item['maxConcurrentTurns'] === 'number'
        && Number.isInteger(item['maxConcurrentTurns'])
        && item['maxConcurrentTurns'] >= 1
        && item['maxConcurrentTurns'] <= 8
        ? item['maxConcurrentTurns']
        : existing.account.maxConcurrentTurns
      const updated = {
        ...existing.account,
        ...(typeof item['label'] === 'string' ? { label: item['label'] } : {}),
        channelPolicy,
        mentionPolicy,
        threadRuleMode,
        progress,
        maxConcurrentTurns,
      }
      this.#registry.upsertAccount(updated, { nowMs: this.#now() })
      importedAccounts += 1

      if (Array.isArray(item['proactiveRoutes'])) {
        for (const route of item['proactiveRoutes']) {
          if (!route || typeof route !== 'object') continue
          try {
            this.#registry.upsertProactiveRoute(existing.account.id, route as Parameters<RegistryDb['upsertProactiveRoute']>[1], this.#now())
            importedRoutes += 1
          } catch {
            // Skip invalid route entries during import.
          }
        }
      }

      const store = this.#getRuntimeStore(existing.account.id)
      if (store && item['channelOverrides'] && typeof item['channelOverrides'] === 'object' && !Array.isArray(item['channelOverrides'])) {
        for (const [channelId, override] of Object.entries(item['channelOverrides'] as Record<string, unknown>)) {
          try {
            store.saveChannelOverride(channelId, override, this.#now())
          } catch {
            // Reject privilege escalation or invalid overrides cleanly.
          }
        }
      }
    }

    return { ok: true, importedAccounts, importedRoutes, strippedKeys }
  }

  upgradeCheck(options: { readonly accountId?: AccountId; readonly backup?: boolean } = {}): UpgradeCheckResponse {
    const entries = options.accountId
      ? [this.#registry.getAccount(options.accountId)].filter((e): e is NonNullable<typeof e> => e !== null)
      : this.#registry.listAccounts()

    const accounts: UpgradeCheckResponse['accounts'] = []
    const backups: NonNullable<UpgradeCheckResponse['backups']> = []

    for (const entry of entries) {
      const store = this.#getRuntimeStore(entry.account.id)
      const idleCheck = store ? store.checkUpgradeIdle() : { idle: true, activeJobs: 0, pendingCardAcks: 0, unackedEventAcks: 0, blockingReasons: [] }
      const pendingCount = idleCheck.activeJobs + idleCheck.pendingCardAcks + idleCheck.unackedEventAcks
      accounts.push({
        accountId: entry.account.id,
        idle: idleCheck.idle,
        pendingCount,
      })
      if (options.backup === true && store && this.#backupDir) {
        try {
          const result = store.backupAtomic(this.#backupDir, {
            prefix: `runtime-${entry.account.id.slice(0, 8)}`,
            now: this.#now(),
          })
          backups.push({ accountId: entry.account.id, ok: true, file: result.backupPath })
        } catch {
          backups.push({ accountId: entry.account.id, ok: false })
        }
      }
    }

    if (options.backup === true && this.#backupDir && this.#registry.dbPath !== ':memory:') {
      try {
        this.#registry.backupAtomic(this.#backupDir, { prefix: 'registry', now: this.#now() })
      } catch {
        // Account-level results alone cannot attest to a complete registry snapshot.
        throw new AppError('upgrade_check_unavailable')
      }
    }

    return {
      idle: accounts.every((a) => a.idle),
      accounts,
      ...(options.backup === true ? { backups } : {}),
    }
  }
}
