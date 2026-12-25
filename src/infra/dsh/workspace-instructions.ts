/**
 * Safe workspace instruction reader & writer for AGENTS.md and SOUL.md.
 * Enforces UTF-8 <= 32 KiB, symlink/hardlink rejection, Linux fd anchoring,
 * and SHA-256 disk-revision optimistic conflict detection.
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  chownSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'

export const INSTRUCTION_FILES = ['AGENTS.md', 'SOUL.md'] as const
export type InstructionFileName = (typeof INSTRUCTION_FILES)[number]

export const INSTRUCTION_MAX_BYTES = 32 * 1024

export type InstructionState =
  | 'missing'
  | 'present'
  | 'unsafe'
  | 'too-large'
  | 'invalid-text'
  | 'unavailable'

export interface InstructionView {
  readonly state: InstructionState
  readonly revision?: string
  readonly text?: string
  readonly bytes?: number
}

export interface SaveInstructionInput {
  readonly text: string
  readonly revision: string
}

interface InspectResult extends InstructionView {
  readonly stat?: Stats
}

function fail(code: string): never {
  throw new Error(code)
}

function isInstructionFile(name: string): name is InstructionFileName {
  return name === 'AGENTS.md' || name === 'SOUL.md'
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

function snapshot(stat: Stats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
}

function validText(text: unknown): text is string {
  return (
    typeof text === 'string' &&
    text.isWellFormed() &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text)
  )
}

function inWorkspace<T>(
  cwd: string,
  use: (root: string, recheck: () => void) => T,
): T {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) fail('workspace_unavailable')
  let fd: number | undefined
  try {
    if (!lstatSync(cwd).isDirectory()) fail('workspace_unavailable')
    const root = realpathSync(cwd)
    const dir = lstatSync(root)
    if (!dir.isDirectory()) fail('workspace_unavailable')
    // Anchor writes to the opened directory fd on Linux against parent renames.
    if (process.platform === 'linux') {
      fd = openSync(root, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW)
      if (!sameFile(dir, fstatSync(fd))) fail('workspace_unavailable')
    }
    const recheck = (): void => {
      if (
        realpathSync(cwd) !== root ||
        !lstatSync(cwd).isDirectory() ||
        !sameFile(dir, lstatSync(root))
      ) {
        fail('instruction_changed')
      }
    }
    recheck()
    return use(fd === undefined ? root : '/proc/self/fd/' + fd, recheck)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function inspect(filePath: string): InspectResult {
  let before: Stats
  try {
    before = lstatSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { state: 'missing', revision: 'missing', text: '', bytes: 0 }
    }
    throw error
  }
  if (!before.isFile() || before.nlink !== 1) return { state: 'unsafe' }
  if (before.size > INSTRUCTION_MAX_BYTES) return { state: 'too-large' }

  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0)
  const fd = openSync(filePath, flags)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1 || !sameFile(before, stat)) {
      return { state: 'unsafe' }
    }
    const bytes = Buffer.alloc(INSTRUCTION_MAX_BYTES + 1)
    let size = 0
    let count = 0
    while (size < bytes.length && (count = readSync(fd, bytes, size, bytes.length - size, null)) > 0) {
      size += count
    }
    if (size > INSTRUCTION_MAX_BYTES) return { state: 'too-large' }
    if (snapshot(stat) !== snapshot(fstatSync(fd)) || snapshot(stat) !== snapshot(lstatSync(filePath))) {
      return { state: 'unavailable' }
    }
    const content = bytes.subarray(0, size)
    let text: string
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content)
    } catch {
      return { state: 'invalid-text' }
    }
    if (!validText(text)) return { state: 'invalid-text' }
    const revision = createHash('sha256')
      .update(snapshot(stat))
      .update('\0')
      .update(content)
      .digest('hex')
    return { state: 'present', text, revision, bytes: size, stat }
  } finally {
    closeSync(fd)
  }
}

function stripStat(result: InspectResult): InstructionView {
  return {
    state: result.state,
    ...(result.revision !== undefined ? { revision: result.revision } : {}),
    ...(result.text !== undefined ? { text: result.text } : {}),
    ...(result.bytes !== undefined ? { bytes: result.bytes } : {}),
  }
}

export function readInstruction(cwd: string, name: string): InstructionView {
  if (!isInstructionFile(name)) fail('invalid_instruction')
  try {
    return inWorkspace(cwd, (root) => stripStat(inspect(join(root, name))))
  } catch {
    return { state: 'unavailable' }
  }
}

export function saveInstruction(cwd: string, name: string, input: SaveInstructionInput): InstructionView {
  if (
    !isInstructionFile(name) ||
    !validText(input?.text) ||
    Buffer.byteLength(input.text, 'utf8') > INSTRUCTION_MAX_BYTES ||
    typeof input.revision !== 'string' ||
    !/^(?:missing|[a-f0-9]{64})$/u.test(input.revision)
  ) {
    fail('invalid_instruction')
  }
  return inWorkspace(cwd, (root, recheck) => {
    const filePath = join(root, name)
    const current = inspect(filePath)
    if (!current.revision || current.revision !== input.revision) {
      fail('instruction_changed')
    }
    if (current.stat) accessSync(filePath, fsConstants.W_OK)
    if (current.state === 'present' && current.text === input.text) {
      return stripStat(current)
    }

    const pending = join(root, '.octo-instructions-' + randomUUID())
    let staged = false
    try {
      const fd = openSync(pending, 'wx', 0o600)
      staged = true
      try {
        writeFileSync(fd, input.text, { encoding: 'utf8', flush: true })
      } finally {
        closeSync(fd)
      }
      if (current.stat && typeof process.getuid === 'function') {
        const stagedStat = lstatSync(pending)
        if (stagedStat.uid !== current.stat.uid || stagedStat.gid !== current.stat.gid) {
          chownSync(pending, current.stat.uid, current.stat.gid)
        }
        chmodSync(pending, current.stat.mode & 0o777)
      }
      recheck()
      if (inspect(filePath).revision !== current.revision) {
        fail('instruction_changed')
      }
      if (current.state === 'missing') {
        try {
          linkSync(pending, filePath)
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
            fail('instruction_changed')
          }
          throw error
        }
      } else {
        renameSync(pending, filePath)
      }
    } finally {
      if (staged) {
        try {
          unlinkSync(pending)
        } catch {
          // Best-effort cleanup of temp file.
        }
      }
    }
    return stripStat(inspect(filePath))
  })
}

export function readWorkspaceInstructions(cwd: string): {
  cwd: string
  files: Record<InstructionFileName, { exists: boolean; text: string; version: string; bytes: number }>
} {
  const toDto = (view: InstructionView) => ({
    exists: view.state === 'present',
    text: view.text ?? '',
    version: view.revision ?? 'unavailable',
    bytes: view.bytes ?? 0,
  })
  return {
    cwd,
    files: {
      'AGENTS.md': toDto(readInstruction(cwd, 'AGENTS.md')),
      'SOUL.md': toDto(readInstruction(cwd, 'SOUL.md')),
    },
  }
}
