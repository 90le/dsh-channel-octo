import { boundedText, fail } from './shared.js'

export async function handleVoiceOperation(ctx, scope, sender, operation, args, signal) {
  const { call, principal, access: checkAccess, requireOwnerDM } = ctx
  if (await principal(sender, signal) !== 'human') fail('requester_not_allowed')
  requireOwnerDM(scope, sender)
  // This official endpoint deliberately selects the bot's primary active
  // Space. It has no channel/Space override; report its true scope explicitly.
  const voiceScope = 'bot_owner_primary_space'
  if (operation === 'voice.context.read') {
    const raw = await call('/v1/bot/voice/context', undefined, signal)
    if (raw?.status !== 200 || typeof raw.has_context !== 'boolean' || typeof raw.context !== 'string'
      || raw.context.length > 20000 || Array.from(raw.context).length > 10000) fail('invalid_voice_response')
    requireOwnerDM(scope, sender)
    return { scope: voiceScope, has_context: raw.has_context, context: raw.context, updated_at: boundedText(raw.updated_at, 100) }
  }
  const update = operation === 'voice.context.update'
  await checkAccess(scope, sender, true, signal)
  requireOwnerDM(scope, sender)
  const raw = await call('/v1/bot/voice/context', update ? { context: args.context.trim() } : undefined, signal, update ? 'PUT' : 'DELETE')
  if (raw?.status !== 200) fail('mutation_unconfirmed')
  return { ok: true, scope: voiceScope }
}
