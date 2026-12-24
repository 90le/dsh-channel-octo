import { validUid } from '../config.js'
import { authorizedSearchSpecs } from '../authorized-search.js'
import { octoDiscoverySpecs } from '../octo-discovery.js'
import { registryCardParameters } from '../registry-cards.js'
import { displayCardParameters } from '../display-card.js'

export const MAX_MEMBERS = 1000
export const MAX_ROWS = 50
export const flag = value => value === 1 || value === true
export const admin = member => member?.role === 1 || member?.role === 2
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
export const shortID = { type: 'string', pattern: '^[0-9]{15,20}$' }
export const messageID = { type: 'string', pattern: '^[1-9][0-9]{0,18}$' }
export const uid = { type: 'string', pattern: '^[A-Za-z0-9_.:@-]{1,128}$' }
export const personUid = value => validUid(value) && !/[:@]/.test(value) && !value.includes('____')
  && !['.', '..', 'all', 'all_bots', '-1', '-2', '-3'].includes(value.toLowerCase())
const memberTargets = { type: 'array', items: uid, minItems: 1, maxItems: 10, uniqueItems: true }
const text = { type: 'string', minLength: 1, maxLength: 4000 }
const limit = { type: 'integer', minimum: 1, maximum: MAX_ROWS }
const threadArgs = { short_id: shortID }
export const schema = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false })

export const searchEndpoints = Object.freeze({
  'messages.search': '/v1/bot/messages/_search',
  'messages.search_files': '/v1/bot/messages/_search_files',
  'messages.search_media': '/v1/bot/messages/_search_media',
  'messages.search_all': '/v1/bot/messages/_search_all',
  'messages.search_around': '/v1/bot/messages/_search_around',
})
export const searchTimePattern = '^\\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])(?:T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d{1,9})?(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d))?$'
const searchTime = { type: 'string', maxLength: 35, pattern: searchTimePattern,
  description: 'RFC3339 with timezone, or YYYY-MM-DD (Asia/Shanghai start/end of day).' }
const searchFilters = schema({
  sender_ids: { type: 'array', items: uid, minItems: 1, maxItems: 50, uniqueItems: true },
  sent_at_from: searchTime, sent_at_to: searchTime,
})
const searchLimit = { type: 'integer', minimum: 1, maximum: 10 }
const searchPage = { filters: searchFilters, limit: searchLimit, cursor: { type: 'string', maxLength: 4096 },
  sort: { type: 'string', enum: ['time_desc', 'time_asc', 'relevance'] } }
const searchKeyword = { type: 'string', maxLength: 64 }
const spec = (name, description, parameters = schema(), mutating = false, unavailableReason) => ({
  name, description, parameters, mutating, available: !unavailableReason,
  ...(unavailableReason && { unavailableReason }),
})
const freeze = value => {
  if (object(value) || Array.isArray(value)) {
    for (const item of Object.values(value)) freeze(item)
    Object.freeze(value)
  }
  return value
}

