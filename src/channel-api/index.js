import { validUid, validBotIdentity } from '../config.js'
import { ruleScope } from '../rules.js'
import { apiErrorCode } from '../api-errors.js'
import { authorizedSearchEndpoints } from '../authorized-search.js'
import { OctoDiscovery, isOctoDiscoveryOperation } from '../octo-discovery.js'
import { normalizeDisplayCard, normalizeRichtextBlocks } from '../display-card.js'
import {
  CHANNEL_API_OPERATIONS, ChannelApiError, MAX_MEMBERS, admin, appOperations,
  boundedText, displayWork, fail, id, identityReads, list, object, proactiveOperations,
  proactiveReads, proactiveTarget, readArguments, registryOperations, schema,
  searchEndpoints, specs, statusError, structuredEdits, validate, webhookName,
  webhookReads, webhookWrites,
} from './shared.js'
import { memberRows, handleGroupOperation } from './groups.js'
import { handleThreadOperation } from './threads.js'
import { handleWebhookRead, handleWebhookWrite } from './webhooks.js'
import { handleSendRichtext, handleRegistryOperation, handleClearCardRevisions, handleStructuredEdit } from './cards.js'
import { handleVoiceOperation } from './voice.js'
import {
  validateSearch, readChannelMessage, handleIdentities, handleAuthorizedSearch,
  handleActiveSendTopic, handleSendFromShared, handleProactive, handleMessageOperation,
} from './messages.js'

export { CHANNEL_API_OPERATIONS, ChannelApiError }

/** route and sender MUST come from the admitted event, never model arguments.
 * members() is trusted metadata plumbing; it cannot authorize a requester.
 * No cached membership, retries, pagination loops or user-token fallback.
 */
