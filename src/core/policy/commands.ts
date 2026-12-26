/**
 * Safe slash command parser for the 8 v3.0 commands:
 *   /help /status /new /stop /compact /rules /tools /model
 *
 * `/new` is strictly clean with NO handoff summary.
 * Multi-segment POSIX paths pass through as normal text.
 */
import type { CommandPolicy, SendMode, SlashCommand } from '../../contracts/index.ts'

export interface ImControls {
  readonly sendMode: SendMode
  readonly dmCommands: CommandPolicy
  readonly groupCommands: CommandPolicy
  readonly allowFiles: boolean
}

export const DEFAULT_IM_CONTROLS: ImControls = Object.freeze({
  sendMode: 'queue',
  dmCommands: 'off',
  groupCommands: 'off',
  allowFiles: false,
})

export const SAFE_COMMANDS: readonly SlashCommand[] = Object.freeze([
  'help',
  'status',
  'new',
  'stop',
  'compact',
  'rules',
  'tools',
  'model',
])

export interface SlashCommandSpec {
  readonly command: SlashCommand
  readonly acceptsArg: boolean
  readonly cleanSessionReset?: boolean
  readonly handoffSummary?: false
}

export const SLASH_COMMAND_SPECS: Readonly<Record<SlashCommand, SlashCommandSpec>> = Object.freeze({
  help: Object.freeze({ command: 'help', acceptsArg: false }),
  status: Object.freeze({ command: 'status', acceptsArg: false }),
  new: Object.freeze({ command: 'new', acceptsArg: false, cleanSessionReset: true, handoffSummary: false }),
  stop: Object.freeze({ command: 'stop', acceptsArg: false }),
  compact: Object.freeze({ command: 'compact', acceptsArg: false }),
  rules: Object.freeze({ command: 'rules', acceptsArg: false }),
  tools: Object.freeze({ command: 'tools', acceptsArg: false }),
  model: Object.freeze({ command: 'model', acceptsArg: true }),
})

const SAFE_COMMAND_SET: ReadonlySet<string> = new Set(SAFE_COMMANDS)
const ARG_COMMANDS: ReadonlySet<string> = new Set(['model'])
const SAFE_MODEL_ARG_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/u
const RESERVED_PATH_PREFIXES: ReadonlySet<string> = new Set([
  ...SAFE_COMMANDS,
  'webhook',
  'shell',
  'exec',
  'reset',
  'card',
  'choose',
])
const ABSOLUTE_PATH_PREFIX_RE = /^\/([\p{L}\p{N}\p{M}._~+%-]+)\/(?=[\p{L}\p{N}\p{M}._~+%@-])/u
const MENTION_PREFIX_RE = /^(?:@\[[^\]\r\n]+\]|[@＠]\S+)\s+/u
const STRUCTURED_MENTION_RE = /^@\[([\w.-]+):[^\]\r\n]+\]$/u
const INVISIBLE_RE = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029\p{Cf}]/gu

export interface CommandMentionMeta {
  readonly uids?: readonly string[]
  readonly all?: boolean | number | null
  readonly ais?: boolean | number | null
  readonly humans?: boolean | number | null
}

export interface CommandRouteContext {
  readonly routeAllowed?: boolean
  readonly actorApproved?: boolean
  readonly hasAttachments?: boolean | null
  readonly channelType?: number
  readonly isBotOwner?: boolean
  readonly botUid?: string
  readonly mention?: CommandMentionMeta | null
}

export type ParsedSlashCommand =
  | { readonly kind: 'text' }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'command'; readonly command: SlashCommand; readonly arg?: string }

export function normalizeImControls(input: unknown): ImControls {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ...DEFAULT_IM_CONTROLS }
  }
  const obj = input as Record<string, unknown>
  const field = (key: string): unknown => (Object.hasOwn(obj, key) ? obj[key] : undefined)
  return {
    sendMode: field('sendMode') === 'steer' ? 'steer' : 'queue',
    dmCommands: field('dmCommands') === 'safe' ? 'safe' : 'off',
    groupCommands: field('groupCommands') === 'safe' ? 'safe' : 'off',
    allowFiles: field('allowFiles') === true,
  }
}

