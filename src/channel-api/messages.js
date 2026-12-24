import { createHash, randomUUID } from 'node:crypto'
import { validUid } from '../config.js'
import { ruleScope } from '../rules.js'
import { officialApiErrorCode } from '../api-errors.js'
import { authorizedSearchEndpoints, projectAuthorizedSearch, boundAuthorizedSearchResult } from '../authorized-search.js'
import { normalizeOctoContent } from '../octo-content.js'
import { renderDisplayCard, assertEditableDisplayCard } from '../display-card.js'
import {
  ChannelApiError, MAX_MEMBERS, admin, bareUID, boundedText, displayWork,
  fail, flag, id, identityName, list, object, personUid, responseRows,
  searchEndpoints, searchTimePattern, seq, webhookName,
} from './shared.js'

function searchTimeSeconds(value, endOfDay = false) {
  if (!new RegExp(searchTimePattern).test(value)) fail('invalid_arguments')
  const day = Date.parse(value.slice(0, 10) + 'T00:00:00Z')
  if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) fail('invalid_arguments')
  const time = value.length === 10 ? day / 1000 - 8 * 3600 + (endOfDay ? 86399 : 0) : Math.floor(Date.parse(value) / 1000)
  if (!Number.isFinite(time)) fail('invalid_arguments')
  return time
}

export function validateSearch(operation, args) {
  const filters = args.filters ?? {}
  const from = filters.sent_at_from === undefined ? undefined : searchTimeSeconds(filters.sent_at_from)
  const to = filters.sent_at_to === undefined ? undefined : searchTimeSeconds(filters.sent_at_to, true)
  if (from !== undefined && to !== undefined && from > to) fail('invalid_arguments')
  if (['messages.search', 'messages.search_all'].includes(operation)
    && !args.keyword?.trim() && !filters.sender_ids?.length && from === undefined && to === undefined) fail('invalid_arguments')
  if (args.sort === 'relevance' && !args.keyword?.trim()) fail('invalid_arguments')
  if (operation === 'messages.search_around' && !id(args.anchor_message_id)) fail('invalid_arguments')
}

export const messageText = value => {
  let result = '', bytes = 0
  for (const rune of boundedText(value, 2000)) {
    bytes += Buffer.byteLength(JSON.stringify(rune), 'utf8') - 2
    if (bytes > 800) break
    result += rune
  }
  return result
}

export function notificationPayload(text, uids, rows = [], all = false) {
  if (all) return { type: 1, content: text + '\n@所有人 ', mention: { all: 1, humans: 1 } }
  if (!uids.length) return { type: 1, content: text }
  const members = new Map(rows.map(row => [row.uid, row]))
  let content = text + '\n'
  const entities = []
  for (const targetUid of uids) {
    if (['all', '-1', '-2', '-3'].includes(targetUid.toLowerCase())) fail('invalid_mention_target')
    const member = members.get(targetUid)
    if (!member) fail('mention_not_member')
    const name = member.name.replace(/\p{Cf}/gu, '').replace(/\s+/gu, ' ').trim()
    const canonical = name.normalize('NFKC').toLowerCase()
    if (!name || canonical.includes('@') || /^(?:所有人|所有ai|all)(?:$|[^\p{L}\p{N}])/u.test(canonical)) fail('unsafe_mention_label')
    const label = '@' + name
    entities.push({ uid: targetUid, offset: content.length, length: label.length })
    content += label + ' '
  }
  return { type: 1, content, mention: { uids, entities } }
}

