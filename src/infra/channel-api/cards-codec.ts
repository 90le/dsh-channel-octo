/**
 * Strict TS codec for display cards (octo/v1), richtext (type 14), and
 * Registry cards (template-ref/v1). Zero callbacks, zero raw payloads,
 * strict HTTPS link and credential-shape guards.
 */
import { isIP } from 'node:net'
import { isDeepStrictEqual, types } from 'node:util'
import { apiErrorCode, channelSequence, decimalId, isPlainObject, OctoError, ruleScope, validUid } from '../octo/index.ts'

export const CARD_VERSION = '1.5'
const MAX_PAYLOAD_BYTES = 24 * 1024
const MAX_CONTENT_BYTES = 8 * 1024
const MAX_OBJECTS = 200
const MAX_BLOCK_DEPTH = 6
const WIRE = 'template-ref/v1'
const DISPLAY_PROFILE = 'octo/v1'
const INTERACTIVE_PROFILE = 'octo/v2'
const REASONING_TEMPLATE = 'ai.reasoning-process'
const MAX_FRAME_BYTES = 128 * 1024
const MAX_REG_NODES = 512
const MAX_REG_DEPTH = 8

const utf8Bytes = (value: string): number => Buffer.byteLength(value, 'utf8')
const failCard = (code: string): never => {
  throw new OctoError(code)
}

function assertNever(code: string): never {
  throw new OctoError(code)
}

