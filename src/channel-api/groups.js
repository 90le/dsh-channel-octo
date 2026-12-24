import { validUid } from '../config.js'
import { MAX_MEMBERS, MAX_ROWS, admin, boundedText, fail, flag, list, object } from './shared.js'

export function memberRows(raw) {
  const seen = new Set()
  return list(raw, MAX_MEMBERS).flatMap(row => {
    if (!object(row) || !validUid(row.uid) || seen.has(row.uid)
      || ![0, 1, 2].includes(row.role) || ![0, 1].includes(row.robot)) fail('invalid_member_response')
    seen.add(row.uid)
    // The reviewed bot endpoint omits status/bot_admin. Do not invent them.
    // If a future server supplies status, removed/blacklisted rows fail closed.
    if (row.is_deleted !== undefined && row.is_deleted !== 0 && row.is_deleted !== false
      || row.status !== undefined && row.status !== 1) return []
    return [{ uid: row.uid, name: boundedText(row.name, 100) || row.uid, robot: row.robot, role: row.role }]
  })
}

export async function handleGroupOperation(ctx, { scope, sender, operation, args, access, signal, requireAdmin }) {
  const { config, call, currentReadScope, principal, access: checkAccess, requireOwner, rules, editRules, thread, threads } = ctx

  if (operation === 'group.mention_preference') {
    await currentReadScope(scope, access, signal)
    const raw = await call(scope.root + '/mention_pref', undefined, signal)
    const bit = value => [true, false, 0, 1].includes(value)
    const effective = raw?.effective ?? raw?.no_mention
    const groupAllows = raw?.group_allow_no_mention
    if (!object(raw) || !bit(effective) || groupAllows !== undefined && !bit(groupAllows)) fail('invalid_api_response')
    const serverNoMention = flag(effective) && (groupAllows === undefined || flag(groupAllows))
    const pluginFollowsOcto = config.mentionPolicy === 'octo' && config.transport === 'websocket'
    return { group_no: scope.group, source: scope.thread ? 'parent_group' : 'group', server_no_mention: serverNoMention,
      group_allows_no_mention: groupAllows === undefined ? null : flag(groupAllows),
      plugin_follows_octo: pluginFollowsOcto, requires_mention: !serverNoMention || !pluginFollowsOcto }
  }

  if (operation === 'inspect') return { ...scope.route, ...(access.group && { group: access.group }),
    requester_group_admin: admin(access.actor), bot_group_admin: admin(access.bot),
    bot_rules_admin: 'unknown', bot_rules_admin_reason: 'bot_members_endpoint_omits_bot_admin',
    broadcast_available: !!scope.group && admin(access.actor) && access.group.status === 1 }
  if (operation === 'groups.list') return [access.group]
  if (operation === 'members') return { members: access.rows.slice(0, args.limit ?? MAX_ROWS), total: access.rows.length,
    truncated: access.rows.length > (args.limit ?? MAX_ROWS) }

  if (operation === 'space.members.search') {
    if (await principal(sender, signal) !== 'human') fail('requester_not_allowed')
    const size = args.limit ?? 20, page = args.page ?? 1
    const raw = await call('/v1/bot/space/members?' + new URLSearchParams({ space_id: config.spaceId,
      keyword: args.keyword.trim(), limit: size, page }), undefined, signal)
    const seen = new Set()
    const members = list(raw, size).map(row => {
      if (!validUid(row?.uid) || ![0, 1].includes(row.robot) || seen.has(row.uid)) fail('invalid_member_response')
      seen.add(row.uid)
      return { uid: row.uid, name: boundedText(row.name, 100) || row.uid, robot: row.robot }
    })
    return { members, page, more: members.length === size }
  }

  if (operation === 'groups.create') {
    for (const target of new Set([sender, ...args.uids])) {
      if (await principal(target, signal) !== 'human') fail('human_member_required')
    }
    await checkAccess(scope, sender, true, signal)
    requireOwner(sender)
    const raw = await call('/v1/bot/createGroup', {
      name: args.name.trim(), members: args.uids, creator: sender, space_id: config.spaceId,
    }, signal)
    if (typeof raw?.group_no !== 'string' || !/^[a-fA-F0-9]{32}$/.test(raw.group_no)
      || raw.group_no === scope.group || typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 200) fail('mutation_unconfirmed')
    const skipped = raw.skipped_members === undefined ? [] : list(raw.skipped_members, args.uids.length)
    if (skipped.some(target => !args.uids.includes(target)) || new Set(skipped).size !== skipped.length) fail('invalid_member_response')
    return { group_no: raw.group_no, name: boundedText(raw.name, 100), space_id: config.spaceId,
      ...(skipped.length && { skipped_members: skipped }) }
  }

  if (operation === 'members.add' || operation === 'members.remove') {
    requireAdmin()
    const adding = operation === 'members.add'
    if (adding) {
      for (const target of args.uids) {
        if (await principal(target, signal) !== 'human') fail('human_member_required')
      }
    }
    const fresh = await checkAccess(scope, sender, true, signal)
    if (!admin(fresh.actor)) fail('mutation_permission_changed')
    if (!adding) {
      for (const target of args.uids) {
        const member = fresh.rows.find(row => row.uid === target)
        if (!member) fail('target_not_member')
        if (target === config.botUid || member.role !== 0) fail('protected_member')
      }
    }
    const action = adding ? 'add' : 'remove', countKey = adding ? 'added' : 'removed'
    const raw = await call(scope.root + '/members/' + action, { members: args.uids }, signal)
    if (raw?.ok !== true || !Number.isSafeInteger(raw[countKey]) || raw[countKey] < 0
      || raw[countKey] > (adding ? args.uids.length : MAX_MEMBERS)) fail('mutation_unconfirmed')
    const skipped = adding && raw.skipped_bots !== undefined ? list(raw.skipped_bots, args.uids.length) : []
    if (skipped.some(target => !args.uids.includes(target)) || new Set(skipped).size !== skipped.length) fail('invalid_member_response')
    return { ok: true, group_no: scope.group, [countKey]: raw[countKey], ...(skipped.length && { skipped_bots: skipped }) }
  }

  if (operation === 'targets.resolve') {
    const query = args.name.trim().toLowerCase(), size = args.limit ?? 20
    const candidates = []
    if (access.group.name.toLowerCase().includes(query)) candidates.push({ kind: 'group', ...access.group, channel_id: scope.group, channel_type: 2 })
    let threadRows, more = false
    if (scope.thread) {
      if ((args.page ?? 1) !== 1) fail('invalid_arguments')
      threadRows = [thread(await call(scope.root + '/threads/' + scope.thread, undefined, signal), scope, scope.thread)]
    } else {
      const page = await threads(scope, args.page ?? 1, size, signal)
      threadRows = page.threads; more = page.more
    }
    for (const row of threadRows) if (row.name.toLowerCase().includes(query)) candidates.push({ kind: 'thread', ...row })
    return { candidates: candidates.slice(0, size), searched_threads: threadRows.length, more: more || candidates.length > size }
  }

  if (operation === 'rules.read') return rules(scope.root, signal)
  if (operation === 'rules.edit') {
    requireAdmin()
    return editRules(scope.root, args.content, signal)
  }
  if (operation === 'group.edit') {
    requireAdmin()
    const raw = await call(scope.root + '/info', args, signal, 'PUT')
    if (raw?.ok !== true) fail('mutation_unconfirmed')
    return { ok: true, group_no: scope.group }
  }

  return undefined
}
