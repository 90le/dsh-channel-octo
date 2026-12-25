/**
 * Display card, richtext (type 14), and Registry card (template-ref/v1) operations.
 * Available to both User Bot and App Bot (App Bot DM-only).
 */
import { DecimalIdSchema, s } from '../../../contracts/index.ts'
import { isPlainObject } from '../../octo/index.ts'
import {
  discoverRegistryCards,
  editRegistryCard,
  normalizeDisplayCard,
  normalizeRichtextBlocks,
  renderDisplayCard,
  sendRegistryCard,
} from '../cards-codec.ts'
import { defineOp, type ErasedOpDefinition } from '../registry.ts'
import { displayWork, fail, id, isAdmin, type ChannelServices, type OpDefinition, type OpScope } from '../types.ts'
import { ensureActiveSendTopic, readChannelMessage, readRawChannelMessage } from './messages.ts'

const TemplateRefSchema = s.object({
  id: s.string({ min: 1, max: 128 }),
  version: s.string({ min: 1, max: 64 }),
})

async function authorizeRegistry(
  services: ChannelServices,
  scope: OpScope,
  sender: string,
  operation: string,
  mutating: boolean,
  runtime: Parameters<OpDefinition['handler']>[0]['runtime'],
  active: AbortSignal,
): Promise<boolean> {
  if (services.isRevoked() || active.aborted || !(await runtime?.authorizeRegistry?.(active))) return false
  const access = await services.access(scope, sender, mutating, active, true)
  if (scope.thread) await ensureActiveSendTopic(services, scope, sender, active)
  if (scope.group && operation === 'cards.registry.edit' && !isAdmin(access.actor)) return false
  return !services.isRevoked() && !active.aborted && runtime?.registryActive?.() === true
}

