/**
 * Priority-based context budgeter (rules > currentQuote > soul > groupHistory > attachmentPreview)
 * and deeply frozen per-turn snapshot generator.
 * Zero Node.js I/O imports.
 */
import { sliceUtf8Bytes, utf8ByteLength } from '../cards/ast.ts'

export const CONTEXT_PRIORITY = Object.freeze([
  'rules',
  'currentQuote',
  'soul',
  'groupHistory',
  'attachmentPreview',
] as const)

export type ContextSectionKey = (typeof CONTEXT_PRIORITY)[number]

export const DEFAULT_CONTEXT_BUDGET = Object.freeze({
  maxBytes: 32_768,
  maxChars: 16_384,
})

const TRUNCATION_MARKER = '\n…[truncated]'

export interface ContextSectionLimit {
  readonly maxChars?: number
  readonly maxBytes?: number
}

export interface ContextBudgetOptions {
  readonly maxBytes?: number
  readonly maxChars?: number
  readonly limits?: Readonly<Partial<Record<ContextSectionKey, ContextSectionLimit>>>
}

export type ContextSectionsInput = Readonly<Partial<Record<ContextSectionKey, string>>>

export interface ContextBudgetResult {
  readonly sections: Record<ContextSectionKey, string>
  readonly truncated: readonly ContextSectionKey[]
  readonly dropped: readonly ContextSectionKey[]
  readonly usedChars: number
  readonly usedBytes: number
  readonly maxChars: number
  readonly maxBytes: number
}

export interface TurnSnapshotInput extends ContextSectionsInput {
  readonly sections?: ContextSectionsInput
  readonly createdAt?: number
  readonly turnId?: string
  readonly channelId?: string
  readonly channelType?: number
  readonly senderId?: string
  readonly metadata?: Record<string, unknown>
}

export interface TurnSnapshot {
  readonly createdAt: number
  readonly turnId?: string
  readonly channelId?: string
  readonly channelType?: number
  readonly senderId?: string
  readonly sections: Readonly<Record<ContextSectionKey, string>>
  readonly budget: {
    readonly maxChars: number
    readonly maxBytes: number
    readonly usedChars: number
    readonly usedBytes: number
    readonly truncated: readonly ContextSectionKey[]
    readonly dropped: readonly ContextSectionKey[]
  }
  readonly metadata?: Readonly<Record<string, unknown>>
}

function nonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function truncateText(text: string, maxChars: number, maxBytes: number): { text: string; truncated: boolean } {
  if (!text) return { text: '', truncated: false }
  if (maxChars <= 0 || maxBytes <= 0) return { text: '', truncated: true }
  const origBytes = utf8ByteLength(text)
  if (text.length <= maxChars && origBytes <= maxBytes) {
    return { text, truncated: false }
  }
  const markerBytes = utf8ByteLength(TRUNCATION_MARKER)
  const useMarker = maxChars > TRUNCATION_MARKER.length && maxBytes > markerBytes
  const targetChars = useMarker ? maxChars - TRUNCATION_MARKER.length : maxChars
  const targetBytes = useMarker ? maxBytes - markerBytes : maxBytes
  let out = text.length > targetChars ? text.slice(0, targetChars) : text
  if (out.length > 0) {
    const last = out.charCodeAt(out.length - 1)
    if (last >= 0xd800 && last <= 0xdbff) out = out.slice(0, -1)
  }
  out = sliceUtf8Bytes(out, targetBytes)
  return {
    text: useMarker ? out + TRUNCATION_MARKER : out,
    truncated: true,
  }
}

export function budgetContext(
  input: ContextSectionsInput = {},
  options: ContextBudgetOptions = {},
): ContextBudgetResult {
  const maxBytes = nonNegativeInt(options.maxBytes, DEFAULT_CONTEXT_BUDGET.maxBytes)
  const maxChars = nonNegativeInt(options.maxChars, DEFAULT_CONTEXT_BUDGET.maxChars)
  const limits = options.limits ?? {}

  let remainingBytes = maxBytes
  let remainingChars = maxChars
  const sections: Record<ContextSectionKey, string> = {
    rules: '',
    currentQuote: '',
    soul: '',
    groupHistory: '',
    attachmentPreview: '',
  }
  const truncated: ContextSectionKey[] = []
  const dropped: ContextSectionKey[] = []

  for (const key of CONTEXT_PRIORITY) {
    const raw = typeof input[key] === 'string' ? input[key] : ''
    if (!raw) continue
    const sectionLimit = limits[key]
    const capChars = Math.min(remainingChars, nonNegativeInt(sectionLimit?.maxChars, maxChars))
    const capBytes = Math.min(remainingBytes, nonNegativeInt(sectionLimit?.maxBytes, maxBytes))
    const result = truncateText(raw, capChars, capBytes)
    sections[key] = result.text
    if (result.truncated) {
      if (!result.text) dropped.push(key)
      else truncated.push(key)
    }
    remainingChars = Math.max(0, remainingChars - result.text.length)
    remainingBytes = Math.max(0, remainingBytes - utf8ByteLength(result.text))
  }

  return {
    sections,
    truncated,
    dropped,
    usedChars: maxChars - remainingChars,
    usedBytes: maxBytes - remainingBytes,
    maxChars,
    maxBytes,
  }
}

export function deepFreeze<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (value === null || typeof value !== 'object') return value
  const obj = value as object
  if (seen.has(obj)) return value
  seen.add(obj)
  for (const key of Object.keys(obj)) {
    deepFreeze((obj as Record<string, unknown>)[key], seen)
  }
  return Object.freeze(value)
}

export function buildTurnSnapshot(
  input: TurnSnapshotInput = {},
  options: ContextBudgetOptions = {},
): TurnSnapshot {
  const source: ContextSectionsInput = input.sections ?? input
  const budgeted = budgetContext(source, options)
  const snapshot: TurnSnapshot = {
    createdAt: typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
      ? input.createdAt
      : Date.now(),
    ...(typeof input.turnId === 'string' ? { turnId: input.turnId } : {}),
    ...(typeof input.channelId === 'string' ? { channelId: input.channelId } : {}),
    ...(typeof input.channelType === 'number' && Number.isInteger(input.channelType) ? { channelType: input.channelType } : {}),
    ...(typeof input.senderId === 'string' ? { senderId: input.senderId } : {}),
    sections: budgeted.sections,
    budget: {
      maxChars: budgeted.maxChars,
      maxBytes: budgeted.maxBytes,
      usedChars: budgeted.usedChars,
      usedBytes: budgeted.usedBytes,
      truncated: budgeted.truncated,
      dropped: budgeted.dropped,
    },
    ...(input.metadata && typeof input.metadata === 'object'
      ? { metadata: structuredClone(input.metadata) }
      : {}),
  }
  return deepFreeze(snapshot)
}
