/**
 * Pure virtual workspace tree projection for Octo sessions inside DSH's native WorkspaceBrowser.
 * Zero React/DOM dependencies; safe to unit-test in Node and bundle into the thin entry shell.
 */
import type { ConversationSummary } from '../../contracts/index.ts'

export const OCTO_FOLDER_PREFIX = 'dsh-octo:'
export const OCTO_PATH_PREFIX = 'octo-channel:/'

export interface OctoTreeLabels {
  readonly dm: string
  readonly group: string
  readonly topic: string
  readonly mainArea: string
  readonly otherTopics: string
  readonly botFallback: string
}

export interface RoutePart {
  readonly key: string
  readonly label: string
}

export interface SyntheticWorkspaceView {
  readonly workspaceId: string
  readonly id: string
  readonly path: string
  readonly title: string
  readonly createdAt: string
  readonly sessionIds: string[]
}

export interface ProjectedOctoWorkspaces {
  readonly items: SyntheticWorkspaceView[]
  readonly defaultExpansion: Record<string, boolean>
}

export function isSyntheticOctoWorkspace(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(OCTO_FOLDER_PREFIX)
}

export function shortId(raw: string): string {
  const s = raw.trim()
  if (s.length <= 8) return s
  return `${s.slice(0, 4)}…${s.slice(-4)}`
}

export function resolveGroupKey(row: ConversationSummary): string {
  if (row.type === 2) return row.groupId || row.address
  if (row.groupId) return row.groupId
  const sep = row.address.indexOf('____')
  return sep > 0 ? row.address.slice(0, sep) : ''
}

export function routeParts(
  row: ConversationSummary,
  multiBot: boolean,
  hasTopicsInGroup: boolean,
  labels: OctoTreeLabels,
): RoutePart[] {
  const parts: RoutePart[] = []
  if (multiBot) parts.push({ key: `bot:${row.accountId}`, label: row.accountLabel || labels.botFallback })
  if (row.type === 1) {
    parts.push({ key: 'dm', label: labels.dm })
    return parts
  }
  parts.push({ key: 'groups', label: labels.group })
  const groupKey = resolveGroupKey(row)
  if (!groupKey) {
    parts.push({ key: 'unknown', label: labels.otherTopics })
    return parts
  }
  const groupLabel = (row.type === 2 ? row.groupName || row.name : row.groupName) || `${labels.group} ${shortId(groupKey)}`
  parts.push({ key: `group:${groupKey}`, label: groupLabel })
  if (row.type === 5) {
    parts.push({ key: `topic:${row.address}`, label: row.name || `${labels.topic} ${shortId(row.address)}` })
  } else if (hasTopicsInGroup) {
    parts.push({ key: 'main', label: labels.mainArea })
  }
  return parts
}

export function projectOctoWorkspaces(
  rows: readonly ConversationSummary[],
  sessionById: Readonly<Record<string, { updatedAt?: number } | undefined>>,
  opts: {
    readonly multiBot: boolean
    readonly labels: OctoTreeLabels
    readonly archivedOnly: boolean
    readonly archivedIds?: readonly string[]
  },
): ProjectedOctoWorkspaces {
  const { multiBot, labels, archivedOnly } = opts
  const archivedSet = archivedOnly ? new Set(opts.archivedIds) : undefined

  const eligible: ConversationSummary[] = []
  const groupsWithTopics = new Set<string>()
  const groupKey = (row: ConversationSummary) => `${multiBot ? row.accountId : ''}:${resolveGroupKey(row)}`
  for (const row of rows) {
    if (!sessionById[row.id]) continue
    if (archivedSet && !archivedSet.has(row.id)) continue
    eligible.push(row)
    if (row.type === 5) groupsWithTopics.add(groupKey(row))
  }

  type Folder = Omit<SyntheticWorkspaceView, 'sessionIds'> & { sessionIds: string[] }
  const folderMap = new Map<string, Folder>()
  const defaultExpansion: Record<string, boolean> = {}

  let hasMain = false
  for (const row of eligible) {
    const hasTopics = row.type === 2 && groupsWithTopics.has(groupKey(row))
    if (hasTopics) hasMain = true
    const parts = routeParts(row, multiBot, hasTopics, labels)
    const encodedKeys: string[] = []
    const updated = Number(row.updatedAt || sessionById[row.id]?.updatedAt || 0)
    const createdAt = Number.isFinite(updated) && updated > 0 ? new Date(updated).toISOString() : ''

    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!
      encodedKeys.push(encodeURIComponent(part.key))
      const isLeaf = i === parts.length - 1
      if (archivedOnly && !isLeaf) continue
      const keyPath = encodedKeys.join('/')
      const id = `${OCTO_FOLDER_PREFIX}${keyPath}`
      let folder = folderMap.get(id)
      if (!folder) {
        defaultExpansion[id] = true
        folder = {
          workspaceId: id,
          id,
          path: `${OCTO_PATH_PREFIX}${keyPath}`,
          title: archivedOnly ? parts.map((p) => p.label).join(' / ') : part.label,
          createdAt,
          sessionIds: isLeaf ? [row.id] : [],
        }
        folderMap.set(id, folder)
      } else if (isLeaf) {
        folder.sessionIds.push(row.id)
      }
    }
  }

  const items = new Array<Folder>(folderMap.size)
  let cursor = 0
  // A main folder belongs at the earlier of its own slot and the first
  // sibling topic. Removing a consumed main preserves all other insertion slots.
  for (const folder of folderMap.values()) {
    const topic = hasMain ? folder.id.lastIndexOf('/topic%3A') : -1
    if (topic >= 0) {
      const main = folderMap.get(folder.id.slice(0, topic) + '/main')
      if (main) {
        items[cursor++] = main
        folderMap.delete(main.id)
      }
    } else if (folder.id.endsWith('/main')) {
      folderMap.delete(folder.id)
    }
    items[cursor++] = folder
  }

  for (const folder of items) {
    if (folder.sessionIds.length > 1) folder.sessionIds = [...new Set(folder.sessionIds)]
  }
  return { items, defaultExpansion }
}

export function filterSessionList<
  T extends { readonly ids: readonly string[]; readonly byId: Readonly<Record<string, unknown>> },
>(raw: T, allow: (id: string) => boolean): T {
  const visible = raw.ids.filter((id) => raw.byId[id] !== undefined && allow(id))
  if (visible.length === raw.ids.length) return raw
  const byId: Record<string, unknown> = {}
  for (const id of visible) byId[id] = raw.byId[id]
  return { ...raw, ids: visible, byId }
}

export function filterTaskWorkspaces<
  T extends { readonly items: ReadonlyArray<{ readonly sessionIds?: readonly string[] }> },
>(raw: T, isOcto: (id: string) => boolean): T {
  const items = raw.items.filter((ws) => !(ws.sessionIds?.length && ws.sessionIds.every(isOcto)))
  return items.length === raw.items.length ? raw : { ...raw, items }
}
