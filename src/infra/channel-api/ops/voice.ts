/**
 * Voice correction context operations (owner DM only, User Bot only).
 */
import { s } from '../../../contracts/index.ts'
import { isPlainObject } from '../../octo/index.ts'
import { defineOp, type ErasedOpDefinition } from '../registry.ts'
import { boundedText, fail, type OpDefinition } from '../types.ts'

const VOICE_SCOPE = 'bot_owner_primary_space'

export const voiceOps: readonly ErasedOpDefinition[] = [
  defineOp({
    name: 'voice.context.read',
    description: 'Owner DM only: read personal voice-correction context.',
    botKinds: ['user'],
    scope: 'owner_dm',
    mutating: false,
    privateOnly: true,
    ownerOnly: true,
    input: s.object({}),
    async handler({ services, scope, sender, signal }) {
      if ((await services.principal(sender, signal)) !== 'human') fail('requester_not_allowed')
      services.requireOwnerDM(scope, sender)
      const raw = await services.call('/v1/bot/voice/context', undefined, signal)
      if (
        !isPlainObject(raw)
        || raw['status'] !== 200
        || typeof raw['has_context'] !== 'boolean'
        || typeof raw['context'] !== 'string'
        || raw['context'].length > 20_000
        || Array.from(raw['context']).length > 10_000
      ) {
        fail('invalid_voice_response')
      }
      return {
        scope: VOICE_SCOPE,
        has_context: raw['has_context'],
        context: raw['context'],
        updated_at: boundedText(raw['updated_at'], 100),
      }
    },
  }),

  defineOp({
    name: 'voice.context.update',
    description: 'Owner DM only: replace personal voice-correction context.',
    botKinds: ['user'],
    scope: 'owner_dm',
    mutating: true,
    privateOnly: true,
    ownerOnly: true,
    input: s.object({
      context: s.string({ min: 1, max: 10_000, trim: true }),
    }),
    async handler({ services, scope, sender, args, signal }) {
      if ((await services.principal(sender, signal)) !== 'human') fail('requester_not_allowed')
      services.requireOwnerDM(scope, sender)
      const raw = await services.call('/v1/bot/voice/context', { context: args.context }, signal, 'PUT')
      if (!isPlainObject(raw) || raw['status'] !== 200) fail('mutation_unconfirmed')
      return { ok: true, scope: VOICE_SCOPE }
    },
  }),

  defineOp({
    name: 'voice.context.delete',
    description: 'Owner DM only: delete personal voice-correction context.',
    botKinds: ['user'],
    scope: 'owner_dm',
    mutating: true,
    privateOnly: true,
    ownerOnly: true,
    input: s.object({}),
    async handler({ services, scope, sender, signal }) {
      if ((await services.principal(sender, signal)) !== 'human') fail('requester_not_allowed')
      services.requireOwnerDM(scope, sender)
      const raw = await services.call('/v1/bot/voice/context', undefined, signal, 'DELETE')
      if (!isPlainObject(raw) || raw['status'] !== 200) fail('mutation_unconfirmed')
      return { ok: true, scope: VOICE_SCOPE }
    },
  }),
]
