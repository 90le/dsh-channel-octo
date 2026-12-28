/**
 * Group, member, rules, and owner-DM discovery operations.
 * Zero webhook ops, zero OBO scope ops.
 */
import { GroupNoSchema, s, UidSchema } from '../../../contracts/index.ts'
import { apiErrorCode, isPlainObject, OctoError, officialApiErrorCode, validUid } from '../../octo/index.ts'
import { defineOp, type ErasedOpDefinition } from '../registry.ts'
import {
  boundedText,
  fail,
  flag,
  isAdmin,
  list,
  MAX_MEMBERS,
  MAX_ROWS,
  type MemberRow,
  type OpDefinition,
} from '../types.ts'

const EmptyInput = s.object({})
const LimitInput = s.object({ limit: s.optional(s.integer({ min: 1, max: MAX_ROWS })) })
const MemberTargetsInput = s.object({
  uids: s.array(UidSchema, { min: 1, max: 10 }),
})
const SpaceMembersSearchInput = s.object({
  keyword: s.string({ min: 1, max: 64, trim: true }),
  limit: s.optional(s.integer({ min: 1, max: MAX_ROWS })),
  page: s.optional(s.integer({ min: 1, max: 10_000 })),
})
const TargetsResolveInput = s.object({
  name: s.string({ min: 1, max: 100, trim: true }),
  limit: s.optional(s.integer({ min: 1, max: MAX_ROWS })),
  page: s.optional(s.integer({ min: 1, max: 10_000 })),
})
const CreateGroupInput = s.object({
  name: s.string({ min: 1, max: 50, trim: true }),
  uids: s.array(UidSchema, { min: 1, max: 10 }),
})
const RulesEditInput = s.object({
  content: s.string({ max: 10_240 }),
})
const GroupEditInput = s.object({
  name: s.optional(s.string({ min: 1, max: 50 })),
  notice: s.optional(s.string({ max: 4000 })),
})
const PageLimitInput = s.object({
  page: s.optional(s.integer({ min: 1, max: 1000 })),
  limit: s.optional(s.integer({ min: 1, max: 20 })),
})
const DiscoveryMembersInput = s.object({
  page: s.optional(s.integer({ min: 1, max: 1000 })),
  limit: s.optional(s.integer({ min: 1, max: 20 })),
  keyword: s.optional(s.string({ min: 1, max: 64, trim: true })),
})
const DiscoveryPrincipalInput = s.object({ uid: UidSchema })
const DiscoveryGroupInput = s.object({ group_no: GroupNoSchema })
const DiscoveryGroupMembersInput = s.object({
  group_no: GroupNoSchema,
  page: s.optional(s.integer({ min: 1, max: 1000 })),
  limit: s.optional(s.integer({ min: 1, max: 20 })),
})
const DiscoveryResolveInput = s.object({
  name: s.string({ min: 1, max: 64, trim: true }),
  kind: s.optional(s.enum(['all', 'group', 'thread'] as const)),
  limit: s.optional(s.integer({ min: 1, max: 20 })),
})

function assertUnique(values: readonly string[]): void {
  if (new Set(values).size !== values.length) fail('invalid_arguments')
}

export function memberRows(raw: unknown): MemberRow[] {
  const seen = new Set<string>()
  const out: MemberRow[] = []
  for (const row of list(raw, MAX_MEMBERS)) {
    if (
      !isPlainObject(row)
      || !validUid(row['uid'])
      || seen.has(row['uid'])
      || ![0, 1, 2].includes(row['role'] as number)
      || ![0, 1].includes(row['robot'] as number)
    ) {
      fail('invalid_member_response')
    }
    seen.add(row['uid'])
    if (
      (row['is_deleted'] !== undefined && row['is_deleted'] !== 0 && row['is_deleted'] !== false)
      || (row['status'] !== undefined && row['status'] !== 1)
    ) {
      continue
    }
    out.push({
      uid: row['uid'],
      name: boundedText(row['name'], 100) || row['uid'],
      robot: row['robot'] as 0 | 1,
      role: row['role'] as 0 | 1 | 2,
    })
  }
  return out
}