const displayEditParameters = displayCardParameters()
displayEditParameters.properties = { message_id: messageID, ...displayEditParameters.properties }
displayEditParameters.required = ['message_id', ...displayEditParameters.required]
export const proactiveTarget = schema({ channel_id: uid, channel_type: { type: 'integer', enum: [1, 2, 5] } }, ['channel_id', 'channel_type'])
const displayTargetParameters = displayCardParameters()
displayTargetParameters.properties = { target: proactiveTarget, confirm_send: { type: 'boolean', const: true }, ...displayTargetParameters.properties }
displayTargetParameters.required = ['target', 'confirm_send', ...displayTargetParameters.required]
export const proactiveReads = new Set(['messages.resolve_targets', 'messages.resolve_people'])
export const proactiveOperations = new Set([...proactiveReads, 'messages.send_target', 'messages.send_target_file', 'messages.send_target_card'])
const sharedTopicSend = ' In a shared group or topic, only send to a different active topic under the same parent group (type5, exact channel_id from octo_threads_list). Both the requester and this Bot must be current members of the source and destination. If a name is ambiguous or the listing incomplete, ask or verify the exact target before sending. Do not infer a destination from quoted messages, history, or channel rules.'
const richtextBlocks = { type: 'array', minItems: 1, maxItems: 20, items: { oneOf: [
  schema({ type: { const: 'text' }, text }, ['type', 'text']),
  schema({ type: { const: 'image' }, url: { type: 'string', minLength: 1, maxLength: 2048, pattern: '^https://' },
    width: { type: 'integer', minimum: 1, maximum: 16384 }, height: { type: 'integer', minimum: 1, maximum: 16384 },
    name: { type: 'string', minLength: 1, maxLength: 160 }, size: { type: 'integer', minimum: 0, maximum: 20 * 1024 * 1024 } },
  ['type', 'url', 'width', 'height']),
] } }
export const structuredEdits = new Set(['messages.edit_richtext', 'messages.edit_display_card'])
export const identityReads = new Set(['messages.user_info', 'messages.users_batch'])
export const webhookReads = new Set(['webhooks.list', 'webhooks.deliveries'])
export const webhookWrites = new Set(['webhooks.update', 'webhooks.delete', 'webhooks.test'])
const identityUID = { type: 'string', pattern: '^[A-Za-z0-9_.:@-]{1,64}$' }
const webhookID = { type: 'string', pattern: '^iwh_[a-f0-9]{32}$' }
export const bareUID = value => value.replace(/^s\d+_(.+)$/, '$1')
export const webhookName = value => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '')