export function isValidModelArg(arg: unknown): arg is string {
  return typeof arg === 'string' && SAFE_MODEL_ARG_RE.test(arg) && !arg.includes('..')
}

function targetsOnlyBot(botUid: string | undefined, mention: CommandMentionMeta | null | undefined): boolean {
  if (typeof botUid !== 'string' || !botUid || !mention || !Array.isArray(mention.uids)) return false
  if (mention.uids.length !== 1 || mention.uids[0] !== botUid) return false
  return [mention.all, mention.ais, mention.humans].every(
    (value) => value === undefined || value === null || value === false || value === 0,
  )
}

export function parseSafeCommand(
  text: unknown,
  controls: unknown,
  route: CommandRouteContext = {},
): ParsedSlashCommand {
  if (typeof text !== 'string') return { kind: 'blocked' }

  const visible = text.replace(INVISIBLE_RE, (char) => (/\s/u.test(char) ? ' ' : ''))
  let body = visible.trim()
  let prefix: string | undefined
  let count = 0
  for (let match: RegExpExecArray | null; (match = MENTION_PREFIX_RE.exec(body)) !== null;) {
    if (++count === 1) prefix = match[0].trimEnd()
    body = body.slice(match[0].length)
  }
  if (!body.startsWith('/')) return { kind: 'text' }

  // Multi-segment POSIX paths pass through as normal conversation text,
  // except for reserved command/security prefixes.
  const pathMatch = ABSOLUTE_PATH_PREFIX_RE.exec(body)
  const firstSegment = pathMatch?.[1]?.toLowerCase()
  if (
    firstSegment
    && count <= 1
    && visible === text.replace(/\r?\n/g, (nl) => ' '.repeat(nl.length))
    && !RESERVED_PATH_PREFIXES.has(firstSegment)
  ) {
    return { kind: 'text' }
  }

  if (visible !== text) return { kind: 'blocked' }
  const match = /^\/([A-Za-z]+)(?:[ \t]+(\S+))?$/u.exec(body)
  if (!match || !match[1]) {
    const maybeCmd = /^\/([A-Za-z]+)/u.exec(body)?.[1]?.toLowerCase()
    if (maybeCmd && RESERVED_PATH_PREFIXES.has(maybeCmd)) return { kind: 'blocked' }
    return { kind: 'text' }
  }

  const command = match[1].toLowerCase()
  const arg = match[2]
  if (!SAFE_COMMAND_SET.has(command)) {
    return RESERVED_PATH_PREFIXES.has(command) ? { kind: 'blocked' } : { kind: 'text' }
  }
  if (
    count > 1
    || (arg !== undefined && (!ARG_COMMANDS.has(command) || !isValidModelArg(arg)))
    || route.routeAllowed !== true
    || route.actorApproved !== true
    || (route.hasAttachments !== undefined && route.hasAttachments !== null && route.hasAttachments !== false)
  ) {
    return { kind: 'blocked' }
  }

  const { dmCommands, groupCommands } = normalizeImControls(controls)
  if (route.channelType === 1) {
    if (dmCommands !== 'safe' || count > 0) return { kind: 'blocked' }
  } else if (route.channelType === 2 || route.channelType === 5) {
    if (groupCommands !== 'safe' || route.isBotOwner !== true || !targetsOnlyBot(route.botUid, route.mention)) {
      return { kind: 'blocked' }
    }
    if (prefix && /^[@＠]\[/u.test(prefix) && STRUCTURED_MENTION_RE.exec(prefix)?.[1] !== route.botUid) {
      return { kind: 'blocked' }
    }
  } else {
    return { kind: 'blocked' }
  }

  const typed = command as SlashCommand
  return arg !== undefined ? { kind: 'command', command: typed, arg } : { kind: 'command', command: typed }
}
