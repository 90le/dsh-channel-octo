import { ruleScope } from './rules.js'

export function decimalId(value) {
  const s = typeof value === 'string' ? value : Number.isSafeInteger(value) ? String(value) : ''
  return /^[1-9]\d{0,18}$/.test(s) && BigInt(s) <= 9223372036854775807n ? s : undefined
}

export function channelSequence(value) {
  return Number.isInteger(value) && value > 0 && value <= 0xffffffff ? value : undefined
}

export function permitsRoute(config, sender, channelType, channelId) {
  if (typeof sender !== 'string' || !/^[A-Za-z0-9_.:@-]{1,128}$/.test(sender) || sender === config.botUid
    || (config.senderPolicy !== 'octo' && !config.allowed.has(sender))) return false
  if (channelType === 1) return channelId === sender
  if (config.botKind === 'app') return false
  if (config.channelPolicy === 'joined') return !!ruleScope(channelType, channelId)
  if (channelType === 2) return config.groups?.has(channelId) === true
  if (channelType === 5) return config.threads?.has(channelId) === true
  return false
}