const SECRET_WORDS = /token|api[_-]?key|secret|password|passwd|pwd|authorization|bearer|access[_-]?key|credential|密码|密钥|口令/i
const SECRET_PREFIXES = [
  /(?:bf|app)_[A-Za-z0-9_-]+/, /AKIA[0-9A-Z]{12,}/, /(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{10,}/, /xapp-[0-9]-[A-Za-z0-9-]{10,}/, /sk-[A-Za-z0-9_-]{16,}/,
  /[srp]k_(?:live|test)_[A-Za-z0-9]{10,}/, /glpat-[A-Za-z0-9_-]{16,}/, /AIza[0-9A-Za-z_-]{30,}/,
  /npm_[A-Za-z0-9]{30,}/, /shpat_[A-Fa-f0-9]{32,}/, /dop_v1_[A-Fa-f0-9]{32,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\b[0-9a-fA-F]{32,}\b/,
]
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u

function hasSensitiveContent(value: string): boolean {
  const assignment = /(?:api[_-]?key|secret|password|passwd|pwd|authorization|bearer|access[_-]?key|credential|密码|密钥|口令)\s*[:=：]\s*["']?\S{4,}/i
  if (assignment.test(value) || SECRET_PREFIXES.some((p) => p.test(value))) return true
  const runs = value.match(/[A-Za-z0-9_+=-]{32,}/g) ?? []
  if (runs.some((run) => (/[0-9]/.test(run) && /[A-Za-z]/.test(run)) || /[_+=-]/.test(run))) return true
  let older: { text: string; start: number; end: number } | undefined
  let previous: { text: string; start: number; end: number } | undefined
  for (const match of value.matchAll(/[A-Za-z0-9_-]+/g)) {
    const current = { text: match[0], start: match.index, end: match.index + match[0].length }
    if (
      older && previous
      && previous.start === older.end + 1 && value[older.end] === '.'
      && current.start === previous.end + 1 && value[previous.end] === '.'
      && previous.text.length >= 8
    ) {
      const head = older.text.indexOf('eyJ')
      if (head !== -1 && older.text.length - head >= 11) return true
    }
    older = previous
    previous = current
  }
  return false
}

function assertSafeHttpsUrl(value: string): string {
  let url: URL
  let decoded: string
  try {
    url = new URL(value)
    decoded = decodeURIComponent(value)
  } catch {
    throw new OctoError('display_card_unsafe_link')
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
    || [...url.searchParams.keys()].some((k) => SECRET_WORDS.test(k))
    || !host.includes('.')
    || isIP(host) !== 0
    || host.includes(':')
    || /(?:^|\.)(?:localhost|local|internal|lan|home)$/i.test(host)
    || hasSensitiveContent(decoded)
  ) {
    failCard('display_card_unsafe_link')
  }
  return url.href
}

function assertSafeContent(value: string): void {
  if (hasSensitiveContent(value)) failCard('display_card_sensitive_content')
  if (/\b(?:javascript|vbscript|data|file|mailto):|(?<!:)\/\//i.test(value)) failCard('display_card_unsafe_link')
  for (const match of value.matchAll(/\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s<>"\[\]]+/g)) {
    assertSafeHttpsUrl(match[0])
  }
}

function exactShape(value: unknown, allowedKeys: readonly string[]): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false
  return Reflect.ownKeys(value).every((key) => {
    if (typeof key !== 'string' || !allowedKeys.includes(key)) return false
    const desc = Object.getOwnPropertyDescriptor(value, key)
    return desc !== undefined && Object.hasOwn(desc, 'value')
  })
}

// --- Display Card Normalization & Rendering ---

export interface NormalizedDisplayCard {
  readonly title?: string
  readonly blocks: readonly Record<string, unknown>[]
}

export function normalizeDisplayCard(args: unknown): NormalizedDisplayCard {
  let count = 0
  let total = 0
  const allText: string[] = []
  const invalid = (): never => assertNever('invalid_display_card')
  const checkObj = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
    if (++count > MAX_OBJECTS || !exactShape(value, keys)) throw new OctoError('invalid_display_card')
    return value
  }
  const checkList = (value: unknown, max: number): unknown[] => {
    if (!Array.isArray(value) || !value.length || value.length > max) throw new OctoError('invalid_display_card')
    return Array.from(value)
  }
  const checkText = (value: unknown, max = 2048): string => {
    if (typeof value !== 'string' || value.length > max || !value.trim() || CONTROL_RE.test(value)) {
      throw new OctoError('invalid_display_card')
    }
    const size = utf8Bytes(value)
    if (size > max || (total += size) > MAX_CONTENT_BYTES) throw new OctoError('invalid_display_card')
    assertSafeContent(value)
    allText.push(value)
    return value
  }
  const checkOpt = <T extends string | boolean>(value: unknown, allowed: readonly T[]): T | undefined => {
    if (value === undefined) return undefined
    if (!allowed.includes(value as T)) throw new OctoError('invalid_display_card')
    return value as T
  }

  const walkBlocks = (values: unknown, depth = 1): Record<string, unknown>[] => {
    if (depth > MAX_BLOCK_DEPTH) throw new OctoError('invalid_display_card')
    return checkList(values, 20).map((value): Record<string, unknown> => {
      if (!isPlainObject(value)) throw new OctoError('invalid_display_card')
      const type = Object.getOwnPropertyDescriptor(value, 'type')?.value
      const children = (items: unknown) => walkBlocks(items, depth + 1)
      switch (type) {
        case 'heading': {
          const obj = checkObj(value, ['type', 'text', 'size'])
          return { type, text: checkText(obj['text']), size: checkOpt(obj['size'], ['medium', 'large']) }
        }
        case 'text': {
          const obj = checkObj(value, ['type', 'text'])
          return { type, text: checkText(obj['text']) }
        }
        case 'rich': {
          const obj = checkObj(value, ['type', 'segments'])
          const segments = checkList(obj['segments'], 20).map((seg) => {
            const s = checkObj(seg, ['text', 'bold', 'subtle', 'fontType', 'color'])
            return {
              text: checkText(s['text'], 1000),
              bold: checkOpt(s['bold'], [true, false]),
              subtle: checkOpt(s['subtle'], [true, false]),
              fontType: checkOpt(s['fontType'], ['Default', 'Monospace']),
              color: checkOpt(s['color'], ['default', 'good', 'warning', 'attention', 'accent']),
            }
          })
          assertSafeContent(segments.map((s) => s.text).join(''))
          return { type, segments }
        }
        case 'facts': {
          const obj = checkObj(value, ['type', 'items'])
          return {
            type,
            items: checkList(obj['items'], 20).map((item) => {
              const i = checkObj(item, ['label', 'value'])
              return { label: checkText(i['label'], 160), value: checkText(i['value']) }
            }),
          }
        }
        case 'columns': {
          const obj = checkObj(value, ['type', 'columns'])
          return {
            type,
            columns: checkList(obj['columns'], 4).map((col) => {
              const c = checkObj(col, ['blocks'])
              return { blocks: children(c['blocks']) }
            }),
          }
        }
        case 'table': {
          const obj = checkObj(value, ['type', 'columns', 'rows', 'firstRowAsHeader'])
          const rows = checkList(obj['rows'], 12).map((row) => {
            const r = checkObj(row, ['cells'])
            return {
              cells: checkList(r['cells'], 6).map((cell) => {
                const c = checkObj(cell, ['text', 'blocks'])
                if (Object.hasOwn(c, 'text') === Object.hasOwn(c, 'blocks')) invalid()
                return Object.hasOwn(c, 'text') ? { text: checkText(c['text']) } : { blocks: children(c['blocks']) }
              }),
            }
          })
          const width = rows[0]!.cells.length
          if (rows.some((r) => r.cells.length !== width)) invalid()
          const columns = obj['columns'] === undefined
            ? Array.from({ length: width }, () => ({ width: 1 }))
            : checkList(obj['columns'], 6).map((col) => {
              const c = checkObj(col, ['width'])
              const w = c['width'] === undefined ? 1 : c['width']
              if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0 || w > 100) invalid()
              return { width: w }
            })
          if (columns.length !== width) invalid()
          return { type, rows, columns, firstRowAsHeader: checkOpt(obj['firstRowAsHeader'], [true, false]) ?? true }
        }
        case 'link': {
          const obj = checkObj(value, ['type', 'text', 'url'])
          return { type, text: checkText(obj['text'], 160), url: assertSafeHttpsUrl(checkText(obj['url'], 2048)) }
        }
        case 'group': {
          const obj = checkObj(value, ['type', 'style', 'blocks'])
          return {
            type,
            style: checkOpt(obj['style'], ['default', 'good', 'warning', 'attention', 'emphasis']),
            blocks: children(obj['blocks']),
          }
        }
        case 'collapsible': {
          const obj = checkObj(value, ['type', 'summary', 'blocks', 'actionLabel', 'expandLabel', 'collapseLabel', 'defaultVisible'])
          return {
            type,
            summary: checkText(obj['summary'], 160),
            blocks: children(obj['blocks']),
            actionLabel: obj['actionLabel'] === undefined ? undefined : checkText(obj['actionLabel'], 80),
            expandLabel: obj['expandLabel'] === undefined ? undefined : checkText(obj['expandLabel'], 80),
            collapseLabel: obj['collapseLabel'] === undefined ? undefined : checkText(obj['collapseLabel'], 80),
            defaultVisible: checkOpt(obj['defaultVisible'], [true, false]) ?? false,
          }
        }
        case 'copy': {
          const obj = checkObj(value, ['type', 'label', 'text'])
          return {
            type,
            text: checkText(obj['text'], 4096),
            label: obj['label'] === undefined ? '复制' : checkText(obj['label'], 80),
          }
        }
        default:
          return invalid()
      }
    })
  }

  const root = checkObj(args, ['title', 'blocks'])
  const normalized: NormalizedDisplayCard = {
    ...(root['title'] !== undefined ? { title: checkText(root['title'], 160) } : {}),
    blocks: walkBlocks(root['blocks']),
  }
  if (hasSensitiveContent(allText.join(''))) failCard('display_card_sensitive_content')
  return normalized
}

const escapeLiteral = (value: string): string => value.replace(/[\\[\]<>*_`~]/g, '\\$&')
const textBlock = (text: string, extra: Record<string, unknown> = {}) => ({
  type: 'TextBlock',
  text: escapeLiteral(text),
  wrap: true,
  ...extra,
})

function cardDimensions(value: unknown, depth = -1): { nodes: number; depth: number } {
  if (Array.isArray(value)) {
    return value.map((v) => cardDimensions(v, depth)).reduce(
      (a, b) => ({ nodes: a.nodes + b.nodes, depth: Math.max(a.depth, b.depth) }),
      { nodes: 0, depth },
    )
  }
  if (!value || typeof value !== 'object') return { nodes: 0, depth }
  const child = cardDimensions(Object.values(value), depth + 1)
  return { nodes: (depth === -1 ? 0 : 1) + child.nodes, depth: child.depth }
}

export function renderDisplayCard(
  normalized: NormalizedDisplayCard,
  profile: unknown,
): { readonly frame: Record<string, unknown>; readonly fallbacks: Set<string> } {
  if (!isPlainObject(profile)) throw new OctoError('display_card_unavailable')
  const config = profile['config']
  const profiles = profile['profiles']
  const elems = profile['elements']
  const acts = profile['actions']
  const rawLimits = profile['limits']
  if (
    (profile['enabled'] !== true && profile['enabled'] !== 1)
    || profile['available'] === false
    || !isPlainObject(config)
    || config['card_enabled'] !== true
    || config['display_enabled'] !== true
    || profile['card_version'] !== CARD_VERSION
    || !Array.isArray(profiles)
    || !profiles.includes(DISPLAY_PROFILE)
    || (elems !== undefined && (!Array.isArray(elems) || !elems.includes('TextBlock')))
    || (acts !== undefined && !Array.isArray(acts))
    || (rawLimits !== undefined && !isPlainObject(rawLimits))
  ) {
    throw new OctoError('display_card_unavailable')
  }
  const limits: Record<string, number> = { max_nodes: 200, max_depth: 16, max_payload_bytes: MAX_PAYLOAD_BYTES }
  if (isPlainObject(rawLimits)) {
    for (const key of Object.keys(limits)) {
      const v = rawLimits[key]
      if (v === undefined) continue
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) throw new OctoError('display_card_unavailable')
      limits[key] = Math.min(v, limits[key]!)
    }
  }

  const elements = new Set<string>(Array.isArray(elems) ? (elems as string[]) : ['TextBlock'])
  const actions = new Set<string>(Array.isArray(acts) ? (acts as string[]) : [])
  const fallbacks = new Set<string>()
  let uid = 0
  const can = (block: string, ...typesReq: string[]): boolean => {
    const ok = typesReq.every((t) => (t.startsWith('Action.') ? actions : elements).has(t))
    if (!ok) fallbacks.add(block)
    return ok
  }
  const renderList = (blocks: readonly Record<string, unknown>[]): { elements: Record<string, unknown>[]; plain: string } => {
    const items = blocks.map(renderOne)
    return {
      elements: items.flatMap((i) => i.elements),
      plain: items.map((i) => i.plain).join('\n'),
    }
  }
  const renderOne = (block: Record<string, unknown>): { elements: Record<string, unknown>[]; plain: string } => {
    switch (block['type']) {
      case 'heading': {
        const t = block['text'] as string
        const size = block['size']
        return {
          elements: [textBlock(t, { weight: 'Bolder', ...(size ? { size: size === 'large' ? 'Large' : 'Medium' } : {}) })],
          plain: t,
        }
      }
      case 'text': {
        const t = block['text'] as string
        return { elements: [textBlock(t)], plain: t }
      }
      case 'rich': {
        const segs = block['segments'] as Array<Record<string, unknown>>
        const plain = segs.map((s) => s['text'] as string).join('')
        return can('rich', 'RichTextBlock')
          ? {
            elements: [{
              type: 'RichTextBlock',
              inlines: segs.map((s) => ({
                type: 'TextRun',
                text: s['text'],
                ...(s['bold'] ? { weight: 'Bolder' } : {}),
                ...(s['subtle'] ? { isSubtle: true } : {}),
                ...(s['fontType'] ? { fontType: s['fontType'] } : {}),
                ...(s['color'] ? { color: s['color'] } : {}),
              })),
            }],
            plain,
          }
          : { elements: [textBlock(plain)], plain }
      }
      case 'facts': {
        const items = block['items'] as Array<{ label: string; value: string }>
        const plain = items.map((i) => `${i.label}：${i.value}`).join('\n')
        return can('facts', 'FactSet')
          ? { elements: [{ type: 'FactSet', facts: items.map((i) => ({ title: escapeLiteral(i.label), value: escapeLiteral(i.value) })) }], plain }
          : { elements: [textBlock(plain)], plain }
      }
      case 'columns': {
        const cols = (block['columns'] as Array<{ blocks: Record<string, unknown>[] }>).map((c) => renderList(c.blocks))
        const plain = cols.map((c) => c.plain).join('\n|\n')
        return can('columns', 'ColumnSet')
          ? { elements: [{ type: 'ColumnSet', columns: cols.map((c) => ({ type: 'Column', width: 'stretch', items: c.elements })) }], plain }
          : { elements: [textBlock(plain)], plain }
      }
      case 'table': {
        const rawRows = block['rows'] as Array<{ cells: Array<{ text?: string; blocks?: Record<string, unknown>[] }> }>
        const rows = rawRows.map((r) => r.cells.map((c) =>
          c.blocks ? renderList(c.blocks) : { elements: [textBlock(c.text ?? '')], plain: c.text ?? '' }))
        const plain = rows.map((r) => r.map((c) => c.plain).join(' | ')).join('\n')
        return can('table', 'Table')
          ? {
            elements: [{
              type: 'Table',
              columns: block['columns'],
              firstRowAsHeader: block['firstRowAsHeader'],
              rows: rows.map((r) => ({ type: 'TableRow', cells: r.map((c) => ({ type: 'TableCell', items: c.elements })) })),
            }],
            plain,
          }
          : { elements: [textBlock(plain)], plain }
      }
      case 'link': {
        const text = block['text'] as string
        const url = block['url'] as string
        const plain = `${text}：${url}`
        return can('link', 'ActionSet', 'Action.OpenUrl')
          ? { elements: [{ type: 'ActionSet', actions: [{ type: 'Action.OpenUrl', title: text, url }] }], plain }
          : { elements: [textBlock(plain)], plain }
      }
      case 'group': {
        const inner = renderList(block['blocks'] as Record<string, unknown>[])
        return can('group', 'Container')
          ? { elements: [{ type: 'Container', items: inner.elements, ...(block['style'] ? { style: block['style'] } : {}) }], plain: inner.plain }
          : { elements: inner.elements, plain: inner.plain }
      }
      case 'collapsible': {
        const summary = block['summary'] as string
        const inner = renderList(block['blocks'] as Record<string, unknown>[])
        const plain = `${summary}\n${inner.plain}`
        if (!can('collapsible', 'Container', 'ColumnSet', 'ActionSet', 'Action.ToggleVisibility')) {
          return { elements: [textBlock(summary, { weight: 'Bolder' }), ...inner.elements], plain }
        }
        const detailId = `dsh_display_detail_${uid++}`
        const expandId = `dsh_display_expand_${uid++}`
        const collapseId = `dsh_display_collapse_${uid++}`
        const defaultVisible = Boolean(block['defaultVisible'])
        const expandLabel = (block['expandLabel'] ?? block['actionLabel'] ?? '展开') as string
        const collapseLabel = (block['collapseLabel'] ?? '收起') as string
        const toggle = (tid: string, visible: boolean, title: string, expanded: boolean) => ({
          type: 'ActionSet',
          id: tid,
          isVisible: visible,
          actions: [{
            type: 'Action.ToggleVisibility',
            title,
            targetElements: [
              { elementId: detailId, isVisible: expanded },
              { elementId: expandId, isVisible: !expanded },
              { elementId: collapseId, isVisible: expanded },
            ],
          }],
        })
        return {
          elements: [
            {
              type: 'ColumnSet',
              columns: [
                { type: 'Column', width: 'stretch', items: [textBlock(summary, { weight: 'Bolder' })] },
                {
                  type: 'Column',
                  width: 'auto',
                  items: [
                    toggle(expandId, !defaultVisible, expandLabel, true),
                    toggle(collapseId, defaultVisible, collapseLabel, false),
                  ],
                },
              ],
            },
            { type: 'Container', id: detailId, isVisible: defaultVisible, items: inner.elements },
          ],
          plain,
        }
      }
      case 'copy': {
        const text = block['text'] as string
        const label = block['label'] as string
        return can('copy', 'ActionSet', 'Action.CopyToClipboard')
          ? { elements: [textBlock(text), { type: 'ActionSet', actions: [{ type: 'Action.CopyToClipboard', title: label, text }] }], plain: text }
          : { elements: [textBlock(text)], plain: text }
      }
      default:
        return { elements: [], plain: '' }
    }
  }

  const content = renderList(normalized.blocks)
  const body = [...(normalized.title ? [textBlock(normalized.title, { weight: 'Bolder' })] : []), ...content.elements]
  const frame: Record<string, unknown> = {
    profile: DISPLAY_PROFILE,
    card_version: CARD_VERSION,
    card: { type: 'AdaptiveCard', version: CARD_VERSION, body },
    plain: [normalized.title, content.plain].filter(Boolean).join('\n'),
  }
  const fits = (): boolean => {
    const dim = cardDimensions(frame['card'])
    return dim.nodes <= limits['max_nodes']!
      && dim.depth <= limits['max_depth']!
      && utf8Bytes(JSON.stringify({ type: 17, ...frame })) <= limits['max_payload_bytes']!
  }
  if (!fits()) {
    (frame['card'] as Record<string, unknown>)['body'] = [textBlock(frame['plain'] as string)]
    fallbacks.add('limits')
    if (!fits()) throw new OctoError('display_card_limits_exceeded')
  }
  return { frame, fallbacks }
}

export function assertEditableDisplayCard(payload: unknown): void {
  if (!exactShape(payload, ['type', 'profile', 'card_version', 'card', 'plain', 'render_profile', 'space_id', 'visibles'])) {
    throw new OctoError('display_card_message_required')
  }
  const cardObj = payload['card']
  if (
    payload['type'] !== 17
    || payload['profile'] !== DISPLAY_PROFILE
    || payload['card_version'] !== CARD_VERSION
    || (payload['render_profile'] !== undefined && payload['render_profile'] !== 'octo-chat/v1')
    || !exactShape(cardObj, ['type', 'version', 'body'])
    || cardObj['type'] !== 'AdaptiveCard'
    || cardObj['version'] !== CARD_VERSION
    || !Array.isArray(cardObj['body'])
    || !(cardObj['body'] as unknown[]).length
    || (payload['plain'] !== undefined && typeof payload['plain'] !== 'string')
  ) {
    throw new OctoError('display_card_message_required')
  }
  const allowedFields: Readonly<Record<string, readonly string[]>> = {
    TextBlock: ['text', 'wrap', 'weight', 'size'],
    RichTextBlock: ['inlines'],
    TextRun: ['text', 'weight', 'isSubtle', 'fontType', 'color'],
    FactSet: ['facts'],
    ColumnSet: ['columns'],
    Column: ['width', 'items'],
    Table: ['columns', 'firstRowAsHeader', 'rows'],
    TableRow: ['cells'],
    TableCell: ['items'],
    Container: ['items', 'style', 'id', 'isVisible'],
    ActionSet: ['actions', 'id', 'isVisible'],
    'Action.OpenUrl': ['title', 'url'],
    'Action.ToggleVisibility': ['title', 'targetElements'],
    'Action.CopyToClipboard': ['title', 'text'],
  }
  let nodes = 0
  let size = 0
  const walk = (value: unknown, depth = 0): void => {
    if (depth > 24 || ++nodes > 2000) throw new OctoError('display_card_message_required')
    if (typeof value === 'string') {
      size += utf8Bytes(value)
      if (size > MAX_PAYLOAD_BYTES || /(?:DSH (?:回复进度|等待你的回答|等待你的批准|等待你审批方案|等待批准：|提问回执)|回复进度)/u.test(value)) {
        throw new OctoError('display_card_message_required')
      }
    } else if (Array.isArray(value)) {
      if (value.length > 200) throw new OctoError('display_card_message_required')
      for (const item of value) walk(item, depth + 1)
    } else if (value && typeof value === 'object') {
      const obj = value as Record<string, unknown>
      const t = obj['type']
      const keys = t === undefined
        ? ['title', 'value', 'width', 'elementId', 'isVisible']
        : (typeof t === 'string' && Object.hasOwn(allowedFields, t) ? allowedFields[t] : undefined)
      if (!keys || !exactShape(obj, t === undefined ? keys : ['type', ...keys])) {
        throw new OctoError('display_card_message_required')
      }
      for (const item of Object.values(obj)) walk(item, depth + 1)
    } else if (value !== null && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new OctoError('display_card_message_required')
    }
  }
  walk(cardObj['body'])
  if (payload['plain'] !== undefined) walk(payload['plain'])
}

export function normalizeRichtextBlocks(blocks: unknown): Record<string, unknown>[] {
  if (!Array.isArray(blocks) || !blocks.length || blocks.length > 20) throw new OctoError('invalid_richtext')
  let total = 0
  const texts: string[] = []
  const checkText = (value: unknown, max: number): string => {
    if (
      typeof value !== 'string'
      || value.length > max
      || !value.trim()
      || CONTROL_RE.test(value)
      || utf8Bytes(value) > max
      || (total += utf8Bytes(value)) > MAX_CONTENT_BYTES
    ) {
      throw new OctoError('invalid_richtext')
    }
    assertSafeContent(value)
    texts.push(value)
    return value
  }
  const content: Record<string, unknown>[] = Array.from(blocks, (block) => {
    if (exactShape(block, ['type', 'text']) && block['type'] === 'text') {
      return { type: 'text', text: checkText(block['text'], 4000) }
    }
    if (
      !exactShape(block, ['type', 'url', 'width', 'height', 'name', 'size'])
      || block['type'] !== 'image'
      || typeof block['width'] !== 'number' || !Number.isSafeInteger(block['width']) || block['width'] <= 0 || block['width'] > 16384
      || typeof block['height'] !== 'number' || !Number.isSafeInteger(block['height']) || block['height'] <= 0 || block['height'] > 16384
      || (block['size'] !== undefined && (typeof block['size'] !== 'number' || !Number.isSafeInteger(block['size']) || block['size'] < 0 || block['size'] > 20 * 1024 * 1024))
    ) {
      throw new OctoError('invalid_richtext')
    }
    return {
      type: 'image',
      url: assertSafeHttpsUrl(checkText(block['url'], 2048)),
      width: block['width'],
      height: block['height'],
      ...(block['name'] !== undefined ? { name: checkText(block['name'], 160) } : {}),
      ...(block['size'] !== undefined ? { size: block['size'] } : {}),
    }
  })
  if (hasSensitiveContent(texts.join(''))) failCard('display_card_sensitive_content')
  if (utf8Bytes(JSON.stringify({ type: 14, content })) > MAX_PAYLOAD_BYTES) failCard('invalid_richtext')
  return content
}

// --- Registry Cards (template-ref/v1) ---

export class RegistryCardError extends Error {
  readonly code: string

  constructor(code: string) {
    super(code)
    this.name = 'RegistryCardError'
    this.code = code
  }
}

const regFail = (code: string): never => { throw new RegistryCardError(code) }
const ID_PATTERN = /^[a-z][a-z0-9_.-]{0,127}$/
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
const TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const DATA_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const RESERVED_REG_KEYS = new Set([
  'proto', 'constructor', 'prototype', 'tojson', 'card', 'cardversion', 'profile',
  'renderprofile', 'plain', 'metadata', 'octo', 'template', 'templateref', 'catalogprovenance',
  'provenance', 'principaltype', 'principalid', 'spaceid', 'onbehalfof', 'actualsenderuid',
  'fromuid', 'senderuid', 'robotid', 'botuid', 'channelid', 'channeltype', 'messageid',
  'messageseq', 'clientmsgno', 'cardseq', 'expectedcardseq', 'contentedit', 'transient',
  'reply', 'mention', 'visibles', 'event', 'type', 'action', 'actions', 'actiontype', 'actiondata', 'submit',
  'submitactions', 'selectaction', 'callback', 'scope', 'interactionscope', 'owner',
  'reasoningid', 'runid', 'sessionid', 'grantoruid', 'grantid', 'interactionid',
  'html', 'srcset', 'image', 'icon', 'avatar', 'backgroundimage',
])
const LINK_TEXT_RE = /:\/\/|\/\/|(?:^|[^A-Za-z0-9])(?:https?|ftp|data|javascript|vbscript|file|mailto|tel|blob|sms|about)\s*:|\bwww\.|\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b|[<][A-Za-z!/?]|\]\s*(?:\(|:)/iu

const isReservedRegKey = (key: string): boolean => {
  const compact = key.toLowerCase().replace(/[_.-]/g, '')
  return !DATA_KEY_RE.test(key)
    || RESERVED_REG_KEYS.has(compact)
    || compact.startsWith('obo')
    || compact.startsWith('callback')
    || /(?:url|uri|href|link|src|endpoint|scopes?)$/.test(compact)
}

const isToken = (v: unknown): v is string => typeof v === 'string' && TOKEN_PATTERN.test(v)
const isSuccess = (raw: unknown): raw is Record<string, unknown> =>
  isPlainObject(raw) && raw['error'] == null && raw['ok'] !== false
  && (raw['status'] === undefined || [0, 1, 2, 3, 200].includes(raw['status'] as number))
const sameRef = (a: { id: string; version: string } | undefined, b: { id: string; version: string }): boolean =>
  a?.id === b.id && a?.version === b.version

interface TemplateRef { readonly id: string; readonly version: string }
interface RegView { readonly name: string; readonly states: string[]; readonly wire_profile: string; readonly submit_actions: string[]; writable: boolean }
interface RegTemplate { readonly id: string; readonly version: string; readonly available: boolean; readonly reserved: boolean; readonly views: RegView[] }
export interface RegCatalog { readonly available: boolean; readonly wire?: string; readonly templates: RegTemplate[]; readonly max_request_bytes?: number }

function parseRef(value: unknown, code = 'invalid_registry_arguments'): TemplateRef {
  if (!exactShape(value, ['id', 'version'])) throw new RegistryCardError(code)
  const id = value['id']
  const version = value['version']
  if (typeof id !== 'string' || !ID_PATTERN.test(id) || typeof version !== 'string' || version.length > 64 || !VERSION_PATTERN.test(version)) {
    throw new RegistryCardError(code)
  }
  return { id, version }
}

function normalizeRegData(input: unknown, state: string): Record<string, unknown> {
  if (!isPlainObject(input) || types.isProxy(input)) throw new RegistryCardError('invalid_registry_arguments')
  let nodes = 0
  let bytes = 0
  const spend = (val: unknown): void => {
    if (typeof val === 'string' && (val.length > MAX_CONTENT_BYTES || utf8Bytes(val) > MAX_CONTENT_BYTES)) {
      throw new RegistryCardError('invalid_registry_arguments')
    }
    bytes += utf8Bytes(JSON.stringify(val))
    if (bytes > MAX_PAYLOAD_BYTES) throw new RegistryCardError('invalid_registry_arguments')
  }
  const copy = (val: unknown, depth: number): unknown => {
    if (++nodes > MAX_REG_NODES || depth > MAX_REG_DEPTH) throw new RegistryCardError('invalid_registry_arguments')
    if (val === null || typeof val === 'boolean' || typeof val === 'number') {
      if (typeof val === 'number' && (!Number.isFinite(val) || (Number.isInteger(val) && !Number.isSafeInteger(val)))) {
        throw new RegistryCardError('invalid_registry_arguments')
      }
      spend(val)
      return val
    }
    if (typeof val === 'string') {
      spend(val)
      if (!val.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(val) || LINK_TEXT_RE.test(val)) {
        throw new RegistryCardError('invalid_registry_arguments')
      }
      return val
    }
    if (types.isProxy(val)) throw new RegistryCardError('invalid_registry_arguments')
    if (Array.isArray(val)) {
      if (Object.getPrototypeOf(val) !== Array.prototype || val.length > MAX_REG_NODES - nodes) {
        throw new RegistryCardError('invalid_registry_arguments')
      }
      return val.map((item) => copy(item, depth + 1))
    }
    if (!isPlainObject(val)) throw new RegistryCardError('invalid_registry_arguments')
    const out = Object.create(null) as Record<string, unknown>
    for (const key of Reflect.ownKeys(val)) {
      if (typeof key !== 'string' || isReservedRegKey(key)) throw new RegistryCardError('invalid_registry_arguments')
      const desc = Object.getOwnPropertyDescriptor(val, key)
      if (!desc?.enumerable || !Object.hasOwn(desc, 'value')) throw new RegistryCardError('invalid_registry_arguments')
      spend(key)
      out[key] = copy(desc.value, depth + 1)
    }
    return out
  }
  const data = copy(input, 0) as Record<string, unknown>
  if (!Object.hasOwn(data, 'state') || data['state'] !== state) throw new RegistryCardError('invalid_registry_arguments')
  return data
}

const tokenList = (value: unknown, max: number): value is string[] =>
  Array.isArray(value) && value.length <= max && value.every(isToken) && new Set(value).size === value.length

function parseCatalog(raw: unknown): RegCatalog {
  const unavailable: RegCatalog = { available: false, templates: [] }
  if (!isSuccess(raw) || (raw['available'] !== undefined && raw['available'] !== true)) return unavailable
  if ((raw['enabled'] !== true && raw['enabled'] !== 1) || raw['card_version'] !== CARD_VERSION) return unavailable
  const config = raw['config']
  const templating = raw['templating']
  const profiles = raw['profiles']
  if (
    !isPlainObject(config)
    || config['card_enabled'] !== true
    || typeof config['display_enabled'] !== 'boolean'
    || typeof config['interaction_enabled'] !== 'boolean'
    || (config['interaction_enabled'] && !config['display_enabled'])
    || typeof config['reasoning_enabled'] !== 'boolean'
    || !Array.isArray(profiles) || profiles.length > 16 || new Set(profiles).size !== profiles.length
    || !isPlainObject(templating) || templating['supported'] !== true || templating['wire'] !== WIRE
    || !Array.isArray(templating['templates']) || templating['templates'].length > 64
  ) {
    return unavailable
  }
  let reasoningRef: TemplateRef | undefined
  try {
    if (config['reasoning_enabled']) reasoningRef = parseRef(config['reasoning_template_ref'])
    else if (config['reasoning_template_ref'] !== null) return unavailable
  } catch {
    return unavailable
  }
  const rawLimit = isPlainObject(raw['limits']) ? raw['limits']['max_payload_bytes'] : undefined
  if (rawLimit !== undefined && (typeof rawLimit !== 'number' || !Number.isSafeInteger(rawLimit) || rawLimit < 1)) {
    return unavailable
  }
  const seenRefs = new Set<string>()
  const idCounts = new Map<string, number>()
  const templates: RegTemplate[] = []
  for (const tpl of templating['templates']) {
    if (!isPlainObject(tpl) || !Array.isArray(tpl['views']) || !tpl['views'].length || tpl['views'].length > 16) {
      return unavailable
    }
    let parsedRef: TemplateRef
    try {
      parsedRef = parseRef({ id: tpl['id'], version: tpl['version'] })
    } catch {
      return unavailable
    }
    const key = `${parsedRef.id}@${parsedRef.version}`
    if (seenRefs.has(key)) return unavailable
    seenRefs.add(key)
    idCounts.set(parsedRef.id, (idCounts.get(parsedRef.id) ?? 0) + 1)
    const reserved = parsedRef.id === REASONING_TEMPLATE || parsedRef.id === reasoningRef?.id
    const available = tpl['available'] !== false
    const seenNames = new Set<string>()
    const seenStates = new Set<string>()
    const views: RegView[] = []
    for (const view of tpl['views']) {
      if (
        !isPlainObject(view) || !isToken(view['name']) || seenNames.has(view['name'])
        || typeof view['wire_profile'] !== 'string' || !tokenList(view['states'], 32) || !view['states'].length
        || view['states'].some((st) => seenStates.has(st)) || !tokenList(view['submit_actions'], 32)
      ) {
        return unavailable
      }
      seenNames.add(view['name'])
      view['states'].forEach((st) => seenStates.add(st))
      const writable = available && !reserved && Boolean(config['display_enabled'])
        && profiles.includes(DISPLAY_PROFILE) && view['wire_profile'] === DISPLAY_PROFILE && view['submit_actions'].length === 0
      if (view['wire_profile'] === DISPLAY_PROFILE || view['wire_profile'] === INTERACTIVE_PROFILE) {
        views.push({
          name: view['name'],
          states: [...view['states']],
          wire_profile: view['wire_profile'],
          submit_actions: [...view['submit_actions']],
          writable,
        })
      }
    }
    templates.push({ id: parsedRef.id, version: parsedRef.version, available, reserved, views })
  }
  for (const tpl of templates) {
    if ((idCounts.get(tpl.id) ?? 0) > 1) {
      for (const view of tpl.views) view.writable = false
    }
  }
  if (reasoningRef && !templates.some((t) => sameRef(t, reasoningRef!))) return unavailable
  const maxBytes = typeof rawLimit === 'number' ? Math.min(rawLimit, MAX_PAYLOAD_BYTES) : MAX_PAYLOAD_BYTES
  const catalog: RegCatalog = { available: true, wire: WIRE, templates, max_request_bytes: maxBytes }
  return utf8Bytes(JSON.stringify(catalog)) <= MAX_PAYLOAD_BYTES ? catalog : unavailable
}

const REG_READ_ERRORS = new Set([
  'api_invalid_request', 'api_authentication_failed', 'api_permission_denied', 'api_not_found',
  'api_method_not_allowed', 'api_rate_limited', 'api_disabled', 'api_unsupported', 'api_unavailable', 'api_server_error',
])
const REG_REFUSED = new Set([
  'api_invalid_request', 'api_authentication_failed', 'api_permission_denied', 'api_not_found',
  'api_method_not_allowed', 'api_conflict', 'api_rate_limited', 'api_disabled', 'api_unsupported',
])

const errCodeOf = (error: unknown): string | undefined =>
  error instanceof OctoError
    ? apiErrorCode(error)
    : error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : undefined

async function readCatalog(call: (p: string, b: unknown, s: AbortSignal) => Promise<unknown>, signal: AbortSignal): Promise<RegCatalog> {
  try {
    const raw = await call('/v1/bot/card/profile', undefined, signal)
    if (signal.aborted) throw new RegistryCardError('registry_aborted')
    return parseCatalog(raw)
  } catch (error) {
    if (error instanceof RegistryCardError) throw error
    if (signal.aborted) throw new RegistryCardError('registry_aborted')
    const code = errCodeOf(error)
    if (code === 'api_not_found') return { available: false, templates: [] }
    throw new RegistryCardError(code && REG_READ_ERRORS.has(code) ? code : 'registry_profile_unavailable')
  }
}

function requireWritable(catalog: RegCatalog, templateRef: TemplateRef, state: string): void {
  if (!catalog.available) throw new RegistryCardError('registry_profile_unavailable')
  const tpl = catalog.templates.find((t) => sameRef(t, templateRef))
  if (tpl?.reserved) throw new RegistryCardError('registry_card_reserved')
  const view = tpl?.views.find((v) => v.states.includes(state))
  if (!tpl?.available || !view) throw new RegistryCardError('registry_card_not_advertised')
  if (!view.writable) throw new RegistryCardError('registry_card_read_only')
}

async function checkRegAuth(authorize: (signal: AbortSignal) => Promise<boolean>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) regFail('registry_aborted')
  let allowed = false
  try {
    allowed = await authorize(signal)
  } catch {
    allowed = false
  }
  if (signal.aborted) regFail('registry_aborted')
  if (allowed !== true) regFail('registry_access_denied')
}

export async function discoverRegistryCards(opts: {
  readonly call: (p: string, b: unknown, s: AbortSignal) => Promise<unknown>
  readonly authorize: (s: AbortSignal) => Promise<boolean>
  readonly signal: AbortSignal
}): Promise<RegCatalog> {
  const active = AbortSignal.any([opts.signal, AbortSignal.timeout(15_000)])
  await checkRegAuth(opts.authorize, active)
  const catalog = await readCatalog(opts.call, active)
  await checkRegAuth(opts.authorize, active)
  return catalog
}

export async function sendRegistryCard(opts: {
  readonly call: (p: string, b: unknown, s: AbortSignal) => Promise<unknown>
  readonly authorize: (s: AbortSignal) => Promise<boolean>
  readonly route: { readonly channel_id: string; readonly channel_type: number }
  readonly args: { readonly template_ref: unknown; readonly state: string; readonly data?: unknown }
  readonly signal: AbortSignal
}): Promise<Record<string, unknown>> {
  const active = AbortSignal.any([opts.signal, AbortSignal.timeout(15_000)])
  const templateRef = parseRef(opts.args.template_ref)
  if (templateRef.id === REASONING_TEMPLATE) regFail('registry_card_reserved')
  if (!isToken(opts.args.state)) regFail('invalid_registry_arguments')
  const data = normalizeRegData(opts.args.data, opts.args.state)
  await checkRegAuth(opts.authorize, active)
  const catalog = await readCatalog(opts.call, active)
  requireWritable(catalog, templateRef, opts.args.state)
  const body = { ...opts.route, payload: { type: 17, template_ref: templateRef, state: opts.args.state, data } }
  if (utf8Bytes(JSON.stringify(body)) > (catalog.max_request_bytes ?? MAX_PAYLOAD_BYTES)) {
    regFail('invalid_registry_arguments')
  }
  await checkRegAuth(opts.authorize, active)
  let raw: unknown
  try {
    raw = await opts.call('/v1/bot/sendMessage', body, active)
  } catch (error) {
    const code = errCodeOf(error)
    if (code && REG_REFUSED.has(code)) regFail(code)
    regFail('registry_delivery_unconfirmed')
  }
  const messageId = isSuccess(raw) ? decimalId(raw['message_id']) : undefined
  if (!messageId) regFail('registry_delivery_unconfirmed')
  return {
    ok: true,
    message_id: messageId,
    card_seq: 0,
    requiresFinalSummary: true,
    ...(active.aborted || (isPlainObject(raw) && raw['authority_changed'] === true) ? { authority_changed: true } : {}),
  }
}

function readSourceFrame(value: unknown, original = false): Record<string, unknown> {
  try {
    let text = typeof value === 'string' ? value : JSON.stringify(value)
    if (typeof text !== 'string' || text.length > MAX_FRAME_BYTES || utf8Bytes(text) > MAX_FRAME_BYTES) {
      throw new RegistryCardError('registry_source_unavailable')
    }
    if (original && typeof value === 'string' && !text.trimStart().startsWith('{')) {
      if (text.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new RegistryCardError('registry_source_unavailable')
      text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(text, 'base64'))
    }
    const parsed = JSON.parse(text) as unknown
    if (isPlainObject(parsed)) return parsed
  } catch {
    // Discard details.
  }
  throw new RegistryCardError('registry_source_unavailable')
}

function validateSourceFrame(frame: Record<string, unknown>, wanted: TemplateRef, botUid: string): Record<string, unknown> {
  const code = 'registry_source_unavailable'
  const marker = parseRef(frame['template_ref'], code)
  const card = frame['card']
  const meta = isPlainObject(card) && isPlainObject(card['metadata']) ? card['metadata']['octo'] : undefined
  const tplMeta = isPlainObject(meta) ? meta['template'] : undefined
  if (
    frame['type'] !== 17
    || frame['card_version'] !== CARD_VERSION
    || frame['profile'] !== DISPLAY_PROFILE
    || !isPlainObject(card) || card['type'] !== 'AdaptiveCard'
    || !sameRef(marker, wanted)
    || !sameRef(parseRef(tplMeta, code), marker)
    || frame['event'] != null
    || (frame['transient'] !== undefined && frame['transient'] !== false)
    || (frame['space_id'] != null && (!validUid(frame['space_id']) || (frame['space_id'] as string).trim() !== frame['space_id']))
  ) {
    regFail(code)
  }
  if (Object.hasOwn(frame, 'catalog_provenance')) {
    const prov = frame['catalog_provenance']
    if (
      !exactShape(prov, ['version', 'principal_type', 'principal_id', 'space_id'])
      || prov['version'] !== 1
      || prov['principal_type'] !== 'bot'
      || prov['principal_id'] !== botUid
      || typeof prov['space_id'] !== 'string'
      || (prov['space_id'] !== '' && prov['space_id'] !== frame['space_id'])
    ) {
      regFail(code)
    }
  }
  return frame
}

export async function editRegistryCard(opts: {
  readonly call: (p: string, b: unknown, s: AbortSignal) => Promise<unknown>
  readonly authorize: (s: AbortSignal) => Promise<boolean>
  readonly readSource: (messageId: string, s: AbortSignal) => Promise<unknown>
  readonly route: { readonly channel_id: string; readonly channel_type: number }
  readonly botUid: string
  readonly args: { readonly template_ref: unknown; readonly state: string; readonly data?: unknown; readonly message_id: string; readonly expected_card_seq?: number }
  readonly signal: AbortSignal
}): Promise<Record<string, unknown>> {
  const active = AbortSignal.any([opts.signal, AbortSignal.timeout(15_000)])
  const templateRef = parseRef(opts.args.template_ref)
  if (templateRef.id === REASONING_TEMPLATE) regFail('registry_card_reserved')
  if (!isToken(opts.args.state)) regFail('invalid_registry_arguments')
  const data = normalizeRegData(opts.args.data, opts.args.state)
  const messageId = decimalId(opts.args.message_id)
  if (!messageId) throw new RegistryCardError('invalid_registry_arguments')
  if (opts.route.channel_type === 1 ? (!validUid(opts.route.channel_id) || opts.route.channel_id.includes('@')) : !ruleScope(opts.route.channel_type, opts.route.channel_id)) {
    regFail('invalid_registry_context')
  }

  const snapshot = async () => {
    let raw: unknown
    try {
      raw = await opts.readSource(messageId, active)
    } catch (error) {
      if (active.aborted) throw new RegistryCardError('registry_aborted')
      const code = errCodeOf(error)
      throw new RegistryCardError(code && REG_READ_ERRORS.has(code) ? code : 'registry_source_unavailable')
    }
    if (!isPlainObject(raw)) throw new RegistryCardError('registry_source_unavailable')
    const ids = opts.route.channel_type === 1
      ? [opts.route.channel_id, `${opts.route.channel_id}@${opts.botUid}`, `${opts.botUid}@${opts.route.channel_id}`]
      : [opts.route.channel_id]
    if (
      decimalId(raw['message_id']) !== messageId
      || !channelSequence(raw['message_seq'])
      || raw['channel_type'] !== opts.route.channel_type
      || !ids.includes(raw['channel_id'] as string)
      || raw['from_uid'] !== opts.botUid
    ) {
      throw new RegistryCardError('registry_source_unavailable')
    }
    const edits: Record<string, unknown>[] = []
    for (const part of [raw, raw['extra'], raw['message_extra']]) {
      if (part == null) continue
      if (!isPlainObject(part)) throw new RegistryCardError('registry_source_unavailable')
      if (['revoke', 'revoked', 'is_deleted', 'is_mutual_deleted'].some((k) => part[k] != null && part[k] !== false && part[k] !== 0)) {
        throw new RegistryCardError('registry_source_unavailable')
      }
      if (part !== raw && part['content_edit'] != null && part['content_edit'] !== '') {
        edits.push(readSourceFrame(part['content_edit']))
      }
    }
    const original = validateSourceFrame(readSourceFrame(raw['payload'], true), templateRef, opts.botUid)
    if (Object.hasOwn(original, 'card_seq')) throw new RegistryCardError('registry_source_unavailable')
    if (edits.length > 1 && !isDeepStrictEqual(edits[0], edits[1])) throw new RegistryCardError('registry_source_unavailable')
    const effective = edits.length ? validateSourceFrame(edits[0]!, templateRef, opts.botUid) : original
    const effSeq = effective['card_seq']
    if (effective['space_id'] !== original['space_id'] || (edits.length && (typeof effSeq !== 'number' || !Number.isSafeInteger(effSeq) || effSeq < 1 || effective['visibles'] != null))) {
      throw new RegistryCardError('registry_source_unavailable')
    }
    return { messageSeq: raw['message_seq'] as number, cardSeq: edits.length ? (effSeq as number) : 0, original, effective }
  }

  await checkRegAuth(opts.authorize, active)
  requireWritable(await readCatalog(opts.call, active), templateRef, opts.args.state)
  const before = await snapshot()
  if ((opts.args.expected_card_seq !== undefined && before.cardSeq !== opts.args.expected_card_seq) || before.cardSeq >= Number.MAX_SAFE_INTEGER) {
    regFail('registry_revision_conflict')
  }
  await checkRegAuth(opts.authorize, active)
  const latest = await snapshot()
  if (!isDeepStrictEqual(before, latest)) regFail('registry_revision_conflict')
  const catalog = await readCatalog(opts.call, active)
  requireWritable(catalog, templateRef, opts.args.state)
  const card_seq = before.cardSeq + 1
  const body = { ...opts.route, message_id: messageId, template_ref: templateRef, state: opts.args.state, data, card_seq }
  if (utf8Bytes(JSON.stringify(body)) > (catalog.max_request_bytes ?? MAX_PAYLOAD_BYTES)) {
    regFail('invalid_registry_arguments')
  }
  await checkRegAuth(opts.authorize, active)
  let raw: unknown
  try {
    raw = await opts.call('/v1/bot/message/edit', body, active)
  } catch (error) {
    const code = errCodeOf(error)
    if (code && REG_REFUSED.has(code)) regFail(code)
    regFail('registry_delivery_unconfirmed')
  }
  if (!isSuccess(raw) || raw['status'] !== 200) regFail('registry_delivery_unconfirmed')
  return {
    ok: true,
    message_id: messageId,
    card_seq,
    requiresFinalSummary: true,
    ...(active.aborted || (isPlainObject(raw) && raw['authority_changed'] === true) ? { authority_changed: true } : {}),
  }
}
