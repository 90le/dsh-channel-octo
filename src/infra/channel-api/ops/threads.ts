/**
 * Thread (topic) operations — User Bot only.
 */
import { s, ThreadShortIdSchema } from '../../../contracts/index.ts'
import { isPlainObject, validUid } from '../../octo/index.ts'
import { defineOp, type ErasedOpDefinition } from '../registry.ts'
import { boundedText, fail, isAdmin, list, MAX_MEMBERS, MAX_ROWS, type OpDefinition } from '../types.ts'

const ThreadListInput = s.object({
  page: s.optional(s.integer({ min: 1, max: 10_000 })),
  limit: s.optional(s.integer({ min: 1, max: MAX_ROWS })),
})
const ThreadCreateInput = s.object({
  name: s.string({ min: 1, max: 100, trim: true }),
})
const ThreadRefInput = s.object({
  short_id: s.optional(ThreadShortIdSchema),
})
const ThreadMembersInput = s.object({
  short_id: s.optional(ThreadShortIdSchema),
  limit: s.optional(s.integer({ min: 1, max: MAX_ROWS })),
})
const ThreadRulesEditInput = s.object({
  short_id: s.optional(ThreadShortIdSchema),
  content: s.string({ min: 1, max: 10_240 }),
})
const ThreadRenameInput = s.object({
  short_id: s.optional(ThreadShortIdSchema),
  name: s.string({ min: 1, max: 100 }),
})

