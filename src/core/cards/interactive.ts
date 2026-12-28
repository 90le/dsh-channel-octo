/**
 * Pure Octo interactive card codec (octo/v2 and legacy interaction-v1), profile validator,
 * post-submission receipt card builder (`octo/v1`), and strict `card_action`
 * callback parser/resolver. Zero network/FS I/O imports.
 */
import { randomBytes } from 'node:crypto'
import { UidSchema, type BotKind, type ChannelType } from '../../contracts/index.ts'
import { decimalId, ruleScope } from '../primitives.ts'
import {
  buildAdaptiveCard,
  CARD_VERSION_1_5,
  container,
  escapeCardMarkdown,
  isPlainRecord,
  textBlock,
  utf8ByteLength,
  type CardFrame,
} from './ast.ts'

export const INTERACTIVE_PROFILE = 'octo/interaction-v1'
export const INTERACTIVE_PROFILE_V2 = 'octo/v2'
export const DISPLAY_PROFILE = 'octo/v1'
export const CARD_NONCE_KEY = 'dsh_card_nonce'
export const INTERACTIVE_CARD_TTL_MS = 15 * 60_000
export const MAX_INTERACTIVE_PAYLOAD_BYTES = 12 * 1024

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
const NONCE_RE = /^[a-f0-9]{32}$/
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype'])

export interface InteractiveChoiceOption {
  readonly title: string
  readonly value: string
}

export interface InteractiveInputSpec {
  readonly id: string
  readonly kind: 'text' | 'choice'
  readonly label: string
  readonly placeholder?: string
  readonly required?: boolean
  readonly multi?: boolean
  readonly options?: readonly InteractiveChoiceOption[]
}

export interface InteractiveActionSpec {
  readonly id: string
  readonly label: string
}

export interface InteractiveCardForm {
  readonly title: string
  readonly text?: string
  readonly actions: readonly InteractiveActionSpec[]
  readonly choice?: {
    readonly id: string
    readonly label: string
    readonly options: readonly InteractiveChoiceOption[]
    readonly required?: boolean
    readonly multi?: boolean
  }
  readonly inputs?: readonly InteractiveInputSpec[]
}

export interface InteractiveCardPayload {
  readonly type: 17
  readonly profile: typeof INTERACTIVE_PROFILE_V2 | typeof INTERACTIVE_PROFILE | typeof DISPLAY_PROFILE
  readonly card_version: typeof CARD_VERSION_1_5
  readonly plain: string
  readonly card: {
    readonly type: 'AdaptiveCard'
    readonly version: typeof CARD_VERSION_1_5
    readonly body: readonly Record<string, unknown>[]
    readonly actions?: readonly Record<string, unknown>[]
  }
}

export interface InteractiveCardBinding {
  readonly accountScope: string
  readonly spaceId: string | null
  readonly messageId: string
  readonly route: { readonly channel_id: string; readonly channel_type: ChannelType }
  readonly operatorUid: string
  readonly cardNonce: string
  readonly actionIds: readonly string[]
  readonly choice: { readonly id: string; readonly values: readonly string[]; readonly multi?: boolean; readonly required?: boolean } | null
  readonly inputSpecs?: readonly InteractiveInputSpec[]
  readonly inputLimits?: { readonly max_input_text_bytes: number; readonly max_inputs_bytes: number }
  readonly expiresAt: number
  readonly questionKey?: string
  readonly questionTitle?: string
  readonly questionSummary?: string
}

export interface ParsedCardAction {
  readonly eventId: string
  readonly messageId: string
  readonly channelId: string
  readonly channelType: ChannelType
  readonly actionId: string
  readonly operatorUid: string
  readonly spaceId?: string
  readonly actedAt?: number
  readonly inputs: Record<string, string>
  readonly cardNonce?: string
}

export interface ResolvedCardAction {
  readonly cardKey: string
  readonly eventId: string
  readonly messageId: string
  readonly operatorUid: string
  readonly actionId: string
  readonly route: { readonly channel_id: string; readonly channel_type: ChannelType }
  readonly selection?: string
  readonly values?: Record<string, unknown>
  readonly invalidInputs?: boolean
}

