import { useEffect, useRef, useState } from 'react'
import type {
  AccountSummary,
  DoctorReport,
  EcoCliStatus,
  EcoUpdateCheck,
  UpgradeCheckResponse,
} from '../../contracts/index.ts'
import { errorText, type Translator } from '../i18n/index.ts'
import { ApiError, type ApiClient } from '../store/api-client.ts'
import { useMutation, useQuery } from '../store/hooks.ts'
import { formatReviewCount, type ServerState } from '../store/sse-store.ts'
import {
  Badge,
  Button,
  EmptyState,
  Field,
  Notice,
  Pill,
  SectionHeader,
} from '../components/Primitives.tsx'

function formatMs(val: number | null): string {
  return val === null ? '—' : `${val} ms`
}

function reviewAdvice(issue: string, t: Translator): string | undefined {
  if (issue.startsWith('steer_unconfirmed')) return t('reviewSteer')
  if (issue === 'delivery_state_unconfirmed') return t('reviewPersistence')
  if (issue === 'send_partial') return t('reviewPartial')
  if (issue === 'send_unconfirmed') return t('reviewUnknown')
  if (issue === 'interrupted_ready') return t('reviewInterrupted')
  const files = /^delivery_incomplete:(\d+)\/(\d+)$/.exec(issue)
  if (files) return t('reviewFiles', { done: files[1]!, total: files[2]! })
  return undefined
}

export interface OpsEcoViewProps {
  readonly scope?: 'bot' | 'global'
  readonly t: Translator
  readonly lang: 'zh' | 'en'
  readonly api: ApiClient
  readonly accounts: readonly AccountSummary[]
  readonly activeAccount: AccountSummary | undefined
  readonly server: ServerState
  readonly revision: string
  readonly ecoStatus: EcoCliStatus | undefined
  readonly canManage: boolean
  readonly onEcoUpdated: (status: EcoCliStatus) => void
  readonly onRefresh: () => Promise<void> | void
}

