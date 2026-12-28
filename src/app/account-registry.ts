/**
 * Multi-server endpoint isolation, Account CRUD on RegistryDb, Vault credential
 * management (ZERO raw tokens in SQLite/JSON/logs), optimistic revision checks,
 * and host options() catalog.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  AccountCreateInputSchema,
  AccountRulesUpdateSchema,
  AccountUpdateInputSchema,
  DEFAULT_REPLY_TIMEOUT_MS,
  OFFICIAL_OCTO_API,
  ServerEndpointInputSchema,
  type AccountCreateInput,
  type AccountMetrics,
  type AccountOptionsResponse,
  type AccountRecord,
  type AccountRulesUpdate,
  type AccountStatus,
  type AccountSummary,
  type AccountUpdateInput,
  type DshRuntimeServices,
  type OctoBotIdentity,
  type ServerEndpointInput,
} from '../contracts/index.ts'
import { tokenBotKind, validBotIdentity, validToken } from '../core/index.ts'
import { OctoClient, apiEndpoint } from '../infra/octo/index.ts'
import type { RegistryDb, ServerConfigRecord, StoredAccountEntry } from '../infra/sqlite/index.ts'
import { AppError } from './errors.ts'
import { createEmptyMetrics } from './telemetry.ts'

export interface VaultCredentialsLike {
  set?(key: string, value: string): Promise<void> | void
  resolve?(key: string): Promise<string | { readonly value?: string } | undefined> | string | { readonly value?: string } | undefined
  unset?(key: string): Promise<void> | void
}

export interface VerifyTokenResponse {
  readonly ok: true
  readonly botUid: string
  readonly spaceId: string | null
  readonly botKind: 'user' | 'app'
  readonly ownerUid?: string
}

export interface AccountRegistryServiceOptions {
  readonly registry: RegistryDb
  readonly ctx?: Partial<DshRuntimeServices>
  readonly credentials?: VaultCredentialsLike
  readonly fetchImpl?: typeof fetch
  readonly defaultCwd?: string
  readonly now?: () => number
  readonly onServerChanged?: (server: ServerConfigRecord) => void
  readonly onAccountChanged?: (entry: StoredAccountEntry, action: 'create' | 'update' | 'remove', tokenChanged?: boolean) => void
}

function generateSecretRef(): string {
  return `DSH_OCTO_ACCOUNT_${randomBytes(16).toString('hex').toUpperCase()}`
}

function makeAccountRevision(entries: readonly StoredAccountEntry[], serverRev: string): string {
  const hash = createHash('sha256')
  hash.update(serverRev)
  for (const entry of entries) {
    hash.update('\0').update(entry.account.id).update(':').update(entry.revision)
  }
  return hash.digest('hex').slice(0, 24)
}

function getVault(
  explicit: VaultCredentialsLike | undefined,
  ctx: Partial<DshRuntimeServices> | undefined,
): VaultCredentialsLike | undefined {
  if (explicit) return explicit
  if (ctx && typeof ctx.get === 'function') {
    const svc = ctx.get('credentials')
    if (svc && typeof svc === 'object') return svc as VaultCredentialsLike
  }
  return undefined
}

function hasVault(vault: VaultCredentialsLike | undefined): vault is VaultCredentialsLike & {
  set: NonNullable<VaultCredentialsLike['set']>
  resolve: NonNullable<VaultCredentialsLike['resolve']>
} {
  return typeof vault?.set === 'function' && typeof vault?.resolve === 'function'
}

export class AccountRegistryService {
  readonly registry: RegistryDb
  readonly #ctx: Partial<DshRuntimeServices> | undefined
  readonly #explicitCredentials: VaultCredentialsLike | undefined
  readonly #fetchImpl: typeof fetch | undefined
  readonly #defaultCwd: string
  readonly #now: () => number
  readonly #onServerChanged: ((server: ServerConfigRecord) => void) | undefined
  readonly #onAccountChanged: AccountRegistryServiceOptions['onAccountChanged']
  readonly #inPlaceRotations = new Map<string, string | undefined>()

  constructor(options: AccountRegistryServiceOptions) {
    this.registry = options.registry
    this.#ctx = options.ctx
    this.#explicitCredentials = options.credentials
    this.#fetchImpl = options.fetchImpl
    this.#defaultCwd = options.defaultCwd ?? process.cwd()
    this.#now = options.now ?? Date.now
    this.#onServerChanged = options.onServerChanged
    this.#onAccountChanged = options.onAccountChanged
  }

  get credentialAvailable(): boolean {
    return hasVault(getVault(this.#explicitCredentials, this.#ctx))
  }

  getServerConfig(): ServerConfigRecord {
    return this.registry.getServerConfig()
  }

  getServerView(): { current: string; pending: string; default: string } {
    const cfg = this.registry.getServerConfig()
    return {
      current: cfg.endpoint,
      pending: cfg.pendingEndpoint,
      default: OFFICIAL_OCTO_API,
    }
  }

  saveServerEndpoint(rawInput: ServerEndpointInput): ServerConfigRecord {
    const parsed = ServerEndpointInputSchema.safeParse(rawInput)
    if (!parsed.ok) throw new AppError('invalid_server', parsed.error.message)
    let normalized: string
    try {
      normalized = apiEndpoint(parsed.value.endpoint)
    } catch {
      throw new AppError('invalid_server', 'endpoint must be valid HTTPS URL')
    }
    const currentServer = this.registry.getServerConfig()
    const expectedRevision = parsed.value.revision === this.accountRevision()
      ? currentServer.revision
      : parsed.value.revision
    try {
      const updated = this.registry.saveServerConfig({
        endpoint: normalized,
        pendingEndpoint: normalized,
        expectedRevision,
        nowMs: this.#now(),
      })
      this.#onServerChanged?.(updated)
      return updated
    } catch (error) {
      if ((error as { code?: string })?.code === 'settings_changed') {
        throw new AppError('settings_changed')
      }
      throw new AppError('invalid_server')
    }
  }

  listEntries(): StoredAccountEntry[] {
    return this.registry.listAccounts()
  }

  getEntry(accountId: string): StoredAccountEntry | null {
    return this.registry.getAccount(accountId)
  }

  requireEntry(accountId: string): StoredAccountEntry {
    const entry = this.registry.getAccount(accountId)
    if (!entry) throw new AppError('account_not_found')
    return entry
  }

  accountRevision(): string {
    return makeAccountRevision(this.registry.listAccounts(), this.registry.getServerConfig().revision)
  }

  matchesRevision(provided: string, entityRevision: string): boolean {
    return provided === entityRevision || provided === this.accountRevision()
  }

  async resolveToken(entry: StoredAccountEntry): Promise<string | undefined> {
    const ref = entry.account.secretRef
    if (!ref) return undefined
    // A concurrent restart sees the committed value until the rotation wins.
    if (this.#inPlaceRotations.has(ref)) return this.#inPlaceRotations.get(ref)
    const vault = getVault(this.#explicitCredentials, this.#ctx)
    if (!hasVault(vault)) return undefined
    const resolved = await vault.resolve(ref)
    const value = typeof resolved === 'string'
      ? resolved
      : (resolved && typeof resolved === 'object' && typeof resolved.value === 'string' ? resolved.value : undefined)
    return typeof value === 'string' && validToken(value, entry.account.botKind) ? value : undefined
  }

  async #storeToken(secretRef: string, token: string): Promise<void> {
    const vault = getVault(this.#explicitCredentials, this.#ctx)
    if (!hasVault(vault)) {
      throw new AppError('credential_provider_unavailable')
    }
    await vault.set(secretRef, token)
  }

  async #unsetToken(secretRef: string | undefined): Promise<void> {
    if (!secretRef) return
    const vault = getVault(this.#explicitCredentials, this.#ctx)
    if (typeof vault?.unset === 'function') {
      await vault.unset(secretRef)
    }
  }

  #clientForToken(token: string): OctoClient {
    return new OctoClient({
      apiBase: this.registry.getServerConfig().endpoint,
      token,
      ...(this.#fetchImpl ? { fetchImpl: this.#fetchImpl } : {}),
    })
  }

  async verifyToken(token: string, accountId?: string, signal?: AbortSignal): Promise<VerifyTokenResponse> {
    if (!validToken(token)) throw new AppError('invalid_bot_token')
    const client = this.#clientForToken(token)
    let identity: OctoBotIdentity
    try {
      identity = await client.identify(signal)
    } catch {
      throw new AppError('bot_verification_failed')
    }
    if (!validBotIdentity(identity)) {
      throw new AppError('bot_identity_mismatch')
    }
    if (accountId) {
      const existing = this.registry.getAccount(accountId)
      if (!existing) throw new AppError('account_not_found')
      if (existing.account.botUid !== identity.botUid || existing.account.botKind !== identity.botKind
        || existing.account.spaceId !== identity.spaceId) {
        throw new AppError('bot_identity_mismatch')
      }
    }
    return {
      ok: true,
      botUid: identity.botUid,
      spaceId: identity.spaceId,
      botKind: identity.botKind,
      ...(identity.ownerUid ? { ownerUid: identity.ownerUid } : {}),
    }
  }

  async createAccount(rawInput: AccountCreateInput, signal?: AbortSignal): Promise<StoredAccountEntry> {
    const parsed = AccountCreateInputSchema.safeParse(rawInput)
    if (!parsed.ok) throw new AppError('invalid_account', parsed.error.message)
    const input = parsed.value.account
    if (!validToken(input.token)) throw new AppError('invalid_bot_token')
    const botKind = tokenBotKind(input.token)
    if (!botKind) throw new AppError('invalid_bot_token')

    const verified = await this.verifyToken(input.token, undefined, signal)
    const existing = this.registry.listAccounts().find((entry) => entry.account.botUid === verified.botUid)
    if (existing) throw new AppError('duplicate_bot')

    const secretRef = generateSecretRef()
    await this.#storeToken(secretRef, input.token)

    const id = randomUUID()
    const defaultModel = this.#ctx?.agentDefaultModel?.currentSelection?.()
    const record: AccountRecord = {
      id,
      label: input.label,
      botUid: verified.botUid,
      spaceId: verified.spaceId,
      botKind: verified.botKind,
      secretRef,
      cwd: input.cwd || this.#defaultCwd,
      transport: 'websocket',
      enabled: input.enabled ?? true,
      ...(input.provider ? { provider: input.provider } : defaultModel?.provider ? { provider: defaultModel.provider } : {}),
      ...(input.model ? { model: input.model } : defaultModel?.model ? { model: defaultModel.model } : {}),
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
      permission: input.permission ?? 'text-only',
      ...(input.agentPreset ? { agentPreset: input.agentPreset } : {}),
      toolScope: input.toolScope ?? 'private',
      senderPolicy: input.senderPolicy ?? 'octo',
      allowedUids: input.allowedUids ?? [],
      channelPolicy: 'joined',
      allowedGroupIds: [],
      allowedThreadIds: [],
      mentionPolicy: 'required',
      threadRuleMode: 'thread-only',
      progress: 'auto',
      progressDetail: input.progressDetail ?? 'detailed',
      progressExpansion: input.progressExpansion ?? 'collapsed',
      timeoutMs: DEFAULT_REPLY_TIMEOUT_MS,
      maxConcurrentTurns: 4,
      idleMinutes: input.idleMinutes ?? 0,
      sendMode: input.sendMode ?? 'queue',
      dmCommands: input.dmCommands ?? 'safe',
      groupCommands: input.groupCommands ?? 'off',
      allowFiles: input.allowFiles ?? false,
      autoTranscribeVoice: input.autoTranscribeVoice ?? false,
    }

    try {
      const saved = this.registry.upsertAccount(record, { nowMs: this.#now() })
      this.#onAccountChanged?.(saved, 'create')
      return saved
    } catch (error) {
      await this.#unsetToken(secretRef).catch(() => {})
      throw error
    }
  }

  async updateAccount(accountId: string, rawInput: AccountUpdateInput, signal?: AbortSignal): Promise<StoredAccountEntry> {
    const parsed = AccountUpdateInputSchema.safeParse(rawInput)
    if (!parsed.ok) throw new AppError('invalid_account', parsed.error.message)
    const current = this.requireEntry(accountId)
    if (!this.matchesRevision(parsed.value.revision, current.revision)) {
      throw new AppError('account_changed')
    }
    const patch = parsed.value.account

    const updatedRecord: AccountRecord = {
      ...current.account,
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      ...(patch.cwd !== undefined ? { cwd: patch.cwd } : {}),
      ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.reasoningEffort !== undefined ? { reasoningEffort: patch.reasoningEffort } : {}),
      ...(patch.permission !== undefined ? { permission: patch.permission } : {}),
      ...(patch.agentPreset !== undefined ? { agentPreset: patch.agentPreset } : {}),
      ...(patch.toolScope !== undefined ? { toolScope: patch.toolScope } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.senderPolicy !== undefined ? { senderPolicy: patch.senderPolicy } : {}),
      ...(patch.allowedUids !== undefined ? { allowedUids: patch.allowedUids } : {}),
      ...(patch.idleMinutes !== undefined ? { idleMinutes: patch.idleMinutes } : {}),
      ...(patch.progressDetail !== undefined ? { progressDetail: patch.progressDetail } : {}),
      ...(patch.progressExpansion !== undefined ? { progressExpansion: patch.progressExpansion } : {}),
      ...(patch.sendMode !== undefined ? { sendMode: patch.sendMode } : {}),
      ...(patch.dmCommands !== undefined ? { dmCommands: patch.dmCommands } : {}),
      ...(patch.groupCommands !== undefined ? { groupCommands: patch.groupCommands } : {}),
      ...(patch.allowFiles !== undefined ? { allowFiles: patch.allowFiles } : {}),
      ...(patch.autoTranscribeVoice !== undefined ? { autoTranscribeVoice: patch.autoTranscribeVoice } : {}),
    }

    if (patch.token === undefined) {
      const saved = this.#commitUpdate(current, updatedRecord)
      this.#onAccountChanged?.(saved, 'update')
      return saved
    }

    await this.verifyToken(patch.token, accountId, signal)
    // Stage the replacement separately. Providers without unset require
    // serialized, reversible updates to the existing key instead.
    const previousRef = current.account.secretRef
    const vault = getVault(this.#explicitCredentials, this.#ctx)
    const inPlace = previousRef !== undefined && !vault?.unset
    const secretRef = inPlace ? previousRef : generateSecretRef()
    const previous = inPlace ? await this.resolveToken(current) : undefined
    if (this.getEntry(accountId)?.revision !== current.revision || this.#inPlaceRotations.has(secretRef)) {
      throw new AppError('account_changed')
    }
    let saved: StoredAccountEntry
    if (inPlace) this.#inPlaceRotations.set(secretRef, previous)
    try {
      await this.#storeToken(secretRef, patch.token)
      if (this.getEntry(accountId)?.revision !== current.revision) throw new AppError('account_changed')
      saved = this.#commitUpdate(current, { ...updatedRecord, secretRef })
    } catch (error) {
      if (inPlace) {
        await this.#storeToken(secretRef, previous ?? '')
      } else {
        await this.#unsetToken(secretRef).catch(() => {})
      }
      throw error
    } finally {
      if (inPlace) this.#inPlaceRotations.delete(secretRef)
    }
    this.#onAccountChanged?.(saved, 'update', true)
    if (!inPlace) await this.#unsetToken(previousRef).catch(() => {})
    return saved
  }

  #commitUpdate(current: StoredAccountEntry, updatedRecord: AccountRecord): StoredAccountEntry {
    try {
      return this.registry.upsertAccount(updatedRecord, {
        expectedRevision: current.revision,
        nowMs: this.#now(),
      })
    } catch (error) {
      if ((error as { code?: string })?.code === 'account_changed') {
        throw new AppError('account_changed')
      }
      throw new AppError('invalid_account')
    }
  }

  setAccountEnabled(accountId: string, enabled: boolean, revision?: string): StoredAccountEntry {
    const current = this.requireEntry(accountId)
    if (revision !== undefined && !this.matchesRevision(revision, current.revision)) {
      throw new AppError('account_changed')
    }
    const saved = this.registry.upsertAccount(
      { ...current.account, enabled },
      { expectedRevision: current.revision, nowMs: this.#now() },
    )
    this.#onAccountChanged?.(saved, 'update')
    return saved
  }

  saveAccountRules(accountId: string, rawInput: AccountRulesUpdate): StoredAccountEntry {
    const parsed = AccountRulesUpdateSchema.safeParse(rawInput)
    if (!parsed.ok) throw new AppError('invalid_settings', parsed.error.message)
    const current = this.requireEntry(accountId)
    if (!this.matchesRevision(parsed.value.revision, current.revision)) {
      throw new AppError('settings_changed')
    }
    const patch = parsed.value.settings
    const saved = this.registry.upsertAccount(
      {
        ...current.account,
        ...(patch.channelPolicy !== undefined ? { channelPolicy: patch.channelPolicy } : {}),
        ...(patch.mentionPolicy !== undefined ? { mentionPolicy: patch.mentionPolicy } : {}),
        ...(patch.threadRuleMode !== undefined ? { threadRuleMode: patch.threadRuleMode } : {}),
        ...(patch.allowedGroupIds !== undefined ? { allowedGroupIds: patch.allowedGroupIds } : {}),
        ...(patch.allowedThreadIds !== undefined ? { allowedThreadIds: patch.allowedThreadIds } : {}),
        ...(patch.progress !== undefined ? { progress: patch.progress } : {}),
        ...(patch.progressDetail !== undefined ? { progressDetail: patch.progressDetail } : {}),
        ...(patch.timeoutMs !== undefined ? { timeoutMs: patch.timeoutMs } : {}),
        ...(patch.maxConcurrentTurns !== undefined ? { maxConcurrentTurns: patch.maxConcurrentTurns } : {}),
        ...(patch.autoTranscribeVoice !== undefined ? { autoTranscribeVoice: patch.autoTranscribeVoice } : {}),
      },
      { expectedRevision: current.revision, nowMs: this.#now() },
    )
    this.#onAccountChanged?.(saved, 'update')
    return saved
  }

  async removeAccount(accountId: string, revision?: string): Promise<StoredAccountEntry> {
    const current = this.requireEntry(accountId)
    if (revision !== undefined && !this.matchesRevision(revision, current.revision)) {
      throw new AppError('account_changed')
    }
    const removed = this.registry.deleteAccount(accountId)
    if (!removed) throw new AppError('account_not_found')
    await this.#unsetToken(current.account.secretRef).catch(() => {})
    this.#onAccountChanged?.(current, 'remove')
    return current
  }

  toAccountSummary(
    entry: StoredAccountEntry,
    status: AccountStatus,
    metrics: AccountMetrics = createEmptyMetrics(),
    connectionIssue?: string,
  ): AccountSummary {
    const acc = entry.account
    const apiBase = this.registry.getServerConfig().endpoint
    return {
      id: acc.id,
      label: acc.label,
      enabled: acc.enabled,
      status,
      ...(connectionIssue ? { connectionIssue } : {}),
      botUid: acc.botUid,
      spaceId: acc.spaceId,
      botKind: acc.botKind,
      cwd: acc.cwd,
      transport: acc.transport,
      provider: acc.provider ?? '',
      model: acc.model ?? '',
      reasoningEffort: acc.reasoningEffort ?? '',
      permission: acc.permission,
      agentPreset: acc.agentPreset ?? '',
      toolScope: acc.toolScope,
      idleMinutes: acc.idleMinutes,
      progressDetail: acc.progressDetail ?? 'detailed',
      progressExpansion: acc.progressExpansion,
      sendMode: acc.sendMode,
      dmCommands: acc.dmCommands,
      groupCommands: acc.groupCommands,
      allowFiles: acc.allowFiles,
      autoTranscribeVoice: acc.autoTranscribeVoice,
      senderPolicy: acc.senderPolicy,
      allowedUids: [...acc.allowedUids],
      revision: entry.revision,
      config: {
        botUid: acc.botUid,
        spaceId: acc.spaceId,
        botKind: acc.botKind,
        apiBase,
        cwd: acc.cwd,
        transport: acc.transport,
        senderPolicy: acc.senderPolicy,
        channelPolicy: acc.channelPolicy,
        mentionPolicy: acc.mentionPolicy,
        threadRuleMode: acc.threadRuleMode,
        progress: acc.progress,
        progressDetail: acc.progressDetail ?? 'detailed',
        progressExpansion: acc.progressExpansion,
        timeoutMs: acc.timeoutMs,
        maxConcurrentTurns: acc.maxConcurrentTurns,
        autoTranscribeVoice: acc.autoTranscribeVoice,
        allowedUids: [...acc.allowedUids],
        allowedGroupIds: [...acc.allowedGroupIds],
        allowedThreadIds: [...acc.allowedThreadIds],
      },
      metrics,
    }
  }

  async options(): Promise<AccountOptionsResponse> {
    const models: AccountOptionsResponse['models'] = []
    const agentPresets: AccountOptionsResponse['agentPresets'] = []
    const workspaces: AccountOptionsResponse['workspaces'] = []
    const policies: AccountOptionsResponse['policies'] = []

    const llm = this.#ctx?.get?.('llm') as {
      listProviders?: () => Promise<Array<{ id?: string; name?: string } | string>> | Array<{ id?: string; name?: string } | string>
      listModels?: (provider?: string) => Promise<Array<{ id?: string; model?: string; provider?: string; label?: string; name?: string; reasoningEfforts?: ReadonlyArray<string | { id?: string }>; reasoning?: { efforts?: ReadonlyArray<string | { id?: string }>; defaultEffort?: string } }>> | Array<{ id?: string; model?: string; provider?: string; label?: string; name?: string; reasoningEfforts?: ReadonlyArray<string | { id?: string }>; reasoning?: { efforts?: ReadonlyArray<string | { id?: string }>; defaultEffort?: string } }>
      resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<{ reasoning?: { efforts?: ReadonlyArray<string | { id?: string; name?: string }>; defaultEffort?: string } } | undefined>
    } | undefined

    const seenModels = new Set<string>()
    const extractEfforts = (raw: unknown): string[] => {
      if (!Array.isArray(raw)) return []
      const out: string[] = []
      for (const e of raw) {
        const id = typeof e === 'string'
          ? e
          : (e && typeof e === 'object' && typeof (e as { id?: unknown }).id === 'string'
              ? (e as { id: string }).id
              : '')
        if (id && !out.includes(id)) out.push(id)
      }
      return out
    }
    const addModel = (item: { id?: string; model?: string; provider?: string; label?: string; name?: string; reasoningEfforts?: ReadonlyArray<string | { id?: string }>; reasoning?: { efforts?: ReadonlyArray<string | { id?: string }>; defaultEffort?: string } }, fallbackProvider?: string): void => {
      const provider = typeof item.provider === 'string' && item.provider ? item.provider : (fallbackProvider ?? '')
      const model = typeof item.model === 'string' && item.model ? item.model : (typeof item.id === 'string' ? item.id : '')
      if (!provider || !model) return
      const key = `${provider}/${model}`
      if (seenModels.has(key)) return
      seenModels.add(key)
      const directEfforts = extractEfforts(item.reasoningEfforts)
      const nestedEfforts = extractEfforts(item.reasoning?.efforts)
      models.push({
        provider,
        model,
        label: typeof item.label === 'string' && item.label ? item.label : (typeof item.name === 'string' && item.name ? item.name : model),
        reasoningEfforts: directEfforts.length > 0 ? directEfforts : nestedEfforts,
      })
    }

    if (typeof llm?.listProviders === 'function' && typeof llm?.listModels === 'function') {
      try {
        const providers = await llm.listProviders()
        for (const entry of providers ?? []) {
          const pid = typeof entry === 'string' ? entry : (typeof entry?.id === 'string' ? entry.id : '')
          if (!pid) continue
          try {
            const listed = await llm.listModels(pid)
            for (const item of listed ?? []) {
              addModel(item, pid)
            }
          } catch {
            // Skip broken provider so other providers remain selectable.
          }
        }
      } catch {
        // Degrade cleanly if host catalog fails.
      }
    } else if (typeof llm?.listModels === 'function') {
      try {
        const listed = await llm.listModels()
        for (const item of listed ?? []) {
          addModel(item)
        }
      } catch {
        // Degrade cleanly if host catalog fails.
      }
    }
    if (typeof llm?.resolveModelInfo === 'function' && models.length > 0) {
      await Promise.all(
        models.map(async (entry, idx) => {
          try {
            const resolved = await llm.resolveModelInfo!(entry.provider, entry.model)
            const efforts = extractEfforts(resolved?.reasoning?.efforts)
            if (efforts.length > 0) {
              models[idx] = { ...entry, reasoningEfforts: efforts }
            }
          } catch {
            // Skip per-model resolve failures so other models still report their efforts.
          }
        }),
      )
    }

    if (models.length === 0) {
      const def = this.#ctx?.agentDefaultModel?.currentSelection?.()
      if (def?.provider && def?.model) {
        models.push({
          provider: def.provider,
          model: def.model,
          label: `${def.provider}/${def.model}`,
          reasoningEfforts: def.reasoningEffort ? [def.reasoningEffort] : [],
        })
      }
    }

    const defaultPresetId = this.#ctx?.agentPresets?.defaultId && this.#ctx.agentPresets.defaultId !== 'octo-text'
      ? this.#ctx.agentPresets.defaultId
      : 'standard'
    if (typeof this.#ctx?.agentPresets?.list === 'function') {
      try {
        const listed = await this.#ctx.agentPresets.list()
        for (const item of listed ?? []) {
          const id = item.id ?? ''
          if (!id || id === 'octo-text') continue
          agentPresets.push({
            id,
            label: typeof item.name === 'string' && item.name ? item.name : id,
            isDefault: id === defaultPresetId,
          })
        }
      } catch {
        // Degrade cleanly.
      }
    } else if (typeof this.#ctx?.agentPresets?.compositionInventory === 'function') {
      try {
        const inv = await this.#ctx.agentPresets.compositionInventory()
        for (const item of inv ?? []) {
          const id = item.id ?? item.presetId ?? ''
          if (!id || id === 'octo-text') continue
          agentPresets.push({
            id,
            label: item.label ?? item.name ?? id,
            ...(item.isDefault !== undefined ? { isDefault: item.isDefault } : {}),
          })
        }
      } catch {
        // Degrade cleanly.
      }
    }
    if (agentPresets.length === 0) {
      agentPresets.push({ id: defaultPresetId, label: defaultPresetId, isDefault: true })
    }

    const wsRegistry = this.#ctx?.get?.('workspaceRegistry') as {
      list?: () => Promise<Array<{ id?: string; path?: string; title?: string }>> | Array<{ id?: string; path?: string; title?: string }>
    } | undefined
    if (typeof wsRegistry?.list === 'function') {
      try {
        const list = await wsRegistry.list()
        for (const ws of list ?? []) {
          const path = typeof ws.path === 'string' ? ws.path : ''
          if (!path) continue
          workspaces.push({
            id: typeof ws.id === 'string' && ws.id ? ws.id : path,
            path,
            title: typeof ws.title === 'string' && ws.title ? ws.title : path,
          })
        }
      } catch {
        // Degrade cleanly.
      }
    }

    const permSvc = this.#ctx?.get?.('permissionPresets') as {
      readonly names?: readonly string[] | (() => readonly string[])
      defaultPreset?: string
      optionOf?: (name: string) => { value?: string; name?: string; label?: string; disabled?: boolean } | undefined
    } | undefined
    policies.push({ id: 'text-only', label: '仅文字（无工具）' })
    const permNames: readonly string[] = Array.isArray(permSvc?.names)
      ? permSvc.names
      : typeof permSvc?.names === 'function'
        ? permSvc.names() ?? []
        : []
    for (const name of permNames) {
      if (typeof name !== 'string' || !name || name === 'text-only') continue
      try {
        const opt = permSvc?.optionOf?.(name)
        const label = typeof opt?.name === 'string' && opt.name
          ? opt.name
          : typeof opt?.label === 'string' && opt.label
            ? opt.label
            : name
        policies.push({
          id: name,
          label,
          ...(opt?.disabled !== undefined ? { disabled: opt.disabled } : {}),
        })
      } catch {
        policies.push({ id: name, label: name })
      }
    }

    return { models, agentPresets, workspaces, policies }
  }
}
