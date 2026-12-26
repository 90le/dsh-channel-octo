/**
 * Pure display card validator and AdaptiveCard renderer.
 * Zero node:net / node:fs / network I/O imports.
 */
import { containsSecret, isSecretQueryKey } from '../text/redact.ts'
import {
  CARD_VERSION_1_5,
  DEFAULT_CARD_MAX_BYTES,
  DEFAULT_CARD_MAX_DEPTH,
  DEFAULT_CARD_MAX_NODES,
  actionSet,
  buildAdaptiveCard,
  cardDimensions,
  column,
  columnSet,
  container,
  copyToClipboardAction,
  escapeCardMarkdown,
  factSet,
  isPlainRecord,
  openUrlAction,
  richTextBlock,
  table,
  textBlock,
  toggleVisibilityAction,
  utf8ByteLength,
  type CardElement,
  type CardFrame,
} from './ast.ts'

const MAX_CONTENT_BYTES = 8 * 1024
const MAX_OBJECTS = 200
const MAX_BLOCK_DEPTH = 6
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/
const DISALLOWED_HOST_RE = /(?:^|\.)(?:localhost|local|internal|lan|home)$/i

export class DisplayCardError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.name = 'DisplayCardError'
    this.code = code
  }
}

function fail(code: string): never {
  throw new DisplayCardError(code)
}

function hasExactShape(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false
  return Reflect.ownKeys(value).every((key) => {
    if (typeof key !== 'string' || !keys.includes(key)) return false
    const desc = Object.getOwnPropertyDescriptor(value, key)
    return Boolean(desc && Object.hasOwn(desc, 'value'))
  })
}

function isIpLiteral(host: string): boolean {
  if (host.includes(':')) return true
  if (!IPV4_RE.test(host)) return false
  return host.split('.').every((octet) => {
    const n = Number(octet)
    return n >= 0 && n <= 255
  })
}

export function validateSafeHttpsUrl(value: string): string {
  let url: URL
  let decoded: string
  try {
    url = new URL(value)
    decoded = decodeURIComponent(value)
  } catch {
    fail('display_card_unsafe_link')
  }
  const host = url.hostname.replace(/\.$/, '')
  if (
    !value.startsWith('https://')
    || /[\s\\<>]/u.test(value)
    || /[\s\\<>]/u.test(decoded)
    || CONTROL_RE.test(decoded)
    || url.protocol !== 'https:'
    || url.username
    || url.password
    || [...url.searchParams.keys()].some((key) => isSecretQueryKey(key))
    || !host.includes('.')
    || isIpLiteral(host)
    || DISALLOWED_HOST_RE.test(host)
    || containsSecret(decoded)
  ) {
    fail('display_card_unsafe_link')
  }
  return url.href
}

function assertSafeContent(value: string): void {
  if (containsSecret(value)) fail('display_card_sensitive_content')
  if (/\b(?:javascript|vbscript|data|file|mailto):|(?<!:)\/\//i.test(value)) {
    fail('display_card_unsafe_link')
  }
  for (const match of value.matchAll(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"[\]]+/g)) {
    validateSafeHttpsUrl(match[0])
  }
}

export type DisplayCardBlock =
  | { readonly type: 'heading'; readonly text: string; readonly size?: 'medium' | 'large' }
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'rich'
      readonly segments: readonly {
        readonly text: string
        readonly bold?: boolean
        readonly subtle?: boolean
        readonly fontType?: 'Default' | 'Monospace'
        readonly color?: 'default' | 'good' | 'warning' | 'attention' | 'accent'
      }[]
    }
  | { readonly type: 'facts'; readonly items: readonly { readonly label: string; readonly value: string }[] }
  | { readonly type: 'columns'; readonly columns: readonly { readonly blocks: readonly DisplayCardBlock[] }[] }
  | {
      readonly type: 'table'
      readonly columns: readonly { readonly width: number }[]
      readonly rows: readonly {
        readonly cells: readonly ({ readonly text: string } | { readonly blocks: readonly DisplayCardBlock[] })[]
      }[]
      readonly firstRowAsHeader: boolean
    }
  | { readonly type: 'link'; readonly text: string; readonly url: string }
  | {
      readonly type: 'group'
      readonly style?: 'default' | 'good' | 'warning' | 'attention' | 'emphasis'
      readonly blocks: readonly DisplayCardBlock[]
    }
  | {
      readonly type: 'collapsible'
      readonly summary: string
      readonly blocks: readonly DisplayCardBlock[]
      readonly actionLabel?: string
      readonly expandLabel?: string
      readonly collapseLabel?: string
      readonly defaultVisible: boolean
    }
  | { readonly type: 'copy'; readonly label: string; readonly text: string }

