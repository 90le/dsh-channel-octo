import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFile, extractTarGzSingleFile } from './io-utils.js'
import { readInstruction, saveInstruction } from './workspace-instructions.js'

export const OCTO_CLI_REPO_URL = 'https://github.com/Mininglamp-OSS/octo-cli'
const LATEST_RELEASE_API = 'https://api.github.com/repos/Mininglamp-OSS/octo-cli/releases/latest'
const ALLOWED_GITHUB_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
const MAX_CHECKSUMS_BYTES = 64 * 1024

export const OCTO_CLI_DOMAINS = Object.freeze([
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

const ALLOWED_COMMANDS = new Set(['octo-cli', 'octo'])
const VERSION_RE = /(?:^|[^\d])(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,32})?)(?=$|[^\w.])/
const DEFAULT_TIMEOUT_MS = 8000

const binaryNameFor = (platform = process.platform) => (platform === 'win32' ? 'octo-cli.exe' : 'octo-cli')

export function ensureBinInPath(binDir) {
  if (typeof binDir !== 'string' || !binDir || !existsSync(binDir)) return false
  const sep = process.platform === 'win32' ? ';' : ':'
  const current = process.env.PATH ?? process.env.Path ?? ''
  const parts = current.split(sep).filter(Boolean)
  const match = process.platform === 'win32'
    ? parts.some(p => p.toLowerCase() === binDir.toLowerCase())
    : parts.includes(binDir)
  if (match) return false
  const updated = current ? `${binDir}${sep}${current}` : binDir
  process.env.PATH = updated
  if (process.platform === 'win32') process.env.Path = updated
  return true
}

function probeBinary(exec, target, timeoutMs) {
  try {
    return exec(target, ['version'], { timeoutMs })
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined
    if (code === 'ENOENT' || code === 'ETIMEDOUT') throw error
    return exec(target, ['--version'], { timeoutMs })
  }
}

function probeEnv() {
  const pathVal = process.env.PATH ?? process.env.Path ?? ''
  return process.platform === 'win32'
    ? {
        PATH: pathVal,
        Path: pathVal,
        PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD',
        SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
        USERPROFILE: process.env.USERPROFILE ?? '',
      }
    : { PATH: pathVal }
}

function defaultExec(command, args, { timeoutMs }) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: probeEnv(),
  })
}

function sanitizeVersion(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      const jsonVer = parsed?.data?.version ?? parsed?.version
      if (typeof jsonVer === 'string') {
        const m = jsonVer.match(VERSION_RE)
        if (m) return m[1]
      }
    } catch {}
  }
  const match = trimmed.slice(0, 1024).match(VERSION_RE)
  return match ? match[1] : null
}

function sanitizeCommand(command) {
  if (typeof command !== 'string' || !ALLOWED_COMMANDS.has(command)) throw new Error('invalid_octo_cli_command')
  return command
}

function assertAllowedUrl(rawUrl) {
  let parsed
  try { parsed = new URL(rawUrl) } catch { throw new Error('untrusted_download_origin') }
  if (parsed.protocol !== 'https:' || !ALLOWED_GITHUB_HOSTS.has(parsed.hostname)) {
    throw new Error('untrusted_download_origin')
  }
  return parsed.href
}

async function fetchBounded(fetchImpl, url, { accept, maxBytes, signal }) {
  const href = assertAllowedUrl(url)
  const res = await fetchImpl(href, {
    method: 'GET',
    redirect: 'follow',
    signal,
    headers: { 'User-Agent': 'dsh-channel-octo', ...(accept ? { Accept: accept } : {}) },
  })
  if (res.url) assertAllowedUrl(res.url)
  if (!res.ok) throw new Error('download_failed')
  const len = Number(res.headers?.get?.('content-length') ?? 0)
  if (len > maxBytes) throw new Error('download_too_large')
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.byteLength > maxBytes) throw new Error('download_too_large')
  return buf
}

