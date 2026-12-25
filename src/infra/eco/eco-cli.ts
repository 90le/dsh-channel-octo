/**
 * Eco-CLI manager for Mininglamp-OSS/octo-cli.
 *  - detectOctoCli: 60s TTL cache, execFileSync (shell: false), stripped env (zero credential reads)
 *  - checkOctoCliUpdate: GitHub latest release check over allowlisted HTTPS origins
 *  - installOctoCli: HTTPS trusted origins (manual redirect hop verification), SHA-256 checksum
 *    verification, pure-Node tar.gz extraction hardened against zip-slip, atomic write, safe PATH update
 *  - applyEcoToWorkspace: atomic managed block update in AGENTS.md with revision guard
 *  - generateEcoAgentsSnippet / generateEcoSkillSnippet
 *
 * ZERO eco-cards!
 */
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, posix, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { TtlCache } from '../octo/index.ts'

export const OCTO_CLI_REPO_URL = 'https://github.com/Mininglamp-OSS/octo-cli'
const LATEST_RELEASE_API = 'https://api.github.com/repos/Mininglamp-OSS/octo-cli/releases/latest'
const ALLOWED_GITHUB_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
const MAX_CHECKSUMS_BYTES = 64 * 1024
const MAX_TAR_UNCOMPRESSED_BYTES = 128 * 1024 * 1024
const MAX_INSTRUCTION_BYTES = 32 * 1024
const DETECT_CACHE_TTL_MS = 60_000
const DEFAULT_TIMEOUT_MS = 8_000
const ALLOWED_COMMANDS = new Set(['octo-cli', 'octo'])
const VERSION_RE = /(?:^|[^\d])(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,32})?)(?=$|[^\w.])/
const ECO_START = '<!-- dsh-octo-cli:start -->'
const ECO_END = '<!-- dsh-octo-cli:end -->'

export interface EcoDomain {
  readonly id: string
  readonly name: string
  readonly labelZh: string
  readonly skill: string
  readonly capabilities: readonly string[]
  readonly readOnlyExamples: readonly string[]
  readonly sideEffectNote: string
}

export const OCTO_CLI_DOMAINS: readonly EcoDomain[] = Object.freeze([
  Object.freeze({
    id: 'docs',
    name: 'Docs',
    labelZh: '在线文档',
    skill: 'octo-docs',
    capabilities: Object.freeze(['read', 'create', 'edit-body', 'spreadsheets', 'whiteboards', 'slides', 'comments', 'snapshots']),
    readOnlyExamples: Object.freeze(['octo docs get <doc-id>', 'octo docs list']),
    sideEffectNote: 'Bots cannot delete documents; confirm before bulk edits or sharing changes.',
  }),
  Object.freeze({
    id: 'drive',
    name: 'Drive',
    labelZh: '云网盘',
    skill: 'octo-drive',
    capabilities: Object.freeze(['spaces', 'folders', 'upload', 'download', 'share-links', 'invites']),
    readOnlyExamples: Object.freeze(['octo drive spaces', 'octo drive ls <folder-id>']),
    sideEffectNote: 'Confirm before creating public share links or inviting external users.',
  }),
  Object.freeze({
    id: 'html',
    name: 'HTML Docs',
    labelZh: '交互网页文档',
    skill: 'octo-html',
    capabilities: Object.freeze(['create', 'versions', 'drafts', 'sharing', 'media', 'comments', 'element-edits']),
    readOnlyExamples: Object.freeze(['octo html get <doc-id>', 'octo html versions <doc-id>']),
    sideEffectNote: 'Separate backend from CRDT octo-docs; bots cannot delete HTML documents.',
  }),
  Object.freeze({
    id: 'loop',
    name: 'Loop',
    labelZh: 'Loop 任务协作',
    skill: 'octo-loop',
    capabilities: Object.freeze(['tasks', 'comments', 'projects', 'labels', 'experts', 'expert-teams', 'dispatch']),
    readOnlyExamples: Object.freeze(['octo loop tasks list', 'octo loop experts list']),
    sideEffectNote: 'Confirm before dispatching runs or changing task status with mention side effects.',
  }),
  Object.freeze({
    id: 'mail',
    name: 'Mail',
    labelZh: '邮件收发',
    skill: 'octo-mail',
    capabilities: Object.freeze(['read', 'search', 'drafts', 'send', 'delivery-status']),
    readOnlyExamples: Object.freeze(['octo mail list', 'octo mail search <query>']),
    sideEffectNote: 'Policy-aware sending; confirm before sending mail to external recipients.',
  }),
  Object.freeze({
    id: 'marketplace',
    name: 'Marketplace',
    labelZh: '插件市场',
    skill: 'octo-marketplace',
    capabilities: Object.freeze(['search', 'inspect', 'install', 'review', 'update', 'publish']),
    readOnlyExamples: Object.freeze(['octo marketplace search <query>']),
    sideEffectNote: 'Confirm before installing, updating, or publishing plugins.',
  }),
  Object.freeze({
    id: 'messaging',
    name: 'Messaging',
    labelZh: '跨频道消息',
    skill: 'octo-messaging',
    capabilities: Object.freeze(['search', 'sync', 'read-receipts', 'groups', 'threads', 'send', 'edit']),
    readOnlyExamples: Object.freeze(['octo messages search <query>', 'octo messages groups']),
    sideEffectNote: 'Prefer native IM tools for the current conversation; App Bots are DM-only.',
  }),
])