export function parseAndValidateMessage(config, raw, scope, sender, details = false, editType, expectedNeighbor) {
  if (!object(raw) || !id(raw.message_id) || !seq(raw.message_seq) || !validUid(raw.from_uid)
    || raw.channel_type !== scope.route.channel_type) fail('invalid_message_response')
  const channel = scope.route.channel_id
  const dmIDs = [channel, channel + '@' + config.botUid, config.botUid + '@' + channel]
  if (scope.group ? raw.channel_id !== channel : !dmIDs.includes(raw.channel_id)
    || ![channel, config.botUid].includes(raw.from_uid)) fail('message_outside_channel')
  if (expectedNeighbor) {
    if (id(raw.message_id) !== expectedNeighbor.message_id) fail('message_outside_channel')
    if (raw.message_seq !== expectedNeighbor.message_seq || raw.from_uid !== expectedNeighbor.sender_id) fail('invalid_search_response')
  }
  if ([raw, raw.extra, raw.message_extra].some(extra => extra && [extra.revoke, extra.revoked, extra.is_deleted].some(flag))) fail('message_unavailable')
  let payload = raw.payload
  if (typeof payload === 'string' && payload.length <= 120000) {
    try { payload = JSON.parse(payload.trimStart().startsWith('{') ? payload : Buffer.from(payload, 'base64').toString('utf8')) }
    catch { fail('invalid_message_response') }
  }
  const matchesSpace = value => value.space_id == null || (config.botKind === 'app'
    ? validUid(value.space_id) : value.space_id === config.spaceId)
  if (!object(payload)) fail(expectedNeighbor ? 'invalid_message_response' : 'message_unavailable')
  if (payload.event != null || !matchesSpace(payload)) fail('message_unavailable')
  if (payload.visibles != null) {
    if (!Array.isArray(payload.visibles)) fail(expectedNeighbor ? 'invalid_message_response' : 'message_unavailable')
    if (payload.visibles.length > 0 && !payload.visibles.includes(sender)) fail('message_unavailable')
  }
  const checkEditSource = value => {
    if (value.type !== editType) fail(editType === 17 ? 'display_card_message_required'
      : editType === 14 ? 'richtext_message_required' : 'plain_text_message_required')
    if (editType === 17) displayWork(() => assertEditableDisplayCard(value))
  }
  if (editType) {
    checkEditSource(payload)
    for (const extra of [raw, raw.extra, raw.message_extra]) {
      if (!extra) continue
      if (['revoke', 'revoked', 'is_deleted', 'is_mutual_deleted'].some(key => extra[key] != null && ![0, false].includes(extra[key]))) fail('message_unavailable')
    }
    if (raw.extra?.content_edit && raw.message_extra?.content_edit
      && JSON.stringify(raw.extra.content_edit) !== JSON.stringify(raw.message_extra.content_edit)) fail('invalid_message_response')
  }
  const edited = raw.message_extra?.content_edit ?? raw.extra?.content_edit
  if (edited != null && edited !== '') {
    if (object(edited)) {
      let encoded
      try { encoded = JSON.stringify(edited) } catch { fail('invalid_message_response') }
      if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > 120000) fail('invalid_message_response')
      payload = JSON.parse(encoded)
    } else {
      if (typeof edited !== 'string' || edited.length > 120000) fail('invalid_message_response')
      try { payload = JSON.parse(edited) } catch { payload = { type: 1, content: edited } }
    }
    if (!object(payload) || payload.visibles != null || payload.event != null) fail('invalid_message_response')
  }
  if (editType) {
    if (!matchesSpace(payload)) fail('message_unavailable')
    checkEditSource(payload)
  }
  const normalized = normalizeOctoContent(payload, { allowFiles: details })
  const attachments = normalized?.attachment ? [normalized.attachment] : normalized?.attachments ?? []
  return { message_id: id(raw.message_id), message_seq: raw.message_seq, from_uid: raw.from_uid,
    type: payload.type, text: messageText(normalized?.text),
    ...(details && attachments.length && { attachments: attachments.slice(0, 2).map(item => ({
      kind: item.kind, name: boundedText(item.name, 80), mime: boundedText(item.mime, 100),
      ...(item.size !== undefined && { size: item.size }),
    })), attachments_truncated: attachments.length > 2 }) }
}

export async function readChannelMessage(ctx, scope, sender, messageId, signal, details = false, editType, expectedNeighbor, rawSource = false) {
  if (!id(messageId)) fail('invalid_arguments')
  const base = scope.group ? scope.root + (scope.thread ? '/threads/' + scope.thread : '')
    : '/v1/bot/messages/person/' + encodeURIComponent(scope.route.channel_id)
  const path = scope.group ? base + '/messages/' + messageId : base + '/' + messageId
  const raw = await ctx.call(path, undefined, signal)
  const result = parseAndValidateMessage(ctx.config, raw, scope, sender, details, editType, expectedNeighbor)
  if (result.message_id !== messageId) fail('message_outside_channel')
  return rawSource ? raw : result
}