export const threadOps: readonly ErasedOpDefinition[] = [
  defineOp({
    name: 'threads.list',
    description: 'List one bounded page of threads in the current parent group.',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: false,
    input: ThreadListInput,
    async handler({ services, scope, args, signal }) {
      return services.listThreads(scope, args.page ?? 1, args.limit ?? 20, signal)
    },
  }),

  defineOp({
    name: 'threads.create',
    description: 'Create a bot-owned thread in the current parent group (admin required).',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: true,
    input: ThreadCreateInput,
    async handler({ services, scope, args, access, signal }) {
      services.requireAdmin(scope, access)
      if (!scope.group || !/^[a-fA-F0-9]{32}$/.test(scope.group)) fail('invalid_thread_scope')
      const result = services.parseThread(await services.call(`${scope.root}/threads`, { name: args.name }, signal), scope)
      if (result.creator_uid !== services.config.botUid) fail('mutation_unconfirmed')
      return result
    },
  }),

  defineOp({
    name: 'thread.read',
    description: 'Read a thread in this group.',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: false,
    input: ThreadRefInput,
    async handler({ services, scope, args, signal }) {
      const info = services.threadPath(scope, args)
      return services.parseThread(await services.call(info.path, undefined, signal), scope, info.selected)
    },
  }),

  defineOp({
    name: 'thread.members',
    description: 'List current thread participants.',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: false,
    input: ThreadMembersInput,
    async handler({ services, scope, args, signal }) {
      const info = services.threadPath(scope, args)
      services.parseThread(await services.call(info.path, undefined, signal), scope, info.selected)
      const rows = list(await services.call(`${info.path}/members`, undefined, signal), MAX_MEMBERS).map((row) => {
        if (!isPlainObject(row) || !validUid(row['uid']) || ![0, 1].includes(row['role'] as number)) {
          fail('invalid_member_response')
        }
        return { uid: row['uid'], name: boundedText(row['name'], 100) || row['uid'], role: row['role'] }
      })
      const limit = args.limit ?? MAX_ROWS
      return { members: rows.slice(0, limit), total: rows.length, truncated: rows.length > limit }
    },
  }),

  defineOp({
    name: 'thread.rules.read',
    description: 'Read the selected/current thread rules.',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: false,
    input: ThreadRefInput,
    async handler({ services, scope, args, signal }) {
      const info = services.threadPath(scope, args)
      services.parseThread(await services.call(info.path, undefined, signal), scope, info.selected)
      return services.readRulesDoc(info.path, signal)
    },
  }),

  defineOp({
    name: 'thread.rules.edit',
    description: 'Replace topic rules with nonblank Markdown (admin required).',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: true,
    input: ThreadRulesEditInput,
    async handler({ services, scope, sender, args, access, signal }) {
      if (!/\P{White_Space}/u.test(args.content)) fail('thread_rules_clear_unsupported')
      if (Buffer.byteLength(args.content, 'utf8') > 10_240) fail('invalid_arguments')
      services.requireAdmin(scope, access)
      const info = services.threadPath(scope, args)
      services.parseThread(await services.call(info.path, undefined, signal), scope, info.selected)
      const fresh = await services.access(scope, sender, true, signal, true)
      if (!isAdmin(fresh.actor)) fail('mutation_permission_changed')
      return services.editRulesDoc(info.path, args.content, signal, { group: scope.group!, thread: info.selected })
    },
  }),

  defineOp({
    name: 'thread.rename',
    description: 'Rename a thread (unsupported on reviewed bot endpoint).',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: true,
    available: false,
    unavailableReason: 'unsupported_bot_endpoint',
    input: ThreadRenameInput,
    async handler() {
      fail('unsupported_bot_endpoint')
    },
  }),

  defineOp({
    name: 'thread.join',
    description: 'Join the selected/current thread as the bot.',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: true,
    input: ThreadRefInput,
    async handler({ services, scope, sender, args, signal }) {
      const info = services.threadPath(scope, args)
      const detail = services.parseThread(await services.call(info.path, undefined, signal), scope, info.selected)
      if (detail.status !== 1) fail('thread_not_active')
      await services.access(scope, sender, true, signal, true)
      const raw = await services.call(`${info.path}/join`, {}, signal)
      if (!isPlainObject(raw) || raw['status'] !== 200) fail('mutation_unconfirmed')
      return { ok: true, short_id: info.selected, actor_uid: services.config.botUid }
    },
  }),

  defineOp({
    name: 'thread.leave',
    description: 'Leave the selected/current thread as the bot.',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: true,
    input: ThreadRefInput,
    async handler({ services, scope, sender, args, signal }) {
      const info = services.threadPath(scope, args)
      const detail = services.parseThread(await services.call(info.path, undefined, signal), scope, info.selected)
      if (detail.creator_uid === services.config.botUid) fail('thread_creator_cannot_leave')
      await services.access(scope, sender, true, signal, true)
      const raw = await services.call(`${info.path}/leave`, {}, signal)
      if (!isPlainObject(raw) || raw['status'] !== 200) fail('mutation_unconfirmed')
      return { ok: true, short_id: info.selected, actor_uid: services.config.botUid }
    },
  }),

  defineOp({
    name: 'thread.archive',
    description: 'Archive a thread (group admin required).',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: true,
    input: ThreadRefInput,
    async handler({ services, scope, sender, args, access, signal }) {
      services.requireAdmin(scope, access)
      const info = services.threadPath(scope, args)
      const detail = services.parseThread(await services.call(info.path, undefined, signal), scope, info.selected)
      if (detail.creator_uid !== services.config.botUid && !isAdmin(access.bot)) fail('bot_permission_required')
      const fresh = await services.access(scope, sender, true, signal, true)
      if (!isAdmin(fresh.actor)) fail('mutation_permission_changed')
      if (detail.creator_uid !== services.config.botUid && !isAdmin(fresh.bot)) fail('mutation_permission_changed')
      const raw = await services.call(`${info.path}/archive`, {}, signal)
      if (!isPlainObject(raw) || raw['status'] !== 200) fail('mutation_unconfirmed')
      return { ok: true, short_id: info.selected, actor_uid: services.config.botUid }
    },
  }),

  defineOp({
    name: 'thread.delete',
    description: 'Delete a thread (group admin required).',
    botKinds: ['user'],
    scope: 'group_or_thread',
    mutating: true,
    input: ThreadRefInput,
    async handler({ services, scope, sender, args, access, signal }) {
      services.requireAdmin(scope, access)
      const info = services.threadPath(scope, args)
      const detail = services.parseThread(await services.call(info.path, undefined, signal), scope, info.selected)
      if (detail.creator_uid !== services.config.botUid && !isAdmin(access.bot)) fail('bot_permission_required')
      const fresh = await services.access(scope, sender, true, signal, true)
      if (!isAdmin(fresh.actor)) fail('mutation_permission_changed')
      if (detail.creator_uid !== services.config.botUid && !isAdmin(fresh.bot)) fail('mutation_permission_changed')
      const raw = await services.call(info.path, undefined, signal, 'DELETE')
      if (!isPlainObject(raw) || raw['status'] !== 200) fail('mutation_unconfirmed')
      return { ok: true, short_id: info.selected, actor_uid: services.config.botUid }
    },
  }),
]