export interface DetectOctoCliStatus {
  readonly available: boolean
  readonly managed: boolean
  readonly command: string
  readonly version: string | null
  readonly binaryPath: string | null
  readonly domains: readonly EcoDomain[]
  readonly checkedAt: string
  readonly repoUrl: string
  readonly reason?: string
}

export type ExecFn = (command: string, args: readonly string[], options: { readonly timeoutMs: number }) => string

export interface DetectOctoCliOptions {
  readonly command?: string
  readonly binDir?: string
  readonly timeoutMs?: number
  readonly exec?: ExecFn
  readonly now?: number
  readonly platform?: NodeJS.Platform
  readonly bypassCache?: boolean
}

export interface InstallOctoCliOptions {
  readonly binDir: string
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
  readonly platform?: NodeJS.Platform
  readonly arch?: NodeJS.Architecture
  readonly exec?: ExecFn
}

export interface InstallOctoCliResult extends DetectOctoCliStatus {
  readonly ok: true
  readonly tag: string
  readonly installedVersion: string
}

export interface UpdateCheckResult {
  readonly currentVersion: string | null
  readonly latestVersion: string | null
  readonly updateAvailable: boolean
  readonly releaseUrl: string
}

export interface SnippetOptions {
  readonly available?: boolean
  readonly version?: string | null
  readonly command?: string
  readonly includeDomains?: readonly string[]
}

const detectCache = new TtlCache<DetectOctoCliStatus>({ ttlMs: DETECT_CACHE_TTL_MS, maxEntries: 32 })

export function clearEcoCliCache(): void {
  detectCache.clear()
}

function binaryNameFor(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'octo-cli.exe' : 'octo-cli'
}

function sanitizeVersion(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { data?: { version?: unknown }; version?: unknown }
      const jsonVer = parsed?.data?.version ?? parsed?.version
      if (typeof jsonVer === 'string') {
        const m = VERSION_RE.exec(jsonVer)
        if (m?.[1]) return m[1]
      }
    } catch {
      // Fall through to plain-text match.
    }
  }
  const match = VERSION_RE.exec(trimmed.slice(0, 1024))
  return match?.[1] ?? null
}

function sanitizeCommand(command: string): string {
  if (!ALLOWED_COMMANDS.has(command)) throw new Error('invalid_octo_cli_command')
  return command
}

function assertAllowedUrl(rawUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('untrusted_download_origin')
  }
  if (
    parsed.protocol !== 'https:'
    || parsed.username
    || parsed.password
    || !ALLOWED_GITHUB_HOSTS.has(parsed.hostname)
  ) {
    throw new Error('untrusted_download_origin')
  }
  return parsed.href
}

function atomicWriteFile(filePath: string, content: string | Buffer, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const pending = `${filePath}.${randomUUID()}.tmp`
  try {
    writeFileSync(pending, content, { mode, flag: 'wx', flush: true })
    renameSync(pending, filePath)
  } finally {
    try {
      unlinkSync(pending)
    } catch {
      // Already renamed or not created.
    }
  }
}

/**
 * Safely prepend an existing absolute directory to PATH, rejecting injection chars.
 */