export async function handleIdentities(ctx, scope, sender, operation, args, access, signal) {
  const { call, visibleIdentities, access: checkAccess } = ctx
  const targets = operation === 'messages.user_info' ? [args.uid] : args.uids
  const check = async current => {
    const visible = await visibleIdentities(scope, sender, current, signal)
    if (targets.some(target => !visible.has(target))) fail('identity_outside_channel')
  }
  await check(access)
  let result
  if (operation === 'messages.user_info') {
    const raw = await call('/v1/bot/user/info?' + new URLSearchParams({ uid: args.uid }), undefined, signal)
    if (!object(raw) || raw.uid !== bareUID(args.uid)) fail('invalid_identity_response')
    result = { uid: args.uid, name: identityName(raw.name) }
  } else {
    const raw = await call('/v1/bot/users/batch', { uids: targets }, signal)
    const seen = new Set()
    const accept = target => {
      if (!targets.includes(target) || seen.has(target)) fail('invalid_identity_response')
      seen.add(target)
    }
    const users = responseRows(raw, 'users', targets.length, 'invalid_identity_response').map(row => {
      if (!object(row) || row.status !== 1 || ![0, 1].includes(row.robot)) fail('invalid_identity_response')
      accept(row.uid)
      return { uid: row.uid, name: identityName(row.name), status: 1, robot: row.robot }
    })
    const missing = responseRows(raw, 'missing_uids', targets.length, 'invalid_identity_response')
    missing.forEach(accept)
    if (seen.size !== targets.length) fail('invalid_identity_response')
    result = { users: targets.flatMap(target => users.filter(row => row.uid === target)),
      missing_uids: targets.filter(target => missing.includes(target)) }
  }
  await check(await checkAccess(scope, sender, false, signal, true))
  return result
}

export async function handleSearch(ctx, scope, sender, operation, args, signal) {
  const { call, access: checkAccess } = ctx
  const around = operation === 'messages.search_around'
  const size = args.limit ?? (around ? 5 : 10)
  if (around) await readChannelMessage(ctx, scope, sender, args.anchor_message_id, signal)
  const body = { ...scope.route, page_size: size, ...(args.filters && { filters: args.filters }),
    ...(around ? { anchor_message_id: args.anchor_message_id }
      : { sort: args.sort ?? 'time_desc', ...(args.keyword !== undefined && { keyword: args.keyword.trim() }),
        ...(args.cursor && { cursor: args.cursor }) }) }
  let raw
  try { raw = await call(searchEndpoints[operation], body, signal) }
  catch (error) {
    if (around && error?.code === 'api_search_not_found') throw error
    if (error instanceof ChannelApiError && error.code.startsWith('api_')) {
      throw new ChannelApiError(error.code, 'Search requires a User Bot, an enabled server search backend, and current channel access. No retry or identity fallback was attempted.')
    }
    throw error
  }
  const rows = value => {
    if (!Array.isArray(value)) fail('invalid_search_response')
    if (value.length > size) fail('response_limit_exceeded')
    return value
  }
  const seen = new Set()
  const hit = (row, kind, channelRequired = true) => {
    if (!object(row) || typeof row.message_id !== 'string' || !id(row.message_id) || !seq(row.message_seq)
      || !validUid(row.sender_id) || seen.has(row.message_id)
      || (channelRequired || Object.hasOwn(row, 'channel_id')) && row.channel_id !== scope.route.channel_id
      || Object.hasOwn(row, 'channel_type') && row.channel_type !== scope.route.channel_type) fail('invalid_search_response')
    seen.add(row.message_id)
    return { row, kind }
  }
  let entries, before, anchor, after
  if (around) {
    if (!object(raw) || typeof raw.has_more_before !== 'boolean' || typeof raw.has_more_after !== 'boolean'
      || raw.anchor?.message_id !== args.anchor_message_id) fail('invalid_search_response')
    anchor = hit(raw.anchor)
    before = rows(raw.before).map(row => hit(row))
    after = rows(raw.after).map(row => hit(row))
    entries = [anchor, ...before, ...after]
  } else {
    if (!object(raw?.pagination) || typeof raw.pagination.has_more !== 'boolean'
      || typeof raw.pagination.next_cursor !== 'string' || raw.pagination.next_cursor.length > 4096
      || raw.pagination.has_more && !raw.pagination.next_cursor) fail('invalid_search_response')
    entries = rows(raw.data).map(row => {
      if (operation === 'messages.search_all') {
        if (!object(row) || !['message', 'file'].includes(row.result_type)
          || Object.hasOwn(row, row.result_type === 'file' ? 'message' : 'file')) fail('invalid_search_response')
        return hit(row[row.result_type], row.result_type)
      }
      if (operation === 'messages.search_media') {
        if (!['image', 'video'].includes(row?.media_kind)) fail('invalid_search_response')
        return hit(row, row.media_kind, false)
      }
      return hit(row, operation === 'messages.search_files' ? 'file' : undefined, operation !== 'messages.search_files')
    })
  }
  for (const entry of entries) {
    const { row, kind } = entry
    const neighbor = around && entry !== anchor
    let message
    try {
      message = await readChannelMessage(ctx, scope, sender, row.message_id, signal, true, undefined, neighbor ? row : undefined)
    } catch (error) {
      if (neighbor && error instanceof ChannelApiError && error.code === 'message_unavailable') continue
      throw error
    }
    if (!Number.isInteger(message.type) || message.type < 1 || message.type >= 99
      || message.message_seq !== row.message_seq || message.from_uid !== row.sender_id
      || kind === 'file' && message.type !== 8 || kind === 'message' && message.type === 8
      || kind === 'image' && message.type !== 2 || kind === 'video' && message.type !== 5) fail('invalid_search_response')
    entry.value = { ...message, name: boundedText(row.sender_name, 100), ...(kind && { result_type: kind }) }
  }
  await checkAccess(scope, sender, false, signal)
  const visible = side => side.filter(entry => entry.value).map(entry => entry.value)
  return around ? { before: visible(before), anchor: anchor.value, after: visible(after),
    has_more_before: raw.has_more_before, has_more_after: raw.has_more_after }
    : { messages: entries.map(entry => entry.value), more: raw.pagination.has_more, next_cursor: raw.pagination.next_cursor }
}