const UNAVAILABLE_GROUP_ERRORS = new Set([
  'err.server.bot_api.not_group_member',
  'err.server.bot_api.group_not_found',
  'err.server.bot_api.group_disbanded',
])
const UNAVAILABLE_PRINCIPAL_ERRORS = new Set(['err.server.bot_api.user_not_found'])

async function discoveryGet(
  services: Parameters<OpDefinition['handler']>[0]['services'],
  path: string,
  signal: AbortSignal,
  expectedErrors?: ReadonlySet<string>,
): Promise<unknown> {
  if (services.isRevoked()) fail('account_configuration_changed')
  if (signal.aborted) fail('aborted')
  try {
    const result = await services.request(path, undefined, signal, { method: 'GET' })
    if (services.isRevoked()) fail('account_configuration_changed')
    if (signal.aborted) fail('aborted')
    if (
      result === undefined
      || (isPlainObject(result) && (result['error'] != null || result['ok'] === false
        || (typeof result['status'] === 'number' && Number.isInteger(result['status']) && result['status'] >= 400)))
    ) {
      fail('invalid_discovery_response')
    }
    return result
  } catch (error) {
    if (services.isRevoked()) fail('account_configuration_changed')
    if (signal.aborted) fail('aborted')
    const official = officialApiErrorCode(error)
    if (expectedErrors && official && expectedErrors.has(official)) return undefined
    if (error instanceof OctoError) fail(apiErrorCode(error))
    throw error
  }
}

async function verifyOwnerDiscovery(
  services: Parameters<OpDefinition['handler']>[0]['services'],
  sender: string,
  signal: AbortSignal,
): Promise<void> {
  if (!services.verifyAccount) fail('api_unsupported')
  const identity = await services.verifyAccount(signal).catch(() => fail('discovery_account_unverified'))
  if (
    identity.botUid !== services.config.botUid
    || identity.spaceId !== services.config.spaceId
    || identity.ownerUid !== sender
    || identity.botKind === 'app'
  ) {
    fail('discovery_account_unverified')
  }
  const [senderP, botP] = await Promise.all([
    services.principal(sender, signal),
    services.principal(services.config.botUid, signal),
  ])
  if (senderP !== 'human' || botP !== 'user_bot') fail('discovery_space_access_denied')
}

