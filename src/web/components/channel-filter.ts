/**
 * Pure channel filter helper (zero React/JSX, Node 24 native .ts testable).
 */
import type { ChannelSummary } from '../../contracts/index.ts'

export type ChannelFilter = 'all' | 'group' | 'topic' | 'dm'

export function filterChannels(
  channels: readonly ChannelSummary[],
  filter: ChannelFilter,
  query: string,
): ChannelSummary[] {
  const q = query.trim().toLowerCase()
  return channels.filter((ch) => {
    if (filter === 'group' && ch.channelType !== 2) return false
    if (filter === 'topic' && ch.channelType !== 5) return false
    if (filter === 'dm' && ch.channelType !== 1) return false
    if (!q) return true
    return (
      ch.name.toLowerCase().includes(q)
      || ch.channelId.toLowerCase().includes(q)
      || (ch.groupName?.toLowerCase().includes(q) ?? false)
      || (ch.groupId?.toLowerCase().includes(q) ?? false)
    )
  })
}