export interface NormalizedDisplayCard {
  readonly title?: string
  readonly blocks: readonly DisplayCardBlock[]
}

export interface DisplayCardProfile {
  readonly enabled?: boolean | number
  readonly available?: boolean
  readonly card_version?: string
  readonly profiles?: readonly string[]
  readonly elements?: readonly string[]
  readonly actions?: readonly string[]
  readonly config?: {
    readonly card_enabled?: boolean
    readonly display_enabled?: boolean
  }
  readonly limits?: {
    readonly max_nodes?: number
    readonly max_depth?: number
    readonly max_payload_bytes?: number
  }
}

const COLORS = ['default', 'good', 'warning', 'attention', 'accent'] as const
const STYLES = ['default', 'good', 'warning', 'attention', 'emphasis'] as const

export function normalizeDisplayCard(args: unknown): NormalizedDisplayCard {
  let count = 0
  let totalBytes = 0
  const allText: string[] = []

  const checkObj = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
    if (++count > MAX_OBJECTS || !hasExactShape(value, keys)) fail('invalid_display_card')
    return value
  }
  const checkList = (value: unknown, max: number): unknown[] => {
    if (!Array.isArray(value) || value.length === 0 || value.length > max) fail('invalid_display_card')
    return Array.from(value)
  }
  const checkText = (value: unknown, max = 2048): string => {
    if (typeof value !== 'string' || value.length > max || !value.trim() || CONTROL_RE.test(value)) {
      fail('invalid_display_card')
    }
    const len = utf8ByteLength(value)
    if (len > max || (totalBytes += len) > MAX_CONTENT_BYTES) fail('invalid_display_card')
    assertSafeContent(value)
    allText.push(value)
    return value
  }
  const checkOption = <T extends string | boolean>(value: unknown, allowed: readonly T[]): T | undefined => {
    if (value === undefined) return undefined
    if (!allowed.includes(value as T)) fail('invalid_display_card')
    return value as T
  }

  const parseBlocks = (values: unknown, depth = 1): DisplayCardBlock[] => {
    if (depth > MAX_BLOCK_DEPTH) fail('invalid_display_card')
    return checkList(values, 20).map((raw): DisplayCardBlock => {
      if (!isPlainRecord(raw)) fail('invalid_display_card')
      const type = raw['type']
      switch (type) {
        case 'heading': {
          const obj = checkObj(raw, ['type', 'text', 'size'])
          const size = checkOption(obj['size'], ['medium', 'large'] as const)
          return { type: 'heading', text: checkText(obj['text']), ...(size ? { size } : {}) }
        }
        case 'text': {
          const obj = checkObj(raw, ['type', 'text'])
          return { type: 'text', text: checkText(obj['text']) }
        }
        case 'rich': {
          const obj = checkObj(raw, ['type', 'segments'])
          const segments = checkList(obj['segments'], 20).map((seg) => {
            const sObj = checkObj(seg, ['text', 'bold', 'subtle', 'fontType', 'color'])
            const bold = checkOption(sObj['bold'], [true, false] as const)
            const subtle = checkOption(sObj['subtle'], [true, false] as const)
            const fontType = checkOption(sObj['fontType'], ['Default', 'Monospace'] as const)
            const color = checkOption(sObj['color'], COLORS)
            return {
              text: checkText(sObj['text'], 1000),
              ...(bold !== undefined ? { bold } : {}),
              ...(subtle !== undefined ? { subtle } : {}),
              ...(fontType !== undefined ? { fontType } : {}),
              ...(color !== undefined ? { color } : {}),
            }
          })
          assertSafeContent(segments.map((s) => s.text).join(''))
          return { type: 'rich', segments }
        }
        case 'facts': {
          const obj = checkObj(raw, ['type', 'items'])
          const items = checkList(obj['items'], 20).map((item) => {
            const iObj = checkObj(item, ['label', 'value'])
            return { label: checkText(iObj['label'], 160), value: checkText(iObj['value']) }
          })
          return { type: 'facts', items }
        }
        case 'columns': {
          const obj = checkObj(raw, ['type', 'columns'])
          const columns = checkList(obj['columns'], 4).map((col) => {
            const cObj = checkObj(col, ['blocks'])
            return { blocks: parseBlocks(cObj['blocks'], depth + 1) }
          })
          return { type: 'columns', columns }
        }
        case 'table': {
          const obj = checkObj(raw, ['type', 'columns', 'rows', 'firstRowAsHeader'])
          const rows = checkList(obj['rows'], 12).map((row) => {
            const rObj = checkObj(row, ['cells'])
            const cells = checkList(rObj['cells'], 6).map((cell) => {
              const cObj = checkObj(cell, ['text', 'blocks'])
              const hasText = Object.hasOwn(cObj, 'text')
              const hasBlocks = Object.hasOwn(cObj, 'blocks')
              if (hasText === hasBlocks) fail('invalid_display_card')
              return hasText
                ? { text: checkText(cObj['text']) }
                : { blocks: parseBlocks(cObj['blocks'], depth + 1) }
            })
            return { cells }
          })
          const firstRow = rows[0]
          if (!firstRow) fail('invalid_display_card')
          const width = firstRow.cells.length
          if (rows.some((r) => r.cells.length !== width)) fail('invalid_display_card')
          const columns = obj['columns'] === undefined
            ? Array.from({ length: width }, () => ({ width: 1 }))
            : checkList(obj['columns'], 6).map((col) => {
                const cObj = checkObj(col, ['width'])
                const w = cObj['width'] === undefined ? 1 : cObj['width']
                if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0 || w > 100) {
                  fail('invalid_display_card')
                }
                return { width: w }
              })
          if (columns.length !== width) fail('invalid_display_card')
          return {
            type: 'table',
            rows,
            columns,
            firstRowAsHeader: checkOption(obj['firstRowAsHeader'], [true, false] as const) ?? true,
          }
        }
        case 'link': {
          const obj = checkObj(raw, ['type', 'text', 'url'])
          return {
            type: 'link',
            text: checkText(obj['text'], 160),
            url: validateSafeHttpsUrl(checkText(obj['url'], 2048)),
          }
        }
        case 'group': {
          const obj = checkObj(raw, ['type', 'style', 'blocks'])
          const style = checkOption(obj['style'], STYLES)
          return {
            type: 'group',
            ...(style !== undefined ? { style } : {}),
            blocks: parseBlocks(obj['blocks'], depth + 1),
          }
        }
        case 'collapsible': {
          const obj = checkObj(raw, ['type', 'summary', 'blocks', 'actionLabel', 'expandLabel', 'collapseLabel', 'defaultVisible'])
          return {
            type: 'collapsible',
            summary: checkText(obj['summary'], 160),
            blocks: parseBlocks(obj['blocks'], depth + 1),
            ...(obj['actionLabel'] !== undefined ? { actionLabel: checkText(obj['actionLabel'], 80) } : {}),
            ...(obj['expandLabel'] !== undefined ? { expandLabel: checkText(obj['expandLabel'], 80) } : {}),
            ...(obj['collapseLabel'] !== undefined ? { collapseLabel: checkText(obj['collapseLabel'], 80) } : {}),
            defaultVisible: checkOption(obj['defaultVisible'], [true, false] as const) ?? false,
          }
        }
        case 'copy': {
          const obj = checkObj(raw, ['type', 'label', 'text'])
          return {
            type: 'copy',
            text: checkText(obj['text'], 4096),
            label: obj['label'] === undefined ? '复制' : checkText(obj['label'], 80),
          }
        }
        default:
          fail('invalid_display_card')
      }
    })
  }

  const root = checkObj(args, ['title', 'blocks'])
  const title = root['title'] === undefined ? undefined : checkText(root['title'], 160)
  const blocks = parseBlocks(root['blocks'])
  if (containsSecret(allText.join(''))) fail('display_card_sensitive_content')
  return title !== undefined ? { title, blocks } : { blocks }
}