export async function handleAuthorizedSearch(ctx, scope, sender, operation, args, signal) {
  const { config, request, call, principal, scope: getScope, searchContinuations } = ctx
  if (scope.group || scope.route.channel_id !== sender) fail('private_search_required')
  if (await principal(sender, signal) !== 'human' || await principal(config.botUid, signal) !== 'user_bot') fail('delegated_search_denied')
  const scopes = args.targets.map(target => {
    const selected = getScope(target)
    if (!selected.group || !/^[a-fA-F0-9]{32}$/.test(selected.group)) fail('delegated_target_not_allowed')
    return selected
  })
  const groups = list(await call('/v1/bot/groups?' + new URLSearchParams({ space_id: config.spaceId }), undefined, signal), 1000)
  if (scopes.some(selected => {
    const matches = groups.filter(row => row?.group_no === selected.group)
    return matches.length !== 1 || matches[0].space_id !== config.spaceId
  })) fail('delegated_target_not_allowed')
  const body = { ...(args.keyword !== undefined && { keyword: webhookName(args.keyword) }),
    filters: { ...args.filters, channel_ids: args.targets, channel_types: [...new Set(args.targets.map(row => row.channel_type))] },
    ...(operation !== 'messages.search_authorized_groups' && { page_size: args.limit ?? 10,
      sort: args.sort ?? 'time_desc' }) }
  const canonical = value => Array.isArray(value) ? value.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value
  const query = createHash('sha256').update(JSON.stringify(canonical({ sender, route: scope.route, operation, body }))).digest('hex')
  for (const [handle, record] of searchContinuations) if (record.expires <= Date.now()) searchContinuations.delete(handle)
  if (args.continuation) {
    const record = searchContinuations.get(args.continuation)
    if (!record || record.query !== query) fail('search_continuation_invalid')
    body.cursor = record.cursor
  }
  const path = authorizedSearchEndpoints[operation]
  let recognized = false
  try {
    await request(path, JSON.stringify({ keyword: 'x'.repeat(65), on_behalf_of: config.botUid }), signal, { method: 'POST' })
  } catch (error) {
    recognized = error?.status === 403 && officialApiErrorCode(error) === 'err.server.bot_api.obo_not_authorized'
  }
  if (signal.aborted) fail('aborted')
  if (!recognized) fail('delegated_search_unavailable')
  let raw
  try { raw = await call(path, { ...body, on_behalf_of: sender }, signal) }
  catch (error) {
    if (error.code === 'api_permission_denied') fail('delegated_search_denied')
    throw error
  }
  let result
  try { result = projectAuthorizedSearch(operation, raw, args) }
  catch { fail('invalid_authorized_search_response') }
  const cursor = result.next_cursor
  delete result.next_cursor
  if (result.more && cursor) {
    while (searchContinuations.size >= 64) searchContinuations.delete(searchContinuations.keys().next().value)
    const handle = 'ocs_' + randomUUID().replaceAll('-', '')
    searchContinuations.set(handle, { query, cursor, expires: Date.now() + 5 * 60_000 })
    result.continuation = handle
  }
  return boundAuthorizedSearchResult(result)
}