export class ChannelApi {
  #request
  #config
  #ownerUid
  #discovery
  #searchContinuations = new Map()
  #revoked = false
  constructor({ request, config, verifyAccount }) {
    if (typeof request !== 'function' || !validBotIdentity(config)) fail('invalid_channel_api_config')
    this.#request = request
    this.#ownerUid = () => config.ownerUid
    if (typeof verifyAccount === 'function') this.#discovery = new OctoDiscovery({ request, config, verifyAccount })
    this.#config = {
      botUid: config.botUid, spaceId: config.spaceId, botKind: config.botKind,
      senderPolicy: config.senderPolicy ?? 'octo', channelPolicy: config.channelPolicy ?? 'joined',
      mentionPolicy: config.mentionPolicy ?? 'required', transport: config.transport, allowFiles: config.allowFiles === true,
      allowed: new Set(config.allowed ?? []), groups: new Set(config.groups ?? []), threads: new Set(config.threads ?? []),
    }
    if (!['octo', 'allowlist'].includes(this.#config.senderPolicy)
      || !['joined', 'allowlist'].includes(this.#config.channelPolicy)) fail('invalid_channel_api_config')
  }

  #ctx() {
    return {
      config: this.#config,
      request: this.#request,
      isRevoked: () => this.#revoked,
      searchContinuations: this.#searchContinuations,
      call: (path, body, signal, method, retainSendReceipt) => this.#call(path, body, signal, method, retainSendReceipt),
      mutation: (path, body, signal, method) => this.#mutation(path, body, signal, method),
      scope: route => this.#scope(route),
      membership: (scope, signal) => this.#membership(scope, signal),
      access: (scope, sender, mutating, signal, strictRead) => this.#access(scope, sender, mutating, signal, strictRead),
      principal: (target, signal) => this.#principal(target, signal),
      rules: (path, signal) => this.#rules(path, signal),
      editRules: (path, content, signal) => this.#editRules(path, content, signal),
      threadPath: (scope, args) => this.#threadPath(scope, args),
      thread: (raw, scope, selected) => this.#thread(raw, scope, selected),
      threads: (scope, page, size, signal) => this.#threads(scope, page, size, signal),
      currentReadScope: (scope, access, signal) => this.#currentReadScope(scope, access, signal),
      visibleIdentities: (scope, sender, access, signal) => this.#visibleIdentities(scope, sender, access, signal),
      requireOwnerDM: (scope, sender) => this.#requireOwnerDM(scope, sender),
      requireOwner: sender => this.#requireOwner(sender),
    }
  }

  revoke() { this.#revoked = true; this.#searchContinuations.clear(); this.#discovery?.revoke() }

  supports(operation) {
    return specs.get(operation)?.available === true && (!isOctoDiscoveryOperation(operation) || !!this.#discovery)
      && (this.#config.botKind !== 'app' || appOperations.has(operation))
  }

  async appMessage(route, sender, messageId, signal) {
    if (this.#config.botKind !== 'app' || route.channel_type !== 1 || route.channel_id !== sender) fail('invalid_route')
    return readChannelMessage(this.#ctx(), this.#scope(route), sender, messageId, signal)
  }

  async #call(path, body, signal, method = body === undefined ? 'GET' : 'POST', retainSendReceipt = false) {
    if (this.#revoked) fail('account_configuration_changed')
    if (signal?.aborted) fail('aborted')
    let result
    try { result = await this.#request(path, body === undefined ? undefined : JSON.stringify(body), signal, { method }) }
    catch (error) {
      if (signal?.aborted) fail('aborted')
      fail(apiErrorCode(error))
    }
    if (signal?.aborted || this.#revoked) {
      if (retainSendReceipt && object(result) && id(result.message_id) && result.error == null && result.ok !== false
        && (result.status === undefined || [0, 1, 2, 3, 200].includes(result.status))) {
        return { message_id: id(result.message_id), authority_changed: true }
      }
      if (signal?.aborted) fail('aborted')
      fail('account_configuration_changed')
    }
    if (Number.isInteger(result?.status) && result.status >= 400) fail(statusError(result.status))
    if (object(result) && (result.error != null || result.ok === false
      || result.status !== undefined && ![0, 1, 2, 3, 200].includes(result.status))) fail('api_request_failed')
    return result
  }

  async #mutation(path, body, signal, method = 'POST') {
    try { return await this.#call(path, body, signal, method, path === '/v1/bot/sendMessage') } catch (error) {
      if (['api_invalid_request', 'api_authentication_failed', 'api_permission_denied', 'api_not_found',
        'api_method_not_allowed', 'api_conflict', 'api_rate_limited', 'api_disabled', 'api_unsupported'].includes(error?.code)) throw error
      fail('mutation_unconfirmed')
    }
  }

  #scope(route) {
    if (!object(route)) fail('invalid_route')
    const { channel_id, channel_type } = route
    const fixed = { channel_id, channel_type }
    if (channel_type === 1 && validUid(channel_id) && !channel_id.includes('@') && channel_id !== this.#config.botUid) {
      return { route: fixed }
    }
    if (this.#config.botKind === 'app') fail('api_unsupported')
    const scope = ruleScope(channel_type, channel_id)
    if (!scope) fail('invalid_route')
    if (this.#config.channelPolicy === 'allowlist'
      && !(channel_type === 2 ? this.#config.groups : this.#config.threads).has(channel_id)) fail('route_not_allowed')
    return { ...scope, route: fixed, root: '/v1/bot/groups/' + encodeURIComponent(scope.group) }
  }

  async #membership(scope, signal) {
    const groups = list(await this.#call('/v1/bot/groups?' + new URLSearchParams({ space_id: this.#config.spaceId }), undefined, signal), 1000)
    const matches = groups.filter(row => row?.group_no === scope.group)
    if (matches.length !== 1 || matches[0].space_id !== this.#config.spaceId) fail('group_access_denied')
    const rows = memberRows(await this.#call(scope.root + '/members', undefined, signal))
    if (!rows.some(row => row.uid === this.#config.botUid && row.robot === 1)) fail('bot_not_member')
    return rows
  }

  async members(route, signal = new AbortController().signal) {
    const scope = this.#scope(route)
    if (!scope.group) fail('group_required')
    return this.#membership(scope, signal)
  }

  #requireOwnerDM(scope, sender) {
    const owner = this.#ownerUid()
    if (!validUid(owner) || owner === this.#config.botUid) fail('owner_identity_required')
    if (scope.route.channel_type !== 1 || scope.route.channel_id !== owner || sender !== owner) fail('owner_dm_required')
  }

  #requireOwner(sender) {
    const owner = this.#ownerUid()
    if (!validUid(owner) || owner === this.#config.botUid) fail('owner_identity_required')
    if (sender !== owner) fail('requester_owner_required')
  }

  async #principal(target, signal) {
    const raw = await this.#call('/v1/bot/space/principals/' + encodeURIComponent(target)
      + '?' + new URLSearchParams({ space_id: this.#config.spaceId }), undefined, signal)
    if (raw?.uid !== target || !['human', 'user_bot'].includes(raw.principal_type)) fail('invalid_principal_response')
    return raw.principal_type
  }

  async #rules(path, signal) {
    const raw = await this.#call(path + '/md', undefined, signal)
    if (typeof raw?.content !== 'string' || Buffer.byteLength(raw.content, 'utf8') > 10240
      || !Number.isSafeInteger(raw.version) || raw.version < 0) fail('invalid_rule_response')
    return { content: raw.content, version: raw.version }
  }

  async #editRules(path, content, signal) {
    const raw = await this.#call(path + '/md', { content }, signal, 'PUT')
    if (!Number.isSafeInteger(raw?.version) || raw.version < 1) fail('mutation_unconfirmed')
    return { ok: true, version: raw.version }
  }

  async #threads(scope, page, size, signal) {
    const raw = await this.#call(scope.root + '/threads?' + new URLSearchParams({ page_index: page, page_size: size }), undefined, signal)
    if (!Number.isSafeInteger(raw?.count) || raw.count < 0) fail('invalid_thread_response')
    return { threads: list(raw.list, size).map(row => this.#thread(row, scope)), total: raw.count, more: page * size < raw.count }
  }

  async #access(scope, sender, mutating, signal, strictRead = false) {
    if (!validUid(sender) || sender === this.#config.botUid
      || this.#config.senderPolicy === 'allowlist' && !this.#config.allowed.has(sender)) fail('requester_not_allowed')
    if (!scope.group) {
      if (scope.route.channel_id !== sender) fail('requester_not_allowed')
      if (this.#config.botKind === 'app') {
        const users = await this.#call('/v1/bot/users/batch', { uids: [sender] }, signal)
        if (!Array.isArray(users?.users) || users.users.length !== 1 || !Array.isArray(users.missing_uids)
          || users.missing_uids.length || users.users[0]?.uid !== sender
          || users.users[0].status !== 1 || users.users[0].robot !== 0) fail('requester_not_allowed')
      }
      const data = await this.#call('/v1/bot/messages/sync', { ...scope.route, start_message_seq: 0, end_message_seq: 0, limit: 1, pull_mode: 0 }, signal)
      if (!object(data) || strictRead && (!Object.hasOwn(data, 'messages')
        || data.messages !== null && !Array.isArray(data.messages))) fail('invalid_api_response')
      list(data.messages, 1)
      if (this.#config.botKind === 'app') {
        const anchor = id(data.messages?.[0]?.message_id)
        if (!anchor) fail('message_unavailable')
        await readChannelMessage(this.#ctx(), scope, sender, anchor, signal)
      }
      return {}
    }
    const rows = await this.#membership(scope, signal)
    const actor = rows.find(row => row.uid === sender)
    if (!actor || actor.robot !== 0) fail('requester_not_member')
    const bot = rows.find(row => row.uid === this.#config.botUid)
    const raw = await this.#call(scope.root, undefined, signal)
    if (raw?.group_no !== scope.group || ![0, 1, 2].includes(raw.status)) fail('invalid_group_response')
    if (mutating && raw.status !== 1) fail('group_not_active')
    const group = { group_no: scope.group, name: boundedText(raw.name, 100), notice: boundedText(raw.notice, 4000), status: raw.status }
    return { rows, actor, bot, group }
  }

  #threadPath(scope, args) {
    if (!scope.group || !/^[a-fA-F0-9]{32}$/.test(scope.group)) fail('invalid_thread_scope')
    const selected = args.short_id ?? scope.thread
    if (typeof selected !== 'string' || !/^[0-9]{15,20}$/.test(selected)) fail('thread_required')
    if (scope.thread && scope.thread !== selected) fail('current_thread_only')
    return { path: scope.root + '/threads/' + selected, selected }
  }

  #thread(raw, scope, selected) {
    if (!object(raw) || raw.group_no !== scope.group || typeof raw.short_id !== 'string' || !/^[0-9]{15,20}$/.test(raw.short_id)
      || selected && raw.short_id !== selected || raw.channel_id !== scope.group + '____' + raw.short_id
      || raw.channel_type !== 5 || !validUid(raw.creator_uid) || ![1, 2].includes(raw.status)) fail('invalid_thread_response')
    return { group_no: scope.group, short_id: raw.short_id, channel_id: raw.channel_id, channel_type: 5,
      name: boundedText(raw.name, 100), creator_uid: raw.creator_uid, status: raw.status }
  }

  async #currentReadScope(scope, access, signal) {
    if (scope.group && access.group.status !== 1) fail('group_not_active')
    if (scope.thread) {
      const thread = this.#threadPath(scope, {})
      this.#thread(await this.#call(thread.path, undefined, signal), scope, thread.selected)
      return thread.path
    }
    return scope.root
  }

  async #visibleIdentities(scope, sender, access, signal) {
    const path = await this.#currentReadScope(scope, access, signal)
    if (!scope.group) return new Set([sender, this.#config.botUid])
    const visible = new Set(access.rows.map(row => row.uid))
    if (!scope.thread) return visible
    const raw = await this.#call(path + '/members', undefined, signal)
    if (!Array.isArray(raw) || raw.length > MAX_MEMBERS) fail('invalid_thread_response')
    const participants = new Set([sender, this.#config.botUid]), seen = new Set()
    for (const row of raw) {
      if (!object(row) || !validUid(row.uid) || ![0, 1].includes(row.role) || seen.has(row.uid)) fail('invalid_thread_response')
      seen.add(row.uid)
      if (row.is_deleted !== undefined && ![0, false].includes(row.is_deleted)
        || row.status !== undefined && row.status !== 1) continue
      if (visible.has(row.uid)) participants.add(row.uid)
    }
    return participants
  }

  async dispatch(route, sender, operation, args = {}, signal = new AbortController().signal, runtime) {
    if (this.#revoked) fail('account_configuration_changed')
    const definition = specs.get(operation)
    if (!definition) fail('unknown_operation')
    if (this.#config.botKind === 'app' && !this.supports(operation)) fail('api_unsupported')
    const ctx = this.#ctx()
    const activeSendTopic = (s, u, sig) => handleActiveSendTopic(ctx, s, u, sig)
    const readMessage = (s, u, m, sig, d, e, n, r) => readChannelMessage(ctx, s, u, m, sig, d, e, n, r)

    if (operation === 'messages.send_richtext') {
      return handleSendRichtext(ctx, route, sender, args, signal, runtime, activeSendTopic)
    }
    if (isOctoDiscoveryOperation(operation)) {
      if (!this.#discovery) fail('api_unsupported')
      return this.#discovery.dispatch(route, sender, operation, args, signal)
    }
    if (registryOperations.has(operation)) {
      return handleRegistryOperation(ctx, route, sender, operation, definition, args, signal, runtime, activeSendTopic, readMessage)
    }

    const structuredEdit = structuredEdits.has(operation)
    const identityRead = identityReads.has(operation)
    const scopedRead = identityRead || webhookReads.has(operation)
    const clearRevisions = operation === 'messages.clear_card_revisions'
    const delegatedSearch = Object.hasOwn(authorizedSearchEndpoints, operation)
    const proactive = proactiveOperations.has(operation)
    const targetCard = operation === 'messages.send_target_card'
    if (scopedRead || webhookWrites.has(operation) || clearRevisions || delegatedSearch || proactive && !targetCard) args = readArguments(args, definition.parameters)
    if (operation === 'webhooks.test' && args.confirm_send !== true
      || clearRevisions && args.confirm_clear !== true
      || proactive && !targetCard && !proactiveReads.has(operation) && args.confirm_send !== true) fail('explicit_confirmation_required')
    if (proactive && (proactiveReads.has(operation) ? !webhookName(args.name)
      : operation === 'messages.send_target' ? !args.text.trim() || args.all && args.uids?.length
        : operation === 'messages.send_target_file' && (!args.path.trim() || args.caption !== undefined && !args.caption.trim()))) fail('invalid_arguments')
    if (proactive && !targetCard && !proactiveReads.has(operation) && args.target?.channel_type === 1 && (args.all || args.uids?.length)) fail('invalid_arguments')
    if (operation === 'webhooks.update') {
      if (args.name !== undefined) args.name = webhookName(args.name)
      if (Object.keys(args).length < 2 || args.name !== undefined && (!args.name || Buffer.byteLength(args.name, 'utf8') > 64)) fail('invalid_arguments')
    }
    if (identityRead) {
      const targets = operation === 'messages.user_info' ? [args.uid] : args.uids
      if (targets.some(target => ['.', '..'].includes(target.replace(/^s\d+_(.+)$/, '$1')))
        || new Set(targets.map(target => target.replace(/^s\d+_(.+)$/, '$1').toLowerCase())).size !== targets.length) fail('invalid_arguments')
    }
    if (operation === 'thread.rules.edit' && object(args)) {
      const content = Object.getOwnPropertyDescriptor(args, 'content')?.value
      if (typeof content === 'string' && !/\P{White_Space}/u.test(content)) fail('thread_rules_clear_unsupported')
    }
    let prepared
    if (structuredEdit || targetCard) {
      if (!object(args) || ![Object.prototype, null].includes(Object.getPrototypeOf(args))
        || Reflect.ownKeys(args).some(key => typeof key !== 'string' || !Object.hasOwn(definition.parameters.properties, key)
          || !Object.hasOwn(Object.getOwnPropertyDescriptor(args, key), 'value'))
        || !targetCard && (!id(args.message_id) || typeof args.message_id !== 'string')) fail('invalid_arguments')
      const selected = targetCard ? readArguments({ target: args.target, confirm_send: args.confirm_send },
        schema({ target: proactiveTarget, confirm_send: { type: 'boolean' } }, ['target', 'confirm_send'])) : undefined
      if (targetCard && selected.confirm_send !== true) fail('explicit_confirmation_required')
      prepared = displayWork(() => targetCard || operation === 'messages.edit_display_card'
        ? normalizeDisplayCard({ ...(args.title !== undefined && { title: args.title }), blocks: args.blocks })
        : normalizeRichtextBlocks(args.blocks))
      args = targetCard ? selected : { message_id: args.message_id }
      if (!(signal instanceof AbortSignal)) fail('invalid_arguments')
      signal = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    } else validate(args, definition.parameters)
    args = JSON.parse(JSON.stringify(args))
    const search = Object.hasOwn(searchEndpoints, operation)
    if (search || delegatedSearch) validateSearch(operation, args)
    if (delegatedSearch) {
      if (new Set(args.targets.map(row => row.channel_type + ':' + row.channel_id)).size !== args.targets.length
        || args.targets.some(row => !ruleScope(row.channel_type, row.channel_id))
        || args.filters?.file_size_max > 0 && (args.filters.file_size_min ?? 0) > args.filters.file_size_max) fail('invalid_arguments')
    }
    if (['rules.edit', 'thread.rules.edit'].includes(operation) && Buffer.byteLength(args.content, 'utf8') > 10240) fail('invalid_arguments')
    if (operation === 'group.edit' && !Object.keys(args).length) fail('invalid_arguments')

    const scope = this.#scope(route)
    if (scope.group && definition.sharedTopicSend) {
      const authorizeOperator = runtime?.authorizeSharedSend
      if (typeof authorizeOperator === 'function') {
        return handleSendFromShared(ctx, scope, sender, operation, args, signal, prepared, runtime, authorizeOperator)
      }
    }
    if (definition.privateOnly && scope.route.channel_type !== 1) fail(proactive ? 'private_operation_required' : 'private_search_required')
    if (!definition.available) fail(definition.unavailableReason)
    const voice = operation.startsWith('voice.context.')
    if (voice) this.#requireOwnerDM(scope, sender)
    if (operation === 'groups.create') this.#requireOwner(sender)
    if (clearRevisions) this.#requireOwner(sender)
    if (!scope.group && !voice && !search && !delegatedSearch && !proactive && !structuredEdit && !identityRead && !['inspect', 'messages.recent', 'messages.read', 'messages.edit', 'messages.notify',
      'messages.mark_read', 'messages.clear_card_revisions', 'space.members.search', 'groups.create'].includes(operation)) fail('group_required')
    const threadInfo = operation.startsWith('thread.') ? this.#threadPath(scope, args) : undefined
    const access = await this.#access(scope, sender, definition.mutating, signal, scopedRead || delegatedSearch || proactive)
    const requireAdmin = () => { if (scope.group && !admin(access.actor)) fail('requester_admin_required') }

    if (delegatedSearch) return handleAuthorizedSearch(ctx, scope, sender, operation, args, signal)
    if (proactive) return handleProactive(ctx, scope, sender, operation, args, signal, prepared, runtime)
    if (identityRead) return handleIdentities(ctx, scope, sender, operation, args, access, signal)
    if (webhookReads.has(operation)) return handleWebhookRead(ctx, scope, sender, operation, args, access, signal)
    if (webhookWrites.has(operation)) return handleWebhookWrite(ctx, scope, sender, operation, args, access, signal)
    if (clearRevisions) return handleClearCardRevisions(ctx, scope, sender, args, signal, requireAdmin, readMessage)
    if (voice) return handleVoiceOperation(ctx, scope, sender, operation, args, signal)
    if (structuredEdit) return handleStructuredEdit(ctx, scope, sender, operation, args, prepared, signal, requireAdmin, readMessage)

    const groupResult = await handleGroupOperation(ctx, { scope, sender, operation, args, access, signal, requireAdmin })
    if (groupResult !== undefined) return groupResult

    const threadResult = await handleThreadOperation(ctx, { scope, sender, operation, args, access, threadInfo, signal, requireAdmin })
    if (threadResult !== undefined) return threadResult

    const messageResult = await handleMessageOperation(ctx, { scope, sender, operation, args, access, signal, requireAdmin })
    if (messageResult !== undefined) return messageResult

    fail('unknown_operation')
  }
}