const literalText = (text: string, extra = {}): CardElement => textBlock(text, { escape: true, ...extra })

export function renderDisplayCard(
  normalized: NormalizedDisplayCard,
  profile: DisplayCardProfile,
): { readonly frame: CardFrame; readonly fallbacks: Set<string> } {
  if (
    (profile.enabled !== true && profile.enabled !== 1)
    || profile.available === false
    || profile.config?.card_enabled !== true
    || profile.config.display_enabled !== true
    || profile.card_version !== CARD_VERSION_1_5
    || !Array.isArray(profile.profiles)
    || !profile.profiles.includes('octo/v1')
    || (profile.elements !== undefined && (!Array.isArray(profile.elements) || !profile.elements.includes('TextBlock')))
    || (profile.actions !== undefined && !Array.isArray(profile.actions))
  ) {
    fail('display_card_unavailable')
  }

  const limits = {
    maxNodes: DEFAULT_CARD_MAX_NODES,
    maxDepth: DEFAULT_CARD_MAX_DEPTH,
    maxPayloadBytes: DEFAULT_CARD_MAX_BYTES,
  }
  if (profile.limits) {
    if (profile.limits.max_nodes !== undefined) limits.maxNodes = Math.min(limits.maxNodes, profile.limits.max_nodes)
    if (profile.limits.max_depth !== undefined) limits.maxDepth = Math.min(limits.maxDepth, profile.limits.max_depth)
    if (profile.limits.max_payload_bytes !== undefined) {
      limits.maxPayloadBytes = Math.min(limits.maxPayloadBytes, profile.limits.max_payload_bytes)
    }
  }

  const elements = new Set(profile.elements ?? ['TextBlock'])
  const actions = new Set(profile.actions ?? [])
  const fallbacks = new Set<string>()
  let uid = 0

  const can = (block: string, ...types: string[]): boolean => {
    const supported = types.every((t) => (t.startsWith('Action.') ? actions : elements).has(t))
    if (!supported) fallbacks.add(block)
    return supported
  }

  const renderBlocks = (blocks: readonly DisplayCardBlock[]): { elements: CardElement[]; plain: string } => {
    const rendered = blocks.map(renderBlock)
    return {
      elements: rendered.flatMap((r) => r.elements),
      plain: rendered.map((r) => r.plain).join('\n'),
    }
  }

  const renderBlock = (block: DisplayCardBlock): { elements: CardElement[]; plain: string } => {
    switch (block.type) {
      case 'heading':
        return {
          elements: [literalText(block.text, { weight: 'Bolder', ...(block.size ? { size: block.size === 'large' ? 'Large' : 'Medium' } : {}) })],
          plain: block.text,
        }
      case 'text':
        return { elements: [literalText(block.text)], plain: block.text }
      case 'rich': {
        const plain = block.segments.map((s) => s.text).join('')
        if (!can('rich', 'RichTextBlock')) return { elements: [literalText(plain)], plain }
        return {
          elements: [
            richTextBlock(
              block.segments.map((s) => ({
                type: 'TextRun' as const,
                text: s.text,
                ...(s.bold ? { weight: 'Bolder' as const } : {}),
                ...(s.subtle ? { isSubtle: true } : {}),
                ...(s.fontType ? { fontType: s.fontType } : {}),
                ...(s.color ? { color: s.color } : {}),
              })),
            ),
          ],
          plain,
        }
      }
      case 'facts': {
        const plain = block.items.map((item) => `${item.label}：${item.value}`).join('\n')
        if (!can('facts', 'FactSet')) return { elements: [literalText(plain)], plain }
        return {
          elements: [
            factSet(block.items.map((item) => ({
              title: escapeCardMarkdown(item.label),
              value: escapeCardMarkdown(item.value),
            }))),
          ],
          plain,
        }
      }
      case 'columns': {
        const cols = block.columns.map((c) => renderBlocks(c.blocks))
        const plain = cols.map((c) => c.plain).join('\n|\n')
        if (!can('columns', 'ColumnSet')) return { elements: [literalText(plain)], plain }
        return {
          elements: [columnSet(cols.map((c) => column('stretch', c.elements)))],
          plain,
        }
      }
      case 'table': {
        const rows = block.rows.map((r) =>
          r.cells.map((cell) => ('blocks' in cell ? renderBlocks(cell.blocks) : { elements: [literalText(cell.text)], plain: cell.text })),
        )
        const plain = rows.map((r) => r.map((cell) => cell.plain).join(' | ')).join('\n')
        if (!can('table', 'Table')) return { elements: [literalText(plain)], plain }
        return {
          elements: [
            table(
              block.columns,
              rows.map((r) => ({
                type: 'TableRow' as const,
                cells: r.map((cell) => ({ type: 'TableCell' as const, items: cell.elements })),
              })),
              block.firstRowAsHeader,
            ),
          ],
          plain,
        }
      }
      case 'link': {
        const plain = `${block.text}：${block.url}`
        if (!can('link', 'ActionSet', 'Action.OpenUrl')) return { elements: [literalText(plain)], plain }
        return { elements: [actionSet([openUrlAction(block.text, block.url)])], plain }
      }
      case 'group': {
        const inner = renderBlocks(block.blocks)
        if (!can('group', 'Container')) return inner
        return {
          elements: [container(inner.elements, block.style ? { style: block.style } : {})],
          plain: inner.plain,
        }
      }
      case 'collapsible': {
        const inner = renderBlocks(block.blocks)
        const plain = `${block.summary}\n${inner.plain}`
        if (!can('collapsible', 'Container', 'ColumnSet', 'ActionSet', 'Action.ToggleVisibility')) {
          return { elements: [literalText(block.summary, { weight: 'Bolder' }), ...inner.elements], plain }
        }
        const detailId = `dsh_display_detail_${uid++}`
        const expandId = `dsh_display_expand_${uid++}`
        const collapseId = `dsh_display_collapse_${uid++}`
        const makeToggle = (id: string, isVisible: boolean, title: string, expanded: boolean): CardElement =>
          actionSet(
            [
              toggleVisibilityAction(title, [
                { elementId: detailId, isVisible: expanded },
                { elementId: expandId, isVisible: !expanded },
                { elementId: collapseId, isVisible: expanded },
              ]),
            ],
            { id, isVisible },
          )
        return {
          elements: [
            columnSet([
              column('stretch', [literalText(block.summary, { weight: 'Bolder' })]),
              column('auto', [
                makeToggle(expandId, !block.defaultVisible, block.expandLabel ?? block.actionLabel ?? '展开', true),
                makeToggle(collapseId, block.defaultVisible, block.collapseLabel ?? '收起', false),
              ]),
            ]),
            container(inner.elements, { id: detailId, isVisible: block.defaultVisible }),
          ],
          plain,
        }
      }
      case 'copy': {
        if (!can('copy', 'ActionSet', 'Action.CopyToClipboard')) {
          return { elements: [literalText(block.text)], plain: block.text }
        }
        return {
          elements: [literalText(block.text), actionSet([copyToClipboardAction(block.label, block.text)])],
          plain: block.text,
        }
      }
    }
  }

  const content = renderBlocks(normalized.blocks)
  const body: CardElement[] = [
    ...(normalized.title ? [literalText(normalized.title, { weight: 'Bolder' })] : []),
    ...content.elements,
  ]
  const plain = [normalized.title, content.plain].filter(Boolean).join('\n')
  let frame = buildAdaptiveCard({ version: CARD_VERSION_1_5, body, plain })

  const fits = (candidate: CardFrame): boolean => {
    const dim = cardDimensions(candidate.card)
    return (
      dim.nodes <= limits.maxNodes
      && dim.depth <= limits.maxDepth
      && utf8ByteLength(JSON.stringify({ type: 17, ...candidate })) <= limits.maxPayloadBytes
    )
  }

  if (!fits(frame)) {
    frame = buildAdaptiveCard({ version: CARD_VERSION_1_5, body: [literalText(plain)], plain })
    fallbacks.add('limits')
    if (!fits(frame)) fail('display_card_limits_exceeded')
  }

  return { frame, fallbacks }
}