export const groupOps: readonly ErasedOpDefinition[] = [
  defineOp({
    name: 'inspect',
    description: 'Inspect the current channel and its parent group permissions.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: false,
    input: EmptyInput,
    async handler({ scope, access }) {
      return {
        ...scope.route,
        ...(access.group ? { group: access.group } : {}),
        requester_group_admin: isAdmin(access.actor),
        bot_group_admin: isAdmin(access.bot),
        bot_rules_admin: 'unknown',
        bot_rules_admin_reason: 'bot_members_endpoint_omits_bot_admin',
        broadcast_available: Boolean(scope.group && isAdmin(access.actor) && access.group?.status === 1),
      }
    },
  }),

  defineOp({
    name: 'groups.list',
    description: 'Return only the current parent group.',
    botKinds: ['user'],
    scope: 'group',
    mutating: false,
    input: EmptyInput,
    async handler({ access }) {
      return [access.group]
    },
  }),

  defineOp({
    name: 'members',
    description: 'List current parent-group members with authoritative numeric roles.',
    botKinds: ['user'],
    scope: 'group',
    mutating: false,
    input: LimitInput,
    async handler({ access, args }) {
      const rows = access.rows ?? []
      const limit = args.limit ?? MAX_ROWS
      return {
        members: rows.slice(0, limit),
        total: rows.length,
        truncated: rows.length > limit,
      }
    },
  }),

  defineOp({
    name: 'group.mention_preference',
    description: 'Diagnose whether this group allows replies without an @mention.',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: false,
    input: EmptyInput,
    async handler({ services, scope, access, signal }) {
      await services.currentReadScope(scope, access, signal)
      const raw = await services.call(`${scope.root}/mention_pref`, undefined, signal)
      if (!isPlainObject(raw)) fail('invalid_api_response')
      const bit = (v: unknown) => v === true || v === false || v === 0 || v === 1
      const effective = raw['effective'] ?? raw['no_mention']
      const groupAllows = raw['group_allow_no_mention']
      if (!bit(effective) || (groupAllows !== undefined && !bit(groupAllows))) fail('invalid_api_response')
      const serverNoMention = flag(effective) && (groupAllows === undefined || flag(groupAllows))
      const pluginFollowsOcto = services.config.mentionPolicy === 'octo' && services.config.transport === 'websocket'
      return {
        group_no: scope.group,
        source: scope.thread ? 'parent_group' : 'group',
        server_no_mention: serverNoMention,
        group_allows_no_mention: groupAllows === undefined ? null : flag(groupAllows),
        plugin_follows_octo: pluginFollowsOcto,
        requires_mention: !serverNoMention || !pluginFollowsOcto,
      }
    },
  }),

  defineOp({
    name: 'space.members.search',
    description: 'Resolve an explicitly requested person by name in the configured Space.',
    botKinds: ['user'],
    scope: 'any',
    mutating: false,
    input: SpaceMembersSearchInput,
    async handler({ services, sender, args, signal }) {
      if ((await services.principal(sender, signal)) !== 'human') fail('requester_not_allowed')
      const size = args.limit ?? 20
      const page = args.page ?? 1
      const query = new URLSearchParams({
        space_id: services.config.spaceId ?? '',
        keyword: args.keyword,
        limit: String(size),
        page: String(page),
      })
      const raw = await services.call(`/v1/bot/space/members?${query}`, undefined, signal)
      const seen = new Set<string>()
      const members = list(raw, size).map((row) => {
        if (!isPlainObject(row) || !validUid(row['uid']) || ![0, 1].includes(row['robot'] as number) || seen.has(row['uid'])) {
          fail('invalid_member_response')
        }
        seen.add(row['uid'])
        return { uid: row['uid'], name: boundedText(row['name'], 100) || row['uid'], robot: row['robot'] }
      })
      return { members, page, more: members.length === size }
    },
  }),

  defineOp({
    name: 'groups.create',
    description: 'Create a group in the configured Space (verified bot owner only).',
    botKinds: ['user'],
    scope: 'any',
    mutating: true,
    ownerOnly: true,
    input: CreateGroupInput,
    async handler({ services, scope, sender, args, signal }) {
      assertUnique(args.uids)
      const checks = [...new Set([sender, ...args.uids])]
      const principals = await Promise.all(checks.map((u) => services.principal(u, signal)))
      if (principals.some((p) => p !== 'human')) fail('human_member_required')
      await services.access(scope, sender, true, signal, true)
      services.requireOwner(sender)
      const raw = await services.call('/v1/bot/createGroup', {
        name: args.name,
        members: args.uids,
        creator: sender,
        space_id: services.config.spaceId,
      }, signal)
      if (
        !isPlainObject(raw)
        || typeof raw['group_no'] !== 'string'
        || !/^[a-fA-F0-9]{32}$/.test(raw['group_no'])
        || raw['group_no'] === scope.group
        || typeof raw['name'] !== 'string'
        || !raw['name'].trim()
        || raw['name'].length > 200
      ) {
        fail('mutation_unconfirmed')
      }
      const skipped = raw['skipped_members'] === undefined ? [] : list(raw['skipped_members'], args.uids.length)
      if (skipped.some((t) => !args.uids.includes(t as string)) || new Set(skipped).size !== skipped.length) {
        fail('invalid_member_response')
      }
      return {
        group_no: raw['group_no'],
        name: boundedText(raw['name'], 100),
        space_id: services.config.spaceId,
        ...(skipped.length ? { skipped_members: skipped } : {}),
      }
    },
  }),

  defineOp({
    name: 'members.add',
    description: 'Add explicitly requested human UIDs to the current parent group.',
    botKinds: ['user'],
    scope: 'group',
    mutating: true,
    input: MemberTargetsInput,
    async handler({ services, scope, sender, args, access, signal }) {
      assertUnique(args.uids)
      services.requireAdmin(scope, access)
      const principals = await Promise.all(args.uids.map((u) => services.principal(u, signal)))
      if (principals.some((p) => p !== 'human')) fail('human_member_required')
      const fresh = await services.access(scope, sender, true, signal, true)
      if (!isAdmin(fresh.actor)) fail('mutation_permission_changed')
      const raw = await services.call(`${scope.root}/members/add`, { members: args.uids }, signal)
      if (
        !isPlainObject(raw)
        || raw['ok'] !== true
        || typeof raw['added'] !== 'number'
        || !Number.isSafeInteger(raw['added'])
        || raw['added'] < 0
        || raw['added'] > args.uids.length
      ) {
        fail('mutation_unconfirmed')
      }
      services.invalidateMembers?.(scope.group)
      const skipped = raw['skipped_bots'] !== undefined ? list(raw['skipped_bots'], args.uids.length) : []
      return {
        ok: true,
        group_no: scope.group,
        added: raw['added'],
        ...(skipped.length ? { skipped_bots: skipped } : {}),
      }
    },
  }),

  defineOp({
    name: 'members.remove',
    description: 'Remove explicitly requested non-admin members from the current parent group.',
    botKinds: ['user'],
    scope: 'group',
    mutating: true,
    input: MemberTargetsInput,
    async handler({ services, scope, sender, args, access, signal }) {
      assertUnique(args.uids)
      services.requireAdmin(scope, access)
      const fresh = await services.access(scope, sender, true, signal, true)
      if (!isAdmin(fresh.actor)) fail('mutation_permission_changed')
      const rows = fresh.rows ?? []
      for (const target of args.uids) {
        const member = rows.find((r) => r.uid === target)
        if (!member) fail('target_not_member')
        if (target === services.config.botUid || member.role !== 0) fail('protected_member')
      }
      const raw = await services.call(`${scope.root}/members/remove`, { members: args.uids }, signal)
      if (
        !isPlainObject(raw)
        || raw['ok'] !== true
        || typeof raw['removed'] !== 'number'
        || !Number.isSafeInteger(raw['removed'])
        || raw['removed'] < 0
        || raw['removed'] > MAX_MEMBERS
      ) {
        fail('mutation_unconfirmed')
      }
      services.invalidateMembers?.(scope.group)
      return { ok: true, group_no: scope.group, removed: raw['removed'] }
    },
  }),

  defineOp({
    name: 'targets.resolve',
    description: 'Resolve a group/thread name only within the current parent group.',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: false,
    input: TargetsResolveInput,
    async handler({ services, scope, args, access, signal }) {
      const query = args.name.toLowerCase()
      const size = args.limit ?? 20
      const candidates: Record<string, unknown>[] = []
      if (access.group && access.group.name.toLowerCase().includes(query)) {
        candidates.push({ kind: 'group', ...access.group, channel_id: scope.group, channel_type: 2 })
      }
      let threadRows = []
      let more = false
      if (scope.thread) {
        if ((args.page ?? 1) !== 1) fail('invalid_arguments')
        threadRows = [services.parseThread(await services.call(`${scope.root}/threads/${scope.thread}`, undefined, signal), scope, scope.thread)]
      } else {
        const page = await services.listThreads(scope, args.page ?? 1, size, signal)
        threadRows = page.threads
        more = page.more
      }
      for (const row of threadRows) {
        if (row.name.toLowerCase().includes(query)) candidates.push({ kind: 'thread', ...row })
      }
      return { candidates: candidates.slice(0, size), searched_threads: threadRows.length, more: more || candidates.length > size }
    },
  }),

  defineOp({
    name: 'rules.read',
    description: 'Read the current parent group rules.',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: false,
    input: EmptyInput,
    async handler({ services, scope, signal }) {
      return services.readRulesDoc(scope.root!, signal)
    },
  }),

  defineOp({
    name: 'rules.edit',
    description: 'Update or clear parent group rules (admin required).',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: true,
    input: RulesEditInput,
    async handler({ services, scope, args, access, signal }) {
      services.requireAdmin(scope, access)
      if (Buffer.byteLength(args.content, 'utf8') > 10_240) fail('invalid_arguments')
      return services.editRulesDoc(scope.root!, args.content, signal, { group: scope.group! })
    },
  }),

  defineOp({
    name: 'group.edit',
    description: 'Update parent group name/notice (admin required).',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: true,
    input: GroupEditInput,
    async handler({ services, scope, args, access, signal }) {
      services.requireAdmin(scope, access)
      if (!Object.keys(args).length) fail('invalid_arguments')
      const raw = await services.call(`${scope.root}/info`, args, signal, 'PUT')
      if (!isPlainObject(raw) || raw['ok'] !== true) fail('mutation_unconfirmed')
      return { ok: true, group_no: scope.group }
    },
  }),

  // --- Owner-DM Discovery Operations (User Bot only, NO OBO scopes!) ---

  defineOp({
    name: 'spaces.current',
    description: 'Confirm the account configured Octo Space (owner DM only).',
    botKinds: ['user'],
    scope: 'owner_dm',
    mutating: false,
    privateOnly: true,
    ownerOnly: true,
    skipDefaultAccess: true,
    input: EmptyInput,
    async handler({ services, sender, signal }) {
      await verifyOwnerDiscovery(services, sender, signal)
      return { space_id: services.config.spaceId }
    },
  }),

  defineOp({
    name: 'space.principals.get',
    description: 'Check one exact UID for current eligibility in this Space (owner DM only).',
    botKinds: ['user'],
    scope: 'owner_dm',
    mutating: false,
    privateOnly: true,
    ownerOnly: true,
    skipDefaultAccess: true,
    input: DiscoveryPrincipalInput,
    async handler({ services, sender, args, signal }) {
      await verifyOwnerDiscovery(services, sender, signal)
      const q = new URLSearchParams({ space_id: services.config.spaceId ?? '' })
      const raw = await discoveryGet(services, `/v1/bot/space/principals/${encodeURIComponent(args.uid)}?${q}`, signal, UNAVAILABLE_PRINCIPAL_ERRORS)
      if (raw === undefined) return { principal: null }
      if (!isPlainObject(raw) || raw['uid'] !== args.uid || !['human', 'user_bot'].includes(raw['principal_type'] as string)) {
        fail('invalid_discovery_response')
      }
      return { principal: { uid: args.uid, principal_type: raw['principal_type'] } }
    },
  }),

  defineOp({
    name: 'space.members.list',
    description: 'List eligible humans and User Bots in this Space (owner DM only).',
    botKinds: ['user'],
    scope: 'owner_dm',
    mutating: false,
    privateOnly: true,
    ownerOnly: true,
    skipDefaultAccess: true,
    input: DiscoveryMembersInput,
    async handler({ services, sender, args, signal }) {
      await verifyOwnerDiscovery(services, sender, signal)
      const page = args.page ?? 1
      const limit = args.limit ?? 10
      const q = new URLSearchParams({
        space_id: services.config.spaceId ?? '',
        page: String(page),
        limit: String(limit),
        ...(args.keyword ? { keyword: args.keyword } : {}),
      })
      const raw = list(await discoveryGet(services, `/v1/bot/space/members?${q}`, signal), limit)
      const members: Array<{ uid: string; principal_type: string; name: string }> = []
      for (const row of raw) {
        if (!isPlainObject(row) || !validUid(row['uid']) || typeof row['name'] !== 'string' || ![0, 1].includes(row['robot'] as number)) {
          fail('invalid_discovery_response')
        }
        try {
          const p = await services.principal(row['uid'], signal)
          if ((p === 'user_bot') === (row['robot'] === 1)) {
            members.push({ uid: row['uid'], principal_type: p, name: boundedText(row['name'], 100) || row['uid'] })
          }
        } catch (err) {
          if (officialApiErrorCode(err) !== 'err.server.bot_api.user_not_found') throw err
        }
      }
      return { members, page, more: raw.length === limit && page < 1000 }
    },
  }),

  defineOp({
    name: 'groups.list_joined',
    description: 'List one page of groups the Bot can access in this Space (owner DM only).',
    botKinds: ['user'],
    scope: 'owner_dm',
    mutating: false,
    privateOnly: true,
    ownerOnly: true,
    skipDefaultAccess: true,
    input: PageLimitInput,
    async handler({ services, sender, args, signal }) {
      await verifyOwnerDiscovery(services, sender, signal)
      const page = args.page ?? 1
      const size = args.limit ?? 10
      const q = new URLSearchParams({ space_id: services.config.spaceId ?? '' })
      const raw = await discoveryGet(services, `/v1/bot/groups?${q}`, signal)
      const rows = list(raw === null ? [] : raw, MAX_MEMBERS)
      const allowedIds: string[] = []
      for (const row of rows) {
        if (!isPlainObject(row) || typeof row['group_no'] !== 'string' || row['space_id'] !== services.config.spaceId) {
          fail('invalid_discovery_response')
        }
        if (/^[a-f0-9]{32}$/i.test(row['group_no']) && (services.config.channelPolicy === 'joined' || services.config.groups.has(row['group_no']))) {
          allowedIds.push(row['group_no'])
        }
      }
      const slice = allowedIds.sort().slice((page - 1) * size, page * size)
      const groups: Record<string, unknown>[] = []
      for (const gId of slice) {
        const info = await discoveryGet(services, `/v1/bot/groups/${gId}`, signal, UNAVAILABLE_GROUP_ERRORS)
        if (isPlainObject(info) && info['group_no'] === gId && info['status'] === 1) {
          groups.push({ kind: 'group', channel_id: gId, channel_type: 2, group_no: gId, name: boundedText(info['name'], 100) })
        }
      }
      return { groups, page }
    },
  }),

  defineOp({
    name: 'groups.info_joined',
    description: 'Read name and notice of one active group (owner DM + group admin required).',
    botKinds: ['user'],
    scope: 'owner_dm',
    mutating: false,
    privateOnly: true,
    ownerOnly: true,
    skipDefaultAccess: true,
    input: DiscoveryGroupInput,
    async handler({ services, sender, args, signal }) {
      services.resolveScope({ channel_type: 2, channel_id: args.group_no })
      await verifyOwnerDiscovery(services, sender, signal)
      const rosterRaw = await discoveryGet(services, `/v1/bot/groups/${args.group_no}/members`, signal, UNAVAILABLE_GROUP_ERRORS)
      const roster = memberRows(rosterRaw)
      const actor = roster.find((r) => r.uid === sender && r.robot === 0 && isAdmin(r))
      if (!roster.some((r) => r.uid === services.config.botUid && r.robot === 1) || !actor) {
        fail('discovery_target_not_allowed')
      }
      const info = await discoveryGet(services, `/v1/bot/groups/${args.group_no}`, signal, UNAVAILABLE_GROUP_ERRORS)
      if (!isPlainObject(info) || info['group_no'] !== args.group_no || info['status'] !== 1) {
        fail('discovery_target_not_allowed')
      }
      return {
        group: {
          kind: 'group',
          channel_id: args.group_no,
          channel_type: 2,
          group_no: args.group_no,
          name: boundedText(info['name'], 100),
          notice: boundedText(info['notice'], 4000),
        },
      }
    },
  }),

  defineOp({
    name: 'groups.members_joined',
    description: 'Read one page of members of one active group (owner DM + group admin required).',
    botKinds: ['user'],
    scope: 'owner_dm',
    mutating: false,
    privateOnly: true,
    ownerOnly: true,
    skipDefaultAccess: true,
    input: DiscoveryGroupMembersInput,
    async handler({ services, sender, args, signal }) {
      services.resolveScope({ channel_type: 2, channel_id: args.group_no })
      await verifyOwnerDiscovery(services, sender, signal)
      const rosterRaw = await discoveryGet(services, `/v1/bot/groups/${args.group_no}/members`, signal, UNAVAILABLE_GROUP_ERRORS)
      const roster = memberRows(rosterRaw)
      const actor = roster.find((r) => r.uid === sender && r.robot === 0 && isAdmin(r))
      if (!roster.some((r) => r.uid === services.config.botUid && r.robot === 1) || !actor) {
        fail('discovery_target_not_allowed')
      }
      const page = args.page ?? 1
      const limit = args.limit ?? 10
      return {
        group_no: args.group_no,
        members: roster.slice((page - 1) * limit, page * limit),
        page,
        more: page * limit < roster.length,
      }
    },
  }),

  defineOp({
    name: 'groups.resolve_targets',
    description: 'Find named group/topic candidates in the Bot Space (owner DM only).',
    botKinds: ['user'],
    scope: 'owner_dm',
    mutating: false,
    privateOnly: true,
    ownerOnly: true,
    skipDefaultAccess: true,
    input: DiscoveryResolveInput,
    async handler({ services, sender, args, signal }) {
      await verifyOwnerDiscovery(services, sender, signal)
      const kind = args.kind ?? 'all'
      const limit = args.limit ?? 10
      const q = new URLSearchParams({ name: args.name, kind, limit: String(limit) })
      const raw = await discoveryGet(services, `/v1/bot/resolve/targets?${q}`, signal)
      if (!isPlainObject(raw) || typeof raw['truncated'] !== 'boolean' || !Array.isArray(raw['candidates'])) {
        fail('invalid_discovery_response')
      }
      const candidates = raw['candidates'].filter((c): c is Record<string, unknown> => {
        if (!isPlainObject(c)) return false
        const g = c['group_no']
        const ct = c['channel_type']
        const cid = c['channel_id']
        if (typeof g !== 'string' || typeof cid !== 'string') return false
        if (ct === 2) return services.config.channelPolicy === 'joined' || services.config.groups.has(cid)
        if (ct === 5) return services.config.channelPolicy === 'joined' || services.config.threads.has(cid)
        return false
      }).slice(0, limit)
      return { candidates }
    },
  }),

  defineOp({
    name: 'groups.threads.list',
    description: 'List one page of topic metadata for a parent group (owner DM only).',
    botKinds: ['user'],
    scope: 'owner_dm',
    mutating: false,
    privateOnly: true,
    ownerOnly: true,
    skipDefaultAccess: true,
    input: DiscoveryGroupMembersInput,
    async handler({ services, sender, args, signal }) {
      services.resolveScope({ channel_type: 2, channel_id: args.group_no })
      await verifyOwnerDiscovery(services, sender, signal)
      const page = args.page ?? 1
      const size = args.limit ?? 10
      const q = new URLSearchParams({ page_index: String(page), page_size: String(size) })
      const raw = await discoveryGet(services, `/v1/bot/groups/${args.group_no}/threads?${q}`, signal, UNAVAILABLE_GROUP_ERRORS)
      if (!isPlainObject(raw) || typeof raw['count'] !== 'number' || !Number.isSafeInteger(raw['count']) || raw['count'] < 0) {
        fail('invalid_discovery_response')
      }
      const rows = list(raw['list'], size).map((row) =>
        services.parseThread(row, { group: args.group_no, route: { channel_id: args.group_no, channel_type: 2 }, root: `/v1/bot/groups/${args.group_no}` }),
      ).filter(row => services.config.channelPolicy === 'joined' || services.config.threads.has(row.channel_id))
      return { threads: rows, page, more: page * size < raw['count'] && page < 1000 }
    },
  }),
]
