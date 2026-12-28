import { useEffect, useMemo, useState } from 'react'
import type {
  AccountOptionsResponse,
  AccountSummary,
  ChannelOverride,
  ChannelPolicy,
  ChannelSummary,
  MentionPolicy,
  ProgressDetail,
  ProgressExpansion,
  ProgressMode,
  ThreadRuleMode,
  TimeoutMs,
} from '../../contracts/index.ts'
import { errorText, type I18nKey, type Translator } from '../i18n/index.ts'
import { ApiError, type ApiClient } from '../store/api-client.ts'
import { useMutation, useQuery } from '../store/hooks.ts'
import {
  Badge,
  Button,
  ChoiceCards,
  EmptyState,
  Field,
  Modal,
  Notice,
  Pill,
  SectionHeader,
} from '../components/Primitives.tsx'
import { ChannelPicker } from '../components/ChannelPicker.tsx'

type TimeoutUnit = 'sec' | 'min' | 'hr' | 'day' | 'unlimited'

function splitTimeout(value: TimeoutMs): { amount: number; unit: TimeoutUnit } {
  if (value === 'unlimited') return { amount: 3, unit: 'min' }
  if (value % 86_400_000 === 0) return { amount: value / 86_400_000, unit: 'day' }
  if (value % 3_600_000 === 0) return { amount: value / 3_600_000, unit: 'hr' }
  if (value % 60_000 === 0) return { amount: value / 60_000, unit: 'min' }
  return { amount: Math.max(1, Math.round(value / 1_000)), unit: 'sec' }
}

function joinTimeout(amount: number, unit: TimeoutUnit): TimeoutMs {
  if (unit === 'unlimited') return 'unlimited'
  const factor = unit === 'day' ? 86_400_000 : unit === 'hr' ? 3_600_000 : unit === 'min' ? 60_000 : 1_000
  return Math.max(1_000, Math.round(amount * factor))
}

function statusTone(status: AccountSummary['status']): 'good' | 'warn' | 'bad' | 'accent' | 'neutral' {
  if (status === 'online') return 'good'
  if (status === 'starting' || status === 'reconnecting') return 'accent'
  if (status === 'waiting_credentials') return 'warn'
  if (status === 'faulted') return 'bad'
  return 'neutral'
}

