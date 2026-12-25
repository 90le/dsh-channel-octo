/**
 * Origin-allowlisted Octo attachment normalization, download, and upload.
 * Enforces HTTPS-only origins, redirect: 'manual' (validated hop allowlist),
 * 16 MiB default size cap, double-encoding guards, and zero secret leaks.
 */
import { isIP } from 'node:net'
import { apiEndpoint, decimalId, isPlainObject, mediaOrigins, ruleScope, validToken, validUid } from './primitives.ts'

const MiB = 1024 * 1024
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const OCTET_STREAM = 'application/octet-stream'

export type AttachmentKind = 'image' | 'audio' | 'video' | 'file'

export interface NormalizedAttachment {
  readonly kind: AttachmentKind
  readonly url: string
  readonly name: string
  readonly mime: string
  readonly size?: number
}

export interface MediaConfig {
  readonly apiBase: string
  readonly token: string
  readonly fetchImpl?: typeof fetch
  readonly mediaDownloadOrigins?: readonly string[]
  readonly mediaUploadOrigins?: readonly string[]
  readonly mediaMaxBytes?: number
  readonly mediaTimeoutMs?: number
}

export interface DownloadedAttachment {
  readonly name: string
  readonly mime: string
  readonly bytes: Buffer
}

export interface UploadFileInput {
  readonly name: string
  readonly mime: string
  readonly bytes: Buffer
}

export interface PreparedAttachmentPayload {
  readonly type: 2 | 8
  readonly url: string
  readonly name: string
  readonly size: number
  readonly width?: number
  readonly height?: number
}

const KINDS = new Map<number, AttachmentKind>([
  [2, 'image'],
  [3, 'image'],
  [4, 'audio'],
  [5, 'video'],
  [8, 'file'],
])

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp', heic: 'image/heic', svg: 'image/svg+xml',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', opus: 'audio/opus',
  wav: 'audio/wav', aac: 'audio/aac', silk: 'audio/silk', amr: 'audio/amr',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  pdf: 'application/pdf', zip: 'application/zip', txt: 'text/plain',
  csv: 'text/csv', md: 'text/markdown', json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

const KIND_MIME: Readonly<Record<AttachmentKind, string>> = {
  image: 'image/jpeg',
  audio: 'audio/mpeg',
  video: 'video/mp4',
  file: OCTET_STREAM,
}

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/
const HAS_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/
const MEDIA_PREFIXES = ['/v1/bot/file/download/', '/v1/botfile/', '/v1/file/preview/', '/file/preview/', '/file/'] as const
const DOWNLOAD_PREFIX = MEDIA_PREFIXES[0]

export class MediaError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, status = 0) {
    super(code)
    this.name = 'MediaError'
    this.code = code
    this.status = status
  }
}

const mediaErr = (code: string, status = 0) => new MediaError(code, status)

function extension(name: string | undefined): string | undefined {
  if (!name) return undefined
  return /\.([a-z0-9]{1,16})$/i.exec(name)?.[1]?.toLowerCase()
}

function mimeForName(name: string | undefined): string | undefined {
  const ext = extension(name)
  if (!ext) return undefined
  return Object.hasOwn(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext] : undefined
}

function parseMimeType(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 256 || CONTROL_RE.test(value)) return undefined
  const type = value.split(';', 1)[0]?.trim().toLowerCase()
  if (type && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type)) {
    return type
  }
  return undefined
}

function matchesKind(mime: string | false | undefined, kind: AttachmentKind): mime is string {
  return typeof mime === 'string' && (kind === 'file' || mime.startsWith(kind + '/'))
}

function safeName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096) return undefined
  const tail = value.split(/[/\\]/).at(-1) ?? ''
  let name = tail.toWellFormed().trim()
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>:"|?*]/g, '_')
    .replace(/^[. ]+|[. ]+$/g, '')
  if (/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)) {
    name = '_' + name
  }
  return name && Buffer.byteLength(name) <= 255 ? name : undefined
}

