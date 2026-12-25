/**
 * Pure rich-media (Octo type 14 multi-image + text) composition helpers.
 * Zero Node.js I/O imports.
 */
import { boundedMarkdown } from './markdown.ts'

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i

export interface RichMediaDeliverable {
  readonly name?: string
  readonly filename?: string
  readonly mime?: string
  readonly contentType?: string
  readonly url?: string
  readonly width?: number
  readonly height?: number
  readonly size?: number
  readonly [key: string]: unknown
}

export interface RichMediaPlan {
  readonly mode: 'richtext' | 'files' | 'text'
  readonly text: string
  readonly images: readonly RichMediaDeliverable[]
  readonly files: readonly RichMediaDeliverable[]
}

export type RichTextContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly url: string
      readonly width: number
      readonly height: number
      readonly name?: string
      readonly size?: number
    }

export function isImageDeliverable(item: RichMediaDeliverable): boolean {
  const mime = (typeof item.mime === 'string'
    ? item.mime
    : typeof item.contentType === 'string'
      ? item.contentType
      : '').toLowerCase()
  const name = typeof item.name === 'string'
    ? item.name
    : typeof item.filename === 'string'
      ? item.filename
      : ''
  return mime.startsWith('image/') || IMAGE_EXT_RE.test(name)
}

export function composeRichMediaPlan(
  text: string,
  deliverables: readonly RichMediaDeliverable[] = [],
  options: { readonly maximum?: number } = {},
): RichMediaPlan {
  const safeText = typeof text === 'string' ? boundedMarkdown(text, options.maximum ?? 14_400) : ''
  const images: RichMediaDeliverable[] = []
  const files: RichMediaDeliverable[] = []

  for (const item of deliverables) {
    if (!item || typeof item !== 'object') continue
    if (isImageDeliverable(item)) images.push(item)
    else files.push(item)
  }

  const mode = images.length > 0 && safeText.length > 0
    ? 'richtext'
    : (images.length > 0 || files.length > 0 ? 'files' : 'text')

  return { mode, text: safeText, images, files }
}

export function buildRichTextPayload(
  text: string,
  images: readonly {
    readonly url: string
    readonly width: number
    readonly height: number
    readonly name?: string
    readonly size?: number
  }[],
): { readonly type: 14; readonly content: readonly RichTextContentBlock[] } {
  const content: RichTextContentBlock[] = []
  const trimmed = text.trim()
  if (trimmed) {
    content.push({ type: 'text', text: trimmed })
  }
  for (const img of images) {
    const block: RichTextContentBlock = {
      type: 'image',
      url: img.url,
      width: img.width,
      height: img.height,
      ...(img.name !== undefined ? { name: img.name } : {}),
      ...(img.size !== undefined ? { size: img.size } : {}),
    }
    content.push(block)
  }
  return { type: 14, content }
}