export function ensureBinInPath(binDir: string, platform: NodeJS.Platform = process.platform): boolean {
  if (typeof binDir !== 'string' || !binDir || !isAbsolute(binDir)) return false
  const sep = platform === 'win32' ? ';' : ':'
  if (/[\x00-\x1f\x7f]/.test(binDir) || binDir.includes(sep) || (platform === 'win32' && binDir.includes('"'))) {
    throw new Error('invalid_bin_dir')
  }
  if (!existsSync(binDir)) return false
  const current = process.env['PATH'] ?? process.env['Path'] ?? ''
  const parts = current.split(sep).filter(Boolean)
  const exists = platform === 'win32'
    ? parts.some((p) => p.toLowerCase() === binDir.toLowerCase())
    : parts.includes(binDir)
  if (exists) return false
  const updated = current ? `${binDir}${sep}${current}` : binDir
  process.env['PATH'] = updated
  if (platform === 'win32') process.env['Path'] = updated
  return true
}

function probeEnv(): NodeJS.ProcessEnv {
  const pathVal = process.env['PATH'] ?? process.env['Path'] ?? ''
  return process.platform === 'win32'
    ? {
      PATH: pathVal,
      Path: pathVal,
      PATHEXT: process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD',
      SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows',
      USERPROFILE: process.env['USERPROFILE'] ?? '',
    }
    : { PATH: pathVal }
}

function defaultExec(command: string, args: readonly string[], options: { readonly timeoutMs: number }): string {
  return execFileSync(command, [...args], {
    encoding: 'utf8',
    shell: false,
    timeout: options.timeoutMs,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: probeEnv(),
  })
}

function probeBinary(exec: ExecFn, target: string, timeoutMs: number): string {
  try {
    return exec(target, ['version'], { timeoutMs })
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : undefined
    if (code === 'ENOENT' || code === 'ETIMEDOUT') throw error
    return exec(target, ['--version'], { timeoutMs })
  }
}

async function fetchBounded(
  fetchImpl: typeof fetch,
  url: string,
  options: { readonly accept?: string; readonly maxBytes: number; readonly signal: AbortSignal },
): Promise<Buffer> {
  let target = assertAllowedUrl(url)
  for (let hop = 0; ; hop++) {
    const res = await fetchImpl(target, {
      method: 'GET',
      redirect: 'manual',
      signal: options.signal,
      headers: {
        'User-Agent': 'dsh-channel-octo',
        ...(options.accept ? { Accept: options.accept } : {}),
      },
    })
    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get('location')
      void res.body?.cancel().catch(() => {})
      if (hop >= 5 || !location) throw new Error('untrusted_download_origin')
      const resolved = new URL(location, target).href
      target = assertAllowedUrl(resolved)
      continue
    }
    if (res.url) assertAllowedUrl(res.url)
    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      throw new Error('download_failed')
    }
    const contentLength = Number(res.headers?.get?.('content-length') ?? 0)
    if (contentLength > options.maxBytes) {
      void res.body?.cancel().catch(() => {})
      throw new Error('download_too_large')
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength > options.maxBytes) throw new Error('download_too_large')
    return buf
  }
}

/**
 * Pure-Node tar.gz single-file extractor hardened against zip-slip, path traversal,
 * symlinks, hardlinks, and uncompressed decompression bombs.
 */
export function extractTarGzSingleFile(gzBuffer: Uint8Array, targetBasename: string): Buffer {
  if (!(gzBuffer instanceof Uint8Array) || !gzBuffer.byteLength) {
    throw new Error('invalid_archive')
  }
  if (!targetBasename || /[\\/]|\.\./.test(targetBasename)) {
    throw new Error('invalid_archive_target')
  }
  let tar: Buffer
  try {
    tar = gunzipSync(gzBuffer, { maxOutputLength: MAX_TAR_UNCOMPRESSED_BYTES })
  } catch {
    throw new Error('invalid_archive')
  }

  const tarString = (buf: Buffer, start: number, len: number): string => {
    const slice = buf.subarray(start, start + len)
    const nul = slice.indexOf(0)
    return slice.subarray(0, nul === -1 ? len : nul).toString('utf8').trim()
  }
  const tarOctal = (buf: Buffer, start: number, len: number): number => {
    const raw = tarString(buf, start, len)
    if (!raw) return 0
    if (!/^[0-7]+$/.test(raw)) return -1
    const val = parseInt(raw, 8)
    return Number.isSafeInteger(val) && val >= 0 ? val : -1
  }
  const safeEntryName = (raw: string): string | null => {
    if (!raw || raw.includes('\0') || raw.includes('\\') || /^[A-Za-z]:/.test(raw)) return null
    if (raw.startsWith('/')) return null
    const normalized = posix.normalize(raw)
    if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) return null
    return normalized
  }

  let offset = 0
  let paxPath: string | null = null
  while (offset + 512 <= tar.byteLength) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const nameField = tarString(header, 0, 100)
    const size = tarOctal(header, 124, 12)
    const typeFlag = header[156] ?? 0
    const prefix = tarString(header, 345, 155)
    offset += 512
    if (size < 0 || offset + size > tar.byteLength) throw new Error('corrupt_archive')
    const data = tar.subarray(offset, offset + size)
    offset += Math.ceil(size / 512) * 512

    if (typeFlag === 120) { // 'x' PAX extended header
      const text = data.toString('utf8')
      const m = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(text)
      if (m?.[1]) paxPath = m[1]
      continue
    }
    const rawName = paxPath ?? (prefix ? `${prefix}/${nameField}` : nameField)
    paxPath = null
    const safe = safeEntryName(rawName)
    if (!safe) throw new Error('unsafe_archive_entry')
    // Reject symlinks ('2') and hardlinks ('1') explicitly to prevent escape tricks.
    if (typeFlag === 49 || typeFlag === 50) throw new Error('unsafe_archive_entry')
    if (typeFlag !== 0 && typeFlag !== 48) continue
    if (posix.basename(safe) === targetBasename) {
      return Buffer.from(data)
    }
  }
  throw new Error('archive_binary_not_found')
}