export const cardOps: readonly ErasedOpDefinition[] = [
  defineOp({
    name: 'cards.registry.list',
    description: 'Discover advertised Octo Registry card templates for this Bot.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: false,
    requiresHostTools: true,
    skipDefaultAccess: true,
    input: s.object({}),
    handler({ services, scope, sender, signal, runtime }) {
      const boundCall = (path: string, body: unknown, active: AbortSignal) =>
        services.call(path, body, active, undefined, path === '/v1/bot/sendMessage')
      return discoverRegistryCards({
        call: boundCall,
        authorize: (active) => authorizeRegistry(services, scope, sender, 'cards.registry.list', false, runtime, active),
        signal,
      })
    },
  }),

  defineOp({
    name: 'cards.registry.send',
    description: 'Send an advertised Registry display card in this conversation.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: true,
    requiresHostTools: true,
    skipDefaultAccess: true,
    input: s.object({
      template_ref: TemplateRefSchema,
      state: s.string({ min: 1, max: 128 }),
      data: s.unknown(),
    }),
    handler({ services, scope, sender, args, signal, runtime }) {
      const boundCall = (path: string, body: unknown, active: AbortSignal) =>
        services.call(path, body, active, undefined, path === '/v1/bot/sendMessage')
      return sendRegistryCard({
        call: boundCall,
        authorize: (active) => authorizeRegistry(services, scope, sender, 'cards.registry.send', true, runtime, active),
        route: scope.route,
        args,
        signal,
      })
    },
  }),

  defineOp({
    name: 'cards.registry.edit',
    description: 'Update an existing Bot-authored Registry card in this conversation.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: true,
    requiresHostTools: true,
    skipDefaultAccess: true,
    input: s.object({
      template_ref: TemplateRefSchema,
      state: s.string({ min: 1, max: 128 }),
      data: s.unknown(),
      message_id: DecimalIdSchema,
      expected_card_seq: s.optional(s.integer({ min: 0 })),
    }),
    handler({ services, scope, sender, args, signal, runtime }) {
      const boundCall = (path: string, body: unknown, active: AbortSignal) =>
        services.call(path, body, active, undefined, path === '/v1/bot/sendMessage')
      return editRegistryCard({
        call: boundCall,
        authorize: (active) => authorizeRegistry(services, scope, sender, 'cards.registry.edit', true, runtime, active),
        route: scope.route,
        botUid: services.config.botUid,
        args,
        signal,
        readSource: (messageId, active) => readRawChannelMessage(services, scope, sender, messageId, active),
      })
    },
  }),

  defineOp({
    name: 'messages.send_richtext',
    description: 'Send one native rich-text message with ordered text and HTTPS images.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: true,
    requiresHostTools: true,
    input: s.object({
      blocks: s.array(s.unknown(), { min: 1, max: 20 }),
      confirm_send: s.literal(true),
    }),
    async handler({ services, scope, sender, args, signal, runtime }) {
      const content = displayWork(() => normalizeRichtextBlocks(args.blocks))
      if (content.some((b) => b['type'] === 'image') && !services.config.allowFiles) fail('files_disabled')
      if (
        typeof runtime?.richtextActive !== 'function'
        || typeof runtime.authorizeRichtext !== 'function'
        || runtime.richtextActive() !== true
      ) {
        fail('requester_not_allowed')
      }
      const active = AbortSignal.any([signal, AbortSignal.timeout(15_000)])
      if (scope.thread) await ensureActiveSendTopic(services, scope, sender, active)
      if ((await runtime.authorizeRichtext(active)) !== true || runtime.richtextActive() !== true || active.aborted || services.isRevoked()) {
        fail('requester_not_allowed')
      }
      const raw = await services.mutation('/v1/bot/sendMessage', { ...scope.route, payload: { type: 14, content } }, active)
      const msgId = isPlainObject(raw) ? id(raw['message_id']) : undefined
      if (!msgId) fail('mutation_unconfirmed')
      return {
        ok: true,
        message_id: msgId,
        format: 'richtext',
        requiresFinalSummary: true,
        ...(isPlainObject(raw) && raw['authority_changed'] === true ? { authority_changed: true } : {}),
      }
    },
  }),

  defineOp({
    name: 'messages.edit_richtext',
    description: 'Replace an existing bot-authored type-14 richtext message.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: true,
    input: s.object({
      message_id: DecimalIdSchema,
      blocks: s.array(s.unknown(), { min: 1, max: 20 }),
    }),
    async handler({ services, scope, sender, args, access, signal }) {
      services.requireAdmin(scope, access)
      const prepared = displayWork(() => normalizeRichtextBlocks(args.blocks))
      const source = await readChannelMessage(services, scope, sender, args.message_id, signal, false, 14)
      if (source.from_uid !== services.config.botUid) fail('bot_message_required')
      const fresh = await services.access(scope, sender, true, signal, true)
      if (scope.group && !isAdmin(fresh.actor)) fail('mutation_permission_changed')
      const raw = await services.call('/v1/bot/message/edit', {
        ...scope.route,
        message_id: args.message_id,
        content_edit: JSON.stringify({ type: 14, content: prepared }),
      }, signal)
      if (!isPlainObject(raw) || raw['status'] !== 200) fail('mutation_unconfirmed')
      return { ok: true, message_id: args.message_id, format: 'richtext' }
    },
  }),

  defineOp({
    name: 'messages.edit_display_card',
    description: 'Replace an existing bot-authored octo/v1 display card.',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: true,
    input: s.object({
      message_id: DecimalIdSchema,
      title: s.optional(s.string({ min: 1, max: 160 })),
      blocks: s.array(s.unknown(), { min: 1, max: 20 }),
    }),
    async handler({ services, scope, sender, args, access, signal }) {
      services.requireAdmin(scope, access)
      const prepared = displayWork(() => normalizeDisplayCard({
        ...(args.title !== undefined ? { title: args.title } : {}),
        blocks: args.blocks,
      }))
      const source = await readChannelMessage(services, scope, sender, args.message_id, signal, false, 17)
      if (source.from_uid !== services.config.botUid) fail('bot_message_required')
      const profile = await services.call('/v1/bot/card/profile', undefined, signal)
      const rendered = displayWork(() => renderDisplayCard(prepared, profile))
      const fresh = await services.access(scope, sender, true, signal, true)
      if (scope.group && !isAdmin(fresh.actor)) fail('mutation_permission_changed')
      const raw = await services.call('/v1/bot/message/edit', {
        ...scope.route,
        message_id: args.message_id,
        content_edit: JSON.stringify({ type: 17, ...rendered.frame }),
      }, signal)
      if (!isPlainObject(raw) || raw['status'] !== 200) fail('mutation_unconfirmed')
      return {
        ok: true,
        message_id: args.message_id,
        format: 'display_card',
        fallbackBlocks: [...rendered.fallbacks],
        requiresFinalSummary: true,
      }
    },
  }),

  defineOp({
    name: 'messages.clear_card_revisions',
    description: 'Erase prior revisions of a bot display card (owner only).',
    botKinds: ['user', 'app'],
    scope: 'any',
    mutating: true,
    ownerOnly: true,
    input: s.object({
      message_id: DecimalIdSchema,
      confirm_clear: s.literal(true),
    }),
    async handler({ services, scope, sender, args, access, signal }) {
      services.requireAdmin(scope, access)
      const source = await readChannelMessage(services, scope, sender, args.message_id, signal, false, 17)
      if (source.from_uid !== services.config.botUid) fail('bot_message_required')
      const fresh = await services.access(scope, sender, true, signal, true)
      if (scope.group && !isAdmin(fresh.actor)) fail('mutation_permission_changed')
      services.requireOwner(sender)
      const raw = await services.mutation('/v1/bot/message/card/revisions/clear', {
        ...scope.route,
        message_id: args.message_id,
      }, signal)
      if (!isPlainObject(raw) || typeof raw['cleared'] !== 'number' || !Number.isSafeInteger(raw['cleared']) || raw['cleared'] < 0) {
        fail('mutation_unconfirmed')
      }
      return {
        ok: true,
        message_id: args.message_id,
        cleared: raw['cleared'],
        current_card_retained: true,
        audit_tombstone: true,
      }
    },
  }),
]