export class InteractiveCardError extends Error {
  readonly code: string
  readonly cardNotSent?: boolean
  constructor(code: string, cardNotSent = true) {
    super(code)
    this.name = 'InteractiveCardError'
    this.code = code
    this.cardNotSent = cardNotSent
  }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value) && !FORBIDDEN_IDS.has(value)
}

function validUid(value: unknown): value is string {
  return typeof value === 'string' && UidSchema.safeParse(value).ok
}

function validAddress(type: unknown, value: unknown): type is ChannelType {
  if (type === 1) return validUid(value) && !value.includes('@')
  if (type === 2 || type === 5) return ruleScope(type, value) !== undefined
  return false
}

function cleanText(value: unknown, maxBytes: number): string {
  if (typeof value !== 'string' || !value.trim() || CONTROL_RE.test(value)) {
    throw new InteractiveCardError('invalid_card_form')
  }
  const trimmed = value.trim()
  if (utf8ByteLength(trimmed) > maxBytes) {
    throw new InteractiveCardError('invalid_card_form')
  }
  return trimmed
}

function buildChoiceNode(
  spec: {
    readonly id: string
    readonly label: string
    readonly options: readonly InteractiveChoiceOption[]
    readonly required?: boolean
    readonly multi?: boolean
  },
  taken: Set<string>,
): Record<string, unknown> {
  if (!validId(spec.id) || taken.has(spec.id)) throw new InteractiveCardError('invalid_card_form')
  if (!Array.isArray(spec.options) || spec.options.length < 2 || spec.options.length > 12) {
    throw new InteractiveCardError('invalid_card_form')
  }
  taken.add(spec.id)
  const seen = new Set<string>()
  const choices = spec.options.map((opt) => {
    if (!opt || !validId(opt.value) || seen.has(opt.value)) {
      throw new InteractiveCardError('invalid_card_form')
    }
    seen.add(opt.value)
    return { title: cleanText(opt.title, 100), value: opt.value }
  })
  return {
    type: 'Input.ChoiceSet',
    id: spec.id,
    label: escapeCardMarkdown(cleanText(spec.label, 100)),
    style: 'expanded',
    isMultiSelect: spec.multi === true,
    isRequired: spec.required !== false,
    choices,
  }
}