/**
 * Defensively unwrap an accidental `octo-card` / bare `{ title?, text }` JSON reply
 * into readable Markdown so end users never see raw JSON blobs in IM chat.
 */
export function unwrapOctoCardReply(raw: string): {
  readonly unwrapped: boolean
  readonly title?: string
  readonly text: string
} {
  const trimmed = raw.trim()
  if (!trimmed) return { unwrapped: false, text: raw }
  const fenced = trimmed.match(/^```(?:octo-card|json)?\s*\r?\n([\s\S]*?)\r?\n```$/i)
  const candidate = fenced ? fenced[1]!.trim() : trimmed
  if (!candidate.startsWith('{') || !candidate.endsWith('}')) {
    return { unwrapped: false, text: raw }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate)
  } catch {
    return { unwrapped: false, text: raw }
  }
  if (!isPlainRecord(parsed)) return { unwrapped: false, text: raw }
  const keys = Object.keys(parsed)
  if (keys.length === 0 || keys.length > 2) return { unwrapped: false, text: raw }
  if (!keys.every((k) => k === 'title' || k === 'text')) return { unwrapped: false, text: raw }
  const text = parsed['text']
  const title = parsed['title']
  if (typeof text !== 'string' || !text.trim()) return { unwrapped: false, text: raw }
  if (title !== undefined && typeof title !== 'string') return { unwrapped: false, text: raw }
  const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : undefined
  const cleanText = text.trim()
  return {
    unwrapped: true,
    ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
    text: cleanTitle ? `**${cleanTitle}**\n\n${cleanText}` : cleanText,
  }
}