export async function handleActiveSendTopic(ctx, scope, sender, signal) {
  const { config, call, threadPath, thread } = ctx
  const { path, selected } = threadPath(scope, {})
  const topic = thread(await call(path, undefined, signal), scope, selected)
  if (topic.status !== 1) fail('thread_not_active')
  const raw = await call(path + '/members', undefined, signal)
  if (!Array.isArray(raw)) fail('invalid_thread_response')
  const seen = new Set(), members = new Set()
  for (const row of list(raw, MAX_MEMBERS)) {
    if (!object(row) || !validUid(row.uid) || ![0, 1].includes(row.role) || seen.has(row.uid)) fail('invalid_thread_response')
    seen.add(row.uid)
    if (row.is_deleted !== undefined && ![0, false].includes(row.is_deleted)
      || row.status !== undefined && row.status !== 1) continue
    members.add(row.uid)
  }
  if (!members.has(sender)) fail('requester_not_topic_member')
  if (!members.has(config.botUid)) fail('bot_not_topic_member')
  return { topic, members }
}

async function targetAccess(ctx, target, sender, signal) {
  const { call, scope: getScope, principal, access: checkAccess, membership, thread } = ctx
  const scope = getScope(target)
  if (scope.route.channel_type === 1) {
    const person = scope.route.channel_id
    if (!personUid(person)) fail('invalid_route')
    if (await principal(sender, signal) !== 'human'
      || await principal(ctx.config.botUid, signal) !== 'user_bot'
      || await principal(person, signal) !== 'human') fail('human_member_required')
    const raw = await call('/v1/bot/user/info?' + new URLSearchParams({ uid: person }), undefined, signal)
    if (!object(raw) || raw.uid !== person) fail('invalid_identity_response')
    const name = identityName(raw.name)
    for (const targetPrincipal of new Set([sender, person])) {
      if (await principal(targetPrincipal, signal) !== 'human') fail('human_member_required')
    }
    return { scope, access: { actor: { uid: sender }, rows: [] }, target: { ...scope.route, name } }
  }
  if (!scope.group || !/^[a-fA-F0-9]{32}$/.test(scope.group)) fail('invalid_route')
  const access = await checkAccess(scope, sender, true, signal)
  let topic
  if (scope.thread) {
    topic = thread(await call(scope.root + '/threads/' + scope.thread, undefined, signal), scope, scope.thread)
    if (topic.status !== 1) fail('thread_not_active')
  }
  const rows = await membership(scope, signal)
  const actor = rows.find(row => row.uid === sender)
  if (!actor || actor.robot !== 0) fail('requester_not_member')
  return { scope, access: { ...access, rows, actor, bot: rows.find(row => row.uid === ctx.config.botUid) },
    target: { ...scope.route, name: topic?.name ?? access.group.name,
    ...(topic && { parent_name: access.group.name }) } }
}

