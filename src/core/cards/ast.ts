/**
 * Unified AdaptiveCard v1.5 / v2 AST builder, UTF-8 byte budgeter,
 * Markdown escaper, and SHA-256 frame fingerprint deduplicator.
 * Zero Node.js I/O imports.
 */
import { createHash } from 'node:crypto'

export const CARD_VERSION_1_5 = '1.5'
export const CARD_VERSION_2_0 = '2.0'
export type CardVersion = typeof CARD_VERSION_1_5 | typeof CARD_VERSION_2_0

export const DEFAULT_CARD_MAX_BYTES = 24 * 1024
export const DEFAULT_CARD_MAX_NODES = 200
export const DEFAULT_CARD_MAX_DEPTH = 16

const utf8Encoder = new TextEncoder()

export interface CardVisibilityTarget {
  readonly elementId: string
  readonly isVisible: boolean
}

export type CardAction =
  | {
      readonly type: 'Action.ToggleVisibility'
      readonly title: string
      readonly targetElements: readonly CardVisibilityTarget[]
    }
  | {
      readonly type: 'Action.OpenUrl'
      readonly title: string
      readonly url: string
    }
  | {
      readonly type: 'Action.CopyToClipboard'
      readonly title: string
      readonly text: string
    }

export interface CardTextBlock {
  readonly type: 'TextBlock'
  readonly text: string
  readonly wrap?: boolean
  readonly size?: 'Small' | 'Default' | 'Medium' | 'Large' | 'ExtraLarge'
  readonly weight?: 'Lighter' | 'Default' | 'Bolder'
  readonly color?: 'Default' | 'Dark' | 'Light' | 'Accent' | 'Good' | 'Warning' | 'Attention'
  readonly isSubtle?: boolean
  readonly spacing?: 'None' | 'Small' | 'Default' | 'Medium' | 'Large' | 'ExtraLarge' | 'Padding'
  readonly id?: string
}

export interface CardImage {
  readonly type: 'Image'
  readonly url: string
  readonly altText?: string
  readonly size?: string
  readonly width?: string
  readonly height?: string
  readonly spacing?: string
  readonly id?: string
  readonly isVisible?: boolean
  readonly selectAction?: CardAction
}

export interface CardColumn {
  readonly type: 'Column'
  readonly width: string | number
  readonly items: readonly CardElement[]
  readonly spacing?: string
  readonly verticalContentAlignment?: 'Top' | 'Center' | 'Bottom'
}

export interface CardColumnSet {
  readonly type: 'ColumnSet'
  readonly columns: readonly CardColumn[]
  readonly spacing?: string
}

export interface CardContainer {
  readonly type: 'Container'
  readonly items: readonly CardElement[]
  readonly style?: 'default' | 'emphasis' | 'good' | 'attention' | 'warning' | 'accent'
  readonly bleed?: boolean
  readonly separator?: boolean
  readonly spacing?: string
  readonly id?: string
  readonly isVisible?: boolean
  readonly selectAction?: CardAction
}

export interface CardFact {
  readonly title: string
  readonly value: string
}

export interface CardFactSet {
  readonly type: 'FactSet'
  readonly facts: readonly CardFact[]
}

export interface CardTextRun {
  readonly type: 'TextRun'
  readonly text: string
  readonly weight?: 'Default' | 'Bolder'
  readonly isSubtle?: boolean
  readonly fontType?: 'Default' | 'Monospace'
  readonly color?: string
}

export interface CardRichTextBlock {
  readonly type: 'RichTextBlock'
  readonly inlines: readonly CardTextRun[]
}

export interface CardTableCell {
  readonly type: 'TableCell'
  readonly items: readonly CardElement[]
}

export interface CardTableRow {
  readonly type: 'TableRow'
  readonly cells: readonly CardTableCell[]
}

export interface CardTable {
  readonly type: 'Table'
  readonly columns: readonly { readonly width: number }[]
  readonly firstRowAsHeader: boolean
  readonly rows: readonly CardTableRow[]
}