export function createInteractiveCard(
  form: InteractiveCardForm,
  opts: { readonly nonce?: string; readonly maxInputTextBytes?: number; readonly serverProfile?: unknown } = {},
): { readonly payload: InteractiveCardPayload; readonly nonce?: string } {
  const title = cleanText(form.title, 160)
  const description = form.text === undefined ? undefined : cleanText(form.text, 2048)
  const actions = form.actions ?? []
  if (!Array.isArray(actions) || actions.length > 6) {
    throw new InteractiveCardError('invalid_card_form')
  }
  const taken = new Set<string>()
  const nonce = actions.length > 0 ? (opts.nonce ?? randomBytes(16).toString('hex')) : undefined
  if (nonce !== undefined && !NONCE_RE.test(nonce)) {
    throw new InteractiveCardError('invalid_card_form')
  }

  const buttons = actions.map((act) => {
    if (!act || !validId(act.id) || taken.has(act.id)) {
      throw new InteractiveCardError('invalid_card_form')
    }
    taken.add(act.id)
    return {
      type: 'Action.Submit',
      id: act.id,
      title: cleanText(act.label, 100),
      ...(nonce ? { data: { [CARD_NONCE_KEY]: nonce } } : {}),
    }
  })

  const body: Record<string, unknown>[] = [
    { type: 'TextBlock', text: escapeCardMarkdown(title), weight: 'Bolder', wrap: true },
  ]
  if (description) {
    body.push({ type: 'TextBlock', text: escapeCardMarkdown(description), wrap: true })
  }

  const maxLen = Math.min(Math.floor((opts.maxInputTextBytes ?? 4000) / 4), 1000)
  if (form.inputs !== undefined) {
    if (form.choice !== undefined || buttons.length === 0 || !Array.isArray(form.inputs) || form.inputs.length === 0 || form.inputs.length > 8) {
      throw new InteractiveCardError('invalid_card_form')
    }
    for (const input of form.inputs) {
      if (input.kind === 'choice') {
        if (!input.options) throw new InteractiveCardError('invalid_card_form')
        body.push(buildChoiceNode({
          id: input.id,
          label: input.label,
          options: input.options,
          required: input.required === true,
          multi: input.multi === true,
        }, taken))
      } else if (input.kind === 'text') {
        if (!validId(input.id) || taken.has(input.id)) throw new InteractiveCardError('invalid_card_form')
        taken.add(input.id)
        const placeholder = input.placeholder?.trim() ? cleanText(input.placeholder, 120) : undefined
        body.push({
          type: 'Input.Text',
          id: input.id,
          label: escapeCardMarkdown(cleanText(input.label, 100)),
          isMultiline: true,
          isRequired: input.required === true,
          maxLength: Math.max(1, maxLen),
          ...(placeholder ? { placeholder } : {}),
        })
      } else {
        throw new InteractiveCardError('invalid_card_form')
      }
    }
  }

  if (form.choice !== undefined) {
    if (buttons.length === 0) throw new InteractiveCardError('invalid_card_form')
    body.push(buildChoiceNode({
      id: form.choice.id,
      label: form.choice.label,
      options: form.choice.options,
      required: form.choice.required !== false,
      multi: form.choice.multi === true,
    }, taken))
  }

  // Submit is a profile capability, not a local action listed in actions[].
  // Do not silently translate a frame after it has been validated or sent.
  const profiles = isPlainRecord(opts.serverProfile) ? opts.serverProfile['profiles'] : undefined
  const interactive = Array.isArray(profiles) && profiles.includes(INTERACTIVE_PROFILE_V2)
    ? INTERACTIVE_PROFILE_V2 : INTERACTIVE_PROFILE
  const payload: InteractiveCardPayload = {
    type: 17,
    profile: buttons.length > 0 ? interactive : DISPLAY_PROFILE,
    card_version: CARD_VERSION_1_5,
    plain: description ? `${title}\n${description}` : title,
    card: {
      type: 'AdaptiveCard',
      version: CARD_VERSION_1_5,
      body,
      ...(buttons.length > 0 ? { actions: buttons } : {}),
    },
  }
  if (utf8ByteLength(JSON.stringify(payload)) > MAX_INTERACTIVE_PAYLOAD_BYTES) {
    throw new InteractiveCardError('invalid_card_form')
  }
  return { payload, ...(nonce ? { nonce } : {}) }
}

export function supportsInteractiveProfile(
  profile: unknown,
  payload: Pick<InteractiveCardPayload, 'profile' | 'card'>,
): boolean {
  if (!isPlainRecord(profile)) return false
  const policy = isPlainRecord(profile['config']) ? profile['config'] : undefined
  const limits = profile['limits'] === undefined ? undefined : (isPlainRecord(profile['limits']) ? profile['limits'] : null)
  if (limits === null) return false
  if (
    (profile['enabled'] !== true && profile['enabled'] !== 1)
    || profile['available'] === false
    || profile['card_version'] !== CARD_VERSION_1_5
    || !Array.isArray(profile['profiles'])
    || !profile['profiles'].includes(payload.profile)
    || policy?.['card_enabled'] !== true
    || policy['display_enabled'] !== true
    || (payload.profile !== DISPLAY_PROFILE && policy['interaction_enabled'] !== true)
    || (payload.profile === DISPLAY_PROFILE && Boolean(payload.card.actions?.length))
  ) {
    return false
  }
  if (profile['elements'] !== undefined && (!Array.isArray(profile['elements']) || !profile['elements'].includes('TextBlock'))) {
    return false
  }
  const inputNodes = payload.card.body.filter(
    (node) => typeof node['type'] === 'string' && node['type'].startsWith('Input.'),
  )
  if (inputNodes.length > 0) {
    const supportedInputs = Array.isArray(profile['inputs']) ? profile['inputs'] : []
    if (inputNodes.some((node) => !supportedInputs.includes(node['type']))) {
      return false
    }
  }
  const fits = (key: string, count: number): boolean => {
    const limit = limits?.[key]
    return limit === undefined || (typeof limit === 'number' && Number.isSafeInteger(limit) && count <= limit)
  }
  return (
    fits('max_inputs_bytes', utf8ByteLength(JSON.stringify(inputNodes)))
    && fits('max_nodes', payload.card.body.length + (payload.card.actions?.length ?? 0))
    && fits('max_depth', 1)
    && fits('max_payload_bytes', utf8ByteLength(JSON.stringify({ type: 17, ...payload })))
  )
}