async function sendTarget(ctx, operation, args, signal, prepared, runtime, authorize, sharedOperatorAllowed) {
  const { call, mutation } = ctx
  let payload, fallbackBlocks
  if (operation === 'messages.send_target_card') {
    const profile = await call('/v1/bot/card/profile', undefined, signal)
    const rendered = displayWork(() => renderDisplayCard(prepared, profile))
    payload = { type: 17, ...rendered.frame }
    fallbackBlocks = [...rendered.fallbacks]
  } else if (operation === 'messages.send_target_file') {
    if (typeof runtime?.prepareFile !== 'function') fail('file_delivery_unavailable')
    const file = await runtime.prepareFile(args.path, authorize, signal)
    const url = typeof file?.url === 'string' && URL.parse(file.url)
    if (![2, 8].includes(file?.type) || !url || url.protocol !== 'https:' || url.username || url.password || url.hash
      || file.url.length > 8192 || typeof file.name !== 'string' || !file.name || file.name.length > 255
      || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 20 * 1024 * 1024) fail('invalid_prepared_file')
    payload = { type: file.type, url: file.url, name: file.name, size: file.size }
    if (file.type === 2 && Number.isInteger(file.width) && file.width > 0 && file.width <= 16384
      && Number.isInteger(file.height) && file.height > 0 && file.height <= 16384) {
      payload.width = file.width; payload.height = file.height
    }
  }
  const fresh = await authorize()
  const uids = args.uids ?? []
  if (args.all && !admin(fresh.access.actor)) fail('requester_admin_required')
  if (sharedOperatorAllowed && uids.some(targetUid => ['all', 'all_bots', '-1', '-2', '-3'].includes(targetUid.toLowerCase()))) fail('invalid_mention_target')
  if (uids.some(targetUid => !fresh.access.rows.some(row => row.uid === targetUid))) fail('mention_not_member')
  payload ??= notificationPayload(args.text, uids, fresh.access.rows, args.all)
  if (sharedOperatorAllowed && !sharedOperatorAllowed()) fail('shared_topic_operator_required')
  const raw = await mutation('/v1/bot/sendMessage', { ...fresh.scope.route, payload }, signal)
  if (!id(raw?.message_id)) fail('mutation_unconfirmed')
  if (raw.authority_changed || sharedOperatorAllowed && !sharedOperatorAllowed()) return { ok: operation !== 'messages.send_target_file' || args.caption === undefined,
    message_id: id(raw.message_id), sent_as: 'bot', authority_changed: true, requiresFinalSummary: true,
    ...(operation === 'messages.send_target_file' && args.caption !== undefined
      && { partial: true, caption_status: 'not_sent', retry_whole_delivery: false }) }
  if (operation === 'messages.send_target_card') return { ok: true, message_id: id(raw.message_id), ...fresh.target,
    sent_as: 'bot', format: 'display_card', fallbackBlocks, requiresFinalSummary: true }
  if (operation === 'messages.send_target_file') {
    const receipt = { message_id: id(raw.message_id), ...fresh.target, sent_as: 'bot',
      format: payload.type === 2 ? 'image' : 'file', file_name: payload.name, size: payload.size, requiresFinalSummary: true }
    if (args.caption === undefined) return { ok: true, ...receipt }
    try {
      await authorize()
      if (sharedOperatorAllowed && !sharedOperatorAllowed()) fail('shared_topic_operator_required')
      const caption = await mutation('/v1/bot/sendMessage', { ...fresh.scope.route,
        payload: notificationPayload(args.caption, [], [], false) }, signal)
      const captionId = id(caption?.message_id)
      if (!captionId || sharedOperatorAllowed && captionId === receipt.message_id) fail('mutation_unconfirmed')
      if (caption.authority_changed || sharedOperatorAllowed && !sharedOperatorAllowed()) return { ok: true, message_id: receipt.message_id,
        caption_message_id: captionId, sent_as: 'bot', authority_changed: true, requiresFinalSummary: true }
      return { ok: true, ...receipt, caption_message_id: captionId, caption: args.caption }
    } catch (error) {
      return { ok: false, ...receipt, partial: true,
        caption_status: error?.code === 'mutation_unconfirmed' ? 'unconfirmed' : 'not_sent',
        retry_whole_delivery: false }
    }
  }
  return { ok: true, message_id: id(raw.message_id), ...fresh.target, sent_as: 'bot',
    text: payload.content, ...(payload.mention && { mention: payload.mention }),
    ...(sharedOperatorAllowed && { requiresFinalSummary: true }) }
}