export interface CardActionSet {
  readonly type: 'ActionSet'
  readonly actions: readonly CardAction[]
  readonly id?: string
  readonly isVisible?: boolean
}

export type CardElement =
  | CardTextBlock
  | CardImage
  | CardColumnSet
  | CardContainer
  | CardFactSet
  | CardRichTextBlock
  | CardTable
  | CardActionSet

export interface AdaptiveCard {
  readonly type: 'AdaptiveCard'
  readonly version: CardVersion
  readonly body: readonly CardElement[]
}

export interface CardFrame {
  readonly profile: 'octo/v1'
  readonly card_version: CardVersion
  readonly plain: string
  readonly card: AdaptiveCard
}

export interface CardByteBudgetResult {
  readonly ok: boolean
  readonly bytes: number
  readonly maxBytes: number
  readonly overflow: number
}

export interface CardDimensions {
  readonly nodes: number
  readonly depth: number
}

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

export function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return ''
  if (utf8ByteLength(text) <= maxBytes) return text
  let bytes = 0
  let end = 0
  for (const ch of text) {
    const size = utf8ByteLength(ch)
    if (bytes + size > maxBytes) break
    bytes += size
    end += ch.length
  }
  return text.slice(0, end)
}

export function escapeCardMarkdown(value: string): string {
  return value.replace(/[\\[\]<>*_`~]/g, '\\$&')
}

export function budgetCardBytes(
  payload: unknown,
  maxBytes = DEFAULT_CARD_MAX_BYTES,
): CardByteBudgetResult {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const bytes = utf8ByteLength(serialized)
  const overflow = Math.max(0, bytes - maxBytes)
  return { ok: overflow === 0, bytes, maxBytes, overflow }
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalize)
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    const entry = record[key]
    if (entry !== undefined) out[key] = canonicalize(entry)
  }
  return out
}

export function frameFingerprint(payload: unknown): string {
  const canonical = JSON.stringify(canonicalize(payload))
  return createHash('sha256').update(canonical).digest('hex')
}

export function cardDimensions(value: unknown, depth = -1): CardDimensions {
  if (Array.isArray(value)) {
    let nodes = 0
    let maxDepth = depth
    for (const item of value) {
      const sub = cardDimensions(item, depth)
      nodes += sub.nodes
      if (sub.depth > maxDepth) maxDepth = sub.depth
    }
    return { nodes, depth: maxDepth }
  }
  if (!value || typeof value !== 'object') {
    return { nodes: 0, depth }
  }
  const child = cardDimensions(Object.values(value as Record<string, unknown>), depth + 1)
  return { nodes: (depth === -1 ? 0 : 1) + child.nodes, depth: child.depth }
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function textBlock(
  text: string,
  extra: Omit<CardTextBlock, 'type' | 'text'> & { readonly escape?: boolean } = {},
): CardTextBlock {
  const { escape = false, ...rest } = extra
  return {
    type: 'TextBlock',
    text: escape ? escapeCardMarkdown(text) : text,
    size: rest.size ?? 'Default',
    wrap: rest.wrap ?? true,
    spacing: rest.spacing ?? 'Small',
    ...rest,
  }
}

export function column(
  width: string | number,
  items: readonly CardElement[],
  extra: Omit<CardColumn, 'type' | 'width' | 'items'> = {},
): CardColumn {
  return {
    type: 'Column',
    width,
    spacing: extra.spacing ?? 'Small',
    verticalContentAlignment: extra.verticalContentAlignment ?? 'Center',
    items,
  }
}

export function columnSet(columns: readonly CardColumn[], spacing = 'None'): CardColumnSet {
  return { type: 'ColumnSet', spacing, columns }
}

export function container(
  items: readonly CardElement[],
  extra: Omit<CardContainer, 'type' | 'items'> = {},
): CardContainer {
  return { type: 'Container', items, ...extra }
}

export function image(
  url: string,
  extra: Omit<CardImage, 'type' | 'url'> = {},
): CardImage {
  return { type: 'Image', url, ...extra }
}

export function factSet(facts: readonly CardFact[]): CardFactSet {
  return { type: 'FactSet', facts }
}

export function richTextBlock(inlines: readonly CardTextRun[]): CardRichTextBlock {
  return { type: 'RichTextBlock', inlines }
}

export function table(
  columns: readonly { readonly width: number }[],
  rows: readonly CardTableRow[],
  firstRowAsHeader = true,
): CardTable {
  return { type: 'Table', columns, firstRowAsHeader, rows }
}

export function actionSet(
  actions: readonly CardAction[],
  extra: Omit<CardActionSet, 'type' | 'actions'> = {},
): CardActionSet {
  return { type: 'ActionSet', actions, ...extra }
}

export function toggleVisibilityAction(
  title: string,
  targetElements: readonly CardVisibilityTarget[],
): CardAction {
  return { type: 'Action.ToggleVisibility', title, targetElements }
}

export function openUrlAction(title: string, url: string): CardAction {
  return { type: 'Action.OpenUrl', title, url }
}

export function copyToClipboardAction(title: string, text: string): CardAction {
  return { type: 'Action.CopyToClipboard', title, text }
}

export function buildAdaptiveCard(input: {
  readonly version?: CardVersion
  readonly body: readonly CardElement[]
  readonly plain: string
}): CardFrame {
  const version = input.version ?? CARD_VERSION_1_5
  return {
    profile: 'octo/v1',
    card_version: version,
    plain: input.plain,
    card: {
      type: 'AdaptiveCard',
      version,
      body: input.body,
    },
  }
}

export type ResolvedCardMode = 'compact' | 'display' | { readonly id: string; readonly version: string }

const TEMPLATE_STATES = ['reasoning', 'answering', 'completed', 'stopped', 'error'] as const

export function resolveCardMode(profile: unknown): ResolvedCardMode | undefined {
  if (!isPlainRecord(profile)) return undefined
  const enabled = profile['enabled']
  const config = profile['config']
  if ((enabled !== true && enabled !== 1) || !isPlainRecord(config) || config['card_enabled'] !== true) {
    return undefined
  }
  const version = profile['card_version']
  const profiles = profile['profiles']
  const actions = profile['actions']
  const elements = profile['elements']
  const supportsOctoV1 = Array.isArray(profiles) && profiles.includes('octo/v1')
  const supportsCardVersion = version === CARD_VERSION_1_5 || version === CARD_VERSION_2_0

  if (
    config['display_enabled'] === true
    && supportsCardVersion
    && supportsOctoV1
    && Array.isArray(actions) && actions.includes('Action.ToggleVisibility')
    && Array.isArray(elements)
    && ['TextBlock', 'Container', 'ColumnSet', 'Image'].every((type) => elements.includes(type))
  ) {
    return 'compact'
  }

  const ref = config['reasoning_template_ref']
  const templating = profile['templating']
  if (
    config['reasoning_enabled'] === true
    && isPlainRecord(ref)
    && ref['id'] === 'ai.reasoning-process'
    && typeof ref['version'] === 'string'
    && /^(0\.[1-3]\.0|0\.4\.[01])$/.test(ref['version'])
    && isPlainRecord(templating)
    && templating['supported'] === true
    && Array.isArray(templating['templates'])
  ) {
    const matched = templating['templates'].some((item) => {
      if (!isPlainRecord(item)) return false
      if (item['id'] !== ref['id'] || item['version'] !== ref['version']) return false
      const views = item['views']
      if (!Array.isArray(views)) return false
      return TEMPLATE_STATES.every((state) =>
        views.some((view) => isPlainRecord(view) && Array.isArray(view['states']) && view['states'].includes(state)),
      )
    })
    if (matched) return { id: 'ai.reasoning-process', version: ref['version'] }
  }

  if (config['display_enabled'] === true && supportsCardVersion && supportsOctoV1) {
    return 'display'
  }
  return undefined
}