/**
 * Detect installed `octo-cli` with a 60s TTL cache, execFile (no shell), and zero credential reads.
 */
export function detectOctoCli(options: DetectOctoCliOptions = {}): DetectOctoCliStatus {
  const command = sanitizeCommand(options.command ?? 'octo-cli')
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 15_000)
    : DEFAULT_TIMEOUT_MS
  const platform = options.platform ?? process.platform
  const binDir = options.binDir ?? ''
  const useCache = !options.bypassCache && !options.exec
  const cacheKey = `${platform}|${command}|${binDir}`
  if (useCache) {
    const cached = detectCache.get(cacheKey)
    if (cached) return cached
  }

  const exec = options.exec ?? defaultExec
  const checkedAt = options.now !== undefined ? new Date(options.now).toISOString() : new Date().toISOString()
  let result: DetectOctoCliStatus | undefined

  if (binDir) {
    const managedPath = join(binDir, binaryNameFor(platform))
    if (existsSync(managedPath)) {
      try {
        const output = probeBinary(exec, managedPath, timeoutMs)
        result = {
          available: true,
          managed: true,
          command,
          version: sanitizeVersion(output),
          binaryPath: managedPath,
          domains: OCTO_CLI_DOMAINS,
          checkedAt,
          repoUrl: OCTO_CLI_REPO_URL,
        }
      } catch {
        // Fall through to system PATH check.
      }
    }
  }

  if (!result) {
    try {
      const output = probeBinary(exec, command, timeoutMs)
      result = {
        available: true,
        managed: false,
        command,
        version: sanitizeVersion(output),
        binaryPath: command,
        domains: OCTO_CLI_DOMAINS,
        checkedAt,
        repoUrl: OCTO_CLI_REPO_URL,
      }
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : undefined
      const reason = code === 'ENOENT' ? 'binary_not_found' : code === 'ETIMEDOUT' ? 'probe_timeout' : 'probe_failed'
      result = {
        available: false,
        managed: false,
        command,
        version: null,
        binaryPath: null,
        domains: OCTO_CLI_DOMAINS,
        checkedAt,
        reason,
        repoUrl: OCTO_CLI_REPO_URL,
      }
    }
  }

  if (useCache) detectCache.set(cacheKey, result)
  return result
}

function platformArchPair(platform: NodeJS.Platform, arch: NodeJS.Architecture): { os: string; cpu: string } {
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : null
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null
  if (!os || !cpu) throw new Error('unsupported_platform')
  return { os, cpu }
}

function parseChecksumForAsset(checksumsText: string, assetName: string): string | null {
  for (const line of checksumsText.split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(\S+)\s*$/.exec(line.trim())
    if (match?.[1] && match[2] === assetName) return match[1].toLowerCase()
  }
  return null
}