export async function handleSendFromShared(ctx, scope, sender, operation, args, signal, prepared, runtime, authorizeOperator) {
  const { isRevoked, scope: getScope, access: checkAccess, principal, membership } = ctx
  const { channel_type, channel_id } = args.target
  const selected = ruleScope(channel_type, channel_id)
  if (!selected?.thread || selected.group !== scope.group || channel_id === scope.route.channel_id) fail('shared_topic_target_required')
  const target = getScope(args.target)
  const operatorAllowed = () => {
    try { return authorizeOperator() === true } catch { return false }
  }
  const assertOperator = () => {
    if (isRevoked()) fail('account_configuration_changed')
    if (signal.aborted) fail('aborted')
    if (!operatorAllowed()) fail('shared_topic_operator_required')
  }
  const authorize = async () => {
    assertOperator()
    const { group } = await checkAccess(scope, sender, true, signal, true)
    if (await principal(sender, signal) !== 'human'
      || await principal(ctx.config.botUid, signal) !== 'user_bot') fail('requester_not_allowed')
    if (scope.thread) await handleActiveSendTopic(ctx, scope, sender, signal)
    const { topic, members } = await handleActiveSendTopic(ctx, target, sender, signal)
    const rows = await membership(target, signal)
    const actor = rows.find(row => row.uid === sender && row.robot === 0)
    if (!actor) fail('requester_not_member')
    assertOperator()
    return { scope: target, access: { actor, rows: rows.filter(row => members.has(row.uid)) },
      target: { ...target.route, name: topic.name, parent_name: group.name } }
  }
  if (operation !== 'messages.send_target') await authorize()
  return sendTarget(ctx, operation, args, signal, prepared, runtime, authorize, operatorAllowed)
}

export async function handleProactive(ctx, scope, sender, operation, args, signal, prepared, runtime) {
  const { config, call, principal, access: checkAccess } = ctx
  if (scope.route.channel_type !== 1 || scope.route.channel_id !== sender) fail('private_operation_required')
  if (await principal(sender, signal) !== 'human' || await principal(config.botUid, signal) !== 'user_bot') fail('requester_not_allowed')
  if (operation === 'messages.resolve_people') {
    const size = args.limit ?? 5, page = args.page ?? 1
    const raw = await call('/v1/bot/space/members?' + new URLSearchParams({ space_id: config.spaceId,
      keyword: webhookName(args.name), limit: size, page }), undefined, signal)
    const rows = list(raw, size), seen = new Set(), candidates = []
    for (const row of rows) {
      if (!personUid(row?.uid) || ![0, 1].includes(row.robot) || seen.has(row.uid)) fail('invalid_member_response')
      seen.add(row.uid)
      if (row.robot !== 0 || row.uid === config.botUid) continue
      const name = identityName(row.name)
      try {
        if (await principal(row.uid, signal) === 'human') candidates.push({ channel_id: row.uid, channel_type: 1, name })
      } catch (error) {
        if (!['api_not_found', 'api_permission_denied'].includes(error?.code)) throw error
      }
    }
    await checkAccess(scope, sender, false, signal, true)
    if (await principal(sender, signal) !== 'human' || await principal(config.botUid, signal) !== 'user_bot') fail('requester_not_allowed')
    const verified = []
    for (const candidate of candidates) {
      try {
        if (await principal(candidate.channel_id, signal) === 'human') verified.push(candidate)
      } catch (error) {
        if (!['api_not_found', 'api_permission_denied'].includes(error?.code)) throw error
      }
    }
    if (await principal(sender, signal) !== 'human' || await principal(config.botUid, signal) !== 'user_bot') fail('requester_not_allowed')
    const more = rows.length === size
    return { candidates: verified, page, more, scope: 'configured_space_humans', friendship_checked: false,
      needs_choice: verified.length !== 1 || more || page !== 1 }
  }
  if (operation === 'messages.resolve_targets') {
    const kind = args.kind ?? 'all', size = args.limit ?? 5
    const raw = await call('/v1/bot/resolve/targets?' + new URLSearchParams({ name: webhookName(args.name), kind, limit: 20 }), undefined, signal)
    if (!object(raw) || !Array.isArray(raw.candidates) || raw.candidates.length > (kind === 'all' ? 40 : 20)
      || raw.total !== raw.candidates.length || typeof raw.truncated !== 'boolean') fail('invalid_target_response')
    const candidates = [], seen = new Set()
    for (const candidate of raw.candidates) {
      const selected = ruleScope(candidate?.channel_type, candidate?.channel_id)
      if (!selected || candidate.group_no !== selected.group
        || candidate.kind !== (selected.thread ? 'thread' : 'group')
        || kind !== 'all' && candidate.kind !== kind
        || selected.thread && candidate.short_id !== selected.thread) fail('invalid_target_response')
      const key = candidate.channel_type + ':' + candidate.channel_id
      if (seen.has(key)) fail('invalid_target_response')
      seen.add(key)
      try {
        const value = await targetAccess(ctx, candidate, sender, signal)
        candidates.push(value.target)
      } catch (error) {
        if (!['route_not_allowed', 'group_access_denied', 'requester_not_member', 'bot_not_member',
          'group_not_active', 'thread_not_active', 'api_not_found', 'api_permission_denied'].includes(error?.code)) throw error
      }
    }
    const verified = []
    await checkAccess(scope, sender, false, signal, true)
    for (const candidate of candidates.slice(0, size)) verified.push((await targetAccess(ctx, candidate, sender, signal)).target)
    return { candidates: verified, truncated: raw.truncated || candidates.length > size,
      scope: 'requester_and_bot_member_routes', needs_choice: verified.length !== 1 || raw.truncated || candidates.length > size }
  }
  await targetAccess(ctx, args.target, sender, signal)
  const authorize = async () => {
    signal.throwIfAborted()
    await checkAccess(scope, sender, true, signal, true)
    return targetAccess(ctx, args.target, sender, signal)
  }
  return sendTarget(ctx, operation, args, signal, prepared, runtime, authorize)
}

