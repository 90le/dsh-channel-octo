/**
 * Declarative v3.0 ChannelApi facade.
 *
 * - Uniform middleware pipeline: revokedCheck -> botKindCheck -> schemaValidate
 *   -> scopeResolve -> liveAccessCheck -> handler -> receiptAudit
 * - Strict User Bot vs App Bot isolation
 * - Zero webhooks, zero OBO send, zero deferred forms
 */
import type { AccountRecord, BotKind } from '../../contracts/index.ts'
import { apiErrorCode, isPlainObject, ruleScope, validBotIdentity, validUid } from '../octo/index.ts'
import { cardOps } from './ops/cards.ts'
import { groupOps, memberRows } from './ops/groups.ts'
import { messageOps, readChannelMessage } from './ops/messages.ts'
import { threadOps } from './ops/threads.ts'
import { voiceOps } from './ops/voice.ts'
import { OperationRegistry } from './registry.ts'
import {
  boundedText,
  ChannelApiError,
  fail,
  id,
  isAdmin,
  list,
  MAX_MEMBERS,
  statusError,
  type ChannelApiConfig,
  type ChannelApiRuntime,
  type ChannelServices,
  type InternalChannelConfig,
  type MemberRow,
  type OpAuditReceipt,
  type OpDefinition,
  type OpRoute,
  type OpScope,
  type RequestFn,
  type ResolvedAccess,
  type ThreadInfo,
} from './types.ts'

export function createDefaultRegistry(): OperationRegistry {
  return new OperationRegistry()
    .registerAll(groupOps)
    .registerAll(threadOps)
    .registerAll(messageOps)
    .registerAll(cardOps)
    .registerAll(voiceOps)
}

export const CHANNEL_API_REGISTRY = createDefaultRegistry()
export const CHANNEL_API_OPERATIONS: readonly OpDefinition<unknown, unknown>[] = Object.freeze(CHANNEL_API_REGISTRY.list())

export interface ChannelApiInit {
  readonly request: RequestFn
  readonly config: ChannelApiConfig
  readonly verifyAccount?: ChannelServices['verifyAccount']
  readonly invalidateMembers?: (groupNo?: string) => void
  readonly invalidateRules?: (groupNo?: string, threadShortId?: string) => void
  readonly onAudit?: (receipt: OpAuditReceipt) => void
}

export class ChannelApi {
  readonly #request: RequestFn
  #config: InternalChannelConfig
  readonly #getOwnerUid: () => string | undefined
  readonly #verifyAccount: ChannelServices['verifyAccount']
  readonly #invalidateMembers: ((groupNo?: string) => void) | undefined
  readonly #invalidateRules: ((groupNo?: string, threadShortId?: string) => void) | undefined
  readonly #onAudit: ((receipt: OpAuditReceipt) => void) | undefined
  readonly #registry: OperationRegistry
  readonly #searchContinuations = new Map<string, { readonly query: string; readonly cursor: string; readonly expires: number }>()
  #revoked = false

