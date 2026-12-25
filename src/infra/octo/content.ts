/**
 * Octo message payload normalizer.
 * Keeps the current message's body strictly separate from quoted material for
 * admission, mention, and slash-command decisions.
 */
import { normalizeAttachment, type NormalizedAttachment } from './media.ts'
import { isPlainObject } from './primitives.ts'
import {
  CURRENT_MESSAGE_START,
  octoQuoteMedia,
  octoQuotePart,
  QUOTE_TEXT_BYTES,
  readOctoQuote,
  type OctoQuoteMediaDescriptor,
  type OctoQuoteMeta,
} from './quote.ts'

const MAX_TEXT_BYTES = 7600
const MAX_NODES = 96
const MAX_FILES = 8

const MEDIA_TYPES: Readonly<Record<string, number>> = {
  image: 2,
  gif: 3,
  voice: 4,
  audio: 4,
  video: 5,
  file: 8,
  attachment: 8,
}

const MEDIA_LABELS: Readonly<Record<number, string>> = {
  2: '图片',
  3: '动图',
  4: '语音',
  5: '视频',
  8: '文件',
}

export interface ContentPart {
  text?: string
  readonly media?: number
  readonly quoted?: boolean
  readonly octoQuote?: OctoQuoteMeta
}

export interface NormalizedContent {
  readonly text: string
  readonly attachment?: NormalizedAttachment
  readonly attachments?: readonly NormalizedAttachment[]
  readonly parts?: readonly ContentPart[]
}

export interface NormalizedHistoryQuote {
  readonly text: string
  readonly media: readonly OctoQuoteMediaDescriptor[]
  readonly truncated: boolean
}

const clean = (value: unknown): string =>
  typeof value === 'string' ? value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '') : ''

const short = (value: unknown, length: number): string =>
  Array.from(clean(value).replace(/\s+/gu, ' ').trim()).slice(0, length).join('')

const coord = (value: unknown, limit: number): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit ? value : undefined

