import { validUid } from '../config.js'
import { MAX_MEMBERS, admin, boundedText, fail, id, nonnegative, object, responseRows } from './shared.js'

const deliveryReasons = new Set(['', 'token', 'body', 'too_large', 'json', 'no_event',
  'content', 'blocks', 'card', 'msg_type', 'delivery_failed', 'ping', 'event'])
const deliveryAdapters = new Set(['native', 'test', 'github', 'wecom', 'multica', 'octo', 'gitlab', 'feishu'])

export function webhookRows(raw, scope) {
  const seen = new Set()
  return responseRows(raw, 'list', MAX_MEMBERS, 'invalid_webhook_response').map(row => {
    if (!object(row) || typeof row.webhook_id !== 'string' || !/^iwh_[a-f0-9]{32}$/.test(row.webhook_id)
      || seen.has(row.webhook_id) || row.group_no !== scope.group
      || (scope.thread ? row.thread_short_id !== scope.thread : row.thread_short_id !== undefined && row.thread_short_id !== '')
      || !validUid(row.creator_uid) || typeof row.name !== 'string' || row.name.length > 1000
      || ![0, 1].includes(row.status) || ![0, 1].includes(row.allow_mention_all) || ![0, 1].includes(row.allow_mention_bots)
      || ![row.last_used_at, row.call_count, row.created_at].every(nonnegative)) fail('invalid_webhook_response')
    seen.add(row.webhook_id)
    // Never spread upstream DTOs (including create DTOs carrying one-time secrets).
    return { webhook_id: row.webhook_id, group_no: scope.group, ...(scope.thread && { thread_short_id: scope.thread }),
      name: boundedText(row.name, 100), creator_uid: row.creator_uid, status: row.status,
      allow_mention_all: row.allow_mention_all, allow_mention_bots: row.allow_mention_bots,
      last_used_at: row.last_used_at, call_count: row.call_count, created_at: row.created_at }
  })
}

export function deliveryRows(raw, size) {
  return responseRows(raw, 'list', size, 'invalid_delivery_response').map(row => {
    const messageID = row?.message_id === 0 || row?.message_id === '0' ? '0' : id(row?.message_id)
    if (!object(row) || !messageID || ![1, 2, 3].includes(row.status)
      || !Number.isInteger(row.http_status) || row.http_status !== 0 && (row.http_status < 100 || row.http_status > 599)
      || typeof row.reason !== 'string' || typeof row.adapter !== 'string'
      || !nonnegative(row.byte_size) || !nonnegative(row.created_at)) fail('invalid_delivery_response')
    return { status: row.status, reason: deliveryReasons.has(row.reason) ? row.reason : 'unknown',
      adapter: deliveryAdapters.has(row.adapter) ? row.adapter : 'unknown', http_status: row.http_status,
      byte_size: row.byte_size, message_id: messageID, created_at: row.created_at }
  })
}

export async function handleWebhookRead(ctx, scope, sender, operation, args, access, signal) {
  const { config, call, currentReadScope, access: checkAccess } = ctx
  const gate = async current => {
    if (!admin(current.actor)) fail('requester_admin_required')
    return (await currentReadScope(scope, current, signal)) + '/incoming-webhooks'
  }
  const path = await gate(access)
  const rows = webhookRows(await call(path, undefined, signal), scope)
  const size = args.limit ?? 20
  const selected = operation === 'webhooks.deliveries' ? rows.find(row => row.webhook_id === args.webhook_id) : undefined
  const botCanRead = current => {
    if (!selected) fail('webhook_outside_channel')
    if (selected.creator_uid !== config.botUid && !admin(current.bot)) fail('webhook_bot_permission_required')
  }
  let result
  if (operation === 'webhooks.deliveries') {
    botCanRead(access)
    const current = await checkAccess(scope, sender, false, signal, true)
    await gate(current)
    botCanRead(current)
    const raw = await call(path + '/' + args.webhook_id + '/deliveries?' + new URLSearchParams({ limit: size }), undefined, signal)
    result = { webhook_id: args.webhook_id, deliveries: deliveryRows(raw, size) }
  } else result = { webhooks: rows.slice(0, size), total: rows.length, truncated: rows.length > size }
  const current = await checkAccess(scope, sender, false, signal, true)
  await gate(current)
  if (selected) botCanRead(current)
  return result
}

export async function handleWebhookWrite(ctx, scope, sender, operation, args, access, signal) {
  const { config, call, mutation, currentReadScope, access: checkAccess } = ctx
  const gate = async current => {
    if (!admin(current.actor)) fail('requester_admin_required')
    return (await currentReadScope(scope, current, signal)) + '/incoming-webhooks'
  }
  const path = await gate(access)
  const select = async current => {
    const rows = webhookRows(await call(path, undefined, signal), scope)
    const selected = rows.find(row => row.webhook_id === args.webhook_id)
    if (!selected) fail('webhook_outside_channel')
    if (selected.creator_uid !== config.botUid && !admin(current.bot)) fail('webhook_bot_permission_required')
    if (args.mention_uids?.some(target => ['all', 'all_bots'].includes(target)
      || !current.rows.some(member => member.uid === target))) fail('invalid_mention_target')
    return selected
  }
  const selected = await select(access)
  const current = await checkAccess(scope, sender, true, signal, true)
  await gate(current)
  const latest = await select(current)
  if (selected.creator_uid !== latest.creator_uid) fail('mutation_permission_changed')
  const fresh = await checkAccess(scope, sender, true, signal, true)
  await gate(fresh)
  if (latest.creator_uid !== config.botUid && !admin(fresh.bot)) fail('mutation_permission_changed')
  if (args.mention_uids?.some(target => !fresh.rows.some(member => member.uid === target))) fail('mutation_permission_changed')
  const endpoint = path + '/' + args.webhook_id
  if (operation === 'webhooks.delete') {
    const raw = await mutation(endpoint, undefined, signal, 'DELETE')
    if (raw?.status !== 200) fail('mutation_unconfirmed')
    return { ok: true, webhook_id: args.webhook_id, deleted: true }
  }
  if (operation === 'webhooks.test') {
    const raw = await mutation(endpoint + '/test', undefined, signal, 'POST')
    if (raw?.status !== 0 || !id(raw.message_id)) fail('mutation_unconfirmed')
    return { ok: true, webhook_id: args.webhook_id, message_id: id(raw.message_id), ...scope.route,
      sent: true, targeted_mentions: 'configured_webhook_recipients', broadcast: false }
  }
  const { webhook_id, enabled, ...fields } = args
  if (enabled !== undefined) fields.status = enabled ? 1 : 0
  const raw = await mutation(endpoint, fields, signal, 'PUT')
  let result
  try { result = webhookRows({ list: [raw] }, scope)[0] } catch { fail('mutation_unconfirmed') }
  if (result.webhook_id !== webhook_id || result.creator_uid !== latest.creator_uid) fail('mutation_unconfirmed')
  for (const [key, value] of Object.entries(fields)) {
    const received = raw[key]
    if (key === 'mention_uids' ? !Array.isArray(received) || received.length !== value.length
      || new Set(received).size !== value.length
      || received.some(target => !value.includes(target))
      : received !== (typeof value === 'boolean' ? Number(value) : value)) fail('mutation_unconfirmed')
  }
  return { ok: true, webhook: result }
}