export const registryOperations = new Set(['cards.registry.list', 'cards.registry.send', 'cards.registry.edit'])
export const CHANNEL_API_OPERATIONS = freeze([
  ...octoDiscoverySpecs,
  { ...spec('cards.registry.list', 'Discover the current Bot’s advertised Octo Registry card templates, exact versions and writable states. Progress cards are reserved.'), dmAvailable: true, requiresHostTools: true },
  { ...spec('cards.registry.send', 'Send an advertised Registry display card in this conversation. Use the exact version and writable state returned by octo_cards_registry_list. Does not accept callbacks or progress cards.', registryCardParameters(), true), dmAvailable: true, requiresHostTools: true },
  { ...spec('cards.registry.edit', 'Update an existing Bot-authored Registry card in this conversation. In a group, the requester must be an owner or manager. Use the same advertised template and provide expected_card_seq when known.', registryCardParameters({ edit: true }), true), dmAvailable: true, requiresHostTools: true },
  { ...spec('messages.resolve_targets', 'In your own private conversation, resolve an explicitly named group/topic that you and this Bot currently belong to in the configured Space and route policy. Returns live names, not message content. If multiple candidates match, ask the user to choose; a truncated result is not exhaustive. Never guess IDs from names.',
    schema({ name: { type: 'string', minLength: 1, maxLength: 100 }, kind: { type: 'string', enum: ['all', 'group', 'thread'] },
      limit: { type: 'integer', minimum: 1, maximum: 5 } }, ['name'])), privateOnly: true },
  { ...spec('messages.resolve_people', 'In your own private conversation, find an explicitly named human recipient in the configured Space for a requested Bot DM. Returns a bounded directory page, not messages or proof of friendship. Use exact returned channel_id with channel_type=1; ask the user when names are ambiguous and inspect further pages when more=true. Actual send checks Bot friendship. Never use a name or a group/topic address as a person UID.',
    schema({ name: { type: 'string', minLength: 1, maxLength: 80 },
      limit: { type: 'integer', minimum: 1, maximum: 5 }, page: { type: 'integer', minimum: 1, maximum: 100 } }, ['name'])), privateOnly: true },
  { ...spec('messages.send_target', 'On an explicit user request, send text/Markdown as this Bot. In the user’s own private conversation, send to one precisely identified person (type1), group (type2) or topic (type5). Resolve names first and ask on ambiguity. Humans must belong to the configured Space; group/topic requires requester and Bot membership, DM requires Bot friendship at actual send. confirm_send=true affirms the user requested this exact target and text; never automatically forward content. Optional native mentions are group/topic-only and use verified destination member UIDs; all=true requires requester group owner/admin. No fabricated reply/quote, user impersonation, bulk send or automatic retry after an unconfirmed delivery.' + sharedTopicSend,
    schema({ target: proactiveTarget,
      text, uids: memberTargets, all: { type: 'boolean' }, confirm_send: { type: 'boolean', const: true } }, ['target', 'text', 'confirm_send']), true), privateOnly: true, sharedTopicSend: true },
  { ...spec('messages.send_target_file', 'On an explicit user request, send ONE workspace file/image as this Bot. In the user’s own private conversation, send to one identified person/group/topic (type1/2/5). Resolve named destinations and ask on ambiguity. A person must be a current human in this Space; the server checks Bot friendship at send. path must be relative to this account workspace; files outside it, credentials and links are rejected. Requires workspace tool access and attachments enabled. confirm_send=true affirms the exact destination and file were requested; never forward files automatically. Optional caption is sent in full as a separate text/Markdown message after the native file/image. Inspect the receipt: partial delivery MUST NOT be retried as a whole. No automatic retry after an unconfirmed send. This is delivery, not a final answer; summarize the actual outcome to the user. Use DSH present instead for delivery to the current conversation.' + sharedTopicSend,
    schema({ target: proactiveTarget, path: { type: 'string', minLength: 1, maxLength: 1024 }, caption: text,
      confirm_send: { type: 'boolean', const: true } }, ['target', 'path', 'confirm_send']), true), privateOnly: true, sharedTopicSend: true, requiresFiles: true },
  { ...spec('messages.send_target_card', 'On an explicit user request, send a structured DISPLAY card as this Bot. In the user’s own private conversation, send to one identified person/group/topic (type1/2/5). A person must be a current human in this Space; the server checks Bot friendship at send. Resolve names and ask on ambiguity; confirm_send=true affirms this destination and content were requested. Uses the same bounded display blocks as octo_display_card. No callback buttons, raw payloads, user impersonation or automatic retry. Returns a receipt; still give a short final summary to the requester.' + sharedTopicSend,
    displayTargetParameters, true), privateOnly: true, sharedTopicSend: true },
  ...authorizedSearchSpecs({ spec, schema, uid, searchPage, searchKeyword, searchFilters }),
  spec('inspect', 'Inspect the current channel and its parent group permissions.'),
  spec('groups.list', 'Return only the current parent group, never other groups.'),
  spec('members', 'List current parent-group members with authoritative numeric roles.', schema({ limit })),
  spec('webhooks.list', 'List incoming webhook metadata only in this group or current topic. Requires live requester group owner/admin and bot membership. No tokens, URLs or examples.', schema({ limit })),
  spec('webhooks.deliveries', 'Read recent delivery diagnostics for a listed webhook in this group or current topic. Requester must be live group owner/admin; bot must own the webhook or be group owner/admin. No test push or secrets.',
    schema({ webhook_id: webhookID, limit }, ['webhook_id'])),
  spec('webhooks.update', 'Change a listed incoming webhook in this exact group/topic. Requester must be current group owner/admin; bot must own it or be group owner/admin. Only explicitly requested changes; setting mention permissions enables future notifications, and mention_uids replaces the targeted recipient list (empty clears). Does not send a test. Creation, credentials and avatar are managed in account settings. Inspect after an unconfirmed write; never automatically retry.',
    schema({ webhook_id: webhookID, name: { type: 'string', minLength: 1, maxLength: 64 },
      enabled: { type: 'boolean' }, allow_mention_all: { type: 'boolean' }, allow_mention_bots: { type: 'boolean' },
      mention_uids: { type: 'array', items: uid, maxItems: 10, uniqueItems: true } }, ['webhook_id']), true),
  spec('webhooks.delete', 'Delete an explicitly selected incoming webhook from this exact group/topic, permanently disabling its push URL. Requester must be group owner/admin; bot must own it or be group owner/admin. Does not delete chat messages. No automatic retry after an unconfirmed response.',
    schema({ webhook_id: webhookID }, ['webhook_id']), true),
  spec('webhooks.test', 'SEND a real fixed-text webhook test message to this exact group/topic, including its configured targeted @mentions. Does not broadcast @all or @all-bots. Only on explicit user request to send this test: confirm_send must be true. Requester must be group owner/admin; bot must own the webhook or be group owner/admin. No automatic retry.',
    schema({ webhook_id: webhookID, confirm_send: { type: 'boolean' } }, ['webhook_id', 'confirm_send']), true),
  spec('members.add', 'Add explicitly requested human UIDs from the configured Space to the current parent group; requester must be group owner/admin.',
    schema({ uids: memberTargets }, ['uids']), true),
  spec('members.remove', 'Remove explicitly requested current members with role 0 from the current parent group. Requester must be group owner/admin; server requires bot_admin. Octo may also remove their bots and thread memberships.',
    schema({ uids: memberTargets }, ['uids']), true),
  spec('space.members.search', 'Resolve an explicitly requested person by name in the configured Space. Requires requester live Space membership; no blank directory listing.',
    schema({ keyword: { type: 'string', minLength: 1, maxLength: 64 }, limit,
      page: { type: 'integer', minimum: 1, maximum: 10000 } }, ['keyword'])),
  spec('targets.resolve', 'Resolve a group/thread name only within the current parent group. A thread session resolves only its current thread and parent. Searches one bounded page; never routes to another group.',
    schema({ name: { type: 'string', minLength: 1, maxLength: 100 }, limit,
      page: { type: 'integer', minimum: 1, maximum: 10000 } }, ['name'])),
  spec('groups.create', 'Create a group in the configured Space, only for the verified bot owner in an admitted chat. Resolve explicit human recipients with space.members.search; exact Space eligibility is rechecked for every UID. Returns the new group without messaging it.',
    schema({ name: { type: 'string', minLength: 1, maxLength: 50 }, uids: memberTargets }, ['name', 'uids']), true),
  spec('groups.discover', 'Cross-group discovery requires a separate owner context with requester visibility checks.', schema(), false, 'separate_owner_context_required'),
  spec('rules.read', 'Read the current parent group rules.'),
  spec('group.mention_preference', 'Diagnose whether this group allows replies without an @mention. In a topic, reads its parent group policy. Reports the live Octo decision and the local DSH trigger mode. A policy permitting no-@ does not authorize a specific sender or message.'),
  spec('rules.edit', 'Update/clear parent group rules; requester must be group owner/admin and server must grant bot_admin.',
    schema({ content: { type: 'string', maxLength: 10240 } }, ['content']), true),
  spec('group.edit', 'Update parent group name/notice; requester must be group owner/admin and server must grant bot_admin.',
    schema({ name: { type: 'string', minLength: 1, maxLength: 50 }, notice: { type: 'string', maxLength: 4000 } }), true),
  spec('threads.list', 'List one bounded page of threads in the current parent group.',
    schema({ page: { type: 'integer', minimum: 1, maximum: 10000 }, limit })),
  spec('threads.create', 'Create a bot-owned thread in the current parent group; requester must be owner/admin.',
    schema({ name: { type: 'string', minLength: 1, maxLength: 100 } }, ['name']), true),
  spec('thread.read', 'Read a thread in this group. In a thread session only the current thread is allowed.', schema(threadArgs)),
  spec('thread.members', 'List current thread participants; thread role 1 means creator, not group admin.', schema({ ...threadArgs, limit })),
  spec('thread.rules.read', 'Read the selected/current thread rules.', schema(threadArgs)),
  spec('thread.rules.edit', 'Replace topic rules with nonblank Markdown; requester must be group owner/admin and server must grant bot_admin. A bot token cannot clear topic rules. For clearing, direct the requester to the Octo topic rule editor.',
    schema({ ...threadArgs, content: { type: 'string', minLength: 1, maxLength: 10240 } }, ['content']), true),
  spec('thread.rename', 'Rename a thread; no bot-token rename endpoint in the reviewed server.',
    schema({ ...threadArgs, name: { type: 'string', minLength: 1, maxLength: 100 } }, ['name']), true, 'unsupported_bot_endpoint'),
  spec('thread.join', 'Join the selected/current thread as the bot, not as the requester.', schema(threadArgs), true),
  spec('thread.leave', 'Leave the selected/current thread as the bot.', schema(threadArgs), true),
  spec('thread.archive', 'Archive a thread; requester must be group admin and bot must be creator or group admin.', schema(threadArgs), true),
  spec('thread.delete', 'Delete a thread; requester must be group admin and bot must be creator or group admin.', schema(threadArgs), true),
  spec('messages.recent', 'Read one bounded page of current-channel history; before_seq is exclusive.',
    schema({ limit, before_seq: { type: 'integer', minimum: 1, maximum: 0xffffffff } })),
  spec('messages.read', 'Read one message from the current channel.', schema({ message_id: messageID }, ['message_id'])),
  spec('messages.user_info', 'Read a visible participant name by exact UID in this conversation. DM: current actor or this bot only; group: live members; topic: live participants plus current actor/this bot. No global directory or avatar URL.',
    schema({ uid: identityUID }, ['uid'])),
  spec('messages.users_batch', 'Look up 1-20 exact visible participant UIDs in this conversation, returning names/status/robot flags and missing UIDs. Same visibility rules as user_info; Space aliases do not grant access. Missing is not proof of nonmembership.',
    schema({ uids: { type: 'array', items: identityUID, minItems: 1, maxItems: 20, uniqueItems: true } }, ['uids'])),
  spec('messages.search', 'Search current-channel messages as a User Bot with server search enabled. Supply a keyword or sender/time filter. One page, at most 10 verified hits; no global or OBO search.',
    schema({ keyword: searchKeyword, ...searchPage })),
  spec('messages.search_files', 'Search/list files in the current channel as a User Bot with server search enabled. Keyword optional; one page of at most 10 verified messages and attachment metadata, without downloads or indexed snippets.',
    schema({ keyword: searchKeyword, ...searchPage })),
  spec('messages.search_media', 'List images/videos in the current channel as a User Bot with server search enabled. Sender/time filters only, no keyword or relevance sort. One page of at most 10 verified messages; no media downloads.',
    schema({ ...searchPage, sort: { type: 'string', enum: ['time_desc', 'time_asc'] } })),
  spec('messages.search_all', 'Search messages and files together in the current channel as a User Bot with server search enabled. Supply a keyword or sender/time filter. One page of at most 10 individually verified hits; no cross-channel search.',
    schema({ keyword: searchKeyword, ...searchPage })),
  spec('messages.search_around', 'Read context around a visible current-channel message as a User Bot with server search enabled. Use its exact decimal message_id string, not message_seq. limit is per side (default 5, max 10): at most 21 verified messages including the anchor. Neighbors excluded by visibility checks are omitted without backfill, so the window may be partial. Sender/time filters affect neighbors, not the anchor. No cursor or automatic paging.',
    schema({ anchor_message_id: messageID, filters: searchFilters, limit: searchLimit }, ['anchor_message_id'])),
  spec('messages.notify', 'Send text with visible native @name mentions for current member UIDs. Explicit all=true requires a current requester group owner/admin and notifies humans, never all bots.',
    schema({ text, uids: { type: 'array', items: { type: 'string', pattern: '^[A-Za-z0-9_.:@-]{1,128}$' }, maxItems: 10, uniqueItems: true },
      all: { type: 'boolean' } }, ['text']), true),
  spec('messages.edit', 'Edit a bot-authored plain text message in this channel; group requester must be owner/admin.',
    schema({ message_id: messageID, text }, ['message_id', 'text']), true),
  { ...spec('messages.send_richtext', 'Send one native rich-text message with ordered text and images to the current conversation on explicit user request. Images must be explicitly supplied public HTTPS URLs with their actual dimensions, and file handling must be enabled. Use DSH present for workspace files. No raw payloads, quotes, mentions, callbacks or automatic retries. Summarize the outcome without repeating the message.', schema({
    blocks: richtextBlocks, confirm_send: { type: 'boolean', const: true },
  }, ['blocks', 'confirm_send']), true), requiresHostTools: true },
  spec('messages.edit_richtext', 'Replace an already-sent bot-authored type-14 richtext message in the current conversation. Group requester must be owner/admin. Supply ordered text/image blocks; images require public HTTPS URLs and dimensions. Max 20 blocks, 8 KiB total UTF-8 content, 24 KiB payload. No uploads, mentions or raw payload. Returns only a confirmed edit receipt; never retry an unconfirmed write automatically.',
    schema({ message_id: messageID, blocks: richtextBlocks }, ['message_id', 'blocks']), true),
  spec('messages.edit_display_card', 'Replace an already-sent bot-authored octo/v1 display card in the current conversation. Group requester must be owner/admin. Uses the same bounded title/blocks and live capability negotiation as octo_display_card. No progress, question, callback, v2 or Registry cards; no raw actions. Max 6 block levels, 200 objects, 8 KiB UTF-8 content and 24 KiB payload. Returns only a confirmed receipt; still provide a short final summary. Never retry an unconfirmed edit automatically.',
    displayEditParameters, true),
  spec('messages.mark_read', 'Mark specified current-channel messages as read by the bot and clear the bot unread count; does not act as the requester.',
    schema({ message_ids: { type: 'array', items: messageID, minItems: 1, maxItems: 10, uniqueItems: true } }, ['message_ids']), true),
  spec('messages.clear_card_revisions', 'Erase prior revisions of this bot\'s existing display card in the current conversation, retaining the current card and a server audit tombstone. Irreversible history cleanup, only on explicit user request with confirm_clear=true. Verified bot owner only; in groups also requires current group owner/admin. No question, approval, progress or Registry cards. Does not cancel an interaction or delete a message. Never retry an uncertain write.',
    schema({ message_id: messageID, confirm_clear: { type: 'boolean' } }, ['message_id', 'confirm_clear']), true),
  spec('voice.context.read', 'Owner DM only: read personal voice-correction context in the bot server-selected primary Space, not group/thread settings.'),
  spec('voice.context.update', 'Owner DM only: replace personal voice-correction context in the bot server-selected primary Space.',
    schema({ context: { type: 'string', minLength: 1, maxLength: 10000 } }, ['context']), true),
  spec('voice.context.delete', 'Owner DM only: delete personal voice-correction context in the bot server-selected primary Space.', schema(), true),
  ...['react', 'pin', 'delete'].map(action => spec('messages.' + action,
    'Unavailable: no reviewed bot-token endpoint for this message mutation.',
    schema({ message_id: messageID }, ['message_id']), true, 'unsupported_bot_endpoint')),
])
export const specs = new Map(CHANNEL_API_OPERATIONS.map(value => [value.name, value]))
export const appOperations = new Set(['inspect', 'messages.recent', 'messages.read', 'messages.user_info', 'messages.users_batch',
  'messages.notify', 'messages.mark_read', 'messages.edit', 'messages.send_richtext', 'messages.edit_richtext', 'messages.edit_display_card',
  'messages.clear_card_revisions', ...registryOperations])