export function normalizeOctoContent(
  payload: unknown,
  options: { readonly allowFiles?: boolean; readonly historyQuote?: true },
): NormalizedHistoryQuote | undefined
export function normalizeOctoContent(
  payload: unknown,
  options?: { readonly allowFiles?: boolean; readonly historyQuote?: false },
): NormalizedContent | undefined
export function normalizeOctoContent(
  payload: unknown,
  options: { readonly allowFiles?: boolean; readonly historyQuote?: boolean } = {},
): NormalizedContent | NormalizedHistoryQuote | undefined {
  const allowFiles = options.allowFiles === true
  const historyQuote = options.historyQuote === true
  if (
    !isPlainObject(payload)
    || typeof payload['type'] !== 'number'
    || !Number.isInteger(payload['type'])
    || (Object.hasOwn(MEDIA_LABELS, payload['type']) && !allowFiles && !clean(payload['content']).trim())
  ) {
    return undefined
  }

  const body: ContentPart[] = []
  const quote: ContentPart[] = []
  const attachments: NormalizedAttachment[] = []
  const sources = new Map<string, number>()
  const quotedMedia: OctoQuoteMediaDescriptor[] = []
  const historyMedia: OctoQuoteMediaDescriptor[] | undefined = historyQuote ? [] : undefined
  let remaining = MAX_TEXT_BYTES
  let visited = 0
  let truncated = false

  const append = (parts: ContentPart[], value: unknown): void => {
    let text = ''
    for (const rune of clean(value)) {
      const size = Buffer.byteLength(rune)
      if (size > remaining) {
        truncated = true
        break
      }
      remaining -= size
      text += rune
    }
    if (!text) return
    const tail = parts.at(-1)
    if (tail && typeof tail.text === 'string') {
      tail.text += text
    } else {
      parts.push({ text })
    }
  }

  const handleMedia = (parts: ContentPart[], candidate: Record<string, unknown>): void => {
    const typeNum = candidate['type'] as number
    const label = MEDIA_LABELS[typeNum] ?? '附件'
    const descriptions = parts === quote ? quotedMedia : historyMedia
    const item = allowFiles || descriptions ? normalizeAttachment(candidate) : undefined
    const describe = (status: string): void => {
      if (descriptions?.length === MAX_FILES) {
        truncated = true
      } else if (descriptions) {
        descriptions.push(octoQuoteMedia(typeNum, status, item, candidate['name']))
        if (parts === quote) append(parts, `【引用附件 ${descriptions.length}】`)
      }
    }
    if (!allowFiles) {
      describe(historyQuote ? 'metadata_only' : 'attachments_disabled')
      if (parts !== quote) append(parts, `【${label}：账号未启用附件】`)
      return
    }
    if (!item) {
      describe('unavailable')
      if (parts !== quote) append(parts, `【${label}：附件不可用】`)
      return
    }
    let mediaIndex = sources.get(item.url)
    if (mediaIndex === undefined) {
      if (attachments.length >= MAX_FILES) {
        describe('omitted')
        if (parts !== quote) append(parts, '【其余附件已省略】')
        return
      }
      mediaIndex = attachments.length
      attachments.push(item)
      sources.set(item.url, mediaIndex)
    }
    if (body.some((p) => p.media === mediaIndex) || quote.some((p) => p.media === mediaIndex)) {
      describe('duplicate')
      if (parts !== quote) append(parts, `【重复${label}】`)
      return
    }
    describe('attachment')
    parts.push(parts === quote ? { media: mediaIndex, quoted: true } : { media: mediaIndex })
  }

  const visit = (parts: ContentPart[], value: unknown, depth = 0): void => {
    if (!isPlainObject(value) || typeof value['type'] !== 'number' || !Number.isInteger(value['type'])) return
    if (depth > 3 || ++visited > MAX_NODES || remaining <= 0) {
      truncated = true
      return
    }
    const type = value['type']
    if (type === 1) {
      append(parts, value['content'])
    } else if (Object.hasOwn(MEDIA_LABELS, type)) {
      append(parts, value['content'])
      handleMedia(parts, value)
    } else if (type === 14) {
      const content = value['content']
      if (!Array.isArray(content)) {
        append(parts, clean(value['plain']).trim() ? value['plain'] : content)
        return
      }
      const before = parts.length
      const bytes = remaining
      for (const block of content) {
        if (++visited > MAX_NODES || remaining <= 0) {
          truncated = true
          break
        }
        if (!isPlainObject(block)) continue
        const blockType = block['type']
        if (blockType === 'text') {
          append(parts, block['text'])
        } else if (typeof blockType === 'string' && Object.hasOwn(MEDIA_TYPES, blockType)) {
          if (parts === quote) append(parts, block['text'] ?? block['content'])
          handleMedia(parts, { ...block, type: MEDIA_TYPES[blockType]! })
        } else if (typeof block['text'] === 'string') {
          append(parts, block['text'])
        }
      }
      if (before === parts.length && bytes === remaining) append(parts, value['plain'])
    } else if (type === 11 && Array.isArray(value['msgs']) && value['msgs'].length) {
      const users = new Map<string, string>()
      const rawUsers = value['users']
      for (const entry of Array.isArray(rawUsers) ? rawUsers.slice(0, MAX_NODES) : []) {
        if (isPlainObject(entry) && typeof entry['uid'] === 'string') {
          users.set(entry['uid'], short(entry['name'], 70))
        }
      }
      append(parts, '【合并转发：以下是引用材料】\n')
      for (const entry of value['msgs']) {
        if (visited >= MAX_NODES || remaining <= 0) {
          truncated = true
          break
        }
        if (!isPlainObject(entry) || !isPlainObject(entry['payload'])) {
          visited++
          continue
        }
        const fromUid = typeof entry['from_uid'] === 'string' ? entry['from_uid'] : ''
        const author = short(entry['from_name'], 70)
          || users.get(fromUid)
          || (parts !== quote && !historyQuote ? short(fromUid, 70) : '')
          || '未知来源'
        append(parts, `${author}：`)
        visit(parts, entry['payload'], depth + 1)
        append(parts, '\n')
      }
      append(parts, '【合并转发结束】')
    } else if (type === 17) {
      const plain = short(value['plain'], 500)
      append(parts, plain ? `【卡片文字】${plain}` : '【卡片】')
    } else if (type === 6) {
      const lat = coord(value['latitude'] ?? value['lat'], 90)
      const lng = coord(value['longitude'] ?? value['lng'] ?? value['lon'], 180)
      append(parts, lat !== undefined && lng !== undefined ? `【位置：${lat}，${lng}】` : '【位置信息】')
    } else if (type === 7) {
      const name = short(value['name'], 70)
      const uid = parts !== quote && !historyQuote ? short(value['uid'], 70) : ''
      append(parts, `【名片：${name || uid || '未知'}】`)
    }
  }

  visit(body, payload)
  if (!body.some((part) => part.media !== undefined || (part.text?.trim() ?? '') !== '')) {
    return undefined
  }
  const text = body.map((part) => part.text ?? '').join('').trim()
  if (historyQuote) {
    return { text, media: historyMedia ?? [], truncated }
  }
  if (truncated) body.push({ text: '\n【部分内容已省略】' })
  const reply = readOctoQuote(payload['reply'])
  if (!reply && payload['type'] === 1 && !truncated) {
    return { text }
  }
  if (!reply && Object.hasOwn(MEDIA_LABELS, payload['type']) && attachments.length === 1 && body.length <= 2) {
    return { text, attachment: attachments[0] }
  }

  let parts: ContentPart[] = body
  if (reply) {
    remaining = Math.min(QUOTE_TEXT_BYTES, remaining)
    truncated = false
    if (reply.reference.type !== undefined && reply.payload?.['event'] == null) {
      visit(quote, reply.payload, 1)
    }
    const quoteText = quote.map((part) => part.text ?? '').join('').trim()
    const source = quoteText || quotedMedia.length ? 'inline_excerpt' : 'unavailable'
    parts = [
      octoQuotePart(reply.reference, { source, text: quoteText, media: quotedMedia, truncated }),
      ...quote.filter((part) => part.media !== undefined),
      { text: CURRENT_MESSAGE_START },
      ...body,
    ]
  }

  return {
    text,
    parts,
    ...(attachments.length ? { attachments } : {}),
  }
}
