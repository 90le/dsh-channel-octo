import { useMemo, useState } from 'react'
import type { BotKind, ChannelSummary, ChannelType } from '../../contracts/index.ts'
import type { Translator } from '../i18n/index.ts'
import { Button, Notice, Pill } from './Primitives.tsx'
import { filterChannels, type ChannelFilter } from './channel-filter.ts'

export { filterChannels, type ChannelFilter }

export function channelTypeLabel(t: Translator, type: ChannelType): string {
  if (type === 1) return t('channelDm')
  if (type === 2) return t('channelGroup')
  return t('channelTopic')
}

export interface ChannelPickerProps {
  readonly t: Translator
  readonly channels: readonly ChannelSummary[]
  readonly selectedId: string
  readonly onSelect: (channel: ChannelSummary) => void
  readonly onFetchLive?: () => void
  readonly fetching?: boolean
  readonly botKind?: BotKind
  readonly allowedFilters?: readonly ChannelFilter[]
}

export function ChannelPicker({
  t,
  channels,
  selectedId,
  onSelect,
  onFetchLive,
  fetching = false,
  botKind = 'user',
  allowedFilters = ['all', 'group', 'topic', 'dm'],
}: ChannelPickerProps) {
  const [filter, setFilter] = useState<ChannelFilter>(allowedFilters[0] ?? 'all')
  const [query, setQuery] = useState('')

  const visible = useMemo(
    () => filterChannels(channels, filter, query),
    [channels, filter, query],
  )

  const filterLabel = (f: ChannelFilter): string => {
    if (f === 'group') return t('channelGroup')
    if (f === 'topic') return t('channelTopic')
    if (f === 'dm') return t('channelDm')
    return t('channelAll')
  }

  return (
    <div className="dsho-v3-picker">
      {botKind === 'app' && (
        <Notice tone="info">{t('channelAppBotNote')}</Notice>
      )}
      <div className="dsho-v3-picker-toolbar">
        <input
          type="search"
          className="dsho-v3-input"
          value={query}
          placeholder={t('channelSearchPlaceholder')}
          aria-label={t('channelSearchPlaceholder')}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="dsho-v3-picker-filters" role="group">
          {allowedFilters.map((f) => (
            <Button
              key={f}
              size="sm"
              variant={filter === f ? 'primary' : 'default'}
              aria-pressed={filter === f}
              onClick={() => setFilter(f)}
            >
              {filterLabel(f)}
            </Button>
          ))}
        </div>
        {onFetchLive && botKind !== 'app' && (
          <Button size="sm" onClick={onFetchLive} disabled={fetching}>
            {fetching ? t('saving') : t('channelFetchLive')}
          </Button>
        )}
      </div>

      {visible.length === 0 ? (
        <div className="dsho-v3-muted" style={{ padding: '12px 6px', textAlign: 'center' }}>
          {t('channelEmpty')}
        </div>
      ) : (
        <div className="dsho-v3-picker-list" role="listbox">
          {visible.map((ch) => {
            const active = ch.channelId === selectedId
            const meta = ch.channelType === 5 && ch.groupName
              ? `${ch.groupName} · ${ch.channelId}`
              : ch.channelId
            return (
              <button
                key={`${ch.channelType}:${ch.channelId}`}
                type="button"
                role="option"
                aria-selected={active}
                className="dsho-v3-picker-item"
                onClick={() => onSelect(ch)}
              >
                <span className="dsho-v3-picker-main">
                  <span className="dsho-v3-picker-name">{ch.name || ch.channelId}</span>
                  <span className="dsho-v3-picker-meta">{meta}</span>
                </span>
                <span className="dsho-v3-row">
                  <Pill tone={ch.source === 'live' ? 'good' : 'neutral'}>
                    {ch.source === 'live' ? t('channelSourceLive') : t('channelSourceLocal')}
                  </Pill>
                  <Pill tone={ch.channelType === 5 ? 'accent' : 'neutral'}>
                    {channelTypeLabel(t, ch.channelType)}
                  </Pill>
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}
