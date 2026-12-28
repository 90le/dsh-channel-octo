/**
 * Pure Markdown block analysis, segmentation, bounding, and native mention resolution.
 * Uses pure-JS mdast-util-from-markdown; zero Node.js I/O.
 */
import { fromMarkdown } from 'mdast-util-from-markdown'

export interface MentionMember {
  readonly uid?: string
  readonly name?: string
}

export interface MentionEntity {
  readonly uid: string
  readonly offset: number
  readonly length: number
}

export interface FinalMentionsResult {
  readonly text: string
  readonly mention?: {
    readonly uids: string[]
    readonly entities: MentionEntity[]
  }
}

interface MdastNode {
  type: string
  position?: {
    start: { offset?: number }
    end: { offset?: number }
  }
  children?: MdastNode[]
}

const SKIP_MENTION_TYPES = new Set([
  'blockquote',
  'code',
  'inlineCode',
  'html',
  'definition',
  'link',
  'linkReference',
  'image',
])

const RESERVED_MENTION_UIDS = new Set(['all', '-1', '-2', '-3'])
const DEFAULT_MAX_MARKDOWN_CHARS = 14_400
const DEFAULT_SEGMENT_CHARS = 1_800
const TRUNCATE_NOTICE = '\n\n（其余内容请在 DSH 会话中查看）'

export function finalMentions(text: string, members: readonly MentionMember[] = []): FinalMentionsResult {
  // Every match in a text node starts with the literal "@[" in the source.
  if (!text.includes('@[')) return { text }
  const known = new Map<string, { uid: string; name: string }>()
  for (const row of members) {
    if (
      typeof row?.uid === 'string'
      && typeof row.name === 'string'
      && row.name
      && !RESERVED_MENTION_UIDS.has(row.uid)
    ) {
      known.set(row.uid, { uid: row.uid, name: row.name })
    }
  }

  const found: Array<{ start: number; end: number; uid: string; name: string }> = []
  const visit = (node: MdastNode): void => {
    if (SKIP_MENTION_TYPES.has(node.type)) return
    const startOffset = node.position?.start.offset
    const endOffset = node.position?.end.offset
    if (node.type === 'text' && startOffset !== undefined && endOffset !== undefined) {
      const slice = text.slice(startOffset, endOffset)
      for (const match of slice.matchAll(/@\[([\w.-]+):([^\]\r\n]+)\]/gu)) {
        const idx = match.index ?? 0
        const at = startOffset + idx
        let escapes = 0
        for (let i = at - 1; i >= 0 && text[i] === '\\'; i--) escapes++
        const uid = match[1]
        const name = match[2]
        if (!(escapes % 2) && uid && name) {
          found.push({ start: at, end: at + match[0].length, uid, name })
        }
      }
    }
    for (const child of node.children ?? []) {
      visit(child)
    }
  }

  visit(fromMarkdown(text) as unknown as MdastNode)

  let cursor = 0
  let content = ''
  const entities: MentionEntity[] = []
  const uids = new Set<string>()
  for (const target of found.sort((a, b) => a.start - b.start)) {
    content += text.slice(cursor, target.start)
    const member = known.get(target.uid)
    const label = '@' + (member?.name ?? target.name)
    if (member) {
      entities.push({ uid: member.uid, offset: content.length, length: label.length })
      uids.add(member.uid)
    }
    content += label
    cursor = target.end
  }
  content += text.slice(cursor)
  return uids.size > 0
    ? { text: content, mention: { uids: [...uids], entities } }
    : { text: content }
}

function splitOversizedCodeBlock(block: string, target: number): string[] {
  const match = /^(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)\n\1[ \t]*$/u.exec(block.trimEnd())
  if (!match) return [block]
  const fence = match[1] ?? '```'
  const info = match[2] ?? ''
  const body = match[3] ?? ''
  const opener = `${fence}${info}\n`
  const closer = `\n${fence}`
  const maxBody = Math.max(80, target - opener.length - closer.length)
  const lines = body.split('\n')
  const parts: string[] = []
  let current = ''
  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line
    if (current && Array.from(candidate).length > maxBody) {
      parts.push(opener + current + closer)
      current = line
    } else {
      current = candidate
    }
  }
  if (current || parts.length === 0) parts.push(opener + current + closer)
  return parts
}

export function textSegments(text: string, target = DEFAULT_SEGMENT_CHARS): string[] {
  // UTF-16 length bounds the code point count from above. Whitespace-only
  // input still uses the parser because it can have no root blocks.
  if (text.length <= target && text.trim()) return [text]
  const tree = fromMarkdown(text) as unknown as MdastNode
  const roots = tree.children ?? []
  if (roots.length === 0) return text ? [text] : []
  const chunks: string[] = []
  let start = 0
  let end = 0

  const flushRange = (from: number, to: number): void => {
    const slice = text.slice(from, to)
    if (!slice.trim()) return
    if (Array.from(slice).length > target) {
      const codeNode = roots.find(
        (n) => n.type === 'code' && n.position?.start.offset === from && n.position?.end.offset === to,
      )
      if (codeNode) {
        chunks.push(...splitOversizedCodeBlock(slice, target))
        return
      }
    }
    chunks.push(slice)
  }

  for (const node of roots) {
    const next = node.position?.end.offset ?? end
    if (end > start && Array.from(text.slice(start, next)).length > target) {
      flushRange(start, end)
      start = end
    }
    end = next
  }
  if (start < text.length) flushRange(start, text.length)
  return chunks.filter((chunk) => chunk.trim().length > 0)
}

export function hasMarkdown(text: string): boolean {
  const plain = new Set(['root', 'paragraph', 'text'])
  const isFormatted = (node: MdastNode): boolean =>
    !plain.has(node.type) || (node.children ?? []).some(isFormatted)
  return isFormatted(fromMarkdown(text) as unknown as MdastNode) || /^\s*\|.*\|\s*$/mu.test(text)
}

export function boundedMarkdown(text: string, maximum = DEFAULT_MAX_MARKDOWN_CHARS): string {
  const trimmed = text.trim()
  if (Array.from(trimmed).length <= maximum) return trimmed
  const budget = Math.max(0, maximum - Array.from(TRUNCATE_NOTICE).length)
  let end = 0
  const tree = fromMarkdown(trimmed) as unknown as MdastNode
  for (const node of tree.children ?? []) {
    const nodeEnd = node.position?.end.offset
    if (nodeEnd === undefined) continue
    if (Array.from(trimmed.slice(0, nodeEnd)).length > budget) break
    end = nodeEnd
  }
  if (end > 0) return trimmed.slice(0, end).trimEnd() + TRUNCATE_NOTICE

  const raw = Array.from(trimmed).slice(0, budget).join('').replace(/^[ \t]+/gm, '')
  let excerpt = ''
  let count = 0
  for (const ch of raw) {
    const safe = /[!-/:-@[-`{-~]/.test(ch) ? '\\' + ch : ch
    if (count + safe.length > budget) break
    excerpt += safe
    count += safe.length
  }
  return excerpt.trimEnd() + TRUNCATE_NOTICE
}