export function OpsEcoView({
  scope,
  t,
  lang,
  api,
  accounts,
  activeAccount,
  server,
  revision,
  ecoStatus,
  canManage,
  onEcoUpdated,
  onRefresh,
}: OpsEcoViewProps) {
  // Eco state
  const [ecoNotice, setEcoNotice] = useState<{ tone: 'good' | 'warn' | 'bad'; text: string } | null>(null)
  const [updateInfo, setUpdateInfo] = useState<EcoUpdateCheck | null>(null)
  const [syncIds, setSyncIds] = useState<string[]>([])

  // Doctor state
  const [doctorReport, setDoctorReport] = useState<DoctorReport | null>(null)
  const [doctorError, setDoctorError] = useState<string | null>(null)

  // Review state
  const [reviewNotice, setReviewNotice] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null)
  const [cursor, setCursor] = useState<{ accountId: string; seq: number } | null>(null)
  const currentAccount = useRef(activeAccount?.id)
  currentAccount.current = activeAccount?.id
  const beforeSeq = cursor && cursor.accountId === activeAccount?.id ? cursor.seq : undefined

  // Config / upgrade state
  const [importText, setImportText] = useState('')
  const [configNotice, setConfigNotice] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null)
  const [upgradeResult, setUpgradeResult] = useState<UpgradeCheckResponse | null>(null)

  // Server endpoint state
  const [endpoint, setEndpoint] = useState(server.pending || server.current || server.default)
  const [serverNotice, setServerNotice] = useState<{ tone: 'good' | 'bad'; text: string } | null>(null)

  useEffect(() => {
    setEndpoint(server.pending || server.current || server.default)
  }, [server.current, server.pending, server.default])

  useEffect(() => {
    setSyncIds(previous=>previous.filter(id=>accounts.some(a=>a.id===id)))
  }, [accounts])

  useEffect(() => {
    setDoctorReport(null)
    setDoctorError(null)
    setReviewNotice(null)
    setCursor(null)
  }, [activeAccount?.id])

  const telemetryQuery = useQuery(
    (signal) => api.fetchTelemetry(activeAccount!.id, signal),
    [activeAccount?.id],
    { enabled: Boolean(activeAccount) },
  )

  const reviewsQuery = useQuery(
    async (signal) => ({ ...await api.fetchReviews(activeAccount!.id, signal, beforeSeq), beforeSeq }),
    [activeAccount?.id, beforeSeq],
    { enabled: Boolean(activeAccount) },
  )

  const installEcoMutation = useMutation(async (_: void, signal) => api.installEcoCli(signal))
  const checkUpdateMutation = useMutation(async (_: void, signal) => api.checkEcoCliUpdate(signal))
  const syncEcoMutation = useMutation(async (ids: string[], signal) => api.applyEcoToWorkspaces(ids, signal))
  const doctorMutation = useMutation(async (_: void, signal) => api.runDoctor(activeAccount!.id, signal))
  const reviewMutation = useMutation(async (input: { accountId: string; seq: number; action: 'archive' | 'dismiss' | 'requeue' }, signal) => {
    return api.disposeReview(input.accountId, input.seq, input.action, signal)
  })
  const exportMutation = useMutation(async (_: void, signal) => api.exportConfig(signal))
  const importMutation = useMutation(async (payload: unknown, signal) => api.importConfig(payload, signal))
  const upgradeMutation = useMutation(async (backup: boolean, signal) => api.runUpgradeCheck({ backup, signal }))
  const serverMutation = useMutation(async (url: string, signal) => api.saveServerEndpoint({ endpoint: url, revision }, signal))

  const handleInstallEco = async () => {
    setEcoNotice(null)
    try {
      const next = await installEcoMutation.mutate()
      onEcoUpdated(next)
      setUpdateInfo(null)
      setEcoNotice({ tone: 'good', text: `${t('ecoInstalled')}${next.version ? ` (${next.version})` : ''}` })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'eco_unavailable'
      setEcoNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleCheckUpdate = async () => {
    setEcoNotice(null)
    try {
      const info = await checkUpdateMutation.mutate()
      setUpdateInfo(info)
      setEcoNotice({
        tone: info.updateAvailable ? 'warn' : 'good',
        text: info.updateAvailable
          ? t('ecoUpdateAvailable', {
              latest: info.latestVersion ?? '-',
              current: info.currentVersion ?? '-',
            })
          : t('ecoUpToDate', { version: info.currentVersion ?? '-' }),
      })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'eco_unavailable'
      setEcoNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleSyncWorkspaces = async () => {
    if (syncIds.length === 0) return
    setEcoNotice(null)
    try {
      await syncEcoMutation.mutate(syncIds)
      setEcoNotice({ tone: 'good', text: t('ecoSyncDone', { count: syncIds.length }) })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'eco_unavailable'
      setEcoNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleRunDoctor = async () => {
    if (!activeAccount) return
    setDoctorError(null)
    try {
      const report = await doctorMutation.mutate()
      setDoctorReport(report)
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'doctor_unavailable'
      setDoctorError(errorText(t, code))
    }
  }

  const handleReviewAction = async (seq: number, action: 'archive' | 'dismiss' | 'requeue') => {
    const accountId = activeAccount?.id
    if (!accountId || accountId !== currentAccount.current) return
    setReviewNotice(null)
    try {
      await reviewMutation.mutate({ accountId, seq, action })
      if (accountId !== currentAccount.current) return
      reviewsQuery.reload()
      await onRefresh()
    } catch (err) {
      if (accountId !== currentAccount.current) return
      const code = err instanceof ApiError ? err.code : 'requeue_refused'
      setReviewNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleExport = async () => {
    setConfigNotice(null)
    try {
      const data = await exportMutation.mutate()
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `dsh-channel-octo-config-${new Date().toISOString().slice(0, 10)}.json`
      anchor.click()
      URL.revokeObjectURL(url)
      setConfigNotice({ tone: 'good', text: t('configExportDone') })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'accounts_unavailable'
      setConfigNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleImport = async () => {
    setConfigNotice(null)
    let parsed: unknown
    try {
      parsed = JSON.parse(importText)
    } catch {
      setConfigNotice({ tone: 'bad', text: t('err_generic', { code: 'invalid_json' }) })
      return
    }
    try {
      const result = await importMutation.mutate(parsed) as { importedAccounts?:number;importedRoutes?:number }
      setImportText('')
      await onRefresh()
      setConfigNotice({ tone: 'good', text: t('configReport',{accounts:result?.importedAccounts??0,routes:result?.importedRoutes??0}) })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'invalid_import_payload'
      setConfigNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleUpgradeCheck = async (backup: boolean) => {
    setConfigNotice(null)
    try {
      const res = await upgradeMutation.mutate(backup)
      setUpgradeResult(res)
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'upgrade_check_unavailable'
      setConfigNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  const handleSaveServer = async () => {
    setServerNotice(null)
    try {
      await serverMutation.mutate(endpoint.trim())
      await onRefresh()
      setServerNotice({ tone: 'good', text: t('serverSaved') })
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'invalid_server'
      setServerNotice({ tone: 'bad', text: errorText(t, code) })
    }
  }

  // useQuery retains its previous data while fetching. Never display or act on
  // rows from the preceding account or page, even during the first render.
  const snapshot = telemetryQuery.data
  const metrics = snapshot && snapshot.accountId === activeAccount?.id ? snapshot.metrics : activeAccount?.metrics
  const page = reviewsQuery.data
  const reviews = page && page.accountId === activeAccount?.id && page.beforeSeq === beforeSeq ? page.items : undefined
  const next = reviews && page?.nextBeforeSeq

  return (
    <div className="dsho-v3-view">
      {scope !== 'bot' && <>
      <section className="dsho-v3-card">
        <SectionHeader
          title={t('ecoTitle')}
          subtitle={t('ecoSub')}
          actions={
            <>
              <Button size="sm" onClick={handleCheckUpdate} disabled={checkUpdateMutation.pending}>
                {checkUpdateMutation.pending ? t('saving') : t('ecoCheckUpdate')}
              </Button>
              {canManage && (
                <Button size="sm" variant="primary" onClick={handleInstallEco} disabled={installEcoMutation.pending}>
                  {installEcoMutation.pending
                    ? t('saving')
                    : updateInfo?.updateAvailable || ecoStatus?.available
                      ? t('ecoUpdate')
                      : t('ecoInstall')}
                </Button>
              )}
            </>
          }
        />
        {ecoNotice && <Notice tone={ecoNotice.tone}>{ecoNotice.text}</Notice>}

        <div className="dsho-v3-row">
          <Badge tone={ecoStatus?.available ? 'good' : 'neutral'}>
            {ecoStatus?.available
              ? `${t('ecoInstalled')}${ecoStatus.version ? ` · ${ecoStatus.version}` : ''}`
              : t('ecoMissing')}
          </Badge>
          {ecoStatus?.available && (
            <Pill>{ecoStatus.managed ? t('ecoManaged') : t('ecoSystem')}</Pill>
          )}
          {ecoStatus?.binaryPath && (
            <span className="dsho-v3-mono dsho-v3-muted">{ecoStatus.binaryPath}</span>
          )}
        </div>

        {ecoStatus?.domains && ecoStatus.domains.length > 0 && (
          <div className="dsho-v3-row">
            <span className="dsho-v3-muted">{t('ecoDomains')}:</span>
            {ecoStatus.domains.map((domain) => (
              <Pill key={domain.id}>{lang === 'zh' ? domain.labelZh : domain.name}</Pill>
            ))}
          </div>
        )}

        {accounts.length > 0 && canManage && (
          <div className="dsho-v3-card-soft dsho-v3-stack">
            <div className="dsho-v3-row-between">
              <strong style={{ fontSize: 13 }}>{t('ecoSyncTitle')}</strong>
              <Button
                size="sm"
                disabled={syncIds.length === 0 || syncEcoMutation.pending || !ecoStatus?.available}
                onClick={handleSyncWorkspaces}
              >
                {syncEcoMutation.pending ? t('saving') : t('ecoSyncBtn')}
              </Button>
            </div>
            <div className="dsho-v3-row">
              {accounts.map((acc) => {
                const checked = syncIds.includes(acc.id)
                return (
                  <label key={acc.id} className="dsho-v3-checkbox">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(event) => {
                        setSyncIds((prev) =>
                          event.target.checked
                            ? [...new Set([...prev, acc.id])]
                            : prev.filter((id) => id !== acc.id),
                        )
                      }}
                    />
                    {acc.label}
                  </label>
                )
              })}
            </div>
          </div>
        )}
      </section>

      </>}
      {/* 2. Live Telemetry */}
      {activeAccount && metrics && (
        <section className="dsho-v3-card">
          <SectionHeader
            title={`${t('telemetryTitle')} · ${activeAccount.label}`}
            subtitle={t('telemetrySub')}
            actions={
              <Button size="sm" variant="ghost" onClick={telemetryQuery.reload}>
                {t('refresh')}
              </Button>
            }
          />
          <dl className="dsho-v3-facts">
            <div className="dsho-v3-fact"><dt>{t('mTurnsTotal')}</dt><dd>{metrics.turnsTotal}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mSucceeded')}</dt><dd>{metrics.turnsSucceeded}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mFailed')}</dt><dd>{metrics.turnsFailed}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mStopped')}</dt><dd>{metrics.turnsStopped}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mActive')}</dt><dd>{metrics.activeTurns}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mAvgTtft')}</dt><dd>{formatMs(metrics.avgTtftMs)}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mP95Ttft')}</dt><dd>{formatMs(metrics.p95TtftMs)}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mAvgDur')}</dt><dd>{formatMs(metrics.avgDurationMs)}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mP95Dur')}</dt><dd>{formatMs(metrics.p95DurationMs)}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mWsReconnects')}</dt><dd>{metrics.wsReconnects}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mWafBlocks')}</dt><dd>{metrics.wafBlocks}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mRate429')}</dt><dd>{metrics.rateLimited429Count}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mTruncations')}</dt><dd>{metrics.contextTruncations}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mQuestionWaits')}</dt><dd>{metrics.questionWaits}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mApprovalWaits')}</dt><dd>{metrics.approvalWaits}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mCompactions')}</dt><dd>{metrics.compactions}</dd></div>
            <div className="dsho-v3-fact"><dt>{t('mReviews')}</dt><dd>{formatReviewCount(metrics.reviewCount)}</dd></div>
          </dl>
        </section>
      )}

      {/* 3. Doctor read-only health report */}
      {activeAccount && (
        <section className="dsho-v3-card">
          <SectionHeader
            title={`${t('doctorTitle')} · ${activeAccount.label}`}
            subtitle={t('doctorSub')}
            actions={
              <Button size="sm" variant="primary" onClick={handleRunDoctor} disabled={doctorMutation.pending}>
                {doctorMutation.pending ? t('saving') : t('doctorRun')}
              </Button>
            }
          />
          {doctorError && <Notice tone="bad">{doctorError}</Notice>}
          {!doctorReport ? (
            <div className="dsho-v3-muted">{t('doctorEmpty')}</div>
          ) : (
            <div className="dsho-v3-stack">
              <div className="dsho-v3-row">
                <Badge tone={doctorReport.overall === 'ok' ? 'good' : doctorReport.overall === 'warn' ? 'warn' : 'bad'}>
                  {doctorReport.overall.toUpperCase()}
                </Badge>
                <Pill tone="accent">
                  {t('doctorProfile')}: {doctorReport.cards.profile}
                </Pill>
                <Pill tone={doctorReport.cards.wafBlockedCount > 0 ? 'warn' : 'good'}>
                  {t('doctorWafCount')}: {doctorReport.cards.wafBlockedCount}
                </Pill>
              </div>
              <div className="dsho-v3-stack">
                {doctorReport.checks.map((check) => (
                  <div key={check.id} className="dsho-v3-list-item">
                    <div className="dsho-v3-list-item-main">
                      <div className="dsho-v3-row">
                        <Badge tone={check.level === 'ok' ? 'good' : check.level === 'warn' ? 'warn' : 'bad'}>
                          {check.level}
                        </Badge>
                        <strong>{check.title}</strong>
                      </div>
                      <span className="dsho-v3-muted">{check.detail}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {/* 4. Review queue */}
      {activeAccount && (
        <section className="dsho-v3-card">
          <SectionHeader
            title={`${t('reviewsTitle')} · ${activeAccount.label}`}
            subtitle={t('reviewsSub')}
            actions={
              <>
                {beforeSeq !== undefined && (
                  <Button size="sm" onClick={() => setCursor(null)}>{t('reviewLatest')}</Button>
                )}
                {next !== undefined && (
                  <Button size="sm" disabled={reviewsQuery.loading || reviewMutation.pending}
                    onClick={() => setCursor({ accountId: activeAccount.id, seq: next })}>{t('reviewOlder')}</Button>
                )}
                <Button size="sm" variant="ghost" onClick={reviewsQuery.reload}>{t('refresh')}</Button>
              </>
            }
          />
          {reviewNotice && <Notice tone={reviewNotice.tone}>{reviewNotice.text}</Notice>}
          {reviewsQuery.error && <Notice tone="bad">{errorText(t, reviewsQuery.error)}</Notice>}
          {!reviews ? (
            !reviewsQuery.error && <div className="dsho-v3-muted">{t('reviewLoading')}</div>
          ) : reviews.length === 0 ? (
            <EmptyState title={t(beforeSeq === undefined ? 'reviewsEmpty' : 'reviewPageEmpty')} description={t('reviewsSub')} />
          ) : (
            <div className="dsho-v3-stack">
              {reviews.map((item) => {
                const advice = reviewAdvice(item.issue, t)
                return (
                  <div key={item.seq} className="dsho-v3-list-item">
                    <div className="dsho-v3-list-item-main">
                      <div className="dsho-v3-row">
                        <strong>#{item.seq}</strong>
                        <Badge tone="warn" className="dsho-v3-badge-wrap">{item.issue}</Badge>
                        <Pill>{t('reviewAttempts', { n: item.attempts })}</Pill>
                        <Pill tone={item.hasResultId ? 'warn' : 'neutral'}>
                          {item.hasResultId ? t('reviewHasResult') : t('reviewNoResult')}
                        </Pill>
                      </div>
                      {advice && <div className="dsho-v3-muted">{advice}</div>}
                      <div className="dsho-v3-muted dsho-v3-mono">
                        {t('reviewMsgLabel')}: {item.messageId} · {t('reviewChLabel')}: {item.channelId}
                      </div>
                    </div>
                    {canManage && (
                      <div className="dsho-v3-row">
                        <Button
                          size="sm"
                          disabled={reviewMutation.pending || !item.canRequeue}
                          title={!item.canRequeue ? t('reviewRequeueDisabled') : undefined}
                          onClick={() => void handleReviewAction(item.seq, 'requeue')}
                        >
                          {t('reviewRequeue')}
                        </Button>
                        <Button
                          size="sm"
                          disabled={reviewMutation.pending}
                          onClick={() => void handleReviewAction(item.seq, 'archive')}
                        >
                          {t('reviewArchive')}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={reviewMutation.pending}
                          onClick={() => void handleReviewAction(item.seq, 'dismiss')}
                        >
                          {t('reviewDismiss')}
                        </Button>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      )}

      {scope !== 'bot' && <>
      <section className="dsho-v3-card">
        <SectionHeader title={t('configTitle')} subtitle={t('configSub')} />
        {configNotice && <Notice tone={configNotice.tone}>{configNotice.text}</Notice>}
        <div className="dsho-v3-row">
          <Button size="sm" onClick={handleExport} disabled={exportMutation.pending}>
            {t('configExport')}
          </Button>
          <Button size="sm" onClick={() => void handleUpgradeCheck(false)} disabled={upgradeMutation.pending}>
            {t('upgradeCheck')}
          </Button>
          {canManage && (
            <Button size="sm" variant="primary" onClick={() => void handleUpgradeCheck(true)} disabled={upgradeMutation.pending}>
              {t('upgradeCheckBackup')}
            </Button>
          )}
        </div>

        {upgradeResult && (
          <Notice tone={upgradeResult.idle ? 'good' : 'warn'}>
            <span>{upgradeResult.idle ? t('upgradeIdle') : t('upgradeBusy')}</span>
            {' · '}
            {upgradeResult.accounts.map((a) => `${a.accountId.slice(0, 8)}:${a.pendingCount}`).join(', ')}
          </Notice>
        )}

        {canManage && (
          <div className="dsho-v3-stack">
            <textarea
              className="dsho-v3-textarea"
              placeholder={t('configImportPlaceholder')}
              value={importText}
              onChange={(event) => setImportText(event.target.value)}
            />
            <div className="dsho-v3-row" style={{ justifyContent: 'flex-end' }}>
              <Button size="sm" disabled={!importText.trim() || importMutation.pending} onClick={handleImport}>
                {importMutation.pending ? t('saving') : t('configImport')}
              </Button>
            </div>
          </div>
        )}
      </section>

      {/* 6. Self-hosted Octo server endpoint */}
      <section className="dsho-v3-card">
        <SectionHeader title={t('serverTitle')} subtitle={t('serverSub')} />
        {serverNotice && <Notice tone={serverNotice.tone}>{serverNotice.text}</Notice>}
        <div className="dsho-v3-row">
          <Pill>{t('serverCurrent')}: {server.current || server.default}</Pill>
          <Pill>{t('serverDefault')}: {server.default}</Pill>
        </div>
        {server.pending && server.pending !== server.current && (
          <Notice tone="warn">{t('serverPending', { url: server.pending })}</Notice>
        )}
        <div className="dsho-v3-row" style={{ flexWrap: 'nowrap' }}>
          <Field label={t('serverTitle')} htmlFor="dsho-server-endpoint">
            <input
              id="dsho-server-endpoint"
              type="url"
              className="dsho-v3-input dsho-v3-mono"
              value={endpoint}
              disabled={!canManage}
              onChange={(event) => setEndpoint(event.target.value)}
            />
          </Field>
        </div>
        {canManage && (
          <div className="dsho-v3-row" style={{ justifyContent: 'flex-end' }}>
            <Button size="sm" variant="primary" disabled={!endpoint.trim() || serverMutation.pending} onClick={handleSaveServer}>
              {serverMutation.pending ? t('saving') : t('serverSave')}
            </Button>
          </div>
        )}
      </section></>}
    </div>
  )
}