const errorHints = Object.freeze({
  account_configuration_changed: '账号配置已变更，此次旧配置下的操作已停止。请基于当前配置重新确认；已经发出的写请求不会自动重试。',
  private_operation_required: '请在你与 Bot 的私聊中使用此操作。',
  shared_topic_target_required: '请明确选择本群的另一个子区，使用其准确的子区频道 ID。',
  shared_topic_operator_required: '发起人没有此账号的共享会话发送权限，或权限已变更。',
  requester_not_topic_member: '发起人必须是来源和目标子区的当前成员。',
  bot_not_topic_member: 'Bot 必须是来源和目标子区的当前成员。',
  invalid_target_response: '目标频道信息未能通过校验，未猜测或发送到其他地址。',
  thread_not_active: '此子区已归档或不可用，未发送消息。',
  private_search_required: '跨频道检索仅在发起人自己的私聊中提供，结果不会回发到共享群聊。',
  delegated_search_unavailable: '未能确认服务器支持按用户授权检索；没有退回 Bot 身份读取。请检查 Octo 版本及授权检索配置。',
  delegated_search_denied: 'Octo 未允许本用户的委托检索。请检查自己对该 Bot 已有的读取授权、频道范围及当前访问权限；插件不会自动创建授权。',
  delegated_target_not_allowed: '请选择当前账号配置空间内、Bot 已加入且渠道规则允许的群或子区。',
  search_continuation_invalid: '此续页标识已过期，或不属于当前账号、用户及完全相同的查询。请重新搜索；不会借用其他用户的游标。',
  api_permission_denied: 'Octo denied this bot credential. Check current membership/status and the group-specific bot_admin grant for rule/group-info edits or member removal.',
  api_authentication_failed: 'Reconnect with a valid bot credential.',
  api_invalid_request: 'Octo rejected the request. Check arguments and the server API version.',
  api_not_found: 'The endpoint or resource is unavailable. Check the server version and current-channel resource.',
  api_method_not_allowed: 'This server does not support the required HTTP method for this endpoint.',
  api_conflict: 'Refresh the resource before making another change.',
  api_rate_limited: 'Octo rate-limited this request. Wait before retrying; no automatic retry was attempted.',
  api_server_error: 'Octo reported a server failure. Check the resource state before retrying a mutation.',
  api_request_failed: 'The request failed. Check connectivity/API support and inspect the resource before retrying a mutation.',
  api_disabled: 'This Octo server has disabled the requested feature. Check its capability/feature configuration; retrying unchanged arguments will not enable it.',
  api_unavailable: 'The Octo feature or its upstream service is unavailable. Check service health; inspect mutation state before retrying.',
  api_unsupported: 'This operation or format is unsupported for the current bot type or server capability. Use the documented supported operation.',
  api_search_not_found: 'The requested search anchor/resource is not available in this visible conversation. Refresh the target; this is not proof of empty history.',
  api_search_depth_exceeded: 'The search cursor exceeded the server depth limit. Start a new, narrower time or sender search.',
  requester_admin_required: 'The requesting member must be this group owner or administrator; bot ownership grants no extra authority.',
  identity_outside_channel: 'Use an exact UID currently visible in this conversation; directory aliases and bot ownership grant no extra visibility.',
  webhook_outside_channel: 'Select a webhook listed in this exact group or topic.',
  webhook_bot_permission_required: 'The bot must own this webhook or currently be a group owner/administrator.',
  separate_owner_context_required: 'This operation is outside the admitted current-parent scope. It needs a separate owner context with explicit Space and requester visibility checks.',
  owner_dm_required: 'Personal voice context is available only in a verified bot-owner DM; group administrator status is not owner authority.',
  owner_identity_required: 'The host must first verify the bot owner identity before using this owner-only operation.',
  requester_owner_required: 'Only the verified bot owner can create a group; current group administrator status does not grant bot-owner authority.',
  human_member_required: 'Only live human members of the configured Space can be added through this operation.',
  protected_member: 'This operation cannot remove the calling bot or a group owner/administrator.',
  bot_permission_required: 'The bot must be the thread creator or a current group owner/administrator.',
  mutation_permission_changed: 'Live membership or role changed during this operation. No mutation was sent.',
  mutation_unconfirmed: 'The server did not return the required success acknowledgement. Inspect the resource before retrying.',
  unsupported_bot_endpoint: 'The reviewed official server has no bot-token endpoint for this operation.',
  thread_rules_clear_unsupported: 'Octo rejects blank topic rules from a bot. Use the delete action in the Octo topic rule editor if you have permission.',
  unsafe_mention_label: 'A selected member name resembles a broadcast or embeds another @. Use a safe member display name before sending a native mention.',
  invalid_mention_target: 'Broadcast sentinel UIDs cannot be used as individual mention targets. Use the explicit all option with group administrator authority.',
})
const statusErrors = new Map([[400, 'api_invalid_request'], [401, 'api_authentication_failed'], [403, 'api_permission_denied'],
  [404, 'api_not_found'], [405, 'api_method_not_allowed'], [409, 'api_conflict'], [413, 'api_invalid_request'], [429, 'api_rate_limited']])