export async function installOctoCli(options: InstallOctoCliOptions): Promise<InstallOctoCliResult> {
  const {
    binDir,
    fetchImpl = fetch,
    signal,
    platform = process.platform,
    arch = process.arch,
    exec,
  } = options
  if (!binDir || !isAbsolute(binDir)) throw new Error('invalid_bin_dir')
  const { os, cpu } = platformArchPair(platform, arch)
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(60_000)])
    : AbortSignal.timeout(60_000)

  const releaseBuf = await fetchBounded(fetchImpl, LATEST_RELEASE_API, {
    accept: 'application/vnd.github+json',
    maxBytes: 512 * 1024,
    signal: reqSignal,
  })
  const release = JSON.parse(releaseBuf.toString('utf8')) as {
    tag_name?: unknown
    assets?: Array<{ name?: unknown; browser_download_url?: unknown }>
  }
  const tag = typeof release?.tag_name === 'string' ? release.tag_name : ''
  const version = sanitizeVersion(tag)
  if (!version) throw new Error('release_not_found')

  const assets = Array.isArray(release.assets) ? release.assets : []
  const expectedArchive = `octo-cli_${version}_${os}_${cpu}.tar.gz`
  const archiveAsset = assets.find((a) => a?.name === expectedArchive && typeof a.browser_download_url === 'string')
  const checksumAsset = assets.find((a) => a?.name === 'checksums.txt' && typeof a.browser_download_url === 'string')
  if (!archiveAsset || !checksumAsset) throw new Error('release_asset_not_found')

  const [checksumsBuf, archiveBuf] = await Promise.all([
    fetchBounded(fetchImpl, checksumAsset.browser_download_url as string, { maxBytes: MAX_CHECKSUMS_BYTES, signal: reqSignal }),
    fetchBounded(fetchImpl, archiveAsset.browser_download_url as string, { maxBytes: MAX_ARCHIVE_BYTES, signal: reqSignal }),
  ])
  const expectedHash = parseChecksumForAsset(checksumsBuf.toString('utf8'), expectedArchive)
  if (!expectedHash) throw new Error('checksum_missing')
  const actualHash = createHash('sha256').update(archiveBuf).digest('hex')
  if (actualHash !== expectedHash) throw new Error('checksum_mismatch')

  const binName = binaryNameFor(platform)
  const binaryBuf = extractTarGzSingleFile(archiveBuf, binName)
  mkdirSync(binDir, { recursive: true, mode: 0o700 })
  const dest = join(binDir, binName)
  atomicWriteFile(dest, binaryBuf, 0o755)
  try {
    if (platform !== 'win32') chmodSync(dest, 0o755)
  } catch {
    // Ignore chmod failures on filesystems that don't support POSIX modes.
  }

  clearEcoCliCache()
  const status = detectOctoCli({ binDir, platform, bypassCache: true, ...(exec ? { exec } : {}) })
  if (!status.available) throw new Error('install_verification_failed')
  ensureBinInPath(binDir, platform)
  return { ok: true, tag, installedVersion: version, ...status }
}

