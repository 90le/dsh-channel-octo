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
  const bot: RoutePart[] = multiBot
    ? [{ key: `bot:${row.accountId}`, label: row.accountLabel || labels.botFallback }]
    : []
  if (row.type === 1) {
    return [...bot, { key: 'dm', label: labels.dm }]
  }
  const groups: RoutePart[] = [...bot, { key: 'groups', label: labels.group }]
  const groupKey = resolveGroupKey(row)
  if (!groupKey) {
    return [...groups, { key: 'unknown', label: labels.otherTopics }]
  }
  const groupLabel = (row.type === 2 ? row.groupName || row.name : row.groupName) || `${labels.group} ${shortId(groupKey)}`
  const groupPart: RoutePart = { key: `group:${groupKey}`, label: groupLabel }
  if (row.type === 5) {
    return [
      ...groups,
      groupPart,
      { key: `topic:${row.address}`, label: row.name || `${labels.topic} ${shortId(row.address)}` },
    ]
  }
  if (hasTopicsInGroup) {
    return [...groups, groupPart, { key: 'main', label: labels.mainArea }]
  }
  return [...groups, groupPart]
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
  const archivedSet = opts.archivedIds ? new Set(opts.archivedIds) : undefined

  const eligible: ConversationSummary[] = []
  const groupsWithTopics = new Set<string>()
  for (const row of rows) {
    if (!sessionById[row.id]) continue
    if (archivedOnly && (!archivedSet || !archivedSet.has(row.id))) continue
    eligible.push(row)
    if (row.type === 5) {
      const gk = resolveGroupKey(row)
      if (gk) groupsWithTopics.add(`${multiBot ? row.accountId : ''}:${gk}`)
    }
  }

  const folderMap = new Map<string, SyntheticWorkspaceView>()
  const memberSets = new Map<string, Set<string>>()
  const defaultExpansion: Record<string, boolean> = {}

  for (const row of eligible) {
    const gk = resolveGroupKey(row)
    const hasTopics = Boolean(gk) && groupsWithTopics.has(`${multiBot ? row.accountId : ''}:${gk}`)
    const parts = routeParts(row, multiBot, hasTopics, labels)
    const encodedKeys: string[] = []
    const partLabels: string[] = []
    const updated = Number(row.updatedAt || sessionById[row.id]?.updatedAt || 0)
    const createdAt = Number.isFinite(updated) && updated > 0 ? new Date(updated).toISOString() : ''

    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!
      encodedKeys.push(encodeURIComponent(part.key))
      partLabels.push(part.label)
      const isLeaf = i === parts.length - 1
      if (archivedOnly && !isLeaf) continue
      const keyPath = encodedKeys.join('/')
      const id = `${OCTO_FOLDER_PREFIX}${keyPath}`
      defaultExpansion[id] = true
      let folder = folderMap.get(id)
      if (!folder) {
        folder = {
          workspaceId: id,
          id,
          path: `${OCTO_PATH_PREFIX}${keyPath}`,
          title: archivedOnly ? partLabels.join(' / ') : part.label,
          createdAt,
          sessionIds: [],
        }
        folderMap.set(id, folder)
        memberSets.set(id, new Set())
      }
      if (isLeaf) {
        const seen = memberSets.get(id)!
        if (!seen.has(row.id)) {
          seen.add(row.id)
          folder.sessionIds.push(row.id)
        }
      }
    }
  }

  const items = [...folderMap.values()]
  // Place each group's main folder before its topic siblings.
  for (const main of folderMap.values()) {
    if (!main.path.endsWith('/main')) continue
    const topicPrefix = `${main.path.slice(0, -4)}topic%3A`
    const firstTopicIdx = items.findIndex((f) => f.path.startsWith(topicPrefix))
    const curIdx = items.indexOf(main)
    if (firstTopicIdx >= 0 && firstTopicIdx < curIdx) {
      items.splice(curIdx, 1)
      items.splice(firstTopicIdx, 0, main)
    }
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
