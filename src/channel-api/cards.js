import { discoverRegistryCards, sendRegistryCard, editRegistryCard } from '../registry-cards.js'
import { renderDisplayCard, normalizeRichtextBlocks } from '../display-card.js'
import { admin, displayWork, fail, id, object, validate } from './shared.js'

export async function handleSendRichtext(ctx, route, sender, args, signal, runtime, activeSendTopic) {
  const { config, isRevoked, scope: getScope, access: checkAccess, mutation } = ctx
  if (!object(args) || ![Object.prototype, null].includes(Object.getPrototypeOf(args))
    || Reflect.ownKeys(args).length !== 2) fail('invalid_arguments')
  const fields = Object.getOwnPropertyDescriptors(args)
  if (!Object.hasOwn(fields, 'blocks') || !Object.hasOwn(fields.blocks, 'value')
    || !Object.hasOwn(fields, 'confirm_send') || !Object.hasOwn(fields.confirm_send, 'value')) fail('invalid_arguments')
  if (fields.confirm_send.value !== true) fail('explicit_confirmation_required')
  const content = displayWork(() => normalizeRichtextBlocks(fields.blocks.value))
  if (content.some(block => block.type === 'image') && !config.allowFiles) fail('files_disabled')
  if (!(signal instanceof AbortSignal)) fail('invalid_arguments')
  signal = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
  const scope = getScope(route)
  if (typeof runtime?.richtextActive !== 'function' || typeof runtime?.authorizeRichtext !== 'function'
    || runtime.richtextActive() !== true) fail('requester_not_allowed')
  await checkAccess(scope, sender, true, signal, true)
  if (scope.thread) await activeSendTopic(scope, sender, signal)
  if (await runtime.authorizeRichtext(signal) !== true || runtime.richtextActive() !== true || signal.aborted || isRevoked()) {
    fail('requester_not_allowed')
  }
  const raw = await mutation('/v1/bot/sendMessage', { ...scope.route, payload: { type: 14, content } }, signal)
  const message_id = id(raw?.message_id)
  if (!message_id) fail('mutation_unconfirmed')
  return { ok: true, message_id, format: 'richtext', requiresFinalSummary: true,
    ...(raw.authority_changed === true && { authority_changed: true }) }
}

export async function handleRegistryOperation(ctx, route, sender, operation, definition, args, signal, runtime, activeSendTopic, readMessage) {
  const { config, isRevoked, scope: getScope, access: checkAccess, call } = ctx
  const scope = getScope(route)
  const authorize = async active => {
    if (isRevoked() || active.aborted || !await runtime?.authorizeRegistry?.(active)) return false
    const access = await checkAccess(scope, sender, definition.mutating, active, true)
    if (scope.thread) await activeSendTopic(scope, sender, active)
    if (scope.group && operation === 'cards.registry.edit' && !admin(access.actor)) return false
    return !isRevoked() && !active.aborted && runtime.registryActive?.() === true
  }
  const boundCall = (path, body, active) => call(path, body, active, undefined, path === '/v1/bot/sendMessage')
  if (operation === 'cards.registry.list') {
    validate(args, definition.parameters)
    return discoverRegistryCards({ call: boundCall, authorize, signal })
  }
  if (operation === 'cards.registry.send') return sendRegistryCard({ call: boundCall, authorize, route: scope.route, args, signal })
  return editRegistryCard({ call: boundCall, authorize, route: scope.route, botUid: config.botUid, args, signal,
    readSource: (messageId, active) => readMessage(scope, sender, messageId, active, false, undefined, undefined, true) })
}

export async function handleClearCardRevisions(ctx, scope, sender, args, signal, requireAdmin, readMessage) {
  const { config, access: checkAccess, requireOwner, mutation } = ctx
  requireAdmin()
  const read = async () => {
    const message = await readMessage(scope, sender, args.message_id, signal, false, 17)
    if (message.from_uid !== config.botUid) fail('bot_message_required')
  }
  await read()
  const fresh = await checkAccess(scope, sender, true, signal)
  if (scope.group && !admin(fresh.actor)) fail('mutation_permission_changed')
  await read()
  requireOwner(sender)
  const final = await checkAccess(scope, sender, true, signal)
  if (scope.group && !admin(final.actor)) fail('mutation_permission_changed')
  requireOwner(sender)
  const raw = await mutation('/v1/bot/message/card/revisions/clear', { ...scope.route, message_id: args.message_id }, signal)
  if (!Number.isSafeInteger(raw?.cleared) || raw.cleared < 0) fail('mutation_unconfirmed')
  return { ok: true, message_id: args.message_id, cleared: raw.cleared, current_card_retained: true, audit_tombstone: true }
}

export async function handleStructuredEdit(ctx, scope, sender, operation, args, prepared, signal, requireAdmin, readMessage) {
  const { config, call, access: checkAccess } = ctx
  requireAdmin()
  const card = operation === 'messages.edit_display_card', type = card ? 17 : 14
  const readSource = async () => {
    const source = await readMessage(scope, sender, args.message_id, signal, false, type)
    if (source.from_uid !== config.botUid) fail('bot_message_required')
  }
  await readSource()
  let payload, fallbackBlocks
  if (card) {
    const profile = await call('/v1/bot/card/profile', undefined, signal)
    const rendered = displayWork(() => renderDisplayCard(prepared, profile))
    payload = { type: 17, ...rendered.frame }
    fallbackBlocks = [...rendered.fallbacks]
  } else payload = { type: 14, content: prepared }
  const content_edit = JSON.stringify(payload)
  await readSource()
  const fresh = await checkAccess(scope, sender, true, signal)
  if (scope.group && !admin(fresh.actor)) fail('mutation_permission_changed')
  if (signal.aborted) fail('aborted')
  let raw
  try {
    raw = await call('/v1/bot/message/edit', { ...scope.route, message_id: args.message_id, content_edit }, signal)
  } catch (error) {
    if (['api_invalid_request', 'api_authentication_failed', 'api_permission_denied', 'api_not_found',
      'api_method_not_allowed', 'api_conflict', 'api_rate_limited'].includes(error?.code)) throw error
    fail('mutation_unconfirmed')
  }
  if (raw?.status !== 200) fail('mutation_unconfirmed')
  return { ok: true, message_id: args.message_id, format: card ? 'display_card' : 'richtext',
    ...(card && { fallbackBlocks, requiresFinalSummary: true }) }
}