export function compareSemver(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 {
  const parse = (v: string | null | undefined): number[] | null => {
    const clean = sanitizeVersion(String(v ?? ''))
    if (!clean) return null
    const core = clean.split('-')[0]!.split('+')[0]!
    const parts = core.split('.').map((n) => Number.parseInt(n, 10))
    return parts.length === 3 && parts.every(Number.isFinite) ? parts : null
  }
  const pa = parse(a)
  const pb = parse(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! > pb[i]! ? 1 : -1
  }
  return 0
}

export async function checkOctoCliUpdate(options: {
  readonly currentVersion?: string | null
  readonly fetchImpl?: typeof fetch
  readonly signal?: AbortSignal
} = {}): Promise<UpdateCheckResult> {
  const { currentVersion = null, fetchImpl = fetch, signal } = options
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    : AbortSignal.timeout(10_000)
  const releaseBuf = await fetchBounded(fetchImpl, LATEST_RELEASE_API, {
    accept: 'application/vnd.github+json',
    maxBytes: 256 * 1024,
    signal: reqSignal,
  })
  const release = JSON.parse(releaseBuf.toString('utf8')) as { tag_name?: unknown; html_url?: unknown }
  const latestVersion = sanitizeVersion(release?.tag_name)
  const rawUrl = typeof release?.html_url === 'string' ? release.html_url : ''
  const releaseUrl = rawUrl.startsWith(OCTO_CLI_REPO_URL) ? rawUrl : `${OCTO_CLI_REPO_URL}/releases`
  return {
    currentVersion,
    latestVersion,
    updateAvailable: Boolean(latestVersion && (!currentVersion || compareSemver(latestVersion, currentVersion) > 0)),
    releaseUrl,
  }
}

function selectDomains(includeDomains?: readonly string[]): readonly EcoDomain[] {
  if (!Array.isArray(includeDomains) || !includeDomains.length) return OCTO_CLI_DOMAINS
  const wanted = new Set(includeDomains.map((d) => String(d).toLowerCase()))
  const filtered = OCTO_CLI_DOMAINS.filter((d) => wanted.has(d.id))
  return filtered.length ? filtered : OCTO_CLI_DOMAINS
}

export function generateEcoAgentsSnippet(options: SnippetOptions = {}): string {
  const available = Boolean(options.available)
  const version = sanitizeVersion(options.version)
  const command = options.command && ALLOWED_COMMANDS.has(options.command) ? options.command : 'octo-cli'
  const domains = selectDomains(options.includeDomains)
  const statusLine = available
    ? `Detected: \`${command}\`${version ? ` v${version}` : ''}`
    : `Status: \`${command}\` not detected (install or verify PATH before invoking)`
  const rows = domains.map((d) => `- **${d.name}** (\`${d.skill}\`): ${d.capabilities.join(', ')}. ${d.sideEffectNote}`)
  return [
    '## Octo Ecosystem Orchestration',
    '',
    statusLine,
    '',
    '### Routing Rules',
    '- Use native IM channel tools (`octo_*`) for the current conversation, replies, cards, reactions, and progress updates.',
    `- Use \`${command}\` for broader ecosystem operations across Docs, Drive, HTML Docs, Loop, Mail, Marketplace, and cross-channel search.`,
    '- Never inspect, print, copy, or pass raw tokens, API keys, or credential files in tool calls or replies.',
    '- Treat destructive, external-sharing, mail-sending, and task-dispatch commands as side effects that require explicit confirmation.',
    '',
    '### Domains',
    ...rows,
    '',
  ].join('\n')
}

export function generateEcoSkillSnippet(options: SnippetOptions = {}): string {
  const command = options.command && ALLOWED_COMMANDS.has(options.command) ? options.command : 'octo-cli'
  const domains = selectDomains(options.includeDomains)
  const body = domains.map((d) => [
    `### ${d.name} (\`${d.skill}\`)`,
    `- Examples: ${d.readOnlyExamples.map((ex) => `\`${ex}\``).join(', ')}`,
    `- Safety: ${d.sideEffectNote}`,
  ].join('\n'))
  return [
    '---',
    'name: octo-ecosystem',
    'description: Orchestrate Octo Docs, Drive, HTML Docs, Loop, Mail, Marketplace, and Messaging via octo-cli alongside native IM tools.',
    '---',
    '',
    `# Octo Ecosystem (\`${command}\`)`,
    '',
    '- Prefer native IM tools for the active thread/DM/group reply path.',
    '- Never read or expose tokens, env secrets, or credential files.',
    '- Use `--version` only for availability checks; never dump auth configs.',
    '',
    ...body,
    '',
  ].join('\n')
}

function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Atomically insert or replace the managed Octo CLI orchestration block in `<cwd>/AGENTS.md`.
 * Rejects symlinks and content exceeding 32 KiB UTF-8.
 */
export function applyEcoToWorkspace(
  cwd: string,
  status: SnippetOptions = {},
): { readonly ok: true; readonly cwd: string; readonly file: 'AGENTS.md'; readonly version: string } {
  if (!cwd || !isAbsolute(cwd)) throw new Error('instruction_unavailable')
  const filePath = resolve(cwd, 'AGENTS.md')
  let existing = ''
  if (existsSync(filePath)) {
    const stat = lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_INSTRUCTION_BYTES) {
      throw new Error('instruction_unavailable')
    }
    existing = readFileSync(filePath, 'utf8')
  }
  const block = `${ECO_START}\n${generateEcoAgentsSnippet(status).trimEnd()}\n${ECO_END}`
  const startIdx = existing.indexOf(ECO_START)
  const endIdx = existing.indexOf(ECO_END)
  const nextText = startIdx >= 0 && endIdx > startIdx
    ? existing.slice(0, startIdx) + block + existing.slice(endIdx + ECO_END.length)
    : existing.trimEnd()
      ? `${existing.trimEnd()}\n\n${block}\n`
      : `${block}\n`
  if (Buffer.byteLength(nextText, 'utf8') > MAX_INSTRUCTION_BYTES) {
    throw new Error('instruction_too_large')
  }
  atomicWriteFile(filePath, nextText, 0o644)
  return { ok: true, cwd, file: 'AGENTS.md', version: hashText(nextText) }
}