export function detectOctoCli(options = {}) {
  const command = sanitizeCommand(options.command ?? 'octo-cli')
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 15_000) : DEFAULT_TIMEOUT_MS
  const exec = typeof options.exec === 'function' ? options.exec : defaultExec
  const checkedAt = options.now ? new Date(options.now).toISOString() : new Date().toISOString()
  const platform = options.platform ?? process.platform

  // 1) Prefer managed binary inside DSH private binDir if present.
  if (typeof options.binDir === 'string' && options.binDir) {
    const managedPath = join(options.binDir, binaryNameFor(platform))
    if (existsSync(managedPath)) {
      try {
        const output = probeBinary(exec, managedPath, timeoutMs)
        return {
          available: true,
          managed: true,
          command,
          version: sanitizeVersion(typeof output === 'string' ? output : String(output ?? '')),
          domains: OCTO_CLI_DOMAINS,
          checkedAt,
          repoUrl: OCTO_CLI_REPO_URL,
        }
      } catch {
        // Fall through to system PATH check.
      }
    }
  }

  // 2) Probe system PATH (zero credential env vars passed).
  try {
    const output = probeBinary(exec, command, timeoutMs)
    return {
      available: true,
      managed: false,
      command,
      version: sanitizeVersion(typeof output === 'string' ? output : String(output ?? '')),
      domains: OCTO_CLI_DOMAINS,
      checkedAt,
      repoUrl: OCTO_CLI_REPO_URL,
    }
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined
    const reason = code === 'ENOENT' ? 'binary_not_found' : code === 'ETIMEDOUT' ? 'probe_timeout' : 'probe_failed'
    return {
      available: false,
      managed: false,
      command,
      version: null,
      domains: OCTO_CLI_DOMAINS,
      checkedAt,
      reason,
      repoUrl: OCTO_CLI_REPO_URL,
    }
  }
}

function platformArchPair(platform, arch) {
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : platform === 'linux' ? 'linux' : null
  const cpu = arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null
  if (!os || !cpu) throw new Error('unsupported_platform')
  return { os, cpu }
}

function parseChecksumForAsset(checksumsText, assetName) {
  for (const line of checksumsText.split(/\r?\n/)) {
    const match = /^([a-fA-F0-9]{64})\s+\*?(\S+)\s*$/.exec(line.trim())
    if (match && match[2] === assetName) return match[1].toLowerCase()
  }
  return null
}

/**
 * Download, SHA-256 verify, and atomically install the official octo-cli binary
 * from GitHub Releases into a private binDir (zero shell execution, zero secrets).
 */