export const statusError = status => statusErrors.get(status)
  ?? (Number.isInteger(status) && status >= 500 && status <= 599 ? 'api_server_error' : 'api_request_failed')

export class ChannelApiError extends Error {
  constructor(code, hint = '') {
    super(code + (errorHints[code] ? ': ' + errorHints[code] : '') + (hint ? ' ' + hint : ''))
    this.name = 'ChannelApiError'
    this.code = code
  }
}
export const fail = code => { throw new ChannelApiError(code) }

export const displayWork = fn => {
  try { return fn() } catch (error) {
    const allowed = ['invalid_display_card', 'display_card_sensitive_content', 'display_card_unsafe_link',
      'display_card_unavailable', 'display_card_limits_exceeded', 'display_card_message_required', 'invalid_richtext']
    fail(allowed.includes(error?.code) ? error.code : 'invalid_arguments')
  }
}

export const id = value => {
  const s = typeof value === 'string' ? value : Number.isSafeInteger(value) ? String(value) : ''
  return /^[1-9]\d{0,18}$/.test(s) && BigInt(s) <= 9223372036854775807n ? s : undefined
}
export const seq = value => Number.isInteger(value) && value > 0 && value <= 0xffffffff
export const boundedText = (value, max) => typeof value === 'string'
  ? Array.from(value.slice(0, max * 2)).slice(0, max).join('').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '') : ''