export function buildReceiptCardFrame(
  title: string,
  summary: string,
  tone: 'Good' | 'Warning' | 'Default' = 'Good',
): CardFrame {
  const safeTitle = title.trim() || '提问回执'
  const safeSummary = summary.trim() || '已处理。'
  return buildAdaptiveCard({
    version: CARD_VERSION_1_5,
    plain: `${safeTitle}\n${safeSummary}`,
    body: [
      container(
        [
          textBlock(safeTitle, { weight: 'Bolder', color: tone, spacing: 'None', escape: true }),
          textBlock(safeSummary, { isSubtle: true, size: 'Small', spacing: 'Small', escape: true }),
        ],
        { style: 'emphasis', bleed: true, spacing: 'None' },
      ),
    ],
  })
}

export function parseCardAction(rawEvent: unknown): ParsedCardAction | null {
  let event = rawEvent
  if (typeof event === 'string') {
    if (utf8ByteLength(event) > 64 * 1024) return null
    try {
      event = JSON.parse(event) as unknown
    } catch {
      return null
    }
  }
  if (!isPlainRecord(event) || event['event_type'] !== 'card_action' || event['message'] != null || !isPlainRecord(event['event_data'])) {
    return null
  }
  const source = event['event_data']
  const eventId = decimalId(event['event_id'])
  const messageId = decimalId(source['message_id'])
  const channelId = source['channel_id']
  const channelType = source['channel_type']
  const actionId = source['action_id']
  const operatorUid = source['operator_uid']
  const spaceId = source['space_id']
  const actedAt = source['acted_at']
  if (
    !eventId
    || !messageId
    || !validAddress(channelType, channelId)
    || !validId(actionId)
    || !validUid(operatorUid)
    || (channelType === 1 && channelId !== operatorUid)
    || (spaceId !== undefined && !validUid(spaceId))
    || (actedAt !== undefined && (typeof actedAt !== 'number' || !Number.isSafeInteger(actedAt) || actedAt <= 0))
  ) {
    return null
  }

  const inputs: Record<string, string> = {}
  if (source['inputs'] != null) {
    if (!isPlainRecord(source['inputs'])) return null
    let count = 0
    for (const key of Object.keys(source['inputs'])) {
      const value = source['inputs'][key]
      if (
        ++count > 32
        || !validId(key)
        || !(typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))
      ) {
        return null
      }
      const normalized = String(value)
      if (normalized.length > 4096 || utf8ByteLength(normalized) > 4096) return null
      inputs[key] = normalized
    }
    if (utf8ByteLength(JSON.stringify(inputs)) > 16 * 1024) return null
  }

  if (source['data'] !== undefined && !isPlainRecord(source['data'])) return null
  const rawNonce = isPlainRecord(source['data']) ? source['data'][CARD_NONCE_KEY] : undefined
  if (rawNonce !== undefined && (typeof rawNonce !== 'string' || !NONCE_RE.test(rawNonce))) return null

  return {
    eventId,
    messageId,
    channelId: channelId as string,
    channelType,
    actionId,
    operatorUid,
    ...(typeof spaceId === 'string' ? { spaceId } : {}),
    ...(typeof actedAt === 'number' ? { actedAt } : {}),
    inputs,
    ...(typeof rawNonce === 'string' ? { cardNonce: rawNonce } : {}),
  }
}