export async function installOctoCli({
  binDir,
  fetchImpl = fetch,
  signal,
  platform = process.platform,
  arch = process.arch,
  exec,
} = {}) {
  if (typeof binDir !== 'string' || !binDir) throw new Error('invalid_bin_dir')
  const { os, cpu } = platformArchPair(platform, arch)
  const reqSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000)

  const releaseBuf = await fetchBounded(fetchImpl, LATEST_RELEASE_API, {
    accept: 'application/vnd.github+json',
    maxBytes: 512 * 1024,
    signal: reqSignal,
  })
  const release = JSON.parse(releaseBuf.toString('utf8'))
  const tag = typeof release?.tag_name === 'string' ? release.tag_name : ''
  const version = sanitizeVersion(tag)
  if (!version) throw new Error('release_not_found')

  const assets = Array.isArray(release.assets) ? release.assets : []
  const expectedArchive = `octo-cli_${version}_${os}_${cpu}.tar.gz`
  const archiveAsset = assets.find(a => a?.name === expectedArchive && typeof a.browser_download_url === 'string')
  const checksumAsset = assets.find(a => a?.name === 'checksums.txt' && typeof a.browser_download_url === 'string')
  if (!archiveAsset || !checksumAsset) throw new Error('release_asset_not_found')

  const [checksumsBuf, archiveBuf] = await Promise.all([
    fetchBounded(fetchImpl, checksumAsset.browser_download_url, { maxBytes: MAX_CHECKSUMS_BYTES, signal: reqSignal }),
    fetchBounded(fetchImpl, archiveAsset.browser_download_url, { maxBytes: MAX_ARCHIVE_BYTES, signal: reqSignal }),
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
  try { if (platform !== 'win32') chmodSync(dest, 0o755) } catch {}

  const status = detectOctoCli({ binDir, platform, ...(exec ? { exec } : {}) })
  if (!status.available) throw new Error('install_verification_failed')
  ensureBinInPath(binDir)
  return { ok: true, tag, installedVersion: version, ...status }
}

export function compareSemver(a, b) {
  const parse = v => {
    const clean = sanitizeVersion(String(v ?? ''))
    if (!clean) return null
    const core = clean.split('-')[0].split('+')[0]
    const parts = core.split('.').map(n => Number.parseInt(n, 10))
    return parts.length === 3 && parts.every(Number.isFinite) ? parts : null
  }
  const pa = parse(a)
  const pb = parse(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1
  }
  return 0
}

export async function checkOctoCliUpdate({ currentVersion = null, fetchImpl = fetch, signal } = {}) {
  const reqSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    : AbortSignal.timeout(10_000)
  const releaseBuf = await fetchBounded(fetchImpl, LATEST_RELEASE_API, {
    accept: 'application/vnd.github+json',
    maxBytes: 256 * 1024,
    signal: reqSignal,
  })
  const release = JSON.parse(releaseBuf.toString('utf8'))
  const latestVersion = sanitizeVersion(release?.tag_name)
  const rawUrl = typeof release?.html_url === 'string' ? release.html_url : ''
  const releaseUrl = rawUrl.startsWith(OCTO_CLI_REPO_URL) ? rawUrl : `${OCTO_CLI_REPO_URL}/releases`
  return {
    currentVersion: currentVersion ?? null,
    latestVersion,
    updateAvailable: Boolean(latestVersion && (!currentVersion || compareSemver(latestVersion, currentVersion) > 0)),
    releaseUrl,
  }
}

function selectDomains(includeDomains) {
  if (!Array.isArray(includeDomains) || !includeDomains.length) return OCTO_CLI_DOMAINS
  const wanted = new Set(includeDomains.map(d => String(d).toLowerCase()))
  const filtered = OCTO_CLI_DOMAINS.filter(domain => wanted.has(domain.id))
  return filtered.length ? filtered : OCTO_CLI_DOMAINS
}

export function generateEcoAgentsSnippet(options = {}) {
  const available = Boolean(options.available)
  const version = sanitizeVersion(options.version)
  const command = ALLOWED_COMMANDS.has(options.command) ? options.command : 'octo-cli'
  const domains = selectDomains(options.includeDomains)
  const statusLine = available
    ? `Detected: \`${command}\`${version ? ` v${version}` : ''}`
    : `Status: \`${command}\` not detected (install or verify PATH before invoking)`
  const rows = domains.map(d => `- **${d.name}** (\`${d.skill}\`): ${d.capabilities.join(', ')}. ${d.sideEffectNote}`)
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

export function generateEcoSkillSnippet(options = {}) {
  const command = ALLOWED_COMMANDS.has(options.command) ? options.command : 'octo-cli'
  const domains = selectDomains(options.includeDomains)
  const body = domains.map(d => [
    `### ${d.name} (\`${d.skill}\`)`,
    `- Examples: ${d.readOnlyExamples.map(ex => `\`${ex}\``).join(', ')}`,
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

const ECO_START = '<!-- dsh-octo-cli:start -->'
const ECO_END = '<!-- dsh-octo-cli:end -->'

/**
 * Idempotently append or replace the Octo CLI orchestration block inside a workspace's AGENTS.md.
 */
export function applyEcoToWorkspace(cwd, status = {}) {
  const current = readInstruction(cwd, 'AGENTS.md')
  if (!current.revision) throw new Error('instruction_unavailable')
  const block = `${ECO_START}\n${generateEcoAgentsSnippet(status).trimEnd()}\n${ECO_END}`
  const existing = current.text ?? ''
  const startIdx = existing.indexOf(ECO_START)
  const endIdx = existing.indexOf(ECO_END)
  let nextText
  if (startIdx >= 0 && endIdx > startIdx) {
    nextText = existing.slice(0, startIdx) + block + existing.slice(endIdx + ECO_END.length)
  } else {
    nextText = existing.trimEnd() ? `${existing.trimEnd()}\n\n${block}\n` : `${block}\n`
  }
  saveInstruction(cwd, 'AGENTS.md', { revision: current.revision, text: nextText })
  return { ok: true, cwd, file: 'AGENTS.md' }
}