  constructor(init: ChannelApiInit, registry: OperationRegistry = CHANNEL_API_REGISTRY) {
    if (typeof init.request !== 'function' || !validBotIdentity(init.config)) {
      fail('invalid_channel_api_config')
    }
    const botKind: BotKind = init.config.botKind ?? (init.config.spaceId === null ? 'app' : 'user')
    const senderPolicy = init.config.senderPolicy ?? 'octo'
    const channelPolicy = init.config.channelPolicy ?? 'joined'
    if (!['octo', 'allowlist'].includes(senderPolicy) || !['joined', 'allowlist'].includes(channelPolicy)) {
      fail('invalid_channel_api_config')
    }
    this.#request = init.request
    this.#verifyAccount = init.verifyAccount
    this.#invalidateMembers = init.invalidateMembers
    this.#invalidateRules = init.invalidateRules
    this.#onAudit = init.onAudit
    this.#registry = registry
    this.#getOwnerUid = () => init.config.ownerUid
    this.#config = {
      botUid: init.config.botUid,
      spaceId: init.config.spaceId,
      botKind,
      senderPolicy,
      channelPolicy,
      mentionPolicy: init.config.mentionPolicy ?? 'required',
      transport: init.config.transport,
      allowFiles: init.config.allowFiles === true,
      allowed: new Set(init.config.allowed ?? []),
      groups: new Set(init.config.groups ?? []),
      threads: new Set(init.config.threads ?? []),
    }
  }

  #services(): ChannelServices {
    const config = this.#config
    const isRevoked = () => this.#revoked || this.#config !== config
    const guard = () => {
      if (isRevoked()) fail('account_configuration_changed')
    }
    return {
      config,
      getOwnerUid: this.#getOwnerUid,
      request: this.#request,
      verifyAccount: this.#verifyAccount,
      isRevoked,
      searchContinuations: this.#searchContinuations,
      invalidateMembers: this.#invalidateMembers,
      invalidateRules: this.#invalidateRules,
      call: (path, body, signal, method, retainSendReceipt) => {
        guard()
        return this.#call(path, body, signal, method, retainSendReceipt)
      },
      mutation: (path, body, signal, method) => {
        guard()
        return this.#mutation(path, body, signal, method)
      },
      resolveScope: (route) => this.#resolveScope(route),
      membership: (scope, signal) => this.#membership(scope, signal),
      access: (scope, sender, mutating, signal, strictRead) =>
        this.#access(scope, sender, mutating, signal, strictRead),
      principal: (target, signal) => this.#principal(target, signal),
      readRulesDoc: (path, signal) => this.#readRulesDoc(path, signal),
      editRulesDoc: (path, content, signal, target) => {
        guard()
        return this.#editRulesDoc(path, content, signal, target)
      },
      threadPath: (scope, args) => this.#threadPath(scope, args),
      parseThread: (raw, scope, selected) => this.#parseThread(raw, scope, selected),
      listThreads: (scope, page, size, signal) => this.#listThreads(scope, page, size, signal),
      currentReadScope: (scope, access, signal) => this.#currentReadScope(scope, access, signal),
      visibleIdentities: (scope, sender, access, signal) => this.#visibleIdentities(scope, sender, access, signal),
      requireOwnerDM: (scope, sender) => this.#requireOwnerDM(scope, sender),
      requireOwner: (sender) => this.#requireOwner(sender),
      requireAdmin: (scope, access) => this.#requireAdmin(scope, access),
    }
  }

  revoke(): void {
    this.#revoked = true
    this.#searchContinuations.clear()
  }

  /** Refresh policy without replacing the API instance held by already mounted tools. */
  updatePolicy(account: AccountRecord): void {
    const previous = this.#config
    if (previous.botUid !== account.botUid || previous.spaceId !== account.spaceId || previous.botKind !== account.botKind) {
      this.revoke()
      return
    }
    const { senderPolicy, channelPolicy, mentionPolicy, allowFiles, allowedUids, allowedGroupIds, allowedThreadIds } = account
    // Check every previous grant. Duplicate input must never mask a removed grant.
    const unchanged = (ids: readonly string[], old: ReadonlySet<string>) => {
      if (ids.length !== old.size) return false
      for (const id of old) if (!ids.includes(id)) return false
      return true
    }
    if (previous.senderPolicy === senderPolicy && previous.channelPolicy === channelPolicy
      && previous.mentionPolicy === mentionPolicy && previous.allowFiles === allowFiles
      && unchanged(allowedUids, previous.allowed) && unchanged(allowedGroupIds, previous.groups)
      && unchanged(allowedThreadIds, previous.threads)) return
    this.#config = {
      ...previous, senderPolicy, channelPolicy, mentionPolicy, allowFiles,
      allowed: new Set(allowedUids), groups: new Set(allowedGroupIds), threads: new Set(allowedThreadIds),
    }
    this.#searchContinuations.clear()
  }

  supports(operation: string): boolean {
    const def = this.#registry.get(operation)
    if (!def || def.available === false) return false
    return def.botKinds.includes(this.#config.botKind)
  }

  operations(): readonly string[] {
    return this.#registry.list()
      .filter((op) => op.available !== false && op.botKinds.includes(this.#config.botKind))
      .map((op) => op.name)
  }

  buildToolSpecs(
    route: OpRoute,
    sender: string,
  ): {
    readonly specs: ReadonlyArray<{
      readonly name: string
      readonly description: string
      readonly parameters: Record<string, unknown>
    }>
    readonly opByToolName: ReadonlyMap<string, string>
    readonly guidance: string
  } {
    const ownerUid = this.#getOwnerUid()
    const isDm = route.channel_type === 1
    const isGroupOrThread = route.channel_type === 2 || route.channel_type === 5
    const opByToolName = new Map<string, string>()
    const specs: Array<{ name: string; description: string; parameters: Record<string, unknown> }> = []

    for (const op of this.#registry.list()) {
      if (op.available === false) continue
      if (!op.botKinds.includes(this.#config.botKind)) continue
      if (op.requiresFiles && !this.#config.allowFiles) continue
      if (op.privateOnly && !isDm) continue
      if (op.scope === 'dm' && !isDm) continue
      if (op.scope === 'owner_dm' && (!isDm || !ownerUid || sender !== ownerUid)) continue
      if (op.ownerOnly && (!ownerUid || sender !== ownerUid)) continue
      if ((op.scope === 'group' || op.scope === 'group_or_thread') && !isGroupOrThread) continue

      const normalized = op.name.replace(/\./g, '_')
      const toolName = normalized.startsWith('octo_') ? normalized : `octo_${normalized}`
      if (toolName.length > 64 || opByToolName.has(toolName)) continue
      opByToolName.set(toolName, op.name)
      const params = op.input?.jsonSchema && op.input.jsonSchema['type'] === 'object'
        ? op.input.jsonSchema
        : { type: 'object', properties: {}, additionalProperties: true }
      specs.push({
        name: toolName,
        description: op.description,
        parameters: params,
      })
    }

    const guidance = specs.length > 0
      ? [
          '当前对话已挂载原生 Octo 频道工具（以 `octo_` 开头）。',
          '向**当前对话**发送文件或图片时，请直接调用工作区的 `present` 工具（频道会自动上传并附在回复正文**下方**，无需使用 `octo_messages_send_target_file`）；',
          '`octo_messages_send_target_*` 仅用于向**其他**会话/群聊/联系人定向发送。',
          '查询群/成员/子区/历史消息、修改群规则、发送展示卡片或转写语音时调用对应的 `octo_*` 工具；',
          '回复用户时使用自然友好的 Markdown，不要向用户暴露内部工具名或底层接口术语。',
        ].join('')
      : ''

    return { specs, opByToolName, guidance }
  }

  async appMessage(
    route: OpRoute,
    sender: string,
    messageId: string,
    signal: AbortSignal = new AbortController().signal,
  ) {
    if (this.#config.botKind !== 'app' || route.channel_type !== 1 || route.channel_id !== sender) {
      fail('invalid_route')
    }
    return readChannelMessage(this.#services(), this.#resolveScope(route), sender, messageId, signal)
  }

  async members(route: OpRoute, signal: AbortSignal = new AbortController().signal): Promise<MemberRow[]> {
    const scope = this.#resolveScope(route)
    if (!scope.group) fail('group_required')
    return this.#membership(scope, signal)
  }

  async dispatch(
    route: OpRoute,
    sender: string,
    operation: string,
    args: unknown = {},
    signal: AbortSignal = new AbortController().signal,
    runtime?: ChannelApiRuntime,
  ): Promise<unknown> {
    if (this.#revoked) fail('account_configuration_changed')
    const def = this.#registry.get(operation)
    if (!def) fail('unknown_operation')
    return this.#registry.execute({
      services: this.#services(),
      definition: def,
      route,
      sender,
      rawArgs: args,
      signal,
      runtime,
      onAudit: this.#onAudit,
    })
  }

  async #call(
    path: string,
    body?: unknown,
    signal: AbortSignal = new AbortController().signal,
    method: string = body === undefined ? 'GET' : 'POST',
    retainSendReceipt = false,
  ): Promise<unknown> {
    if (this.#revoked) fail('account_configuration_changed')
    if (signal.aborted) fail('aborted')
    const config = this.#config
    let result: unknown
    try {
      result = await this.#request(path, body === undefined ? undefined : JSON.stringify(body), signal, { method })
    } catch (error) {
      if (signal.aborted) fail('aborted')
      fail(apiErrorCode(error))
    }
    if (signal.aborted || this.#revoked || config !== this.#config) {
      if (
        retainSendReceipt
        && isPlainObject(result)
        && id(result['message_id'])
        && result['error'] == null
        && result['ok'] !== false
        && (result['status'] === undefined || [0, 1, 2, 3, 200].includes(result['status'] as number))
      ) {
        return { message_id: id(result['message_id']), authority_changed: true }
      }
      if (signal.aborted) fail('aborted')
      fail('account_configuration_changed')
    }
    if (isPlainObject(result)) {
      if (typeof result['status'] === 'number' && Number.isInteger(result['status']) && result['status'] >= 400) {
        fail(statusError(result['status']))
      }
      if (
        result['error'] != null
        || result['ok'] === false
        || (result['status'] !== undefined && ![0, 1, 2, 3, 200].includes(result['status'] as number))
      ) {
        fail('api_request_failed')
      }
    }
    return result
  }

  async #mutation(path: string, body?: unknown, signal?: AbortSignal, method = 'POST'): Promise<unknown> {
    try {
      return await this.#call(path, body, signal, method, path === '/v1/bot/sendMessage')
    } catch (error) {
      const code = error instanceof ChannelApiError ? error.code : ''
      if ([
        'api_invalid_request',
        'api_authentication_failed',
        'api_permission_denied',
        'api_not_found',
        'api_method_not_allowed',
        'api_conflict',
        'api_rate_limited',
        'api_disabled',
        'api_unsupported',
      ].includes(code)) {
        throw error
      }
      fail('mutation_unconfirmed')
    }
  }

  #resolveScope(route: OpRoute): OpScope {
    if (!isPlainObject(route)) fail('invalid_route')
    const { channel_id, channel_type } = route
    const fixed: OpRoute = { channel_id, channel_type }
    if (channel_type === 1 && validUid(channel_id) && !channel_id.includes('@') && channel_id !== this.#config.botUid) {
      return { route: fixed }
    }
    if (this.#config.botKind === 'app') fail('api_unsupported')
    const scope = ruleScope(channel_type, channel_id)
    if (!scope) fail('invalid_route')
    if (
      this.#config.channelPolicy === 'allowlist'
      && !(channel_type === 2 ? this.#config.groups : this.#config.threads).has(channel_id)
    ) {
      fail('route_not_allowed')
    }
    return { ...scope, route: fixed, root: `/v1/bot/groups/${encodeURIComponent(scope.group)}` }
  }

  async #membership(scope: OpScope, signal: AbortSignal): Promise<MemberRow[]> {
    const q = new URLSearchParams({ space_id: this.#config.spaceId ?? '' })
    const groups = list(await this.#call(`/v1/bot/groups?${q}`, undefined, signal), 1000)
    const matches = groups.filter((r) => isPlainObject(r) && r['group_no'] === scope.group)
    if (matches.length !== 1 || (matches[0] as Record<string, unknown>)['space_id'] !== this.#config.spaceId) {
      fail('group_access_denied')
    }
    const rows = memberRows(await this.#call(`${scope.root}/members`, undefined, signal))
    if (!rows.some((r) => r.uid === this.#config.botUid && r.robot === 1)) fail('bot_not_member')
    return rows
  }

  #requireOwnerDM(scope: OpScope, sender: string): void {
    const owner = this.#getOwnerUid()
    if (!validUid(owner) || owner === this.#config.botUid) fail('owner_identity_required')
    if (scope.route.channel_type !== 1 || scope.route.channel_id !== owner || sender !== owner) fail('owner_dm_required')
  }

  #requireOwner(sender: string): void {
    const owner = this.#getOwnerUid()
    if (!validUid(owner) || owner === this.#config.botUid) fail('owner_identity_required')
    if (sender !== owner) fail('requester_owner_required')
  }

  #requireAdmin(scope: OpScope, access: ResolvedAccess): void {
    if (scope.group && !isAdmin(access.actor)) fail('requester_admin_required')
  }

  async #principal(target: string, signal: AbortSignal): Promise<'human' | 'user_bot'> {
    const q = new URLSearchParams({ space_id: this.#config.spaceId ?? '' })
    const raw = await this.#call(`/v1/bot/space/principals/${encodeURIComponent(target)}?${q}`, undefined, signal)
    if (!isPlainObject(raw) || raw['uid'] !== target || !['human', 'user_bot'].includes(raw['principal_type'] as string)) {
      fail('invalid_principal_response')
    }
    return raw['principal_type'] as 'human' | 'user_bot'
  }

  async #readRulesDoc(path: string, signal: AbortSignal): Promise<{ readonly content: string; readonly version: number }> {
    const raw = await this.#call(`${path}/md`, undefined, signal)
    if (
      !isPlainObject(raw)
      || typeof raw['content'] !== 'string'
      || Buffer.byteLength(raw['content'], 'utf8') > 10_240
      || typeof raw['version'] !== 'number'
      || !Number.isSafeInteger(raw['version'])
      || raw['version'] < 0
    ) {
      fail('invalid_rule_response')
    }
    return { content: raw['content'], version: raw['version'] }
  }

  async #editRulesDoc(
    path: string,
    content: string,
    signal: AbortSignal,
    invalidateTarget?: { group: string; thread?: string },
  ): Promise<{ readonly ok: true; readonly version: number }> {
    const raw = await this.#call(`${path}/md`, { content }, signal, 'PUT')
    if (!isPlainObject(raw) || typeof raw['version'] !== 'number' || !Number.isSafeInteger(raw['version']) || raw['version'] < 1) {
      fail('mutation_unconfirmed')
    }
    if (invalidateTarget) {
      this.#invalidateRules?.(invalidateTarget.group, invalidateTarget.thread)
    }
    return { ok: true, version: raw['version'] }
  }

  async #listThreads(
    scope: OpScope,
    page: number,
    size: number,
    signal: AbortSignal,
  ): Promise<{ readonly threads: ThreadInfo[]; readonly total: number; readonly more: boolean }> {
    const q = new URLSearchParams({ page_index: String(page), page_size: String(size) })
    const raw = await this.#call(`${scope.root}/threads?${q}`, undefined, signal)
    if (!isPlainObject(raw) || typeof raw['count'] !== 'number' || !Number.isSafeInteger(raw['count']) || raw['count'] < 0) {
      fail('invalid_thread_response')
    }
    return {
      threads: list(raw['list'], size).map((row) => this.#parseThread(row, scope)),
      total: raw['count'],
      more: page * size < raw['count'],
    }
  }

  async #access(
    scope: OpScope,
    sender: string,
    mutating: boolean,
    signal: AbortSignal,
    strictRead = false,
  ): Promise<ResolvedAccess> {
    if (
      !validUid(sender)
      || sender === this.#config.botUid
      || (this.#config.senderPolicy === 'allowlist' && !this.#config.allowed.has(sender))
    ) {
      fail('requester_not_allowed')
    }
    if (!scope.group) {
      if (scope.route.channel_id !== sender) fail('requester_not_allowed')
      if (this.#config.botKind === 'app') {
        const users = await this.#call('/v1/bot/users/batch', { uids: [sender] }, signal)
        if (
          !isPlainObject(users)
          || !Array.isArray(users['users'])
          || users['users'].length !== 1
          || !Array.isArray(users['missing_uids'])
          || users['missing_uids'].length > 0
        ) {
          fail('requester_not_allowed')
        }
        const first = users['users'][0]
        if (!isPlainObject(first) || first['uid'] !== sender || first['status'] !== 1 || first['robot'] !== 0) {
          fail('requester_not_allowed')
        }
      }
      const data = await this.#call('/v1/bot/messages/sync', {
        ...scope.route,
        start_message_seq: 0,
        end_message_seq: 0,
        limit: 1,
        pull_mode: 0,
      }, signal)
      if (!isPlainObject(data) || (strictRead && (!Object.hasOwn(data, 'messages') || (data['messages'] !== null && !Array.isArray(data['messages']))))) {
        fail('invalid_api_response')
      }
      const msgs = list(data['messages'], 1)
      if (this.#config.botKind === 'app') {
        const first = msgs[0]
        const anchor = isPlainObject(first) ? id(first['message_id']) : undefined
        if (!anchor) fail('message_unavailable')
        await readChannelMessage(this.#services(), scope, sender, anchor, signal)
      }
      return {}
    }

    const [rows, raw] = await Promise.all([
      this.#membership(scope, signal),
      this.#call(scope.root!, undefined, signal),
    ])
    const actor = rows.find((r) => r.uid === sender)
    if (!actor || actor.robot !== 0) fail('requester_not_member')
    const bot = rows.find((r) => r.uid === this.#config.botUid)
    if (!isPlainObject(raw) || raw['group_no'] !== scope.group || ![0, 1, 2].includes(raw['status'] as number)) {
      fail('invalid_group_response')
    }
    if (mutating && raw['status'] !== 1) fail('group_not_active')
    return {
      rows,
      actor,
      bot,
      group: {
        group_no: scope.group,
        name: boundedText(raw['name'], 100),
        notice: boundedText(raw['notice'], 4000),
        status: raw['status'] as 0 | 1 | 2,
      },
    }
  }

  #threadPath(scope: OpScope, args: { readonly short_id?: string }): { readonly path: string; readonly selected: string } {
    if (!scope.group || !/^[a-fA-F0-9]{32}$/.test(scope.group)) fail('invalid_thread_scope')
    const selected = args.short_id ?? scope.thread
    if (typeof selected !== 'string' || !/^[0-9]{15,20}$/.test(selected)) fail('thread_required')
    if (scope.thread && scope.thread !== selected) fail('current_thread_only')
    return { path: `${scope.root}/threads/${selected}`, selected }
  }

  #parseThread(raw: unknown, scope: OpScope, selected?: string): ThreadInfo {
    if (
      !isPlainObject(raw)
      || !scope.group
      || raw['group_no'] !== scope.group
      || typeof raw['short_id'] !== 'string'
      || !/^[0-9]{15,20}$/.test(raw['short_id'])
      || (selected !== undefined && raw['short_id'] !== selected)
      || raw['channel_id'] !== `${scope.group}____${raw['short_id']}`
      || raw['channel_type'] !== 5
      || !validUid(raw['creator_uid'])
      || ![1, 2].includes(raw['status'] as number)
    ) {
      fail('invalid_thread_response')
    }
    return {
      group_no: scope.group,
      short_id: raw['short_id'],
      channel_id: raw['channel_id'],
      channel_type: 5,
      name: boundedText(raw['name'], 100),
      creator_uid: raw['creator_uid'],
      status: raw['status'] as 1 | 2,
    }
  }

  async #currentReadScope(scope: OpScope, access: ResolvedAccess, signal: AbortSignal): Promise<string> {
    if (scope.group && access.group?.status !== 1) fail('group_not_active')
    if (scope.thread) {
      const info = this.#threadPath(scope, {})
      this.#parseThread(await this.#call(info.path, undefined, signal), scope, info.selected)
      return info.path
    }
    return scope.root!
  }

  async #visibleIdentities(scope: OpScope, sender: string, access: ResolvedAccess, signal: AbortSignal): Promise<Set<string>> {
    if (!scope.group) return new Set([sender, this.#config.botUid])
    const path = await this.#currentReadScope(scope, access, signal)
    const visible = new Set((access.rows ?? []).map((r) => r.uid))
    if (!scope.thread) return visible
    const raw = await this.#call(`${path}/members`, undefined, signal)
    if (!Array.isArray(raw) || raw.length > MAX_MEMBERS) fail('invalid_thread_response')
    const participants = new Set([sender, this.#config.botUid])
    const seen = new Set<string>()
    for (const row of raw) {
      if (!isPlainObject(row) || !validUid(row['uid']) || ![0, 1].includes(row['role'] as number) || seen.has(row['uid'])) {
        fail('invalid_thread_response')
      }
      seen.add(row['uid'])
      if (
        (row['is_deleted'] !== undefined && row['is_deleted'] !== 0 && row['is_deleted'] !== false)
        || (row['status'] !== undefined && row['status'] !== 1)
      ) {
        continue
      }
      if (visible.has(row['uid'])) participants.add(row['uid'])
    }
    return participants
  }
}