function parseLines(raw: string): string[] {
  return raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

const SCENE_TEMPLATES: ReadonlyArray<{
  readonly id: string
  readonly labelKey: I18nKey
  readonly patch: Partial<ChannelOverride>
}> = [
  {
    id: 'concise',
    labelKey: 'templateConcise',
    patch: {
      soul: 'Keep replies crisp, structured, and under 5 bullet points unless asked for more detail.',
      progressExpansion: 'collapsed',
    },
  },
  {
    id: 'reviewer',
    labelKey: 'templateReviewer',
    patch: {
      soul: 'Focus on correctness, edge cases, security invariants, and actionable diffs. Be direct and constructive.',
      progressExpansion: 'list',
    },
  },
  {
    id: 'research',
    labelKey: 'templateResearch',
    patch: {
      soul: 'Separate verified facts from assumptions, cite exact sources or file paths, and flag open uncertainties clearly.',
      progressExpansion: 'all',
    },
  },
]

export type RulePanel = 'manage' | 'people' | 'behavior' | 'channels'
export interface BotsRulesViewProps {
  readonly onDirty?: (value:boolean)=>void
  readonly panel?: RulePanel
  readonly t: Translator
  readonly api: ApiClient
  readonly accounts: readonly AccountSummary[]
  readonly activeAccount: AccountSummary | undefined
  readonly revision: string
  readonly options: AccountOptionsResponse | undefined
  readonly canManage: boolean
  readonly onSelectAccount: (accountId: string) => void
  readonly onAddBot: () => void
  readonly onEditBot: (account: AccountSummary) => void
  readonly onRefresh: () => Promise<void> | void
}

export function BotsRulesView({
  panel,
  onDirty,
  t,
  api,
  accounts,
  activeAccount,
  revision,
  options,
  canManage,
  onSelectAccount,
  onAddBot,
  onEditBot,
  onRefresh,
}: BotsRulesViewProps) {
  const [rosterNotice, setRosterNotice] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null)
  const [removeTarget, setRemoveTarget] = useState<AccountSummary | null>(null)
  const [renameTarget, setRenameTarget] = useState<AccountSummary | null>(null)
  const [renameValue, setRenameValue] = useState('')

  // Default rules draft
  const [channelPolicy, setChannelPolicy] = useState<ChannelPolicy>('joined')
  const [mentionPolicy, setMentionPolicy] = useState<MentionPolicy>('required')
  const [threadRuleMode, setThreadRuleMode] = useState<ThreadRuleMode>('inherit-group')
  const [progress, setProgress] = useState<ProgressMode>('auto')
  const [progressDetail, setProgressDetail] = useState<ProgressDetail>('detailed')
  const [maxConcurrentTurns, setMaxConcurrentTurns] = useState(3)
  const [timeoutAmount, setTimeoutAmount] = useState(3)
  const [timeoutUnit, setTimeoutUnit] = useState<TimeoutUnit>('min')
  const [autoTranscribeVoice, setAutoTranscribeVoice] = useState(false)
  const [allowedGroupsText, setAllowedGroupsText] = useState('')
  const [allowedThreadsText, setAllowedThreadsText] = useState('')
  const [editing,setEditing]=useState(false)
  const [baseRevision,setBaseRevision]=useState(revision)
  const mark=(value:boolean)=>{setEditing(value);onDirty?.(value)}
  const [rulesNotice, setRulesNotice] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null)

  // Overrides state
  const [selectedChannel, setSelectedChannel] = useState<ChannelSummary | null>(null)
  const [liveChannels, setLiveChannels] = useState<ChannelSummary[] | null>(null)
  const [ovProvider, setOvProvider] = useState('')
  const [ovModel, setOvModel] = useState('')
  const [ovEffort, setOvEffort] = useState('')
  const [ovPreset, setOvPreset] = useState('')
  const [ovDetail, setOvDetail] = useState<'' | ProgressDetail>('')
  const [ovExpansion, setOvExpansion] = useState<'' | ProgressExpansion>('')
  const [ovThreadMode, setOvThreadMode] = useState<'' | ThreadRuleMode>('')
  const [ovSoul, setOvSoul] = useState('')
  const [ovAutoTranscribe, setOvAutoTranscribe] = useState<'inherit' | 'on' | 'off'>('inherit')
  const [ovNotice, setOvNotice] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null)

  const syncRulesFromAccount = (acc: AccountSummary | undefined) => {
    const cfg = acc?.config
    if (!cfg) return
    setChannelPolicy(cfg.channelPolicy)
    setMentionPolicy(cfg.mentionPolicy)
    setThreadRuleMode(cfg.threadRuleMode)
    setProgress(cfg.progress)
    setProgressDetail(cfg.progressDetail ?? 'detailed')
    setMaxConcurrentTurns(cfg.maxConcurrentTurns)
    const split = splitTimeout(cfg.timeoutMs)
    setTimeoutAmount(split.amount)
    setTimeoutUnit(split.unit)
    setAutoTranscribeVoice(cfg.autoTranscribeVoice)
    setAllowedGroupsText(cfg.allowedGroupIds.join('\n'))
    setAllowedThreadsText(cfg.allowedThreadIds.join('\n'))
  }

  useEffect(() => {
    if(editing)return
    setBaseRevision(revision)
    syncRulesFromAccount(activeAccount)
    setRulesNotice(null)
    setSelectedChannel(null)
    setLiveChannels(null)
    setOvNotice(null)
  }, [activeAccount?.id, activeAccount?.revision])

  const overridesQuery = useQuery(
    (signal) => api.fetchOverrides(activeAccount!.id, signal),
    [activeAccount?.id],
    { enabled: Boolean(activeAccount) && (!panel || panel === 'channels' || panel === 'people') },
  )

  const rosterAction = useMutation(async (fn: (signal: AbortSignal) => Promise<void>, signal) => {
    await fn(signal)
  })

  const saveRulesMutation = useMutation(async (_: void, signal) => {
    if (!activeAccount) return
    const concurrency = Math.max(1, Math.min(8, Math.round(maxConcurrentTurns)))
    const timeoutMs = joinTimeout(timeoutAmount, timeoutUnit)
    await api.saveAccountRules(activeAccount.id, {
      revision:baseRevision,
      settings: {
        ...(panel !== 'behavior' && {
        channelPolicy,
        mentionPolicy: activeAccount.config?.transport === 'websocket' ? mentionPolicy : 'required',
        threadRuleMode,
        allowedGroupIds: parseLines(allowedGroupsText),
        allowedThreadIds: parseLines(allowedThreadsText),
        }),
        ...(panel !== 'people' && {
          progress, progressDetail, timeoutMs, maxConcurrentTurns: concurrency,
          ...(activeAccount.botKind === 'user' && activeAccount.allowFiles ? { autoTranscribeVoice } : {}),
        }),
      },
    }, signal)
  })

  const fetchLiveMutation = useMutation(async (_: void, signal) => {
    if (!activeAccount) return null
    return api.fetchChannels(activeAccount.id, true, signal)
  })

  const saveOverrideMutation = useMutation(async (payload: { channelId: string; override: ChannelOverride | null }, signal) => {
    if (!activeAccount) return null
    return api.saveOverride(activeAccount.id, payload, signal)
  })

  const mergedChannels = useMemo(
    () => liveChannels ?? overridesQuery.data?.channels ?? [],
    [liveChannels, overridesQuery.data?.channels],
  )

  const configuredOverrides = useMemo(
    () => Object.entries(overridesQuery.data?.overrides ?? {}),
    [overridesQuery.data?.overrides],
  )

  const loadOverrideDraft = (chId: string) => {
    const ov = overridesQuery.data?.overrides[chId]
    setOvProvider(ov?.provider ?? '')
    setOvModel(ov?.model ?? '')
    setOvEffort(ov?.reasoningEffort ?? '')
    setOvPreset(ov?.agentPreset ?? '')
    setOvDetail(ov?.progressDetail ?? '')
    setOvExpansion(ov?.progressExpansion ?? '')
    setOvThreadMode(ov?.threadRuleMode ?? '')
    setOvSoul(ov?.soul ?? '')
    setOvAutoTranscribe(
      ov?.autoTranscribeVoice === undefined ? 'inherit' : ov.autoTranscribeVoice ? 'on' : 'off',
    )
    setOvNotice(null)
  }

  const handleSelectChannel = (ch: ChannelSummary) => {
    if(editing&&!window.confirm(t('discardDraft')))return
    mark(false)
    setSelectedChannel(ch)
    loadOverrideDraft(ch.channelId)
  }

  const handleSaveRules = async () => {
    setRulesNotice(null)
    if (maxConcurrentTurns < 1 || maxConcurrentTurns > 8) {
      setRulesNotice({ tone: 'bad', text: t('rulesInvalid') })
      return
    }
    try {
      await saveRulesMutation.mutate()
      mark(false)
      await onRefresh()
      setRulesNotice({ tone: 'good', text: t('rulesSaved') })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'invalid_settings'
      setRulesNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleFetchLive = async () => {
    setOvNotice(null)
    try {
      const res = await fetchLiveMutation.mutate()
      if (res) setLiveChannels(res.channels)
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'unavailable'
      setOvNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleSaveOverride = async (addAnother: boolean) => {
    if (!selectedChannel) return
    setOvNotice(null)
    const patch: ChannelOverride = {}
    if (ovProvider) patch.provider = ovProvider
    if (ovModel) patch.model = ovModel
    if (ovEffort) patch.reasoningEffort = ovEffort
    if (ovPreset) patch.agentPreset = ovPreset
    if (ovDetail) patch.progressDetail = ovDetail
    if (ovExpansion) patch.progressExpansion = ovExpansion
    if (ovThreadMode) patch.threadRuleMode = ovThreadMode
    if (ovSoul.trim()) patch.soul = ovSoul
    if (ovAutoTranscribe !== 'inherit') patch.autoTranscribeVoice = ovAutoTranscribe === 'on'
    try {
      await saveOverrideMutation.mutate({ channelId: selectedChannel.channelId, override: patch })
      mark(false)
      overridesQuery.reload()
      setOvNotice({ tone: 'good', text: t('overridesSaved') })
      if (addAnother) {
        setSelectedChannel(null)
        setOvProvider('')
        setOvModel('')
        setOvEffort('')
        setOvPreset('')
        setOvDetail('')
        setOvExpansion('')
        setOvThreadMode('')
        setOvSoul('')
        setOvAutoTranscribe('inherit')
      }
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'invalid_channel_override'
      setOvNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleDeleteOverride = async (channelId: string) => {
    setOvNotice(null)
    try {
      await saveOverrideMutation.mutate({ channelId, override: null })
      overridesQuery.reload()
      if (selectedChannel?.channelId === channelId) setSelectedChannel(null)
      setOvNotice({ tone: 'good', text: t('overridesDeleted') })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'invalid_channel_override'
      setOvNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const runRosterOp = async (fn: (signal: AbortSignal) => Promise<void>, successMsg?: string) => {
    setRosterNotice(null)
    try {
      await rosterAction.mutate(fn)
      await onRefresh()
      if (successMsg) setRosterNotice({ tone: 'good', text: successMsg })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'invalid_account'
      setRosterNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const modelChoices = options?.models ?? []
  const providerList = useMemo(() => [...new Set(modelChoices.map((m) => m.provider))], [modelChoices])
  const modelsForOvProvider = useMemo(
    () => (ovProvider ? modelChoices.filter((m) => m.provider === ovProvider) : modelChoices),
    [modelChoices, ovProvider],
  )
  const ovModelMeta = useMemo(() => {
    const targetProvider = ovProvider || activeAccount?.provider || ''
    const targetModel = ovModel || activeAccount?.model || ''
    if (!targetModel) return undefined
    return modelChoices.find((m) => m.model === targetModel && (!targetProvider || m.provider === targetProvider))
  }, [modelChoices, ovProvider, ovModel, activeAccount?.provider, activeAccount?.model])

  return (
    <div className="dsho-v3-view" onChangeCapture={e=>{if(panel!=='manage'&&(e.target as HTMLInputElement).type!=='search')mark(true)}} onClickCapture={e=>{if((e.target as HTMLElement).closest('[role=radio],.dsho-v3-choice'))mark(true)}}>
      {(!panel || panel === 'manage') && (
      <section className="dsho-v3-card">
        <SectionHeader
          title={t('botsTitle')}
          subtitle={t('botsSub')}
          actions={
            canManage && (
              <Button variant="primary" size="sm" onClick={onAddBot}>
                + {t('addBot')}
              </Button>
            )
          }
        />
        {rosterNotice && <Notice tone={rosterNotice.tone}>{rosterNotice.text}</Notice>}
        {accounts.length === 0 ? (
          <EmptyState
            title={t('botsEmptyTitle')}
            description={t('botsEmptyDesc')}
            action={canManage && (
              <Button variant="primary" onClick={onAddBot}>
                + {t('addBot')}
              </Button>
            )}
          />
        ) : (
          <div className={panel==='manage'?'dsho-v3-stack':'dsho-v3-grid-2'}>
            {accounts.map((acc) => {
              const selected = acc.id === activeAccount?.id
              const isApp = acc.botKind === 'app'
              return (
                <article
                  key={acc.id}
                  className="dsho-v3-bot-card"
                  data-selected={selected ? 'true' : 'false'}
                  onClick={() => onSelectAccount(acc.id)}
                >
                  <div className="dsho-v3-row-between">
                    <div className="dsho-v3-row">
                      <strong style={{ fontSize: 14 }}>{acc.label}</strong>
                      <Pill tone={isApp ? 'accent' : 'neutral'}>
                        {isApp ? t('botKindApp') : t('botKindUser')}
                      </Pill>
                    </div>
                    <Badge tone={statusTone(acc.status)}>
                      {t(`status_${acc.status}` as I18nKey)}
                    </Badge>
                  </div>

                  <div className="dsho-v3-muted dsho-v3-mono">
                    {acc.botUid}
                    {acc.spaceId ? ` · space:${acc.spaceId}` : ''}
                  </div>

                  <div className="dsho-v3-row">
                    <Pill>{t('botMetaModel')}: {acc.model || t('none')}</Pill>
                    <Pill>{t('botMetaPreset')}: {acc.agentPreset || t('none')}</Pill>
                    <Pill>{t('botMetaPermission')}: {acc.permission}</Pill>
                    <Pill>{t('botMetaScope')}: {acc.toolScope}</Pill>
                    <Pill tone="accent">{t('botMetaTurns')}: {acc.metrics.turnsTotal}</Pill>
                  </div>

                  {canManage && (
                    <div
                      className="dsho-v3-row"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <Button
                        size="sm"
                        disabled={rosterAction.pending}
                        onClick={() => void runRosterOp((signal) =>
                          api.setAccountEnabled(acc.id, !acc.enabled, revision, signal).then(() => {}),
                        )}
                      >
                        {acc.enabled ? t('botDisable') : t('botEnable')}
                      </Button>
                      <Button
                        size="sm"
                        onClick={() => {
                          setRenameTarget(acc)
                          setRenameValue(acc.label)
                        }}
                      >
                        {t('botRename')}
                      </Button>
                      <Button size="sm" onClick={() => onEditBot(acc)}>
                        {t('edit')}
                      </Button>
                      <Button
                        size="sm"
                        disabled={rosterAction.pending}
                        onClick={() => void runRosterOp((signal) =>
                          api.reconnectAccount(acc.id, revision, signal).then(() => {}),
                        )}
                      >
                        {t('botReconnect')}
                      </Button>
                      {!isApp && (
                        <>
                          <Button
                            size="sm"
                            disabled={rosterAction.pending}
                            onClick={() => void runRosterOp(
                              (signal) => api.updateBotCommands(acc.id, 'publish', revision, signal).then(() => {}),
                              t('botCommandsDone'),
                            )}
                          >
                            {t('botPublishCommands')}
                          </Button>
                          <Button
                            size="sm"
                            disabled={rosterAction.pending}
                            onClick={() => void runRosterOp(
                              (signal) => api.updateBotCommands(acc.id, 'clear', revision, signal).then(() => {}),
                              t('botCommandsDone'),
                            )}
                          >
                            {t('botClearCommands')}
                          </Button>
                        </>
                      )}
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={rosterAction.pending}
                        onClick={() => setRemoveTarget(acc)}
                      >
                        {t('botRemove')}
                      </Button>
                    </div>
                  )}
                </article>
              )
            })}
          </div>
        )}
      </section>)}

      {/* Default rules editor */}
      {activeAccount?.config && (!panel || panel === 'people' || panel === 'behavior') && (
        <section className="dsho-v3-card">
          <SectionHeader
            title={panel === 'behavior' ? t('advancedRules') : panel === 'people' ? t('teamRules') : `${t('rulesTitle')} · ${activeAccount.label}`}
            subtitle={panel ? undefined : t('rulesSub')}
            actions={
              canManage && (
                <>
                  <Button size="sm" variant="ghost" onClick={() => {mark(false);setBaseRevision(revision);syncRulesFromAccount(activeAccount)}}>
                    {t('reset')}
                  </Button>
                  <Button size="sm" variant="primary" onClick={handleSaveRules} disabled={saveRulesMutation.pending}>
                    {saveRulesMutation.pending ? t('saving') : t('save')}
                  </Button>
                </>
              )
            }
          />
          {rulesNotice && <Notice tone={rulesNotice.tone}>{rulesNotice.text}</Notice>}

          {panel === 'behavior' ? null : activeAccount.botKind === 'app' ? (
            <Notice tone="info">{t('rulesAppBotOnly')}</Notice>
          ) : (
            <div className="dsho-v3-stack">
              <ChoiceCards
                label={t('rulesChannelPolicy')}
                value={channelPolicy}
                disabled={!canManage}
                onChange={setChannelPolicy}
                options={[
                  { value: 'joined', title: t('rulesJoinedTitle'), description: t('rulesJoinedDesc') },
                  { value: 'allowlist', title: t('rulesAllowlistTitle'), description: t('rulesAllowlistDesc') },
                ]}
              />

              {channelPolicy === 'allowlist' && (<>
                <details className="dsho-v3-card-soft">
                  <summary>{t('syncGroups')}</summary>
                  {ovNotice && <Notice tone={ovNotice.tone}>{ovNotice.text}</Notice>}
                  <ChannelPicker t={t} channels={mergedChannels.filter(ch=>ch.channelType!==1)}
                    selectedId="" botKind={activeAccount.botKind}
                    allowedFilters={['all','group','topic']} onFetchLive={handleFetchLive}
                    fetching={fetchLiveMutation.pending} onSelect={ch=>{
                      if(!canManage || ch.channelType===1)return
                      mark(true)
                      const update=ch.channelType===2?setAllowedGroupsText:setAllowedThreadsText
                      update(raw=>[...new Set([...parseLines(raw),ch.channelId])].join('\n'))
                    }}/>
                  <small>{t('addSelected')}</small>
                </details>
                <div className="dsho-v3-grid-2">
                  <Field label={t('rulesAllowedGroups')} htmlFor="dsho-rule-groups">
                    <textarea
                      id="dsho-rule-groups"
                      className="dsho-v3-textarea"
                      value={allowedGroupsText}
                      disabled={!canManage}
                      onChange={(event) => setAllowedGroupsText(event.target.value)}
                    />
                  </Field>
                  <Field label={t('rulesAllowedThreads')} htmlFor="dsho-rule-threads">
                    <textarea
                      id="dsho-rule-threads"
                      className="dsho-v3-textarea"
                      value={allowedThreadsText}
                      disabled={!canManage}
                      onChange={(event) => setAllowedThreadsText(event.target.value)}
                    />
                  </Field>
                </div></>
              )}

              <ChoiceCards
                label={t('rulesMentionPolicy')}
                value={mentionPolicy}
                disabled={!canManage}
                onChange={setMentionPolicy}
                options={[
                  { value: 'required', title: t('rulesMentionReqTitle'), description: t('rulesMentionReqDesc') },
                  {
                    value: 'octo',
                    title: t('rulesMentionOctoTitle'),
                    description: t('rulesMentionOctoDesc'),
                    disabled: activeAccount.config.transport !== 'websocket',
                  },
                ]}
              />

              <ChoiceCards
                label={t('rulesThreadMode')}
                value={threadRuleMode}
                disabled={!canManage}
                onChange={setThreadRuleMode}
                options={[
                  { value: 'inherit-group', title: t('rulesThreadInheritTitle'), description: t('rulesThreadInheritDesc') },
                  { value: 'thread-only', title: t('rulesThreadOnlyTitle'), description: t('rulesThreadOnlyDesc') },
                ]}
              />
            </div>
          )}

          {panel !== 'people' && <>
          <ChoiceCards
            label={t('rulesProgress')}
            value={progress}
            disabled={!canManage}
            onChange={setProgress}
            options={[
              { value: 'auto', title: t('rulesProgressAutoTitle'), description: t('rulesProgressAutoDesc') },
              { value: 'typing', title: t('rulesProgressTypingTitle'), description: t('rulesProgressTypingDesc') },
              { value: 'off', title: t('rulesProgressOffTitle'), description: t('rulesProgressOffDesc') },
            ]}
          />

          {progress === 'auto' && (
            <ChoiceCards
              label={t('rulesProgressDetail')}
              value={progressDetail}
              disabled={!canManage}
              onChange={setProgressDetail}
              options={[
                { value: 'minimal', title: t('detailMinimalTitle'), description: t('detailMinimalDesc') },
                { value: 'standard', title: t('detailStandardTitle'), description: t('detailStandardDesc') },
                { value: 'detailed', title: t('detailDetailedTitle'), description: t('detailDetailedDesc') },
              ]}
            />
          )}

          <div className="dsho-v3-grid-3">
            <Field label={t('rulesConcurrency')} htmlFor="dsho-rule-conc" hint={t('rulesConcurrencyHint')}>
              <input
                id="dsho-rule-conc"
                type="number"
                min={1}
                max={8}
                className="dsho-v3-input"
                value={maxConcurrentTurns}
                disabled={!canManage}
                onChange={(event) => setMaxConcurrentTurns(Number(event.target.value))}
              />
            </Field>

            <Field label={t('rulesTimeout')} htmlFor="dsho-rule-timeout">
              <div className="dsho-v3-row" style={{ flexWrap: 'nowrap' }}>
                {timeoutUnit !== 'unlimited' && (
                  <input
                    id="dsho-rule-timeout"
                    type="number"
                    min={1}
                    className="dsho-v3-input"
                    value={timeoutAmount}
                    disabled={!canManage}
                    onChange={(event) => setTimeoutAmount(Number(event.target.value))}
                  />
                )}
                <select
                  className="dsho-v3-select"
                  aria-label={t('rulesTimeout')}
                  value={timeoutUnit}
                  disabled={!canManage}
                  onChange={(event) => setTimeoutUnit(event.target.value as TimeoutUnit)}
                >
                  <option value="sec">{t('rulesUnitSec')}</option>
                  <option value="min">{t('rulesUnitMin')}</option>
                  <option value="hr">{t('rulesUnitHour')}</option>
                  <option value="day">{t('rulesUnitDay')}</option>
                  <option value="unlimited">{t('rulesTimeoutUnlimited')}</option>
                </select>
              </div>
            </Field>

            {!panel && <div className="dsho-v3-field" style={{ justifyContent: 'center' }}>
              <label className="dsho-v3-checkbox">
                <input
                  type="checkbox"
                  checked={autoTranscribeVoice}
                  disabled={!canManage}
                  onChange={(event) => setAutoTranscribeVoice(event.target.checked)}
                />
                {t('rulesAutoTranscribe')}
              </label>
            </div>}
          </div></>}
        </section>
      )}

      {/* Multi-group per-channel overrides */}
      {activeAccount && activeAccount.botKind !== 'app' && (!panel || panel === 'channels') && (
        <section className="dsho-v3-card">
          <SectionHeader
            title={`${t('overridesTitle')} · ${activeAccount.label}`}
            subtitle={t('overridesSub')}
          />
          <Notice tone="info">{t('overridesClampNote')}</Notice>
          {ovNotice && <Notice tone={ovNotice.tone}>{ovNotice.text}</Notice>}

          <div className="dsho-v3-stack">
            <div className="dsho-v3-field-label">{t('overridesConfigured')}</div>
            {configuredOverrides.length === 0 ? (
              <div className="dsho-v3-muted">{t('overridesConfiguredEmpty')}</div>
            ) : (
              <div className="dsho-v3-row">
                {configuredOverrides.map(([chId]) => {
                  const found = mergedChannels.find((c) => c.channelId === chId)
                  const fallback: ChannelSummary = found ?? {
                    channelType: chId.includes('____') ? 5 : 2,
                    channelId: chId,
                    name: chId,
                    source: 'local',
                  }
                  return (
                    <Pill
                      key={chId}
                      tone={selectedChannel?.channelId === chId ? 'accent' : 'neutral'}
                      onClick={() => handleSelectChannel(fallback)}
                    >
                      {fallback.name}
                    </Pill>
                  )
                })}
              </div>
            )}
          </div>

          <ChannelPicker
            t={t}
            channels={mergedChannels}
            selectedId={selectedChannel?.channelId ?? ''}
            onSelect={handleSelectChannel}
            onFetchLive={handleFetchLive}
            fetching={fetchLiveMutation.pending}
            botKind={activeAccount.botKind}
            allowedFilters={['all', 'group', 'topic']}
          />

          {!selectedChannel ? (
            <div className="dsho-v3-muted">{t('overridesNoChannel')}</div>
          ) : (
            <div className="dsho-v3-card-soft dsho-v3-stack">
              <div className="dsho-v3-row-between">
                <div className="dsho-v3-row">
                  <strong>{t('overridesChannelLabel')}: {selectedChannel.name || selectedChannel.channelId}</strong>
                  <Pill tone="accent">{selectedChannel.channelId}</Pill>
                </div>
                <div className="dsho-v3-row">
                  <span className="dsho-v3-muted">{t('overridesTemplates')}:</span>
                  {SCENE_TEMPLATES.map((tpl) => (
                    <Button
                      key={tpl.id}
                      size="sm"
                      disabled={!canManage}
                      onClick={() => {
                        if (tpl.patch.soul !== undefined) setOvSoul(tpl.patch.soul)
                        if (tpl.patch.progressExpansion !== undefined) setOvExpansion(tpl.patch.progressExpansion)
                      }}
                    >
                      {t(tpl.labelKey)}
                    </Button>
                  ))}
                </div>
              </div>

              <div className="dsho-v3-grid-3">
                <Field label={t('overridesProvider')} htmlFor="dsho-ov-provider">
                  <select
                    id="dsho-ov-provider"
                    className="dsho-v3-select"
                    value={ovProvider}
                    disabled={!canManage}
                    onChange={(event) => {
                      setOvProvider(event.target.value)
                      setOvModel('')
                      setOvEffort('')
                    }}
                  >
                    <option value="">{t('none')}</option>
                    {providerList.map((p) => (
                      <option key={p} value={p}>{p}</option>
                    ))}
                  </select>
                </Field>

                <Field label={t('overridesModel')} htmlFor="dsho-ov-model">
                  <select
                    id="dsho-ov-model"
                    className="dsho-v3-select"
                    value={ovModel}
                    disabled={!canManage}
                    onChange={(event) => {
                      setOvModel(event.target.value)
                      setOvEffort('')
                    }}
                  >
                    <option value="">{t('none')}</option>
                    {modelsForOvProvider.map((m) => (
                      <option key={`${m.provider}:${m.model}`} value={m.model}>{m.label || m.model}</option>
                    ))}
                  </select>
                </Field>

                <Field label={t('overridesEffort')} htmlFor="dsho-ov-effort">
                  <select
                    id="dsho-ov-effort"
                    className="dsho-v3-select"
                    value={ovEffort}
                    disabled={!canManage}
                    onChange={(event) => setOvEffort(event.target.value)}
                  >
                    <option value="">{t('none')}</option>
                    {(ovModelMeta?.reasoningEfforts ?? []).map((eff) => (
                      <option key={eff} value={eff}>{eff}</option>
                    ))}
                    {ovEffort && !(ovModelMeta?.reasoningEfforts ?? []).includes(ovEffort) && (
                      <option value={ovEffort}>{ovEffort}</option>
                    )}
                  </select>
                </Field>
              </div>

              <div className="dsho-v3-grid-3">
                <Field label={t('overridesPreset')} htmlFor="dsho-ov-preset">
                  <select
                    id="dsho-ov-preset"
                    className="dsho-v3-select"
                    value={ovPreset}
                    disabled={!canManage}
                    onChange={(event) => setOvPreset(event.target.value)}
                  >
                    <option value="">{t('none')}</option>
                    {(options?.agentPresets ?? []).map((preset) => (
                      <option key={preset.id} value={preset.id}>{preset.label}</option>
                    ))}
                  </select>
                </Field>

                <Field label={t('overridesProgressDetail')} htmlFor="dsho-ov-detail">
                  <select
                    id="dsho-ov-detail"
                    className="dsho-v3-select"
                    value={ovDetail}
                    disabled={!canManage}
                    onChange={(event) => setOvDetail(event.target.value as '' | ProgressDetail)}
                  >
                    <option value="">{t('none')}</option>
                    <option value="minimal">{t('detailMinimal')}</option>
                    <option value="standard">{t('detailStandard')}</option>
                    <option value="detailed">{t('detailDetailed')}</option>
                  </select>
                </Field>

                <Field label={t('overridesProgressExpansion')} htmlFor="dsho-ov-exp">
                  <select
                    id="dsho-ov-exp"
                    className="dsho-v3-select"
                    value={ovExpansion}
                    disabled={!canManage}
                    onChange={(event) => setOvExpansion(event.target.value as '' | ProgressExpansion)}
                  >
                    <option value="">{t('none')}</option>
                    <option value="collapsed">{t('expansionCollapsed')}</option>
                    <option value="list">{t('expansionList')}</option>
                    <option value="all">{t('expansionAll')}</option>
                  </select>
                </Field>

                <Field label={t('rulesThreadMode')} htmlFor="dsho-ov-thread">
                  <select
                    id="dsho-ov-thread"
                    className="dsho-v3-select"
                    value={ovThreadMode}
                    disabled={!canManage}
                    onChange={(event) => setOvThreadMode(event.target.value as '' | ThreadRuleMode)}
                  >
                    <option value="">{t('none')}</option>
                    <option value="inherit-group">{t('rulesThreadInheritTitle')}</option>
                    <option value="thread-only">{t('rulesThreadOnlyTitle')}</option>
                  </select>
                </Field>
              </div>

              <div className="dsho-v3-grid-2">
                <Field label={t('rulesAutoTranscribe')} htmlFor="dsho-ov-voice">
                  <select
                    id="dsho-ov-voice"
                    className="dsho-v3-select"
                    value={ovAutoTranscribe}
                    disabled={!canManage}
                    onChange={(event) => setOvAutoTranscribe(event.target.value as 'inherit' | 'on' | 'off')}
                  >
                    <option value="inherit">{t('none')}</option>
                    <option value="on">{t('enabled')}</option>
                    <option value="off">{t('disabled')}</option>
                  </select>
                </Field>
                <div />
              </div>

              <Field label={t('overridesSoul')} htmlFor="dsho-ov-soul">
                <textarea
                  id="dsho-ov-soul"
                  className="dsho-v3-textarea"
                  value={ovSoul}
                  disabled={!canManage}
                  maxLength={8192}
                  onChange={(event) => setOvSoul(event.target.value)}
                />
              </Field>

              {canManage && (
                <div className="dsho-v3-row-between">
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={saveOverrideMutation.pending}
                    onClick={() => void handleDeleteOverride(selectedChannel.channelId)}
                  >
                    {t('overridesDelete')}
                  </Button>
                  <div className="dsho-v3-row">
                    <Button
                      size="sm"
                      disabled={saveOverrideMutation.pending}
                      onClick={() => void handleSaveOverride(true)}
                    >
                      {t('overridesSaveAndAnother')}
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={saveOverrideMutation.pending}
                      onClick={() => void handleSaveOverride(false)}
                    >
                      {saveOverrideMutation.pending ? t('saving') : t('overridesSave')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Rename modal */}
      <Modal
        open={renameTarget !== null}
        title={t('botRename')}
        closeLabel={t('close')}
        onClose={() => setRenameTarget(null)}
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setRenameTarget(null)}>
              {t('cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!renameValue.trim() || rosterAction.pending}
              onClick={() => {
                const target = renameTarget
                const nextLabel = renameValue.trim()
                if (!target || !nextLabel) return
                setRenameTarget(null)
                void runRosterOp((signal) =>
                  api.updateAccount(target.id, { revision, account: { label: nextLabel } }, signal).then(() => {}),
                )
              }}
            >
              {t('save')}
            </Button>
          </>
        }
      >
        <Field label={t('botRenamePrompt')} htmlFor="dsho-rename-input">
          <input
            id="dsho-rename-input"
            className="dsho-v3-input"
            maxLength={80}
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
          />
        </Field>
      </Modal>

      {/* Remove confirmation modal */}
      <Modal
        open={removeTarget !== null}
        title={t('botRemove')}
        closeLabel={t('close')}
        onClose={() => setRemoveTarget(null)}
        footer={
          <>
            <Button size="sm" variant="ghost" onClick={() => setRemoveTarget(null)}>
              {t('cancel')}
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={rosterAction.pending}
              onClick={() => {
                const target = removeTarget
                if (!target) return
                setRemoveTarget(null)
                void runRosterOp((signal) =>
                  api.removeAccount(target.id, revision, signal).then(() => {}),
                )
              }}
            >
              {t('confirm')}
            </Button>
          </>
        }
      >
        <p>{removeTarget ? t('botRemoveConfirm', { label: removeTarget.label }) : ''}</p>
      </Modal>
    </div>
  )
}