function safeHttps(value: unknown, base?: URL): URL | undefined {
  if (
    typeof value !== 'string'
    || !value
    || value.length > 8192
    || value !== value.trim()
    || CONTROL_RE.test(value)
    || /[\\#]/.test(value)
  ) {
    return undefined
  }
  if ((!base || HAS_SCHEME_RE.test(value)) && !/^https:\/\/[^/?#@]+(?=[/?#]|$)/i.test(value)) {
    return undefined
  }
  const url = URL.parse(value, base)
  if (url?.protocol === 'https:' && !url.username && !url.password) return url
  return undefined
}

function objectKey(value: string): string | undefined {
  if (/[?#\\]/.test(value) || value.startsWith('//') || HAS_SCHEME_RE.test(value)) return undefined
  const parts = value.replace(/^\//, '').split('/')
  try {
    const decoded = parts.map((part) => decodeURIComponent(part))
    if (
      decoded.some((part) =>
        !part || part === '.' || part.includes('..') || CONTROL_RE.test(part)
        || /[/\\+%?:#]/.test(part) || part !== part.trim())
    ) {
      return undefined
    }
    return decoded.map((part) => encodeURIComponent(part)).join('/')
  } catch {
    return undefined
  }
}

function mediaPath(path: string): string | undefined {
  const prefix = MEDIA_PREFIXES.find((p) => path.startsWith(p))
  if (!prefix) return undefined
  let key = path.slice(prefix.length)
  if (prefix === '/v1/botfile/') key = key.replace(/^file\/(?:preview\/)?/, '')
  return key
}

function relativeKey(value: string): string | undefined {
  if (value.startsWith('//') || /[?#]/.test(value)) return undefined
  const path = (value.startsWith('/') ? value : '/' + value).replace(/^\/api(?=\/(?:v1\/)?file\/preview\/)/u, '')
  return objectKey(mediaPath(path) ?? path)
}

export function normalizeAttachment(payload: unknown): NormalizedAttachment | undefined {
  if (!isPlainObject(payload)) return undefined
  const rawType = payload['type']
  const kind = typeof rawType === 'number' ? KINDS.get(rawType) : undefined
  const url = payload['url']
  if (!kind || typeof url !== 'string' || !url || url.length > 8192 || url !== url.trim() || CONTROL_RE.test(url)) {
    return undefined
  }
  const absolute = HAS_SCHEME_RE.test(url)
  const path = absolute ? safeHttps(url)?.pathname : relativeKey(url)
  if (!path) return undefined
  let basename: string | undefined
  try {
    const seg = decodeURIComponent(path.split('/').at(-1) ?? '')
    if (!/[/\\]/.test(seg)) basename = safeName(seg)
  } catch {
    basename = undefined
  }
  const fallbackNames: Readonly<Record<AttachmentKind, string>> = {
    image: 'image',
    audio: 'audio',
    video: 'video',
    file: 'attachment',
  }
  const name = safeName(payload['name']) ?? basename ?? fallbackNames[kind]
  const candidates: (string | false | undefined)[] = [
    rawType === 3 && 'image/gif',
    parseMimeType(payload['mime']),
    mimeForName(name),
    mimeForName(basename),
  ]
  const mime = candidates.find((candidate): candidate is string => matchesKind(candidate, kind)) ?? KIND_MIME[kind]
  const size = payload['size']
  return {
    kind,
    url,
    name,
    mime,
    ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
  }
}

interface MediaContext {
  readonly base: string
  readonly api: URL
  readonly auth: Readonly<Record<string, string>>
  readonly fetchImpl: typeof fetch
  readonly downloadOrigins: ReadonlySet<string>
  readonly uploadOrigins: ReadonlySet<string>
  readonly limit: number
  readonly callerSignal: AbortSignal | undefined
  readonly deadline: AbortSignal
  readonly signal: AbortSignal
}

function parseStorageOrigins(values: readonly string[] | undefined): Set<string> {
  if (values === undefined) return new Set()
  if (!Array.isArray(values)) throw mediaErr('media_invalid_config')
  const out = new Set<string>()
  for (const value of values) {
    const url = safeHttps(value)
    const bareHost = url?.hostname.replace(/^\[|\]$/g, '') ?? ''
    if (
      !url
      || !/^https:\/\/[^/?#]+\/?$/i.test(value)
      || isIP(bareHost) !== 0
      || !url.hostname.includes('.')
      || /(?:^|\.)(?:localhost|local)\.?$/i.test(url.hostname)
    ) {
      throw mediaErr('media_invalid_config')
    }
    out.add(url.origin)
  }
  return out
}

function createMediaContext(config: MediaConfig, callerSignal?: AbortSignal): MediaContext {
  callerSignal?.throwIfAborted()
  if (!safeHttps(config.apiBase) || config.apiBase.includes('?')) throw mediaErr('media_invalid_config')
  let base: string
  try {
    base = apiEndpoint(config.apiBase)
  } catch {
    throw mediaErr('media_invalid_config')
  }
  const fetchImpl = config.fetchImpl ?? globalThis.fetch
  const limit = config.mediaMaxBytes ?? 16 * MiB
  const timeoutMs = config.mediaTimeoutMs ?? 60_000
  if (
    !validToken(config.token)
    || typeof fetchImpl !== 'function'
    || !Number.isSafeInteger(limit)
    || limit < 1
    || limit > 100 * MiB
    || !Number.isSafeInteger(timeoutMs)
    || timeoutMs < 1
    || timeoutMs > 300_000
  ) {
    throw mediaErr('media_invalid_config')
  }
  const deadline = AbortSignal.timeout(timeoutMs)
  const origins = mediaOrigins(config)
  return {
    base,
    api: new URL(base),
    auth: { Authorization: 'Bearer ' + config.token },
    fetchImpl,
    downloadOrigins: parseStorageOrigins(origins.download),
    uploadOrigins: parseStorageOrigins(origins.upload),
    limit,
    callerSignal,
    deadline,
    signal: callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline,
  }
}

function discard(body: ReadableStream<Uint8Array> | null): void {
  if (body && !body.locked) void body.cancel().catch(() => {})
}

async function atStage<T>(ctx: MediaContext, stage: string, operation: () => Promise<T>): Promise<T> {
  try {
    ctx.signal.throwIfAborted()
    const result = await operation()
    ctx.signal.throwIfAborted()
    return result
  } catch (err) {
    ctx.callerSignal?.throwIfAborted()
    if (ctx.deadline.aborted) throw mediaErr(`media_${stage}_timeout`)
    if (err instanceof MediaError) throw err
    throw mediaErr(`media_${stage}_transport`)
  }
}

async function doRequest(ctx: MediaContext, url: string, init: RequestInit): Promise<Response> {
  ctx.signal.throwIfAborted()
  const response = await ctx.fetchImpl(url, {
    ...init,
    redirect: 'manual',
    credentials: 'omit',
    signal: ctx.signal,
  })
  if (ctx.signal.aborted) {
    discard(response.body)
    ctx.signal.throwIfAborted()
  }
  if (response.redirected) {
    discard(response.body)
    throw mediaErr('media_redirect_blocked')
  }
  return response
}

function httpError(response: Response, stage: string): MediaError {
  discard(response.body)
  return mediaErr(`media_${stage}_http_${response.status}`, response.status)
}

async function readBytes(
  response: Response,
  limit: number,
  signal: AbortSignal,
  tooLargeCode: string,
): Promise<Buffer> {
  const declared = response.headers.get('content-length')
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
    discard(response.body)
    throw mediaErr(tooLargeCode)
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  let bytes = Buffer.alloc(0)
  let size = 0
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for (;;) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      const end = size + value.byteLength
      if (end > limit) throw mediaErr(tooLargeCode)
      if (end > bytes.length) {
        const grown = Buffer.alloc(Math.min(limit, Math.max(end, 16 * 1024, bytes.length * 2)))
        bytes.copy(grown, 0, 0, size)
        bytes = grown
      }
      bytes.set(value, size)
      size = end
    }
    signal.throwIfAborted()
    return bytes.subarray(0, size)
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}

function apiKeyFromUrl(ctx: MediaContext, url: URL, raw: string): string | undefined {
  if (url.origin !== ctx.api.origin) return undefined
  const path = raw.replace(/^https:\/\/[^/?#]+/i, '').split('?', 1)[0] ?? ''
  const basePath = ctx.api.pathname.replace(/\/$/, '')
  const withoutBase = basePath && path.startsWith(basePath + '/') ? path.slice(basePath.length) : path
  const key = mediaPath(withoutBase)
  if (key === undefined) return undefined
  const validated = objectKey(key)
  if (!validated) throw mediaErr('media_invalid_attachment')
  return validated
}

export async function downloadAttachment(
  config: MediaConfig,
  attachment: { readonly url?: unknown; readonly name?: unknown; readonly mime?: unknown; readonly kind?: unknown; readonly size?: unknown },
  signal?: AbortSignal,
): Promise<DownloadedAttachment> {
  const ctx = createMediaContext(config, signal)
  return atStage(ctx, 'download', async () => {
    const { url, name, mime, kind, size } = attachment
    if (typeof url !== 'string' || !url || url.length > 8192 || url !== url.trim() || CONTROL_RE.test(url)) {
      throw mediaErr('media_invalid_attachment')
    }
    if (typeof size === 'number' && Number.isSafeInteger(size) && size > ctx.limit) {
      throw mediaErr('media_too_large')
    }
    const filename = safeName(name) ?? 'attachment'
    let target: URL | undefined
    let key: string | undefined
    if (HAS_SCHEME_RE.test(url)) {
      target = safeHttps(url)
      if (!target) throw mediaErr('media_invalid_attachment')
      key = apiKeyFromUrl(ctx, target, url)
      if (!key && !ctx.downloadOrigins.has(target.origin)) {
        throw mediaErr('media_download_origin_blocked')
      }
    } else {
      key = relativeKey(url)
      if (!key) throw mediaErr('media_invalid_attachment')
    }
    if (key) {
      target = new URL(ctx.base + DOWNLOAD_PREFIX + key + '?' + new URLSearchParams({ filename }))
    }
    if (!target) throw mediaErr('media_invalid_attachment')

    for (let hop = 0; ; hop++) {
      const response = await doRequest(ctx, target.href, {
        method: 'GET',
        headers: hop === 0 && key ? ctx.auth : {},
      })
      if (REDIRECT_STATUSES.has(response.status)) {
        const next = safeHttps(response.headers.get('location'), target)
        discard(response.body)
        if (hop >= 3 || !next || !ctx.downloadOrigins.has(next.origin)) {
          throw mediaErr('media_redirect_blocked')
        }
        target = next
        continue
      }
      if (response.status !== 200) throw httpError(response, 'download')
      const bytes = await readBytes(response, ctx.limit, ctx.signal, 'media_too_large')
      const hinted = parseMimeType(mime)
      const received = parseMimeType(response.headers.get('content-type'))
      const effectiveKind: AttachmentKind = kind === 'image' || kind === 'audio' || kind === 'video' ? kind : 'file'
      const candidates: (string | false | undefined)[] = [
        received !== OCTET_STREAM && received,
        hinted,
        mimeForName(filename),
      ]
      return {
        name: filename,
        mime: candidates.find((c): c is string => matchesKind(c, effectiveKind)) ?? KIND_MIME[effectiveKind],
        bytes,
      }
    }
  })
}

async function readPresignJson(
  ctx: MediaContext,
  response: Response,
  stage: string,
  invalidCode: string,
): Promise<unknown> {
  if (!response.ok) throw httpError(response, stage)
  const bytes = await readBytes(response, 64 * 1024, ctx.signal, invalidCode)
  try {
    return JSON.parse(bytes.toString('utf8'), (key, value: unknown, source?: { source?: string }) =>
      key === 'message_id' && typeof value === 'number' && typeof source?.source === 'string'
        ? source.source
        : value)
  } catch {
    throw mediaErr(invalidCode)
  }
}

function imageDimensions(bytes: Buffer, mime: string): { readonly width?: number; readonly height?: number } {
  let width: number | undefined
  let height: number | undefined
  if (
    mime === 'image/png'
    && bytes.length >= 24
    && bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    && bytes.toString('ascii', 12, 16) === 'IHDR'
  ) {
    width = bytes.readUInt32BE(16)
    height = bytes.readUInt32BE(20)
  } else if (mime === 'image/gif' && bytes.length >= 10 && /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))) {
    width = bytes.readUInt16LE(6)
    height = bytes.readUInt16LE(8)
  } else if (mime === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const end = Math.min(bytes.length, 64 * 1024)
    for (let offset = 2; offset + 4 <= end && bytes[offset++] === 0xff;) {
      while (offset < end && bytes[offset] === 0xff) offset++
      const marker = bytes[offset++]
      if (offset + 2 > end || marker === undefined || marker === 0xda || marker === 0xd9) break
      const length = bytes.readUInt16BE(offset)
      if (length < 2 || offset + length > end) break
      if ([0xc0, 0xc1, 0xc2, 0xc3].includes(marker) && length >= 7) {
        height = bytes.readUInt16BE(offset + 3)
        width = bytes.readUInt16BE(offset + 5)
        break
      }
      offset += length
    }
  } else if (
    mime === 'image/webp'
    && bytes.length >= 30
    && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const format = bytes.toString('ascii', 12, 16)
    if (format === 'VP8X') {
      width = 1 + bytes.readUIntLE(24, 3)
      height = 1 + bytes.readUIntLE(27, 3)
    } else if (format === 'VP8L' && bytes[20] === 0x2f) {
      const packed = bytes.readUInt32LE(21)
      width = 1 + (packed & 0x3fff)
      height = 1 + ((packed >>> 14) & 0x3fff)
    } else if (format === 'VP8 ' && bytes.subarray(23, 26).toString('hex') === '9d012a') {
      width = bytes.readUInt16LE(26) & 0x3fff
      height = bytes.readUInt16LE(28) & 0x3fff
    }
  }
  return width && width > 0 && height && height > 0 ? { width, height } : {}
}

async function uploadMedia(
  ctx: MediaContext,
  file: UploadFileInput,
  authorize?: () => Promise<void> | void,
): Promise<PreparedAttachmentPayload> {
  const name = safeName(file.name)
  const mime = parseMimeType(file.mime)
  const bytes = file.bytes
  if (!name || !extension(name) || !mime || !Buffer.isBuffer(bytes) || !bytes.length) {
    throw mediaErr('media_invalid_file')
  }
  const size = bytes.length
  if (size > ctx.limit) throw mediaErr('media_too_large')

  await authorize?.()
  const presigned = await atStage(ctx, 'presign', async () => {
    const query = new URLSearchParams({ filename: name, fileSize: String(size), contentType: mime })
    const response = await doRequest(ctx, ctx.base + '/v1/bot/upload/presigned?' + query, {
      method: 'GET',
      headers: ctx.auth,
    })
    const signed = await readPresignJson(ctx, response, 'presign', 'media_invalid_presign')
    if (!isPlainObject(signed)) throw mediaErr('media_invalid_presign')
    const upload = safeHttps(signed['uploadUrl'])
    const download = safeHttps(signed['downloadUrl'])
    const contentType = signed['contentType']
    const contentDisposition = signed['contentDisposition']
    const method = signed['method']
    const maxFileSize = signed['maxFileSize']
    if (
      !upload?.search
      || !download
      || typeof signed['downloadUrl'] !== 'string'
      || signed['downloadUrl'].includes('?')
      || !parseMimeType(contentType)
      || (method !== undefined && method !== 'PUT')
      || (maxFileSize !== undefined && maxFileSize !== size)
      || (contentDisposition !== undefined && (
        typeof contentDisposition !== 'string'
        || !contentDisposition
        || contentDisposition.length > 4096
        || /[^\x20-\x7e]/.test(contentDisposition)
      ))
    ) {
      throw mediaErr('media_invalid_presign')
    }
    if (!ctx.uploadOrigins.has(upload.origin)) throw mediaErr('media_upload_origin_blocked')
    if (!ctx.downloadOrigins.has(download.origin)) throw mediaErr('media_download_origin_blocked')
    return {
      upload,
      download,
      contentType: contentType as string,
      contentDisposition: contentDisposition as string | undefined,
    }
  })

  await authorize?.()
  await atStage(ctx, 'put', async () => {
    const headers: Record<string, string> = {
      'Content-Length': String(size),
      'Content-Type': presigned.contentType,
      ...(presigned.contentDisposition ? { 'Content-Disposition': presigned.contentDisposition } : {}),
    }
    const response = await doRequest(ctx, presigned.upload.href, {
      method: 'PUT',
      body: new Uint8Array(bytes),
      headers,
    })
    if (!response.ok) throw httpError(response, 'put')
    discard(response.body)
  })

  const storedMime = parseMimeType(presigned.contentType) ?? ''
  const isImage = mime.startsWith('image/') && storedMime.startsWith('image/')
  return {
    type: isImage ? 2 : 8,
    url: presigned.download.href,
    name,
    size,
    ...(isImage ? imageDimensions(bytes, storedMime) : {}),
  }
}

export function prepareAttachment(
  config: MediaConfig,
  file: UploadFileInput,
  signal?: AbortSignal,
  options: { readonly authorize?: () => Promise<void> | void } = {},
): Promise<PreparedAttachmentPayload> {
  if (options.authorize !== undefined && typeof options.authorize !== 'function') {
    throw mediaErr('media_invalid_config')
  }
  return uploadMedia(createMediaContext(config, signal), file, options.authorize)
}

export async function uploadAttachment(
  config: MediaConfig,
  route: { readonly channel_id: string; readonly channel_type: number },
  file: UploadFileInput,
  signal?: AbortSignal,
  options: { readonly authorize?: () => Promise<void> | void } = {},
): Promise<string> {
  if (options.authorize !== undefined && typeof options.authorize !== 'function') {
    throw mediaErr('media_invalid_config')
  }
  const ctx = createMediaContext(config, signal)
  const { channel_id, channel_type } = route
  if (channel_type === 1 ? !validUid(channel_id) : !ruleScope(channel_type, channel_id)) {
    throw mediaErr('media_invalid_route')
  }
  const payload = await uploadMedia(ctx, file, options.authorize)
  await options.authorize?.()
  return atStage(ctx, 'send', async () => {
    const response = await doRequest(ctx, ctx.base + '/v1/bot/sendMessage', {
      method: 'POST',
      headers: { ...ctx.auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel_id, channel_type, payload }),
    })
    const result = await readPresignJson(ctx, response, 'send', 'send_result_unconfirmed')
    const id = isPlainObject(result) ? decimalId(result['message_id']) : undefined
    if (!id) throw mediaErr('send_result_unconfirmed')
    return id
  })
}
