import { useMemo, useState } from 'react'
import type {
  AccountSummary,
  ChannelSummary,
  ChannelType,
  ProactiveRoute,
} from '../../contracts/index.ts'
import { errorText, type Translator } from '../i18n/index.ts'
import { ApiError, type ApiClient } from '../store/api-client.ts'
import { useMutation, useQuery } from '../store/hooks.ts'
import {
  Badge,
  Button,
  EmptyState,
  Field,
  Notice,
  Pill,
  SectionHeader,
} from '../components/Primitives.tsx'
import { ChannelPicker, channelTypeLabel } from '../components/ChannelPicker.tsx'

function randomIdemKey(): string {
  return `studio-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export interface ProactiveViewProps {
  readonly onDirty?: (value:boolean)=>void
  readonly t: Translator
  readonly api: ApiClient
  readonly account: AccountSummary | undefined
  readonly canManage: boolean
}

export function ProactiveView({ t, api, account, canManage, onDirty }: ProactiveViewProps) {
  const [liveChannels, setLiveChannels] = useState<ChannelSummary[] | null>(null)
  const [selectedChannel, setSelectedChannel] = useState<ChannelSummary | null>(null)
  const [label, setLabel] = useState('')
  const [enabled, setEnabled] = useState(true)
  const [rateMax, setRateMax] = useState(10)
  const [rateWindowSec, setRateWindowSec] = useState(60)
  const [quietEnabled, setQuietEnabled] = useState(false)
  const [quietStart, setQuietStart] = useState('22:00')
  const [quietEnd, setQuietEnd] = useState('08:00')
  const [quietOffset, setQuietOffset] = useState(480)
  const [routeNotice, setRouteNotice] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null)

  const [confirmTarget, setConfirmTarget] = useState('')
  const [testRouteKey, setTestRouteKey] = useState('')
  const [testText, setTestText] = useState(t('proactiveTestDefaultText'))
  const [testIdem, setTestIdem] = useState(randomIdemKey)
  const [testNotice, setTestNotice] = useState<{ tone: 'good' | 'warn' | 'bad'; text: string } | null>(null)

  const routesQuery = useQuery(
    (signal) => api.fetchProactiveRoutes(account!.id, signal),
    [account?.id],
    { enabled: Boolean(account) },
  )

  const channelsQuery = useQuery(
    (signal) => api.fetchChannels(account!.id, false, signal),
    [account?.id],
    { enabled: Boolean(account) },
  )

  const fetchLiveMutation = useMutation(async (_: void, signal) => {
    if (!account) return null
    return api.fetchChannels(account.id, true, signal)
  })

  const saveRouteMutation = useMutation(async (route: ProactiveRoute, signal) => {
    if (!account) return null
    return api.saveProactiveRoute(account.id, route, signal)
  })

  const pushMutation = useMutation(async (route: { channel_type: ChannelType; channel_id: string }, signal) => {
    if (!account) return null
    return api.sendProactivePush(account.id, {
      channel_type: route.channel_type,
      channel_id: route.channel_id,
      idempotencyKey: testIdem.trim() || randomIdemKey(),
      text: testText,
    }, signal)
  })

  const routes = routesQuery.data?.routes ?? []
  const channels = useMemo(
    () => liveChannels ?? channelsQuery.data?.channels ?? [],
    [liveChannels, channelsQuery.data?.channels],
  )

  const loadRouteIntoForm = (route: ProactiveRoute) => {
    setSelectedChannel({
      channelType: route.channel_type,
      channelId: route.channel_id,
      name: route.label || route.channel_id,
      source: 'local',
    })
    setLabel(route.label ?? '')
    setEnabled(route.enabled)
    setRateMax(route.rateLimit.max)
    setRateWindowSec(Math.max(1, Math.round(route.rateLimit.windowMs / 1_000)))
    if (route.quietHours) {
      setQuietEnabled(true)
      setQuietStart(route.quietHours.start)
      setQuietEnd(route.quietHours.end)
      setQuietOffset(route.quietHours.timezoneOffsetMinutes)
    } else {
      setQuietEnabled(false)
    }
    setRouteNotice(null)
  }

  const handleSaveRoute = async () => {
    if (!selectedChannel) return
    setRouteNotice(null)
    const route: ProactiveRoute = {
      channel_type: selectedChannel.channelType,
      channel_id: selectedChannel.channelId,
      label: label.trim() || selectedChannel.name || null,
      enabled,
      rateLimit: {
        max: Math.max(1, Math.min(1000, Math.round(rateMax))),
        windowMs: Math.max(1_000, Math.min(86_400_000, Math.round(rateWindowSec * 1_000))),
      },
      quietHours: quietEnabled
        ? {
            start: quietStart,
            end: quietEnd,
            timezoneOffsetMinutes: Math.max(-720, Math.min(840, Math.round(quietOffset))),
          }
        : null,
    }
    try {
      await saveRouteMutation.mutate(route)
      onDirty?.(false)
      routesQuery.reload()
      setRouteNotice({ tone: 'good', text: t('proactiveSaved') })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'invalid_route'
      setRouteNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleToggleRoute = async (route: ProactiveRoute) => {
    setRouteNotice(null)
    try {
      await saveRouteMutation.mutate({ ...route, enabled: !route.enabled })
      routesQuery.reload()
      setRouteNotice({ tone: 'good', text: t('proactiveSaved') })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'invalid_route'
      setRouteNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleTestPush = async () => {
    const activeRoute = routes.find((r) => r.enabled && `${r.channel_type}:${r.channel_id}` === testRouteKey)
    if (!canManage || !account?.enabled || !testText.trim() || routesQuery.loading || routesQuery.error || confirmTarget !== testRouteKey) return
    setConfirmTarget('')
    if (!activeRoute) return
    setTestNotice(null)
    try {
      const res = await pushMutation.mutate({
        channel_type: activeRoute.channel_type,
        channel_id: activeRoute.channel_id,
      })
      if (!res) return
      if (res.ok && !res.blocked) {
        setTestNotice({ tone: 'good', text: t('proactiveTestOk', { count: res.delivered ?? 1 }) })
        setTestIdem(randomIdemKey())
      } else {
        setTestNotice({ tone: 'warn', text: t('proactiveTestBlocked', { reason: res.reason ?? 'blocked' }) })
      }
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'invalid_route'
      setTestNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  if (!account) {
    return (
      <div className="dsho-v3-view">
        <EmptyState title={t('botsEmptyTitle')} description={t('botsEmptyDesc')} />
      </div>
    )
  }

  const recipient = routes.find(r => r.enabled && `${r.channel_type}:${r.channel_id}` === testRouteKey)
  const effectiveTestKey = recipient ? testRouteKey : ''

  return (
    <div className="dsho-v3-view">
      {/* Registered routes */}
      <section className="dsho-v3-card">
        <SectionHeader
          title={`${t('proactiveTitle')} · ${account.label}`}
          subtitle={t('proactiveSub')}
          actions={
            <Button size="sm" variant="ghost" onClick={routesQuery.reload}>
              {t('refresh')}
            </Button>
          }
        />
        {routeNotice && <Notice tone={routeNotice.tone}>{routeNotice.text}</Notice>}
        {routesQuery.error && <Notice tone="bad">{errorText(t, routesQuery.error)}</Notice>}
        {routes.length === 0 ? (
          <EmptyState title={t('proactiveRoutesEmpty')} description={t('proactiveSub')} />
        ) : (
          <div className="dsho-v3-stack">
            {routes.map((route) => {
              const key = `${route.channel_type}:${route.channel_id}`
              return (
                <div key={key} className="dsho-v3-list-item">
                  <div className="dsho-v3-list-item-main">
                    <div className="dsho-v3-row">
                      <strong>{route.label || route.channel_id}</strong>
                      <Pill>{channelTypeLabel(t, route.channel_type)}</Pill>
                      <Badge tone={route.enabled ? 'good' : 'neutral'}>
                        {route.enabled ? t('enabled') : t('disabled')}
                      </Badge>
                    </div>
                    <div className="dsho-v3-muted dsho-v3-mono">
                      {route.channel_id} · {route.rateLimit.max} / {Math.round(route.rateLimit.windowMs / 1000)}s
                      {route.quietHours ? ` · quiet ${route.quietHours.start}–${route.quietHours.end}` : ''}
                    </div>
                  </div>
                  {canManage && (
                    <div className="dsho-v3-row">
                      <Button size="sm" onClick={() => loadRouteIntoForm(route)}>{t('edit')}</Button>
                      <Button
                        size="sm"
                        disabled={saveRouteMutation.pending}
                        onClick={() => void handleToggleRoute(route)}
                      >
                        {route.enabled ? t('botDisable') : t('botEnable')}
                      </Button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Add / edit route form with live channel picker */}
      <section className="dsho-v3-card" onChangeCapture={e=>{if((e.target as HTMLInputElement).type!=='search')onDirty?.(true)}}>
        <SectionHeader title={t('proactiveEditTitle')} />
        <ChannelPicker
          t={t}
          channels={channels}
          selectedId={selectedChannel?.channelId ?? ''}
          onSelect={(ch) => {
            onDirty?.(true)
            setSelectedChannel(ch)
            setLabel(ch.name || '')
          }}
          onFetchLive={async () => {
            const res = await fetchLiveMutation.mutate()
            if (res) setLiveChannels(res.channels)
          }}
          fetching={fetchLiveMutation.pending}
          botKind={account.botKind}
        />

        <div className="dsho-v3-grid-3">
          <Field label={t('proactiveLabel')} htmlFor="dsho-pro-label">
            <input
              id="dsho-pro-label"
              className="dsho-v3-input"
              maxLength={120}
              value={label}
              disabled={!canManage}
              onChange={(event) => setLabel(event.target.value)}
            />
          </Field>

          <Field label={t('proactiveRateMax')} htmlFor="dsho-pro-max">
            <input
              id="dsho-pro-max"
              type="number"
              min={1}
              max={1000}
              className="dsho-v3-input"
              value={rateMax}
              disabled={!canManage}
              onChange={(event) => setRateMax(Number(event.target.value))}
            />
          </Field>

          <Field label={t('proactiveRateWindow')} htmlFor="dsho-pro-win">
            <input
              id="dsho-pro-win"
              type="number"
              min={1}
              max={86400}
              className="dsho-v3-input"
              value={rateWindowSec}
              disabled={!canManage}
              onChange={(event) => setRateWindowSec(Number(event.target.value))}
            />
          </Field>
        </div>

        <div className="dsho-v3-row">
          <label className="dsho-v3-checkbox">
            <input
              type="checkbox"
              checked={enabled}
              disabled={!canManage}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            {t('proactiveEnabled')}
          </label>
          <label className="dsho-v3-checkbox">
            <input
              type="checkbox"
              checked={quietEnabled}
              disabled={!canManage}
              onChange={(event) => setQuietEnabled(event.target.checked)}
            />
            {t('proactiveQuietToggle')}
          </label>
        </div>

        {quietEnabled && (
          <div className="dsho-v3-grid-3">
            <Field label={t('proactiveQuietStart')} htmlFor="dsho-pro-qstart">
              <input
                id="dsho-pro-qstart"
                type="time"
                className="dsho-v3-input"
                value={quietStart}
                disabled={!canManage}
                onChange={(event) => setQuietStart(event.target.value)}
              />
            </Field>
            <Field label={t('proactiveQuietEnd')} htmlFor="dsho-pro-qend">
              <input
                id="dsho-pro-qend"
                type="time"
                className="dsho-v3-input"
                value={quietEnd}
                disabled={!canManage}
                onChange={(event) => setQuietEnd(event.target.value)}
              />
            </Field>
            <Field label={t('proactiveQuietOffset')} htmlFor="dsho-pro-qoff">
              <input
                id="dsho-pro-qoff"
                type="number"
                min={-720}
                max={840}
                className="dsho-v3-input"
                value={quietOffset}
                disabled={!canManage}
                onChange={(event) => setQuietOffset(Number(event.target.value))}
              />
            </Field>
          </div>
        )}

        {canManage && (
          <div className="dsho-v3-row" style={{ justifyContent: 'flex-end' }}>
            <Button
              variant="primary"
              disabled={!selectedChannel || saveRouteMutation.pending}
              onClick={handleSaveRoute}
            >
              {saveRouteMutation.pending ? t('saving') : t('proactiveSave')}
            </Button>
          </div>
        )}
      </section>

      {/* One-click test push */}
      <section className="dsho-v3-card">
        <SectionHeader title={t('proactiveTestTitle')} subtitle={t('proactiveTestSub')} />
        {testNotice && <Notice tone={testNotice.tone}>{testNotice.text}</Notice>}
        <div className="dsho-v3-grid-2">
          <Field label={t('proactiveTestRoute')} htmlFor="dsho-test-route">
            <select
              id="dsho-test-route"
              className="dsho-v3-select"
              value={effectiveTestKey}
              onChange={(event) => {setConfirmTarget(''); setTestRouteKey(event.target.value)}}
            >
              <option value="">{t('chooseRoute')}</option>
              {routes.filter(r => r.enabled).map((route) => {
                const key = `${route.channel_type}:${route.channel_id}`
                return (
                  <option key={key} value={key}>
                    {route.label || route.channel_id} ({channelTypeLabel(t, route.channel_type)})
                  </option>
                )
              })}
            </select>
          </Field>
          <Field label={t('proactiveTestIdem')} htmlFor="dsho-test-idem">
            <input
              id="dsho-test-idem"
              className="dsho-v3-input dsho-v3-mono"
              value={testIdem}
              onChange={(event) => {setConfirmTarget(''); setTestIdem(event.target.value)}}
            />
          </Field>
        </div>
        <Field label={t('proactiveTestText')} htmlFor="dsho-test-text">
          <textarea
            id="dsho-test-text"
            className="dsho-v3-textarea"
            value={testText}
            onChange={(event) => {setConfirmTarget(''); setTestText(event.target.value)}}
          />
        </Field>
        <div className="dsho-v3-row" style={{ justifyContent: 'flex-end' }}>
          <Button
            variant="primary"
            disabled={!canManage || !account.enabled || !recipient || routesQuery.loading || !!routesQuery.error || !testText.trim() || pushMutation.pending}
            onClick={() => setConfirmTarget(effectiveTestKey)}
          >
            {pushMutation.pending ? t('saving') : t('proactiveTestSend')}
          </Button>
        </div>
        {recipient && confirmTarget && confirmTarget === effectiveTestKey && (
          <div className="dsho-v3-card-soft dsho-v3-stack">
            <strong>{t('confirmPush')}</strong>
            <span>{account.label} → {recipient.label} ({effectiveTestKey})</span>
            <p style={{whiteSpace:'pre-wrap'}}>{testText}</p>
            <div className="dsho-v3-row">
              <Button onClick={()=>setConfirmTarget('')}>{t('cancel')}</Button>
              <Button variant="primary" onClick={handleTestPush} disabled={pushMutation.pending || routesQuery.loading || !!routesQuery.error || !canManage || !account.enabled}>{t('confirm')}</Button>
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