export function resolveCardAction(
  rawEvent: unknown,
  binding: InteractiveCardBinding | undefined,
  verifiedAccount: { readonly accountScope: string; readonly botKind: BotKind; readonly spaceId: string | null },
  now = Date.now(),
  opts: { readonly reportInvalidInputs?: boolean } = {},
): ResolvedCardAction | null {
  const action = parseCardAction(rawEvent)
  if (!action || !binding) return null
  const matchingSpace = verifiedAccount.botKind === 'app'
    ? verifiedAccount.spaceId === null && binding.spaceId === null && binding.route.channel_type === 1
    : action.spaceId === verifiedAccount.spaceId && action.spaceId === binding.spaceId

  if (
    verifiedAccount.accountScope !== binding.accountScope
    || !Number.isSafeInteger(now)
    || !Number.isSafeInteger(binding.expiresAt)
    || now >= binding.expiresAt
    || !action.cardNonce
    || action.cardNonce !== binding.cardNonce
    || action.messageId !== binding.messageId
    || !matchingSpace
    || action.channelId !== binding.route.channel_id
    || action.channelType !== binding.route.channel_type
    || action.operatorUid !== binding.operatorUid
    || !binding.actionIds.includes(action.actionId)
  ) {
    return null
  }

  // Skip bypasses input validation for non-approval cards.
  if (action.actionId === 'skip' && binding.choice?.required !== true) {
    return {
      cardKey: JSON.stringify([verifiedAccount.accountScope, binding.messageId]),
      eventId: action.eventId,
      messageId: binding.messageId,
      operatorUid: binding.operatorUid,
      actionId: action.actionId,
      route: { channel_id: binding.route.channel_id, channel_type: binding.route.channel_type },
      values: {},
    }
  }

  let selection: string | undefined
  let values: Record<string, unknown> | undefined
  let invalidInputs = false
  const keys = Object.keys(action.inputs)

  if (binding.inputSpecs && binding.inputSpecs.length > 0) {
    const allowed = new Set(binding.inputSpecs.map((s) => s.id))
    if (keys.some((k) => !allowed.has(k))) {
      invalidInputs = true
    } else {
      values = {}
      const maxText = Math.min(binding.inputLimits?.max_input_text_bytes ?? 4000, 4000)
      for (const spec of binding.inputSpecs) {
        const raw = action.inputs[spec.id]
        if (raw === undefined || raw === '') {
          if (spec.required) {
            invalidInputs = true
            break
          }
          continue
        }
        if (utf8ByteLength(raw) > maxText || CONTROL_RE.test(raw)) {
          invalidInputs = true
          break
        }
        if (spec.kind === 'text') {
          if (spec.required && !raw.trim()) {
            invalidInputs = true
            break
          }
          if (raw.trim()) values[spec.id] = raw.trim()
        } else if (spec.kind === 'choice' && spec.options) {
          const validVals = new Set(spec.options.map((o) => o.value))
          const parts = spec.multi ? raw.split(',').filter(Boolean) : [raw]
          if (
            parts.length === 0
            || new Set(parts).size !== parts.length
            || parts.some((p) => !validVals.has(p))
          ) {
            invalidInputs = true
            break
          }
          values[spec.id] = spec.multi ? parts : parts[0]
          if (!spec.multi && parts[0]) selection = parts[0]
        }
      }
    }
  } else if (binding.choice !== null) {
    if (keys.length !== 1 || keys[0] !== binding.choice.id) {
      invalidInputs = true
    } else {
      const candidate = action.inputs[binding.choice.id]
      selection = binding.choice.values.find((v) => v === candidate)
      if (selection === undefined) invalidInputs = true
    }
  } else if (keys.length > 0) {
    invalidInputs = true
  }

  if (invalidInputs && !opts.reportInvalidInputs) return null

  return {
    cardKey: JSON.stringify([verifiedAccount.accountScope, binding.messageId]),
    eventId: action.eventId,
    messageId: binding.messageId,
    operatorUid: binding.operatorUid,
    actionId: action.actionId,
    route: { channel_id: binding.route.channel_id, channel_type: binding.route.channel_type },
    ...(selection !== undefined ? { selection } : {}),
    ...(values !== undefined ? { values } : {}),
    ...(invalidInputs ? { invalidInputs: true } : {}),
  }
}