export async function handleMessageOperation(ctx, { scope, sender, operation, args, access, signal, requireAdmin }) {
  const { config, call, access: checkAccess } = ctx

  if (operation === 'messages.read') return readChannelMessage(ctx, scope, sender, args.message_id, signal)
  if (operation === 'messages.recent') {
    if (args.before_seq === 1) return { messages: [], more: false }
    const size = args.limit ?? 20
    const raw = await call('/v1/bot/messages/sync', { ...scope.route, limit: size, pull_mode: 0,
      start_message_seq: args.before_seq ? args.before_seq - 1 : 0, end_message_seq: 0 }, signal)
    if (!object(raw)) fail('invalid_api_response')
    const rows = list(raw.messages, size), messages = [], seen = new Set()
    for (const row of rows) {
      try {
        const message = config.botKind === 'app'
          ? await readChannelMessage(ctx, scope, sender, id(row?.message_id), signal)
          : parseAndValidateMessage(config, row, scope, sender)
        if ((!args.before_seq || message.message_seq < args.before_seq) && !seen.has(message.message_id)) {
          seen.add(message.message_id); messages.push(message)
        }
      } catch (error) {
        if (!(error instanceof ChannelApiError)) throw error
      }
    }
    return { messages: messages.sort((a, b) => a.message_seq - b.message_seq), more: flag(raw.more) || rows.length === size }
  }
  if (Object.hasOwn(searchEndpoints, operation)) return handleSearch(ctx, scope, sender, operation, args, signal)
  if (operation === 'messages.notify') {
    const uids = args.uids ?? []
    if (args.all && uids.length) fail('invalid_arguments')
    if (!scope.group && (args.all || uids.length)) fail('group_required')
    if (args.all) requireAdmin()
    if (uids.some(targetUid => !access.rows?.some(row => row.uid === targetUid))) fail('mention_not_member')
    const payload = notificationPayload(args.text, uids, access.rows, args.all)
    const raw = await call('/v1/bot/sendMessage', { ...scope.route, payload }, signal)
    if (!id(raw?.message_id)) fail('mutation_unconfirmed')
    return { ok: true, message_id: id(raw.message_id), ...scope.route, text: payload.content,
      ...(payload.mention && { mention: payload.mention }) }
  }
  if (operation === 'messages.edit') {
    requireAdmin()
    const message = await readChannelMessage(ctx, scope, sender, args.message_id, signal, false, 1)
    if (message.from_uid !== config.botUid) fail('bot_message_required')
    if (message.type !== 1) fail('plain_text_message_required')
    const fresh = await checkAccess(scope, sender, true, signal)
    if (scope.group && !admin(fresh.actor)) fail('mutation_permission_changed')
    const raw = await call('/v1/bot/message/edit', { ...scope.route, message_id: args.message_id,
      content_edit: JSON.stringify({ type: 1, content: args.text }) }, signal)
    if (raw?.status !== 200) fail('mutation_unconfirmed')
    return { ok: true, message_id: args.message_id }
  }
  if (operation === 'messages.mark_read') {
    for (const messageId of args.message_ids) await readChannelMessage(ctx, scope, sender, messageId, signal)
    await checkAccess(scope, sender, true, signal)
    const raw = await call('/v1/bot/readReceipt', { ...scope.route, message_ids: args.message_ids }, signal)
    if (raw?.status !== 200) fail('mutation_unconfirmed')
    return { ok: true, actor_uid: config.botUid, message_ids: args.message_ids }
  }

  return undefined
}
