import { validUid } from '../config.js'
import { MAX_MEMBERS, MAX_ROWS, admin, boundedText, fail, list } from './shared.js'

export async function handleThreadOperation(ctx, { scope, sender, operation, args, access, threadInfo, signal, requireAdmin }) {
  const { config, call, access: checkAccess, rules, editRules, thread, threads } = ctx

  if (operation === 'threads.list') {
    return threads(scope, args.page ?? 1, args.limit ?? 20, signal)
  }
  if (operation === 'threads.create') {
    requireAdmin()
    if (!/^[a-fA-F0-9]{32}$/.test(scope.group)) fail('invalid_thread_scope')
    // No source_message_id or on_behalf_of: no cross-channel copying/grant escalation.
    const result = thread(await call(scope.root + '/threads', { name: args.name }, signal), scope)
    if (result.creator_uid !== config.botUid) fail('mutation_unconfirmed')
    return result
  }
  if (!threadInfo) return undefined

  const detail = thread(await call(threadInfo.path, undefined, signal), scope, threadInfo.selected)
  if (operation === 'thread.read') return detail
  if (operation === 'thread.rules.read') return rules(threadInfo.path, signal)
  if (operation === 'thread.members') {
    const rows = list(await call(threadInfo.path + '/members', undefined, signal), MAX_MEMBERS)
      .map(row => {
        if (!validUid(row?.uid) || ![0, 1].includes(row.role)) fail('invalid_member_response')
        return { uid: row.uid, name: boundedText(row.name, 100) || row.uid, role: row.role }
      })
    return { members: rows.slice(0, args.limit ?? MAX_ROWS), total: rows.length, truncated: rows.length > (args.limit ?? MAX_ROWS) }
  }
  const managed = ['thread.archive', 'thread.delete'].includes(operation)
  if (managed || operation === 'thread.rules.edit') requireAdmin()
  if (managed) {
    if (detail.creator_uid !== config.botUid && !admin(access.bot)) fail('bot_permission_required')
  }
  if (operation === 'thread.leave' && detail.creator_uid === config.botUid) fail('thread_creator_cannot_leave')
  if (operation === 'thread.join' && detail.status !== 1) fail('thread_not_active')
  // Membership is re-read after the target lookup, immediately before writing.
  const fresh = await checkAccess(scope, sender, true, signal)
  if ((managed || operation === 'thread.rules.edit') && !admin(fresh.actor)) fail('mutation_permission_changed')
  if (managed && detail.creator_uid !== config.botUid && !admin(fresh.bot)) fail('mutation_permission_changed')
  if (operation === 'thread.rules.edit') return editRules(threadInfo.path, args.content, signal)
  const result = operation === 'thread.delete'
    ? await call(threadInfo.path, undefined, signal, 'DELETE')
    : await call(threadInfo.path + '/' + operation.split('.')[1], {}, signal)
  if (result?.status !== 200) fail('mutation_unconfirmed')
  return { ok: true, short_id: threadInfo.selected, actor_uid: config.botUid }
}