export const list = (value, max) => {
  if (value === null) return []
  if (!Array.isArray(value)) fail('invalid_api_response')
  if (value.length > max) fail('response_limit_exceeded')
  return value
}
export const nonnegative = value => Number.isSafeInteger(value) && value >= 0
export function responseRows(raw, key, max, code) {
  if (!object(raw) || !Array.isArray(raw[key]) || raw[key].length > max) fail(code)
  return raw[key]
}
export function identityName(value) {
  if (typeof value !== 'string' || value.length > 1000) fail('invalid_identity_response')
  return boundedText(value, 100)
}

export function validate(value, def) {
  if (def.type === 'object') {
    if (!object(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('invalid_arguments')
    if (Object.keys(value).some(key => !Object.hasOwn(def.properties, key))
      || def.required.some(key => !Object.hasOwn(value, key))) fail('invalid_arguments')
    for (const [key, item] of Object.entries(value)) validate(item, def.properties[key])
  } else if (def.type === 'string') {
    if (typeof value !== 'string' || value.length > (def.maxLength ?? 4096) * 2
      || Array.from(value).length > (def.maxLength ?? 4096)
      || (def.minLength && !value.trim()) || (def.pattern && !new RegExp(def.pattern).test(value))
      || (def.enum && !def.enum.includes(value))) fail('invalid_arguments')
  } else if (def.type === 'integer') {
    if (!Number.isSafeInteger(value) || value < def.minimum || value > def.maximum
      || def.enum && !def.enum.includes(value)) fail('invalid_arguments')
  } else if (def.type === 'boolean') {
    if (typeof value !== 'boolean') fail('invalid_arguments')
  } else if (def.type === 'array') {
    if (!Array.isArray(value) || value.length < (def.minItems ?? 0)
      || value.length > def.maxItems || new Set(value).size !== value.length) fail('invalid_arguments')
    for (const item of value) validate(item, def.items)
  }
}

export function readArguments(value, def) {
  if (def.type === 'object' || def.type === 'array') {
    const array = def.type === 'array'
    if (array ? !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > def.maxItems
      : !object(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('invalid_arguments')
    const copy = array ? [] : {}
    const keys = Reflect.ownKeys(value)
    if (array && keys.length !== value.length + 1) fail('invalid_arguments')
    for (const key of keys) {
      if (array && key === 'length') continue
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (typeof key !== 'string' || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable
        || (array ? !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length : !Object.hasOwn(def.properties, key))) fail('invalid_arguments')
      copy[key] = readArguments(descriptor.value, array ? def.items : def.properties[key])
    }
    validate(copy, def)
    return copy
  }
  validate(value, def)
  return value
}
