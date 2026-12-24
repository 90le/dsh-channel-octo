import { execFileSync } from 'node:child_process'

export const OCTO_CLI_DOMAINS = Object.freeze([
  Object.freeze({
    id: 'docs',
    name: 'Docs',
    skill: 'octo-docs',
    capabilities: Object.freeze(['read', 'create', 'edit-body', 'spreadsheets', 'whiteboards', 'slides', 'comments', 'snapshots']),
    readOnlyExamples: Object.freeze(['octo docs get <doc-id>', 'octo docs list']),
    sideEffectNote: 'Bots cannot delete documents; confirm before bulk edits or sharing changes.',
  }),
  Object.freeze({
    id: 'drive',
    name: 'Drive',
    skill: 'octo-drive',
    capabilities: Object.freeze(['spaces', 'folders', 'upload', 'download', 'share-links', 'invites']),
    readOnlyExamples: Object.freeze(['octo drive spaces', 'octo drive ls <folder-id>']),
    sideEffectNote: 'Confirm before creating public share links or inviting external users.',
  }),
  Object.freeze({
    id: 'html',
    name: 'HTML Docs',
    skill: 'octo-html',
    capabilities: Object.freeze(['create', 'versions', 'drafts', 'sharing', 'media', 'comments', 'element-edits']),
    readOnlyExamples: Object.freeze(['octo html get <doc-id>', 'octo html versions <doc-id>']),
    sideEffectNote: 'Separate backend from CRDT octo-docs; bots cannot delete HTML documents.',
  }),
  Object.freeze({
    id: 'loop',
    name: 'Loop',
    skill: 'octo-loop',
    capabilities: Object.freeze(['tasks', 'comments', 'projects', 'labels', 'experts', 'expert-teams', 'dispatch']),
    readOnlyExamples: Object.freeze(['octo loop tasks list', 'octo loop experts list']),
    sideEffectNote: 'Confirm before dispatching runs or changing task status with mention side effects.',
  }),
  Object.freeze({
    id: 'mail',
    name: 'Mail',
    skill: 'octo-mail',
    capabilities: Object.freeze(['read', 'search', 'drafts', 'send', 'delivery-status']),
    readOnlyExamples: Object.freeze(['octo mail list', 'octo mail search <query>']),
    sideEffectNote: 'Policy-aware sending; confirm before sending mail to external recipients.',
  }),
  Object.freeze({
    id: 'marketplace',
    name: 'Marketplace',
    skill: 'octo-marketplace',
    capabilities: Object.freeze(['search', 'inspect', 'install', 'review', 'update', 'publish']),
    readOnlyExamples: Object.freeze(['octo marketplace search <query>']),
    sideEffectNote: 'Confirm before installing, updating, or publishing plugins.',
  }),
  Object.freeze({
    id: 'messaging',
    name: 'Messaging',
    skill: 'octo-messaging',
    capabilities: Object.freeze(['search', 'sync', 'read-receipts', 'groups', 'threads', 'send', 'edit']),
    readOnlyExamples: Object.freeze(['octo messages search <query>', 'octo messages groups']),
    sideEffectNote: 'Prefer native IM tools for the current conversation; App Bots are DM-only.',
  }),
])

const ALLOWED_COMMANDS = new Set(['octo-cli', 'octo'])
const VERSION_RE = /\b(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]{1,32})?)\b/
const DEFAULT_TIMEOUT_MS = 3000

function defaultExec(command, args, { timeoutMs }) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '' },
  })
}

function sanitizeVersion(raw) {
  if (typeof raw !== 'string') return null
  const firstLine = raw.split(/\r?\n/, 1)[0].slice(0, 128)
  const match = firstLine.match(VERSION_RE)
  return match ? match[1] : null
}

function sanitizeCommand(command) {
  if (typeof command !== 'string' || !ALLOWED_COMMANDS.has(command)) {
    throw new Error('invalid_octo_cli_command')
  }
  return command
}

/**
 * Read-only detector for `octo-cli` availability and version.
 * Never reads tokens, env secrets, or credential files.
 */
export function detectOctoCli(options = {}) {
  const command = sanitizeCommand(options.command ?? 'octo-cli')
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 10_000)
    : DEFAULT_TIMEOUT_MS
  const exec = typeof options.exec === 'function' ? options.exec : defaultExec
  const checkedAt = options.now ? new Date(options.now).toISOString() : new Date().toISOString()

  try {
    const output = exec(command, ['--version'], { timeoutMs })
    const version = sanitizeVersion(typeof output === 'string' ? output : String(output ?? ''))
    return {
      available: true,
      command,
      version,
      domains: OCTO_CLI_DOMAINS,
      checkedAt,
    }
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined
    const reason = code === 'ENOENT'
      ? 'binary_not_found'
      : code === 'ETIMEDOUT'
        ? 'probe_timeout'
        : 'probe_failed'
    return {
      available: false,
      command,
      version: null,
      domains: OCTO_CLI_DOMAINS,
      checkedAt,
      reason,
    }
  }
}

function selectDomains(includeDomains) {
  if (!Array.isArray(includeDomains) || !includeDomains.length) return OCTO_CLI_DOMAINS
  const wanted = new Set(includeDomains.map(d => String(d).toLowerCase()))
  const filtered = OCTO_CLI_DOMAINS.filter(domain => wanted.has(domain.id))
  return filtered.length ? filtered : OCTO_CLI_DOMAINS
}

/**
 * Generates an AGENTS.md snippet for orchestrating `octo-cli` alongside native IM tools.
 */
export function generateEcoAgentsSnippet(options = {}) {
  const available = Boolean(options.available)
  const version = sanitizeVersion(options.version)
  const command = ALLOWED_COMMANDS.has(options.command) ? options.command : 'octo-cli'
  const domains = selectDomains(options.includeDomains)
  const statusLine = available
    ? `Detected: \`${command}\`${version ? ` v${version}` : ''}`
    : `Status: \`${command}\` not detected (install or verify PATH before invoking)`

  const rows = domains.map(d =>
    `- **${d.name}** (\`${d.skill}\`): ${d.capabilities.join(', ')}. ${d.sideEffectNote}`,
  )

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

/**
 * Generates a compact SKILL.md snippet for workspace `octo-cli` orchestration.
 */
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
